#!/usr/bin/env node
// Sync a newly updated official Microsoft Store Codex Desktop into the
// bridge-patched copy, patch it, and (if it was running) restart the patched
// copy.  The Store package itself is never modified.
//
// Usage:
//   node scripts/sync-codex-desktop.mjs --status
//   node scripts/sync-codex-desktop.mjs --run
//
// The login watcher calls --status periodically and launches --run when the
// official package is newer than the patched copy.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PATCHER = path.join(HERE, "patch-codex-desktop.mjs");
const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
const BRIDGE_DIR = path.join(CODEX_HOME, "codex-multi-call-bridge");
const PATCH_STATE_PATH = path.join(BRIDGE_DIR, "patch-state.json");
const SYNC_STATE_PATH = path.join(BRIDGE_DIR, "auto-sync-state.json");
const SYNC_CLAIM_PATH = path.join(BRIDGE_DIR, "auto-sync.claim");
const LOG_PATH = path.join(BRIDGE_DIR, "auto-sync.log");
const HISTORY_DB_PATH = path.join(CODEX_HOME, "thread_history_1.sqlite");
const STATE_DB_PATH = path.join(CODEX_HOME, "state_5.sqlite");
const PATCHED_APP_DIR = process.env.CMC_PATCHED_APP_DIR || "D:\\CodexDesktop-Patched\\app";
const STAGE_APP_DIR = PATCHED_APP_DIR + ".next";
const PREVIOUS_APP_DIR = PATCHED_APP_DIR + ".previous";
const ACTIVE_WINDOW_MS = Number(process.env.CMC_ACTIVE_WINDOW_MS || 120000);

function log(message) {
  try {
    fs.mkdirSync(BRIDGE_DIR, { recursive: true });
    fs.appendFileSync(LOG_PATH, `${new Date().toISOString()} [sync] ${message}\n`);
  } catch {}
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function writeState(value) {
  try {
    fs.mkdirSync(BRIDGE_DIR, { recursive: true });
    fs.writeFileSync(SYNC_STATE_PATH, JSON.stringify(value, null, 2));
  } catch {}
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function psQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function powershell(command, timeout = 60000) {
  return spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", command], {
    encoding: "utf8", timeout, windowsHide: true,
  });
}

function readOwlAppVersion(appDir) {
  try {
    const text = fs.readFileSync(path.join(appDir, "resources", "owl-app.ini"), "utf8");
    const match = text.match(/^\s*AppVersion\s*=\s*(.+?)\s*$/m);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

function getOfficialInfo() {
  if (process.env.CMC_OFFICIAL_APP_DIR) {
    const appDir = path.resolve(process.env.CMC_OFFICIAL_APP_DIR);
    return {
      appDir,
      packageVersion: process.env.CMC_OFFICIAL_PACKAGE_VERSION || null,
      appVersion: readOwlAppVersion(appDir),
      source: "env",
    };
  }
  try {
    const cmd = "$p = Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1; if ($p) { Write-Output (\"{0}|{1}\" -f $p.Version.ToString(), $p.InstallLocation) }";
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", cmd], {
      encoding: "utf8", timeout: 30000, windowsHide: true,
    });
    const line = String(r.stdout || "").trim().split(/\r?\n/).filter(Boolean).pop();
    if (!line || !line.includes("|")) return null;
    const at = line.indexOf("|");
    const packageVersion = line.slice(0, at).trim();
    const installLocation = line.slice(at + 1).trim();
    const appDir = path.join(installLocation, "app");
    if (!fs.existsSync(path.join(appDir, "resources", "app.asar"))) return null;
    return { appDir, packageVersion, appVersion: readOwlAppVersion(appDir), source: "store" };
  } catch {
    return null;
  }
}

function status() {
  const official = getOfficialInfo();
  const patchState = readJson(PATCH_STATE_PATH) || {};
  const patchedAppVersion = readOwlAppVersion(PATCHED_APP_DIR);
  const patchedExists = fs.existsSync(path.join(PATCHED_APP_DIR, "resources", "app.asar"));
  let updateAvailable = false;
  let reason = null;
  if (official && official.appDir) {
    if (!patchedExists) {
      updateAvailable = true;
      reason = "patched-copy-missing";
    } else if (official.appVersion && patchedAppVersion && official.appVersion !== patchedAppVersion) {
      updateAvailable = true;
      reason = "owl-app-version";
    } else if (official.packageVersion && patchState.sourcePackageVersion &&
               official.packageVersion !== patchState.sourcePackageVersion) {
      updateAvailable = true;
      reason = "store-package-version";
    }
  }
  return {
    official,
    patched: {
      appDir: PATCHED_APP_DIR,
      appVersion: patchedAppVersion,
      sourcePackageVersion: patchState.sourcePackageVersion || null,
      appAsarVersion: patchState.appVersion || null,
    },
    updateAvailable,
    reason,
  };
}

function tryAcquireClaim() {
  try {
    fs.mkdirSync(BRIDGE_DIR, { recursive: true });
    const fd = fs.openSync(SYNC_CLAIM_PATH, "wx");
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
    fs.closeSync(fd);
    return true;
  } catch (err) {
    if (err && err.code === "EEXIST") {
      const claim = readJson(SYNC_CLAIM_PATH);
      let alive = false;
      if (claim && claim.pid) {
        try { process.kill(claim.pid, 0); alive = true; } catch {}
      }
      const age = Date.now() - (claim && claim.at ? claim.at : 0);
      if (!alive || age > 20 * 60 * 1000) {
        try { fs.rmSync(SYNC_CLAIM_PATH, { force: true }); } catch {}
        return tryAcquireClaim();
      }
    }
    return false;
  }
}

function releaseClaim() {
  try {
    const claim = readJson(SYNC_CLAIM_PATH);
    if (claim && claim.pid === process.pid) fs.rmSync(SYNC_CLAIM_PATH, { force: true });
  } catch {}
}

function countProcesses(exePath) {
  const r = powershell(`@(Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" | Where-Object { $_.ExecutablePath -and $_.ExecutablePath -ieq ${psQuote(exePath)} }).Count`, 20000);
  const n = Number(String(r.stdout || "").trim());
  return Number.isFinite(n) ? n : 0;
}

function stopProcesses(exePath) {
  powershell(`Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" | Where-Object { $_.ExecutablePath -and $_.ExecutablePath -ieq ${psQuote(exePath)} } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`, 30000);
}

function hasActiveTurns() {
  if (!fs.existsSync(HISTORY_DB_PATH) || !fs.existsSync(STATE_DB_PATH)) return false;
  const js = [
    "const { DatabaseSync } = require('node:sqlite');",
    "const db = new DatabaseSync(process.env.CMC_HISTORY_DB);",
    "db.exec('ATTACH DATABASE ' + JSON.stringify(process.env.CMC_STATE_DB).replace(/'/g, \"''\") + ' AS st');",
    "const row = db.prepare(\"SELECT COUNT(*) AS n FROM thread_turns tt JOIN st.threads t ON t.id=tt.thread_id WHERE tt.status='inProgress' AND t.updated_at_ms > ?\").get(Number(process.env.CMC_CUTOFF));",
    "process.stdout.write(JSON.stringify({ active: Number(row.n) }));",
  ].join("\n");
  const r = spawnSync(process.execPath, ["--experimental-sqlite", "-e", js], {
    encoding: "utf8", timeout: 30000, windowsHide: true,
    env: { ...process.env, CMC_HISTORY_DB: HISTORY_DB_PATH, CMC_STATE_DB: STATE_DB_PATH, CMC_CUTOFF: String(Date.now() - ACTIVE_WINDOW_MS) },
  });
  try { return JSON.parse(r.stdout.trim()).active > 0; } catch { return false; }
}

function removeTree(dir) {
  if (!fs.existsSync(dir)) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
    if (!fs.existsSync(dir)) return;
  } catch {}
  powershell(`Remove-Item -LiteralPath ${psQuote(dir)} -Recurse -Force -ErrorAction SilentlyContinue`, 120000);
}

function copyTree(src, dst) {
  const r = spawnSync("robocopy.exe", [src, dst, "/E", "/COPY:DAT", "/R:1", "/W:1", "/NFL", "/NDL", "/NJH", "/NJS", "/NP"], {
    encoding: "utf8", timeout: 10 * 60 * 1000, windowsHide: true,
  });
  if (r.status === null || r.status >= 8) {
    throw new Error(`robocopy failed (exit=${r.status}): ${String(r.stderr || r.error || "").slice(-500)}`);
  }
}

function startPatchedApp() {
  const exe = path.join(PATCHED_APP_DIR, "ChatGPT.exe");
  if (!fs.existsSync(exe)) return false;
  const r = powershell(`Start-Process -FilePath ${psQuote(exe)}`, 30000);
  return r.status === 0;
}

function runSync() {
  const before = status();
  if (!before.updateAvailable) {
    writeState({ phase: "current", at: Date.now(), ...before });
    return 0;
  }
  if (!tryAcquireClaim()) {
    log("sync already running (claim held)");
    return 0;
  }
  const prev = readJson(SYNC_STATE_PATH) || {};
  const state = { ...prev, phase: "checking", at: Date.now(), ...before };
  writeState(state);
  log(`official update detected: ${before.reason}; official=${before.official?.packageVersion || "?"}/${before.official?.appVersion || "?"}, patched=${before.patched.sourcePackageVersion || "?"}/${before.patched.appVersion || "?"}`);

  let wasRunning = false;
  let stopped = false;
  let swapped = false;
  try {
    if (!before.official || !before.official.appDir) throw new Error("official Codex package not found");
    wasRunning = countProcesses(path.join(PATCHED_APP_DIR, "ChatGPT.exe")) > 0;
    state.wasRunning = wasRunning;

    if (hasActiveTurns()) {
      state.phase = "waiting-active-turns";
      state.at = Date.now();
      writeState(state);
      log("active turn detected; deferring update until the patched client is idle");
      return 0;
    }

    if (wasRunning) {
      state.phase = "stopping";
      writeState(state);
      log(`stopping patched Codex Desktop for update (running=${countProcesses(path.join(PATCHED_APP_DIR, "ChatGPT.exe"))})`);
      stopProcesses(path.join(PATCHED_APP_DIR, "ChatGPT.exe"));
      for (let i = 0; i < 60; i++) {
        sleep(500);
        if (countProcesses(path.join(PATCHED_APP_DIR, "ChatGPT.exe")) === 0) break;
      }
      stopped = countProcesses(path.join(PATCHED_APP_DIR, "ChatGPT.exe")) === 0;
      if (!stopped) throw new Error("patched Codex Desktop did not stop in time");
      sleep(800);
      if (hasActiveTurns()) {
        state.phase = "waiting-active-turns";
        state.at = Date.now();
        writeState(state);
        log("active turn appeared during stop; aborting sync and restarting old patched app");
        startPatchedApp();
        return 0;
      }
    }

    state.phase = "copying";
    state.at = Date.now();
    writeState(state);
    log(`copying official app to staging: ${before.official.appDir} -> ${STAGE_APP_DIR}`);
    removeTree(STAGE_APP_DIR);
    copyTree(before.official.appDir, STAGE_APP_DIR);
    if (!fs.existsSync(path.join(STAGE_APP_DIR, "resources", "app.asar"))) throw new Error("staging app.asar missing after robocopy");

    state.phase = "patching";
    state.at = Date.now();
    writeState(state);
    const patched = spawnSync(process.execPath, [PATCHER, "--app", STAGE_APP_DIR], {
      encoding: "utf8", timeout: 120000, windowsHide: true,
    });
    state.patchExit = patched.status;
    state.patchStdout = String(patched.stdout || "").slice(-4000);
    state.patchStderr = String(patched.stderr || "").slice(-2000);
    if (patched.status !== 0) throw new Error("patcher failed on staging app: " + String(patched.stderr || patched.stdout || "").slice(-1000));
    const check = spawnSync(process.execPath, [PATCHER, "--app", STAGE_APP_DIR, "--status"], {
      encoding: "utf8", timeout: 30000, windowsHide: true,
    });
    let checkJson = null;
    try { checkJson = JSON.parse(String(check.stdout || "")); } catch {}
    if (check.status !== 0 || !checkJson || !checkJson.patched || !checkJson.exeHasHeaderSha) {
      throw new Error("staged app did not verify as patched: " + String(check.stdout || check.stderr || "").slice(-1000));
    }

    state.phase = "swapping";
    state.at = Date.now();
    writeState(state);
    removeTree(PREVIOUS_APP_DIR);
    fs.renameSync(PATCHED_APP_DIR, PREVIOUS_APP_DIR);
    try {
      fs.renameSync(STAGE_APP_DIR, PATCHED_APP_DIR);
      swapped = true;
    } catch (e) {
      try { fs.renameSync(PREVIOUS_APP_DIR, PATCHED_APP_DIR); } catch {}
      throw e;
    }

    const patchState = readJson(PATCH_STATE_PATH) || {};
    patchState.appDir = PATCHED_APP_DIR;
    patchState.appVersion = before.official.packageVersion || before.official.appVersion || null;
    patchState.owlAppVersion = before.official.appVersion || null;
    patchState.sourcePackageVersion = before.official.packageVersion || null;
    patchState.sourceAppDir = before.official.appDir;
    patchState.syncedAt = new Date().toISOString();
    try { fs.writeFileSync(PATCH_STATE_PATH, JSON.stringify(patchState, null, 2)); } catch {}

    state.phase = "synced";
    state.at = Date.now();
    state.official = before.official;
    state.previousAppDir = PREVIOUS_APP_DIR;
    state.patchedAppVersion = before.official.appVersion;
    state.packageVersion = before.official.packageVersion;
    state.restarted = false;
    if (wasRunning) {
      state.restarted = startPatchedApp();
    }
    writeState(state);
    log(`sync complete: patched copy is now ${before.official.packageVersion || before.official.appVersion || "latest"}; restarted=${state.restarted}`);
    return 0;
  } catch (err) {
    state.phase = "failed";
    state.at = Date.now();
    state.error = String(err?.message || err);
    writeState(state);
    log(`sync failed: ${state.error}`);
    if (stopped && !swapped) {
      try { startPatchedApp(); } catch {}
    }
    return 1;
  } finally {
    releaseClaim();
  }
}

const args = process.argv.slice(2);
if (args.includes("--status")) {
  process.stdout.write(JSON.stringify(status(), null, 2) + "\n");
} else if (args.includes("--run")) {
  process.exitCode = runSync();
} else {
  console.error("usage: node sync-codex-desktop.mjs --status | --run");
  process.exitCode = 2;
}
