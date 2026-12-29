#!/usr/bin/env node
// Detached helper launched by autoHealDesktopBridge() (mcp/server.mjs).
// A Codex Desktop update replaces app.asar / ChatGPT.exe, so the bridge preload
// is gone.  ChatGPT.exe is locked while running: stop the app, rerun the normal
// patcher for the CURRENT install, then launch the app again.
//
// This helper is intentionally self-contained.  The server launches it through
// WMI Win32_Process.Create (outside Codex Desktop's Windows Job Object), so it
// survives the MCP server being killed together with Codex Desktop.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PATCHER = path.join(HERE, "patch-codex-desktop.mjs");
const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
const BRIDGE_DIR = path.join(CODEX_HOME, "codex-multi-call-bridge");
const STATE_PATH = path.join(BRIDGE_DIR, "auto-heal-state.json");
const CLAIM_PATH = path.join(BRIDGE_DIR, "auto-heal.claim");
const PATCH_STATE_PATH = path.join(BRIDGE_DIR, "patch-state.json");
const LOG_PATH = path.join(BRIDGE_DIR, "auto-heal.log");

const appDir = process.argv[2];
if (!appDir) {
  console.error("usage: node auto-heal-restart.mjs <codex-desktop-app-dir>");
  process.exit(2);
}
const APP_ASAR = path.join(appDir, "resources", "app.asar");
const APP_EXE = path.join(appDir, "ChatGPT.exe");

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function log(message) {
  try {
    fs.mkdirSync(BRIDGE_DIR, { recursive: true });
    fs.appendFileSync(LOG_PATH, `${new Date().toISOString()} [auto-heal] ${message}\n`);
  } catch {}
}
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}
function writeState(value) {
  try {
    fs.mkdirSync(BRIDGE_DIR, { recursive: true });
    fs.writeFileSync(STATE_PATH, JSON.stringify(value, null, 2));
  } catch {}
}
function psQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}
function powershell(command) {
  return spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", command], {
    encoding: "utf8", timeout: 60000, windowsHide: true,
  });
}
function chatGptCount() {
  // Count only this app's ChatGPT.exe. The official Store client is also named
  // ChatGPT.exe and must never be stopped or waited on by this helper.
  const r = powershell(`@(Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" | Where-Object { $_.ExecutablePath -and $_.ExecutablePath -ieq ${psQuote(APP_EXE)} } | Measure-Object).Count`);
  const n = Number(String(r.stdout || "").trim());
  return Number.isFinite(n) ? n : 0;
}
function stopChatGpt() {
  powershell(`Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" | Where-Object { $_.ExecutablePath -and $_.ExecutablePath -ieq ${psQuote(APP_EXE)} } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`);
}

const state = readJson(STATE_PATH) || {};
state.at = Date.now();
state.phase = "restarting";
state.helperStartedAt = Date.now();
state.appDir = appDir;
state.appAsar = APP_ASAR;
writeState(state);
log(`helper started for ${appDir}`);

try {
  sleep(1200);
  log(`stopping Codex Desktop (running=${chatGptCount()})`);
  stopChatGpt();
  for (let i = 0; i < 30; i++) {
    sleep(500);
    if (chatGptCount() === 0) break;
  }
  sleep(1000);
  log(`ChatGPT stopped (running=${chatGptCount()}), running patcher`);

  let patch = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    patch = spawnSync(process.execPath, [PATCHER, "--app", appDir], {
      encoding: "utf8", timeout: 120000, windowsHide: true,
    });
    if (patch.status === 0) break;
    log(`patcher attempt ${attempt} failed (exit=${patch.status}): ${String(patch.stderr || patch.error || "").slice(-800)}`);
    sleep(2000);
  }
  const patchState = readJson(PATCH_STATE_PATH);
  const ok = !!patch && patch.status === 0;
  if (ok) {
    state.phase = "patched";
    state.patchExit = 0;
    if (patchState && patchState.newHeaderSha) {
      state.headerSha = patchState.newHeaderSha;
      state.fingerprint = `${APP_ASAR}|${patchState.newHeaderSha}`;
    }
  } else {
    state.phase = "failed";
    state.patchExit = patch ? patch.status : null;
  }
  state.resultAt = Date.now();
  state.patchStdout = String(patch?.stdout || "").slice(-6000);
  state.patchStderr = String(patch?.stderr || patch?.error || "").slice(-3000);
  writeState(state);
  log(`patcher finished exit=${patch?.status} phase=${state.phase}`);

  sleep(1200);
  if (fs.existsSync(APP_EXE)) {
    const started = powershell(`Start-Process -FilePath ${psQuote(APP_EXE)}`);
    log(`restart Codex Desktop exit=${started.status} ${String(started.stderr || "").slice(-500)}`);
  } else {
    log(`cannot restart: exe missing at ${APP_EXE}`);
  }
} catch (err) {
  state.phase = "failed";
  state.error = String(err?.message || err);
  state.resultAt = Date.now();
  writeState(state);
  log(`helper error: ${state.error}`);
  // If we got as far as stopping the app, still try to bring it back.
  try { if (fs.existsSync(APP_EXE)) powershell(`Start-Process -FilePath ${psQuote(APP_EXE)}`); } catch {}
} finally {
  try { fs.rmSync(CLAIM_PATH, { force: true }); } catch {}
}
