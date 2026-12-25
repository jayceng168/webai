import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import sharp from "sharp";

async function listen(t, handler) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

// Two local OpenAI-compatible relays with different ports, cities and fingerprints.
async function mockRelay(t, { city, fingerprint }) {
  const calls = [];
  const answer = JSON.stringify({
    candidates: [
      {
        address: [{ label: "city", value: city }],
        gps: null,
        confidence: 0.9,
        reasoning: "模拟线索",
      },
    ],
  });
  const origin = await listen(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      body = undefined;
    }
    calls.push({ method: req.method, path: req.url, headers: req.headers, raw, body });
    res.setHeader("content-type", "application/json; charset=utf-8");
    if (req.method === "GET" && req.url === "/v1/models") {
      res.end(
        JSON.stringify({
          object: "list",
          data: [{ id: "relay-other-vision" }, { id: "relay-shared-vision" }],
        }),
      );
      return;
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      const content = body?.messages?.[0]?.content;
      const hasImage =
        Array.isArray(content) && content.some((part) => part?.type === "image_url");
      res.end(
        JSON.stringify({
          id: "chatcmpl-relay-mock",
          object: "chat.completion",
          model: "relay-shared-vision",
          system_fingerprint: fingerprint,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: hasImage ? answer : "OK" },
              finish_reason: "stop",
            },
          ],
        }),
      );
      return;
    }
    if (req.method === "POST" && req.url === "/v1/responses") {
      const content = body?.input?.[0]?.content;
      const hasImage =
        Array.isArray(content) && content.some((part) => part?.type === "input_image");
      res.end(
        JSON.stringify({
          id: "resp_relay_mock",
          object: "response",
          status: "completed",
          model: "relay-shared-vision",
          system_fingerprint: fingerprint,
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: hasImage ? answer : "OK" }],
            },
          ],
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { message: "unexpected mock relay request" } }));
  });
  return {
    origin,
    host: new URL(origin).host,
    base: origin + "/v1",
    calls,
  };
}

function displayOf(storedModelId) {
  const match = storedModelId.match(
    /^relayv1:(.+)--m[0-9a-f]{16}--relay-([0-9a-f]{16})$/,
  );
  assert.ok(match, `unexpected stored relay model id: ${storedModelId}`);
  return match[1];
}

function relayTagOf(storedModelId) {
  const match = storedModelId.match(/--relay-([0-9a-f]{16})$/);
  assert.ok(match, `unexpected stored relay model id: ${storedModelId}`);
  return match[1].slice(0, 8);
}

// A local relay that returns structured 403 error codes. The prose message
// deliberately contains tokens that must never be read: only error.code may
// pick the fixed, stage-specific safe copy.
async function mock403Relay(t) {
  const calls = [];
  const state = { catalogDenied: true, responseDenied: true };
  const origin = await listen(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    calls.push({
      method: req.method,
      path: req.url,
      headers: req.headers,
      raw,
      body: raw ? JSON.parse(raw) : undefined,
    });
    res.setHeader("content-type", "application/json; charset=utf-8");
    if (req.method === "GET" && req.url === "/v1/models") {
      if (state.catalogDenied) {
        res.statusCode = 403;
        res.end(
          JSON.stringify({
            error: {
              code: "endpoint_disabled",
              message:
                "RAW_UPSTREAM_SECRET_CATALOG model_not_allowed insufficient_quota",
            },
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({ object: "list", data: [{ id: "relay-shared-vision" }] }),
      );
      return;
    }
    if (req.method === "POST" && req.url === "/v1/responses") {
      if (state.responseDenied) {
        res.statusCode = 403;
        res.end(
          JSON.stringify({
            error: {
              code: "model_not_allowed",
              message:
                "RAW_UPSTREAM_SECRET_RESPONSES endpoint_disabled insufficient_quota",
            },
          }),
        );
        return;
      }
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { message: "unexpected mock 403 relay request" } }));
  });
  return {
    origin,
    host: new URL(origin).host,
    base: origin + "/v1",
    calls,
    state,
  };
}

test(
  "第三方中转：首页与照片挑战可选 chat/responses、自有地址与 Key、目录预检、持久化隔离与无重复计费",
  { timeout: 120000 },
  async (t) => {
    assert.ok(process.env.NODE_TEST_CONTEXT);
    process.env.DETECTIVE_TEST_DIR = "";
    const siteDefaultKey = "site-default-unused-relay-key";
    process.env.COMPATIBLE_BASE_URL = "https://site-default.invalid/v1";
    process.env.COMPATIBLE_API_KEY = siteDefaultKey;

    // The browser route blocks external traffic. This also guards the server
    // process against accidentally falling back to the site default receiver.
    const serverExternal = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const href =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(href);
      if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
        serverExternal.push(url.href);
        throw new Error("relay e2e blocked external fetch: " + url.origin);
      }
      return realFetch.call(globalThis, input, init);
    };
    t.after(() => {
      globalThis.fetch = realFetch;
    });

    const keyA = "sk-relay-A-only-7f3a9c1e";
    const keyB = "sk-relay-B-only-2d8b4e60";
    const mockA = await mockRelay(t, { city: "杭州", fingerprint: "fp_relay_a_chat" });
    const mockB = await mockRelay(t, {
      city: "南京",
      fingerprint: "fp_relay_b_responses",
    });
    const baseA = mockA.base;
    const baseB = mockB.base;
    const hostA = mockA.host;
    const hostB = mockB.host;
    const allSecrets = [baseA, hostA, keyA, baseB, hostB, keyB];
    const assertNoSecrets = (text, label) => {
      for (const secret of allSecrets)
        assert.ok(!text.includes(secret), `${label} must not contain ${secret}`);
    };

    const { app, responseSchema } = await import("../dist-server/app.js");
    const { db } = await import("../dist-server/community.js");
    assert.ok(db.memory);
    t.after(() => db.close());
    const base = await listen(t, app);

    const browser = await chromium.launch({
      channel: process.env.BROWSER_CHANNEL || "chrome",
      headless: true,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(8000);
    const external = [];
    const site = [];
    const errors = [];
    const apiBodies = [];
    const pendingBodies = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text());
    });
    page.on("response", (response) => {
      let url;
      try {
        url = new URL(response.url());
      } catch {
        return;
      }
      if (url.origin !== base || !url.pathname.startsWith("/api/")) return;
      if (!(response.headers()["content-type"] || "").includes("application/json")) return;
      pendingBodies.push(
        response
          .text()
          .then((text) => apiBodies.push({ path: url.pathname, text }))
          .catch((error) => errors.push("response capture: " + error.message)),
      );
    });
    await page.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin === base) {
        if (url.pathname.startsWith("/api/"))
          site.push({
            path: url.pathname,
            method: request.method(),
            headers: request.headers(),
            body: request.postDataBuffer()?.toString() ?? "",
          });
        return route.continue();
      }
      external.push(url.href);
      return route.abort();
    });

    const button = (name) => page.getByRole("button", { name, exact: true });
    // The relay URL help text also mentions "API Key", so label matching is
    // ambiguous here. Address each relay control by its stable form name.
    const provider = page.locator('select[name="provider"]');
    const model = page.locator('select[name="model"]');
    const protocol = page.locator('select[name="protocol"]');
    const relayUrl = page.locator('input[name="relayBaseUrl"]');
    const apiKey = page.locator('input[name="apiKey"]');
    const keyCleared = () =>
      page.waitForFunction(
        () => document.querySelector('input[name="apiKey"]')?.value === "",
      );
    const lastSite = (path, method) =>
      site.filter((request) => request.path === path && (!method || request.method === method)).at(-1);
    const rows = () =>
      db
        .prepare("SELECT provider, model FROM results WHERE photo = ? ORDER BY id")
        .all(photoId)
        .map((row) => ({ provider: row.provider, model: row.model }));

    async function openAdvanced() {
      const details = page.locator("details.model-advanced");
      if (!(await details.evaluate((element) => element.open)))
        await details.locator("summary").click();
    }

    async function configureRelay({ protocol: chosen, url, key }) {
      // Any address/protocol edit clears the Key, so fill in this exact order.
      await provider.selectOption("compatible");
      await protocol.selectOption(chosen);
      await relayUrl.fill(url);
      await apiKey.fill(key);
      assert.equal(await protocol.inputValue(), chosen);
      assert.equal(await relayUrl.inputValue(), url);
    }

    async function chooseRelayModel(mock, options) {
      await configureRelay(options);
      await openAdvanced();
      const before = mock.calls.length;
      await button("从服务商列表选择").click();
      await button("确认读取模型列表").waitFor();
      assert.equal(mock.calls.length, before, "opening the catalog must not call upstream");
      const [response] = await Promise.all([
        page.waitForResponse(
          (res) =>
            res.request().method() === "POST" &&
            new URL(res.url()).pathname === "/api/models/catalog",
        ),
        button("确认读取模型列表").click(),
      ]);
      assert.equal(response.status(), 200);
      const data = await response.json();
      assert.deepEqual(data.models, ["relay-other-vision", "relay-shared-vision"]);
      await page
        .locator(".model-catalog-result")
        .filter({ hasText: "已读取 2 个模型" })
        .waitFor();
      await model.selectOption("relay-shared-vision");
      assert.equal(await model.inputValue(), "relay-shared-vision");
      assert.equal(mock.calls.length, before + 1, "only one directory read");
      assert.equal(mock.calls[before].method, "GET");
      assert.equal(mock.calls[before].path, "/v1/models");
    }

    async function preflight(mock, expectedFingerprint) {
      await openAdvanced();
      const before = mock.calls.length;
      await button("型号预检").click();
      await button("同意调用并预检").waitFor();
      assert.equal(mock.calls.length, before, "opening preflight must not call upstream");
      const [response] = await Promise.all([
        page.waitForResponse(
          (res) =>
            res.request().method() === "POST" &&
            new URL(res.url()).pathname === "/api/models/check",
        ),
        button("同意调用并预检").click(),
      ]);
      assert.equal(response.status(), 200);
      const evidence = await response.json();
      assert.equal(evidence.fingerprint, expectedFingerprint);
      assert.equal(evidence.reportedModel, "relay-shared-vision");
      await page
        .locator('.model-evidence[role="status"]')
        .filter({ hasText: expectedFingerprint })
        .waitFor();
      assert.equal(mock.calls.length, before + 1);
    }

    async function runHome(mock, { city, url, protocol: chosen }) {
      await page.locator(".consent input[type=checkbox]").check();
      const beforePosts = mock.calls.filter((call) => call.method === "POST").length;
      const [response] = await Promise.all([
        page.waitForResponse(
          (res) =>
            res.request().method() === "POST" &&
            new URL(res.url()).pathname === "/api/analyze",
        ),
        button("开始拍摄定位").click(),
      ]);
      assert.equal(response.status(), 200);
      const data = await response.json();
      assert.equal(data.provider, "compatible");
      assert.equal(data.model, "relay-shared-vision");
      assert.equal(data.recorded, false);
      assert.ok(
        Array.isArray(data.candidates) &&
          data.candidates.some((candidate) =>
            candidate.address?.some((part) => part.value === city),
          ),
        `home result should contain ${city}`,
      );
      // The Key is cleared in finally. The result must stay visible afterwards.
      await keyCleared();
      const predictionToggle = page.locator(".result-actions button[aria-expanded]");
      if ((await predictionToggle.getAttribute("aria-expanded")) !== "true")
        await predictionToggle.click();
      for (const summary of await page.locator(".results article.panel details:not([open]) > summary").all())
        await summary.click();
      const card = page.locator(".results article.panel").filter({ hasText: city });
      await card.waitFor();
      assert.equal(await page.locator(".results .rank").count(), 1);
      assert.ok((await page.locator(".results .rank").innerText()).includes("relay-shared-vision"));
      assert.ok((await card.innerText()).includes(city));
      assert.equal(
        mock.calls.filter((call) => call.method === "POST").length,
        beforePosts + 1,
      );
      await page.waitForTimeout(100);
      assert.equal(await card.count(), 1, "home result must not vanish after the call");
      assert.equal(await apiKey.inputValue(), "");
      assert.equal(await relayUrl.inputValue(), url);
      assert.equal(await protocol.inputValue(), chosen);
      assertNoSecrets(await page.locator(".results").innerText(), "home result");
      return data;
    }

    async function expandGroup(group) {
      for (const summary of await group.locator("details:not([open]) > summary").all())
        await summary.click();
    }

    async function expandAllRuns() {
      const groups = page.locator(".challenge-run");
      for (let index = 0; index < (await groups.count()); index++)
        await expandGroup(groups.nth(index));
    }

    const receipt = page.locator(".run-receipt");
    const historyTitle = page.locator(".photo-history h3");

    await page.goto(base, { waitUntil: "networkidle" });
    await button("注册").click();
    const account = page.locator("dialog.account");
    await account.getByLabel("用户名").fill("中转验收员");
    await account.getByLabel("密码", { exact: true }).fill("Test-Relay-8826");
    await account.getByLabel("确认密码").fill("Test-Relay-8826");
    await button("注册账号").click();
    await button("保存照片").waitFor();

    const image = await sharp({
      create: { width: 120, height: 90, channels: 3, background: "#476342" },
    })
      .jpeg()
      .toBuffer();
    await page.locator(".photo-panel input[type=file]").setInputFiles({
      name: "RELAY_TEST_PHOTO.jpg",
      mimeType: "image/jpeg",
      buffer: image,
    });
    await page.locator(".upload img").waitFor();
    // The home run requires a real-address layer for scoring; only the
    // third-party relay behaviour is under test here.
    await page.locator(".levels .value-input").nth(2).fill("杭州");

    // Fresh compatible row defaults to chat, then A uses chat with preflight.
    await provider.selectOption("compatible");
    assert.equal(await protocol.inputValue(), "chat");
    assert.match(await protocol.locator("option:checked").innerText(), /Chat Completions（默认）/);
    await chooseRelayModel(mockA, { protocol: "chat", url: baseA, key: keyA });
    await preflight(mockA, "fp_relay_a_chat");
    await runHome(mockA, { city: "杭州", url: baseA, protocol: "chat" });
    const homeA = lastSite("/api/analyze", "POST");
    assert.equal(homeA.headers["x-photo-consent"], "confirmed");
    assert.equal(homeA.headers["x-provider-base-url"], baseA);
    assert.equal(homeA.headers["x-provider-key"], keyA);
    assert.equal(homeA.headers["x-relay-protocol"], "chat");
    assert.equal(homeA.headers["x-compare-model"], "yes");
    assert.match(homeA.body, /name="provider"\r\n\r\ncompatible/);
    assert.match(homeA.body, /name="model"\r\n\r\nrelay-shared-vision/);
    assert.ok(homeA.body.includes('filename="photo.jpg"'));

    // B explicitly selects responses; its result is separate from A's.
    await chooseRelayModel(mockB, { protocol: "responses", url: baseB, key: keyB });
    assert.equal(await protocol.inputValue(), "responses");
    await preflight(mockB, "fp_relay_b_responses");
    await runHome(mockB, { city: "南京", url: baseB, protocol: "responses" });
    const homeB = lastSite("/api/analyze", "POST");
    assert.equal(homeB.headers["x-provider-base-url"], baseB);
    assert.equal(homeB.headers["x-provider-key"], keyB);
    assert.equal(homeB.headers["x-relay-protocol"], "responses");
    assert.equal(homeB.headers["x-compare-model"], "yes");
    assert.match(homeB.body, /name="provider"\r\n\r\ncompatible/);
    assert.match(homeB.body, /name="model"\r\n\r\nrelay-shared-vision/);

    // Save the photo and enter its challenge page.
    await button("保存照片").click();
    const save = page.locator("dialog.save-dialog");
    await save.waitFor();
    await save.getByLabel(/拥有图片使用权/).check();
    await button("确认保存到我的照片").click();
    // Saving first shows the local recovery-key confirmation; only then does
    // "完成并查看照片" navigate to the saved photo's challenge.
    await button("完成并查看照片").waitFor();
    await button("完成并查看照片").click();
    await page.waitForFunction(() => location.hash.startsWith("#photo/"));
    const photoId = await page.evaluate(() => location.hash.slice("#photo/".length));
    assert.ok(photoId, "saved photo id must be present in the hash");
    await page.locator(".challenge").waitFor();
    const analyzePath = `/api/photos/${photoId}/analyze`;
    const detailPath = `/api/photos/${photoId}`;

    // Saved-photo challenge A: chat + preflight, first recorded run.
    await provider.selectOption("compatible");
    assert.equal(await protocol.inputValue(), "chat");
    await chooseRelayModel(mockA, { protocol: "chat", url: baseA, key: keyA });
    await preflight(mockA, "fp_relay_a_chat");
    await button("开始挑战").waitFor();
    assert.equal(await page.locator(".repeat-choices").count(), 0);
    const consentA = page.locator(".panel.consent > label").filter({ hasText: "可能产生费用" });
    await consentA.waitFor();
    assert.match(await consentA.innerText(), /授权将照片发送给 1 个模型/);
    await consentA.locator('input[type="checkbox"]').check();
    const aPostsBefore = mockA.calls.filter((call) => call.method === "POST").length;
    const analyzeBeforeA = site.filter((request) => request.path === analyzePath).length;
    const [aResponse] = await Promise.all([
      page.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          new URL(res.url()).pathname === analyzePath,
      ),
      button("开始挑战").click(),
    ]);
    assert.equal(aResponse.status(), 200);
    const aRun = await aResponse.json();
    assert.equal(aRun.provider, "compatible");
    assert.equal(aRun.rawModel, "relay-shared-vision");
    assert.equal(aRun.recorded, true);
    assert.equal(aRun.attempts, 1);
    assert.equal(aRun.model, aRun.storedModelId);
    assert.equal(aRun.ownRun, 1);
    assert.match(
      aRun.storedModelId,
      /^relayv1:relay-shared-vision--m[0-9a-f]{16}--relay-[0-9a-f]{16}$/,
    );
    assert.ok(
      aRun.candidates.some((candidate) =>
        candidate.address?.some((part) => part.value === "杭州"),
      ),
    );
    assertNoSecrets(JSON.stringify(aRun), "challenge A response");
    const aStored = aRun.storedModelId;
    const aDisplay = displayOf(aStored);
    assert.equal(aDisplay, "relay-shared-vision");
    assert.equal(site.filter((request) => request.path === analyzePath).length, analyzeBeforeA + 1);
    const aRequest = lastSite(analyzePath, "POST");
    assert.equal(aRequest.headers["x-photo-consent"], "confirmed");
    assert.equal(aRequest.headers["x-provider-base-url"], baseA);
    assert.equal(aRequest.headers["x-provider-key"], keyA);
    assert.equal(aRequest.headers["x-relay-protocol"], "chat");
    assert.equal(aRequest.headers["x-repeat-run"], undefined);
    assert.equal(aRequest.headers["x-compare-model"], "yes");
    assert.match(aRequest.body, /name="provider"\r\n\r\ncompatible/);
    assert.match(aRequest.body, /name="model"\r\n\r\nrelay-shared-vision/);
    // Saved-photo challenges reuse the stored image on the server; the browser
    // only sends the selected model/provider and the consent headers.
    assert.ok(!aRequest.body.includes(baseA) && !aRequest.body.includes(keyA));
    assert.equal(
      mockA.calls.filter((call) => call.method === "POST").length,
      aPostsBefore + 1,
    );
    await receipt.filter({ hasText: aDisplay }).filter({ hasText: "已记录首次结果" }).waitFor();
    const aGroup = page.locator(".challenge-run").filter({ hasText: aDisplay });
    await aGroup.waitFor();
    await historyTitle.filter({ hasText: "1 次成功" }).waitFor();
    await expandGroup(aGroup);
    const aGroupText = await aGroup.innerText();
    assert.ok(aGroupText.includes("杭州"));
    assert.ok(!aGroupText.includes("南京"));
    assert.ok(!aGroupText.includes("relayv1:"));
    assertNoSecrets(aGroupText, "challenge A history group");
    const historyA = await page.locator(".photo-history").innerText();
    assert.ok(historyA.includes(aDisplay));
    assert.ok(!historyA.includes("relayv1:"));
    assertNoSecrets(historyA, "photo history A");
    await keyCleared();
    assert.equal(await apiKey.inputValue(), "");
    assert.equal(await relayUrl.inputValue(), baseA);
    assert.equal(await protocol.inputValue(), "chat");
    assert.equal(
      await page.locator(".model-evidence").filter({ hasText: "预检返回型号" }).count(),
      0,
    );
    assert.deepEqual(rows(), [{ provider: "compatible", model: aStored }]);

    // Reload: the saved relay record is matched again, reused without any request.
    await page.reload({ waitUntil: "networkidle" });
    await page.locator(".challenge").waitFor();
    await page.locator(".challenge-run").filter({ hasText: aDisplay }).waitFor();
    await chooseRelayModel(mockA, { protocol: "chat", url: baseA, key: keyA });
    await button("查看已有结果").waitFor();
    assert.equal(await button("开始挑战").count(), 0);
    const reuseCounts = {
      aPosts: mockA.calls.filter((call) => call.method === "POST").length,
      bPosts: mockB.calls.filter((call) => call.method === "POST").length,
      analyzes: site.filter((request) => request.path === analyzePath).length,
      details: site.filter((request) => request.path === detailPath && request.method === "GET").length,
    };
    await button("查看已有结果").click();
    await keyCleared();
    await receipt
      .filter({ hasText: aDisplay })
      .filter({ hasText: "已读取已有结果，未重复调用" })
      .waitFor();
    assert.equal(mockA.calls.filter((call) => call.method === "POST").length, reuseCounts.aPosts);
    assert.equal(mockB.calls.filter((call) => call.method === "POST").length, reuseCounts.bPosts);
    assert.equal(site.filter((request) => request.path === analyzePath).length, reuseCounts.analyzes);
    assert.equal(
      site.filter((request) => request.path === detailPath && request.method === "GET").length,
      reuseCounts.details,
    );
    assert.equal(await page.locator(".challenge-run").count(), 1);
    await historyTitle.filter({ hasText: "1 次成功" }).waitFor();
    assert.equal(await apiKey.inputValue(), "");
    assert.equal(await relayUrl.inputValue(), baseA);
    assert.equal(await protocol.inputValue(), "chat");
    assert.equal(
      await page.locator(".model-evidence").filter({ hasText: "预检返回型号" }).count(),
      0,
    );
    const reusedText = await receipt.innerText();
    assert.ok(reusedText.includes(aDisplay));
    assert.ok(!reusedText.includes("relayv1:"));
    assertNoSecrets(reusedText, "reused receipt");

    // Challenge B: explicit responses, first recorded run, independent history.
    await chooseRelayModel(mockB, { protocol: "responses", url: baseB, key: keyB });
    assert.equal(await protocol.inputValue(), "responses");
    await button("开始挑战").waitFor();
    assert.equal(await button("查看已有结果").count(), 0);
    assert.equal(await page.locator(".repeat-choices input").count(), 0);
    const consentB = page.locator(".panel.consent > label").filter({ hasText: "可能产生费用" });
    await consentB.waitFor();
    assert.match(await consentB.innerText(), /授权将照片发送给 1 个模型/);
    await consentB.locator('input[type="checkbox"]').check();
    const aPostsBeforeB = mockA.calls.filter((call) => call.method === "POST").length;
    const bPostsBefore = mockB.calls.filter((call) => call.method === "POST").length;
    const analyzeBeforeB = site.filter((request) => request.path === analyzePath).length;
    const [bResponse] = await Promise.all([
      page.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          new URL(res.url()).pathname === analyzePath,
      ),
      button("开始挑战").click(),
    ]);
    assert.equal(bResponse.status(), 200);
    const bRun = await bResponse.json();
    assert.equal(bRun.provider, "compatible");
    assert.equal(bRun.rawModel, "relay-shared-vision");
    assert.equal(bRun.recorded, true);
    assert.equal(bRun.attempts, 1);
    assert.equal(bRun.model, bRun.storedModelId);
    assert.equal(bRun.ownRun, 1);
    assert.match(
      bRun.storedModelId,
      /^relayv1:relay-shared-vision--m[0-9a-f]{16}--relay-[0-9a-f]{16}$/,
    );
    assert.notEqual(bRun.storedModelId, aStored);
    assert.ok(
      bRun.candidates.some((candidate) =>
        candidate.address?.some((part) => part.value === "南京"),
      ),
    );
    assertNoSecrets(JSON.stringify(bRun), "challenge B response");
    const bStored = bRun.storedModelId;
    const bDisplay = displayOf(bStored);
    assert.equal(bDisplay, "relay-shared-vision");
    assert.equal(bDisplay, aDisplay);
    assert.equal(site.filter((request) => request.path === analyzePath).length, analyzeBeforeB + 1);
    const bRequest = lastSite(analyzePath, "POST");
    assert.equal(bRequest.headers["x-photo-consent"], "confirmed");
    assert.equal(bRequest.headers["x-provider-base-url"], baseB);
    assert.equal(bRequest.headers["x-provider-key"], keyB);
    assert.equal(bRequest.headers["x-relay-protocol"], "responses");
    assert.equal(bRequest.headers["x-repeat-run"], undefined);
    assert.equal(bRequest.headers["x-compare-model"], undefined);
    assert.match(bRequest.body, /name="provider"\r\n\r\ncompatible/);
    assert.match(bRequest.body, /name="model"\r\n\r\nrelay-shared-vision/);
    assert.ok(!bRequest.body.includes(baseB) && !bRequest.body.includes(keyB));
    assert.equal(
      mockB.calls.filter((call) => call.method === "POST").length,
      bPostsBefore + 1,
    );
    assert.equal(mockA.calls.filter((call) => call.method === "POST").length, aPostsBeforeB);
    await receipt.filter({ hasText: bDisplay }).filter({ hasText: "已记录首次结果" }).waitFor();
    assert.equal(await page.locator(".challenge-run").count(), 2);
    await historyTitle.filter({ hasText: "2 次成功" }).waitFor();
    await keyCleared();
    assert.equal(await apiKey.inputValue(), "");
    assert.equal(await relayUrl.inputValue(), baseB);
    assert.equal(await protocol.inputValue(), "responses");
    assert.equal(
      await page.locator(".model-evidence").filter({ hasText: "预检返回型号" }).count(),
      0,
    );
    await expandAllRuns();
    const groupA = page.locator(".challenge-run").filter({ hasText: "杭州" });
    const groupB = page.locator(".challenge-run").filter({ hasText: "南京" });
    assert.equal(await groupA.count(), 1);
    assert.equal(await groupB.count(), 1);
    const groupAText = await groupA.innerText();
    const groupBText = await groupB.innerText();
    assert.ok(groupAText.includes("杭州") && !groupAText.includes("南京"));
    assert.ok(groupBText.includes("南京") && !groupBText.includes("杭州"));
    const historyBoth = await page.locator(".photo-history").innerText();
    assert.ok(historyBoth.includes(aDisplay));
    const receiptBText = await receipt.innerText();
    for (const [label, text] of [
      ["challenge A history group", groupAText],
      ["challenge B history group", groupBText],
      ["photo history", historyBoth],
      ["challenge B receipt", receiptBText],
    ]) {
      assert.ok(!text.includes("relayv1:"), `${label} must not expose the stored model ID`);
      assert.ok(!text.includes(relayTagOf(aStored)), `${label} must not expose the relay fingerprint`);
      assert.ok(!text.includes(relayTagOf(bStored)), `${label} must not expose the relay fingerprint`);
      assertNoSecrets(text, label);
    }
    assert.deepEqual(rows(), [
      { provider: "compatible", model: aStored },
      { provider: "compatible", model: bStored },
    ]);

    // Back to A: reuse A's record only; B's history and upstream stay untouched.
    await chooseRelayModel(mockA, { protocol: "chat", url: baseA, key: keyA });
    await button("查看已有结果").waitFor();
    assert.equal(await button("开始挑战").count(), 0);
    const finalCounts = {
      aPosts: mockA.calls.filter((call) => call.method === "POST").length,
      bPosts: mockB.calls.filter((call) => call.method === "POST").length,
      analyzes: site.filter((request) => request.path === analyzePath).length,
      details: site.filter((request) => request.path === detailPath && request.method === "GET").length,
    };
    await button("查看已有结果").click();
    await keyCleared();
    await receipt
      .filter({ hasText: aDisplay })
      .filter({ hasText: "已读取已有结果，未重复调用" })
      .waitFor();
    assert.equal(mockA.calls.filter((call) => call.method === "POST").length, finalCounts.aPosts);
    assert.equal(mockB.calls.filter((call) => call.method === "POST").length, finalCounts.bPosts);
    assert.equal(site.filter((request) => request.path === analyzePath).length, finalCounts.analyzes);
    assert.equal(
      site.filter((request) => request.path === detailPath && request.method === "GET").length,
      finalCounts.details,
    );
    const finalReceipt = await receipt.innerText();
    assert.ok(finalReceipt.includes(aDisplay));
    assert.ok(!finalReceipt.includes("relayv1:"));
    assert.ok(!finalReceipt.includes(relayTagOf(aStored)));
    assertNoSecrets(finalReceipt, "final reused receipt");
    assert.equal(await page.locator(".challenge-run").count(), 2);
    await historyTitle.filter({ hasText: "2 次成功" }).waitFor();
    await expandAllRuns();
    const finalGroupA = page.locator(".challenge-run").filter({ hasText: "杭州" });
    const finalGroupB = page.locator(".challenge-run").filter({ hasText: "南京" });
    const finalAText = await finalGroupA.innerText();
    const finalBText = await finalGroupB.innerText();
    assert.ok(finalAText.includes("杭州") && !finalAText.includes("南京"));
    assert.ok(finalBText.includes("南京") && !finalBText.includes("杭州"));
    const finalHistory = await page.locator(".photo-history").innerText();
    assert.ok(finalHistory.includes(aDisplay));
    assert.ok(!finalHistory.includes("relayv1:"));
    assertNoSecrets(finalHistory, "final photo history");
    assert.equal(await apiKey.inputValue(), "");
    assert.equal(await relayUrl.inputValue(), baseA);
    assert.equal(await protocol.inputValue(), "chat");
    assert.equal(
      await page.locator(".model-evidence").filter({ hasText: "预检返回型号" }).count(),
      0,
    );
    assert.deepEqual(rows(), [
      { provider: "compatible", model: aStored },
      { provider: "compatible", model: bStored },
    ]);

    // No address or Key in API JSON, web storage, rendered history/receipts, or DB.
    await Promise.all(pendingBodies);
    for (const body of apiBodies) assertNoSecrets(body.text, `API response ${body.path}`);
    assert.ok(
      apiBodies.some(
        (body) =>
          body.path === detailPath &&
          body.text.includes(aStored) &&
          body.text.includes(bStored),
      ),
      "saved-photo history API should return both stored relay records",
    );
    const storage = await page.evaluate(() => ({
      local: { ...localStorage },
      session: { ...sessionStorage },
    }));
    const storageText = JSON.stringify(storage);
    assertNoSecrets(storageText, "browser storage");
    assert.ok(!storageText.includes("relayv1:"), "relay model IDs must not be stored in web storage");
    assert.ok(!storageText.includes("relayProtocol"), "relay protocol must not be stored in web storage");
    const tableNames = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((row) => row.name);
    const dump = {};
    for (const name of tableNames) {
      const quoted = `"${name.replaceAll('"', '""')}"`;
      const readable = db
        .prepare(`PRAGMA table_info(${quoted})`)
        .all()
        .filter((column) => !(String(column.type || "").toUpperCase().includes("BLOB")))
        .map((column) => `"${column.name.replaceAll('"', '""')}"`);
      dump[name] = readable.length
        ? db.prepare(`SELECT ${readable.join(",")} FROM ${quoted}`).all()
        : [];
    }
    const dbText = JSON.stringify(dump);
    assertNoSecrets(dbText, "database dump");
    assert.ok(dbText.includes(aStored) && dbText.includes(bStored));

    // Site API audit: explicit protocol on every compatible request, own base/key.
    const relaySite = site.filter(
      (request) =>
        ["/api/models/catalog", "/api/models/check", "/api/analyze"].includes(request.path) ||
        request.path === analyzePath,
    );
    const siteA = relaySite.filter((request) => request.headers["x-provider-base-url"] === baseA);
    const siteB = relaySite.filter((request) => request.headers["x-provider-base-url"] === baseB);
    assert.equal(siteA.length + siteB.length, relaySite.length, "unexpected relay request headers");
    assert.equal(relaySite.length, 13);
    const endpointCounts = (requests) => {
      const count = (path) => requests.filter((request) => request.path === path).length;
      return {
        catalog: count("/api/models/catalog"),
        check: count("/api/models/check"),
        analyze: count("/api/analyze"),
        photoAnalyze: count(analyzePath),
      };
    };
    assert.deepEqual(endpointCounts(siteA), { catalog: 4, check: 2, analyze: 1, photoAnalyze: 1 });
    assert.deepEqual(endpointCounts(siteB), { catalog: 2, check: 1, analyze: 1, photoAnalyze: 1 });
    for (const request of siteA) {
      assert.equal(request.headers["x-provider-base-url"], baseA);
      assert.equal(request.headers["x-provider-key"], keyA);
      assert.equal(request.headers["x-relay-protocol"], "chat");
      assert.notEqual(request.headers["x-provider-key"], siteDefaultKey);
    }
    for (const request of siteB) {
      assert.equal(request.headers["x-provider-base-url"], baseB);
      assert.equal(request.headers["x-provider-key"], keyB);
      assert.equal(request.headers["x-relay-protocol"], "responses");
      assert.notEqual(request.headers["x-provider-key"], siteDefaultKey);
    }
    for (const request of relaySite.filter((r) => r.path === "/api/models/catalog"))
      assert.deepEqual(JSON.parse(request.body), { provider: "compatible" });
    for (const request of relaySite.filter((r) => r.path === "/api/models/check"))
      assert.deepEqual(JSON.parse(request.body), {
        provider: "compatible",
        model: "relay-shared-vision",
      });

    // Upstream audit: each relay only got its own protocol, key and calls.
    const postsA = mockA.calls.filter((call) => call.method === "POST");
    const postsB = mockB.calls.filter((call) => call.method === "POST");
    assert.equal(mockA.calls.filter((call) => call.method === "GET").length, 4);
    assert.equal(postsA.length, 4);
    assert.equal(mockB.calls.filter((call) => call.method === "GET").length, 2);
    assert.equal(postsB.length, 3);
    assert.ok(
      mockA.calls.every(
        (call) =>
          (call.path === "/v1/models" && call.method === "GET") ||
          (call.path === "/v1/chat/completions" && call.method === "POST"),
      ),
    );
    assert.ok(
      mockB.calls.every(
        (call) =>
          (call.path === "/v1/models" && call.method === "GET") ||
          (call.path === "/v1/responses" && call.method === "POST"),
      ),
    );
    assert.ok(mockA.calls.every((call) => call.headers.authorization === "Bearer " + keyA));
    assert.ok(mockB.calls.every((call) => call.headers.authorization === "Bearer " + keyB));
    for (const call of mockA.calls)
      for (const foreign of [keyB, baseB, siteDefaultKey])
        assert.ok(!call.raw.includes(foreign), "relay A got foreign credentials or address");
    for (const call of mockB.calls)
      for (const foreign of [keyA, baseA, siteDefaultKey])
        assert.ok(!call.raw.includes(foreign), "relay B got foreign credentials or address");
    assert.ok(postsA.every((call) => call.body.model === "relay-shared-vision"));
    assert.ok(postsB.every((call) => call.body.model === "relay-shared-vision"));

    const chatChecks = postsA.filter((call) => typeof call.body.messages?.[0]?.content === "string");
    const chatPhotos = postsA.filter((call) => Array.isArray(call.body.messages?.[0]?.content));
    assert.equal(chatChecks.length, 2);
    assert.equal(chatPhotos.length, 2);
    for (const call of chatChecks) {
      assert.equal(call.body.messages[0].content, "Reply with OK.");
      assert.equal(call.body.max_tokens, 16);
      assert.ok(!call.raw.includes("image_url") && !call.raw.includes("data:image"));
    }
    for (const call of chatPhotos) {
      const parts = call.body.messages[0].content;
      assert.equal(parts.length, 2);
      const textPart = parts.find((part) => part.type === "text");
      const imagePart = parts.find((part) => part.type === "image_url");
      assert.ok(textPart && imagePart);
      assert.equal(textPart.text, responseSchema);
      assert.match(imagePart.image_url.url, /^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/);
    }

    const responsesChecks = postsB.filter((call) => !call.raw.includes('"input_image"'));
    const responsesPhotos = postsB.filter((call) => call.raw.includes('"input_image"'));
    assert.equal(responsesChecks.length, 1);
    assert.equal(responsesPhotos.length, 2);
    for (const call of responsesChecks) {
      assert.equal(call.body.max_output_tokens, 16);
      assert.deepEqual(call.body.input[0].content, [
        { type: "input_text", text: "Reply with OK." },
      ]);
      assert.ok(!call.raw.includes("image_url"));
    }
    for (const call of responsesPhotos) {
      const content = call.body.input[0].content;
      assert.equal(content.length, 2);
      assert.deepEqual(content[0], { type: "input_text", text: responseSchema });
      assert.equal(content[1].type, "input_image");
      assert.match(content[1].image_url, /^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/);
      assert.ok(!("max_output_tokens" in call.body));
    }

    // ---- Structured 403: fixed stage copy, structured code only, no retry ----
    const mockD = await mock403Relay(t);
    const baseD = mockD.base;
    const hostD = mockD.host;
    const keyD = "sk-relay-D-only-4c1e5b92";
    const dSecrets = [baseD, hostD, keyD];
    const assertNoDSecrets = (text, label) => {
      for (const secret of dSecrets)
        assert.ok(!text.includes(secret), `${label} must not contain ${secret}`);
    };

    await page.goto(base, { waitUntil: "networkidle" });
    await button("保存照片").waitFor();
    await page.locator(".photo-panel input[type=file]").setInputFiles({
      name: "RELAY_TEST_PHOTO.jpg",
      mimeType: "image/jpeg",
      buffer: image,
    });
    await page.locator(".upload img").waitFor();
    await page.locator(".levels .value-input").nth(2).fill("杭州");
    await provider.selectOption("compatible");
    await protocol.selectOption("responses");
    await relayUrl.fill(baseD);
    await apiKey.fill(keyD);

    // The exact Chinese wording may be tightened by the product team, so assert
    // the durable parts only: stage + protocol + allowed reason category.
    const assert403Copy = (message, { stage, reason, absent = [] }) => {
      assert.equal(typeof message, "string");
      assert.ok(message.includes("被拒绝（HTTP 403）"), `403 copy should say HTTP 403: ${message}`);
      assert.ok(message.includes(stage), `403 copy should name the stage/protocol: ${message}`);
      assert.ok(message.includes(reason), `403 copy should name the allowed reason category: ${message}`);
      assert.ok(!message.includes("RAW_UPSTREAM_SECRET"), "403 copy must not echo upstream message");
      for (const token of absent)
        assert.ok(!message.includes(token), `403 copy must not leak ${token}: ${message}`);
    };
    await openAdvanced();
    await button("从服务商列表选择").click();
    await button("确认读取模型列表").waitFor();
    const catalogStart = mockD.calls.length;
    const [catalogDenied] = await Promise.all([
      page.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          new URL(res.url()).pathname === "/api/models/catalog",
      ),
      button("确认读取模型列表").click(),
    ]);
    assert.equal(catalogDenied.status(), 502);
    const catalogDeniedBody = await catalogDenied.json();
    assert403Copy(catalogDeniedBody.error, {
      stage: "模型目录请求（GET /models）",
      reason: "模型目录接口未开放",
      absent: ["文本预检", "照片推理", "model_not_allowed", "insufficient_quota"],
    });
    assert.ok(!catalogDeniedBody.error.includes("RAW_UPSTREAM_SECRET_CATALOG"));
    await page
      .locator('.lookup-panel p[role="alert"]')
      .filter({ hasText: "模型目录请求（GET /models）被拒绝（HTTP 403）" })
      .waitFor();
    assert.equal(mockD.calls.length, catalogStart + 1);
    assert.equal(mockD.calls.at(-1).method, "GET");
    assert.equal(mockD.calls.at(-1).path, "/v1/models");
    assert.equal(mockD.calls.at(-1).headers.authorization, "Bearer " + keyD);
    await page.waitForTimeout(400);
    assert.equal(mockD.calls.length, catalogStart + 1, "catalog 403 must not auto-retry");
    assert.equal(await protocol.inputValue(), "responses", "catalog 403 must not switch protocol");

    // An explicit user retry after the gateway is fixed (mock toggle) succeeds.
    mockD.state.catalogDenied = false;
    const [catalogOk] = await Promise.all([
      page.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          new URL(res.url()).pathname === "/api/models/catalog",
      ),
      button("确认读取模型列表").click(),
    ]);
    assert.equal(catalogOk.status(), 200);
    assert.deepEqual((await catalogOk.json()).models, ["relay-shared-vision"]);
    await page
      .locator(".model-catalog-result")
      .filter({ hasText: "已读取 1 个模型" })
      .waitFor();
    await model.selectOption("relay-shared-vision");
    assert.equal(await model.inputValue(), "relay-shared-vision");

    await openAdvanced();
    await button("型号预检").click();
    await button("同意调用并预检").waitFor();
    const preflightStart = mockD.calls.length;
    const [preflightDenied] = await Promise.all([
      page.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          new URL(res.url()).pathname === "/api/models/check",
      ),
      button("同意调用并预检").click(),
    ]);
    assert.equal(preflightDenied.status(), 502);
    const preflightDeniedBody = await preflightDenied.json();
    assert403Copy(preflightDeniedBody.error, {
      stage: "文本预检（Responses 协议）",
      reason: "该模型被权限策略拒绝",
      absent: ["模型目录请求", "照片推理", "endpoint_disabled", "insufficient_quota"],
    });
    assert.ok(!preflightDeniedBody.error.includes("RAW_UPSTREAM_SECRET_RESPONSES"));
    await page
      .locator('[role="alert"]')
      .filter({ hasText: "文本预检（Responses 协议）被拒绝（HTTP 403）" })
      .waitFor();
    assert.equal(mockD.calls.length, preflightStart + 1);
    assert.equal(mockD.calls.at(-1).path, "/v1/responses");
    assert.equal(mockD.calls.at(-1).headers.authorization, "Bearer " + keyD);
    assert.ok(mockD.calls.at(-1).body.max_output_tokens === 16);
    await page.waitForTimeout(400);
    assert.equal(mockD.calls.length, preflightStart + 1, "preflight 403 must not auto-retry");
    assert.equal(await protocol.inputValue(), "responses");
    assert.equal(lastSite("/api/models/check").headers["x-relay-protocol"], "responses");

    await page.locator(".consent input[type=checkbox]").check();
    const photoStart = mockD.calls.length;
    const [photoDenied] = await Promise.all([
      page.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          new URL(res.url()).pathname === "/api/analyze",
      ),
      button("开始拍摄定位").click(),
    ]);
    assert.equal(photoDenied.status(), 502);
    const photoDeniedBody = await photoDenied.json();
    assert403Copy(photoDeniedBody.error, {
      stage: "照片推理（Responses 协议）",
      reason: "该模型被权限策略拒绝",
      absent: ["模型目录请求", "文本预检", "endpoint_disabled", "insufficient_quota"],
    });
    assert.ok(!photoDeniedBody.error.includes("RAW_UPSTREAM_SECRET_RESPONSES"));
    await page
      .locator(".results article.panel.failed")
      .filter({ hasText: "照片推理（Responses 协议）被拒绝（HTTP 403）" })
      .waitFor();
    assert.equal(mockD.calls.length, photoStart + 1);
    assert.equal(mockD.calls.at(-1).path, "/v1/responses");
    assert.equal(mockD.calls.at(-1).headers.authorization, "Bearer " + keyD);
    assert.ok(mockD.calls.at(-1).body.input[0].content.some((part) => part.type === "input_image"));
    await keyCleared();
    await page.waitForTimeout(400);
    assert.equal(mockD.calls.length, photoStart + 1, "photo 403 must not auto-retry");
    assert.equal(await protocol.inputValue(), "responses");
    assert.equal(await provider.inputValue(), "compatible");
    assert.equal(await relayUrl.inputValue(), baseD);
    assert.equal(await apiKey.inputValue(), "");
    const dPosts = mockD.calls.filter((call) => call.method === "POST");
    assert.equal(dPosts.length, 2);
    assert.ok(dPosts.every((call) => call.path === "/v1/responses"));
    assert.ok(mockD.calls.every((call) => call.path === "/v1/models" || call.path === "/v1/responses"));
    const dSite = site.filter((request) => request.headers["x-provider-base-url"] === baseD);
    assert.equal(dSite.length, 4);
    assert.ok(dSite.every((request) => request.headers["x-provider-key"] === keyD));
    assert.ok(dSite.every((request) => request.headers["x-relay-protocol"] === "responses"));
    await Promise.all(pendingBodies);
    assertNoDSecrets(JSON.stringify(apiBodies), "captured API bodies");
    assertNoDSecrets(await page.locator("body").innerText(), "page text after 403");

    // ---- Actual layout + privacy outside editable input values (1280 / 390) ----
    // The relay URL is allowed only in the input's own value. Text, attributes
    // (including placeholders) and hidden text must not echo it or the Key.
    const shotDir = path.join(process.cwd(), "node_modules", ".tmp");
    mkdirSync(shotDir, { recursive: true });
    const shotPaths = [];
    const shotModels = async (name) => {
      const file = path.join(shotDir, `relay-e2e-${name}.png`);
      await page.locator(".panel.models").screenshot({ path: file });
      shotPaths.push(file);
      return file;
    };
    const boxOf = async (locator, label) => {
      const box = await locator.boundingBox();
      assert.ok(box, `${label} must have a bounding box`);
      return box;
    };
    const near = (a, b, label, epsilon = 2) =>
      assert.ok(Math.abs(a - b) <= epsilon, `${label}: ${a} vs ${b}`);
    const assertInline = async (locators, label, equalWidth = false) => {
      const boxes = [];
      for (let i = 0; i < locators.length; i++) boxes.push(await boxOf(locators[i], `${label} ${i}`));
      for (let i = 1; i < boxes.length; i++) near(boxes[0].y, boxes[i].y, `${label} top alignment`);
      for (let i = 1; i < boxes.length; i++)
        assert.ok(boxes[i].x >= boxes[i - 1].x + boxes[i - 1].width, `${label} must not overlap`);
      if (equalWidth)
        for (let i = 1; i < boxes.length; i++) near(boxes[0].width, boxes[i].width, `${label} equal width`);
      return boxes;
    };
    const assertStacked = async (locators, label) => {
      const boxes = [];
      for (let i = 0; i < locators.length; i++) boxes.push(await boxOf(locators[i], `${label} ${i}`));
      for (let i = 1; i < boxes.length; i++) {
        near(boxes[0].x, boxes[i].x, `${label} left alignment`);
        assert.ok(boxes[i].y >= boxes[i - 1].y + boxes[i - 1].height, `${label} must stack`);
      }
      return boxes;
    };
    // All text nodes and all attributes except the editable value property.
    const echoText = (root) =>
      root.evaluate((element) => {
        const parts = [];
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) parts.push(walker.currentNode.nodeValue || "");
        for (const node of element.querySelectorAll("*"))
          for (const attribute of node.attributes)
            if (attribute.name !== "value") parts.push(attribute.value);
        return parts.join("\n");
      });
    const noEchoTokens = [
      hostA,
      baseA,
      new URL(baseA).pathname,
      keyA,
      hostB,
      baseB,
      new URL(baseB).pathname,
      keyB,
    ];
    const assertNoRelayEcho = async (root, label) => {
      const text = await echoText(root);
      for (const token of noEchoTokens)
        assert.ok(!text.includes(token), `${label}: DOM outside input values must not echo ${token}`);
    };
    const assertNoHorizontalOverflow = async (label) => {
      const width = await page.evaluate(() => ({
        viewport: innerWidth,
        scroll: document.documentElement.scrollWidth,
      }));
      assert.ok(width.scroll <= width.viewport + 1, `${label} must not overflow: ${JSON.stringify(width)}`);
    };

    // Home, desktop (1280). Default non-relay compact row, then relay rows.
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(base, { waitUntil: "networkidle" });
    await button("保存照片").waitFor();
    await assertNoHorizontalOverflow("home desktop default");
    const homeModels = page.locator(".panel.models");
    const defaultFields = homeModels.locator(".model-fields").first();
    await assertInline(
      [
        defaultFields.locator(".model-field-provider"),
        defaultFields.locator(".model-field-model"),
        defaultFields.locator(".model-field-key"),
      ],
      "home desktop non-relay fields",
    );
    assert.equal(await homeModels.locator(".model-field-protocol").count(), 0);
    await assertNoRelayEcho(homeModels, "home desktop default");
    await shotModels("home-wide-default");

    await provider.selectOption("compatible");
    assert.equal(await protocol.inputValue(), "chat");
    assert.equal(await protocol.locator("option:checked").innerText(), "Chat Completions（默认）");
    const relayFields = homeModels.locator(".model-fields-relay").first();
    await assertInline(
      [
        relayFields.locator(".model-field-provider"),
        relayFields.locator(".model-field-model"),
        relayFields.locator(".model-field-protocol"),
      ],
      "home desktop relay top row",
    );
    await assertInline(
      [relayFields.locator(".model-field-address"), relayFields.locator(".model-field-key")],
      "home desktop relay credentials row",
      true,
    );
    const mainRow = await boxOf(relayFields.locator(".model-field-row-main"), "home desktop main row");
    const credRow = await boxOf(
      relayFields.locator(".model-field-row-credentials"),
      "home desktop credentials row",
    );
    assert.ok(credRow.y >= mainRow.y + mainRow.height, "credentials must sit below the main row");
    assert.equal(await relayUrl.getAttribute("placeholder"), "请输入中转接收端地址");
    await assertNoRelayEcho(homeModels, "home desktop relay blank placeholder");
    await shotModels("home-wide-relay-blank");

    // Pasting a complete endpoint detects its protocol without echoing it outside the input.
    await relayUrl.fill(baseA + "/responses");
    assert.equal(await protocol.inputValue(), "responses");
    await assertNoRelayEcho(homeModels, "home desktop auto-detected responses path");
    await relayUrl.fill(baseA + "/chat/completions");
    assert.equal(await protocol.inputValue(), "chat");
    await assertNoRelayEcho(homeModels, "home desktop auto-detected chat path");
    await relayUrl.fill(baseA);
    assert.equal(await protocol.inputValue(), "chat");
    await apiKey.fill(keyA);
    await assertNoRelayEcho(homeModels, "home desktop relay filled");
    await shotModels("home-wide-relay");

    await page.locator("details.model-advanced summary").first().click();
    assert.ok(await page.locator("details.model-advanced").first().evaluate((element) => element.open));
    assert.ok((await homeModels.innerText()).includes("高级工具：模型目录与型号预检"));
    await assertNoRelayEcho(homeModels, "home desktop advanced tools");
    await shotModels("home-wide-advanced-empty");
    await button("从服务商列表选择").click();
    await button("确认读取模型列表").waitFor();
    const [layoutCatalog] = await Promise.all([
      page.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          new URL(res.url()).pathname === "/api/models/catalog",
      ),
      button("确认读取模型列表").click(),
    ]);
    assert.equal(layoutCatalog.status(), 200);
    await page.locator(".model-catalog-result").filter({ hasText: "已读取 2 个模型" }).waitFor();
    await assertNoRelayEcho(homeModels, "home desktop advanced catalog result");
    await shotModels("home-wide-advanced");
    await model.selectOption("relay-shared-vision");

    // Multi-model + remove at desktop: equal width survives, remove sits at the end.
    await button("添加对比模型").click();
    assert.equal(await page.locator(".model").count(), 2);
    assert.equal(await page.locator(".model-fields-removable").count(), 2);
    assert.equal(await page.locator("button.remove").count(), 2);
    await page.locator('select[name="provider"]').nth(1).selectOption("compatible");
    assert.equal(await page.locator(".model-fields-relay").count(), 2);
    for (let index = 0; index < 2; index++) {
      const fields = page.locator(".model-fields").nth(index);
      await assertInline(
        [
          fields.locator(".model-field-provider"),
          fields.locator(".model-field-model"),
          fields.locator(".model-field-protocol"),
        ],
        `home desktop multi model ${index + 1} top row`,
      );
      await assertInline(
        [fields.locator(".model-field-address"), fields.locator(".model-field-key")],
        `home desktop multi model ${index + 1} credentials row`,
        true,
      );
    }
    const wideRemove = await boxOf(page.locator("button.remove").first(), "home desktop remove");
    const wideFirstField = await boxOf(page.locator(".model-fields").first(), "home desktop first field");
    assert.ok(
      Math.abs(wideRemove.x + wideRemove.width - (wideFirstField.x + wideFirstField.width)) <= 2,
      "desktop remove is end-aligned",
    );
    assert.ok(wideRemove.width <= 40 && wideRemove.width >= 30, "desktop remove is a compact 40px control");
    await assertNoRelayEcho(homeModels, "home desktop multi-model relay");
    await shotModels("home-wide-multimodel");
    await page.locator('button[aria-label="移除模型 2"]').click();
    assert.equal(await page.locator(".model").count(), 1);
    assert.equal(await page.locator(".model-fields-removable").count(), 0);
    assert.equal(await page.locator("button.remove").count(), 0);

    // Home, narrow (390): all fields stack in one column, no horizontal overflow.
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto(base, { waitUntil: "networkidle" });
    await button("保存照片").waitFor();
    await assertNoHorizontalOverflow("home narrow default");
    const narrowHome = page.locator(".panel.models");
    const narrowDefault = narrowHome.locator(".model-fields").first();
    const narrowDefaultBoxes = await assertStacked(
      [
        narrowDefault.locator(".model-field-provider"),
        narrowDefault.locator(".model-field-model"),
        narrowDefault.locator(".model-field-key"),
      ],
      "home narrow non-relay fields",
    );
    const narrowDefaultFieldBox = await boxOf(narrowDefault, "home narrow default field");
    for (const box of narrowDefaultBoxes) near(box.width, narrowDefaultFieldBox.width, "home narrow default fill");
    await assertNoRelayEcho(narrowHome, "home narrow default");
    await shotModels("home-narrow-default");

    await provider.selectOption("compatible");
    const narrowRelay = narrowHome.locator(".model-fields-relay").first();
    const narrowRelayBoxes = await assertStacked(
      [
        narrowRelay.locator(".model-field-provider"),
        narrowRelay.locator(".model-field-model"),
        narrowRelay.locator(".model-field-protocol"),
        narrowRelay.locator(".model-field-address"),
        narrowRelay.locator(".model-field-key"),
      ],
      "home narrow relay fields",
    );
    const narrowRelayFieldBox = await boxOf(narrowRelay, "home narrow relay field");
    for (const box of narrowRelayBoxes) near(box.width, narrowRelayFieldBox.width, "home narrow relay fill");
    await assertNoHorizontalOverflow("home narrow relay blank");
    await assertNoRelayEcho(narrowHome, "home narrow relay blank placeholder");
    await shotModels("home-narrow-relay-blank");
    await relayUrl.fill(baseA + "/responses");
    assert.equal(await protocol.inputValue(), "responses");
    await assertNoRelayEcho(narrowHome, "home narrow auto-detected path");
    await relayUrl.fill(baseA);
    await protocol.selectOption("chat");
    await apiKey.fill(keyA);
    await assertNoRelayEcho(narrowHome, "home narrow relay filled");
    await shotModels("home-narrow-relay");

    await button("添加对比模型").click();
    assert.equal(await page.locator(".model").count(), 2);
    assert.equal(await page.locator(".model-fields-removable").count(), 2);
    assert.equal(await page.locator("button.remove").count(), 2);
    await page.locator('select[name="provider"]').nth(1).selectOption("compatible");
    assert.equal(await page.locator(".model-fields-relay").count(), 2);
    await assertStacked(
      [
        page.locator(".model-fields").first().locator(".model-field-provider"),
        page.locator(".model-fields").first().locator(".model-field-model"),
        page.locator(".model-fields").first().locator(".model-field-protocol"),
        page.locator(".model-fields").first().locator(".model-field-address"),
        page.locator(".model-fields").first().locator(".model-field-key"),
      ],
      "home narrow multi model 1 fields",
    );
    const narrowRemove = await boxOf(page.locator("button.remove").first(), "home narrow remove");
    const narrowField = await boxOf(page.locator(".model-fields").first(), "home narrow first field");
    assert.ok(narrowRemove.width <= 35 && narrowRemove.width >= 28, "narrow remove is 33px wide");
    assert.ok(
      Math.abs(narrowRemove.x + narrowRemove.width - (narrowField.x + narrowField.width)) <= 2,
      "narrow remove is end-aligned",
    );
    const narrowRows = await boxOf(page.locator(".model-field-rows").first(), "home narrow first field rows");
    assert.ok(narrowRemove.y >= narrowRows.y + narrowRows.height - 1, "narrow remove is in its own row");
    await assertNoHorizontalOverflow("home narrow multimodel");
    await assertNoRelayEcho(narrowHome, "home narrow multi-model relay");
    await shotModels("home-narrow-multimodel");
    await page.locator('button[aria-label="移除模型 2"]').click();
    assert.equal(await page.locator(".model").count(), 1);
    assert.equal(await page.locator("button.remove").count(), 0);

    // Same shared controls inside the saved-photo challenge page.
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${base}/#photo/${photoId}`, { waitUntil: "networkidle" });
    await page.locator(".challenge").waitFor();
    const challengeModels = page.locator(".panel.models");
    await challengeModels.locator(".model-fields").first().waitFor();
    await assertNoHorizontalOverflow("challenge desktop default");
    const challengeDefault = challengeModels.locator(".model-fields").first();
    await assertInline(
      [
        challengeDefault.locator(".model-field-provider"),
        challengeDefault.locator(".model-field-model"),
        challengeDefault.locator(".model-field-key"),
      ],
      "challenge desktop non-relay fields",
    );
    await assertNoRelayEcho(challengeModels, "challenge desktop default");
    await shotModels("challenge-wide-default");

    await provider.selectOption("compatible");
    const challengeRelay = challengeModels.locator(".model-fields-relay").first();
    await assertInline(
      [
        challengeRelay.locator(".model-field-provider"),
        challengeRelay.locator(".model-field-model"),
        challengeRelay.locator(".model-field-protocol"),
      ],
      "challenge desktop relay top row",
    );
    await assertInline(
      [challengeRelay.locator(".model-field-address"), challengeRelay.locator(".model-field-key")],
      "challenge desktop relay credentials row",
      true,
    );
    await assertNoRelayEcho(challengeModels, "challenge desktop relay blank placeholder");
    await relayUrl.fill(baseA + "/responses");
    assert.equal(await protocol.inputValue(), "responses");
    await assertNoRelayEcho(challengeModels, "challenge desktop auto-detected path");
    await relayUrl.fill(baseA);
    await apiKey.fill(keyA);
    await assertNoRelayEcho(challengeModels, "challenge desktop relay filled");
    await shotModels("challenge-wide-relay");
    await page.locator("details.model-advanced summary").first().click();
    assert.ok((await challengeModels.innerText()).includes("高级工具：模型目录与型号预检"));
    await assertNoRelayEcho(challengeModels, "challenge desktop advanced tools");
    await shotModels("challenge-wide-advanced");

    await button("添加对比模型").click();
    assert.equal(await page.locator(".model").count(), 2);
    assert.equal(await page.locator(".model-fields-removable").count(), 2);
    await page.locator('select[name="provider"]').nth(1).selectOption("compatible");
    assert.equal(await page.locator(".model-fields-relay").count(), 2);
    await assertNoRelayEcho(challengeModels, "challenge desktop multi-model relay");
    await shotModels("challenge-wide-multimodel");
    await page.locator('button[aria-label="移除模型 2"]').click();
    assert.equal(await page.locator(".model").count(), 1);

    await page.setViewportSize({ width: 390, height: 900 });
    await page.reload({ waitUntil: "networkidle" });
    await page.locator(".challenge").waitFor();
    await challengeModels.locator(".model-fields").first().waitFor();
    await assertNoHorizontalOverflow("challenge narrow default");
    await assertStacked(
      [
        challengeModels.locator(".model-field-provider").first(),
        challengeModels.locator(".model-field-model").first(),
        challengeModels.locator(".model-field-key").first(),
      ],
      "challenge narrow non-relay fields",
    );
    await assertNoRelayEcho(challengeModels, "challenge narrow default");
    await shotModels("challenge-narrow-default");
    await provider.selectOption("compatible");
    await assertStacked(
      [
        challengeModels.locator(".model-field-provider").first(),
        challengeModels.locator(".model-field-model").first(),
        challengeModels.locator(".model-field-protocol").first(),
        challengeModels.locator(".model-field-address").first(),
        challengeModels.locator(".model-field-key").first(),
      ],
      "challenge narrow relay fields",
    );
    await assertNoRelayEcho(challengeModels, "challenge narrow relay blank placeholder");
    await relayUrl.fill(baseA);
    await apiKey.fill(keyA);
    await assertNoRelayEcho(challengeModels, "challenge narrow relay filled");
    await assertNoHorizontalOverflow("challenge narrow relay");
    await shotModels("challenge-narrow-relay");
    await page.locator("details.model-advanced summary").first().click();
    await assertNoRelayEcho(challengeModels, "challenge narrow advanced tools");
    await shotModels("challenge-narrow-advanced");
    await button("添加对比模型").click();
    assert.equal(await page.locator(".model").count(), 2);
    assert.equal(await page.locator(".model-fields-removable").count(), 2);
    await page.locator('select[name="provider"]').nth(1).selectOption("compatible");
    assert.equal(await page.locator(".model-fields-relay").count(), 2);
    await assertStacked(
      [
        challengeModels.locator(".model-field-provider").nth(1),
        challengeModels.locator(".model-field-model").nth(1),
        challengeModels.locator(".model-field-protocol").nth(1),
        challengeModels.locator(".model-field-address").nth(1),
        challengeModels.locator(".model-field-key").nth(1),
      ],
      "challenge narrow multi-model relay fields",
    );
    await assertNoRelayEcho(challengeModels, "challenge narrow multi-model relay");
    await assertNoHorizontalOverflow("challenge narrow multi-model");
    await shotModels("challenge-narrow-multimodel");
    await page.locator('button[aria-label="移除模型 2"]').click();
    assert.equal(await page.locator(".model").count(), 1);
    await assertNoHorizontalOverflow("challenge narrow multi-model after remove");

    t.diagnostic(`布局截图：${shotPaths.join(" | ")}`);

    assert.deepEqual(external, [], "browser made no external requests");
    assert.deepEqual(serverExternal, [], "server made no external requests");
    const expected502Console = errors.filter(
      (text) =>
        text === "Failed to load resource: the server responded with a status of 502 (Bad Gateway)",
    );
    assert.equal(expected502Console.length, 3, "three intentional 502 responses were logged");
    assert.deepEqual(
      errors.filter((text) => !expected502Console.includes(text)),
      [],
      "no page errors or unexpected console errors",
    );
    t.diagnostic(
      "本地双中转：首页 chat/responses 目录+预检+推理，保存后 chat 首跑/重载复用、responses 首跑、换回 chat 复用；上游 A GET4/POST4、B GET2/POST3；无外网、无地址/Key 泄漏、复用零请求",
    );
    t.diagnostic(
      "403 安全文案：catalog=endpoint_disabled、Responses 预检/照片=model_not_allowed，HTTP 502，固定阶段文案，各阶段仅 1 次上游请求，不自动重试、不切协议",
    );
  },
);
