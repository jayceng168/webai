#!/usr/bin/env node
/*
 * codex-multi-call — Codex Desktop app-server bridge installer.
 *
 * Codex Desktop starts its real app-server as a child process with stdio.
 * This script injects a tiny preload into the Desktop's app-server host so
 * that the same app-server also serves a local named pipe for
 * codex-multi-call.  No second app-server is started: subagent_send_input
 * can then continue workers in the same writer process as Desktop and avoids
 * the per-thread single-writer lock (THREAD_BUSY).
 *
 * Run this again after a Codex Desktop update replaces app.asar / ChatGPT.exe:
 *     node scripts/patch-codex-desktop.mjs
 * Then fully quit and reopen Codex Desktop.
 *
 * Options:
 *     --app <dir>     Codex Desktop app directory (contains resources/app.asar
 *                     and ChatGPT.exe). Auto-detected by default.
 *     --status        Only report patch/bridge status; do not modify files.
 *     --dry-run       Show what would be patched without writing.
 *     --help
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = path.resolve(HERE, "..");
const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
const BRIDGE_DIR = path.join(CODEX_HOME, "codex-multi-call-bridge");
const BACKUP_DIR = path.join(BRIDGE_DIR, "backups");
const SOURCE_PRELOAD = path.join(PLUGIN_DIR, "bridge", "preload.cjs");
const TARGET_PRELOAD = path.join(BRIDGE_DIR, "preload.cjs");
const PATCH_STATE = path.join(BRIDGE_DIR, "patch-state.json");
const BRIDGE_INFO = path.join(BRIDGE_DIR, "bridge.json");
const HOST_RE = /(^|\/)app-server-host(?:-[^/]+)?\.js$/;

function parseArgs(argv) {
  const out = { app: null, status: false, dryRun: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--status") out.status = true;
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--app") out.app = argv[++i] || "";
    else if (a.startsWith("--app=")) out.app = a.slice(6);
    else throw new Error("Unknown argument: " + a);
  }
  return out;
}

function printHelp() {
  console.log(`codex-multi-call Desktop app-server bridge patcher

Usage:
  node scripts/patch-codex-desktop.mjs [--app <Codex app dir>] [--status] [--dry-run]

After a Codex Desktop update, run this again and fully restart Codex Desktop.
The patch only touches Codex Desktop's app.asar (its .vite/build/app-server-host.js)
and the matching asar header hash in ChatGPT.exe.  Originals are backed up in
${BACKUP_DIR}`);
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function readAsar(file) {
  const fd = fs.openSync(file, "r");
  try {
    const h = Buffer.alloc(16);
    fs.readSync(fd, h, 0, 16, 0);
    const first = h.readUInt32LE(0);
    const headerPickleSize = h.readUInt32LE(4);
    const jsonLength = h.readUInt32LE(12);
    if (first !== 4 || jsonLength <= 0 || jsonLength > 50 * 1024 * 1024) {
      throw new Error("unrecognised app.asar header layout");
    }
    const headerBuf = Buffer.alloc(jsonLength);
    fs.readSync(fd, headerBuf, 0, jsonLength, 16);
    const header = JSON.parse(headerBuf.toString("utf8"));
    return { header, headerBuf, headerPickleSize, jsonLength, dataOffset: 8 + headerPickleSize };
  } finally {
    fs.closeSync(fd);
  }
}

function walkFiles(node, prefix, out) {
  if (!node || !node.files) return;
  for (const [name, entry] of Object.entries(node.files)) {
    const p = prefix ? prefix + "/" + name : name;
    if (entry && entry.files) walkFiles(entry, p, out);
    else out.push({ name: p, entry });
  }
}

function findHostEntry(asar) {
  const all = [];
  walkFiles(asar.header, "", all);
  const candidates = all.filter((x) => HOST_RE.test(x.name) && x.entry && x.entry.size > 0);
  if (!candidates.length) throw new Error("app-server-host*.js entry not found in app.asar");
  // The real host is the largest app-server-host*.js (other chunks are lazy modules).
  candidates.sort((a, b) => b.entry.size - a.entry.size);
  return candidates[0];
}

function findAppDir(explicit) {
  const tryDir = (dir) => {
    if (!dir) return null;
    const appDir = path.resolve(dir);
    if (fs.existsSync(path.join(appDir, "resources", "app.asar")) && fs.existsSync(path.join(appDir, "ChatGPT.exe"))) return appDir;
    return null;
  };
  if (explicit) {
    const got = tryDir(explicit);
    if (!got) throw new Error(`--app is not a Codex Desktop app directory (needs resources/app.asar and ChatGPT.exe): ${explicit}`);
    return got;
  }
  const candidates = [
    process.env.CODEX_DESKTOP_APP_DIR,
    "D:\\CodexDesktop-Patched\\app",
    path.join(process.env.LOCALAPPDATA || "", "Programs", "Codex", "app"),
    path.join(process.env.LOCALAPPDATA || "", "Programs", "OpenAI Codex", "app"),
    path.join(process.env.LOCALAPPDATA || "", "Programs", "ChatGPT", "app"),
  ];
  for (const c of candidates) {
    const got = tryDir(c);
    if (got) return got;
  }
  // Fall back to a running ChatGPT.exe process (custom install locations).
  try {
    const out = execFileSync("powershell.exe", ["-NoProfile", "-Command",
      "(Get-CimInstance Win32_Process -Filter \"Name='ChatGPT.exe'\" | Select-Object -First 1 -ExpandProperty ExecutablePath)"],
      { encoding: "utf8", timeout: 15000 }).trim();
    const got = out ? tryDir(path.dirname(out)) : null;
    if (got) return got;
  } catch {}
  throw new Error("Codex Desktop app directory not found. Pass --app <dir> or set CODEX_DESKTOP_APP_DIR.");
}

function replaceAllSameLength(buf, fromBuf, toBuf) {
  if (fromBuf.length !== toBuf.length) throw new Error("replacement length mismatch");
  let count = 0;
  let at = 0;
  const out = Buffer.from(buf);
  while ((at = buf.indexOf(fromBuf, at)) !== -1) {
    toBuf.copy(out, at);
    count++;
    at += fromBuf.length;
  }
  return { out, count };
}

function makePatchedHost(oldBuf, prefixBuf) {
  if (oldBuf.includes(Buffer.from("codex-multi-call-bridge/preload.cjs"))) return oldBuf;
  let cut = -1;
  for (const marker of ["\n//# sourceMappingURL=", "\n//# debugId=", "//# sourceMappingURL=", "//# debugId="]) {
    const i = oldBuf.lastIndexOf(Buffer.from(marker));
    if (i >= 0) { cut = i; break; }
  }
  const keep = cut >= 0 ? oldBuf.subarray(0, cut) : oldBuf;
  const needed = prefixBuf.length + 1 + keep.length;
  if (needed > oldBuf.length) {
    throw new Error(`app-server-host.js layout changed (need ${needed} bytes, have ${oldBuf.length}). Refusing to truncate executable code; update the patcher for this Codex version.`);
  }
  const out = Buffer.alloc(oldBuf.length, 0x20);
  prefixBuf.copy(out, 0);
  out[prefixBuf.length] = 0x0a;
  keep.copy(out, prefixBuf.length + 1);
  return out;
}

function bridgeStatus() {
  let info = null;
  try { info = JSON.parse(fs.readFileSync(BRIDGE_INFO, "utf8")); } catch {}
  return { bridgeInfo: info, preloadInstalled: fs.existsSync(TARGET_PRELOAD) };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { printHelp(); return; }
  const appDir = findAppDir(opts.app);
  const appAsar = path.join(appDir, "resources", "app.asar");
  const exe = path.join(appDir, "ChatGPT.exe");
  const asar = readAsar(appAsar);
  const host = findHostEntry(asar);
  const entry = host.entry;
  const data = fs.readFileSync(appAsar);
  const off = asar.dataOffset + Number(entry.offset || 0);
  const oldBuf = data.subarray(off, off + entry.size);
  const patched = oldBuf.includes(Buffer.from("codex-multi-call-bridge/preload.cjs"));
  const headerSha = sha256(asar.headerBuf);
  const exeBuf = fs.readFileSync(exe);
  const exeHasHeaderSha = exeBuf.indexOf(Buffer.from(headerSha, "ascii")) !== -1;
  const bs = bridgeStatus();
  const report = {
    appDir, appAsar, exe, hostEntry: host.name, hostSize: entry.size,
    patched, headerSha, exeHasHeaderSha, preloadSource: SOURCE_PRELOAD, preloadInstalled: bs.preloadInstalled,
    bridgeInfo: bs.bridgeInfo,
  };
  if (opts.status) { console.log(JSON.stringify(report, null, 2)); return; }
  if (!fs.existsSync(SOURCE_PRELOAD)) throw new Error("bridge/preload.cjs is missing from the plugin: " + SOURCE_PRELOAD);
  if (!opts.dryRun) {
    fs.mkdirSync(BRIDGE_DIR, { recursive: true });
    fs.copyFileSync(SOURCE_PRELOAD, TARGET_PRELOAD);
  }
  if (patched) {
    console.log("Codex Desktop is already patched for codex-multi-call.");
    console.log("preload:", TARGET_PRELOAD);
    console.log("host entry:", host.name, "size", entry.size);
    console.log("headerSha:", headerSha, "exeHasHeaderSha:", exeHasHeaderSha);
    if (!exeHasHeaderSha) console.log("WARNING: ChatGPT.exe does not contain the current asar header hash.");
    return;
  }
  const preloadPosix = TARGET_PRELOAD.replace(/\\/g, "/");
  const prefixBuf = Buffer.from("require(" + JSON.stringify(preloadPosix) + ");\n", "utf8");
  const newBuf = makePatchedHost(oldBuf, prefixBuf);
  if (newBuf === oldBuf) throw new Error("internal: patch produced no change");
  const oldHash = sha256(oldBuf);
  const newHash = sha256(newBuf);
  if (entry.integrity && entry.integrity.hash && entry.integrity.hash !== oldHash) {
    throw new Error("app.asar integrity hash does not match the on-disk host entry; refusing to patch");
  }
  const oldHeaderSha = sha256(asar.headerBuf);
  const oldHex = Buffer.from(oldHash, "ascii");
  const newHex = Buffer.from(newHash, "ascii");
  const headerReplacement = replaceAllSameLength(asar.headerBuf, oldHex, newHex);
  if (headerReplacement.count < 1) throw new Error("old host hash not found in app.asar header");
  const newHeaderBuf = headerReplacement.out;
  let parsedNew;
  try { parsedNew = JSON.parse(newHeaderBuf.toString("utf8")); } catch (e) { throw new Error("new asar header is not valid JSON: " + e.message); }
  const newHeaderSha = sha256(newHeaderBuf);
  const exeReplacement = replaceAllSameLength(exeBuf, Buffer.from(oldHeaderSha, "ascii"), Buffer.from(newHeaderSha, "ascii"));
  if (exeReplacement.count === 0) {
    console.log("NOTE: ChatGPT.exe did not contain the old asar header hash; skipping exe hash update.");
  }
  if (opts.dryRun) {
    console.log(JSON.stringify({ dryRun: true, appDir, hostEntry: host.name, oldHash, newHash, oldHeaderSha, newHeaderSha, exeHashReplacements: exeReplacement.count }, null, 2));
    return;
  }
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:.]/g, "");
  const asarBak = path.join(BACKUP_DIR, "app.asar.original.bak");
  const exeBak = path.join(BACKUP_DIR, "ChatGPT.exe.original.bak");
  if (!fs.existsSync(asarBak)) fs.copyFileSync(appAsar, asarBak);
  if (!fs.existsSync(exeBak)) fs.copyFileSync(exe, exeBak);
  const dataCopy = Buffer.from(data);
  newBuf.copy(dataCopy, off);
  newHeaderBuf.copy(dataCopy, 16);
  fs.writeFileSync(appAsar, dataCopy);
  if (exeReplacement.count > 0) fs.writeFileSync(exe, exeReplacement.out);
  const state = {
    file: path.basename(host.name), entry: host.name, size: entry.size,
    oldHash, newHash, oldHeaderSha, newHeaderSha,
    patchedAt: Math.floor(Date.now() / 1000), prefix: prefixBuf.toString("utf8").trim(),
    appDir, backupAppAsar: asarBak, backupExe: exeBak, appVersion: null,
  };
  fs.writeFileSync(PATCH_STATE, JSON.stringify(state, null, 2));
  console.log(JSON.stringify({ ok: true, ...state, exeHashReplacements: exeReplacement.count, next: "Fully quit and reopen Codex Desktop." }, null, 2));
}

try { main(); } catch (err) {
  console.error("patch-codex-desktop failed:", err && err.stack || err);
  process.exitCode = 1;
}
