#!/usr/bin/env node
// Read or set the codex-multi-call subagent mode switch.
// Usage: node bin/mode.mjs [status|on|off]

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const configPath = path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "codex-multi-call-mode.json");

function read() {
  let enabled = true;
  try {
    const j = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (typeof j.enabled === "boolean") enabled = j.enabled;
  } catch {}
  const env = String(process.env.CODEX_MULTI_CALL_SUBAGENT_MODE || "").toLowerCase();
  if (["0", "off", "false", "official"].includes(env)) enabled = false;
  if (["1", "on", "true", "subagent-like"].includes(env)) enabled = true;
  return { enabled, mode: enabled ? "subagent-like" : "official", configPath };
}

function write(enabled) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify({ enabled }, null, 2) + "\n");
}

const arg = String(process.argv[2] || "status").toLowerCase();
if (["on", "enable", "1", "true"].includes(arg)) write(true);
else if (["off", "disable", "0", "false"].includes(arg)) write(false);
else if (!["status", "read"].includes(arg)) {
  console.error("Usage: node bin/mode.mjs [status|on|off]");
  process.exit(1);
}
console.log(JSON.stringify(read()));
