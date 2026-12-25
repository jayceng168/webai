import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { test } from "node:test";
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

async function checkLayoutAndScores(page, width, height = 850) {
  await page.setViewportSize({ width, height });
  const report = await page.evaluate(() => {
    const clipped = [
      document.documentElement,
      ...document.querySelectorAll(
        ".challenge-overview,.challenge-results-panel,.challenge-owner-panel,.challenge-run,.challenge-summary-box,.location-comparison,.location-record-browser,.history-table-wrap,.history-toolbar,.history-pager,.rank-list",
      ),
    ]
      .filter((item) => item.scrollWidth > item.clientWidth + 1)
      .map((item) => [item.className || item.tagName, item.clientWidth, item.scrollWidth]);

    const wrappedScores = [];
    for (const el of document.querySelectorAll(
      ".score-summary-value,.challenge-run-score,.challenge-kpi strong,.history-col-score b",
    )) {
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") continue;
      const rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      const textNode = el.firstChild;
      if (textNode && textNode.nodeType === Node.TEXT_NODE) {
        const range = document.createRange();
        range.selectNodeContents(textNode);
        const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
        if (rects.length > 1) wrappedScores.push([el.className, el.textContent, rects.length]);
      }
    }
    return { clipped, wrappedScores };
  });
  assert.deepEqual(
    report.clipped,
    [],
    `Horizontal overflow at ${width}px: ${JSON.stringify(report.clipped)}`,
  );
  assert.deepEqual(
    report.wrappedScores,
    [],
    `Wrapped score percentage at ${width}px: ${JSON.stringify(report.wrappedScores)}`,
  );
}

const PHOTO_ID = "00000000-0000-4000-8000-000000001000";
const RELAY_FP_A = "deadbeef00112233";
const RELAY_FP_B = "cafebabe44556677";
const STORED_A = `relayv1:relay-shared-vision--m1111222233334444--relay-${RELAY_FP_A}`;
const STORED_B = `relayv1:relay-shared-vision--m5555666677778888--relay-${RELAY_FP_B}`;
const LONG_MODEL =
  "workbuddy-ai/deepseek-v4.1-flash-ultra-long-benchmark-variant-20261223-preview-experimental-reasoning-max";

const TRUTH = {
  parts: [
    { label: "国家", value: "中国" },
    { label: "省", value: "甘肃省" },
    { label: "县", value: "临泽县" },
    { label: "镇", value: "倪家营镇" },
    { label: "路", value: "丹霞景观大道" },
    { label: "邮编", value: "734200" },
    { label: "地标", value: "伊清阁餐厅" },
  ],
  gps: { lat: 38.969025, lng: 100.075464 },
};

function makeCandidate(tier, seed) {
  if (tier === 0) {
    return {
      address: [
        { label: "country", value: "中国" },
        { label: "region", value: "甘肃省" },
        { label: "city", value: "张掖市" },
        { label: "district", value: "临泽县" },
        { label: "landmark", value: "张掖丹霞国家地质公园" },
      ],
      confidence: 0.86,
      reasoning: `彩丘砂岩地貌吻合 #${seed}`,
    };
  }
  if (tier === 1) {
    return {
      address: [
        { label: "country", value: "中国" },
        { label: "region", value: "甘肃省" },
        { label: "city", value: "张掖市" },
        { label: "district", value: "临泽县" },
        { label: "town", value: "倪家营镇" },
        { label: "street", value: "丹霞景观大道" },
        { label: "postcode", value: "734200" },
        { label: "landmark", value: "伊清阁餐厅" },
      ],
      gps: { lat: 38.96904, lng: 100.07549 },
      confidence: 0.94,
      reasoning: `精确命中丹霞景观大道 #${seed}`,
    };
  }
  return {
    address: [
      { label: "country", value: "中国" },
      { label: "region", value: "青海省" },
      { label: "city", value: "西宁市" },
    ],
    confidence: 0.51,
    reasoning: `地貌误判 #${seed}`,
  };
}

function buildThousandRunFixture(now) {
  const models = [
    { provider: "magpie", model: "qwenwork/deepseek-flash" },
    { provider: "compatible", model: STORED_A },
    { provider: "compatible", model: STORED_B },
    { provider: "openai", model: "gpt-6.3-astra" },
    { provider: "magpie", model: LONG_MODEL },
    ...Array.from({ length: 10 }, (_, idx) => ({
      provider: "ollama",
      model: `vision-bench-v${idx + 1}`,
    })),
  ];

  // 1,000 results total:
  // - Model 0 (qwenwork/deepseek-flash): 420 own runs (so single-model history is deep)
  // - Model 1 (relay-shared-vision A): 120 own runs
  // - Model 2 (relay-shared-vision B): 100 anon runs (group 2)
  // - Model 3 (gpt-6.3-astra): 80 own runs
  // - Model 4 (ultra-long model ID): 40 own runs
  // - Models 5..14: 24 runs each (14 own + 10 anon? alternate own/anon to test both!)
  const quotas = [420, 120, 100, 80, 40, ...Array(10).fill(24)];
  const results = [];
  const ownAttempt = new Map();
  const anonAttempt = new Map();
  let seq = 0;

  // Build newest-first timestamps so created-desc ordering is realistic.
  for (let m = 0; m < models.length; m++) {
    const spec = models[m];
    const count = quotas[m];
    for (let k = 0; k < count; k++) {
      const ownRun = m === 2 ? 0 : m >= 5 && k % 2 === 1 ? 0 : 1;
      const counter = ownRun ? ownAttempt : anonAttempt;
      const attempt = (counter.get(m) ?? 0) + 1;
      counter.set(m, attempt);
      const group = ownRun ? m + 1 : 20 + m;
      const tier = k % 11 === 0 ? 1 : k % 3 === 0 ? 2 : 0;
      const backupTier = tier === 1 ? 0 : 1;
      const thinkingChoice = k % 4 === 0 ? "high" : k % 4 === 1 ? "max" : "auto";
      const thinkingSetting =
        thinkingChoice === "auto" ? "default" : thinkingChoice;
      const durationMs = 1200 + ((seq * 137) % 18000);
      results.push({
        provider: spec.provider,
        model: spec.model,
        candidates: [makeCandidate(tier, seq), makeCandidate(backupTier, seq)],
        created: now - seq * 60_000,
        vote: null,
        ownRun,
        attempt,
        group,
        durationMs,
        thinkingSetting,
        thinkingChoice,
        thinkingVerified: thinkingChoice === "max",
        promptVersion: k % 5 === 0 ? "geo-v4" : "geo-v3",
      });
      seq++;
    }
  }
  assert.equal(results.length, 1000);
  // Ensure global newest-first sort matching server ORDER BY created DESC.
  results.sort((a, b) => b.created - a.created);
  // Put deterministic fastest & highest marker at known spots.
  results[35].durationMs = 250; // 250 ms — must jump to top when sorted by 耗时最短!
  results[42].candidates = [makeCandidate(1, 9999), makeCandidate(0, 9999)];

  const scoreFor = (spec, index) => ({
    kind: "accuracy",
    photo: PHOTO_ID,
    provider: spec.provider,
    model: spec.model,
    value: Number((100 - index * 5.7).toFixed(1)),
    best: Math.min(100, Number((100 - index * 3.1).toFixed(1))),
    attempts: index === 0 ? 420 : index === 1 ? 120 : 12,
    people: index === 2 ? 1 : index >= 5 ? 2 : 1,
    timedValue: Number((100 - index * 5.7).toFixed(1)),
    medianMs: 2400 + index * 550,
    timedAttempts: 12,
    timedPeople: 1,
    created: now - index * 120_000,
  });

  // Model 2 (STORED_B) is anon-only so myScores has 14 models, photoScores has 15 models.
  const myScores = models.filter((_, i) => i !== 2).map((spec, idx) => scoreFor(spec, idx));
  const photoScores = models.map((spec, idx) => scoreFor(spec, idx));
  const myRuns = results
    .filter((r) => r.ownRun)
    .map((r) => ({
      provider: r.provider,
      model: r.model,
      attempt: r.attempt,
      score:
        r.candidates[0].address.length >= 7
          ? 100
          : r.candidates[0].address.length >= 5
            ? 42.9
            : 14.3,
      best: r.candidates.some((c) => c.address.length >= 7) ? 100 : 42.9,
      durationMs: r.durationMs,
      thinkingSetting: r.thinkingSetting,
      thinkingChoice: r.thinkingChoice,
    }));

  return { results, myScores, photoScores, myRuns };
}

test(
  "照片挑战千次历史回归：紧凑分页、筛选排序、页码跳转、隐私隐藏、无中转哈希泄露与响应式布局",
  { timeout: 90_000 },
  async (t) => {
    assert.ok(process.env.NODE_TEST_CONTEXT, "Run via node --test");
    process.env.DETECTIVE_TEST_DIR = "";
    process.env.NODE_ENV = "test";
    const { app } = await import("../dist-server/app.js");
    const { db } = await import("../dist-server/community.js");
    assert.ok(db.memory);
    t.after(() => db.close());

    const base = await listen(t, (req, res) => app(req, res));
    const browser = await chromium.launch({
      channel: process.env.BROWSER_CHANNEL || "chrome",
      headless: true,
    });
    t.after(() => browser.close());

    const screenshotDir = process.env.SAVE_SCREENSHOTS || "";
    if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });
    const saveShot = async (page, name, fullPage = false) => {
      if (!screenshotDir) return;
      await page.screenshot({ path: path.join(screenshotDir, name), fullPage });
    };

    const jpgBytes = await sharp({
      create: { width: 960, height: 640, channels: 3, background: "#4e6d5b" },
    })
      .jpeg()
      .toBuffer();

    const now = Date.now();
    const fixture = buildThousandRunFixture(now);
    const ownerPhoto = {
      id: PHOTO_ID,
      title: "丹霞山千次压测照片",
      visible: 1,
      created: now - 86_400_000 * 10,
      mine: 1,
      author: "压测主人",
      stars: 3,
      starred: 0,
      runs: 1000,
      played: 1,
    };

    const issues = [];
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    page.on("pageerror", (err) => {
      issues.push(`pageerror: ${err.message}`);
      t.diagnostic(`pageerror: ${err.message}`);
    });
    page.on("response", (res) => {
      if (res.status() >= 400) {
        const msg = `${res.status()} ${new URL(res.url()).pathname}`;
        issues.push(msg);
        t.diagnostic(msg);
      }
    });

    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== base) {
        issues.push(`external: ${url.href}`);
        return route.abort();
      }
      if (url.pathname === "/api/session") {
        return route.fulfill({ json: { user: { id: 1, name: "压测主人", admin: 0 } } });
      }
      if (url.pathname === "/api/providers") {
        return route.fulfill({
          json: {
            openai: { configured: false, host: "api.openai.com" },
            ollama: { configured: true, host: "127.0.0.1" },
            compatible: { configured: false, host: "" },
            magpie: { configured: false, host: "" },
          },
        });
      }
      if (url.pathname === `/api/photos/${PHOTO_ID}`) {
        return route.fulfill({
          json: { photo: ownerPhoto, results: fixture.results, answer: TRUTH },
        });
      }
      if (url.pathname === `/api/photos/${PHOTO_ID}/scores`) {
        return route.fulfill({
          json: {
            myScores: fixture.myScores,
            myRuns: fixture.myRuns,
            photoScores: fixture.photoScores,
          },
        });
      }
      if (url.pathname === `/api/photos/${PHOTO_ID}/image`) {
        return route.fulfill({ contentType: "image/jpeg", body: jpgBytes });
      }
      if (url.pathname === "/api/rankings") {
        return route.fulfill({ json: { models: [] } });
      }
      return route.continue();
    });

    await page.goto(`${base}/#photo/${PHOTO_ID}`, { waitUntil: "networkidle" });
    await page.locator(".challenge-overview h1").filter({ hasText: "丹霞山千次压测照片" }).waitFor();
    await page.locator(".my-scores-summary").waitFor();
    await page.locator(".photo-history h3").filter({ hasText: "1,000 次成功" }).waitFor();

    // 1. 严禁把 1000 条或全部 15 个模型一次性纵向堆叠（多模型默认折叠明细，按需展开分页）
    assert.equal(await page.locator(".challenge-run").count(), 10);
    assert.equal(await page.locator(".challenge-attempt").count(), 0);
    assert.equal(await page.locator(".photo-history tbody tr.history-row").count(), 10);
    assert.equal(await page.locator(".my-scores-summary .score-summary-card").count(), 10);
    assert.equal(await page.locator(".challenge-owner-panel .photo-means .score-summary-card").count(), 10);

    // 2. 总高度合理（不再是数万像素长页）
    const desktopHeight = await page.evaluate(() => document.documentElement.scrollHeight);
    t.diagnostic(`1000-run desktop scrollHeight: ${desktopHeight}px`);
    assert.ok(desktopHeight < 6800, `Page scrollHeight too tall for 1000 runs: ${desktopHeight}px`);

    // 3. KPI 摘要完整显示 1,000
    assert.match(await page.locator(".challenge-kpis").innerText(), /1,000/);

    // 4. 隐私检查：DOM 与属性中绝不泄露 relayv1: 或中转指纹
    const domHtml = await page.locator("main").innerHTML();
    assert.ok(!domHtml.includes("relayv1:"), "DOM must not expose raw relayv1 stored model IDs");
    assert.ok(!domHtml.includes(RELAY_FP_A), "DOM must not expose relay fingerprint A");
    assert.ok(!domHtml.includes(RELAY_FP_B), "DOM must not expose relay fingerprint B");

    // 5. 桌面 1280px 布局与得分不换行检查 + 截图
    await checkLayoutAndScores(page, 1280, 900);
    await saveShot(page, "challenge-1000-desktop-top.png", false);
    await page.locator(".challenge-results-panel").scrollIntoViewIfNeeded();
    await saveShot(page, "challenge-1000-desktop-results.png", false);
    await page.locator(".challenge-owner-panel").scrollIntoViewIfNeeded();
    await saveShot(page, "challenge-1000-desktop-owner.png", false);
    await page.locator("#challenge-photo-history").scrollIntoViewIfNeeded();
    await saveShot(page, "challenge-1000-desktop-history.png", false);

    // 6. 1000 条识别记录：分页跳转、每页数量切换、筛选、排序
    const history = page.locator("#challenge-photo-history");
    await history.getByLabel("跳转到本图识别记录页码").fill("50");
    await history.locator(".history-page-jump button").click();
    await history.locator(".history-range-text").filter({ hasText: "491–500 / 1,000 条" }).waitFor();

    // 每页切换 10 -> 25 -> 10，工具栏始终保留
    await history.getByLabel("识别记录每页显示数量").selectOption("25");
    assert.equal(await history.locator("tbody tr.history-row").count(), 25);
    assert.equal(await history.locator(".history-toolbar").count(), 1);
    await history.getByLabel("识别记录每页显示数量").selectOption("10");
    assert.equal(await history.locator("tbody tr.history-row").count(), 10);

    // 排序：耗时最短应将 250 毫秒的记录排在第一条
    await history.getByLabel("识别记录排序方式").selectOption("duration-asc");
    assert.match(
      await history.locator("tbody tr.history-row").first().locator(".history-col-duration").innerText(),
      /250 毫秒/,
    );

    // 排序：准确率最高应将 100% 排在第一条
    await history.getByLabel("识别记录排序方式").selectOption("score-desc");
    assert.match(
      await history.locator("tbody tr.history-row").first().locator(".history-col-score b").innerText(),
      /^100%$/,
    );

    // 模型筛选区分同名中转（配置 1 / 配置 2），不暴露指纹
    const modelSelect = history.getByLabel("按模型筛选识别记录");
    const optionTexts = await modelSelect.locator("option").allTextContents();
    assert.ok(
      optionTexts.some((text) => text.includes("relay-shared-vision") && text.includes("配置 1")),
      `Expected duplicate relay distinction: ${JSON.stringify(optionTexts)}`,
    );
    assert.ok(
      optionTexts.some((text) => text.includes("relay-shared-vision") && text.includes("配置 2")),
      `Expected duplicate relay distinction: ${JSON.stringify(optionTexts)}`,
    );
    assert.ok(optionTexts.every((text) => !text.includes("relayv1:")));

    // 来源筛选：只看匿名他组
    await history.getByLabel("按来源筛选识别记录").selectOption("anon");
    const anonTexts = await history.locator(".history-source-tag").allTextContents();
    assert.ok(anonTexts.length > 0 && anonTexts.every((t) => t.startsWith("匿名组 ")));
    await history.getByRole("button", { name: "清空筛选" }).click();

    // 7. 搜索无结果 -> 空态 -> 清空筛选
    await history.getByLabel("搜索本图识别记录").fill("NO_SUCH_MODEL_XYZ");
    assert.equal(await history.locator("tbody tr.history-row").count(), 0);
    assert.match(await history.innerText(), /没有匹配的识别记录/);
    await history.getByRole("button", { name: "清空筛选" }).click();
    assert.equal(await history.locator("tbody tr.history-row").count(), 10);

    // 8. 展开逐层明细 + 点击“对照位置”（来自非第 1 页）同步位置对照浏览器
    await history.getByLabel("跳转到本图识别记录页码").fill("3");
    await history.locator(".history-page-jump button").click();
    await history.locator(".history-range-text").filter({ hasText: "21–30 / 1,000 条" }).waitFor();
    const targetRow = history.locator("tbody tr.history-row").nth(4);
    const targetAttemptText = await targetRow.locator(".history-model-title").innerText();
    await targetRow.getByRole("button", { name: "逐层明细" }).click();
    await history.locator("tbody tr.history-detail-row").waitFor();
    assert.match(await history.locator("tbody tr.history-detail-row").innerText(), /第 1 层：/);
    await targetRow.getByRole("button", { name: "对照位置" }).click();

    // LocationComparison 应自动同步到包含该记录的分页（第 3 页）
    await page.locator(".location-record-pager").filter({ hasText: "第 3 / 100 页" }).waitFor();
    const activeCompare = await page
      .locator('select[aria-label="选择位置对照记录"] option:checked')
      .innerText();
    const attemptMatch = targetAttemptText.match(/第 \d+ 次/);
    assert.ok(attemptMatch && activeCompare.includes(attemptMatch[0]));

    // 手动翻到第 10 页后再对同一条点击“对照位置”，应通过 compareToken 跳回第 3 页
    await page.getByLabel("跳转位置对照记录页码").fill("10");
    await page.locator(".location-record-jump button").click();
    await page.locator(".location-record-pager").filter({ hasText: "第 10 / 100 页" }).waitFor();
    await targetRow.getByRole("button", { name: "对照位置" }).click();
    await page.locator(".location-record-pager").filter({ hasText: "第 3 / 100 页" }).waitFor();

    // 9. 隐藏位置对照隐私检查（展开首个有 420 条记录的模型并验证分页跳转与隐私隐藏）
    await page.getByRole("button", { name: "隐藏位置对照" }).click();
    assert.equal(await page.locator(".location-comparison").count(), 0);
    assert.match(
      await history.locator("tbody tr.history-detail-row").innerText(),
      /位置已隐藏/,
    );
    const firstRunGroup = page.locator(".challenge-run").first();
    await firstRunGroup.locator(".challenge-run-toggle").click();
    assert.equal(await firstRunGroup.locator(".challenge-attempt").count(), 10);
    const firstAttempt = firstRunGroup.locator("details.challenge-attempt").first();
    await firstAttempt.locator("summary").click();
    assert.match(await firstAttempt.innerText(), /位置已隐藏/);
    await page.getByRole("button", { name: "显示位置对照" }).click();
    await page.locator(".location-comparison").waitFor();
    await firstRunGroup.getByLabel(/跳转到.*页码/).fill("42");
    await firstRunGroup.locator(".history-page-jump button").click();
    await firstRunGroup.locator(".history-range-text").filter({ hasText: "411–420 / 420 条" }).waitFor();
    await firstRunGroup.locator(".challenge-run-toggle").click();

    // 10. 点击摘要卡片联动筛选（我的自动评分摘要 & 本图自动评分）
    await page.locator(".my-scores-summary .score-summary-card").first().click();
    assert.equal(await page.locator(".challenge-run").count(), 1);
    await page.getByRole("button", { name: "显示全部模型" }).click();
    assert.equal(await page.locator(".challenge-run").count(), 10);

    // 切换 pageSize 25 在只有 14 个我的模型时，工具栏仍须保持可见！
    await page.getByLabel("模型结果每页显示数量").selectOption("25");
    assert.equal(await page.locator(".challenge-run").count(), 14);
    assert.equal(await page.locator(".challenge-results-panel").getByLabel("搜索我的模型结果").count(), 1);
    await page.getByLabel("模型结果每页显示数量").selectOption("10");

    // 11. 响应式检查：768px、390px、360px 零横向溢出、得分不换行
    await checkLayoutAndScores(page, 768, 1024);
    await page.locator("#challenge-photo-history").scrollIntoViewIfNeeded();
    await saveShot(page, "challenge-1000-tablet-768-history.png", false);
    await checkLayoutAndScores(page, 390, 844);
    await page.evaluate(() => window.scrollTo(0, 0));
    await saveShot(page, "challenge-1000-mobile-390-top.png", false);
    await page.locator("#challenge-photo-history").scrollIntoViewIfNeeded();
    await saveShot(page, "challenge-1000-mobile-390-history.png", false);
    await checkLayoutAndScores(page, 360, 800);
    await page.locator(".challenge-results-panel").scrollIntoViewIfNeeded();
    await saveShot(page, "challenge-1000-mobile-360-results.png", false);

    // 12. 非上传者视角：只看到自己的挑战 + 投票按钮，看不到上传者答案面板
    const guestPage = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    guestPage.setDefaultTimeout(10000);
    guestPage.on("pageerror", (err) => issues.push(`guest pageerror: ${err.message}`));
    const guestRuns = fixture.results
      .filter((r) => r.ownRun && r.model === "qwenwork/deepseek-flash")
      .slice(0, 250)
      .map((r) => ({ ...r, vote: null }));
    await guestPage.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== base) {
        issues.push(`guest external: ${url.href}`);
        return route.abort();
      }
      if (url.pathname === "/api/session") {
        return route.fulfill({ json: { user: { id: 2, name: "普通挑战者", admin: 0 } } });
      }
      if (url.pathname === "/api/providers") {
        return route.fulfill({
          json: {
            openai: { configured: false, host: "api.openai.com" },
            ollama: { configured: true, host: "127.0.0.1" },
            compatible: { configured: false, host: "" },
            magpie: { configured: false, host: "" },
          },
        });
      }
      if (url.pathname === `/api/photos/${PHOTO_ID}`) {
        return route.fulfill({ json: { photo: { ...ownerPhoto, mine: 0 }, results: guestRuns } });
      }
      if (url.pathname === `/api/photos/${PHOTO_ID}/scores`) {
        return route.fulfill({
          json: {
            myScores: [fixture.myScores[0]],
            myRuns: fixture.myRuns.filter((r) => r.model === "qwenwork/deepseek-flash"),
          },
        });
      }
      if (url.pathname === `/api/photos/${PHOTO_ID}/image`) {
        return route.fulfill({ contentType: "image/jpeg", body: jpgBytes });
      }
      if (url.pathname === "/api/rankings") {
        return route.fulfill({ json: { models: [] } });
      }
      return route.continue();
    });
    await guestPage.goto(`${base}/#photo/${PHOTO_ID}`, { waitUntil: "networkidle" });
    await guestPage.locator(".challenge-run").waitFor();
    assert.equal(await guestPage.locator(".challenge-owner-panel").count(), 0);
    assert.equal(await guestPage.locator(".vote-actions button").count(), 2);
    assert.equal(await guestPage.locator(".challenge-attempt").count(), 10);
    assert.ok(!(await guestPage.locator("body").innerText()).includes("伊清阁餐厅"));
    await checkLayoutAndScores(guestPage, 1280, 900);
    await checkLayoutAndScores(guestPage, 360, 800);
    await guestPage.close();

    assert.deepEqual(issues, []);
  },
);
