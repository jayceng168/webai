// End-to-end smoke test for the subagent-like worker tools (stdio MCP).
// Run: node test/subagent-smoke.mjs

import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { detectCurrentSessionContext } from "../mcp/server.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.join(here, "..", "mcp", "server.mjs");
const repoCwd = process.env.CMC_TEST_CWD || path.resolve(here, "..", "..", "..");
const child = spawn(process.execPath, [serverPath], { stdio: ["pipe", "pipe", "inherit"] });

const pending = new Map();
readline.createInterface({ input: child.stdout }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const waiter = pending.get(msg.id);
  if (waiter) { pending.delete(msg.id); waiter(msg); }
});

let nextId = 0;
function request(method, params) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    pending.set(id, (msg) => (msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result)));
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}
async function call(name, args) {
  const r = await request("tools/call", { name, arguments: args });
  const data = JSON.parse(r.content[0].text);
  assert.equal(r.isError, false, JSON.stringify(data));
  return data;
}

try {
  await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "subagent-smoke", version: "0.1.0" } });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

  const models = await call("subagent_list_models", {});
  assert.ok(models.count > 0);
  const sw = await call("subagent_switch", {});
  assert.equal(sw.enabled, true);

  const workerName = "smoke-worker-" + Date.now().toString(36);
  const s = await call("subagent_spawn", { message: "Reply with exactly the word PONG and nothing else.", cwd: repoCwd, name: workerName });
  const expectedCtx = detectCurrentSessionContext(repoCwd);
  assert.ok(expectedCtx && expectedCtx.model);
  assert.ok(s.agent_id.startsWith("sub_"));
  assert.equal(s.model, expectedCtx.model);
  assert.equal(s.modelSource, "session");
  assert.equal(s.nickname, workerName);
  assert.equal(s.reasoningEffort, expectedCtx.reasoningEffort);
  assert.equal(s.reasoningEffortSource, "session");
  let w = await call("subagent_wait", { targets: [workerName], timeout_ms: 180000 });
  assert.equal(w.timed_out, false);
  assert.equal(w.status[workerName].completed.trim(), "PONG");

  const listed = await call("subagent_list", {});
  const workerInfo = listed.workers.find((x) => x.agent_id === s.agent_id);
  assert.equal(workerInfo.agent_id, s.agent_id);
  assert.ok(workerInfo.threadId, "subagent_list should expose the worker threadId");

  const sessionRoot = path.join(os.homedir(), ".codex", "sessions");
  const findSessionFile = (dir, threadId) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { const hit = findSessionFile(full, threadId); if (hit) return hit; }
      else if (e.name.includes(threadId) && e.name.endsWith(".jsonl")) return full;
    }
    return null;
  };
  const sf = findSessionFile(sessionRoot, workerInfo.threadId);
  assert.ok(sf, "worker session file should exist");
  const h = JSON.parse(fs.readFileSync(sf, "utf8").split(/\r?\n/)[0]);
  assert.equal(h.payload.thread_source, "subagent");
  assert.equal(h.payload.agent_nickname, workerName);
  assert.equal(h.payload.source.subagent.thread_spawn.agent_nickname, workerName);
  assert.ok(h.payload.source.subagent.thread_spawn.parent_thread_id);
  const py = 'import sqlite3,json,sys;c=sqlite3.connect(sys.argv[1]);print(json.dumps([c.execute("select thread_source,agent_nickname from threads where id=?",(sys.argv[2],)).fetchone(),c.execute("select status from thread_spawn_edges where child_thread_id=?",(sys.argv[2],)).fetchone()]))';
  const dbOut = JSON.parse(execFileSync("python", ["-c", py, path.join(os.homedir(), ".codex", "state_5.sqlite"), workerInfo.threadId], { encoding: "utf8" }).trim());
  assert.equal(dbOut[0][0], "subagent");
  assert.equal(dbOut[0][1], workerName);
  assert.ok(dbOut[1]);
  console.log("native subagent-window metadata: thread_spawn source + state rows OK");

  const histPy = "import sqlite3,sys,json;c=sqlite3.connect(sys.argv[1]);r=c.execute(\"select item_json from thread_items where thread_id=? and item_type='collabAgentToolCall' order by rollout_ordinal desc limit 1\",(sys.argv[2],)).fetchone();print(json.dumps(json.loads(r[0]) if r else None))";
  const histOut = JSON.parse(execFileSync("python", ["-c", histPy, path.join(os.homedir(), ".codex", "thread_history_1.sqlite"), expectedCtx.threadId], { encoding: "utf8" }).trim());
  assert.ok(histOut, "collabAgentToolCall should be injected into the parent thread_history");
  assert.equal(histOut.type, "collabAgentToolCall");
  assert.equal(histOut.tool, "spawnAgent");
  assert.ok(histOut.receiverThreadIds.includes(workerInfo.threadId));
  console.log("native subagent-window activity item: collabAgentToolCall OK");

  const si = await call("subagent_send_input", { target: workerName, message: "Now reply with exactly the word SECOND and nothing else." });
  assert.ok(si.submission_id);
  w = await call("subagent_wait", { targets: [workerName], timeout_ms: 180000 });
  console.log("after send_input wait:", JSON.stringify(w));
  assert.equal(w.status[workerName].completed.trim(), "SECOND");

  const c = await call("subagent_close", { target: workerName });
  assert.equal(c.previous_status.completed.trim(), "SECOND");
  console.log("subagent lifecycle: spawn -> wait -> send_input -> wait -> close OK");
  console.log("SUBAGENT SMOKE PASS");
} finally {
  child.stdin.end();
  child.kill();
}
