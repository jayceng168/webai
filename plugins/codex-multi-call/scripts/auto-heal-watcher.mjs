#!/usr/bin/env node
// Startup watcher for the codex-multi-call Desktop bridge.
//
// MCP servers are started lazily by Codex Desktop when a conversation opens.
// This tiny always-on (per Windows login) process is independent of Codex:
// when the plugin is enabled in config.toml and a Codex Desktop update leaves
// app.asar / ChatGPT.exe unpatched, it launches the same auto-heal helper
// without waiting for any MCP server or conversation.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PATCHER = path.join(HERE, "patch-codex-desktop.mjs");
const HELPER = path.join(HERE, "auto-heal-restart.mjs");
const SYNC = path.join(HERE, "sync-codex-desktop.mjs");
const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
const BRIDGE_DIR = path.join(CODEX_HOME, "codex-multi-call-bridge");
const STATE_PATH = path.join(BRIDGE_DIR, "auto-heal-state.json");
const CLAIM_PATH = path.join(BRIDGE_DIR, "auto-heal.claim");
const SYNC_CLAIM_PATH = path.join(BRIDGE_DIR, "auto-sync.claim");
const LOG_PATH = path.join(BRIDGE_DIR, "auto-heal.log");
const LOCK_PATH = path.join(BRIDGE_DIR, "auto-heal-watcher.lock");
const CONFIG_PATH = path.join(CODEX_HOME, "config.toml");

function log(message) {
  try {
    fs.mkdirSync(BRIDGE_DIR, { recursive: true });
    fs.appendFileSync(LOG_PATH, `${new Date().toISOString()} [watcher] ${message}\n`);
  } catch {}
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function pluginEnabled() {
  try {
    const text = fs.readFileSync(CONFIG_PATH, "utf8");
    const marker = '[plugins."codex-multi-call@codex-multi-call"]';
    const at = text.indexOf(marker);
    if (at < 0) return false;
    const rest = text.slice(at + marker.length);
    const next = rest.search(/\n\s*\[/);
    const block = next >= 0 ? rest.slice(0, next) : rest;
    return /^\s*enabled\s*=\s*true\b/m.test(block);
  } catch {
    return false;
  }
}

function acquireLock() {
  try {
    const old = Number(fs.readFileSync(LOCK_PATH, "utf8").trim());
    if (old && old !== process.pid) {
      try {
        process.kill(old, 0);
        return false;
      } catch {}
    }
  } catch {}
  try {
    fs.mkdirSync(BRIDGE_DIR, { recursive: true });
    fs.writeFileSync(LOCK_PATH, String(process.pid));
    return true;
  } catch {
    return false;
  }
}

function releaseLock() {
  try {
    const pid = Number(fs.readFileSync(LOCK_PATH, "utf8").trim());
    if (pid === process.pid) fs.rmSync(LOCK_PATH, { force: true });
  } catch {}
}

function readPatcherStatus() {
  const r = spawnSync(process.execPath, [PATCHER, "--status"], {
    encoding: "utf8",
    timeout: 20000,
    windowsHide: true,
  });
  if (r.status !== 0) throw new Error(`patcher --status exited ${r.status}: ${String(r.stderr || r.error || "").slice(-500)}`);
  return JSON.parse(String(r.stdout || ""));
}

function readOfficialSyncStatus() {
  const r = spawnSync(process.execPath, [SYNC, "--status"], {
    encoding: "utf8",
    timeout: 40000,
    windowsHide: true,
  });
  if (r.status !== 0) throw new Error(`sync --status exited ${r.status}: ${String(r.stderr || r.error || "").slice(-500)}`);
  return JSON.parse(String(r.stdout || ""));
}

function targetAppRunning(appDir) {
  try {
    const exe = path.join(appDir, "ChatGPT.exe").replace(/'/g, "''");
    const cmd = `@(Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" | Where-Object { $_.ExecutablePath -and $_.ExecutablePath -ieq '${exe}' }).Count`;
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", cmd], {
      encoding: "utf8", timeout: 15000, windowsHide: true,
    });
    return Number(String(r.stdout || "").trim()) > 0;
  } catch {
    return false;
  }
}

function claimForWatcher() {
  try {
    const fd = fs.openSync(CLAIM_PATH, "wx");
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), source: "startup-watcher" }));
    fs.closeSync(fd);
    return true;
  } catch {
    return false;
  }
}

if (!acquireLock()) {
  // Another watcher is already running.
  process.exit(0);
}
process.on("exit", releaseLock);

log(`watcher started (pid=${process.pid})`);

let lastSig = "";
let stablePolls = 0;
let lastTriggerAt = 0;
let lastDisabledLogged = false;
let lastErrorLogged = "";
let lastSyncCheckAt = 0;
let lastSyncTriggerAt = 0;
let lastSyncErrorLogged = "";

function maybeSyncOfficialUpdate(now) {
  if (now - lastSyncCheckAt < 15000) return false;
  lastSyncCheckAt = now;
  try {
    const s = readOfficialSyncStatus();
    if (!s || !s.updateAvailable) {
      lastSyncErrorLogged = "";
      return false;
    }
    // A sync helper is already running.
    if (fs.existsSync(SYNC_CLAIM_PATH)) return true;
    if (now - lastSyncTriggerAt >= 60000) {
      lastSyncTriggerAt = now;
      log(`official Codex update detected (${s.official?.packageVersion || s.official?.appVersion || "new version"}); launching auto-sync`);
      try {
        const child = spawn(process.execPath, [SYNC, "--run"], {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        });
        child.unref();
      } catch (err) {
        log(`failed to launch auto-sync: ${String(err?.message || err)}`);
      }
    }
    return true;
  } catch (err) {
    const msg = String(err?.message || err);
    if (msg !== lastSyncErrorLogged) {
      lastSyncErrorLogged = msg;
      log(`auto-sync status check failed: ${msg}`);
    }
    return false;
  }
}

function tick() {
  try {
    if (!pluginEnabled()) {
      stablePolls = 0;
      if (!lastDisabledLogged) {
        log("codex-multi-call is disabled in config.toml; watcher idle");
        lastDisabledLogged = true;
      }
      return;
    }
    lastDisabledLogged = false;

    // A Microsoft Store update replaces the official WindowsApps package.
    // Bring the latest official app into our patched copy, then patch it and
    // switch to it. This runs before the "already patched" early return below
    // because the old patched copy can still be patched while stale.
    const nowForSync = Date.now();
    if (maybeSyncOfficialUpdate(nowForSync)) return;

    const status = readPatcherStatus();
    if (status.patched) {
      stablePolls = 0;
      lastSig = "";
      lastErrorLogged = "";
      return;
    }
    // Only react when the patched third-party client itself is running.
    // Starting the official Store client must never trigger a stop/restart of
    // the other app (both processes are named ChatGPT.exe).
    if (!targetAppRunning(status.appDir)) {
      stablePolls = 0;
      lastSig = "";
      return;
    }

    const st = fs.statSync(status.appAsar);
    const sig = `${st.mtimeMs}:${st.size}`;
    if (sig === lastSig) stablePolls += 1;
    else {
      lastSig = sig;
      stablePolls = 0;
    }

    const state = readJson(STATE_PATH) || {};
    const now = Date.now();
    const helperRestarting = state.phase === "restarting" && state.at && now - state.at < 120000;
    const failedRecently = state.phase === "failed" && state.resultAt && now - state.resultAt < 600000;
    const cooling = now - lastTriggerAt < 120000;
    const claimExists = fs.existsSync(CLAIM_PATH);

    // Require two identical observations so a half-written update is ignored.
    if (stablePolls >= 1 && !helperRestarting && !failedRecently && !cooling && !claimExists) {
      if (!claimForWatcher()) return;
      const scheduled = { ...state, phase: "scheduled", at: now, source: "startup-watcher", appDir: status.appDir };
      try { fs.writeFileSync(STATE_PATH, JSON.stringify(scheduled, null, 2)); } catch {}
      log(`unpatched Codex Desktop detected by startup watcher (${status.appAsar}); launching auto-heal helper`);
      try {
        const child = spawn(process.execPath, [HELPER, status.appDir], {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        });
        child.unref();
        lastTriggerAt = now;
        stablePolls = 0;
      } catch (err) {
        log(`failed to launch auto-heal helper: ${String(err?.message || err)}`);
        try { fs.rmSync(CLAIM_PATH, { force: true }); } catch {}
      }
    }
  } catch (err) {
    const msg = String(err?.message || err);
    if (msg !== lastErrorLogged) {
      lastErrorLogged = msg;
      log(`watcher check failed: ${msg}`);
    }
  } finally {
    setTimeout(tick, 2000);
  }
}

tick();
