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

test(
  "无元数据照片：仅地图选点授权与查址确认后才有 GPS、取消/失败不写入、纯手填仅按地址评分及全站容量不足处理",
  { timeout: 120_000 },
  async (t) => {
    assert.ok(process.env.NODE_TEST_CONTEXT);
    process.env.DETECTIVE_TEST_DIR = "";
    process.env.PHOTO_STORAGE_LIMIT_BYTES = "1";
    const secret = "PRIVATE_ROAD_804";
    const lookups = [];
    let chosen = null;
    let lookupMode = "ok";
    const provider = [];
    process.env.OLLAMA_BASE_URL = await listen(t, async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString();
      provider.push([req.url, body]);
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/tags")
        return res.end(JSON.stringify({ models: [{ name: "vision-test" }] }));
      const photo = !!JSON.parse(body).messages[0].images;
      res.end(
        JSON.stringify({
          model: provider.length === 2 ? "vision-release" : "vision-test",
          system_fingerprint: photo ? "fp_changed" : "fp_initial",
          message: {
            content: photo
              ? JSON.stringify({
                  candidates: [
                    {
                      address: [{ label: "city", value: "南京" }],
                      // The synthetic model's guess follows the actually picked
                      // map point; the last run returns no coordinates so only
                      // the saved address rows can score.
                      gps:
                        provider.length === 5 || !chosen
                          ? null
                          : {
                              lat: chosen.lat + 0.00001,
                              lng: chosen.lng + 0.00001,
                            },
                      confidence: 0.01,
                    },
                  ],
                })
              : "I am not a model identifier",
          },
        }),
      );
    });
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
    const page = await browser.newPage({
      viewport: { width: 390, height: 880 },
    });
    page.setDefaultTimeout(8000);
    const tile = await sharp({
      create: { width: 256, height: 256, channels: 3, background: "#dde9df" },
    })
      .png()
      .toBuffer();
    const external = [],
      site = [],
      errors = [];
    let tiles = 0;
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (msg) => {
      if (msg.type() === "error" && !msg.text().includes("507"))
        errors.push(msg.text());
    });
    await page.route("**/*", async (route) => {
      const request = route.request(),
        url = new URL(request.url());
      if (url.origin === base) {
        if (url.pathname.startsWith("/api/"))
          site.push([
            url.href,
            request.headers(),
            request.postDataBuffer()?.toString(),
          ]);
        return route.continue();
      }
      if (url.hostname === "tile.openstreetmap.org") {
        tiles++;
        return route.fulfill({
          headers: { "access-control-allow-origin": "*" },
          contentType: "image/png",
          body: tile,
        });
      }
      if (url.hostname === "nominatim.openstreetmap.org") {
        lookups.push({ url, headers: request.headers() });
        chosen = {
          lat: Number(url.searchParams.get("lat")),
          lng: Number(url.searchParams.get("lon")),
        };
        if (lookupMode === "coarse")
          return route.fulfill({
            headers: { "access-control-allow-origin": "*" },
            json: { address: { country: "中国", state: "浙江省" } },
          });
        if (lookupMode === "broad")
          return route.fulfill({
            headers: { "access-control-allow-origin": "*" },
            json: {
              address: {
                country: "中国",
                state: "浙江省",
                city: "杭州",
                district: "西湖区",
                postcode: "310000",
              },
            },
          });
        if (lookupMode === "house")
          return route.fulfill({
            headers: { "access-control-allow-origin": "*" },
            json: {
              address: {
                country: "中国",
                state: "浙江省",
                city: "杭州",
                district: "西湖区",
                house_number: "8号",
              },
            },
          });
        return route.fulfill({
          headers: { "access-control-allow-origin": "*" },
          json: {
            address: {
              country: "中国",
              state: "浙江省",
              city: "杭州",
              district: "西湖区",
              road: secret,
            },
          },
        });
      }
      external.push(url.origin);
      return route.abort();
    });
    const button = (name) => page.getByRole("button", { name, exact: true });
    const checkWidth = async (width) => {
      await page.setViewportSize({ width, height: 880 });
      const bad = await page.evaluate(() =>
        [
          document.documentElement,
          ...document.querySelectorAll(
            "dialog[open],.save-strip,.address,.models,.model,.results",
          ),
        ]
          .filter((e) => e.scrollWidth > e.clientWidth + 1)
          .map((e) => [e.className, e.clientWidth, e.scrollWidth]),
      );
      assert.deepEqual(bad, [], `${width}px overflow: ${JSON.stringify(bad)}`);
      const wrapped = await page.locator('.rank > strong').evaluateAll((scores) => scores.some((score) => {
        const range = document.createRange();
        range.selectNodeContents(score);
        return range.getClientRects().length > 1;
      }));
      assert.equal(wrapped, false, `${width}px 结果分数不应断行`);
    };
    await page.goto(base, { waitUntil: "networkidle" });
    await page.locator(".guest-panel").waitFor();
    assert.equal(site.filter(([url]) => url === base + "/api/providers").length, 0, "访客页不预加载模型配置");
    assert.equal(await page.locator(".photo-panel,.models,.storage-usage,.levels").count(), 0);
    await page.locator("main > footer .scoring-guide-trigger").click();
    const guide = page.locator("dialog.scoring-guide[open]");
    const tabs = guide.locator(".scoring-guide__tabs button[data-scoring-topic]");
    assert.equal(await tabs.count(),9);
    await checkWidth(320);
    for (const tab of await tabs.all()) {
      await tab.click();
      assert.equal(await guide.getAttribute("data-scoring-page"), await tab.getAttribute("data-scoring-topic"));
      assert.ok((await guide.locator(".scoring-guide__body").innerText()).length > 80);
      await checkWidth(320);
    }
    await guide.locator(".scoring-guide__close").click();
    await guide.waitFor({state:"detached"});
    await button("注册").click();
    const account = page.locator("dialog.account");
    await account.getByLabel("用户名").fill("定位测试员");
    await account.getByLabel("密码", { exact: true }).fill("Test-Account-804");
    await account.getByLabel("确认密码").fill("Test-Account-804");
    await button("注册账号").click();
    await button("保存照片").waitFor();
    assert.equal(await page.locator(".storage-usage,.model-fields input:not([type=password])").count(), 0);
    assert.ok(await page.locator('select[name=provider] option').count() >= 15);
    assert.ok(await page.locator('select[name=model] option').count() > 5);
    assert.equal(await page.locator("details.model-advanced[open]").count(),0);
    const buffer = await sharp({
      create: { width: 120, height: 90, channels: 3, background: "#476342" },
    })
      .jpeg()
      .toBuffer();
    await page
      .locator(".photo-panel input[type=file]")
      .setInputFiles({
        name: "PRIVATE_FILE.jpg",
        mimeType: "image/jpeg",
        buffer,
      });
    await page.locator(".upload img").waitFor();
    assert.equal(await page.locator(".gps-main").count(), 0);
    assert.equal(await button("联网查址").count(), 0);
    assert.equal(await button("移除坐标").count(), 0);
    assert.equal(await button("输入坐标").count(), 0);
    assert.match(
      await page.locator(".location-note").innerText(),
      /未读到位置元数据，可手填地址（仅按地址评分）/,
    );
    const values = page.locator(".levels .value-input");
    const readValues = () =>
      values.evaluateAll((nodes) => nodes.map((node) => node.value));
    assert.deepEqual(await readValues(), ["", "", "", ""]);
    await checkWidth(320);
    await button("地图选点").click();
    assert.equal(tiles, 0);
    assert.equal(lookups.length, 0);
    const dlg = page.locator("dialog.point-dialog");
    await dlg.waitFor();
    // There is no manual latitude/longitude entry anywhere; only the map can
    // introduce a coordinate for a photo without GPS.
    assert.equal(await page.getByLabel("纬度和经度").count(), 0);
    assert.equal(await dlg.locator("input").count(), 0);
    const lookup = dlg.getByRole("button", {
      name: "同意发送此坐标并查址",
      exact: true,
    });
    assert.ok(await lookup.isDisabled());
    await button("同意并加载地图").click();
    const map = dlg.locator(".point-map");
    await map.locator(".leaflet-tile-loaded").first().waitFor();
    assert.ok(tiles > 0);
    assert.equal(lookups.length, 0);
    await checkWidth(390);
    // A map click only stages a pin inside the dialog.
    await map.click({ position: { x: 130, y: 118 } });
    await map.locator(".point-pin").waitFor();
    const pending = (await dlg.locator(".map-pending span").innerText()).trim();
    assert.match(pending, /^-?\d+\.\d{6}, -?\d+\.\d{6}$/);
    assert.match(await dlg.locator(".map-pending").innerText(), /待确认选点/);
    assert.equal(await page.locator(".gps-main").count(), 0);
    assert.deepEqual(await readValues(), ["", "", "", ""]);
    assert.equal(lookups.length, 0);
    assert.ok(await lookup.isEnabled());
    // Cancel after picking: nothing is written and no lookup is sent.
    await button("取消，保留原答案").click();
    await dlg.waitFor({ state: "detached" });
    assert.equal(await page.locator(".gps-main").count(), 0);
    assert.deepEqual(await readValues(), ["", "", "", ""]);
    assert.equal(lookups.length, 0);
    // Re-open, consent and pick again. A lookup that only resolves to a
    // country/province is not a concrete address and must fail without writes.
    await button("地图选点").click();
    await button("同意并加载地图").click();
    await map.locator(".leaflet-tile-loaded").first().waitFor();
    await map.click({ position: { x: 130, y: 118 } });
    await map.locator(".point-pin").waitFor();
    lookupMode = "coarse";
    await lookup.click();
    await dlg
      .getByRole("alert")
      .filter({ hasText: /未找到具体地址/ })
      .waitFor();
    assert.equal(lookups.length, 1);
    assert.equal(await page.locator(".gps-main").count(), 0);
    assert.deepEqual(await readValues(), ["", "", "", ""]);
    assert.equal(await dlg.locator(".address-preview").count(), 0);
    // Respect the one-second lookup throttle between attempts.
    await page.waitForTimeout(1200);
    // A city/county name plus a postcode is still not concrete enough to
    // associate a map point with GPS; only a street, village or landmark is.
    lookupMode = "broad";
    await lookup.click();
    await dlg
      .getByRole("alert")
      .filter({ hasText: /未找到具体地址/ })
      .waitFor();
    assert.equal(lookups.length, 2);
    assert.equal(await page.locator(".gps-main").count(), 0);
    assert.deepEqual(await readValues(), ["", "", "", ""]);
    assert.equal(await dlg.locator(".address-preview").count(), 0);
    await page.waitForTimeout(1200);
    // A bare house number ("8号") cannot identify a building on its own, so
    // it must not unlock map GPS either.
    lookupMode = "house";
    await lookup.click();
    await dlg
      .getByRole("alert")
      .filter({ hasText: /未找到具体地址/ })
      .waitFor();
    assert.equal(lookups.length, 3);
    assert.equal(await page.locator(".gps-main").count(), 0);
    assert.deepEqual(await readValues(), ["", "", "", ""]);
    assert.equal(await dlg.locator(".address-preview").count(), 0);
    await page.waitForTimeout(1200);
    lookupMode = "ok";
    await lookup.click();
    await dlg.locator(".address-preview").waitFor();
    assert.equal(lookups.length, 4);
    assert.match(
      await dlg.locator(".address-preview").innerText(),
      /附近地址 · 请核对/,
    );
    // The suggestion is still only a preview: no GPS or address is written yet.
    assert.equal(await page.locator(".gps-main").count(), 0);
    assert.deepEqual(await readValues(), ["", "", "", ""]);
    assert.equal(
      await dlg
        .getByRole("button", { name: "确认并带入地址和 GPS", exact: true })
        .count(),
      1,
    );
    assert.equal(
      await dlg
        .getByRole("button", { name: "确认并填入地址栏", exact: true })
        .count(),
      0,
    );
    const lat = chosen.lat.toFixed(6),
      lng = chosen.lng.toFixed(6);
    assert.equal(lat + ", " + lng, pending);
    for (const request of lookups) {
      assert.equal(request.url.searchParams.get("lat"), lat);
      assert.equal(request.url.searchParams.get("lon"), lng);
      assert.equal(request.headers.cookie, undefined);
    }
    // Confirming the map suggestion is the only transition that writes both
    // the map GPS and the address rows.
    await dlg
      .getByRole("button", { name: "确认并带入地址和 GPS", exact: true })
      .click();
    await dlg.waitFor({ state: "detached" });
    const gpsLine = page.locator(".location-note .gps-main");
    await gpsLine.filter({ hasText: "地图 GPS" }).waitFor();
    assert.equal(await gpsLine.getAttribute("data-location-source"), "map");
    assert.equal((await gpsLine.locator("span").innerText()).trim(), pending);
    const note = await page.locator(".location-note").innerText();
    assert.match(note, /已按地图选点查址结果带入地址和 GPS/);
    assert.match(note, /修改地址后会解除地图坐标关联/);
    assert.doesNotMatch(note, /手动 GPS|照片 GPS/);
    assert.equal(await button("地图选点").count(), 1);
    assert.equal(await button("联网查址").count(), 1);
    assert.equal(await button("移除坐标").count(), 1);
    assert.equal(await button("输入坐标").count(), 0);
    assert.deepEqual(await readValues(), [
      "中国",
      "浙江省",
      "杭州",
      "西湖区",
      secret,
    ]);
    await checkWidth(390);
    await button("隐藏答案").click();
    assert.equal(await page.locator(".gps-main,.levels").count(), 0);
    assert.equal(await button("地图选点").count(), 0);
    await button("显示答案").click();
    await page
      .locator(".location-note .gps-main")
      .filter({ hasText: "地图 GPS" })
      .waitFor();
    assert.equal(
      await page.locator(".location-note .gps-main").getAttribute("data-location-source"),
      "map",
    );
    assert.deepEqual(await readValues(), [
      "中国",
      "浙江省",
      "杭州",
      "西湖区",
      secret,
    ]);
    assert.equal(lookups.length, 4);
    t.diagnostic(
      "无默认地图请求；仅选点/取消/查到非具体地址/确认前均不写入；确认后地图 GPS 与地址同步，隐藏成功",
    );

    await button("保存照片").click();
    const save = page.locator("dialog.save-dialog");
    await save.getByLabel(/拥有图片使用权/).check();
    await button("确认保存到我的照片").click();
    await page.getByText(/暂时无法保存这张照片/).waitFor();
    assert.ok(await button("保存照片").isDisabled());
    assert.equal(await button("刷新容量").count(),0);
    assert.equal(site.some(([url]) => url.endsWith("/api/storage")), false);
    await button("稍后重新尝试").click();
    assert.ok(await button("保存照片").isEnabled());
    await button("查看统一提示词 · geo-v6").click();
    await page
      .locator(".prompt-preview pre")
      .filter({ hasText: "WGS84" })
      .waitFor();
    assert.equal(
      await page.locator(".prompt-preview pre").textContent(),
      responseSchema,
    );
    const model = page.getByLabel("模型", {exact:true});
    await page.getByLabel("模型服务").selectOption("compatible");
    assert.equal(await model.inputValue(), "");
    await model.selectOption("openai/gpt-4o-mini");
    await page.getByLabel("模型服务").selectOption("ollama");
    assert.equal(await model.inputValue(), "qwen2.5vl:7b");
    // Ollama 自动读取模型目录，无需先展开高级工具。
    await model.selectOption("vision-test");
    assert.equal(await model.inputValue(), "vision-test");
    assert.equal(provider.length, 1);
    await page.locator(".model-advanced summary").click();
    await button("型号预检").click();
    assert.equal(provider.length, 1);
    await button("同意调用并预检").click();
    await page.locator(".model-returned-blocked").waitFor();
    assert.equal(await button("改用返回的型号").count(),0);
    assert.equal(await model.inputValue(), "vision-test");
    await button("清除预检").click();
    await button("同意调用并预检").click();
    await page
      .locator(".model-evidence")
      .filter({ hasText: "fp_initial" })
      .waitFor();
    assert.equal(provider.length, 3);
    assert.ok(
      provider
        .slice(1)
        .every(
          ([, body]) =>
            body.includes("Reply with OK.") && !body.includes("images"),
        ),
    );
    await page.locator(".consent input[type=checkbox]").check();
    await button("开始拍摄定位").click();
    const predictionToggle = page.locator(".result-actions button[aria-expanded]");
    if ((await predictionToggle.getAttribute("aria-expanded")) !== "true")
      await predictionToggle.click();
    for (const summary of await page.locator(".results article.panel details:not([open]) > summary").all())
      await summary.click();
    await page
      .locator(".score-breakdown")
      .filter({ hasText: "采用 GPS 分" })
      .waitFor();
    assert.match(
      await page.locator(".rank .model-evidence").textContent(),
      /预检信息不同/,
    );
    assert.match(
      await page.locator(".score-breakdown").textContent(),
      /GPS 100%/,
    );
    assert.equal(await page.locator(".rank > strong").innerText(), "100%");
    assert.match(await page.locator(".rank time").innerText(),/\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d/);
    await checkWidth(320);
    await checkWidth(390);
    await checkWidth(1280);
    assert.equal(provider.length, 4);
    assert.equal(
      JSON.parse(provider[3][1]).messages[0].content,
      responseSchema,
    );
    assert.equal(lookups.length, 4);
    if (process.env.RANKING_SCREENSHOTS) {
      await page.screenshot({path:"node_modules/.tmp/models-wide.png",fullPage:true});
      await checkWidth(375);
      await page.screenshot({path:"node_modules/.tmp/models-mobile.png",fullPage:true});
    }
    await button("重新运行全部模型").click();
    // The second synthetic guess returns no coordinates. The address rows
    // (country/province/city/district/road) do not match its single city guess,
    // so the first run scores 100% via GPS and the second 0%; the mean is 50%.
    await page.locator('.rank > strong').filter({hasText: /^50%$/}).waitFor();
    assert.equal(await page.locator('.results .rank').count(), 1);
    await page.getByText('历次首选得分 · 共 2 次').click();
    await page.getByText(/第 1 次 · 100%/).waitFor();
    await page.getByText(/第 2 次 · 0%/).waitFor();
    assert.equal(await page.locator(".results details time").count(),2);
    await button('多次识别怎么算？').click();
    await guide.locator('button[data-scoring-topic=repeat][aria-pressed=true]').waitFor();
    await guide.locator('.scoring-guide__close').click();
    assert.equal(provider.length, 5);
    // Upgrade only the disposable, in-memory test account. Non-admin pages
    // should never request the storage counters, even on a rejected save.
    assert.equal(site.some(([url])=>url.endsWith("/api/storage")), false);
    assert.equal(db.prepare("UPDATE users SET admin=1").run().changes,1);
    await page.reload();
    await page.locator(".storage-usage").waitFor();
    process.env.PHOTO_STORAGE_LIMIT_BYTES = "0";
    await button("刷新容量").click();
    await page.getByText(/全站存储已满/).waitFor();
    assert.ok(await button("保存照片").isDisabled());
    assert.equal(db.prepare("SELECT count(*) n FROM photos").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM results").get().n, 0);
    assert.equal(await page.evaluate(() => localStorage.length), 0);
    // The account answer now goes to this site in the multipart `answer`
    // field (the server seals it at rest). It must never reach a model or
    // any other site endpoint, and the original file name is never sent.
    const answerUploads = site.filter(
      ([url, , body]) => url === base + "/api/photos" && body.includes('name="answer"'),
    );
    assert.ok(answerUploads.length > 0, "账号答案应按新流程提交给本站加密保存");
    assert.match(answerUploads[0][2], /name="answer"/);
    for (const section of [provider, site.filter(([url]) => url !== base + "/api/photos")])
      for (const text of [lat, lng, secret, "PRIVATE_FILE.jpg"])
        assert.ok(
          !JSON.stringify(section).includes(text),
          "真实位置或文件名不应发给模型或其他接口",
        );
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
    t.diagnostic(
      "已验证满额 507 与临时推理不写库、目录选择、可选预检、指纹变化、固定提示词及地图 GPS 取高分",
    );
  },
);
