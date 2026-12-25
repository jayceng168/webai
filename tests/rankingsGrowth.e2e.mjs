import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { chromium } from "playwright-core";

async function listen(t, handler) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function checkLayout(page, width) {
  await page.setViewportSize({ width, height: 800 });
  const clipped = await page.evaluate(() =>
    [
      document.documentElement,
      ...document.querySelectorAll(
        ".rank-entry,.rank-list,.rank-pick-bar,.rank-pager,.rank-compare,.comparison-picks,dialog[open],.model-detail-body",
      ),
    ]
      .filter((item) => item.scrollWidth > item.clientWidth + 1)
      .map((item) => [item.className, item.clientWidth, item.scrollWidth]),
  );
  assert.deepEqual(clipped, [], `Horizontal overflow at ${width}px: ${JSON.stringify(clipped)}`);
}

const longId =
  "workbuddy-ai/deepseek-v4.1-flash-ultra-long-benchmark-variant-20261223-preview-experimental-reasoning-max";

function buildMockModels(now) {
  return Array.from({ length: 26 }, (_, i) => {
    const model =
      i === 0
        ? longId
        : i === 14
          ? "workbuddy-ai/deepseek-v4.1-flash-needle-p2"
          : `workbuddy-ai/deepseek-v4.1-flash-v${String(i).padStart(2, "0")}`;
    const score = 98 - i;
    return {
      provider: "magpie",
      model,
      accuracy: {
        score,
        photos: 10,
        recent: now - i * 86_400_000,
        count: 10,
        attempts: 12,
        perfect: Math.max(0, 8 - Math.floor(i / 4)),
        spread: 6.5,
        distribution: [0, 1, 1, 2, 6],
        best: Math.min(100, score + 2),
      },
      speed: {
        score: 1400 + i * 220,
        photos: 10,
        recent: now - i * 86_400_000,
        count: 10,
        attempts: 10,
        meanMs: 1400 + i * 220,
      },
      balanced: null,
      participation: null,
      recommendation: null,
    };
  });
}

test(
  "公开榜增长回归：分页、搜索、跨页勾选、长 ID、对比栏、详情与 360px 布局",
  { timeout: 60_000 },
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

    const now = Date.now();
    const models = buildMockModels(now);
    const compareCalls = [];
    const issues = [];
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(8000);
    page.on("pageerror", (err) => issues.push(err.message));
    page.on("response", (res) => {
      if (res.status() >= 400) issues.push(`${res.status()} ${new URL(res.url()).pathname}`);
    });
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== base) {
        issues.push("External request: " + url.href);
        return route.abort();
      }
      if (url.pathname === "/api/rankings") return route.fulfill({ json: { models } });
      if (url.pathname === "/api/rankings/compare") {
        const body = route.request().postDataJSON();
        compareCalls.push(body);
        return route.fulfill({
          json: {
            common: 6,
            items: body.models.map((item, idx) => ({
              provider: item.provider,
              model: item.model,
              score: 96 - idx * 3,
              photos: 6,
              recent: now,
              count: 6,
              perfect: Math.max(0, 5 - idx),
              best: Math.min(100, 98 - idx * 2),
              wins: idx === 0 ? 4 : 1,
              ties: 1,
            })),
          },
        });
      }
      if (url.pathname === "/api/analyze" || url.pathname.startsWith("/api/models")) {
        issues.push("Unexpected model call: " + url.pathname);
        return route.abort();
      }
      return route.continue();
    });

    const button = (name) => page.getByRole("button", { name, exact: true });
    await page.goto(base + "/#rankings", { waitUntil: "networkidle" });
    const entries = page.locator(".rank-entry");
    await entries.first().waitFor();

    // 默认每页 10 条（26 条共 3 页）且长 ID 文本完整保留
    assert.equal(await entries.count(), 10);
    assert.equal(await entries.first().locator(".rank-model strong").textContent(), longId);
    assert.match(await page.locator(".rank-page-range").innerText(), /第 1–10 \/ 共 26 个/);
    assert.equal((await page.locator(".rank-page-status").innerText()).trim(), "1 / 3");
    assert.equal(await button("上一页").isDisabled(), true);

    // 跨页勾选第 1 条与第 11 条
    await entries.first().locator('input[type="checkbox"]').check();
    assert.match(await page.locator(".rank-pick-bar").innerText(), /已选\s*1\s*\/\s*4/);
    await button("下一页").click();
    assert.equal((await entries.first().locator(".position").innerText()).trim(), "11");
    assert.match(await page.locator(".rank-page-range").innerText(), /第 11–20 \/ 共 26 个/);
    await entries.first().locator('input[type="checkbox"]').check();
    assert.match(await page.locator(".rank-pick-bar").innerText(), /已选\s*2\s*\/\s*4/);

    // 搜索命中第 15 名：重置到第 1 页、保留全局名次与已选数量
    await page.getByLabel("搜索模型").fill("needle-p2");
    assert.equal(await entries.count(), 1);
    assert.match(await page.locator(".rank-heading > strong").innerText(), /1 \/ 26 个模型/);
    assert.equal((await entries.first().locator(".position").innerText()).trim(), "15");
    assert.equal(await page.locator(".rank-pager").count(), 0);
    assert.match(await page.locator(".rank-pick-bar").innerText(), /已选\s*2\s*\/\s*4/);
    await page.getByLabel("搜索模型").fill("");
    assert.equal(await entries.count(), 10);
    assert.equal((await page.locator(".rank-page-status").innerText()).trim(), "1 / 3");

    // 第 3 页尾页与每页上限切换
    await button("下一页").click();
    await button("下一页").click();
    assert.equal(await entries.count(), 6);
    assert.match(await page.locator(".rank-page-range").innerText(), /第 21–26 \/ 共 26 个/);
    assert.equal(await button("下一页").isDisabled(), true);
    await page.getByLabel("每页显示数量").selectOption("20");
    assert.equal(await entries.count(), 20);
    assert.equal((await page.locator(".rank-page-status").innerText()).trim(), "1 / 2");
    await page.getByLabel("每页显示数量").selectOption("10");
    assert.equal(await entries.count(), 10);

    // 360px 窄屏：列表、分页、已选栏、对比结果不横向溢出
    await checkLayout(page, 360);
    await button("前往对比").click();
    await button("比较所选 · 2").click();
    await page.locator(".compare-grid article").nth(1).waitFor();
    assert.equal(compareCalls.length, 1);
    assert.equal(compareCalls[0].models.length, 2);
    assert.ok(compareCalls[0].models.every((m) => m.provider === "magpie" && m.model.includes("deepseek-v4.1-flash")));
    await checkLayout(page, 360);

    // 详情弹窗：长 ID 完整展示且 360px 不横向溢出
    await entries.first().getByRole("button", { name: /^详情 / }).click();
    const dialog = page.locator("dialog.model-detail[open]");
    await dialog.waitFor();
    assert.equal(await dialog.locator(".detail-name > strong").textContent(), longId);
    await checkLayout(page, 360);
    await button("关闭详情").click();
    await dialog.waitFor({ state: "detached" });

    assert.deepEqual(issues, []);
  },
);
