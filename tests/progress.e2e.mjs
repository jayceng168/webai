import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { createServer } from "node:http";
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

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitUntil(predicate, timeout = 15000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error("waitUntil timed out");
    await new Promise((done) => setTimeout(done, 25));
  }
}

// A local OpenAI-compatible relay. Non-image prompts are protocol-detection
// probes and always receive the fixed short reply "OK". Image prompts can be
// held behind a gate so the page can be reloaded while a test run is in flight.
async function mockRelay(t) {
  const calls = [];
  const state = { gate: null, detectChatFail: false };
  const candidateCity = "宁波";
  const answer = JSON.stringify({
    candidates: [
      {
        address: [{ label: "city", value: candidateCity }],
        gps: null,
        confidence: 0.87,
        reasoning: "模拟线索",
      },
    ],
  });
  const models = [
    {
      id: "relay-reasoner",
      supported_efforts: ["low", "medium"],
      chat: ["low", "medium", "high"],
      responses: ["minimal", "max"],
    },
    { id: "plain-model" },
  ];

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
    const call = {
      method: req.method,
      path: req.url,
      headers: req.headers,
      raw,
      body,
      hasImage: false,
      text: "",
      isDetect: false,
      protocol: "",
    };
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      call.protocol = "chat";
      const content = body?.messages?.[0]?.content;
      call.hasImage =
        Array.isArray(content) && content.some((part) => part?.type === "image_url");
      call.text =
        typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content
                .filter((part) => part?.type === "text")
                .map((part) => part.text ?? "")
                .join("")
            : "";
      call.isDetect = !call.hasImage && call.text.trim() === "Reply with OK.";
    }
    if (req.method === "POST" && req.url === "/v1/responses") {
      call.protocol = "responses";
      const content = body?.input?.[0]?.content;
      call.hasImage =
        Array.isArray(content) && content.some((part) => part?.type === "input_image");
      call.text = Array.isArray(content)
        ? content
            .filter((part) => part?.type === "input_text")
            .map((part) => part.text ?? "")
            .join("")
        : "";
      call.isDetect = !call.hasImage && call.text.trim() === "Reply with OK.";
    }
    calls.push(call);
    res.setHeader("content-type", "application/json; charset=utf-8");

    if (req.method === "GET" && req.url === "/v1/models") {
      res.end(JSON.stringify({ object: "list", data: models }));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      if (call.isDetect && state.detectChatFail) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: { message: "simulated chat detect failure" } }));
        return;
      }
      if (call.hasImage && state.gate) await state.gate;
      res.end(
        JSON.stringify({
          id: "chatcmpl-progress-mock",
          object: "chat.completion",
          model: "relay-reasoner",
          system_fingerprint: "fp_progress_chat",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: call.hasImage ? answer : "OK" },
              finish_reason: "stop",
            },
          ],
        }),
      );
      return;
    }
    if (req.method === "POST" && req.url === "/v1/responses") {
      if (call.hasImage && state.gate) await state.gate;
      res.end(
        JSON.stringify({
          id: "resp_progress_mock",
          object: "response",
          status: "completed",
          model: "relay-reasoner",
          system_fingerprint: "fp_progress_responses",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: call.hasImage ? answer : "OK" }],
            },
          ],
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { message: "unexpected mock relay request" } }));
  });

  return { origin, host: new URL(origin).host, base: origin + "/v1", calls, state };
}

function pathOf(responseOrRequest) {
  return new URL(responseOrRequest.url()).pathname;
}

test(
  "测试记录进度恢复与协议发现：刷新续看、取消清除、账户隔离、二次确认检测、最高思考档",
  { timeout: 300000 },
  async (t) => {
    assert.ok(process.env.NODE_TEST_CONTEXT);
    process.env.DETECTIVE_TEST_DIR = "";

    const serverExternal = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const href =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(href);
      if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
        serverExternal.push(url.href);
        throw new Error("progress e2e blocked external fetch: " + url.origin);
      }
      return realFetch.call(globalThis, input, init);
    };
    t.after(() => {
      globalThis.fetch = realFetch;
    });

    const relay = await mockRelay(t);
    const KEY = "sk-progress-only-4b7c2e19";
    const ANSWER_CITY = "杭州";
    const CANDIDATE_CITY = "宁波";
    const PASSWORD = "Test-Progress-8826";
    const USER_A = "进度验收员";
    const USER_B = "隔离观察员";
    const PHOTO = "PROGRESS_TEST_PHOTO.jpg";

    const { app } = await import("../dist-server/app.js");
    const { db } = await import("../dist-server/community.js");
    assert.ok(db.memory);
    t.after(() => db.close());
    const base = await listen(t, app);

    const browser = await chromium.launch({
      channel: process.env.BROWSER_CHANNEL || "chrome",
      headless: true,
    });
    t.after(() => browser.close());
    // A phone-sized viewport: the new page has to remain usable on mobile.
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(10000);

    const external = [];
    const site = [];
    const pageErrors = [];
    const consoleErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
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
    const protocolSelect = page.locator('select[name="protocol"]');
    const apiKeyInput = page.locator('input[name="apiKey"]');
    const consentBox = page.locator(".consent input[type=checkbox]");

    const image = await sharp({
      create: { width: 120, height: 90, channels: 3, background: "#476342" },
    })
      .jpeg()
      .toBuffer();

    const storageDump = () =>
      page.evaluate(() =>
        JSON.stringify({
          session: Object.assign({}, window.sessionStorage),
          local: Object.assign({}, window.localStorage),
        }),
      );

    async function noSecrets(text, label) {
      for (const secret of [KEY, relay.base, relay.host, ANSWER_CITY, CANDIDATE_CITY, "模拟线索"]) {
        assert.ok(!text.includes(secret), `${label} must not contain ${secret}`);
      }
    }

    async function registerFromDialog(name) {
      const dialog = page.locator("dialog.account");
      await dialog.waitFor();
      await dialog.getByLabel("用户名").fill(name);
      await dialog.getByLabel("密码", { exact: true }).fill(PASSWORD);
      await dialog.getByLabel("确认密码").fill(PASSWORD);
      await dialog.getByRole("button", { name: "注册账号", exact: true }).click();
      await dialog.waitFor({ state: "hidden" });
    }

    async function logout() {
      await page.locator(".user-bar button.reset").click();
      const dialog = page.locator("dialog.account");
      await dialog.waitFor();
      await dialog.getByRole("button", { name: "退出登录", exact: true }).click();
      await page.locator('[data-testid="test-run-guest"]').waitFor();
    }

    async function loginExisting(name) {
      await page.locator('[data-testid="test-run-login"]').click();
      const dialog = page.locator("dialog.account");
      await dialog.waitFor();
      await dialog.getByLabel("用户名").fill(name);
      await dialog.getByLabel("密码", { exact: true }).fill(PASSWORD);
      await dialog.getByRole("button", { name: "登录", exact: true }).click();
      await dialog.waitFor({ state: "hidden" });
    }

    async function openAdvanced() {
      const details = page.locator("details.model-advanced");
      if (!(await details.evaluate((element) => element.open)))
        await details.locator("summary").click();
    }

    async function setUpHome() {
      await page.locator(".photo-panel input[type=file]").setInputFiles({
        name: PHOTO,
        mimeType: "image/jpeg",
        buffer: image,
      });
      await page.locator(".upload img").waitFor();
      await page.locator(".levels .value-input").nth(2).fill(ANSWER_CITY);
      await page.locator('select[name="provider"]').selectOption("compatible");
      await protocolSelect.selectOption("chat");
      await page.locator('input[name="relayBaseUrl"]').fill(relay.base);
      await apiKeyInput.fill(KEY);
      await page.locator('select[name="model"]').selectOption("gpt-5.4");
      await consentBox.check();
    }

    const waitForAnalyze = () =>
      page.waitForResponse(
        (res) =>
          res.request().method() === "POST" && pathOf(res) === "/api/analyze",
      );

    // ------------------------------------------------------------------
    // Part 1: a delayed home run, reload in flight, recovery via #tests.
    // ------------------------------------------------------------------
    await page.goto(base + "/#tests", { waitUntil: "networkidle" });
    await page.locator('[data-testid="test-run-guest"]').waitFor();
    assert.match(await page.locator("#test-runs-title").innerText(), /测试记录/);
    assert.equal(
      await page.locator('nav.site-nav a[href="#tests"]').getAttribute("aria-current"),
      "page",
    );
    await page.locator('[data-testid="test-run-login"]').waitFor();
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      "test-runs guest page must not overflow a phone screen",
    );

    await button("注册").click();
    await registerFromDialog(USER_A);
    await page.locator('[data-testid="test-run-empty"]').waitFor();
    assert.match(await page.locator('[data-testid="test-run-empty"]').innerText(), /还没有测试记录/);
    const me = await page.evaluate(async () => (await (await fetch("/api/session")).json()).user);
    assert.equal(me.name, USER_A);
    const ledgerKey = "detective.testRuns.v1." + String(me.id);

    await page.locator('nav.site-nav a[href="#home"]').click();
    await page.locator(".photo-panel input[type=file]").waitFor({ state: "attached" });
    await setUpHome();

    let gate = deferred();
    relay.state.gate = gate.promise;
    const [runOneRequest] = await Promise.all([
      page.waitForRequest(
        (req) => req.method() === "POST" && new URL(req.url()).pathname === "/api/analyze",
      ),
      button("开始拍摄定位").click(),
    ]);
    const runId = runOneRequest.headers()["x-test-run"];
    assert.match(
      runId,
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      "analyze request must carry a v4 X-Test-Run header",
    );
    const progress = page.locator(".run-progress");
    await progress.waitFor();
    assert.match(await progress.innerText(), /正在识别/);
    assert.equal(site.filter((r) => r.path === "/api/analyze").length, 1);
    // Only reload once the mock relay has actually received the first photo
    // request; otherwise the navigation could win the upload race.
    await waitUntil(() => relay.calls.some((c) => c.hasImage), 15000);
    assert.equal(relay.calls.filter((c) => c.hasImage).length, 1);

    // Reload while the upstream response is still outstanding. The server-side
    // tracked task continues; the page must not send a second analyze POST.
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator("p.test-run-banner").waitFor();
    assert.match(await page.locator("p.test-run-banner").innerText(), /有 1 个测试任务在后台继续。/);
    await page.locator("p.test-run-banner a.test-run-link").click();
    await page.locator('[data-testid="test-runs-page"]').waitFor();

    let row = page.locator(`[data-testid="test-run-row"][data-run-id="${runId}"]`);
    await row.waitFor();
    assert.equal(await row.getAttribute("data-status"), "running");
    assert.equal(await row.getAttribute("data-provider"), "compatible");
    assert.equal(await row.getAttribute("data-model"), "gpt-5.4");
    assert.equal(
      site.filter((r) => r.path === "/api/analyze").length,
      1,
      "a reload must not send the /api/analyze request again",
    );
    assert.equal(relay.calls.filter((c) => c.hasImage).length, 1);

    gate.resolve();
    relay.state.gate = null;
    await page.waitForFunction(
      (id) =>
        document
          .querySelector(`[data-testid="test-run-row"][data-run-id="${id}"]`)
          ?.getAttribute("data-status") === "succeeded",
      runId,
      { timeout: 20000 },
    );
    row = page.locator(`[data-testid="test-run-row"][data-run-id="${runId}"]`);
    assert.equal(await row.getAttribute("data-status"), "succeeded");
    assert.ok((await row.innerText()).includes("成功"));
    assert.match(await row.locator(".test-run-duration").innerText(), /耗时/);
    assert.match(await row.locator(".test-run-thinking").innerText(), /思考档位 · xhigh/);
    assert.equal(await row.locator(".test-run-candidates").innerText(), "候选 1 个地点");
    // The server-side test-run record now carries only candidateCount (never
    // candidate addresses) plus recorded=false for a non-challenge analyze.
    assert.equal(await row.locator(".test-run-summary").innerText(), "服务端未记录本次结果");
    assert.equal(await row.locator('[data-testid="test-run-view"]').count(), 1);
    await page.screenshot({
      path: "node_modules/.tmp/progress-e2e-record-page.png",
      fullPage: true,
    });

    const record = await page.evaluate(async (id) => {
      const response = await fetch("/api/test-runs/" + id);
      return { status: response.status, body: await response.json() };
    }, runId);
    assert.equal(record.status, 200);
    assert.equal(record.body.state, "succeeded");
    assert.equal(record.body.result.thinkingSetting, "xhigh");
    assert.equal(record.body.result.candidateCount, 1);
    assert.equal(record.body.result.candidates, undefined, "test-run records no longer store candidate details");
    assert.equal(record.body.result.recorded, false);

    const storedText = await storageDump();
    await noSecrets(storedText, "browser storage");
    const ledger = JSON.parse(
      await page.evaluate((key) => window.sessionStorage.getItem(key), ledgerKey),
    );
    assert.equal(ledger.v, 1);
    const batch = ledger.batches.find((b) => b.rows.some((r) => r.id === runId));
    assert.ok(batch, "ledger has the run");
    assert.equal(batch.kind, "home");
    const ledgerRow = batch.rows.find((r) => r.id === runId);
    assert.equal(ledgerRow.status, "succeeded");
    assert.equal(ledgerRow.thinkingSetting, "xhigh");
    assert.equal(ledgerRow.candidateCount, 1);
    assert.equal(typeof ledgerRow.durationMs, "number");

    const pageTextBeforeView = await page.locator('[data-testid="test-runs-page"]').innerText();
    assert.ok(!pageTextBeforeView.includes(CANDIDATE_CITY), "candidate stays folded until view is opened");
    assert.ok(!pageTextBeforeView.includes(ANSWER_CITY), "the answer city is not shown");

    await row.locator('[data-testid="test-run-view"]').click();
    const resultBox = page.locator('[data-testid="test-run-result"]');
    await resultBox.waitFor();
    const resultText = await resultBox.innerText();
    // The test-run record keeps only candidateCount: candidate addresses,
    // coordinates and reasoning are no longer stored server-side.
    assert.ok(resultText.includes("模型本次返回了 1 个候选地点"));
    assert.ok(resultText.includes("测试记录只保留数量，不保存地址、坐标或推理内容"));
    assert.ok(resultText.includes("不是标准答案"));
    assert.ok(!resultText.includes(CANDIDATE_CITY), "view must not show a candidate address");
    assert.ok(!resultText.includes(ANSWER_CITY), "view must not show the answer city");
    assert.equal(await resultBox.locator(".test-run-result-item").count(), 0);
    await noSecrets(await storageDump(), "browser storage after expanding the view");

    await row.locator('[data-testid="test-run-view"]').click();
    await page.locator('[data-testid="test-run-result"]').waitFor({ state: "hidden" });
    const pageTextAfterCollapse = await page.locator('[data-testid="test-runs-page"]').innerText();
    assert.ok(!pageTextAfterCollapse.includes(CANDIDATE_CITY), "candidate is hidden after collapse");
    assert.ok(!pageTextAfterCollapse.includes(ANSWER_CITY), "the answer city is not shown");
    assert.ok(!(await storageDump()).includes(CANDIDATE_CITY), "candidate is never stored");
    assert.ok(!(await storageDump()).includes(ANSWER_CITY), "answer city is never stored");

    await page.locator('[data-testid="test-run-clear-batch"]').click();
    await page.locator('[data-testid="test-run-empty"]').waitFor();
    const afterClear = await page.evaluate(async (id) => (await fetch("/api/test-runs/" + id)).status, runId);
    assert.equal(afterClear, 404);
    assert.ok(!(await storageDump()).includes(runId), "cleared ledger is removed");

    // ------------------------------------------------------------------
    // Cancel a running home task from the page and from the record row.
    // ------------------------------------------------------------------
    await page.locator('nav.site-nav a[href="#home"]').click();
    await page.locator(".photo-panel input[type=file]").waitFor({ state: "attached" });
    await setUpHome();
    gate = deferred();
    relay.state.gate = gate.promise;
    const analyzeCountBeforeCancel = site.filter((r) => r.path === "/api/analyze").length;
    const [runTwoRequest] = await Promise.all([
      page.waitForRequest(
        (req) => req.method() === "POST" && new URL(req.url()).pathname === "/api/analyze",
      ),
      button("开始拍摄定位").click(),
    ]);
    const runIdTwo = runTwoRequest.headers()["x-test-run"];
    await page.locator(".run-progress").waitFor();
    const cancelResponsePromise = page.waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        pathOf(res) === `/api/test-runs/${runIdTwo}/cancel`,
    );
    await button("取消分析").click();
    await cancelResponsePromise;
    await page
      .locator('p[role="status"]')
      .filter({ hasText: "已取消后续请求。已发送的照片可能已由服务商处理。" })
      .waitFor();
    const cancelledView = await page.evaluate(async (id) => {
      const response = await fetch("/api/test-runs/" + id);
      return { status: response.status, body: await response.json() };
    }, runIdTwo);
    assert.equal(cancelledView.status, 200);
    assert.equal(cancelledView.body.state, "cancelled");

    await page.locator('nav.site-nav a[href="#tests"]').click();
    await page.locator('[data-testid="test-runs-page"]').waitFor();
    const cancelledRow = page.locator(`[data-testid="test-run-row"][data-run-id="${runIdTwo}"]`);
    await cancelledRow.waitFor();
    assert.equal(await cancelledRow.getAttribute("data-status"), "cancelled");
    assert.equal(await cancelledRow.locator(".test-run-summary").innerText(), "已取消（用户取消）");
    await page.waitForTimeout(300);
    assert.equal(
      site.filter((r) => r.path === "/api/analyze").length,
      analyzeCountBeforeCancel + 1,
      "cancelling must not automatically retry a billable request",
    );
    gate.resolve();
    relay.state.gate = null;

    // ------------------------------------------------------------------
    // Account isolation: B cannot see or fetch A's record; a fresh login
    // session for A also cannot fetch the old record.
    // ------------------------------------------------------------------
    await logout();
    const anonStatus = await page.evaluate(async (id) => (await fetch("/api/test-runs/" + id)).status, runIdTwo);
    assert.equal(anonStatus, 401);

    await page.locator('[data-testid="test-run-login"]').click();
    const loginDialog = page.locator("dialog.account");
    await loginDialog.waitFor();
    await loginDialog.getByRole("button", { name: "还没有账号？立即注册", exact: true }).click();
    await registerFromDialog(USER_B);
    await page.locator('[data-testid="test-run-empty"]').waitFor();
    const bStatus = await page.evaluate(async (id) => (await fetch("/api/test-runs/" + id)).status, runIdTwo);
    assert.equal(bStatus, 404);
    assert.ok(!(await storageDump()).includes(runIdTwo), "B has no A ledger");

    await logout();
    await loginExisting(USER_A);
    await page.locator('[data-testid="test-run-empty"]').waitFor();
    const reLoginStatus = await page.evaluate(async (id) => (await fetch("/api/test-runs/" + id)).status, runIdTwo);
    assert.equal(reLoginStatus, 404, "a new login session cannot fetch an old-session record");

    // ------------------------------------------------------------------
    // Part 2: catalog capabilities -> highest effort -> detection -> switch.
    // ------------------------------------------------------------------
    await page.goto(base + "/#home", { waitUntil: "networkidle" });
    await page.locator(".photo-panel input[type=file]").waitFor({ state: "attached" });
    await page.locator(".photo-panel input[type=file]").setInputFiles({
      name: PHOTO,
      mimeType: "image/jpeg",
      buffer: image,
    });
    await page.locator(".upload img").waitFor();
    await page.locator(".levels .value-input").nth(2).fill(ANSWER_CITY);
    await page.locator('select[name="provider"]').selectOption("compatible");
    await protocolSelect.selectOption("chat");
    await page.locator('input[name="relayBaseUrl"]').fill(relay.base);
    await apiKeyInput.fill(KEY);
    await openAdvanced();

    await button("从服务商列表选择").click();
    await button("确认读取模型列表").waitFor();
    const catalogBefore = relay.calls.length;
    const [catalogResponse] = await Promise.all([
      page.waitForResponse(
        (res) => res.request().method() === "POST" && pathOf(res) === "/api/models/catalog",
      ),
      button("确认读取模型列表").click(),
    ]);
    assert.equal(catalogResponse.status(), 200);
    const catalogData = await catalogResponse.json();
    assert.deepEqual(catalogData.models, ["relay-reasoner", "plain-model"]);
    assert.deepEqual(catalogData.capabilities["relay-reasoner"], {
      efforts: ["low", "medium"],
      chat: ["low", "medium", "high"],
      responses: ["minimal", "max"],
    });
    assert.equal(catalogData.capabilities["plain-model"], undefined);
    await page.locator(".model-catalog-result").filter({ hasText: "已读取 2 个模型" }).waitFor();
    assert.equal(relay.calls.length, catalogBefore + 1);
    assert.equal(relay.calls[catalogBefore].method, "GET");
    assert.equal(relay.calls[catalogBefore].path, "/v1/models");

    await page.locator('select[name="model"]').selectOption("relay-reasoner");
    await page.locator(".model-thinking").filter({ hasText: "服务商声明可选档位" }).waitFor();
    let thinkingText =
      (await page.locator(".model-thinking").filter({ hasText: "服务商声明可选档位" }).innerText());
    assert.match(thinkingText, /服务商声明可选档位 low \/ medium \/ high/);
    assert.match(thinkingText, /自动最高 思考档位 · high。/);
    const thinkingSelect = page.locator('select[name="thinking"]');
    assert.equal(await thinkingSelect.inputValue(), "auto");
    assert.deepEqual(
      await thinkingSelect.locator("option").evaluateAll((options) => options.map((option) => option.getAttribute("value"))),
      ["auto", "low", "medium", "high", "highest"],
    );
    await thinkingSelect.selectOption("low");
    assert.equal(await thinkingSelect.inputValue(), "low");
    assert.match(await page.locator(".model-thinking-note").innerText(), /已选「思考档位 low」/);
    assert.match(await page.locator(".model-thinking-note").innerText(), /thinking=low/);
    await thinkingSelect.selectOption("highest");
    assert.equal(await thinkingSelect.inputValue(), "highest");
    const thinkingChoiceNote = await page.locator(".model-thinking-note").innerText();
    assert.match(thinkingChoiceNote, /请求最高兼容档位（服务端解析）/);
    assert.doesNotMatch(thinkingChoiceNote, /最高档位（强制）|实际档位/);
    assert.match(thinkingChoiceNote, /未经验证/);
    assert.match(await page.locator(".model-thinking-note").innerText(), /thinking=highest/);

    await consentBox.check();

    const [highResponse] = await Promise.all([waitForAnalyze(), page.locator(".actions button.primary").click()]);
    assert.equal(highResponse.status(), 200);
    const high = await highResponse.json();
    assert.equal(high.thinkingSetting, "high");
    assert.equal(high.thinkingChoice, "highest");
    assert.equal(high.thinkingSource, "declared");
    assert.equal(high.provider, "compatible");
    const highCall = relay.calls.filter((c) => c.hasImage).at(-1);
    assert.equal(highCall.protocol, "chat");
    assert.equal(highCall.body.reasoning_effort, "high");
    const highRunId = highResponse.request().headers()["x-test-run"];
    assert.ok(highRunId);

    // The key is cleared after a run. Re-enter it and re-read the catalog so
    // the client still holds the capability for the coming detection.
    await page.waitForFunction(() => document.querySelector('input[name="apiKey"]')?.value === "");
    await apiKeyInput.fill(KEY);
    await openAdvanced();
    await button("从服务商列表选择").click();
    await button("确认读取模型列表").waitFor();
    const [catalogAgain] = await Promise.all([
      page.waitForResponse(
        (res) => res.request().method() === "POST" && pathOf(res) === "/api/models/catalog",
      ),
      button("确认读取模型列表").click(),
    ]);
    assert.equal(catalogAgain.status(), 200);
    await page.locator(".model-catalog-result").filter({ hasText: "已读取 2 个模型" }).waitFor();
    await page.waitForTimeout(200);
    // The row still holds model relay-reasoner; the fresh catalog restored its
    // capability, and the key edit did not touch the home consent checkbox.
    assert.equal(await consentBox.isChecked(), true);

    relay.state.detectChatFail = true;
    const detectBefore = relay.calls.filter((c) => c.isDetect).length;
    await page.locator(".model-detect-toggle").click();
    await page.locator(".model-detect-panel").waitFor();
    assert.match(await page.locator(".model-detect-panel").innerText(), /只有点击下方「同意并检测协议」后才会发送/);
    await page.waitForTimeout(200);
    assert.equal(relay.calls.filter((c) => c.isDetect).length, detectBefore, "opening the panel must not send");
    assert.equal(await page.locator(".model-detect-toggle").getAttribute("aria-expanded"), "true");

    const [detectResponse] = await Promise.all([
      page.waitForResponse(
        (res) => res.request().method() === "POST" && pathOf(res) === "/api/models/detect",
      ),
      page.locator(".model-detect-confirm").click(),
    ]);
    assert.equal(detectResponse.status(), 200);
    const detectData = await detectResponse.json();
    assert.equal(detectData.results.length, 2);
    const byProtocol = Object.fromEntries(detectData.results.map((r) => [r.protocol, r]));
    assert.equal(byProtocol.chat.ok, false);
    assert.equal(byProtocol.responses.ok, true);
    assert.equal(detectData.recommended, "responses");

    const detectCalls = relay.calls.filter((c) => c.isDetect);
    assert.equal(detectCalls.length, detectBefore + 2, "exactly one short text per protocol");
    assert.deepEqual(
      detectCalls.slice(detectBefore).map((c) => c.protocol),
      ["chat", "responses"],
    );
    for (const call of detectCalls.slice(detectBefore)) {
      assert.equal(call.hasImage, false, "detection never sends a photo");
      assert.equal(call.text.trim(), "Reply with OK.");
      assert.ok(!call.raw.includes("input_image") && !call.raw.includes("image_url"));
    }

    await page.locator('[data-detect-outcome="single"]').waitFor();
    assert.equal(await page.locator(".model-detect-row[data-protocol='chat']").getAttribute("data-ok"), "false");
    assert.match(
      await page.locator(".model-detect-row[data-protocol='chat']").innerText(),
      /Chat Completions：不可用/,
    );
    assert.equal(await page.locator(".model-detect-row[data-protocol='responses']").getAttribute("data-ok"), "true");
    assert.match(
      await page.locator(".model-detect-row[data-protocol='responses']").innerText(),
      /Responses API：可用/,
    );
    await page
      .locator(".model-detect-status")
      .filter({ hasText: "已自动选择 Responses API 作为当前中转协议。" })
      .waitFor();
    assert.equal(await protocolSelect.inputValue(), "responses");
    await page.waitForFunction(() => document.querySelector('.consent input[type="checkbox"]')?.checked === false);
    assert.equal(await consentBox.isChecked(), false);
    await page.locator(".model-thinking").filter({ hasText: "minimal / max" }).waitFor();
    thinkingText = await page.locator(".model-thinking").filter({ hasText: "minimal / max" }).innerText();
    assert.match(thinkingText, /自动最高 思考档位 · max。/);
    assert.equal(await thinkingSelect.inputValue(), "auto");
    assert.deepEqual(
      await thinkingSelect.locator("option").evaluateAll((options) => options.map((option) => option.getAttribute("value"))),
      ["auto", "minimal", "max", "highest"],
    );
    await page.screenshot({
      path: "node_modules/.tmp/progress-e2e-protocol-detected.png",
      fullPage: true,
    });
    await page.locator(".model-detect").screenshot({
      path: "node_modules/.tmp/progress-e2e-protocol-detected-panel.png",
    });
    await page.waitForTimeout(300);
    assert.equal(relay.calls.filter((c) => c.isDetect).length, detectBefore + 2, "no automatic retry");

    await consentBox.check();
    const [maxResponse] = await Promise.all([waitForAnalyze(), page.locator(".actions button.primary").click()]);
    assert.equal(maxResponse.status(), 200);
    const maxData = await maxResponse.json();
    assert.equal(maxData.thinkingSetting, "max");
    assert.equal(maxData.thinkingChoice, "auto");
    const maxCall = relay.calls.filter((c) => c.hasImage).at(-1);
    assert.equal(maxCall.protocol, "responses");
    assert.equal(maxCall.body.reasoning?.effort, "max");
    const maxRunId = maxResponse.request().headers()["x-test-run"];

    await page.locator('nav.site-nav a[href="#tests"]').click();
    await page.locator('[data-testid="test-runs-page"]').waitFor();
    const highRow = page.locator(`[data-testid="test-run-row"][data-run-id="${highRunId}"]`);
    await highRow.waitFor();
    assert.match(await highRow.locator(".test-run-thinking").innerText(), /思考档位 · high/);
    const maxRow = page.locator(`[data-testid="test-run-row"][data-run-id="${maxRunId}"]`);
    await page.waitForFunction(
      (id) =>
        document
          .querySelector(`[data-testid="test-run-row"][data-run-id="${id}"]`)
          ?.getAttribute("data-status") === "succeeded",
      maxRunId,
      { timeout: 20000 },
    );
    await maxRow.waitFor();
    assert.match(await maxRow.locator(".test-run-thinking").innerText(), /思考档位 · max/);
    assert.equal(await maxRow.getAttribute("data-model"), "relay-reasoner");
    await page.locator(".test-run-batch[data-kind='detect']").first().waitFor();
    await noSecrets(await storageDump(), "browser storage after detection");
    assert.ok(!(await page.locator('[data-testid="test-runs-page"]').innerText()).includes(KEY));

    // Manual selection remains possible after the automatic switch.
    await page.locator('nav.site-nav a[href="#home"]').click();
    await protocolSelect.waitFor();
    assert.deepEqual(await protocolSelect.locator("option").evaluateAll((es) => es.map((e) => e.value)), [
      "chat",
      "responses",
    ]);
    await protocolSelect.selectOption("chat");
    assert.equal(await protocolSelect.inputValue(), "chat");

    assert.deepEqual(external, [], "browser made no external requests");
    assert.deepEqual(serverExternal, [], "server made no external requests");
    assert.deepEqual(pageErrors, [], "no page errors");
    const unexpectedConsole = consoleErrors.filter(
      (text) =>
        !text.includes("Failed to load resource") &&
        !text.includes("net::ERR_ABORTED"),
    );
    assert.deepEqual(unexpectedConsole, [], "no unexpected console errors");
  },
);
