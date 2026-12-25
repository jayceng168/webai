#!/usr/bin/env node
/**
 * 名侦探AI 本地网站启动器（根目录 启动网站.cmd 调用）。
 * 用法：node scripts/start-local.mjs [--no-browser] [--help]
 * 端口默认 127.0.0.1:4178，可由环境变量或项目 .env 的 PORT / HOST 覆盖。
 * 只用 Node 内置模块：尚未安装依赖时也能运行。
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import http from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MIN_NODE_VERSION = "22.12.0";
export const DEFAULT_PORT = 4178;
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_READY_TIMEOUT_MS = 30_000;
export const REQUIRED_DEPENDENCIES = ["vite", "typescript", "express", "better-sqlite3"];
// 真实 server/app.ts 的 GET /api/prompt 返回 { version: promptVersion, text: responseSchema }。
export const SITE_PROMPT_VERSION = "geo-v6";
const SITE_PROMPT_MARKER = "You are a visual geolocation analyst. Base guesses solely on visible evidence in the image.";
const PROBE_TIMEOUT_MS = 1500;
const READY_POLL_MS = 300;
const HELP_TEXT = [
  "名侦探AI · 本地网站启动器", "",
  "用法：node scripts/start-local.mjs [--no-browser] [--help]", "",
  "  --no-browser   网站就绪后不打开默认浏览器（测试或自动化时使用）",
  "  --help         显示本说明", "",
  "默认地址：http://127.0.0.1:4178 （可用环境变量 PORT、HOST 覆盖）",
].join("\n");

export function parseNodeVersion(text) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(text ?? "").trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
export function nodeVersionAtLeast(current, minimum) {
  const a = parseNodeVersion(current), b = parseNodeVersion(minimum);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
}
export function parsePort(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return DEFAULT_PORT;
  const text = String(raw).trim();
  if (!/^\d{1,5}$/.test(text)) return null;
  const port = Number(text);
  return port >= 1 && port <= 65535 ? port : null;
}
export function parseHost(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return DEFAULT_HOST;
  let text = String(raw).trim().toLowerCase();
  if (text.startsWith("[") && text.endsWith("]")) text = text.slice(1, -1);
  return text === "127.0.0.1" || text === "localhost" || text === "::1" ? text : null;
}
function siteUrl(host, port) { return `http://${host.includes(":") ? `[${host}]` : host}:${port}`; }
/** 只读取 PORT 和 HOST 两个字段，不执行 .env 中的任何内容。 */
export function parseDotenv(content) {
  const values = {};
  for (const line of String(content ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const m = /^(?:export\s+)?(PORT|HOST)\s*=\s*(.*?)\s*$/.exec(trimmed);
    if (!m) continue;
    let value = m[2];
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))) value = value.slice(1, -1);
    else { const hash = value.indexOf(" #"); if (hash >= 0) value = value.slice(0, hash).trim(); }
    values[m[1]] = value;
  }
  return values;
}
function readProjectEnv(root) {
  try { return parseDotenv(readFileSync(join(root, ".env"), "utf8")); } catch { return {}; }
}
function hasValue(value) { return value !== undefined && value !== null && String(value).trim() !== ""; }
/** 取值优先级：进程环境变量 > .env > 默认值。错误提示不回显无效的原始值。 */
export function resolveSiteConfig(root, env = process.env) {
  const dotenv = readProjectEnv(root);
  const rawPort = hasValue(env.PORT) ? env.PORT : dotenv.PORT;
  const port = parsePort(rawPort);
  if (port === null) return { error: "端口无效：PORT 必须是 1 到 65535 之间的整数。" };
  const rawHost = hasValue(env.HOST) ? env.HOST : dotenv.HOST;
  const host = parseHost(rawHost);
  if (host === null) return { error: "HOST 无效：必须是本机回环地址（127.0.0.1、localhost 或 ::1）。" };
  return { host, port, url: siteUrl(host, port) };
}
export function parseArgs(argv = []) {
  const result = { noBrowser: false, help: false, error: null };
  for (const arg of argv) {
    if (arg === "--no-browser") result.noBrowser = true;
    else if (arg === "--help" || arg === "-h") result.help = true;
    else if (arg === undefined || arg === null || arg === "") continue;
    else { result.error = `未知参数：${String(arg).slice(0, 120)}`; return result; }
  }
  return result;
}
/** 只有真正匹配 server/app.ts 的 /api/prompt 响应，才判定为“名侦探AI 本地网站”。 */
function hasSitePrompt(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) &&
    typeof value.text === "string" &&
    value.text.startsWith(SITE_PROMPT_MARKER) && value.text.includes('"candidates"'));
}
export function isThisSitePrompt(value) {
  return hasSitePrompt(value) && value.version === SITE_PROMPT_VERSION;
}

// 版本不一致时不能静默复用旧进程，也不能擅自终止它。
export function probeSite(baseUrl, { timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  return new Promise((settle) => {
    let finished = false;
    const finish = (value) => { if (!finished) { finished = true; settle(value); } };
    let request;
    try {
      request = http.get(new URL("/api/prompt", baseUrl), { headers: { accept: "application/json" }, timeout: timeoutMs }, (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          body += chunk;
          if (body.length > 200_000) { request.destroy(); finish({ state: "foreign", detail: "响应内容过大" }); }
        });
        response.on("end", () => {
          if (response.statusCode !== 200) { finish({ state: "foreign", detail: `HTTP ${response.statusCode}` }); return; }
          try {
            const prompt = JSON.parse(body);
            if (isThisSitePrompt(prompt)) return finish({ state: "site" });
            if (hasSitePrompt(prompt) && typeof prompt.version === "string" && /^geo-v\d{1,6}$/.test(prompt.version))
              return finish({ state: "version-mismatch", version: prompt.version });
            finish({ state: "foreign", detail: "返回内容不是名侦探AI的接口" });
          } catch { finish({ state: "foreign", detail: "返回的不是 JSON" }); }
        });
        response.on("error", () => finish({ state: "foreign", detail: "读取响应失败" }));
      });
    } catch { finish({ state: "foreign", detail: "地址无效" }); return; }
    request.on("timeout", () => { request.destroy(); finish({ state: "foreign", detail: "连接超时" }); });
    request.on("error", (error) => finish(error && error.code === "ECONNREFUSED"
      ? { state: "free" } : { state: "foreign", detail: (error && error.code) || "连接失败" }));
  });
}

const SOURCE_DIRECTORIES = ["src", "server", "public"];
const SOURCE_FILES = ["index.html", "vite.config.ts", "vite-plugin-city-atlas.ts", "package.json",
  "package-lock.json", "tsconfig.json", "tsconfig.app.json", "tsconfig.server.json"];
const REQUIRED_ARTIFACTS = ["dist/index.html", "dist-server/index.js", "dist-server/app.js"];

function walkFiles(directory) {
  const files = [];
  let entries;
  try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return files; }
  for (const entry of entries) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walkFiles(full));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}
function mtimeOf(file) { try { return statSync(file).mtimeMs; } catch { return 0; } }
function newestSourceMtime(root) {
  let newest = 0;
  for (const directory of SOURCE_DIRECTORIES) for (const file of walkFiles(join(root, directory))) newest = Math.max(newest, mtimeOf(file));
  for (const name of SOURCE_FILES) newest = Math.max(newest, mtimeOf(join(root, name)));
  return newest;
}
function latestArtifactMtime(root) {
  let newest = 0;
  for (const directory of ["dist", "dist-server"]) for (const file of walkFiles(join(root, directory))) newest = Math.max(newest, mtimeOf(file));
  return newest;
}
export function buildState(root) {
  for (const relative of REQUIRED_ARTIFACTS) if (!existsSync(join(root, relative))) return { needed: true, reason: `缺少 ${relative}` };
  if (!existsSync(join(root, "dist", "assets"))) return { needed: true, reason: "缺少 dist/assets 目录" };
  if (newestSourceMtime(root) > latestArtifactMtime(root)) return { needed: true, reason: "源代码比构建产物新" };
  return { needed: false };
}
/**
 * 依赖检查绝不看时间戳：改 package.json 的 npm script 不能触发 npm ci（npm ci 会删掉 node_modules）。
 * status: ready=可用；install=首次尚未安装，可安全自动 npm ci；
 * incomplete=已有 node_modules 但缺包，只提示用户，绝不自动删除或重装。
 */
export function installState(root) {
  const modules = join(root, "node_modules");
  let entries;
  try { entries = readdirSync(modules); } catch (error) {
    if (error && error.code === "ENOENT") return { status: "install", needed: true, reason: "尚未安装依赖（没有 node_modules）" };
    return { status: "incomplete", needed: false, reason: "node_modules 无法读取，请检查目录权限" };
  }
  if (entries.length === 0) return { status: "install", needed: true, reason: "尚未安装依赖（node_modules 为空）" };
  const missing = REQUIRED_DEPENDENCIES.filter((name) => !existsSync(join(modules, name, "package.json")));
  if (missing.length) return { status: "incomplete", needed: false, missing, reason: `缺少依赖：${missing.join("、")}` };
  return { status: "ready", needed: false };
}

/** Windows 的 npm 是 npm.cmd，不能直接 spawn：优先用同目录 node 的 npm-cli.js。 */
export function npmInvocation(args) {
  const npmCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  if (existsSync(npmCli)) return { command: process.execPath, args: [npmCli, ...args] };
  if (process.platform === "win32") {
    return { command: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", ["npm.cmd", ...args].join(" ")],
      windowsVerbatimArguments: true };
  }
  return { command: "npm", args: [...args] };
}
function runCommand(command, args, options = {}) {
  return new Promise((resolveCommand) => {
    let child;
    try {
      child = spawn(command, args, { cwd: options.cwd, env: options.env ?? process.env, stdio: "inherit",
        windowsHide: false, windowsVerbatimArguments: Boolean(options.windowsVerbatimArguments) });
    } catch (error) { resolveCommand({ code: -1, error }); return; }
    child.on("error", (error) => resolveCommand({ code: -1, error }));
    child.on("exit", (code, signal) => resolveCommand({ code: code ?? 1, signal }));
  });
}
async function runNpm(root, args) {
  const invocation = npmInvocation(args);
  const result = await runCommand(invocation.command, invocation.args, { cwd: root,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments });
  if (result.error) console.error(`[错误] 无法运行 npm：${result.error.message ?? result.error}`);
  return result.code;
}
const SAFE_BROWSER_URL = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}\/?$/;
/** 仅允许回环地址的 http URL；Windows 用 windowsVerbatimArguments 保住 start 的引号。 */
export function browserCommand(url, platform = process.platform) {
  if (!SAFE_BROWSER_URL.test(url)) return null;
  if (platform === "win32") {
    return { command: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", `start "" "${url}"`],
      windowsVerbatimArguments: true };
  }
  return platform === "darwin"
    ? { command: "open", args: [url], windowsVerbatimArguments: false }
    : { command: "xdg-open", args: [url], windowsVerbatimArguments: false };
}
export function openBrowser(url) {
  const spec = browserCommand(url);
  if (!spec) return false;
  try {
    const child = spawn(spec.command, spec.args, { stdio: "ignore", detached: true, windowsHide: true,
      windowsVerbatimArguments: spec.windowsVerbatimArguments });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch { return false; }
}
const delay = (ms) => new Promise((done) => setTimeout(done, ms));
function projectRoot() { return resolve(dirname(fileURLToPath(import.meta.url)), ".."); }
function describeExit(exitInfo) {
  if (!exitInfo) return "未知";
  if (exitInfo.error) return exitInfo.error.code || exitInfo.error.message || String(exitInfo.error);
  if (exitInfo.signal) return `信号 ${exitInfo.signal}`;
  return String(exitInfo.code ?? "未知");
}
function announceBrowser(url, noBrowser) {
  if (noBrowser) console.log("已按 --no-browser 跳过打开浏览器。请手动在浏览器访问上面的地址。");
  else if (openBrowser(url)) console.log(`已用默认浏览器打开：${url}`);
  else console.log(`无法自动打开浏览器，请手动访问：${url}`);
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = parseArgs(argv);
  if (args.help) { console.log(HELP_TEXT); return 0; }
  if (args.error) {
    console.error(`[错误] ${args.error}`);
    console.error("用法：node scripts/start-local.mjs [--no-browser]");
    return 2;
  }
  console.log("名侦探AI · 本地网站启动器");
  if (!nodeVersionAtLeast(process.versions.node, MIN_NODE_VERSION)) {
    console.error(`[错误] Node.js 版本过低：当前是 v${process.versions.node}，需要 v${MIN_NODE_VERSION} 或更高版本。`);
    console.error("请到 https://nodejs.org/ 安装 Node.js 22 LTS 版，然后重新双击“启动网站.cmd”。");
    return 3;
  }
  console.log(`Node.js v${process.versions.node}：符合要求（需要 v${MIN_NODE_VERSION} 或更高）`);

  const root = projectRoot();
  const config = resolveSiteConfig(root, env);
  if (config.error) { console.error(`[错误] ${config.error}`); return 2; }
  const { host, port, url } = config;
  console.log(`项目目录：${root}`);
  console.log(`网站地址：${url}`);

  const first = await probeSite(url);
  if (first.state === "site") {
    console.log(`检测到本站已在运行：${url}`);
    console.log("已复用正在运行的网站，不会重复启动。");
    announceBrowser(url, args.noBrowser);
    return 0;
  }
  if (first.state === "version-mismatch") {
    console.error(`[错误] ${url} 正在使用提示词 ${first.version}，当前项目为 ${SITE_PROMPT_VERSION}。请等待推理结束，关闭原网站启动窗口后重新启动。`);
    return 1;
  }
  if (first.state === "foreign") {
    console.error(`[错误] 端口 ${port} 已被其它程序占用，无法启动本站。`);
    console.error(`该地址的响应不是名侦探AI本地网站（${first.detail ?? "无法识别"}）：${url}`);
    console.error("请关闭占用该端口的程序，或修改 .env 里的 PORT 后重试。");
    console.error("为避免误伤，本脚本不会结束占用该端口的程序。");
    return 1;
  }

  const install = installState(root);
  if (install.status === "incomplete") {
    console.error(`[错误] 依赖不完整（${install.reason}）。`);
    console.error("请在本目录打开终端，手动运行 npm install 后重新双击“启动网站.cmd”。");
    console.error("为避免删除或改动你现有的依赖，本脚本不会自动重新安装。");
    return 1;
  }
  if (install.status === "install") {
    console.log(`[准备] 依赖尚未就绪（${install.reason}），正在运行 npm ci……`);
    const code = await runNpm(root, ["ci"]);
    if (code !== 0) {
      console.error(`[错误] 依赖安装失败（npm ci 退出码 ${code}）。`);
      console.error("请检查网络连接后重新双击“启动网站.cmd”。");
      return 1;
    }
    const again = installState(root);
    if (again.status !== "ready") { console.error(`[错误] 依赖安装后仍不完整（${again.reason}）。`); return 1; }
    console.log("依赖安装完成。");
  } else console.log("依赖：已就绪");

  const build = buildState(root);
  if (build.needed) {
    console.log(`[准备] 构建产物需要更新（${build.reason}），正在运行 npm run build……`);
    const code = await runNpm(root, ["run", "build"]);
    if (code !== 0) { console.error(`[错误] 网站构建失败（npm run build 退出码 ${code}）。`); return 1; }
    const again = buildState(root);
    if (again.needed) { console.error(`[错误] 构建后仍缺少可用的网站产物（${again.reason}）。`); return 1; }
    console.log("构建完成。");
  } else console.log("构建产物：已是最新");

  console.log("正在启动本地网站……");
  // Node 22.12 在 Windows 的某些非 ASCII 路径上查找 package.json 时会访问冲突崩溃
  // （nodejs/node#55773）；本项目产物是 ESM，用该开关跳过查找（回归用例：中文空格项目根）。
  const serverArgs = process.platform === "win32"
    ? ["--experimental-default-type=module", join(root, "dist-server", "index.js")]
    : [join(root, "dist-server", "index.js")];
  const server = spawn(process.execPath, serverArgs, {
    cwd: root, env: { ...env, PORT: String(port), HOST: host },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  let exitInfo = null, stderrTail = "";
  server.stdout.setEncoding("utf8");
  server.stdout.on("data", (chunk) => process.stdout.write(chunk));
  server.stderr.setEncoding("utf8");
  server.stderr.on("data", (chunk) => { stderrTail = (stderrTail + chunk).slice(-4000); process.stderr.write(chunk); });
  server.on("exit", (code, signal) => { exitInfo = { code, signal }; });
  server.on("error", (error) => { exitInfo = { error }; });
  const killOnExit = () => { if (exitInfo === null) { try { server.kill(); } catch { /* ignore */ } } };
  process.once("exit", killOnExit);

  let ready = false, foreignAfterStart = null;
  const deadline = Date.now() + DEFAULT_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (exitInfo) break;
    const probe = await probeSite(url, { timeoutMs: 1000 });
    if (probe.state === "site") { ready = true; break; }
    if (probe.state === "foreign" || probe.state === "version-mismatch") { foreignAfterStart = probe; break; }
    await delay(READY_POLL_MS);
  }
  if (!ready) {
    try { server.kill(); } catch { /* ignore */ }
    process.removeListener("exit", killOnExit);
    if (foreignAfterStart?.state === "version-mismatch")
      console.error(`[错误] 启动后检测到本站仍在使用旧提示词 ${foreignAfterStart.version}，当前项目为 ${SITE_PROMPT_VERSION}。为避免影响旧推理，未结束旧进程；请等待推理结束后关闭原启动窗口，再重新启动。`);
    else if (foreignAfterStart) console.error(`[错误] 启动后端口 ${port} 被其它程序占用（${foreignAfterStart.detail ?? "无法识别"}）。`);
    else if (exitInfo) console.error(`[错误] 网站进程提前退出（${describeExit(exitInfo)}）。`);
    else console.error(`[错误] 等待网站就绪超时（${DEFAULT_READY_TIMEOUT_MS / 1000} 秒）。`);
    if (stderrTail.trim()) { console.error("--- 网站进程的错误输出 ---"); console.error(stderrTail.trim()); }
    return 1;
  }

  console.log(`网站已就绪：${url}`);
  announceBrowser(url, args.noBrowser);
  console.log("网站正在运行。关闭此窗口（或按 Ctrl+C）即可停止。");

  return await new Promise((resolveExit) => {
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      console.log("正在停止本地网站……");
      try { server.kill(); } catch { /* ignore */ }
      const timer = setTimeout(() => { if (exitInfo === null) { try { server.kill("SIGKILL"); } catch { /* ignore */ } } }, 3000);
      if (typeof timer.unref === "function") timer.unref();
    };
    const cleanup = () => {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
      process.removeListener("SIGHUP", stop);
      process.removeListener("exit", killOnExit);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    process.once("SIGHUP", stop);
    server.once("exit", (code, signal) => {
      cleanup();
      if (stopping || code === 0) { console.log("本地网站已停止。"); resolveExit(0); return; }
      console.error(`[错误] 本地网站意外停止（${describeExit({ code, signal })}）。`);
      if (stderrTail.trim()) console.error(stderrTail.trim());
      resolveExit(1);
    });
    server.once("error", (error) => {
      cleanup();
      console.error(`[错误] 本地网站无法启动：${error.message ?? error}`);
      resolveExit(1);
    });
  });
}

function invokedAsMain() {
  if (!process.argv[1]) return false;
  try { return resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase(); }
  catch { return false; }
}
if (invokedAsMain()) {
  main().then((code) => { process.exitCode = code; }, (error) => {
    console.error(`[错误] 启动器发生异常：${error?.stack ?? error}`);
    process.exitCode = 1;
  });
}
