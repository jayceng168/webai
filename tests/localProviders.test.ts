import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { isLocalProvider, localProviderIds, providerIds } from "../server/catalog.js";

test("HIDE_LOCAL_PROVIDERS=1 隐藏本机服务并拒绝直接调用", async (t) => {
  process.env.NODE_ENV = "test";
  process.env.DETECTIVE_TEST_DIR = "";
  const prevHide = process.env.HIDE_LOCAL_PROVIDERS;
  t.after(() => {
    if (prevHide === undefined) delete process.env.HIDE_LOCAL_PROVIDERS;
    else process.env.HIDE_LOCAL_PROVIDERS = prevHide;
  });

  const { app } = await import("../server/app.js");
  const { db } = await import("../server/community.js");
  const server = createServer((req, res) => app(req, res)).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
    db.close();
  });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  assert.deepEqual(localProviderIds, ["ollama", "magpie"]);
  assert.equal(isLocalProvider("ollama"), true);
  assert.equal(isLocalProvider("magpie"), true);
  assert.equal(isLocalProvider("openai"), false);

  // 默认未开启时返回全部 16 个服务商
  delete process.env.HIDE_LOCAL_PROVIDERS;
  const openRes = await fetch(`${base}/api/providers`);
  assert.equal(openRes.status, 200);
  const openData = (await openRes.json()) as Record<string, unknown>;
  assert.equal(Object.keys(openData).length, providerIds.length);
  assert.ok("ollama" in openData && "magpie" in openData);

  // 开启后隐藏 ollama 和 magpie
  process.env.HIDE_LOCAL_PROVIDERS = "1";
  const hiddenRes = await fetch(`${base}/api/providers`);
  assert.equal(hiddenRes.status, 200);
  const hiddenData = (await hiddenRes.json()) as Record<string, unknown>;
  assert.equal("ollama" in hiddenData, false);
  assert.equal("magpie" in hiddenData, false);
  assert.ok("openai" in hiddenData && "compatible" in hiddenData);
  assert.equal(Object.keys(hiddenData).length, providerIds.length - 2);

  // 登录后直接请求 /api/models/catalog 也会被拒绝
  const regRes = await fetch(`${base}/api/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Detective": "web" },
    body: JSON.stringify({ name: "localguard", password: "password-12345" }),
  });
  assert.equal(regRes.status, 200);
  const cookie = regRes.headers.get("set-cookie")?.split(";")[0] ?? "";
  for (const provider of ["ollama", "magpie"]) {
    const catRes = await fetch(`${base}/api/models/catalog`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Detective": "web",
        "X-Model-Consent": "catalog",
        Cookie: cookie,
      },
      body: JSON.stringify({ provider }),
    });
    assert.equal(catRes.status, 400);
    const body = (await catRes.json()) as { error: string };
    assert.match(body.error, /已隐藏本机模型服务/);
  }
});
