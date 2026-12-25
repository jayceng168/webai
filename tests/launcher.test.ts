import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import * as launcher from "../scripts/start-local.mjs";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const launcherSource = join(repoRoot, "scripts", "start-local.mjs");
const cmdSource = join(repoRoot, "启动网站.cmd");
// 与 server/app.ts 的 responseSchema 开头及 server/catalog.ts 的 promptVersion 相同的样本。
const promptVersion = "geo-v6";
const previousPromptVersion = "geo-v5";
const responseSchema =
  'You are a visual geolocation analyst. Base guesses solely on visible evidence in the image. Return ONLY one JSON object without markdown, e.g. {"candidates":[{"address":[]}]}';

const STUB_SERVER = [
  'import http from "node:http";',
  'const host = process.env.HOST || "127.0.0.1";',
  "const port = Number(process.env.PORT);",
  `const text = ${JSON.stringify(responseSchema)};`,
  "http.createServer((req, res) => {",
  '  if (req.url === "/api/prompt") {',
  '    res.writeHead(200, { "content-type": "application/json" });',
  `    res.end(JSON.stringify({ version: ${JSON.stringify(promptVersion)}, text }));`,
  "    return;",
  "  }",
  "  res.writeHead(404);",
  "  res.end();",
  "}).listen(port, host);",
  "",
].join("\n");

function walk(directory) {
  const files = [];
  for (const entry of readDirSafe(directory)) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walk(full));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

function readDirSafe(directory) {
  try {
    return readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** 建立一个小型“假项目”：有假构建产物（会响应 /api/prompt）和已安装的 node_modules 标记。 */
function makeFixture(t, directoryPrefix = "launcher-fixture-") {
  // 默认用 ASCII 临时目录；中文空格项目根由独立的回归用例显式传入中文前缀。
  // Node 22.12 在 Windows 的某些非 ASCII .js 入口路径上查找 package.json 时会 0xC0000005（nodejs/node#55773）。
  const root = mkdtempSync(join(tmpdir(), directoryPrefix));
  t.after(() => {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  });

  mkdirSync(join(root, "scripts"), { recursive: true });
  copyFileSync(launcherSource, join(root, "scripts", "start-local.mjs"));
  copyFileSync(cmdSource, join(root, "启动网站.cmd"));

  mkdirSync(join(root, "dist", "assets"), { recursive: true });
  writeFileSync(join(root, "dist", "index.html"), "<!doctype html><title>stub</title>\n");
  writeFileSync(join(root, "dist", "assets", "index.js"), "export {};\n");
  mkdirSync(join(root, "dist-server"), { recursive: true });
  writeFileSync(join(root, "dist-server", "index.js"), STUB_SERVER);
  writeFileSync(join(root, "dist-server", "app.js"), "export {};\n");

  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "main.ts"), "export {};\n");
  mkdirSync(join(root, "server"), { recursive: true });
  writeFileSync(join(root, "server", "index.ts"), "export {};\n");
  mkdirSync(join(root, "public"), { recursive: true });
  writeFileSync(join(root, "public", "robots.txt"), "User-agent: *\n");

  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "launcher-fixture", private: true, type: "module" }),
  );
  writeFileSync(join(root, "package-lock.json"), "{}\n");
  for (const name of [
    "index.html",
    "vite.config.ts",
    "vite-plugin-city-atlas.ts",
    "tsconfig.json",
    "tsconfig.app.json",
    "tsconfig.server.json",
  ]) {
    writeFileSync(join(root, name), "// stub\n");
  }

  mkdirSync(join(root, "node_modules"), { recursive: true });
  writeFileSync(join(root, "node_modules", ".package-lock.json"), "{}\n");
  for (const dependency of launcher.REQUIRED_DEPENDENCIES) {
    mkdirSync(join(root, "node_modules", dependency), { recursive: true });
    writeFileSync(join(root, "node_modules", dependency, "package.json"), "{}\n");
  }

  const oldTime = new Date(Date.now() - 120_000);
  const now = new Date();
  for (const file of walk(root)) {
    const rel = relative(root, file);
    const isArtifact =
      rel.startsWith(`dist${sep}`) || rel.startsWith(`node_modules${sep}`);
    utimesSync(file, isArtifact ? now : oldTime, isArtifact ? now : oldTime);
  }
  return root;
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve(server.address().port);
    });
  });
}

async function closeServer(server) {
  if (!server.listening) return;
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

async function freePort() {
  const server = createServer();
  const port = await listen(server);
  await closeServer(server);
  return port;
}

function siteHandler(req, res) {
  return versionedSiteHandler(promptVersion, req, res);
}

function versionedSiteHandler(version, req, res) {
  if (req.url === "/api/prompt") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ version, text: responseSchema }));
    return;
  }
  res.writeHead(404);
  res.end();
}

function spawnLauncher(root, port, args = ["--no-browser"], cwd = root) {
  const child = spawn(
    process.execPath,
    [join(root, "scripts", "start-local.mjs"), ...args],
    {
      cwd,
      env: { ...process.env, PORT: String(port), HOST: "127.0.0.1" },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  const state = { stdout: "", stderr: "" };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    state.stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    state.stderr += chunk;
  });
  return { child, state };
}

async function waitUntil(predicate, timeoutMs = 10_000, label = "条件") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`等待超时：${label}`);
}

function waitForExit(child, timeoutMs = 5000) {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("等待进程退出超时")), timeoutMs);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

function killTree(pid) {
  if (pid === undefined) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // ignore
    }
  }
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: "GET" }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

// --------------------------------------------------------------------------

test("Node 版本门槛、端口、回环地址与参数解析", () => {
  assert.equal(launcher.nodeVersionAtLeast("22.12.0", "22.12.0"), true);
  assert.equal(launcher.nodeVersionAtLeast("v22.12.1", "22.12.0"), true);
  assert.equal(launcher.nodeVersionAtLeast("23.0.0", "22.12.0"), true);
  assert.equal(launcher.nodeVersionAtLeast("22.11.99", "22.12.0"), false);
  assert.equal(launcher.nodeVersionAtLeast("20.19.0", "22.12.0"), false);

  assert.equal(launcher.parsePort(undefined), 4178);
  assert.equal(launcher.parsePort("4321"), 4321);
  assert.equal(launcher.parsePort("0"), null);
  assert.equal(launcher.parsePort("65536"), null);
  assert.equal(launcher.parsePort("abc"), null);

  assert.equal(launcher.parseHost("127.0.0.1"), "127.0.0.1");
  assert.equal(launcher.parseHost("localhost"), "localhost");
  assert.equal(launcher.parseHost("[::1]"), "::1");
  assert.equal(launcher.parseHost("0.0.0.0"), null);
  assert.equal(launcher.parseHost("192.168.1.5"), null);

  assert.equal(launcher.parseArgs(["--no-browser"]).noBrowser, true);
  assert.equal(launcher.parseArgs(["--help"]).help, true);
  assert.match(launcher.parseArgs(["--bogus"]).error, /未知参数/);

  const win = launcher.browserCommand("http://127.0.0.1:4178", "win32");
  assert.equal(win.windowsVerbatimArguments, true);
  assert.equal(win.args.at(-1), 'start "" "http://127.0.0.1:4178"');
  assert.equal(launcher.browserCommand("http://evil.example", "win32"), null);
  assert.equal(launcher.browserCommand("javascript:alert(1)", "win32"), null);
});

test(".env 小解析只读 PORT/HOST，不执行内容", () => {
  const values = launcher.parseDotenv(
    '# comment\nPORT=4321\nexport HOST="127.0.0.1"\nOTHER=x # tail\n',
  );
  assert.equal(values.PORT, "4321");
  assert.equal(values.HOST, "127.0.0.1");
  assert.equal(values.OTHER, undefined);

  const config = launcher.resolveSiteConfig("/nonexistent-fixture", {
    PORT: "5123",
    HOST: "127.0.0.1",
  });
  assert.deepEqual(config, { host: "127.0.0.1", port: 5123, url: "http://127.0.0.1:5123" });
  assert.match(
    launcher.resolveSiteConfig("/nonexistent-fixture", { PORT: "abc" }).error,
    /端口无效/,
  );
  assert.match(
    launcher.resolveSiteConfig("/nonexistent-fixture", { HOST: "0.0.0.0" }).error,
    /回环地址/,
  );
});

test("probeSite 能区分本站、旧提示词版本、空闲与被其它程序占用", async (t) => {
  assert.equal(launcher.isThisSitePrompt({ version: promptVersion, text: responseSchema }), true);
  assert.equal(launcher.isThisSitePrompt({ version: previousPromptVersion, text: responseSchema }), false);
  assert.equal(launcher.isThisSitePrompt({ version: "other", text: responseSchema }), false);
  assert.equal(launcher.isThisSitePrompt({ version: promptVersion, text: "candidates" }), false);

  const site = createServer(siteHandler);
  const sitePort = await listen(site);
  t.after(() => closeServer(site));
  assert.equal((await launcher.probeSite(`http://127.0.0.1:${sitePort}`)).state, "site");

  const previousSite = createServer((req, res) => versionedSiteHandler(previousPromptVersion, req, res));
  const previousPort = await listen(previousSite);
  t.after(() => closeServer(previousSite));
  const outdated = await launcher.probeSite(`http://127.0.0.1:${previousPort}`);
  assert.deepEqual(outdated, { state: "version-mismatch", version: previousPromptVersion });

  const stranger = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<h1>hello</h1>");
  });
  const strangerPort = await listen(stranger);
  t.after(() => closeServer(stranger));
  const foreign = await launcher.probeSite(`http://127.0.0.1:${strangerPort}`);
  assert.equal(foreign.state, "foreign");
  assert.equal(typeof foreign.detail, "string");

  const port = await freePort();
  assert.equal((await launcher.probeSite(`http://127.0.0.1:${port}`)).state, "free");

  const silent = createServer(() => {});
  const silentPort = await listen(silent);
  t.after(() => closeServer(silent));
  const timeout = await launcher.probeSite(`http://127.0.0.1:${silentPort}`, {
    timeoutMs: 200,
  });
  assert.equal(timeout.state, "foreign");
});

test("buildState / installState 识别缺产物、源码更新和依赖缺失", async (t) => {
  const root = makeFixture(t);
  assert.equal(launcher.buildState(root).needed, false);
  assert.equal(launcher.installState(root).status, "ready");
  assert.equal(launcher.installState(root).needed, false);

  const mainSource = join(root, "src", "main.ts");
  const later = new Date(Date.now() + 5_000);
  utimesSync(mainSource, later, later);
  const stale = launcher.buildState(root);
  assert.equal(stale.needed, true);
  assert.match(stale.reason, /源代码/);

  const root2 = makeFixture(t);
  rmSync(join(root2, "dist", "index.html"));
  assert.equal(launcher.buildState(root2).needed, true);

  const root3 = makeFixture(t);
  rmSync(join(root3, "node_modules", "vite", "package.json"));
  const incomplete = launcher.installState(root3);
  assert.equal(incomplete.status, "incomplete");
  assert.deepEqual(incomplete.missing, ["vite"]);
  assert.equal(incomplete.needed, false);

  // 已有 node_modules 但缺包：只提示用户，绝不自动 npm ci（npm ci 会整体删除 node_modules）。
  const port = await freePort();
  const { child, state } = spawnLauncher(root3, port);
  t.after(() => killTree(child.pid));
  assert.equal(await waitForExit(child, 5000), 1);
  assert.match(state.stderr, /依赖不完整/);
  assert.match(state.stderr, /不会自动重新安装/);
  assert.doesNotMatch(state.stdout + state.stderr, /正在运行 npm ci/);

  const root4 = makeFixture(t);
  const newer = new Date(Date.now() + 5_000);
  utimesSync(join(root4, "package-lock.json"), newer, newer);
  // 只改 package scripts / lock 时间不是缺依赖：不得触发 npm ci。
  utimesSync(join(root4, "package.json"), newer, newer);
  assert.equal(launcher.installState(root4).status, "ready");

  const root5 = makeFixture(t);
  rmSync(join(root5, "node_modules"), { recursive: true, force: true });
  assert.equal(launcher.installState(root5).status, "install");

  const root6 = makeFixture(t);
  rmSync(join(root6, "node_modules"), { recursive: true, force: true });
  mkdirSync(join(root6, "node_modules"));
  assert.equal(launcher.installState(root6).status, "install");
});

test("临时端口启动：从其它工作目录就绪，--no-browser 不打开浏览器，停止后端口释放", async (t) => {
  const root = makeFixture(t);
  const elsewhere = mkdtempSync(join(tmpdir(), "别处 工作目录-"));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  const port = await freePort();

  const { child, state } = spawnLauncher(root, port, ["--no-browser"], elsewhere);
  t.after(() => killTree(child.pid));
  await waitUntil(() => state.stdout.includes("跳过打开浏览器"), 10_000, "网站就绪输出");

  assert.match(state.stdout, new RegExp(`http://127\\.0\\.0\\.1:${port}`));
  assert.match(state.stdout, /--no-browser/);
  assert.equal(child.exitCode, null);
  const response = await httpGet(`http://127.0.0.1:${port}/api/prompt`);
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.body).version, promptVersion);

  killTree(child.pid);
  await waitForExit(child);
  let after = await launcher.probeSite(`http://127.0.0.1:${port}`);
  for (let attempt = 0; attempt < 100 && after.state !== "free"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    after = await launcher.probeSite(`http://127.0.0.1:${port}`);
  }
  assert.equal(after.state, "free");
});

test("中文空格项目根：根目录本身带中文和空格也能启动并响应", async (t) => {
  const root = makeFixture(t, "名侦探 中文 启动测试-");
  const port = await freePort();

  const { child, state } = spawnLauncher(root, port);
  t.after(() => killTree(child.pid));
  await waitUntil(
    () => state.stdout.includes("跳过打开浏览器") || state.stderr.includes("[错误]"),
    15_000,
    "中文空格根目录的网站就绪输出",
  );
  assert.match(state.stdout, /网站已就绪/);
  assert.ok(state.stdout.includes(root), "项目目录输出应是中文空格根目录");
  assert.match(state.stdout, /--no-browser/);

  const response = await httpGet(`http://127.0.0.1:${port}/api/prompt`);
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.body).version, promptVersion);

  killTree(child.pid);
  await waitForExit(child).catch(() => {});
});

test("重复启动：发现本站已运行就复用并退出，不重复启动", async (t) => {
  const existing = createServer(siteHandler);
  const port = await listen(existing);
  t.after(() => closeServer(existing));

  const root = makeFixture(t);
  const { child, state } = spawnLauncher(root, port);
  t.after(() => killTree(child.pid));
  const code = await waitForExit(child, 5000);

  assert.equal(code, 0);
  assert.match(state.stdout, /检测到本站已在运行/);
  assert.match(state.stdout, /复用/);
  assert.doesNotMatch(state.stdout, /正在启动本地网站/);
  const response = await httpGet(`http://127.0.0.1:${port}/api/prompt`);
  assert.equal(response.status, 200);
});

test("旧提示词本站：拒绝复用并保留原进程运行", async (t) => {
  let hits = 0;
  const existing = createServer((req, res) => {
    hits += 1;
    versionedSiteHandler(previousPromptVersion, req, res);
  });
  const port = await listen(existing);
  t.after(() => closeServer(existing));

  const root = makeFixture(t);
  const { child, state } = spawnLauncher(root, port);
  const code = await waitForExit(child, 5000);

  assert.equal(code, 1);
  assert.match(state.stderr, /正在使用提示词 geo-v5，当前项目为 geo-v6/);
  assert.match(state.stderr, /等待推理结束/);
  assert.doesNotMatch(state.stdout, /正在启动本地网站/);
  const response = await httpGet(`http://127.0.0.1:${port}/api/prompt`);
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.body).version, previousPromptVersion);
  assert.ok(hits >= 2, "启动器退出后旧站点仍正常应答");
});

test("端口冲突：其它程序占用时清楚报错，不结束它", async (t) => {
  let hits = 0;
  const stranger = createServer((_req, res) => {
    hits += 1;
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("not the detective site");
  });
  const port = await listen(stranger);
  t.after(() => closeServer(stranger));

  const root = makeFixture(t);
  const { child, state } = spawnLauncher(root, port);
  t.after(() => killTree(child.pid));
  const code = await waitForExit(child, 5000);

  assert.notEqual(code, 0);
  const combined = state.stdout + state.stderr;
  assert.match(combined, /已被其它程序占用/);
  assert.match(combined, /不会结束/);
  assert.doesNotMatch(combined, /npm/);
  const response = await httpGet(`http://127.0.0.1:${port}/api/prompt`);
  assert.equal(response.status, 200);
  assert.ok(hits >= 2, "被占用的程序在启动器退出后仍应答");
});

test("启动网站.cmd 能从带中文和空格的根目录及目录中调用", async (t) => {
  const root = makeFixture(t, "名侦探 中文 启动测试-");
  const elsewhere = mkdtempSync(join(tmpdir(), "别处 目录-"));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  const port = await freePort();
  const cmdPath = join(root, "启动网站.cmd");
  const comspec = process.env.ComSpec || "cmd.exe";

  const child = spawn(comspec, ["/d", "/s", "/c", `""${cmdPath}" --no-browser"`], {
    cwd: elsewhere,
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1" },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    windowsVerbatimArguments: true,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  t.after(() => killTree(child.pid));

  await waitUntil(() => stdout.includes("网站已就绪") || stderr.includes("[错误]"), 15_000, "cmd 启动输出");
  assert.match(stdout, /网站已就绪/);
  const response = await httpGet(`http://127.0.0.1:${port}/api/prompt`);
  assert.equal(response.status, 200);

  killTree(child.pid);
  await waitForExit(child).catch(() => {});
});
