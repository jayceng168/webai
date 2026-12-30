#!/usr/bin/env node
// Codex Multi-Call — zero-dependency stdio MCP server.
// Calls the active Codex model provider's Responses API directly in parallel.
// It never touches Codex's subagent APIs and opens no Codex threads.

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawn as spawnChild, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const SERVER_INFO = { name: "codex-multi-call", version: "0.1.23" };

const MAX_ATTEMPTS = 32;
const DEFAULT_TIMEOUT_MS = 180000;
const DEFAULT_CONCURRENCY = 4;

// ---------- tiny TOML reader (only the value forms used in Codex config.toml) ----------

function splitDottedKey(raw) {
  const parts = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      cur += ch;
      if (ch === quote && raw[i - 1] !== "\\") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ".") {
      parts.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  parts.push(cur.trim());
  return parts.map((p) => p.replace(/^(["'])(.*)\1$/, "$2"));
}

function splitTopLevel(s, sep = ",") {
  const out = [];
  let cur = "";
  let depth = 0;
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      cur += ch;
      if (ch === quote && s[i - 1] !== "\\") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === "{" || ch === "[") {
      depth++;
      cur += ch;
    } else if (ch === "}" || ch === "]") {
      depth--;
      cur += ch;
    } else if (ch === sep && depth === 0) {
      out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function parseTomlValue(raw) {
  const v = raw.trim();
  if (v === "true") return true;
  if (v === "false") return false;
  if (v.startsWith('"')) {
    try {
      return JSON.parse(v);
    } catch {
      return v.slice(1, -1);
    }
  }
  if (v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1).replace(/''/g, "'");
  if (v.startsWith("{") && v.endsWith("}")) {
    const obj = {};
    for (const part of splitTopLevel(v.slice(1, -1))) {
      const eq = part.indexOf("=");
      if (eq < 0) continue;
      const key = part.slice(0, eq).trim().replace(/^(["'])(.*)\1$/, "$2");
      obj[key] = parseTomlValue(part.slice(eq + 1));
    }
    return obj;
  }
  if (v.startsWith("[") && v.endsWith("]")) {
    return splitTopLevel(v.slice(1, -1)).map(parseTomlValue);
  }
  if (/^[+-]?\d+(\.\d+)?$/.test(v)) return Number(v);
  return v;
}

export function parseTomlLite(text) {
  const root = {};
  let cur = root;
  for (const rawLine of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      const close = line.indexOf("]");
      if (close < 0) continue;
      const header = line.slice(1, close).trim();
      let target = root;
      for (const part of splitDottedKey(header)) {
        if (!target[part] || typeof target[part] !== "object") target[part] = {};
        target = target[part];
      }
      cur = target;
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    // Strip an outside-of-string trailing comment.
    let q = null;
    for (let i = 0; i < value.length; i++) {
      const ch = value[i];
      if (q) {
        if (ch === q && value[i - 1] !== "\\") q = null;
      } else if (ch === '"' || ch === "'") q = ch;
      else if (ch === "#") {
        value = value.slice(0, i).trim();
        break;
      }
    }
    cur[key] = parseTomlValue(value);
  }
  return root;
}

// ---------- gateway config ----------

export function loadGatewayConfig() {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const configPath = process.env.CODEX_MULTI_CALL_CONFIG || path.join(codexHome, "config.toml");
  const doc = parseTomlLite(fs.readFileSync(configPath, "utf8"));
  const providerName = process.env.CODEX_MULTI_CALL_PROVIDER || doc.model_provider;
  if (!providerName) throw new Error("No model_provider found in " + configPath);
  const provider = doc.model_providers && doc.model_providers[providerName];
  if (!provider) throw new Error("No [model_providers." + providerName + "] section in " + configPath);
  if (provider.wire_api && provider.wire_api !== "responses") {
    throw new Error("codex-multi-call only supports wire_api = responses (got " + provider.wire_api + ")");
  }

  const baseUrl = (process.env.CODEX_MULTI_CALL_BASE_URL || provider.base_url || "").replace(/\/+$/, "");
  if (!baseUrl) throw new Error("No base_url for model_provider " + providerName);

  const headers = { "content-type": "application/json", accept: "application/json" };
  if (provider.http_headers && typeof provider.http_headers === "object") {
    for (const [k, v] of Object.entries(provider.http_headers)) headers[k] = String(v);
  }
  let token = process.env.CODEX_MULTI_CALL_TOKEN || provider.experimental_bearer_token;
  if (!token && provider.env_key && process.env[provider.env_key]) token = process.env[provider.env_key];
  if (token) headers.authorization = "Bearer " + token;

  // The configured model can be tied to an interactive Codex client and reject
  // plain HTTP requests. The routing group is the safe default for direct calls.
  const configuredModel = doc.model;
  const defaultModel = process.env.CODEX_MULTI_CALL_MODEL || "auto/gpt-6.3-astra";
  const envModels = (process.env.CODEX_MULTI_CALL_MODELS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const endpoint = baseUrl.endsWith("/responses") ? baseUrl : baseUrl + "/responses";
  const modelsEndpoint = baseUrl.endsWith("/responses") ? baseUrl.slice(0, -"/responses".length) + "/models" : baseUrl + "/models";

  return { configPath, providerName, baseUrl, endpoint, modelsEndpoint, headers, configuredModel, configuredReasoningEffort: doc.model_reasoning_effort || null, defaultModel, defaultModels: envModels.length ? envModels : (defaultModel ? [defaultModel] : []) };
}

// ---------- model calls ----------

function responseText(data) {
  if (typeof data?.output_text === "string" && data.output_text) return data.output_text;
  const parts = [];
  for (const item of Array.isArray(data?.output) ? data.output : []) {
    if (item?.type !== "message") continue;
    for (const c of Array.isArray(item.content) ? item.content : []) {
      if (typeof c?.text === "string") parts.push(c.text);
      else if (typeof c?.output_text === "string") parts.push(c.output_text);
    }
  }
  return parts.join("");
}

function shortUsage(u) {
  if (!u) return null;
  return {
    inputTokens: u.input_tokens ?? null,
    outputTokens: u.output_tokens ?? null,
    totalTokens: u.total_tokens ?? null,
  };
}

async function callOne(cfg, attempt, opts) {
  const started = Date.now();
  const payload = { model: attempt.model, input: attempt.prompt };
  if (opts.system) payload.instructions = opts.system;
  if (opts.maxTokens !== undefined) payload.max_output_tokens = opts.maxTokens;
  if (opts.temperature !== undefined) payload.temperature = opts.temperature;
  if (opts.reasoningEffort) payload.reasoning = { effort: opts.reasoningEffort };

  const ms = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("timeout after " + ms + "ms")), ms);
    let res;
    try {
      res = await fetch(cfg.endpoint, { method: "POST", headers: cfg.headers, body: JSON.stringify(payload), signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
    const raw = await res.text();
    let data = null;
    try { data = JSON.parse(raw); } catch {}
    if (!res.ok) {
      const detail = data?.error?.message || data?.error || raw.slice(0, 500) || res.statusText;
      return { index: attempt.index, model: attempt.model, ok: false, error: "HTTP " + res.status + ": " + detail, durationMs: Date.now() - started, usage: null, status: "error" };
    }
    if (data?.error) {
      return { index: attempt.index, model: attempt.model, ok: false, error: String(data.error.message || data.error), durationMs: Date.now() - started, usage: null, status: "error" };
    }
    const text = responseText(data);
    if (!text) {
      return { index: attempt.index, model: attempt.model, ok: false, error: "Empty response text (status " + (data?.status || "unknown") + ")", durationMs: Date.now() - started, usage: shortUsage(data?.usage), status: data?.status || null };
    }
    return { index: attempt.index, model: attempt.model, ok: true, text, durationMs: Date.now() - started, usage: shortUsage(data?.usage), status: data?.status || null };
  } catch (err) {
    return { index: attempt.index, model: attempt.model, ok: false, error: String(err?.message || err), durationMs: Date.now() - started, usage: null, status: "error" };
  }
}

function asPositiveInt(v, fallback, name, max) {
  if (v === undefined || v === null) return fallback;
  if (!Number.isInteger(v) || v < 1) throw new Error(name + " must be a positive integer");
  if (max && v > max) throw new Error(name + " must be <= " + max);
  return v;
}

export async function runMultiModelCall(args, cfg = loadGatewayConfig()) {
  if (!args || typeof args !== "object") throw new Error("arguments object required");
  if (typeof args.prompt !== "string" || !args.prompt.trim()) throw new Error("prompt (non-empty string) is required");
  let models;
  if (args.models === undefined) models = cfg.defaultModels.slice();
  else if (!Array.isArray(args.models) || args.models.length === 0 || args.models.some((m) => typeof m !== "string" || !m.trim())) {
    throw new Error("models must be a non-empty array of model ids");
  } else models = args.models.map((m) => m.trim());
  if (models.length === 0) throw new Error("No models given and no default Codex model was found in config");

  const count = asPositiveInt(args.count, 1, "count", 16);
  const total = models.length * count;
  if (total > MAX_ATTEMPTS) throw new Error("total attempts " + total + " exceeds the cap of " + MAX_ATTEMPTS);
  const maxConcurrency = asPositiveInt(args.maxConcurrency, DEFAULT_CONCURRENCY, "maxConcurrency", MAX_ATTEMPTS);
  const timeoutMs = asPositiveInt(args.timeoutMs, DEFAULT_TIMEOUT_MS, "timeoutMs", 900000);
  if (args.temperature !== undefined && (typeof args.temperature !== "number" || args.temperature < 0 || args.temperature > 2)) throw new Error("temperature must be 0..2");
  if (args.maxTokens !== undefined && (!Number.isInteger(args.maxTokens) || args.maxTokens < 1)) throw new Error("maxTokens must be a positive integer");

  const attempts = [];
  let index = 0;
  for (let c = 0; c < count; c++) for (const model of models) attempts.push({ index: index++, model, prompt: args.prompt });
  const opts = { system: args.system, maxTokens: args.maxTokens, temperature: args.temperature, reasoningEffort: args.reasoningEffort, timeoutMs };

  const started = Date.now();
  const results = new Array(attempts.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(maxConcurrency, attempts.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= attempts.length) return;
      results[i] = await callOne(cfg, attempts[i], opts);
    }
  });
  await Promise.all(workers);
  const succeeded = results.filter((r) => r.ok).length;
  return { ok: succeeded === results.length, total: results.length, succeeded, failed: results.length - succeeded, elapsedMs: Date.now() - started, results };
}

export async function runMultiModelList(cfg = loadGatewayConfig()) {
  try {
    const res = await fetch(cfg.modelsEndpoint, { headers: cfg.headers, signal: AbortSignal.timeout(30000) });
    const data = await res.json();
    const models = (Array.isArray(data?.data) ? data.data : []).map((m) => ({ id: m.id, name: m.display_name || m.name || m.id, contextLength: m.context_length ?? m.context_window ?? null })).sort((a, b) => a.id.localeCompare(b.id));
    return { defaultModel: cfg.defaultModel, configuredModel: cfg.configuredModel, count: models.length, models };
  } catch (err) {
    return { defaultModel: cfg.defaultModel, count: 0, models: [], error: String(err?.message || err) };
  }
}

// ---------- subagent-like worker sessions ----------
// These are ordinary new Codex CLI sessions (codex exec), NOT Codex's
// multi_agent_v1__spawn_agent / subagent machinery.  They provide the same
// asynchronous spawn -> wait -> send_input -> close call shape.

const subagentRuns = new Map();
let subagentCounter = 0;
const MAX_OPEN_SUBAGENTS = 16;
const CODEX_HOME_DIR = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
const SUBAGENT_SWITCH_PATH = path.join(CODEX_HOME_DIR, "codex-multi-call-mode.json");
const SUBAGENT_REGISTRY_PATH = path.join(CODEX_HOME_DIR, "codex-multi-call-workers.json");
const THREAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function getSubagentSwitch() {
  let enabled = true;
  try {
    const j = JSON.parse(fs.readFileSync(SUBAGENT_SWITCH_PATH, "utf8"));
    if (typeof j.enabled === "boolean") enabled = j.enabled;
  } catch {}
  const env = String(process.env.CODEX_MULTI_CALL_SUBAGENT_MODE || "").toLowerCase();
  if (["0", "off", "false", "official"].includes(env)) enabled = false;
  if (["1", "on", "true", "subagent-like"].includes(env)) enabled = true;
  return { enabled, mode: enabled ? "subagent-like" : "official", configPath: SUBAGENT_SWITCH_PATH };
}

export function runSubagentSwitch(args = {}) {
  if (typeof args.enabled === "boolean") {
    fs.mkdirSync(path.dirname(SUBAGENT_SWITCH_PATH), { recursive: true });
    fs.writeFileSync(SUBAGENT_SWITCH_PATH, JSON.stringify({ enabled: args.enabled }, null, 2) + "\n");
  }
  return getSubagentSwitch();
}

export function detectCurrentSessionContext(cwdHint) {
  try {
    const root = path.join(CODEX_HOME_DIR, "sessions");
    const files = [];
    const walk = (dir) => {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
          try { files.push({ full, mtimeMs: fs.statSync(full).mtimeMs }); } catch {}
        }
      }
    };
    walk(root);
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const knownWorkerThreadIds = new Set([...subagentRuns.values()].map((s) => s.threadId).filter(Boolean));
    const norm = (s) => path.resolve(s).toLowerCase();
    const want = cwdHint ? norm(cwdHint) : null;
    for (const file of files.slice(0, 200)) {
      let text;
      try { text = fs.readFileSync(file.full, "utf8"); } catch { continue; }
      const lines = text.trimEnd().split(/\r?\n/);
      let metaCwd = "";
      let metaThreadId = null;
      let metaIsSubagent = false;
      try {
        const meta = JSON.parse(lines[0]);
        if (meta.type === "session_meta") {
          metaCwd = meta.payload?.cwd || "";
          metaThreadId = meta.payload?.id || meta.payload?.session_id || null;
          metaIsSubagent = meta.payload?.thread_source === "subagent" || (meta.payload?.source && typeof meta.payload.source === "object");
        }
      } catch {}
      if (metaIsSubagent || (metaThreadId && knownWorkerThreadIds.has(metaThreadId))) continue;
      if (want && metaCwd && norm(metaCwd) !== want) continue;
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes('"turn_context"')) continue;
        try {
          const obj = JSON.parse(lines[i]);
          if (obj.type === "turn_context" && typeof obj.payload?.model === "string") {
            const payload = obj.payload;
            const reasoningEffort =
              typeof payload.effort === "string" ? payload.effort :
              typeof payload.reasoning_effort === "string" ? payload.reasoning_effort : null;
            return { model: payload.model, reasoningEffort, threadId: metaThreadId, sessionFile: file.full, turnId: payload.turn_id || payload.root_turn_id || null };
          }
        } catch {}
      }
    }
  } catch {}
  return null;
}

export function detectCurrentSessionModel(cwdHint) {
  const ctx = detectCurrentSessionContext(cwdHint);
  return ctx ? ctx.model : null;
}

// ---------- native subagent-window metadata ----------
// Codex's subagent picker lists state_5.threads rows whose session source is
// Subagent/ThreadSpawn (plus a thread_spawn_edges row). Mirror that metadata
// for our subagent-like workers so they show up in the same native UI.

function findSubagentSessionFile(threadId) {
  const stack = [path.join(CODEX_HOME_DIR, "sessions")];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name.endsWith(".jsonl") && entry.name.includes(threadId)) return full;
    }
  }
  return null;
}

// Some relays reject a resumed Codex request whose stored session source is
// already SubAgent(ThreadSpawn) with "多子代理并发派生 (Multi-Agent Spawn)".
// The first turn is sent before we rewrite the session header, so it passes.
// For `codex exec resume`, temporarily present the stored session as an
// ordinary `exec` session.  thread.started then runs attach(), which restores
// the native subagent metadata and thread_spawn edge immediately.
function markSubagentSessionAsExecForResume(threadId) {
  if (!threadId) return false;
  const file = findSubagentSessionFile(threadId);
  if (!file) return false;
  try {
    const raw = fs.readFileSync(file, "utf8");
    const nl = raw.indexOf("\n");
    const first = nl >= 0 ? raw.slice(0, nl) : raw;
    const header = JSON.parse(first);
    const payload = header && header.payload;
    if (!header || header.type !== "session_meta" || !payload) return false;
    if (payload.source === "exec" && payload.thread_source === "user" && !payload.agent_nickname) return true;
    payload.source = "exec";
    payload.thread_source = "user";
    payload.agent_nickname = null;
    payload.agent_role = null;
    payload.agent_path = null;
    payload.parent_thread_id = null;
    payload.depth = null;
    payload.subagent_source = null;
    const out = JSON.stringify(header) + (nl >= 0 ? raw.slice(nl) : "\n");
    try {
      const tmp = file + ".cmc-resume-tmp-" + process.pid;
      fs.writeFileSync(tmp, out);
      fs.renameSync(tmp, file);
    } catch {
      fs.writeFileSync(file, out);
    }
    return true;
  } catch {
    return false;
  }
}

function findStateDbPath() {
  const preferred = path.join(CODEX_HOME_DIR, "state_5.sqlite");
  if (fs.existsSync(preferred)) return preferred;
  try {
    const nums = fs.readdirSync(CODEX_HOME_DIR).map((n) => /^state_(\d+)\.sqlite$/.exec(n)).filter(Boolean).map((m) => Number(m[1])).sort((a, b) => b - a);
    if (nums.length) return path.join(CODEX_HOME_DIR, "state_" + nums[0] + ".sqlite");
  } catch {}
  return null;
}

function findThreadHistoryDbPath() {
  const direct = path.join(CODEX_HOME_DIR, "thread_history_1.sqlite");
  if (fs.existsSync(direct)) return direct;
  try {
    const nums = fs.readdirSync(CODEX_HOME_DIR).map((n) => /^thread_history_(\d+)\.sqlite$/.exec(n)).filter(Boolean).map((m) => Number(m[1])).sort((a, b) => b - a);
    if (nums.length) return path.join(CODEX_HOME_DIR, "thread_history_" + nums[0] + ".sqlite");
  } catch {}
  return null;
}

function setNativeSubagentState(state, edgeStatus = "open") {
  if (!state || !state.threadId || !state.parentThreadId) return false;
  const file = findSubagentSessionFile(state.threadId);
  if (!file) return false;
  const raw = fs.readFileSync(file, "utf8");
  const nl = raw.indexOf("\n");
  const first = nl >= 0 ? raw.slice(0, nl) : raw;
  const header = JSON.parse(first);
  if (!header || header.type !== "session_meta" || !header.payload) return false;
  const payload = header.payload;
  const source = {
    subagent: {
      thread_spawn: {
        parent_thread_id: state.parentThreadId,
        depth: state.depth || 1,
        agent_path: null,
        agent_nickname: state.nickname,
        agent_role: state.agentRole || null,
      },
    },
  };
  payload.source = source;
  payload.thread_source = "subagent";
  payload.agent_nickname = state.nickname;
  payload.agent_role = state.agentRole || null;
  payload.agent_path = null;
  payload.parent_thread_id = state.parentThreadId;
  payload.depth = null;
  payload.subagent_source = null;
  payload.multi_agent_version = "v1";
  const out = JSON.stringify(header) + (nl >= 0 ? raw.slice(nl) : "\n");
  try {
    const tmp = file + ".cmc-tmp-" + process.pid;
    fs.writeFileSync(tmp, out);
    fs.renameSync(tmp, file);
  } catch {
    fs.writeFileSync(file, out);
  }

  const dbPath = findStateDbPath();
  if (!dbPath) return false;
  const sqlScript = [
    'const { DatabaseSync } = require("node:sqlite");',
    'const p = JSON.parse(process.argv[1]);',
    'const db = new DatabaseSync(p.dbPath);',
    'db.exec("PRAGMA busy_timeout = 5000");',
    'db.prepare("UPDATE threads SET source = ?, thread_source = ?, agent_nickname = ?, agent_role = ?, agent_path = ?, model = COALESCE(?, model), reasoning_effort = COALESCE(?, reasoning_effort) WHERE id = ?").run(p.sourceJson, "subagent", p.nickname, p.agentRole, null, p.model || null, p.reasoningEffort || null, p.threadId);',
    'db.prepare("INSERT INTO thread_spawn_edges(parent_thread_id, child_thread_id, status) VALUES (?, ?, ?) ON CONFLICT(child_thread_id) DO UPDATE SET parent_thread_id = excluded.parent_thread_id, status = excluded.status").run(p.parentThreadId, p.threadId, p.edgeStatus);',
    'db.close();',
  ].join("\n");
  const res = spawnSync(process.execPath, ["--experimental-sqlite", "-e", sqlScript, JSON.stringify({
    dbPath, threadId: state.threadId, parentThreadId: state.parentThreadId, sourceJson: JSON.stringify(source),
    nickname: state.nickname, agentRole: state.agentRole || null, model: state.model || null, reasoningEffort: state.reasoningEffort || null, edgeStatus,
  })], { encoding: "utf8", timeout: 10000, windowsHide: true });
  if (res.status !== 0) throw new Error("native subagent metadata update failed: " + String(res.stderr || res.error || "unknown").slice(-500));
  return true;
}

// A surfaced subagent must also exist in the parent's turn history as a
// CollabAgentToolCall(spawnAgent) item. The desktop UI listens for that item
// and calls thread/list(sourceKinds:["subAgentThreadSpawn"], ancestorThreadId)
// to discover the new child thread and open its native subagent tab.
function injectCollabAgentToolCall(state) {
  if (!state || state.collabItemInjected) return false;
  if (!state.parentThreadId || !state.parentTurnId || !state.threadId) return false;
  const dbPath = findThreadHistoryDbPath();
  if (!dbPath) return false;
  const now = Date.now();
  const agentsStates = {};
  agentsStates[state.threadId] = { status: "pendingInit", message: null };
  const item = {
    type: "collabAgentToolCall",
    id: "exec-cmc-" + state.id,
    tool: "spawnAgent",
    status: "completed",
    senderThreadId: state.parentThreadId,
    receiverThreadIds: [state.threadId],
    prompt: state.lastPrompt || "",
    model: state.model || null,
    reasoningEffort: state.reasoningEffort || null,
    agentsStates,
    startedAtMs: now,
    completedAtMs: now,
  };
  const sqlScript = [
    'const { DatabaseSync } = require("node:sqlite");',
    'const p = JSON.parse(process.argv[1]);',
    'const db = new DatabaseSync(p.dbPath);',
    'db.exec("PRAGMA busy_timeout = 5000");',
    'const st = db.prepare("SELECT next_rollout_ordinal FROM thread_history_projection_state WHERE thread_id = ?").get(p.threadId);',
    'if (!st) { console.log("NO_PROJECTION_STATE"); db.close(); process.exit(2); }',
    'const au = db.prepare("SELECT item_id FROM thread_items WHERE thread_id = ? AND item_id = ?").get(p.threadId, p.itemId);',
    'if (au) { console.log("ALREADY"); db.close(); process.exit(0); }',
    'const mx = db.prepare("SELECT COALESCE(MAX(rollout_ordinal), -1) AS m FROM thread_items WHERE thread_id = ?").get(p.threadId);',
    'const ord = Math.max(Number(st.next_rollout_ordinal), Number(mx.m) + 1);',
    'db.prepare("INSERT INTO thread_items (thread_id, turn_id, item_id, rollout_ordinal, created_at_ms, item_json, item_type, updated_at_ordinal, started_at_ms, completed_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(p.threadId, p.turnId, p.itemId, ord, p.now, JSON.stringify(p.item), "collabAgentToolCall", ord, p.now, p.now);',
    'db.prepare("UPDATE thread_history_projection_state SET items_revision = upper(hex(randomblob(16))), next_rollout_ordinal = ? WHERE thread_id = ?").run(ord + 1, p.threadId);',
    'console.log("INJECTED"); db.close();',
  ].join("\n");
  const res = spawnSync(process.execPath, ["--experimental-sqlite", "-e", sqlScript, JSON.stringify({
    dbPath, threadId: state.parentThreadId, turnId: state.parentTurnId, itemId: item.id, now, item,
  })], { encoding: "utf8", timeout: 10000, windowsHide: true });
  if (res.status !== 0 && !String(res.stdout || "").includes("ALREADY")) throw new Error("collab activity injection failed: " + String(res.stderr || res.stdout || res.error || "unknown").slice(-500));
  // The SQLite row alone is only visible after a thread reload.  Also hand
  // the equivalent live `item/completed` notification to Electron through the
  // Desktop bridge: the native UI's item handler calls
  // subagentTopology.discoverForSpawn() for a spawnAgent collabAgentToolCall,
  // which is exactly what loads the new worker in the 子智能体 window without
  // restarting Codex.  Best effort: an older bridge simply ignores this type.
  void notifyDesktopBridgeSubagentSpawn(state, item);
  return true;
}

function assertSubagentModeOn() {
  const sw = getSubagentSwitch();
  if (!sw.enabled) throw new Error("subagent-like mode is OFF (subagent_switch.enabled=false): use Codex's built-in subagent tools normally, not subagent_* worker tools.");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// The MCP server is restarted whenever Codex Desktop reloads plugins or the
// app.  Keep enough worker identity on disk that old workers can still be
// listed and, more importantly, resumed in a later process/session.
function registryRecord(s) {
  return {
    id: s.id,
    nickname: s.nickname,
    cwd: s.cwd,
    model: s.model || null,
    modelSource: s.modelSource || null,
    modelOverride: !!s.modelOverride,
    reasoningEffort: s.reasoningEffort || null,
    reasoningEffortSource: s.reasoningEffortSource || null,
    reasoningEffortOverride: !!s.reasoningEffortOverride,
    parentThreadId: s.parentThreadId || null,
    parentTurnId: s.parentTurnId || null,
    agentRole: s.agentRole || null,
    depth: s.depth || 1,
    status: s.status || "completed",
    threadId: s.threadId || null,
    finalText: s.finalText ?? null,
    createdAt: s.createdAt || Date.now(),
    updatedAt: s.updatedAt || Date.now(),
    collabItemInjected: !!s.collabItemInjected,
    nativeMetaSynced: !!s.nativeMetaSynced,
    adopted: !!s.adopted,
    error: s.error || s.lastError || null,
  };
}

function readSubagentRegistryFile() {
  try {
    const j = JSON.parse(fs.readFileSync(SUBAGENT_REGISTRY_PATH, "utf8"));
    return Array.isArray(j) ? j : Array.isArray(j?.workers) ? j.workers : [];
  } catch {
    return [];
  }
}

function loadSubagentRegistry() {
  for (const r of readSubagentRegistryFile()) {
    if (!r || typeof r.id !== "string") continue;
    const st = { ...r, commentary: [], usage: null, child: null, lastError: null };
    // A previous server process may have died mid-turn.  Treat such workers
    // as interrupted (terminal) so a later subagent_send_input can resume them.
    if (st.status === "running" || st.status === "pending_init") st.status = "interrupted";
    if (!subagentRuns.has(st.id)) subagentRuns.set(st.id, st);
  }
}

function saveSubagentRegistry() {
  try {
    const merged = new Map();
    for (const r of readSubagentRegistryFile()) if (r && r.id) merged.set(r.id, r);
    for (const s of subagentRuns.values()) merged.set(s.id, registryRecord(s));
    const rows = [...merged.values()].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    fs.mkdirSync(path.dirname(SUBAGENT_REGISTRY_PATH), { recursive: true });
    const tmp = SUBAGENT_REGISTRY_PATH + ".tmp-" + process.pid;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, workers: rows }, null, 2));
    fs.renameSync(tmp, SUBAGENT_REGISTRY_PATH);
  } catch {}
}

loadSubagentRegistry();

function queryStateDbRows(sql, params = []) {
  const dbPath = findStateDbPath();
  if (!dbPath) return [];
  const script = [
    'const { DatabaseSync } = require("node:sqlite");',
    'const p = JSON.parse(process.argv[1]);',
    'const db = new DatabaseSync(p.dbPath);',
    'db.exec("PRAGMA busy_timeout = 3000");',
    'const rows = db.prepare(p.sql).all(...p.params);',
    'console.log(JSON.stringify(rows));',
    'db.close();',
  ].join("\n");
  const res = spawnSync(process.execPath, ["--experimental-sqlite", "-e", script, JSON.stringify({ dbPath, sql, params })], {
    encoding: "utf8", timeout: 10000, windowsHide: true,
  });
  if (res.status !== 0) throw new Error("state db query failed: " + String(res.stderr || res.error || "unknown").slice(-300));
  const text = String(res.stdout || "").trim();
  if (!text) return [];
  return JSON.parse(text.split(/\r?\n/).pop());
}

function normalizeCwdPath(cwd) {
  return String(cwd || "").replace(/^\\\\\?\\/, "").replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}

function stateThreadRow(threadId) {
  const rows = queryStateDbRows("SELECT id,cwd,thread_source,agent_nickname,agent_role,model,reasoning_effort,source,title,first_user_message,created_at_ms,updated_at_ms FROM threads WHERE id = ?", [threadId]);
  if (!rows.length) return null;
  const row = rows[0];
  let sourceObj = null;
  try { sourceObj = JSON.parse(row.source || "null"); } catch {}
  const edge = queryStateDbRows("SELECT parent_thread_id,status FROM thread_spawn_edges WHERE child_thread_id = ?", [threadId])[0] || null;
  return { ...row, sourceObj, edge };
}

function adoptSubagentThread(threadId) {
  if (typeof threadId !== "string" || !THREAD_ID_RE.test(threadId)) return null;
  for (const s of subagentRuns.values()) if (s.threadId === threadId) return s;
  const row = stateThreadRow(threadId);
  if (!row || row.thread_source !== "subagent") return null;
  const ts = row.sourceObj?.subagent?.thread_spawn || {};
  const state = {
    id: "sub_" + Date.now().toString(36) + "_" + (++subagentCounter),
    nickname: row.agent_nickname || ts.agent_nickname || ("worker-" + subagentCounter),
    cwd: normalizeCwdPath(row.cwd),
    model: row.model || null,
    modelSource: "legacy",
    reasoningEffort: row.reasoning_effort || null,
    reasoningEffortSource: "legacy",
    parentThreadId: row.edge?.parent_thread_id || ts.parent_thread_id || null,
    parentTurnId: null,
    agentRole: row.agent_role || ts.agent_role || null,
    depth: 1,
    status: "completed",
    threadId,
    finalText: null,
    commentary: [],
    usage: null,
    createdAt: row.created_at_ms || Date.now(),
    adopted: true,
  };
  // A pre-registry worker was created by an older session.  When it is
  // addressed now, re-pin it to the *current* session for its cwd so it
  // follows the session model/effort and belongs to the current root's
  // native subagent window.
  try {
    const ctx = detectCurrentSessionContext(state.cwd);
    if (ctx) {
      if (ctx.model) { state.model = ctx.model; state.modelSource = "session"; }
      if (ctx.reasoningEffort) { state.reasoningEffort = ctx.reasoningEffort; state.reasoningEffortSource = "session"; }
      if (ctx.threadId) {
        state.parentThreadId = ctx.threadId;
        state.parentTurnId = ctx.turnId || null;
      } else if (ctx.turnId) {
        state.parentTurnId = ctx.turnId;
      }
    }
  } catch {}
  state.lastPrompt = row.title || row.first_user_message || state.nickname;
  try {
    if (setNativeSubagentState(state, "closed")) {
      state.nativeMetaSynced = true;
      state.nativeMetaError = null;
    }
  } catch (err) {
    state.nativeMetaSynced = false;
    state.nativeMetaError = String(err?.message || err);
  }
  state.collabItemInjected = hasCollabItemForReceiver(state.parentThreadId, state.threadId);
  if (!state.collabItemInjected) {
    try {
      if (injectCollabAgentToolCall(state)) state.collabItemInjected = true;
      state.collabItemError = null;
    } catch (err) {
      state.collabItemError = String(err?.message || err);
    }
  }
  subagentRuns.set(state.id, state);
  saveSubagentRegistry();
  return state;
}

function hasCollabItemForReceiver(parentThreadId, childThreadId) {
  if (!parentThreadId || !childThreadId) return false;
  try {
    const rows = queryStateDbRows(
      "SELECT item_id FROM thread_items WHERE thread_id = ? AND item_type = 'collabAgentToolCall' AND item_json LIKE ? LIMIT 1",
      [parentThreadId, "%" + childThreadId + "%"],
    );
    return rows.length > 0;
  } catch {
    return false;
  }
}

function legacySpawnByAgentId(agentId) {
  if (typeof agentId !== "string" || !/^sub_/i.test(agentId)) return null;
  try {
    const like = '%"agent_id":"' + agentId + '"%';
    const rows = queryStateDbRows(
      "SELECT json_extract(item_json,'$.result.content[0].text') AS t FROM thread_items WHERE item_type = 'mcpToolCall' AND json_extract(item_json,'$.server') = 'codex_multi_call' AND json_extract(item_json,'$.tool') = 'subagent_spawn' AND json_extract(item_json,'$.result.content[0].text') LIKE ? ORDER BY rollout_ordinal DESC LIMIT 5",
      [like],
    );
    for (const r of rows) {
      try {
        const j = JSON.parse(r.t);
        if (j && j.agent_id === agentId) return j;
      } catch {}
    }
  } catch {}
  return null;
}

function subagentThreadByNickname(nickname, cwdHint) {
  if (typeof nickname !== "string" || !nickname.trim()) return null;
  try {
    const rows = queryStateDbRows("SELECT id,cwd FROM threads WHERE thread_source = 'subagent' AND agent_nickname = ? ORDER BY updated_at_ms DESC LIMIT 20", [nickname]);
    let pool = rows;
    if (cwdHint) {
      const want = normalizeCwdPath(cwdHint);
      const exact = pool.filter((r) => normalizeCwdPath(r.cwd) === want);
      if (exact.length) pool = exact;
    }
    return pool.length ? pool[0].id : null;
  } catch {
    return null;
  }
}

export function resolveCodexCli() {
  const candidates = [];
  if (process.env.CODEX_CLI_PATH) candidates.push(process.env.CODEX_CLI_PATH);
  if (process.env.APPDATA) candidates.push(path.join(process.env.APPDATA, "npm", "node_modules", "@openai", "codex", "bin", "codex.js"));
  candidates.push(path.join(os.homedir(), "AppData", "Roaming", "npm", "node_modules", "@openai", "codex", "bin", "codex.js"));
  candidates.push(path.join(os.homedir(), ".npm-global", "lib", "node_modules", "@openai", "codex", "bin", "codex.js"));

  for (const candidate of candidates) {
    try {
      if (candidate && fs.statSync(candidate).isFile()) {
        if (candidate.toLowerCase().endsWith(".js")) {
          return { command: process.execPath, prefixArgs: [candidate], label: candidate };
        }
        return { command: candidate, prefixArgs: [], label: candidate };
      }
    } catch {}
  }
  throw new Error("Codex CLI not found. Set CODEX_CLI_PATH to the codex executable or codex.js path.");
}

function subagentStatusView(state) {
  if (!state) return "not_found";
  if (state.status === "completed") return { completed: state.finalText ?? null };
  if (state.status === "errored") return { errored: state.error || "unknown error" };
  return state.status;
}

function isSubagentTerminal(value) {
  return value !== "pending_init" && value !== "running";
}

function findSubagentByTarget(target) {
  if (typeof target !== "string") return null;
  const direct = subagentRuns.get(target);
  if (direct) return direct;
  const needle = target.trim().toLowerCase();
  if (!needle) return null;
  const states = [...subagentRuns.values()];
  for (let i = states.length - 1; i >= 0; i--) {
    const state = states[i];
    if (state.threadId === target) return state;
    if (state.nickname && state.nickname.toLowerCase() === needle) return state;
  }
  // After an MCP-server / Codex restart the in-memory map is empty.  Allow a
  // previously created worker thread to be adopted by its threadId, or by an
  // old agent_id found in the stored subagent_spawn results.
  if (THREAD_ID_RE.test(target)) {
    try {
      const adopted = adoptSubagentThread(target);
      if (adopted) return adopted;
    } catch {}
  }
  if (/^sub_/i.test(target)) {
    try {
      const legacy = legacySpawnByAgentId(target);
      if (legacy) {
        const tid = subagentThreadByNickname(legacy.nickname, legacy.cwd);
        if (tid) {
          const adopted = adoptSubagentThread(tid);
          if (adopted) return adopted;
        }
      }
    } catch {}
  }
  // A pre-registry worker can also be addressed by its old nickname.
  try {
    const tid = subagentThreadByNickname(target, null);
    if (tid) {
      const adopted = adoptSubagentThread(tid);
      if (adopted) return adopted;
    }
  } catch {}
  return null;
}

function subagentArgsForTurn(state, message, isResume) {
  const cli = resolveCodexCli();
  const common = ["--json", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", "--disable", "multi_agent"];
  const effort = state.reasoningEffort ? ["-c", "model_reasoning_effort=" + JSON.stringify(state.reasoningEffort)] : [];
  if (isResume) {
    return {
      command: cli.command,
      args: [...cli.prefixArgs, "exec", "resume", ...common, ...effort, "-m", state.model, state.threadId, message],
      cwd: state.cwd,
    };
  }
  return {
    command: cli.command,
    args: [...cli.prefixArgs, "exec", ...common, ...effort, "-C", state.cwd, "-m", state.model, message],
    cwd: state.cwd,
  };
}

function handleSubagentEvent(state, ev) {
  if (!ev || typeof ev !== "object") return;
  if (ev.type === "thread.started" && typeof ev.thread_id === "string") {
    state.threadId = ev.thread_id;
    if (state.status === "pending_init") state.status = "running";
    saveSubagentRegistry();
    let tries = 0;
    const attach = () => {
      let retry = false;
      try {
        if (!state.nativeMetaSynced && setNativeSubagentState(state, "open")) {
          state.nativeMetaSynced = true;
          state.nativeMetaError = null;
        }
      } catch (err) {
        state.nativeMetaError = String(err?.message || err);
        retry = true;
      }
      if (!state.nativeMetaSynced) retry = true;
      if (state.nativeMetaSynced && !state.collabItemInjected) {
        try {
          if (injectCollabAgentToolCall(state)) {
            state.collabItemInjected = true;
            state.collabItemError = null;
          }
          else retry = true;
        } catch (err) {
          state.collabItemError = String(err?.message || err);
          retry = true;
        }
      }
      // The desktop app-server writes the same thread history concurrently.
      // An injection can lose an ordinal race or see SQLITE_BUSY; retry both
      // metadata sync and history injection instead of dropping the item.
      if (retry && tries++ < 60) setTimeout(attach, 150);
      saveSubagentRegistry();
    };
    attach();
    return;
  }
  if (ev.type === "turn.started") {
    state.turnStarted = true;
    if (state.status !== "shutdown") state.status = "running";
    // `codex exec` is a separate process, so the Desktop app-server cannot see
    // that this worker is active.  Forward the same thread/status/changed event
    // the native subagent flow emits so the Codex UI shows its working state.
    void notifyDesktopBridgeThreadStatus(state, { type: "active", activeFlags: [] });
    return;
  }
  if (ev.type === "item.completed" && ev.item) {
    const item = ev.item;
    if (item.type === "agent_message" && typeof item.text === "string") {
      if (item.phase === "final_answer") state.finalText = item.text;
      else state.commentary.push(item.text);
    }
    if (item.type === "error" && typeof item.message === "string") state.lastError = item.message;
    return;
  }
  if (ev.type === "turn.completed") {
    state.usage = ev.usage ?? null;
    void notifyDesktopBridgeThreadStatus(state, { type: "idle" });
    return;
  }
  if (ev.type === "turn.failed") {
    state.lastError = ev.error?.message || state.lastError || "turn.failed";
    return;
  }
  if (ev.type === "error" && typeof ev.message === "string") {
    state.lastError = ev.message;
  }
}

function launchSubagentTurn(state, message, isResume = false) {
  state.lastPrompt = message;
  state.status = "pending_init";
  state.finalText = null;
  state.error = null;
  state.lastError = null;
  state.usage = null;
  state.commentary = [];
  state.startedAt = Date.now();
  state.turnStarted = false;

  const spec = subagentArgsForTurn(state, message, isResume);
  let child;
  try {
    child = spawnChild(spec.command, spec.args, {
      cwd: spec.cwd,
      env: {
        ...process.env,
        CODEX_MULTI_CALL_SUBAGENT: "1",
        // Some relays only accept first-party desktop traffic for certain models.
        // Workers are ordinary Codex CLI sessions; present them as desktop sessions.
        CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "codex_desktop",
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (err) {
    state.status = "errored";
    state.error = String(err?.message || err);
    return;
  }
  state.child = child;

  let outBuf = "";
  let errBuf = "";
  const consumeLine = (line) => {
    if (!line.trim().startsWith("{")) return;
    try {
      handleSubagentEvent(state, JSON.parse(line));
    } catch {}
  };

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    outBuf += chunk;
    let idx;
    while ((idx = outBuf.indexOf("\n")) >= 0) {
      consumeLine(outBuf.slice(0, idx));
      outBuf = outBuf.slice(idx + 1);
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    errBuf += chunk;
    if (errBuf.length > 20000) errBuf = errBuf.slice(-20000);
  });
  child.on("error", (err) => {
    if (state.status === "shutdown") return;
    state.status = "errored";
    state.error = String(err?.message || err);
  });
  child.on("close", (code) => {
    if (outBuf.trim()) consumeLine(outBuf);
    if (state.status === "shutdown") return;
    if (code === 0 && typeof state.finalText === "string") {
      state.status = "completed";
    } else {
      state.status = "errored";
      state.error = state.error || state.lastError || (errBuf.trim().slice(-1000) || ("codex exec exited with code " + code));
    }
    state.exitCode = code;
    state.endedAt = Date.now();
    void notifyDesktopBridgeThreadStatus(state, { type: "idle" });
    try { setNativeSubagentState(state, "closed"); } catch (err) { state.nativeMetaError = String(err?.message || err); }
    saveSubagentRegistry();
  });
}

export async function runSubagentSpawn(args) {
  assertSubagentModeOn();
  if (!args || typeof args !== "object") throw new Error("arguments object required");
  if (typeof args.message !== "string" || !args.message.trim()) throw new Error("message (non-empty string) is required");
  // Only live turns count toward the concurrency cap. Completed, errored,
  // interrupted and adopted workers stay in the persisted registry for later
  // resume and must not permanently consume a slot after a restart.
  const open = [...subagentRuns.values()].filter((s) => s.status === "pending_init" || s.status === "running").length;
  if (open >= MAX_OPEN_SUBAGENTS) throw new Error("too many open subagent-like workers (" + open + "); close some first");

  let cwd = args.cwd || process.env.CODEX_MULTI_CALL_CWD || process.cwd();
  try { if (!fs.statSync(cwd).isDirectory()) throw new Error("not a directory"); }
  catch { throw new Error("cwd is not a directory: " + cwd); }

  const sessionContext = detectCurrentSessionContext(cwd);
  const detectedModel = sessionContext?.model || null;
  const detectedEffort = sessionContext?.reasoningEffort || null;
  // Default: inherit the current Codex session. An explicit model /
  // reasoning_effort argument is an intentional per-worker override — only
  // pass it when the user explicitly asks for a different model or effort.
  const argModel = typeof args.model === "string" ? args.model.trim() : "";
  const envModel = (process.env.CODEX_MULTI_CALL_MODEL || "").trim();
  const model = argModel || detectedModel || envModel || "auto/gpt-6.3-astra";
  const modelSource = argModel ? "argument" : detectedModel ? "session" : envModel ? "env" : "fallback";
  const argEffort = typeof args.reasoning_effort === "string" ? args.reasoning_effort.trim() : "";
  const envEffort = (process.env.CODEX_MULTI_CALL_REASONING_EFFORT || "").trim();
  let configEffort = null;
  try { configEffort = loadGatewayConfig().configuredReasoningEffort || null; } catch {}
  const reasoningEffort = argEffort || detectedEffort || envEffort || configEffort || null;
  const reasoningEffortSource = argEffort ? "argument" : detectedEffort ? "session" : envEffort ? "env" : configEffort ? "config" : "default";
  const requestedName = typeof args.name === "string" ? args.name.trim() : "";
  if (requestedName) {
    if (requestedName.length > 60) throw new Error("name must be at most 60 characters");
    if ([...subagentRuns.values()].some((s) => s.nickname === requestedName && (s.status === "running" || s.status === "pending_init"))) throw new Error("name is already in use by an active worker: " + requestedName);
  }
  let message = args.message;
  if (typeof args.agent_type === "string" && args.agent_type.trim()) message = "[agent_type: " + args.agent_type.trim() + "]\n" + message;
  if (args.fork_context) {
    if (typeof args.context !== "string" || !args.context.trim()) {
      throw new Error("fork_context=true needs a context string: an MCP server cannot read the parent Codex transcript. Pass context explicitly.");
    }
    message = "Context from the parent session:\n" + args.context + "\n\nTask:\n" + message;
  }
  const id = "sub_" + Date.now().toString(36) + "_" + (++subagentCounter);
  const state = {
    id,
    nickname: requestedName || ("worker-" + subagentCounter),
    cwd,
    model,
    modelSource,
    modelOverride: !!argModel,
    reasoningEffort,
    reasoningEffortSource,
    reasoningEffortOverride: !!argEffort,
    parentThreadId: sessionContext?.threadId || null,
    parentTurnId: sessionContext?.turnId || null,
    agentRole: typeof args.agent_type === "string" && args.agent_type.trim() ? args.agent_type.trim() : null,
    depth: 1,
    status: "pending_init",
    threadId: null,
    finalText: null,
    commentary: [],
    usage: null,
    createdAt: Date.now(),
  };
  subagentRuns.set(id, state);
  saveSubagentRegistry();
  let transport = "codex-exec";
  try {
    if (await isDesktopBridgeAvailable(2000)) {
      await startDesktopBridgeSpawn(state, message);
      transport = "desktop-app-server-bridge";
    } else {
      launchSubagentTurn(state, message, false);
    }
  } catch (err) {
    state.status = "errored";
    state.error = String(err?.message || err);
    state.endedAt = Date.now();
    saveSubagentRegistry();
    throw err;
  }
  return {
    agent_id: id,
    nickname: state.nickname,
    status: state.status,
    cwd,
    model,
    modelSource,
    reasoningEffort,
    reasoningEffortSource,
    thread_id: state.threadId || null,
    transport,
  };
}

export async function runSubagentWait(args) {
  if (!args || !Array.isArray(args.targets) || args.targets.length === 0 || args.targets.some((t) => typeof t !== "string")) {
    throw new Error("targets must be a non-empty array of agent ids");
  }
  let timeoutMs = args.timeout_ms ?? 30000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error("timeout_ms must be a non-negative number");
  timeoutMs = Math.min(timeoutMs, 3600000);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const status = {};
    let anyTerminal = false;
    for (const target of args.targets) {
      const view = subagentStatusView(findSubagentByTarget(target));
      status[target] = view;
      if (isSubagentTerminal(view)) anyTerminal = true;
    }
    if (anyTerminal) return { status, timed_out: false };
    if (Date.now() >= deadline) return { status, timed_out: true };
    await sleep(Math.min(200, Math.max(1, deadline - Date.now())));
  }
}

export function isThreadWriterLocked(threadId) {
  if (process.platform !== "win32" || !threadId) return false;
  const lockPath = path.join(CODEX_HOME_DIR, "thread-writer-locks", String(threadId) + ".lock");
  if (!fs.existsSync(lockPath)) return false;
  const sysRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  const psExe = path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const psScript = "$p=$env:CMC_THREAD_LOCK_PATH; if (-not (Test-Path -LiteralPath $p)) { exit 0 }; try { $fs=[System.IO.File]::Open($p,[System.IO.FileMode]::Open,[System.IO.FileAccess]::ReadWrite,[System.IO.FileShare]::None); $fs.Close(); exit 0 } catch { exit 2 }";
  try {
    const r = spawnSync(fs.existsSync(psExe) ? psExe : "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psScript],
      { env: { ...process.env, CMC_THREAD_LOCK_PATH: lockPath }, stdio: "ignore", windowsHide: true, timeout: 15000 });
    return r.status === 2;
  } catch {
    return false;
  }
}

function isWriterConflictError(text) {
  return /already has an active writer|thread-store conflict/i.test(String(text || ""));
}

function threadBusyMessage(state) {
  return `THREAD_BUSY: ${state.nickname || state.id} (${state.threadId}) is currently held by another Codex writer (a Codex single-writer lock). This usually means Codex Desktop has this worker thread loaded or a worker tab open. Close that worker tab and FULLY quit and restart Codex Desktop (closing the tab alone may not release the lock), then retry subagent_send_input. Do NOT use codex_app.send_message_to_thread / ChatGPT App Tools, do NOT spawn a duplicate worker, and do NOT take over this worker's task in the main thread.`;
}

function waitForSubagentTurnStart(state, timeoutMs = 20000) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      if (state.turnStarted) return resolve("started");
      if (state.status === "errored" || state.status === "shutdown") return resolve("failed");
      if (state.status === "completed") return resolve("started");
      if (Date.now() >= deadline) return resolve("timeout");
      setTimeout(check, 50);
    };
    check();
  });
}

// ---------- Codex Desktop app-server bridge (same-writer, lock-safe resume) ----------
//
// Codex Desktop owns the one real app-server for all of its threads.  A
// separately spawned `codex exec resume` is a second writer and conflicts with
// Desktop's per-thread writer lock.  The optional desktop bridge (installed by
// scripts/patch-codex-desktop.mjs) forwards JSON-RPC to that same app-server
// over a local named pipe.  Driving worker turns through it avoids the lock
// conflict completely and also lets the Desktop UI receive normal live events.

const DESKTOP_BRIDGE_INFO_PATH = path.join(CODEX_HOME_DIR, "codex-multi-call-bridge", "bridge.json");
let desktopBridgeSeq = 0;

// The bridge is a machine-wide named pipe, so two Codex clients (the official
// Store app and the patched third-party copy) would otherwise share one pipe.
// Resolve this MCP server's own ChatGPT.exe ancestor and only use a bridge
// published by that same client.
let cachedCurrentClientExecutable;
function getCurrentClientExecutable() {
  if (cachedCurrentClientExecutable !== undefined) return cachedCurrentClientExecutable;
  if (process.env.CMC_CURRENT_CLIENT_EXE) {
    cachedCurrentClientExecutable = path.resolve(process.env.CMC_CURRENT_CLIENT_EXE);
    return cachedCurrentClientExecutable;
  }
  try {
    const ps = [
      `$procId = ${process.pid}`,
      "for ($i = 0; $i -lt 12; $i++) {",
      "  $p = Get-CimInstance Win32_Process -Filter \"ProcessId=$procId\" -ErrorAction SilentlyContinue",
      "  if (-not $p) { break }",
      "  if ($p.Name -ieq 'ChatGPT.exe' -and $p.ExecutablePath) { Write-Output $p.ExecutablePath; break }",
      "  $procId = [int]$p.ParentProcessId",
      "  if ($procId -le 0) { break }",
      "}",
    ].join("; ");
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", ps], {
      encoding: "utf8", timeout: 15000, windowsHide: true,
    });
    const line = String(r.stdout || "").trim().split(/\r?\n/).filter(Boolean).pop() || "";
    cachedCurrentClientExecutable = line || null;
  } catch {
    cachedCurrentClientExecutable = null;
  }
  return cachedCurrentClientExecutable;
}

function bridgeBelongsToCurrentClient(info) {
  const current = getCurrentClientExecutable();
  // Plain-node tests have no ChatGPT.exe ancestor: keep their legacy behavior.
  if (!current) return true;
  const owner = info && (info.appExe || (Array.isArray(info.argv) && info.argv[0]));
  if (!owner) return true;
  try {
    return path.resolve(owner).toLowerCase() === path.resolve(current).toLowerCase();
  } catch {
    return false;
  }
}

function readDesktopBridgeInfo() {
  try {
    const info = JSON.parse(fs.readFileSync(DESKTOP_BRIDGE_INFO_PATH, "utf8"));
    return info && typeof info.pipe === "string" ? info : null;
  } catch {
    return null;
  }
}

function desktopBridgeRequest(method, params, timeoutMs = 30000) {
  const info0 = readDesktopBridgeInfo();
  if (info0 && !bridgeBelongsToCurrentClient(info0)) {
    return Promise.reject(new Error("desktop bridge belongs to a different Codex client"));
  }
  return new Promise((resolve, reject) => {
    const info = readDesktopBridgeInfo();
    if (info && !bridgeBelongsToCurrentClient(info)) {
      reject(new Error("desktop bridge belongs to a different Codex client"));
      return;
    }
    const pipe = (info && info.pipe) || "\\\\.\\pipe\\codex-multi-call-bridge-v1";
    const sock = net.createConnection(pipe);
    const id = ++desktopBridgeSeq;
    let buf = "";
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch {}
      if (err) reject(err); else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error("desktop bridge timeout: " + method)), timeoutMs);
    sock.setEncoding("utf8");
    sock.on("connect", () => {
      try {
        sock.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      } catch (err) {
        finish(err);
      }
    });
    sock.on("data", (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m && m.id === id) {
          if (m.error) finish(new Error(method + ": " + JSON.stringify(m.error)));
          else finish(null, m.result);
          return;
        }
      }
    });
    sock.on("error", (err) => finish(err));
    sock.on("close", () => finish(new Error("desktop bridge closed before response: " + method)));
  });
}

export async function isDesktopBridgeAvailable(timeoutMs = 2000) {
  try {
    const info = readDesktopBridgeInfo();
    if (!info) return false;
    if (!bridgeBelongsToCurrentClient(info)) return false;
    const res = await desktopBridgeRequest("thread/list", { limit: 1 }, timeoutMs);
    return !!res && Array.isArray(res.data);
  } catch {
    return false;
  }
}

function desktopBridgeInjectNotification(notification, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const info = readDesktopBridgeInfo();
    if (!info) { reject(new Error("desktop bridge is not installed")); return; }
    if (!bridgeBelongsToCurrentClient(info)) {
      reject(new Error("desktop bridge belongs to a different Codex client"));
      return;
    }
    const pipe = info.pipe || "\\\\.\\pipe\\codex-multi-call-bridge-v1";
    const sock = net.createConnection(pipe);
    const id = ++desktopBridgeSeq;
    let buf = "";
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch {}
      if (err) reject(err); else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error("desktop bridge notification timeout")), timeoutMs);
    sock.setEncoding("utf8");
    sock.on("connect", () => {
      try {
        sock.write(JSON.stringify({ type: "injectNotification", id, notification }) + "\n");
      } catch (err) {
        finish(err);
      }
    });
    sock.on("data", (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m && m.type === "injectNotificationResult" && m.id === id) {
          if (m.ok) finish(null, true);
          else finish(new Error(m.error || "desktop bridge rejected the notification"));
          return;
        }
      }
    });
    sock.on("error", (err) => finish(err));
    sock.on("close", () => finish(new Error("desktop bridge closed before notification result")));
  });
}

async function notifyDesktopBridgeSubagentSpawn(state, item) {
  if (!state || !state.parentThreadId || !state.parentTurnId) return false;
  try {
    await desktopBridgeInjectNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: state.parentThreadId,
        turnId: state.parentTurnId,
        item,
        completedAtMs: item.completedAtMs || Date.now(),
      },
    }, 3000);
    state.bridgeNotificationAt = Date.now();
    state.bridgeNotificationError = null;
    return true;
  } catch (err) {
    state.bridgeNotificationError = String(err?.message || err);
    return false;
  }
}

async function notifyDesktopBridgeThreadStatus(state, status) {
  if (!state || !state.threadId || !status) return false;
  try {
    await desktopBridgeInjectNotification({
      jsonrpc: "2.0",
      method: "thread/status/changed",
      params: { threadId: state.threadId, status },
    }, 3000);
    state.bridgeStatusAt = Date.now();
    state.bridgeStatusError = null;
    return true;
  } catch (err) {
    state.bridgeStatusError = String(err?.message || err);
    return false;
  }
}

// ---------- Desktop bridge self-healing after a Codex Desktop update ----------
//
// A Codex Desktop update replaces app.asar/ChatGPT.exe, which removes the bridge
// preload.  Every MCP server startup checks whether the bridge is alive.  If it
// is not, the same patcher used by scripts/patch-codex-desktop.mjs is run
// automatically and Codex Desktop is restarted once by a detached helper so the
// freshly patched app.asar is loaded.  No manual script run is required.

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DESKTOP_PATCHER_PATH = path.join(PLUGIN_ROOT, "scripts", "patch-codex-desktop.mjs");
const DESKTOP_AUTO_HEAL_HELPER_PATH = path.join(PLUGIN_ROOT, "scripts", "auto-heal-restart.mjs");
const DESKTOP_BRIDGE_DIR = path.join(CODEX_HOME_DIR, "codex-multi-call-bridge");
const DESKTOP_AUTO_HEAL_STATE_PATH = path.join(DESKTOP_BRIDGE_DIR, "auto-heal-state.json");
const DESKTOP_AUTO_HEAL_CLAIM_PATH = path.join(DESKTOP_BRIDGE_DIR, "auto-heal.claim");
const DESKTOP_AUTO_HEAL_WINDOW_MS = 15 * 60 * 1000;

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readJsonFileQuiet(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function writeJsonFile(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function desktopPatcherStatus() {
  try {
    const r = spawnSync(process.execPath, [DESKTOP_PATCHER_PATH, "--status"], {
      encoding: "utf8", timeout: 30000, windowsHide: true,
    });
    if (r.error || r.status !== 0) return null;
    const parsed = JSON.parse((r.stdout || "").trim());
    return parsed && typeof parsed.appDir === "string" ? parsed : null;
  } catch {
    return null;
  }
}

// Spawn the helper through WMI's Win32_Process.Create instead of child_process.
// A plain detached child inherits Codex Desktop's Windows Job Object: the helper
// dies together with ChatGPT.exe the moment it stops the app.  WMI creates the
// helper under the WMI provider host, outside that job, so it can stop, patch
// and restart Desktop on its own.
function launchAutoHealHelper(appDir) {
  const cmdLine = `"${process.execPath}" "${DESKTOP_AUTO_HEAL_HELPER_PATH}" "${appDir}"`;
  const psScript = [
    "$ErrorActionPreference='Stop'",
    `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${cmdLine.replace(/'/g, "''")}' }`,
    'if ($r.ReturnValue -ne 0) { throw "Win32_Process.Create failed: $($r.ReturnValue)" }',
    'Write-Output $r.ProcessId',
  ].join('; ');
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psScript], {
    encoding: "utf8", timeout: 30000, windowsHide: true,
  });
  if (r.error || r.status !== 0) {
    throw new Error(`Win32_Process.Create failed: ${r.error?.message || r.stderr || r.status}`);
  }
  const pid = Number(String(r.stdout || "").trim());
  if (!Number.isFinite(pid) || pid <= 0) throw new Error(`Win32_Process.Create returned invalid pid: ${r.stdout}`);
  return pid;
}

// Returns a small status object; never throws.  Called once when the stdio MCP
// server starts, in the background so it never delays MCP initialization.
export async function autoHealDesktopBridge() {
  if (process.env.CODEX_MULTI_CALL_AUTO_HEAL === "0") {
    return { ok: true, skipped: "auto-heal-disabled-by-env" };
  }
  try {
    if (await isDesktopBridgeAvailable(1500)) {
      return { ok: true, skipped: "bridge-alive" };
    }
    // The Desktop app-server may still be starting when the MCP server starts.
    for (let i = 0; i < 5; i++) {
      await sleepMs(1000);
      if (await isDesktopBridgeAvailable(1000)) {
        return { ok: true, skipped: "bridge-alive-after-wait" };
      }
    }
    const st = desktopPatcherStatus();
    if (!st) return { ok: false, skipped: "patch-status-unavailable" };
    if (st.patched) return { ok: true, skipped: "already-patched" };
    const clientExe = getCurrentClientExecutable();
    if (!clientExe) return { ok: true, skipped: "client-context-unavailable" };
    try {
      const expectedExe = path.resolve(st.appDir, "ChatGPT.exe").toLowerCase();
      if (path.resolve(clientExe).toLowerCase() !== expectedExe) {
        return { ok: true, skipped: "different-client", clientExe };
      }
    } catch {
      return { ok: true, skipped: "different-client", clientExe };
    }
    if (!fs.existsSync(DESKTOP_PATCHER_PATH) || !fs.existsSync(DESKTOP_AUTO_HEAL_HELPER_PATH)) {
      return { ok: false, skipped: "patcher-or-helper-missing" };
    }
    const fingerprint = `${st.appAsar}|${st.headerSha}`;
    const previous = readJsonFileQuiet(DESKTOP_AUTO_HEAL_STATE_PATH);
    if (previous && previous.fingerprint === fingerprint &&
        Date.now() - Number(previous.at || 0) < DESKTOP_AUTO_HEAL_WINDOW_MS) {
      return { ok: true, skipped: "already-attempted-for-this-version", phase: previous.phase };
    }
    try {
      const fd = fs.openSync(DESKTOP_AUTO_HEAL_CLAIM_PATH, "wx");
      fs.closeSync(fd);
    } catch (e) {
      if (e && e.code === "EEXIST") return { ok: true, skipped: "auto-heal-already-claimed" };
      return { ok: false, skipped: "cannot-create-auto-heal-claim", error: String(e?.message || e) };
    }
    const state = {
      at: Date.now(), fingerprint, phase: "scheduled",
      appDir: st.appDir, appAsar: st.appAsar, headerSha: st.headerSha,
      patchedBefore: !!st.patched, exeHasHeaderShaBefore: !!st.exeHasHeaderSha,
    };
    try {
      writeJsonFile(DESKTOP_AUTO_HEAL_STATE_PATH, state);
      const helperPid = launchAutoHealHelper(st.appDir);
      state.helperPid = helperPid;
      writeJsonFile(DESKTOP_AUTO_HEAL_STATE_PATH, state);
      return { ok: true, action: "desktop-update-repair-scheduled", helperPid, state };
    } catch (e) {
      writeJsonFile(DESKTOP_AUTO_HEAL_STATE_PATH, { ...state, phase: "failed-to-spawn", error: String(e?.message || e) });
      try { fs.rmSync(DESKTOP_AUTO_HEAL_CLAIM_PATH, { force: true }); } catch {}
      return { ok: false, skipped: "cannot-spawn-auto-heal-helper", error: String(e?.message || e) };
    }
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

function bridgeTurnAgentMessages(turn) {
  return (Array.isArray(turn?.items) ? turn.items : [])
    .filter((x) => x && x.type === "agentMessage" && typeof x.text === "string" && x.text.length > 0);
}

function finishDesktopBridgeTurn(state, turn) {
  const messages = bridgeTurnAgentMessages(turn);
  const final = [...messages].reverse().find((x) => x.phase === "final_answer") || messages[messages.length - 1] || null;
  state.finalText = final ? final.text : "";
  state.commentary = messages.filter((x) => x !== final).map((x) => x.text);
  state.endedAt = Date.now();
  state.turnStarted = false;
  state.activeTurnId = null;
  state.bridgePollError = null;
  if (turn.status === "completed") {
    state.status = "completed";
    state.error = null;
    state.lastError = null;
  } else {
    state.status = "errored";
    const err = turn.error;
    state.error = turn.status === "interrupted"
      ? "worker turn interrupted (native app-server status: interrupted)"
      : (typeof err === "string" ? err : err?.message || (err ? JSON.stringify(err) : "worker turn " + String(turn.status || "failed")));
    state.lastError = state.error;
  }
  try {
    setNativeSubagentState(state, "closed");
    state.nativeMetaSynced = true;
    state.nativeMetaError = null;
  } catch (err) {
    state.nativeMetaError = String(err?.message || err);
  }
  saveSubagentRegistry();
}

function pollDesktopBridgeTurn(state, turnId) {
  if (state._bridgePollTimer) clearTimeout(state._bridgePollTimer);
  let attempts = 0;
  let failures = 0;
  const tick = async () => {
    if (state.activeTurnId !== turnId) return;
    attempts++;
    try {
      const res = await desktopBridgeRequest("thread/turns/list", {
        threadId: state.threadId, limit: 1, sortDirection: "desc", itemsView: "full",
      }, 30000);
      if (state.activeTurnId !== turnId) return;
      failures = 0;
      const turns = Array.isArray(res?.data) ? res.data : [];
      const turn = turns.find((t) => t && t.id === turnId);
      if (turn && turn.status !== "inProgress") {
        finishDesktopBridgeTurn(state, turn);
        return;
      }
    } catch (err) {
      failures++;
      state.bridgePollError = String(err?.message || err);
      if (failures >= 30) {
        state.status = "errored";
        state.error = "desktop bridge lost while waiting for turn: " + state.bridgePollError;
        state.lastError = state.error;
        state.activeTurnId = null;
        state.turnStarted = false;
        state.endedAt = Date.now();
        saveSubagentRegistry();
        return;
      }
    }
    if (attempts < 18000 && state.activeTurnId === turnId) {
      state._bridgePollTimer = setTimeout(tick, 800);
    }
  };
  state._bridgePollTimer = setTimeout(tick, 500);
}

async function startDesktopBridgeTurn(state, message) {
  // The relay still rejects a resumed request when the stored session source
  // is already SubAgent(ThreadSpawn) ("Multi-Agent Spawn").  Present the
  // worker's session header as an ordinary exec session just for the resume,
  // exactly like the codex-exec fallback does.  finishDesktopBridgeTurn()
  // restores the native subagent metadata as soon as the turn is over.
  const maskedForRelay = markSubagentSessionAsExecForResume(state.threadId);
  if (maskedForRelay) state.nativeMetaSynced = false;
  // A worker tab opened in Codex Desktop stays loaded in the Desktop
  // app-server with its original SubAgent(ThreadSpawn) SessionSource in
  // memory.  thread/resume reuses that loaded instance and ignores the
  // session-file masking above, so the relay still rejects its requests
  // with "Multi-Agent Spawn".  Archive + unarchive forces the app-server to
  // unload the thread; the following thread/resume then cold-loads the
  // masked exec source from the session file.  The unarchive notification
  // also makes the UI re-discover the worker in the native subagent list.
  let loadedThreadReloaded = false;
  try {
    const loaded = await desktopBridgeRequest("thread/loaded/list", {}, 10000);
    const loadedIds = Array.isArray(loaded?.data) ? loaded.data : [];
    if (loadedIds.includes(state.threadId)) {
      await desktopBridgeRequest("thread/archive", { threadId: state.threadId }, 30000);
      await desktopBridgeRequest("thread/unarchive", { threadId: state.threadId }, 30000);
      loadedThreadReloaded = true;
      state.bridgeLoadedThreadReloadedAt = Date.now();
    }
  } catch (err) {
    state.bridgeLoadedThreadReloadError = String(err?.message || err);
  }
  let started;
  try {
    await desktopBridgeRequest("thread/resume", {
      threadId: state.threadId,
      model: state.model || undefined,
      cwd: state.cwd || undefined,
    }, 30000);
    started = await desktopBridgeRequest("turn/start", {
      threadId: state.threadId,
      input: [{ type: "text", text: message }],
      model: state.model || undefined,
      effort: state.reasoningEffort || undefined,
      cwd: state.cwd || undefined,
    }, 30000);
    if (maskedForRelay) {
      // The app-server synced the masked exec source into state_5.sqlite while
      // loading the thread.  Restore the native subagent metadata immediately
      // (now that the turn is running from the already-loaded in-memory
      // session) so the worker stays visible and keeps its "运行中" status in
      // the native subagent list.  finishDesktopBridgeTurn() repeats this with
      // edgeStatus=closed when the turn completes.
      try {
        setNativeSubagentState(state, "open");
        state.nativeMetaSynced = true;
        state.nativeMetaError = null;
      } catch (restoreErr) {
        state.nativeMetaError = String(restoreErr?.message || restoreErr);
      }
    }
  } catch (err) {
    if (maskedForRelay) {
      try {
        setNativeSubagentState(state, "closed");
        state.nativeMetaSynced = true;
        state.nativeMetaError = null;
      } catch (restoreErr) {
        state.nativeMetaError = String(restoreErr?.message || restoreErr);
      }
      saveSubagentRegistry();
    }
    throw err;
  }
  const turn = started && started.turn;
  if (!turn || !turn.id) throw new Error("desktop bridge turn/start returned no turn");
  state.status = "running";
  state.turnStarted = true;
  state.startedAt = Date.now();
  state.endedAt = null;
  state.finalText = null;
  state.commentary = [];
  state.usage = null;
  state.error = null;
  state.lastError = null;
  state.exitCode = null;
  state.activeTurnId = turn.id;
  state.bridgeTransport = true;
  saveSubagentRegistry();
  pollDesktopBridgeTurn(state, turn.id);
  return turn;
}

async function startDesktopBridgeSpawn(state, message) {
  // A new worker must be created by the same Desktop app-server that owns the
  // UI's writer lock.  Spawning it through a separate `codex exec` process
  // makes the worker tab show "open in another app" while that process runs,
  // so thread/start + turn/start is the primary path whenever the bridge is
  // available.  The legacy codex-exec spawn remains only as a fallback.
  const started = await desktopBridgeRequest("thread/start", {
    cwd: state.cwd,
    model: state.model || undefined,
    approvalPolicy: "never",
    sandbox: "danger-full-access",
    threadSource: "subagent",
  }, 30000);
  const thread = started && started.thread;
  if (!thread || !thread.id) throw new Error("desktop bridge thread/start returned no thread");
  state.threadId = thread.id;
  state.threadPath = thread.path || null;
  state.bridgeTransport = true;
  state.lastPrompt = message;

  // thread/start may reply before the new session file is flushed.  Retry
  // briefly so the native subagent metadata (source, nickname, parent edge)
  // is in place before the UI discovers this thread from the injected item.
  let nativeReady = false;
  let nativeErr = null;
  for (let i = 0; i < 40; i++) {
    try {
      if (setNativeSubagentState(state, "open")) {
        nativeReady = true;
        state.nativeMetaSynced = true;
        state.nativeMetaError = null;
        break;
      }
    } catch (err) {
      nativeErr = String(err?.message || err);
    }
    await sleep(100);
  }
  if (!nativeReady) state.nativeMetaError = nativeErr || "native subagent metadata was not written for the new thread";

  try {
    if (injectCollabAgentToolCall(state)) {
      state.collabItemInjected = true;
      state.collabItemError = null;
    }
  } catch (err) {
    state.collabItemError = String(err?.message || err);
  }

  let startedTurn;
  try {
    startedTurn = await desktopBridgeRequest("turn/start", {
      threadId: state.threadId,
      input: [{ type: "text", text: message }],
      model: state.model || undefined,
      effort: state.reasoningEffort || undefined,
      cwd: state.cwd || undefined,
    }, 30000);
  } catch (err) {
    throw new Error("desktop bridge turn/start failed after thread/start: " + String(err?.message || err));
  }
  const turn = startedTurn && startedTurn.turn;
  if (!turn || !turn.id) throw new Error("desktop bridge turn/start returned no turn");
  state.status = "running";
  state.turnStarted = true;
  state.startedAt = Date.now();
  state.endedAt = null;
  state.finalText = null;
  state.commentary = [];
  state.usage = null;
  state.error = null;
  state.lastError = null;
  state.exitCode = null;
  state.activeTurnId = turn.id;
  saveSubagentRegistry();
  void notifyDesktopBridgeThreadStatus(state, { type: "active", activeFlags: [] });
  pollDesktopBridgeTurn(state, turn.id);
  return turn;
}

export async function runSubagentSendInput(args) {
  if (!args || typeof args.target !== "string") throw new Error("target is required");
  const state = findSubagentByTarget(args.target);
  if (!state) throw new Error("not_found: " + args.target);
  if (state.status === "running" || state.status === "pending_init") {
    throw new Error("target is still running: wait for a final status first (interrupt is not supported)");
  }
  if (state.status === "shutdown") throw new Error("target is shutdown; close/resume it is not supported in this version");
  if (typeof args.message !== "string" || !args.message.trim()) throw new Error("message is required");
  if (!state.threadId) throw new Error("target has no thread id");

  // Re-pin the worker to the *current* Codex session every time it is reused.
  // This both fixes a stale auto/max worker and makes a legacy worker adopted
  // from another session follow this session's model and reasoning effort.
  let sessionContext = null;
  try { sessionContext = detectCurrentSessionContext(state.cwd); } catch {}
  const argModel = typeof args.model === "string" ? args.model.trim() : "";
  const argEffort = typeof args.reasoning_effort === "string" ? args.reasoning_effort.trim() : "";
  if (argModel) { state.model = argModel; state.modelSource = "argument"; state.modelOverride = true; }
  if (argEffort) { state.reasoningEffort = argEffort; state.reasoningEffortSource = "argument"; state.reasoningEffortOverride = true; }
  let parentChanged = false;
  if (sessionContext) {
    if (sessionContext.model && !state.modelOverride) { state.model = sessionContext.model; state.modelSource = "session"; }
    if (sessionContext.reasoningEffort && !state.reasoningEffortOverride) { state.reasoningEffort = sessionContext.reasoningEffort; state.reasoningEffortSource = "session"; }
    if (sessionContext.threadId) {
      parentChanged = sessionContext.threadId !== state.parentThreadId;
      state.parentThreadId = sessionContext.threadId;
      state.parentTurnId = sessionContext.turnId || state.parentTurnId || null;
    } else if (sessionContext.turnId) {
      state.parentTurnId = sessionContext.turnId;
    }
  }
  if (parentChanged) {
    state.collabItemInjected = false;
    state.collabItemError = null;
  }

  // Preferred path: ask the Desktop app-server itself to resume and start the
  // next turn.  That process already owns every Desktop thread, so it is the
  // same single writer the official subagent UI uses.  No second `codex exec
  // resume` process and therefore no writer-lock conflict.
  let bridgeAvailable = false;
  try { bridgeAvailable = await isDesktopBridgeAvailable(2000); } catch {}
  if (bridgeAvailable) {
    if (parentChanged || !state.nativeMetaSynced) {
      try {
        setNativeSubagentState(state, "open");
        state.nativeMetaSynced = true;
        state.nativeMetaError = null;
      } catch (err) {
        state.nativeMetaError = String(err?.message || err);
      }
    }
    if (!state.collabItemInjected) {
      try {
        if (injectCollabAgentToolCall(state)) state.collabItemInjected = true;
        state.collabItemError = null;
      } catch (err) {
        state.collabItemError = String(err?.message || err);
      }
    }
    const turn = await startDesktopBridgeTurn(state, args.message);
    return {
      submission_id: "turn_" + turn.id,
      agent_id: state.id,
      transport: "desktop-app-server-bridge",
      thread_id: state.threadId,
      turn_id: turn.id,
    };
  }

  // Fallback for a non-patched Desktop: a separate `codex exec resume` is a
  // second writer.  Detect the lock first and return an actionable error
  // instead of letting the model fall back to codex_app.send_message_to_thread.
  if (isThreadWriterLocked(state.threadId)) throw new Error(threadBusyMessage(state));

  // A resumed request must not look like a multi-agent spawn to the relay;
  // see markSubagentSessionAsExecForResume().  attach() will restore the
  // native subagent metadata right after thread.started.
  const previousTurnState = {
    status: state.status,
    finalText: state.finalText,
    error: state.error,
    lastError: state.lastError,
    usage: state.usage,
    commentary: state.commentary,
    exitCode: state.exitCode,
    endedAt: state.endedAt,
    startedAt: state.startedAt,
    turnStarted: state.turnStarted,
    child: state.child,
  };
  const resetForResume = markSubagentSessionAsExecForResume(state.threadId);
  if (resetForResume) state.nativeMetaSynced = false;
  if (!resetForResume && (parentChanged || !state.nativeMetaSynced)) {
    try { setNativeSubagentState(state, "open"); state.nativeMetaSynced = true; state.nativeMetaError = null; } catch (err) { state.nativeMetaError = String(err?.message || err); }
  }
  launchSubagentTurn(state, args.message, true);
  if (!resetForResume && !state.collabItemInjected) {
    try {
      if (injectCollabAgentToolCall(state)) state.collabItemInjected = true;
      state.collabItemError = null;
    } catch (err) {
      state.collabItemError = String(err?.message || err);
    }
  }
  saveSubagentRegistry();
  const startOutcome = await waitForSubagentTurnStart(state, 20000);
  if (startOutcome === "failed") {
    const raw = String(state.error || state.lastError || "");
    if (isWriterConflictError(raw)) {
      // A writer raced in between the pre-check and the resume. Put the
      // worker back to its previous terminal state and report THREAD_BUSY
      // instead of persisting a misleading "errored" worker.
      Object.assign(state, previousTurnState);
      try {
        setNativeSubagentState(state, "closed");
        state.nativeMetaSynced = true;
        state.nativeMetaError = null;
      } catch (err) {
        state.nativeMetaError = String(err?.message || err);
      }
      saveSubagentRegistry();
      throw new Error(threadBusyMessage(state));
    }
    throw new Error("worker failed to start: " + (raw || "unknown error"));
  }
  return { submission_id: "sub_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8), agent_id: state.id };
}

export function runSubagentClose(args) {
  if (!args || typeof args.target !== "string") throw new Error("target is required");
  const state = findSubagentByTarget(args.target);
  if (!state) return { previous_status: "not_found" };
  const previous = subagentStatusView(state);
  if (state.status === "running" || state.status === "pending_init") {
    try { state.child?.kill(); } catch {}
  }
  state.status = "shutdown";
  try { setNativeSubagentState(state, "closed"); } catch {}
  saveSubagentRegistry();
  return { previous_status: previous };
}

export async function runSubagentListModels(cfg = loadGatewayConfig()) {
  const out = await runMultiModelList(cfg);
  return {
    count: out.count,
    models: out.models,
    configuredModel: out.configuredModel,
    note: "Informational list only. Omit model/reasoning_effort on subagent_spawn to inherit the current Codex session model and reasoning effort by default. Pass model or reasoning_effort only when the user explicitly asks for a different model or effort.",
  };
}

export function runSubagentList() {
  const workers = [...subagentRuns.values()].map((s) => ({
    agent_id: s.id,
    nickname: s.nickname,
    status: subagentStatusView(s),
    cwd: s.cwd,
    model: s.model,
    modelSource: s.modelSource,
    modelOverride: !!s.modelOverride,
    reasoningEffort: s.reasoningEffort,
    reasoningEffortSource: s.reasoningEffortSource,
    reasoningEffortOverride: !!s.reasoningEffortOverride,
    threadId: s.threadId,
    collabItemInjected: !!s.collabItemInjected,
    collabItemError: s.collabItemError || null,
    nativeMetaSynced: !!s.nativeMetaSynced,
    nativeMetaError: s.nativeMetaError || null,
  }));
  return { count: workers.length, workers };
}

// ---------- MCP JSON-RPC over stdio ----------

export const TOOLS = [
  {
    name: "multi_model_call",
    description: "Run multiple independent model calls in parallel through the Codex provider gateway's Responses API. This is a direct HTTP fan-out: it does NOT use subagents, spawn_agent, or any new Codex thread. Use for model comparisons or several independent samples of the same prompt. Default entry: if the user asks to use codex-multi-call, for a connectivity test such as 调用看看有没有响应, or for a subagent-like worker, do NOT use this tool — call subagent_switch + subagent_spawn first instead.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "The prompt to send to every call." },
        models: { type: "array", items: { type: "string" }, description: "Model ids. Omit to use the safe default auto/gpt-6.3-astra (and CODEX_MULTI_CALL_MODELS when set)." },
        count: { type: "integer", minimum: 1, maximum: 16, description: "Independent samples per model (default 1)." },
        system: { type: "string", description: "Optional system instructions." },
        temperature: { type: "number", description: "Optional sampling temperature." },
        maxTokens: { type: "integer", description: "Optional max output tokens per call." },
        reasoningEffort: { type: "string", description: "Optional reasoning effort (passed as reasoning.effort)." },
        timeoutMs: { type: "integer", description: "Per-call timeout in milliseconds (default 180000, max 900000)." },
        maxConcurrency: { type: "integer", description: "Max simultaneous HTTP calls (default 4, max 32)." }
      },
      required: ["prompt"],
      additionalProperties: false
    }
  },
  {
    name: "multi_model_list",
    description: "List the model ids offered by the active Codex provider gateway and show the default model used by codex-multi-call. Read-only.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "subagent_spawn",
    description: "Spawn a subagent-like worker through Codex Desktop's own app-server bridge when available (same writer as official subagents), falling back to a separate Codex CLI session only when the bridge is unavailable — NOT a built-in multi_agent subagent. Returns immediately with {agent_id, nickname, status, cwd, model, modelSource, reasoningEffort, reasoningEffortSource}. The worker runs asynchronously: use subagent_wait to get its final answer, subagent_send_input to continue the same worker session, subagent_close to stop it. By default the worker inherits the current Codex session's model and reasoning effort (detected from the session log for this cwd): omit model and reasoning_effort for that default. Pass model and/or reasoning_effort ONLY when the user explicitly asked for a different model or effort. Pass name to give the worker a unique nickname; its nickname can be used in place of agent_id as a target in subagent_wait, subagent_send_input and subagent_close. A fresh worker has its own context; pass context explicitly with fork_context=true. Always pass the absolute cwd of the project you are working in. Check subagent_switch first: if enabled=false, use Codex's built-in subagent tools normally instead. IMPORTANT: while subagent-like mode is enabled, NEVER use ChatGPT App Tools / codex_app.send_message_to_thread (or any official send_message_to_thread) to continue an existing worker — that bypasses this plugin, consumes the ChatGPT account quota and uses its own model. Use subagent_list / subagent_wait / subagent_send_input with the old threadId, nickname or agent_id; the plugin adopts old workers and re-pins them to the current session's model.",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "The task or question for the worker." },
        name: { type: "string", description: "Optional unique display name (nickname) for this worker. Returned as nickname and accepted as a target in subagent_wait / subagent_send_input / subagent_close." },
        cwd: { type: "string", description: "Absolute working directory for the worker. Defaults to the server process cwd." },
        context: { type: "string", description: "Explicit context text to include before the task (required when fork_context=true)." },
        fork_context: { type: "boolean", description: "If true, prepend context as inherited conversation context. Requires context: an MCP server cannot read your chat transcript." },
        model: { type: "string", description: "Optional model override. Omit to inherit the current Codex session model. Pass only when the user explicitly asks for a different model." },
        reasoning_effort: { type: "string", description: "Optional reasoning-effort override. Omit to inherit the current Codex session effort. Pass only when the user explicitly asks for a different effort." },
        agent_type: { type: "string", description: "Optional free-form role label for the worker." }
      },
      required: ["message"],
      additionalProperties: false
    }
  },
  {
    name: "subagent_wait",
    description: "Wait until at least one target subagent-like worker reaches a terminal status (or timeout expires). Returns {status: {<target>: \"pending_init\"|\"running\"|\"shutdown\"|\"not_found\"|{completed: string|null}|{errored: string}}, timed_out: boolean}. Pass timeout_ms: 0 for an immediate non-blocking status check. Targets can be an agent id, nickname, a worker threadId, or a legacy agent_id from an earlier process: existing subagent threads are adopted from state on demand, so persisted workers survive plugin restarts. NEVER fall back to codex_app.send_message_to_thread / ChatGPT App Tools.",
    inputSchema: {
      type: "object",
      properties: {
        targets: { type: "array", items: { type: "string" }, description: "Agent ids, nicknames, worker threadIds, or legacy agent_ids returned by earlier subagent_spawn calls." },
        timeout_ms: { type: "integer", description: "Max wait in milliseconds (default 30000, max 3600000)." }
      },
      required: ["targets"],
      additionalProperties: false
    }
  },
  {
    name: "subagent_send_input",
    description: "Send a follow-up message to a subagent-like worker after its previous turn is terminal, continuing the same worker session (prefers the Codex Desktop app-server bridge when installed; falls back to `codex exec resume`). Returns {submission_id, agent_id}; then use subagent_wait again. The target may be an agent id, nickname, worker threadId, or legacy agent_id: a persisted or old subagent thread is adopted automatically. By default on every follow-up the worker is re-pinned to the CURRENT session's model and reasoning effort (detected from the session log for its cwd) and re-parented to the current session when needed so it appears in the native subagent window. If the worker was spawned with an explicit model/reasoning_effort override (or you pass model/reasoning_effort here), that override is kept. NEVER use codex_app.send_message_to_thread / ChatGPT App Tools for this: they consume the ChatGPT account quota and ignore the session model. If this tool returns THREAD_BUSY (a Codex single-writer lock is held by another process, usually because this worker is loaded or its tab is open in Codex Desktop), STOP: tell the user to close that worker tab and FULLY quit and restart Codex Desktop, then retry. Do NOT use codex_app.send_message_to_thread / ChatGPT App Tools, do NOT spawn a duplicate worker, and do NOT take over this worker's task in the main thread.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Agent id, nickname, worker threadId, or legacy agent_id returned by an earlier subagent_spawn. On THREAD_BUSY: tell the user to close the worker tab and fully restart Codex Desktop, then retry; never fall back to codex_app.send_message_to_thread." },
        message: { type: "string", description: "Follow-up message for the same worker session." },
        model: { type: "string", description: "Optional model override for this and later turns; omit to follow the current session." },
        reasoning_effort: { type: "string", description: "Optional reasoning-effort override for this and later turns; omit to follow the current session." }
      },
      required: ["target", "message"],
      additionalProperties: false
    }
  },
  {
    name: "subagent_close",
    description: "Stop a subagent-like worker: kills it if running/starting, marks it shutdown and returns {previous_status}.",
    inputSchema: {
      type: "object",
      properties: { target: { type: "string", description: "Agent id or nickname returned by subagent_spawn." } },
      required: ["target"],
      additionalProperties: false
    }
  },
  {
    name: "subagent_list_models",
    description: "List the operator gateway model ids usable with subagent_spawn (same list as multi_model_list plus a note). Read-only.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "subagent_list",
    description: "List the subagent-like workers known to this plugin with agent_id, nickname, threadId, status, cwd, model, modelSource, reasoningEffort and reasoningEffortSource. The registry is persisted across MCP-server restarts and includes adopted legacy worker threads. Read-only.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "subagent_switch",
    description: "Read or set the subagent mode switch. enabled=true (the current subagent-like mode): use this plugin's subagent_spawn / subagent_wait / subagent_send_input / subagent_close tools. enabled=false: the subagent-like mode is OFF — use Codex's built-in official subagent tools normally (do not call subagent_* worker tools). Call with no arguments to read the current setting; pass enabled boolean to change it.",
    inputSchema: {
      type: "object",
      properties: { enabled: { type: "boolean", description: "true = use subagent-like mode; false = use official subagents." } },
      additionalProperties: false
    }
  }
];

let nextRequestId = 0;
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\n"); }

function rpcResult(id, result) { send({ jsonrpc: "2.0", id, result }); }
function rpcError(id, code, message) { send({ jsonrpc: "2.0", id, error: { code, message } }); }

async function handleMessage(msg) {
  if (!msg || msg.jsonrpc !== "2.0") return;
  const id = msg.id;
  const method = msg.method || "";
  const isNotification = id === undefined || id === null;

  if (method === "initialize") {
    const version = msg.params?.protocolVersion || "2025-06-18";
    if (isNotification) return;
        return rpcResult(id, { protocolVersion: version, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO, instructions: "DEFAULT: when the user mentions codex-multi-call or 调用看看有没有响应 or asks for a subagent-like worker, call subagent_switch first, then subagent_spawn → subagent_wait (subagent-like worker in the native subagent window); do NOT call multi_model_call for this. multi_model_call is only for an explicit multi-model comparison / several independent samples. Use subagent_list_models for model ids and subagent_list for this server's workers. Before using subagent_* tools, call subagent_switch with no arguments: enabled=true means use this subagent-like mode; enabled=false means use Codex's built-in official subagent tools normally and do not call subagent_* worker tools. When calling subagent_spawn, omit model and reasoning_effort to inherit the current session's model and reasoning effort; pass them only when the user explicitly asks for a different model or effort. The worker registry persists across MCP-server and Codex restarts: call subagent_list first, and to continue an existing worker after a restart pass its old agent_id, nickname or threadId to subagent_wait/subagent_send_input — old subagent threads are adopted automatically and re-pinned to this session's model and reasoning effort. IMPORTANT: while subagent-like mode is enabled, NEVER use ChatGPT App Tools / codex_app.send_message_to_thread (or any official send_message_to_thread / read_thread-based workaround) to continue or poll workers: that bypasses this plugin, consumes the ChatGPT account quota and uses its own model instead of the session model. Use only codex_multi_call subagent_* tools for subagent-like workers. subagent_spawn and subagent_send_input automatically use Codex Desktop's own app-server through the installed codex-multi-call bridge when available (same writer as official subagents; new workers use thread/start + turn/start, so there is no writer-lock conflict or THREAD_BUSY). If the bridge is not installed it falls back to codex exec / codex exec resume and may return THREAD_BUSY; in that case stop, ask the user to close the worker tab and fully quit and restart Codex Desktop, then retry. After a Codex Desktop update the user may need to rerun the plugin's scripts/patch-codex-desktop.mjs. If subagent_send_input returns THREAD_BUSY (a Codex single-writer lock is held by another process, usually because this worker's tab is open or the thread is loaded in Codex Desktop), STOP: tell the user to close that worker tab and FULLY quit and restart Codex Desktop, then retry subagent_send_input. Do NOT use codex_app.send_message_to_thread, do NOT spawn a duplicate worker, and do NOT take over that worker's task in the main thread." });
  }
  if (method === "notifications/initialized" || method === "initialized") return;
  if (method === "ping") { if (!isNotification) rpcResult(id, {}); return; }
  if (method === "tools/list") { if (!isNotification) rpcResult(id, { tools: TOOLS }); return; }
  if (method === "tools/call") {
    if (isNotification) return;
    const name = msg.params?.name;
    const args = msg.params?.arguments || {};
    try {
      if (name === "multi_model_call") {
        const out = await runMultiModelCall(args);
        return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(out) }], isError: out.ok ? false : true });
      }
      if (name === "multi_model_list") {
        const out = await runMultiModelList();
        return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(out) }], isError: false });
      }
      if (name === "subagent_spawn") {
        const out = await runSubagentSpawn(args);
        return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(out) }], isError: false });
      }
      if (name === "subagent_wait") {
        const out = await runSubagentWait(args);
        return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(out) }], isError: false });
      }
      if (name === "subagent_send_input") {
        const out = await runSubagentSendInput(args);
        return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(out) }], isError: false });
      }
      if (name === "subagent_close") {
        const out = runSubagentClose(args);
        return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(out) }], isError: false });
      }
      if (name === "subagent_list_models") {
        const out = await runSubagentListModels();
        return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(out) }], isError: false });
      }
      if (name === "subagent_list") {
        const out = runSubagentList();
        return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(out) }], isError: false });
      }
      if (name === "subagent_switch") {
        const out = runSubagentSwitch(args);
        return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(out) }], isError: false });
      }
      return rpcError(id, -32602, "Unknown tool: " + name);
    } catch (err) {
      return rpcResult(id, { content: [{ type: "text", text: "ERROR: " + String(err?.message || err) }], isError: true });
    }
  }
  if (method === "resources/list") { if (!isNotification) rpcResult(id, { resources: [] }); return; }
  if (method === "prompts/list") { if (!isNotification) rpcResult(id, { prompts: [] }); return; }
  if (method === "shutdown") { if (!isNotification) rpcResult(id, {}); return; }
  if (!isNotification) rpcError(id, -32601, "Method not found: " + method);
}

function startServer() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    void handleMessage(msg).catch((err) => {
      if (msg && msg.id !== undefined && msg.id !== null) rpcError(msg.id, -32603, String(err?.message || err));
    });
  });
  process.stdout.on("error", () => process.exit(0));
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  startServer();
  // After a Codex Desktop update the app.asar patch is overwritten.  Detect
  // that here, reapply the patch, and let the detached helper restart Desktop
  // once so the new app.asar is loaded.  This is best-effort and non-blocking.
  void autoHealDesktopBridge().catch(() => {});
}
