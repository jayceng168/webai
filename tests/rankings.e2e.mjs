import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import sharp from "sharp";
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

const button = (page, name) => page.getByRole("button", { name, exact: true });
const row = (page, model) =>
  page.locator(".rank-entry").filter({ hasText: model });

const alpha = "qwen2.5vl:7b";
const secret = "SYNTHETIC_PRIVATE_LOCATION_7391";
const label = "SYNTHETIC_PRIVATE_LAYER";
const legacySecret = "SYNTHETIC_LEGACY_ANSWER_5151";
const legacyLabel = "SYNTHETIC_LEGACY_LAYER";
const PASSWORD = "test-password-7391";

// A plain JPEG without EXIF/IPTC/XMP: no camera GPS and no embedded address.
const plainPhoto = (background) =>
  sharp({ create: { width: 300, height: 200, channels: 3, background } })
    .jpeg()
    .toBuffer();

// Build a legacy v1 proof exactly the way the old client did: AES-GCM over the
// address parts with a random 32-byte key, then {version,nonce,ciphertext}.
async function makeLegacyProof(parts) {
  const raw = webcrypto.getRandomValues(new Uint8Array(32));
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const key = await webcrypto.subtle.importKey("raw", raw, "AES-GCM", false, [
    "encrypt",
  ]);
  const cipher = new Uint8Array(
    await webcrypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      key,
      new TextEncoder().encode(JSON.stringify(parts)),
    ),
  );
  return {
    keyHex: Buffer.from(raw).toString("hex"),
    proof: JSON.stringify({
      version: 1,
      nonce: Buffer.from(iv).toString("hex"),
      ciphertext: Buffer.from(cipher).toString("base64"),
    }),
  };
}

async function register(page, name) {
  await button(page, "注册").click();
  const dialog = page.locator("dialog.account");
  await dialog.getByLabel("用户名").fill(name);
  await dialog.getByLabel("密码", { exact: true }).fill(PASSWORD);
  await dialog.getByLabel("确认密码").fill(PASSWORD);
  await button(dialog, "注册账号").click();
  await button(page, name).waitFor();
}

async function login(page, name) {
  await button(page, "登录").click();
  const dialog = page.locator("dialog.account");
  await dialog.getByLabel("用户名").fill(name);
  await dialog.getByLabel("密码", { exact: true }).fill(PASSWORD);
  await button(dialog, "登录").click();
  await button(page, name).waitFor();
}

// Upload a plain photo through the normal UI and store a server answer
// (2 scored parts: 城市=杭州 and a secret layer). The public answer is now
// submitted as the `answer` multipart field, without any proof/opt-in step.
async function upload(page, base, { index = 0, visible = true, title }) {
  await page.goto(base + "/#home");
  const buffer = await plainPhoto(
    ["#789abc", "#84b986", "#df9846", "#a2bcc4"][index],
  );
  await page
    .locator(".photo-panel input[type=file]")
    .setInputFiles({ name: "photo.jpg", mimeType: "image/jpeg", buffer });
  await page.locator(".upload img").waitFor();
  const values = page.locator(".levels .value-input");
  await values.nth(0).fill("");
  await values.nth(1).fill("");
  await values.nth(2).fill("杭州");
  const last = (await values.count()) - 1;
  await page.locator(".levels .level-input").nth(last).fill(label);
  await values.nth(last).fill(secret);
  await button(page, "保存照片").click();
  const dialog = page.locator("dialog.save-dialog");
  await dialog.getByLabel("可见范围").selectOption(visible ? "1" : "0");
  await dialog.getByLabel("照片标题").fill(title);
  await dialog.getByLabel(/拥有图片使用权/).check();
  await button(dialog, visible ? "确认公开照片" : "确认保存到我的照片").click();
  await button(dialog, "完成并查看照片").click();
  await page.locator(".challenge h1").filter({ hasText: title }).waitFor();
  const id = new URL(page.url()).hash.slice("#photo/".length);
  assert.match(id, /^[a-f0-9-]{36}$/);
  return { id, title };
}

async function prepareChallenge(page, models) {
  const fields = page.locator(".models .model");
  for (const [i, name] of models.entries()) {
    if (i) await button(page, "添加对比模型").click();
    await fields.nth(i).getByLabel("模型服务").selectOption("ollama");
    await fields.nth(i).getByLabel("模型", { exact: true }).selectOption(name);
  }
}

async function run(page, models) {
  await prepareChallenge(page, models);
  await page.locator(".consent > label input[type=checkbox]").check();
  await button(page, "开始挑战").click();
  const result = page.locator(".challenge-run").nth(models.length - 1);
  await result.or(page.getByRole("alert")).first().waitFor();
  assert.deepEqual(await page.getByRole("alert").allTextContents(), []);
  await result.waitFor();
  await page
    .locator(".run-receipt")
    .getByText(/已记录首次结果/)
    .first()
    .waitFor();
  assert.equal(await page.locator(".challenge-run").count(), models.length);
}

// Second attempt for the same model: the repeat checkbox turns the cached
// "view existing result" path into a billable retry and then a new attempt
// record. The ranking must immediately use the per-account mean (50 and 0 => 25).
async function runAgain(page, models) {
  await prepareChallenge(page, models);
  await page.locator(".repeat-choices").waitFor();
  await page.locator(".repeat-choices input[type=checkbox]").check();
  await page.locator(".consent > label input[type=checkbox]").check();
  await button(page, "确认再次调用").click();
  const result = page.locator(".challenge-run").nth(models.length - 1);
  await result.or(page.getByRole("alert")).first().waitFor();
  assert.deepEqual(await page.getByRole("alert").allTextContents(), []);
  await page
    .locator(".run-receipt")
    .getByText(/已记录第 2 次结果，按个人均分计入/)
    .first()
    .waitFor();
}

async function detailOf(page, id) {
  return page.evaluate(async (id) => {
    const r = await fetch(`/api/photos/${id}`);
    const text = await r.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {}
    return { status: r.status, body, text };
  }, id);
}

async function checkLayout(page, width) {
  await page.setViewportSize({ width, height: 850 });
  const clipped = await page.evaluate(() =>
    [
      document.documentElement,
      ...document.querySelectorAll(
        ".rank-entry,.rank-list,.rank-compare,.owner-panel,.vault-panel,.table-wrap,dialog[open],.challenge,.comparison-picks",
      ),
    ]
      .filter((item) => item.scrollWidth > item.clientWidth + 1)
      .map((item) => [item.className, item.clientWidth, item.scrollWidth]),
  );
  assert.deepEqual(
    clipped,
    [],
    `Horizontal overflow at ${width}px: ${JSON.stringify(clipped)}`,
  );
}

test(
  "自动排行：公开照片自动计分、重试即时更新、隐私退出与跨设备答案",
  { timeout: 180_000 },
  async (t) => {
    // Use the compiled application with in-memory SQLite, not the user's site or data directory.
    assert.ok(process.env.NODE_TEST_CONTEXT, "Run via node --test");
    process.env.DETECTIVE_TEST_DIR = "";
    process.env.NODE_ENV = "test";
    const providerRequests = [];
    let alphaChatCalls = 0;
    process.env.OLLAMA_BASE_URL = await listen(t, async (req, res) => {
      if (req.method === "GET" && req.url === "/api/tags") {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ models: [] }));
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      providerRequests.push(body);
      const candidate = (value, confidence) => ({
        address: [{ label: "city", value }],
        confidence,
        reasoning: "合成模型推测",
      });
      // First alpha attempt favours 杭州 (score 50); the retry is reversed
      // (primary 0). Per-account mean then becomes (50 + 0) / 2 = 25.
      let guesses = ["上海", "杭州"];
      if (body.model === alpha) {
        guesses = alphaChatCalls++ === 0 ? ["杭州", "上海"] : ["上海", "杭州"];
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          message: {
            content: JSON.stringify({
              candidates: [
                candidate(guesses[0], 0.81),
                candidate(guesses[1], 0.55),
              ],
            }),
          },
        }),
      );
    });
    const { app } = await import("../dist-server/app.js");
    const { db } = await import("../dist-server/community.js");
    assert.ok(db.memory);
    t.after(() => db.close());

    const browser = await chromium.launch({
      channel: process.env.BROWSER_CHANNEL || "chrome",
      headless: true,
    });
    t.after(() => browser.close());
    const issues = [];
    const apiCalls = [];
    const answerUploads = [];
    const base = await listen(t, (req, res) => app(req, res));

    async function session() {
      const context = await browser.newContext({
        viewport: { width: 1280, height: 950 },
      });
      await context.route("**/*", (route) => {
        const url = new URL(route.request().url());
        if (url.origin === base) return route.continue();
        issues.push("Unexpected external request: " + url.href);
        return route.abort();
      });
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      page.on("pageerror", (e) => {
        issues.push(e.message);
        t.diagnostic(e.message);
      });
      page.on("response", (r) => {
        if (r.status() >= 400) {
          const problem = `${r.status()} ${new URL(r.url()).pathname}`;
          issues.push(problem);
          t.diagnostic(problem);
        }
      });
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.origin !== base) return;
        apiCalls.push(url.pathname + url.search);
        const data = request.postData() || "";
        if (url.pathname === "/api/photos" && data.includes('name="answer"'))
          answerUploads.push(data);
      });
      await page.goto(base + "/#home");
      return page;
    }

    const owner = await session();
    const player = await session();
    const admin = await session();
    await register(owner, "答案上传者");
    await register(player, "挑战访客");
    await register(admin, "审核管理员");
    db.prepare("UPDATE users SET admin=1 WHERE name=?").run("审核管理员");
    await admin.reload({ waitUntil: "networkidle" });

    // ------------------------------------------------------------------
    // 1. 公开照片上传后自动进入公开排行（无需任何评分授权开关）。
    // ------------------------------------------------------------------
    const a = await upload(owner, base, {
      index: 0,
      visible: true,
      title: "公开线索甲",
    });
    await owner.locator(".vault-panel").waitFor();
    await owner.locator(".location-comparison").waitFor();
    assert.match(await owner.locator(".vault-panel").innerText(), /上传者答案/);
    assert.match(await owner.locator(".vault-panel").innerText(), new RegExp(secret));
    assert.equal(await owner.getByRole("button", { name: /授权评分/ }).count(), 0);
    assert.equal(await owner.getByText(/暂无已授权的准确率数据/).count(), 0);
    assert.equal(await owner.getByRole("button", { name: /排行设置|撤回授权/ }).count(), 0);

    await owner.goto(base + "/#rankings");
    await owner.getByText("暂无准确率数据").first().waitFor();
    assert.equal(await owner.locator(".rank-entry").count(), 0);
    assert.match(await owner.locator(".rankings-page").innerText().catch(() => owner.locator("body").innerText()), /公开一张照片并完成挑战/);
    await owner.goto(base + "/#photo/" + a.id);
    await owner.locator(".challenge h1").filter({ hasText: a.title }).waitFor();

    // 第一次挑战：首选命中城市，50 分，排行榜立即可见。
    await run(owner, [alpha]);
    await owner.locator(".my-score-summary").first().waitFor();
    assert.match(
      await owner.locator(".my-score-summary").first().innerText(),
      /首选准确率\s*50%/,
    );
    assert.match(await owner.locator(".my-scores-summary").innerText(), /我的自动评分摘要/);
    assert.match(await owner.locator(".photo-means").last().innerText(), /本图自动评分（全部账号等权）/);

    await owner.goto(base + "/#rankings");
    await row(owner, alpha).waitFor();
    assert.equal((await row(owner, alpha).locator(".rank-measure b").innerText()).trim(), "50%");
    assert.match(await owner.locator("body").innerText(), /所有公开照片的挑战自动计入/);
    await checkLayout(owner, 390);
    await checkLayout(owner, 1280);

    // 非上传者（普通登录用户）看不到答案；管理员也看不到答案。
    await player.goto(base + "/#photo/" + a.id);
    await player.locator(".challenge h1").filter({ hasText: a.title }).waitFor();
    assert.equal(await player.locator(".vault-panel").count(), 0);
    assert.equal((await player.locator("body").innerText()).includes(secret), false);
    const pd = await detailOf(player, a.id);
    assert.equal(pd.status, 200);
    assert.equal(pd.body.answer, undefined);
    assert.equal(pd.body.vault, undefined);

    await admin.goto(base + "/#photo/" + a.id);
    await admin.locator(".challenge h1").filter({ hasText: a.title }).waitFor();
    assert.equal(await admin.locator(".vault-panel").count(), 0);
    assert.equal((await admin.locator("body").innerText()).includes(secret), false);
    const ad = await detailOf(admin, a.id);
    assert.equal(ad.status, 200);
    assert.equal(ad.body.answer, undefined);

    // 第二次尝试为反序候选：首选 0 分，个人均分 (50+0)/2 = 25 → 排行即时 25%。
    await owner.goto(base + "/#photo/" + a.id);
    await owner.locator(".challenge h1").filter({ hasText: a.title }).waitFor();
    await runAgain(owner, [alpha]);
    assert.match(
      await owner.locator(".my-score-summary").first().innerText(),
      /首选准确率\s*25%/,
    );
    await owner.goto(base + "/#rankings");
    await row(owner, alpha).waitFor();
    assert.equal((await row(owner, alpha).locator(".rank-measure b").innerText()).trim(), "25%");

    // 2. 转为私密：立即从公开排行消失；再公开：自动回到排行（无需重跑）。
    await owner.goto(base + "/#photo/" + a.id);
    await owner.locator(".challenge h1").filter({ hasText: a.title }).waitFor();
    await button(owner, "转为私密").click();
    await button(owner, "确认转为私密").click();
    await owner.locator(".challenge p").filter({ hasText: "私密照片" }).first().waitFor();
    await owner.goto(base + "/#rankings");
    await owner.getByText("暂无准确率数据").first().waitFor();
    assert.equal(await owner.locator(".rank-entry").count(), 0);

    await owner.goto(base + "/#photo/" + a.id);
    await owner.locator(".challenge h1").filter({ hasText: a.title }).waitFor();
    await button(owner, "公开照片").click();
    await button(owner, "确认公开").click();
    await owner.locator(".challenge p").filter({ hasText: "公开挑战" }).first().waitFor();
    await owner.goto(base + "/#rankings");
    await row(owner, alpha).waitFor();
    assert.equal((await row(owner, alpha).locator(".rank-measure b").innerText()).trim(), "25%");

    // ------------------------------------------------------------------
    // 2b. 照片标题：上传者连续修改后列表与详情即时刷新，管理员也可修改。
    // ------------------------------------------------------------------
    await owner.goto(base + "/#gallery");
    const firstCard = owner.locator(".photo-card").filter({ hasText: a.title });
    await firstCard.waitFor();
    await button(firstCard, "修改标题").click();
    let titleDialog = owner.locator("dialog[open]");
    await titleDialog.getByLabel("新的照片标题").fill("公开线索甲·第一次改名");
    await button(titleDialog, "保存标题").click();
    await owner
      .locator(".photo-card > a strong")
      .filter({ hasText: "公开线索甲·第一次改名" })
      .waitFor();
    assert.equal(
      (await owner.locator(".photo-card > a strong").allInnerTexts()).filter(
        (text) => text === a.title,
      ).length,
      0,
    );

    // 回归点：第一次修改之后再次点“修改标题”，仍可继续修改。
    const renamedCard = owner
      .locator(".photo-card")
      .filter({ hasText: "公开线索甲·第一次改名" });
    await button(renamedCard, "修改标题").click();
    titleDialog = owner.locator("dialog[open]");
    await titleDialog.getByLabel("新的照片标题").fill("公开线索甲·第二次改名");
    await button(titleDialog, "保存标题").click();
    await owner
      .locator(".photo-card > a strong")
      .filter({ hasText: "公开线索甲·第二次改名" })
      .waitFor();
    assert.equal(
      (await owner.locator(".photo-card > a strong").allInnerTexts()).filter(
        (text) => text === "公开线索甲·第一次改名",
      ).length,
      0,
    );
    await owner.reload();
    await owner
      .locator(".photo-card > a strong")
      .filter({ hasText: "公开线索甲·第二次改名" })
      .waitFor();
    await owner.goto(base + "/#photo/" + a.id);
    await owner.locator(".challenge h1").filter({ hasText: "公开线索甲·第二次改名" }).waitFor();

    // 非上传者看不到修改按钮；管理员可以修改别人的照片标题。
    await player.goto(base + "/#photo/" + a.id);
    await player.reload();
    await player.locator(".challenge h1").filter({ hasText: "公开线索甲·第二次改名" }).waitFor();
    assert.equal(await button(player, "修改标题").count(), 0);
    await admin.goto(base + "/#photo/" + a.id);
    await admin.reload();
    await admin.locator(".challenge h1").filter({ hasText: "公开线索甲·第二次改名" }).waitFor();
    await button(admin, "修改标题").click();
    titleDialog = admin.locator("dialog[open]");
    await titleDialog.getByLabel("新的照片标题").fill("管理员改后的线索");
    await button(titleDialog, "保存标题").click();
    await admin.locator(".challenge h1").filter({ hasText: "管理员改后的线索" }).waitFor();
    await owner.goto(base + "/#photo/" + a.id);
    await owner.reload();
    await owner.locator(".challenge h1").filter({ hasText: "管理员改后的线索" }).waitFor();
    a.title = "管理员改后的线索";

    // 3. 删除：公开排行立即消失，照片也不可访问。
    await owner.goto(base + "/#photo/" + a.id);
    await owner.locator(".challenge h1").filter({ hasText: a.title }).waitFor();
    await button(owner, "删除").click();
    await button(owner, "确认删除").click();
    await owner.waitForFunction(() => location.hash === "#gallery");
    await owner.goto(base + "/#rankings");
    await owner.getByText("暂无准确率数据").first().waitFor();
    assert.equal(await owner.locator(".rank-entry").count(), 0);
    const gone = await detailOf(owner, a.id);
    assert.equal(gone.status, 404);

    // ------------------------------------------------------------------
    // 4. 旧版加密答案的恢复兜底仍然存在：旧 proof 照片可凭恢复密钥升级。
    // ------------------------------------------------------------------
    const legacyParts = [
      { label: "城市", value: "杭州" },
      { label: legacyLabel, value: legacySecret },
    ];
    const legacy = await makeLegacyProof(legacyParts);
    const buffer = await plainPhoto("#c0b0d0");
    const created = await owner.evaluate(
      async ({ proof, buffer }) => {
        const bytes = Uint8Array.from(atob(buffer), (c) => c.charCodeAt(0));
        const fd = new FormData();
        fd.append("proof", proof);
        fd.append("title", "旧版加密照片");
        fd.append("visible", "1");
        fd.append(
          "image",
          new File([bytes], "legacy.jpg", { type: "image/jpeg" }),
        );
        const r = await fetch("/api/photos", {
          method: "POST",
          headers: { "X-Photo-Consent": "store", "X-Detective": "web" },
          body: fd,
        });
        return { status: r.status, text: await r.text() };
      },
      { proof: legacy.proof, buffer: buffer.toString("base64") },
    );
    assert.equal(created.status, 201, created.text);
    const legacyId = JSON.parse(created.text).id;

    await owner.goto(base + "/#photo/" + legacyId);
    await owner.locator(".challenge h1").filter({ hasText: "旧版加密照片" }).waitFor();
    await owner.locator(".recovery-upload").waitFor();
    assert.equal(await owner.locator(".recovery-upload input[type=file]").count(), 1);
    assert.equal(await owner.locator(".recovery-key").count(), 1);
    assert.equal(await button(owner, "恢复旧版答案").isDisabled(), true);
    assert.equal(await owner.locator(".location-comparison").count(), 0);
    assert.match(await owner.locator(".vault-panel").innerText(), /这是旧版加密保存的答案/);

    const recovery = JSON.stringify({
      application: "名侦探AI",
      version: 1,
      photoId: legacyId,
      key: legacy.keyHex,
    });
    await owner.locator(".recovery-upload input[type=file]").setInputFiles({
      name: "recovery.json",
      mimeType: "application/json",
      buffer: Buffer.from(recovery),
    });
    await owner.locator(".location-comparison").waitFor();
    await owner.getByText(legacySecret).first().waitFor();
    assert.equal(await owner.locator(".recovery-upload").count(), 0);
    assert.equal(
      db.prepare("SELECT proof FROM photos WHERE id=?").get(legacyId).proof,
      '{"version":2}',
    );
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM photo_answers WHERE photo=?").get(legacyId).n,
      1,
    );

    // The same recovery fallback also accepts a bare 64-hex key pasted into
    // the .recovery-key field (no recovery file needed).
    const legacy2 = await makeLegacyProof(legacyParts);
    const buffer2 = await plainPhoto("#b0c0d0");
    const created2 = await owner.evaluate(
      async ({ proof, buffer }) => {
        const bytes = Uint8Array.from(atob(buffer), (c) => c.charCodeAt(0));
        const fd = new FormData();
        fd.append("proof", proof);
        fd.append("title", "旧版加密照片二");
        fd.append("visible", "1");
        fd.append(
          "image",
          new File([bytes], "legacy2.jpg", { type: "image/jpeg" }),
        );
        const r = await fetch("/api/photos", {
          method: "POST",
          headers: { "X-Photo-Consent": "store", "X-Detective": "web" },
          body: fd,
        });
        return { status: r.status, text: await r.text() };
      },
      { proof: legacy2.proof, buffer: buffer2.toString("base64") },
    );
    assert.equal(created2.status, 201, created2.text);
    const legacyId2 = JSON.parse(created2.text).id;
    await owner.goto(base + "/#photo/" + legacyId2);
    await owner.locator(".recovery-upload").waitFor();
    await owner.locator(".recovery-key").fill(legacy2.keyHex);
    assert.equal(await button(owner, "恢复旧版答案").isDisabled(), false);
    await button(owner, "恢复旧版答案").click();
    await owner.locator(".location-comparison").waitFor();
    await owner.getByText(legacySecret).first().waitFor();
    assert.equal(await owner.locator(".recovery-upload").count(), 0);
    assert.equal(
      db.prepare("SELECT proof FROM photos WHERE id=?").get(legacyId2).proof,
      '{"version":2}',
    );

    // ------------------------------------------------------------------
    // 5. 全新浏览器/设备登录后，账号主人仍能看到私密照片的答案。
    // ------------------------------------------------------------------
    const priv = await upload(owner, base, {
      index: 2,
      visible: false,
      title: "私密照片乙",
    });
    await owner.locator(".location-comparison").waitFor();

    const fresh = await session();
    await fresh.goto(base + "/#photo/" + priv.id);
    await fresh.getByText("照片已删除或仅上传者可见").first().waitFor();
    assert.equal((await fresh.locator("body").innerText()).includes(secret), false);

    await fresh.goto(base + "/#home");
    await login(fresh, "答案上传者");
    await fresh.goto(base + "/#photo/" + priv.id);
    await fresh.locator(".challenge h1").filter({ hasText: priv.title }).waitFor();
    await fresh.locator(".vault-panel").waitFor();
    await fresh.locator(".location-comparison").waitFor();
    assert.match(await fresh.locator(".vault-panel").innerText(), new RegExp(secret));
    assert.match(await fresh.locator(".vault-panel").innerText(), /上传者答案/);
    const fd = await detailOf(fresh, priv.id);
    assert.equal(fd.status, 200);
    assert.ok(fd.body.answer);
    assert.ok(fd.body.answer.parts.some((p) => p.value === "杭州"));
    assert.ok(fd.body.answer.parts.some((p) => p.value === secret));

    // ------------------------------------------------------------------
    // No old opt-in/授权 endpoints or texts are used anywhere.
    // ------------------------------------------------------------------
    assert.equal(await owner.getByText(/授权评分|我的本机评分|排行设置/).count(), 0);
    assert.ok(
      !apiCalls.some((path) =>
        /accuracy-sharing|ranking-sharing|own-timing|publish-scores|rank-consent/.test(
          path,
        ),
      ),
      "不应再调用旧的评分授权接口",
    );
    assert.ok(answerUploads.length >= 1, "上传应以 answer 字段直接提交答案");
    assert.ok(!JSON.stringify(providerRequests).includes(secret), "答案不能发给模型服务");
    // The two deliberately probed 404s are the deleted photo and the private
    // photo seen before login; every other response must succeed.
    const expectedNotFound = new Set([
      `404 /api/photos/${a.id}`,
      `404 /api/photos/${priv.id}`,
    ]);
    assert.deepEqual(
      issues.filter((item) => !expectedNotFound.has(item)),
      [],
    );
  },
);
