import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import sharp from "sharp";

import { app } from "../server/app.ts";

type Recorded = { path: string; body: Record<string, unknown> };

async function listen(server: http.Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

const candidateText = JSON.stringify({
  candidates: [
    {
      address: [{ label: "country", value: "中国 (China)" }],
      confidence: 0.6,
      gps: { lat: 30.25, lng: 120.19 },
      reasoning: "测试用候选地点。",
    },
  ],
});
const chatOk = { choices: [{ message: { content: candidateText } }] };

test(
  "thinking=highest resolves and sends the highest declared level, and is validated",
  { timeout: 30_000 },
  async (t) => {
    const requests: Recorded[] = [];
    const mock = http.createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        // recorded for assertions
      }
      const path = request.url ?? "";
      requests.push({ path, body });
      if (path.endsWith("/models")) {
        response.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            data: [
              { id: "relay-capable", supported_reasoning_efforts: ["low", "high"] },
              { id: "relay-off", reasoning: false },
              { id: "gpt-5.4" },
              { id: "mystery-model" },
            ],
          }),
        );
        return;
      }
      if (path.endsWith("/chat/completions")) {
        response.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify(chatOk),
        );
        return;
      }
      response.writeHead(404).end("{}");
    });

    const oldEnv = {
      base: process.env.COMPATIBLE_BASE_URL,
      key: process.env.COMPATIBLE_API_KEY,
      zhipuBase: process.env.ZHIPU_BASE_URL,
      zhipuKey: process.env.ZHIPU_API_KEY,
    };
    process.env.COMPATIBLE_BASE_URL = "";
    process.env.COMPATIBLE_API_KEY = "site-key-sentinel";
    const upstream = await listen(mock);
    process.env.ZHIPU_BASE_URL = upstream;
    process.env.ZHIPU_API_KEY = "zhipu-test-key";
    const server = http.createServer(app);
    t.after(() => {
      server.close();
      server.closeAllConnections();
      mock.close();
      mock.closeAllConnections();
      if (oldEnv.base === undefined) delete process.env.COMPATIBLE_BASE_URL;
      else process.env.COMPATIBLE_BASE_URL = oldEnv.base;
      if (oldEnv.key === undefined) delete process.env.COMPATIBLE_API_KEY;
      else process.env.COMPATIBLE_API_KEY = oldEnv.key;
      if (oldEnv.zhipuBase === undefined) delete process.env.ZHIPU_BASE_URL;
      else process.env.ZHIPU_BASE_URL = oldEnv.zhipuBase;
      if (oldEnv.zhipuKey === undefined) delete process.env.ZHIPU_API_KEY;
      else process.env.ZHIPU_API_KEY = oldEnv.zhipuKey;
    });
    const origin = await listen(server);

    const registered = await fetch(origin + "/api/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Detective": "web" },
      body: JSON.stringify({
        name: "思考档位选项测试",
        password: "temporary-password",
      }),
    });
    assert.equal(registered.status, 200);
    const cookie = registered.headers.get("set-cookie")!.split(";")[0];
    const baseHeaders = {
      cookie,
      "X-Detective": "web",
      "X-Provider-Base-URL": upstream,
      "X-Provider-Key": "relay-user-key",
      "X-Relay-Protocol": "chat",
    };

    let response = await fetch(origin + "/api/models/catalog", {
      method: "POST",
      headers: {
        ...baseHeaders,
        "Content-Type": "application/json",
        "X-Model-Consent": "catalog",
      },
      body: JSON.stringify({ provider: "compatible" }),
    });
    assert.equal(response.status, 200);
    const directory = (await response.json()) as {
      models: string[];
      capabilities?: Record<string, unknown>;
    };
    assert(directory.models.includes("relay-capable"));
    assert.deepEqual(directory.capabilities?.["relay-capable"], {
      efforts: ["low", "high"],
    });
    assert.deepEqual(directory.capabilities?.["relay-off"], { reasoning: false });
    requests.length = 0;

    // /api/models/check with thinking=highest sends the resolved highest
    // fields even though it has no photo, and returns the thinking metadata.
    const check = (body: Record<string, unknown>) =>
      fetch(origin + "/api/models/check", {
        method: "POST",
        headers: {
          ...baseHeaders,
          "Content-Type": "application/json",
          "X-Model-Consent": "check",
        },
        body: JSON.stringify(body),
      });
    response = await check({
      provider: "compatible",
      model: "relay-capable",
      thinking: "highest",
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      thinkingSetting: "high",
      resolvedThinkingSetting: "high",
      thinkingSource: "declared",
      thinkingChoice: "highest",
      thinkingVerified: false,
    });
    assert.equal(requests.length, 1);
    assert.equal(requests.at(-1)!.body.reasoning_effort, "high");
    // A check reply still has to leave room for reasoning tokens: the
    // preflight-only 16-token cap must not be combined with highest.
    assert.equal("max_tokens" in requests.at(-1)!.body, false);
    assert.equal("max_completion_tokens" in requests.at(-1)!.body, false);

    // The omitted-thinking check stays exactly as before: no thinking fields.
    response = await check({ provider: "compatible", model: "relay-capable" });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {});
    assert.equal("reasoning_effort" in requests.at(-1)!.body, false);
    assert.equal("thinking" in requests.at(-1)!.body, false);

    // A model without a declared or built-in top level cannot use highest.
    const beforeUnsupportedCheck = requests.length;
    response = await check({
      provider: "compatible",
      model: "relay-off",
      thinking: "highest",
    });
    assert.equal(response.status, 400);
    assert.match(await response.text(), /最高思考档位/u);
    assert.equal(requests.length, beforeUnsupportedCheck);
    const magpieRequestsBefore = requests.length;
    response = await check({
      provider: "magpie",
      model: "workbuddy-ai/deepseek-v4.1-flash",
      thinking: "highest",
    });
    assert.equal(response.status, 400);
    assert.equal(requests.length, magpieRequestsBefore);
    requests.length = 0;

    const image = await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 90, g: 110, b: 120 } },
    })
      .jpeg()
      .toBuffer();
    const analyze = (model: string, thinking?: string) => {
      const form = new FormData();
      form.append("provider", "compatible");
      form.append("model", model);
      if (thinking !== undefined) form.append("thinking", thinking);
      form.append("image", new Blob([image], { type: "image/jpeg" }), "photo.jpg");
      return fetch(origin + "/api/analyze", {
        method: "POST",
        headers: { ...baseHeaders, "X-Photo-Consent": "confirmed" },
        body: form,
      });
    };

    // Omitted: unchanged automatic policy (highest declared effort).
    response = await analyze("relay-capable");
    assert.equal(response.status, 200);
    const auto = (await response.json()) as Record<string, unknown>;
    assert.equal(auto.thinkingSetting, "high");
    assert.equal(auto.resolvedThinkingSetting, "high");
    assert.equal(auto.thinkingVerified, false);
    assert.equal(auto.thinkingChoice, "auto");
    assert.equal(auto.thinkingSource, "declared");
    assert.equal(requests.length, 1);
    assert.equal(requests.at(-1)!.body.reasoning_effort, "high");

    // Explicit highest: same declared-capability resolution reaches the request.
    response = await analyze("relay-capable", "highest");
    assert.equal(response.status, 200);
    const explicit = (await response.json()) as Record<string, unknown>;
    assert.equal(explicit.thinkingSetting, "high");
    assert.equal(explicit.thinkingChoice, "highest");
    assert.equal(explicit.thinkingSource, "declared");
    assert.equal(requests.length, 2);
    assert.equal(requests.at(-1)!.body.reasoning_effort, "high");

    // The highest declared effort cannot exceed the declaration for this protocol.
    response = await analyze("relay-capable", "max");
    assert.equal(response.status, 400);
    assert.match(await response.text(), /没有声明思考档位 max/u);
    assert.equal(requests.length, 2);

    // No declaration: the built-in highest policy still applies.
    response = await analyze("gpt-5.4", "highest");
    assert.equal(response.status, 200);
    const builtin = (await response.json()) as Record<string, unknown>;
    assert.equal(builtin.thinkingSetting, "xhigh");
    assert.equal(builtin.resolvedThinkingSetting, "xhigh");
    assert.equal(builtin.thinkingVerified, false);
    assert.equal(builtin.thinkingSource, "builtin");
    assert.equal(builtin.thinkingChoice, "highest");
    assert.equal(requests.at(-1)!.body.reasoning_effort, "xhigh");

    // The built-in path also needs a real reasoning budget on /check.
    response = await check({
      provider: "compatible",
      model: "gpt-5.4",
      thinking: "highest",
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).thinkingVerified, false);
    assert.equal(requests.at(-1)!.body.reasoning_effort, "xhigh");
    assert.equal("max_tokens" in requests.at(-1)!.body, false);
    assert.equal("max_completion_tokens" in requests.at(-1)!.body, false);

    // A non-compatible Chat adapter forwards the `thinking` object field too.
    const zhipuForm = new FormData();
    zhipuForm.append("provider", "zhipu");
    zhipuForm.append("model", "glm-5v-turbo");
    zhipuForm.append("thinking", "highest");
    zhipuForm.append("image", new Blob([image], { type: "image/jpeg" }), "photo.jpg");
    response = await fetch(origin + "/api/analyze", {
      method: "POST",
      headers: { cookie, "X-Detective": "web", "X-Photo-Consent": "confirmed" },
      body: zhipuForm,
    });
    assert.equal(response.status, 200);
    const zhipu = (await response.json()) as Record<string, unknown>;
    assert.equal(zhipu.thinkingSetting, "enabled");
    assert.equal(zhipu.thinkingSource, "builtin");
    assert.equal(zhipu.thinkingChoice, "highest");
    assert.deepEqual(requests.at(-1)!.body.thinking, { type: "enabled" });

    // No declaration and no built-in rule: explicit highest is rejected, not
    // turned into a silent no-op request.
    const beforeDefault = requests.length;
    response = await analyze("mystery-model", "highest");
    assert.equal(response.status, 400);
    assert.match(await response.text(), /最高思考档位/u);
    assert.equal(requests.length, beforeDefault);

    // Declared unsupported: explicit highest is rejected before an upstream call.
    response = await analyze("relay-off", "highest");
    assert.equal(response.status, 400);
    assert.match(await response.text(), /最高思考档位/u);
    assert.equal(requests.length, beforeDefault);

    // Auto on that same model keeps the existing non-fabricating default.
    response = await analyze("relay-off");
    assert.equal(response.status, 200);
    const unsupported = (await response.json()) as Record<string, unknown>;
    assert.equal(unsupported.thinkingSetting, "default");
    assert.equal(unsupported.thinkingSource, "unsupported");
    assert.equal(unsupported.thinkingChoice, "auto");
    assert.equal("reasoning_effort" in requests.at(-1)!.body, false);

    // Saved challenge path shares the same handler and persists thinkingSetting.
    const photoForm = new FormData();
    photoForm.append("title", "思考档位挑战照片");
    photoForm.append("visible", "0");
    photoForm.append("image", new Blob([image], { type: "image/jpeg" }), "challenge.jpg");
    photoForm.append(
      "proof",
      JSON.stringify({
        version: 1,
        nonce: "0123456789abcdef01234567",
        ciphertext: Buffer.from("saved-photo-challenge-proof-0001").toString("base64"),
      }),
    );
    response = await fetch(origin + "/api/photos", {
      method: "POST",
      headers: { cookie, "X-Detective": "web", "X-Photo-Consent": "store" },
      body: photoForm,
    });
    assert.equal(response.status, 201);
    const photo = (await response.json()) as { id: string };

    const savedBefore = requests.length;
    const savedForm = new FormData();
    savedForm.append("provider", "compatible");
    savedForm.append("model", "relay-capable");
    savedForm.append("thinking", "highest");
    response = await fetch(origin + "/api/photos/" + photo.id + "/analyze", {
      method: "POST",
      headers: { ...baseHeaders, "X-Photo-Consent": "confirmed" },
      body: savedForm,
    });
    assert.equal(response.status, 200);
    const savedFirst = (await response.json()) as Record<string, unknown>;
    assert.equal(savedFirst.thinkingSetting, "high");
    assert.equal(savedFirst.resolvedThinkingSetting, "high");
    assert.equal(savedFirst.thinkingVerified, false);
    assert.equal(savedFirst.thinkingChoice, "highest");
    assert.equal(savedFirst.thinkingSource, "declared");
    assert.equal(savedFirst.recorded, true);
    assert.equal(requests.length, savedBefore + 1);
    assert.equal(requests.at(-1)!.body.reasoning_effort, "high");

    // Repeating without another paid call returns the saved setting.
    response = await fetch(origin + "/api/photos/" + photo.id + "/analyze", {
      method: "POST",
      headers: { ...baseHeaders, "X-Photo-Consent": "confirmed" },
      body: savedForm,
    });
    assert.equal(response.status, 200);
    const savedAgain = (await response.json()) as Record<string, unknown>;
    assert.equal(savedAgain.thinkingSetting, "high");
    assert.equal(savedAgain.recorded, false);
    assert.equal(requests.length, savedBefore + 1);
  },
);
