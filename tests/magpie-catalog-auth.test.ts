import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";

import { app } from "../server/app.ts";

// Loopback-only regression coverage for Magpie's protocol-agnostic catalogue.
// No real gateway, credential or model inference is involved: every upstream
// request goes to the mock HTTP server created by this test.

type Seen = {
  method: string;
  path: string;
  model: string | null;
  auth: "magpie" | "compatible" | "none" | "other";
};

async function listen(server: http.Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

const directory = {
  object: "list",
  data: [
    {
      id: "jvs-free/gpt-6.1-sol",
      object: "model",
      reasoning: true,
      reasoning_levels: ["low", "high"],
      native_endpoints: ["/v1/responses"],
    },
    {
      id: "12zx/gpt-6.1-sol",
      object: "model",
      reasoning: true,
      reasoning_levels: ["low", "high"],
      native_endpoints: ["/v1/chat/completions", "/v1/responses"],
    },
    {
      id: "12zx-0-06/gpt-6.1-sol",
      object: "model",
      reasoning: true,
      reasoning_levels: ["low", "high"],
      native_endpoints: ["/v1/chat/completions"],
    },
  ],
};

test(
  "Magpie catalogue grants both protocol keys while a compatible relay stays per-protocol",
  { timeout: 30_000 },
  async (t) => {
    // Synthetic loopback-only credentials. Real environment keys are never read
    // into assertions and never sent to the mock.
    const magpieKey = "sk-loopback-magpie-" + randomUUID();
    const magpieKeyReverse = "sk-loopback-magpie-" + randomUUID();
    const compatibleKey = "sk-loopback-compatible-" + randomUUID();
    const compatibleKeyReverse = "sk-loopback-compatible-" + randomUUID();
    const magpieKeys = [magpieKey, magpieKeyReverse];
    const compatibleKeys = [compatibleKey, compatibleKeyReverse];

    const requests: Seen[] = [];
    const mock = http.createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> = {};
      if (raw) {
        try {
          body = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          // Keep the recorded request with no model so assertions can still run.
        }
      }
      const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
      const bearer = request.headers.authorization;
      const auth: Seen["auth"] =
        bearer === undefined
          ? "none"
          : magpieKeys.some((key) => bearer === "Bearer " + key)
            ? "magpie"
            : compatibleKeys.some((key) => bearer === "Bearer " + key)
              ? "compatible"
              : "other";
      requests.push({
        method: request.method ?? "",
        path,
        model: typeof body.model === "string" ? body.model : null,
        auth,
      });
      if (request.method === "GET" && path === "/v1/models") {
        response
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify(directory));
        return;
      }
      if (request.method === "POST" && path === "/v1/chat/completions") {
        response
          .writeHead(200, { "Content-Type": "application/json" })
          .end(
            JSON.stringify({
              choices: [{ message: { role: "assistant", content: "OK" } }],
            }),
          );
        return;
      }
      if (request.method === "POST" && path === "/v1/responses") {
        response
          .writeHead(200, { "Content-Type": "application/json" })
          .end(
            JSON.stringify({
              object: "response",
              status: "completed",
              output: [
                {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: "OK" }],
                },
              ],
            }),
          );
        return;
      }
      response.writeHead(404, { "Content-Type": "application/json" }).end("{}");
    });

    const oldEnv = {
      base: process.env.MAGPIE_BASE_URL,
      key: process.env.MAGPIE_API_KEY,
    };
    const upstream = await listen(mock);
    // Both the built-in Magpie gateway and the custom compatible relay point
    // exclusively at the loopback mock.
    process.env.MAGPIE_BASE_URL = upstream + "/v1";
    delete process.env.MAGPIE_API_KEY;

    const server = http.createServer(app);
    t.after(() => {
      server.close();
      server.closeAllConnections();
      mock.close();
      mock.closeAllConnections();
      if (oldEnv.base === undefined) delete process.env.MAGPIE_BASE_URL;
      else process.env.MAGPIE_BASE_URL = oldEnv.base;
      if (oldEnv.key === undefined) delete process.env.MAGPIE_API_KEY;
      else process.env.MAGPIE_API_KEY = oldEnv.key;
    });
    const origin = await listen(server);

    const registered = await fetch(origin + "/api/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Detective": "web" },
      body: JSON.stringify({
        name: "mca-" + randomUUID().slice(0, 12),
        password: "temporary-password",
      }),
    });
    assert.equal(registered.status, 200);
    const cookie = registered.headers.get("set-cookie")!.split(";")[0];

    const providerHeaders = (provider: "magpie" | "compatible", key: string) => ({
      cookie,
      "X-Detective": "web",
      "Content-Type": "application/json",
      "X-Provider-Key": key,
      ...(provider === "compatible"
        ? { "X-Provider-Base-URL": upstream + "/v1" }
        : {}),
    });
    const catalog = (
      provider: "magpie" | "compatible",
      protocol: "chat" | "responses",
      key: string,
    ) =>
      fetch(origin + "/api/models/catalog", {
        method: "POST",
        headers: {
          ...providerHeaders(provider, key),
          "X-Model-Consent": "catalog",
          "X-Relay-Protocol": protocol,
        },
        body: JSON.stringify({ provider }),
      });
    const check = (
      provider: "magpie" | "compatible",
      protocol: "chat" | "responses",
      key: string,
      model: string,
      thinking?: string,
    ) =>
      fetch(origin + "/api/models/check", {
        method: "POST",
        headers: {
          ...providerHeaders(provider, key),
          "X-Model-Consent": "check",
          "X-Relay-Protocol": protocol,
        },
        body: JSON.stringify(
          thinking === undefined
            ? { provider, model }
            : { provider, model, thinking },
        ),
      });
    const assertNoKeyLeak = (text: string, ...keys: string[]) => {
      for (const key of keys) {
        assert.equal(
          text.includes(key),
          false,
          "response body must not echo an API key",
        );
      }
    };
    const assertRejectedBeforeUpstream = async (
      response: Response,
      ...keys: string[]
    ) => {
      assert.equal(response.status, 400);
      const text = await response.text();
      assertNoKeyLeak(text, ...keys);
      const error = (JSON.parse(text) as { error?: unknown }).error;
      assert.equal(typeof error, "string");
      assert.match(error as string, /请选择列表中的模型/u);
      assert.equal(requests.length, 0, "rejected selection must not reach upstream");
    };

    // ---- Magpie: one Chat-protocol catalogue read. The fixture directory has
    // a Responses-only model, a dual-endpoint model and a Chat-only model, all
    // with identical raw capability data regardless of the calling protocol.
    requests.length = 0;
    let response = await catalog("magpie", "chat", magpieKey);
    assert.equal(response.status, 200);
    let text = await response.text();
    assertNoKeyLeak(text, magpieKey, compatibleKey);
    const listed = JSON.parse(text) as {
      models: string[];
      capabilities?: Record<string, Record<string, unknown>>;
    };
    assert.deepEqual(listed.models, [
      "jvs-free/gpt-6.1-sol",
      "12zx/gpt-6.1-sol",
      "12zx-0-06/gpt-6.1-sol",
    ]);
    assert.deepEqual(listed.capabilities?.["jvs-free/gpt-6.1-sol"], {
      efforts: ["low", "high"],
      reasoning: true,
      nativeEndpoints: ["responses"],
    });
    assert.deepEqual(listed.capabilities?.["12zx/gpt-6.1-sol"], {
      efforts: ["low", "high"],
      reasoning: true,
      nativeEndpoints: ["chat", "responses"],
    });
    assert.deepEqual(requests, [
      { method: "GET", path: "/v1/models", model: null, auth: "magpie" },
    ]);

    // ---- Same listing, client switches to Responses: the Responses-only
    // model is now selectable and the preflight reaches the mock's /responses
    // (not a real model call, and never the /chat/completions endpoint).
    requests.length = 0;
    response = await check(
      "magpie",
      "responses",
      magpieKey,
      "jvs-free/gpt-6.1-sol",
    );
    assert.equal(
      response.status,
      200,
      "a Responses-only Magpie model must stay selectable after a chat catalogue read",
    );
    text = await response.text();
    assertNoKeyLeak(text, magpieKey, compatibleKey);
    assert.deepEqual(JSON.parse(text), {});
    assert.deepEqual(requests, [
      {
        method: "POST",
        path: "/v1/responses",
        model: "jvs-free/gpt-6.1-sol",
        auth: "magpie",
      },
    ]);

    // The same catalogue capabilities were remembered for the other protocol:
    // an explicitly declared thinking level is accepted on the Responses key
    // (it would be a 400 before any upstream request if capabilities were lost).
    requests.length = 0;
    response = await check(
      "magpie",
      "responses",
      magpieKey,
      "jvs-free/gpt-6.1-sol",
      "high",
    );
    assert.equal(response.status, 200);
    text = await response.text();
    assertNoKeyLeak(text, magpieKey, compatibleKey);
    assert.deepEqual(JSON.parse(text), {
      thinkingSetting: "high",
      resolvedThinkingSetting: "high",
      thinkingSource: "declared",
      thinkingChoice: "high",
      thinkingVerified: false,
    });
    assert.deepEqual(requests, [
      {
        method: "POST",
        path: "/v1/responses",
        model: "jvs-free/gpt-6.1-sol",
        auth: "magpie",
      },
    ]);

    // ---- Dual-endpoint model: usable from both protocols following the same
    // single Chat-protocol catalogue read (no second catalogue request).
    requests.length = 0;
    response = await check("magpie", "chat", magpieKey, "12zx/gpt-6.1-sol");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {});
    response = await check("magpie", "responses", magpieKey, "12zx/gpt-6.1-sol");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {});
    assert.deepEqual(requests, [
      {
        method: "POST",
        path: "/v1/chat/completions",
        model: "12zx/gpt-6.1-sol",
        auth: "magpie",
      },
      {
        method: "POST",
        path: "/v1/responses",
        model: "12zx/gpt-6.1-sol",
        auth: "magpie",
      },
    ]);

    // ---- Reverse direction with a fresh key (fresh directory identity):
    // reading the catalogue as Responses also authorizes the Chat-only model.
    requests.length = 0;
    response = await catalog("magpie", "responses", magpieKeyReverse);
    assert.equal(response.status, 200);
    text = await response.text();
    assertNoKeyLeak(text, magpieKeyReverse);
    assert.deepEqual(requests, [
      { method: "GET", path: "/v1/models", model: null, auth: "magpie" },
    ]);
    requests.length = 0;
    response = await check(
      "magpie",
      "chat",
      magpieKeyReverse,
      "12zx-0-06/gpt-6.1-sol",
    );
    assert.equal(response.status, 200);
    text = await response.text();
    assertNoKeyLeak(text, magpieKeyReverse);
    assert.deepEqual(JSON.parse(text), {});
    assert.deepEqual(requests, [
      {
        method: "POST",
        path: "/v1/chat/completions",
        model: "12zx-0-06/gpt-6.1-sol",
        auth: "magpie",
      },
    ]);

    // ---- Key binding is preserved on the mirrored protocol key: another key
    // cannot reuse the listing and no key appears in the rejection.
    requests.length = 0;
    const unrelatedKey = "sk-loopback-unrelated-" + randomUUID();
    response = await check(
      "magpie",
      "responses",
      unrelatedKey,
      "jvs-free/gpt-6.1-sol",
    );
    await assertRejectedBeforeUpstream(
      response,
      magpieKey,
      unrelatedKey,
      compatibleKey,
    );

    // ---- Compatible relay: a Chat-protocol catalogue read stays confined to
    // that protocol. The Responses request is rejected before any upstream call.
    requests.length = 0;
    response = await catalog("compatible", "chat", compatibleKey);
    assert.equal(response.status, 200);
    text = await response.text();
    assertNoKeyLeak(text, compatibleKey, magpieKey);
    assert.deepEqual((JSON.parse(text) as { models: string[] }).models, [
      "jvs-free/gpt-6.1-sol",
      "12zx/gpt-6.1-sol",
      "12zx-0-06/gpt-6.1-sol",
    ]);
    assert.deepEqual(requests, [
      { method: "GET", path: "/v1/models", model: null, auth: "compatible" },
    ]);

    requests.length = 0;
    response = await check(
      "compatible",
      "responses",
      compatibleKey,
      "jvs-free/gpt-6.1-sol",
    );
    await assertRejectedBeforeUpstream(
      response,
      compatibleKey,
      magpieKey,
    );

    // Positive control: the same compatible catalogue still authorizes its own
    // protocol, so the rejection above is specifically the missing cross grant.
    requests.length = 0;
    response = await check(
      "compatible",
      "chat",
      compatibleKey,
      "jvs-free/gpt-6.1-sol",
    );
    assert.equal(response.status, 200);
    text = await response.text();
    assertNoKeyLeak(text, compatibleKey, magpieKey);
    assert.deepEqual(JSON.parse(text), {});
    assert.deepEqual(requests, [
      {
        method: "POST",
        path: "/v1/chat/completions",
        model: "jvs-free/gpt-6.1-sol",
        auth: "compatible",
      },
    ]);

    // ---- Compatible reverse direction with a fresh key: a Responses catalogue
    // read does not authorize the Chat protocol, but does authorize Responses.
    requests.length = 0;
    response = await catalog("compatible", "responses", compatibleKeyReverse);
    assert.equal(response.status, 200);
    await response.text();
    assert.deepEqual(requests, [
      { method: "GET", path: "/v1/models", model: null, auth: "compatible" },
    ]);

    requests.length = 0;
    response = await check(
      "compatible",
      "chat",
      compatibleKeyReverse,
      "12zx/gpt-6.1-sol",
    );
    await assertRejectedBeforeUpstream(response, compatibleKeyReverse);

    requests.length = 0;
    response = await check(
      "compatible",
      "responses",
      compatibleKeyReverse,
      "12zx/gpt-6.1-sol",
    );
    assert.equal(response.status, 200);
    text = await response.text();
    assertNoKeyLeak(text, compatibleKeyReverse);
    assert.deepEqual(JSON.parse(text), {});
    assert.deepEqual(requests, [
      {
        method: "POST",
        path: "/v1/responses",
        model: "12zx/gpt-6.1-sol",
        auth: "compatible",
      },
    ]);
  },
);
