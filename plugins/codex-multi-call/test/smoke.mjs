// End-to-end smoke test for codex-multi-call's MCP server (stdio JSON-RPC).
// Run: node test/smoke.mjs

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const serverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "mcp", "server.mjs");
const child = spawn(process.execPath, [serverPath], { stdio: ["pipe", "pipe", "inherit"] });

const pending = new Map();
readline.createInterface({ input: child.stdout }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const waiter = pending.get(msg.id);
  if (waiter) {
    pending.delete(msg.id);
    waiter(msg);
  }
});

let nextId = 0;
function request(method, params) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    pending.set(id, (msg) => (msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result)));
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

try {
  const init = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0.1.0" } });
  assert.equal(init.serverInfo.name, "codex-multi-call");
  assert.equal(init.capabilities.tools.listChanged, false);
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

  const list = await request("tools/list", {});
  assert.deepEqual(list.tools.map((t) => t.name), ["multi_model_call", "multi_model_list", "subagent_spawn", "subagent_wait", "subagent_send_input", "subagent_close", "subagent_list_models", "subagent_list", "subagent_switch"]);

  const sw = await request("tools/call", { name: "subagent_switch", arguments: {} });
  const swData = JSON.parse(sw.content[0].text);
  assert.equal(typeof swData.enabled, "boolean");
  console.log("subagent_switch:", swData.mode, swData.enabled);

  const models = await request("tools/call", { name: "multi_model_list", arguments: {} });
  const modelData = JSON.parse(models.content[0].text);
  assert.ok(modelData.count > 0);
  console.log("multi_model_list:", modelData.count, "models; default:", modelData.defaultModel);

  const call = await request("tools/call", {
    name: "multi_model_call",
    arguments: { prompt: "Reply with exactly the word PONG and nothing else.", models: ["auto/gpt-6.3-astra"], count: 1, maxTokens: 20, timeoutMs: 120000 }
  });
  assert.equal(call.isError, false);
  const out = JSON.parse(call.content[0].text);
  assert.ok(out.ok);
  assert.equal(out.succeeded, 1);
  assert.equal(out.results[0].text.trim(), "PONG");
  console.log("multi_model_call: OK;", out.results[0].text.trim(), "; durationMs", out.results[0].durationMs);
  console.log("SMOKE PASS");
} finally {
  child.stdin.end();
  child.kill();
}
