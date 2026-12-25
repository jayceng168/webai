import assert from "node:assert/strict";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import test from "node:test";
import type { ModelCapability } from "../server/capabilities.ts";
import type { Provider } from "../server/catalog.ts";
import { listProviderModels } from "../server/modelCatalog.ts";

const TIMEOUT = 10_000;

type RecordedRequest = {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
};

type Handler = (
  request: IncomingMessage,
  response: ServerResponse,
  body: string,
) => void | Promise<void>;

async function withMockServer(
  handler: Handler,
  run: (baseUrl: string, requests: RecordedRequest[]) => Promise<void>,
): Promise<void> {
  const requests: RecordedRequest[] = [];
  const server = createServer((request, response) => {
    response.on("error", () => {});
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({
        method: request.method ?? "",
        url: request.url ?? "",
        headers: request.headers,
        body,
      });
      Promise.resolve(handler(request, response, body)).catch(() => {
        response.destroy();
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("mock server did not bind");
  }
  try {
    await run(`http://127.0.0.1:${address.port}`, requests);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function sendJson(
  response: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    ...extraHeaders,
  });
  response.end(typeof payload === "string" ? payload : JSON.stringify(payload));
}

function assertSanitized(
  error: unknown,
  forbidden: string[],
  messagePattern?: RegExp,
): void {
  assert(error instanceof Error);
  assert.equal(error.name, "ModelCatalogError");
  assert.equal("cause" in error, false);
  if (messagePattern) assert.match(error.message, messagePattern);
  const surfaces = [error.message, String(error), error.stack ?? ""];
  for (const secret of forbidden) {
    assert(secret.length > 0);
    for (const surface of surfaces) {
      assert(!surface.includes(secret), "error leaked forbidden text");
    }
  }
}

test(
  "OpenAI 兼容服务商通过 GET /models 提取合法模型、去重，并只发送 Bearer 密钥",
  { timeout: TIMEOUT },
  async () => {
    const key = "sk-test-openai-secret-123";
    const expected = [
      "gpt-4.1-mini",
      "Qwen/Qwen2.5-VL-72B-Instruct",
      "openai/gpt-4o-mini",
      "qwen-vl-max-latest",
      "x".repeat(120),
      "a.b_c:d/e-f",
      "a.b:c/d-e_1",
      "A.b:c/d-e-1",
    ];
    const payload = {
      object: "list",
      data: [
        { id: "gpt-4.1-mini", object: "model" },
        { id: "bad name" },
        { id: "bad@name" },
        { id: "bad+name" },
        { id: "bad#name" },
        { id: "bad?name" },
        { id: "bad&name" },
        { id: "bad=name" },
        { id: "模型-名称" },
        { id: "gpt-4.1-mini" },
        { id: "Qwen/Qwen2.5-VL-72B-Instruct" },
        { id: "openai/gpt-4o-mini" },
        { id: "qwen-vl-max-latest" },
        { id: "x".repeat(120) },
        { id: "x".repeat(121) },
        { id: "a.b_c:d/e-f" },
        { id: "a.b:c/d-e_1" },
        { id: "A.b:c/d-e-1" },
        { id: 42 },
        null,
        [],
        { id: "" },
      ],
    };
    await withMockServer(
      (_request, response) => sendJson(response, 200, payload),
      async (baseUrl, requests) => {
        const cases: Array<[Provider, string, string]> = [
          ["openai", `${baseUrl}/openai/v1`, "/openai/v1/models"],
          ["qwen", `${baseUrl}/qwen/v1/`, "/qwen/v1/models"],
          [
            "siliconflow",
            `${baseUrl}/siliconflow/v1`,
            "/siliconflow/v1/models",
          ],
          [
            "openrouter",
            `${baseUrl}/openrouter/v1`,
            "/openrouter/v1/models",
          ],
          ["compatible", `${baseUrl}/compatible/v1`, "/compatible/v1/models"],
        ];
        for (const [provider, providerBaseUrl] of cases) {
          const models = await listProviderModels(
            provider,
            providerBaseUrl,
            key,
            new AbortController().signal,
          );
          assert.deepEqual(models, expected);
        }
        assert.equal(requests.length, cases.length);
        for (let index = 0; index < cases.length; index += 1) {
          const request = requests[index];
          const url = new URL(request.url, "http://mock");
          assert.equal(request.method, "GET");
          assert.equal(url.pathname, cases[index][2]);
          assert.equal(url.search, "");
          assert.equal(request.headers.authorization, `Bearer ${key}`);
          assert.equal(request.headers.accept, "application/json");
          assert.equal(request.headers["x-api-key"], undefined);
          assert.equal(request.headers["x-goog-api-key"], undefined);
          assert.equal(request.body, "");
          assert(!request.url.includes(key));
        }
      },
    );
  },
);

test(
  "返回数量限制为 200，先去重过滤再计数",
  { timeout: TIMEOUT },
  async () => {
    const payload = {
      data: [
        { id: "first" },
        { id: "first" },
        ...Array.from({ length: 260 }, (_, index) => ({
          id: `model-${index}`,
        })),
        { id: "bad name" },
        { id: "tail" },
      ],
    };
    await withMockServer(
      (_request, response) => sendJson(response, 200, payload),
      async (baseUrl) => {
        const models = await listProviderModels(
          "openai",
          `${baseUrl}/v1`,
          "k",
          new AbortController().signal,
        );
        assert.equal(models.length, 200);
        assert.equal(new Set(models).size, 200);
        assert.equal(models[0], "first");
        assert.equal(models[199], "model-198");
        assert(!models.includes("model-199"));
        assert(!models.includes("tail"));
      },
    );
  },
);

test(
  "Anthropic 使用 x-api-key 与版本头，并沿 after_id 分页去重",
  { timeout: TIMEOUT },
  async () => {
    const key = "sk-ant-test-secret";
    await withMockServer(
      (request, response) => {
        const url = new URL(request.url ?? "/", "http://mock");
        if (url.searchParams.get("after_id") === "claude-opus-4-1") {
          sendJson(response, 200, {
            data: [
              { id: "claude-sonnet-4-5", type: "model" },
              { id: "claude-haiku-4-5", type: "model" },
              { id: "claude@invalid", type: "model" },
            ],
            has_more: false,
            first_id: "claude-sonnet-4-5",
            last_id: "claude-haiku-4-5",
          });
          return;
        }
        sendJson(response, 200, {
          data: [
            { id: "claude-sonnet-4-5", type: "model" },
            { id: "claude sonnet bad", type: "model" },
            { id: "claude-opus-4-1", type: "model" },
            { id: "claude-sonnet-4-5", type: "model" },
          ],
          has_more: true,
          first_id: "claude-sonnet-4-5",
          last_id: "claude-opus-4-1",
        });
      },
      async (baseUrl, requests) => {
        const models = await listProviderModels(
          "anthropic",
          `${baseUrl}/anthropic/v1`,
          key,
          new AbortController().signal,
        );
        assert.deepEqual(models, [
          "claude-sonnet-4-5",
          "claude-opus-4-1",
          "claude-haiku-4-5",
        ]);
        assert.equal(requests.length, 2);
        const queries = requests.map(
          (request) => new URL(request.url, "http://mock").searchParams,
        );
        assert.equal(queries[0].get("limit"), "100");
        assert.equal(queries[0].has("after_id"), false);
        assert.equal(queries[1].get("limit"), "100");
        assert.equal(queries[1].get("after_id"), "claude-opus-4-1");
        for (const request of requests) {
          const url = new URL(request.url, "http://mock");
          assert.equal(request.method, "GET");
          assert.equal(url.pathname, "/anthropic/v1/models");
          assert.equal(request.headers["x-api-key"], key);
          assert.equal(request.headers["anthropic-version"], "2023-06-01");
          assert.equal(request.headers.authorization, undefined);
          assert.equal(request.headers["x-goog-api-key"], undefined);
          assert.equal(request.body, "");
          assert(!request.url.includes(key));
        }
      },
    );
  },
);

test(
  "Gemini 使用 x-goog-api-key，剥离 models/ 前缀并沿 nextPageToken 分页",
  { timeout: TIMEOUT },
  async () => {
    const key = "AIza-test-secret";
    await withMockServer(
      (request, response) => {
        const url = new URL(request.url ?? "/", "http://mock");
        if (url.searchParams.get("pageToken") === "page-2 token") {
          sendJson(response, 200, {
            models: [
              { name: "models/gemini-2.5-flash-lite" },
              { name: "models/gemini-2.5-pro" },
              { name: "models/another-model:preview" },
            ],
            nextPageToken: "",
          });
          return;
        }
        sendJson(response, 200, {
          models: [
            { name: "models/gemini-2.5-flash" },
            { name: "models/gemini-2.5-pro" },
            { name: "models/" },
            { name: "models/bad model" },
            { name: "models/gemini@embedding" },
            { name: "models/gemini-2.5-flash" },
            { name: "models/gemma-3-27b-it" },
          ],
          nextPageToken: "page-2 token",
        });
      },
      async (baseUrl, requests) => {
        const models = await listProviderModels(
          "gemini",
          `${baseUrl}/gemini/v1beta`,
          key,
          new AbortController().signal,
        );
        assert.deepEqual(models, [
          "gemini-2.5-flash",
          "gemini-2.5-pro",
          "gemma-3-27b-it",
          "gemini-2.5-flash-lite",
          "another-model:preview",
        ]);
        assert.equal(requests.length, 2);
        const queries = requests.map(
          (request) => new URL(request.url, "http://mock").searchParams,
        );
        assert.equal(queries[0].get("pageSize"), "100");
        assert.equal(queries[0].has("pageToken"), false);
        assert.equal(queries[1].get("pageSize"), "100");
        assert.equal(queries[1].get("pageToken"), "page-2 token");
        for (const request of requests) {
          const url = new URL(request.url, "http://mock");
          assert.equal(request.method, "GET");
          assert.equal(url.pathname, "/gemini/v1beta/models");
          assert.equal(request.headers["x-goog-api-key"], key);
          assert.equal(request.headers.authorization, undefined);
          assert.equal(request.headers["x-api-key"], undefined);
          assert.equal(request.body, "");
          assert(!request.url.includes(key));
        }
      },
    );
  },
);

test(
  "Ollama 通过 GET /api/tags 读取已安装模型，即使传入密钥也绝不发送",
  { timeout: TIMEOUT },
  async () => {
    const key = "sk-ollama-must-not-be-sent";
    await withMockServer(
      (_request, response) =>
        sendJson(response, 200, {
          models: [
            { name: "qwen2.5vl:7b", model: "qwen2.5vl:7b" },
            { name: "llama3:latest", model: "llama3:latest" },
            { name: "bad name" },
            { name: "qwen2.5vl:7b" },
            { model: "fallback:1b" },
            { name: "llama3:latest", model: "other:tag" },
            { name: 123 },
            null,
          ],
        }),
      async (baseUrl, requests) => {
        const models = await listProviderModels(
          "ollama",
          `${baseUrl}/ollama`,
          key,
          new AbortController().signal,
        );
        assert.deepEqual(models, [
          "qwen2.5vl:7b",
          "llama3:latest",
          "fallback:1b",
        ]);
        assert.equal(requests.length, 1);
        const request = requests[0];
        const url = new URL(request.url, "http://mock");
        assert.equal(request.method, "GET");
        assert.equal(url.pathname, "/ollama/api/tags");
        assert.equal(url.search, "");
        assert.equal(request.headers.accept, "application/json");
        assert.equal(request.headers.authorization, undefined);
        assert.equal(request.headers["x-api-key"], undefined);
        assert.equal(request.headers["x-goog-api-key"], undefined);
        assert.equal(request.body, "");
        assert(!request.url.includes(key));
      },
    );
  },
);

test(
  "分页游标重复时停止，且最多只请求 4 页",
  { timeout: TIMEOUT },
  async () => {
    await withMockServer(
      (_request, response) =>
        sendJson(response, 200, {
          data: [{ id: "claude-sonnet-4-5" }],
          has_more: true,
          last_id: "same-cursor",
        }),
      async (baseUrl, requests) => {
        const models = await listProviderModels(
          "anthropic",
          `${baseUrl}/v1`,
          "k",
          new AbortController().signal,
        );
        assert.deepEqual(models, ["claude-sonnet-4-5"]);
        assert.equal(requests.length, 2);
        assert.equal(
          new URL(requests[1].url, "http://mock").searchParams.get("after_id"),
          "same-cursor",
        );
      },
    );

    await withMockServer(
      (request, response) => {
        const url = new URL(request.url ?? "/", "http://mock");
        const token = url.searchParams.get("pageToken");
        const index = token ? Number(token.split("-")[1]) + 1 : 1;
        sendJson(response, 200, {
          models: [{ name: `models/gemini-${index}` }],
          nextPageToken: `token-${index}`,
        });
      },
      async (baseUrl, requests) => {
        const models = await listProviderModels(
          "gemini",
          `${baseUrl}/v1beta`,
          "k",
          new AbortController().signal,
        );
        assert.deepEqual(models, [
          "gemini-1",
          "gemini-2",
          "gemini-3",
          "gemini-4",
        ]);
        assert.equal(requests.length, 4);
      },
    );
  },
);

test(
  "上游 HTTP 错误不回显正文或密钥，且各服务商只收到自己的鉴权头",
  { timeout: TIMEOUT },
  async () => {
    const key = "sk-test-secret-KEY123";
    const canary = "UPSTREAM_BODY_CANARY_7f1c";
    const cases: Array<{
      provider: Provider;
      path: string;
      header: "authorization" | "x-api-key" | "x-goog-api-key" | null;
    }> = [
      { provider: "openai", path: "/openai/v1", header: "authorization" },
      { provider: "qwen", path: "/qwen/v1", header: "authorization" },
      {
        provider: "siliconflow",
        path: "/siliconflow/v1",
        header: "authorization",
      },
      {
        provider: "openrouter",
        path: "/openrouter/v1",
        header: "authorization",
      },
      {
        provider: "compatible",
        path: "/compatible/v1",
        header: "authorization",
      },
      { provider: "anthropic", path: "/anthropic/v1", header: "x-api-key" },
      {
        provider: "gemini",
        path: "/gemini/v1beta",
        header: "x-goog-api-key",
      },
      { provider: "ollama", path: "/ollama", header: null },
    ];
    await withMockServer(
      (_request, response) =>
        sendJson(response, 401, {
          error: {
            message: `Incorrect API key provided: ${key}. ${canary}`,
          },
        }),
      async (baseUrl, requests) => {
        for (const item of cases) {
          await assert.rejects(
            listProviderModels(
              item.provider,
              baseUrl + item.path,
              key,
              new AbortController().signal,
            ),
            (error: unknown) => {
              assertSanitized(
                error,
                [key, canary, "Incorrect API key"],
                /HTTP 401/,
              );
              return true;
            },
          );
        }
        assert.equal(requests.length, cases.length);
        for (let index = 0; index < cases.length; index += 1) {
          const request = requests[index];
          const item = cases[index];
          assert.equal(request.method, "GET");
          assert.equal(request.body, "");
          assert(!request.url.includes(key));
          assert.equal(request.headers["x-api-key"] === key, item.header === "x-api-key");
          assert.equal(
            request.headers["x-goog-api-key"] === key,
            item.header === "x-goog-api-key",
          );
          assert.equal(
            request.headers.authorization === `Bearer ${key}`,
            item.header === "authorization",
          );
          if (item.header === null) {
            assert.equal(request.headers.authorization, undefined);
            assert.equal(request.headers["x-api-key"], undefined);
            assert.equal(request.headers["x-goog-api-key"], undefined);
          }
        }
      },
    );
  },
);

test(
  "目录 403 的分阶段文案只用于 compatible 中转",
  { timeout: TIMEOUT },
  async () => {
    const key = "sk-catalog-403-secret";
    const canary = "CATALOG_403_CANARY";
    await withMockServer(
      (_request, response) =>
        sendJson(response, 403, {
          error: { message: `${canary} ${key}`, code: "model_not_allowed" },
        }),
      async (baseUrl, requests) => {
        await assert.rejects(
          listProviderModels(
            "compatible",
            `${baseUrl}/compatible/v1`,
            key,
            new AbortController().signal,
          ),
          (error: unknown) => {
            assertSanitized(
              error,
              [key, canary],
              /模型目录请求（GET \/models）被拒绝（HTTP 403）/,
            );
            assert.match((error as Error).message, /该模型被权限策略拒绝/);
            assert.doesNotMatch((error as Error).message, /model_not_allowed| 等）/);
            return true;
          },
        );
        const nonRelay: Array<{ provider: Provider; path: string }> = [
          { provider: "ollama", path: "/ollama" },
          { provider: "openai", path: "/openai/v1" },
          { provider: "anthropic", path: "/anthropic/v1" },
        ];
        for (const item of nonRelay) {
          await assert.rejects(
            listProviderModels(
              item.provider,
              baseUrl + item.path,
              key,
              new AbortController().signal,
            ),
            (error: unknown) => {
              assertSanitized(error, [key, canary], /HTTP 403/);
              assert.doesNotMatch(
                (error as Error).message,
                /模型目录请求|第三方中转|被拒绝（HTTP 403）/,
              );
              assert.match((error as Error).message, /无法获取模型列表/);
              return true;
            },
          );
        }
        assert.equal(requests.length, 4);
        assert.equal(requests[0].url, "/compatible/v1/models");
        assert.equal(requests[1].url, "/ollama/api/tags");
        assert.equal(requests[2].url, "/openai/v1/models");
        assert.match(requests[3].url, /^\/anthropic\/v1\/models\?/);
      },
    );
  },
);

test(
  "非 JSON、错误结构与无效条目分别被拒绝或过滤，错误不回显上游正文",
  { timeout: TIMEOUT },
  async () => {
    const key = "sk-malformed-secret";
    const canary = "MALFORMED_CANARY_51ab";
    const cases: Array<{ provider: Provider; path: string; body: string }> = [
      {
        provider: "openai",
        path: "/openai/v1",
        body: `not-json ${key} ${canary}`,
      },
      {
        provider: "openai",
        path: "/openai/v1",
        body: JSON.stringify({ data: { echo: `${key} ${canary}` } }),
      },
      { provider: "openai", path: "/openai/v1", body: "[]" },
      {
        provider: "anthropic",
        path: "/anthropic/v1",
        body: JSON.stringify({ data: { echo: `${key} ${canary}` } }),
      },
      {
        provider: "gemini",
        path: "/gemini/v1beta",
        body: JSON.stringify({ models: { echo: `${key} ${canary}` } }),
      },
      {
        provider: "ollama",
        path: "/ollama",
        body: JSON.stringify({ models: `${key} ${canary}` }),
      },
    ];
    for (const item of cases) {
      await withMockServer(
        (_request, response) => sendJson(response, 200, item.body),
        async (baseUrl) => {
          await assert.rejects(
            listProviderModels(
              item.provider,
              baseUrl + item.path,
              key,
              new AbortController().signal,
            ),
            (error: unknown) => {
              assertSanitized(error, [key, canary], /格式无效/);
              return true;
            },
          );
        },
      );
    }

    await withMockServer(
      (_request, response) =>
        sendJson(response, 200, {
          data: [
            null,
            5,
            "model-as-string",
            { id: 7 },
            { id: "" },
            { id: "bad name" },
            { id: "bad@name" },
            { id: "bad+name" },
            { id: "bad#name" },
            { id: "x".repeat(121) },
          ],
        }),
      async (baseUrl) => {
        assert.deepEqual(
          await listProviderModels(
            "openai",
            `${baseUrl}/v1`,
            key,
            new AbortController().signal,
          ),
          [],
        );
      },
    );
    await withMockServer(
      (_request, response) => sendJson(response, 200, { data: [] }),
      async (baseUrl) => {
        assert.deepEqual(
          await listProviderModels(
            "openai",
            `${baseUrl}/v1`,
            key,
            new AbortController().signal,
          ),
          [],
        );
      },
    );
  },
);

test(
  "所有服务商都拒绝重定向，不跟随到目标地址，也不泄露 Location 或正文",
  { timeout: TIMEOUT },
  async () => {
    const key = "sk-redirect-secret";
    const canary = "REDIRECT_CANARY_93de";
    let redirectHits = 0;
    const cases: Array<[Provider, string]> = [
      ["openai", "/openai/v1"],
      ["qwen", "/qwen/v1"],
      ["siliconflow", "/siliconflow/v1"],
      ["openrouter", "/openrouter/v1"],
      ["compatible", "/compatible/v1"],
      ["anthropic", "/anthropic/v1"],
      ["gemini", "/gemini/v1beta"],
      ["ollama", "/ollama"],
    ];
    await withMockServer(
      (request, response) => {
        if ((request.url ?? "").startsWith("/redirect-target")) {
          redirectHits += 1;
          sendJson(response, 200, { data: [{ id: "followed-model" }] });
          return;
        }
        response.writeHead(302, {
          Location: `/redirect-target?key=${encodeURIComponent(key)}`,
          "content-type": "text/plain",
        });
        response.end(`redirecting ${key} ${canary}`);
      },
      async (baseUrl, requests) => {
        for (const [provider, path] of cases) {
          await assert.rejects(
            listProviderModels(
              provider,
              baseUrl + path,
              key,
              new AbortController().signal,
            ),
            (error: unknown) => {
              assertSanitized(error, [key, canary, "redirect-target"], /无法连接/);
              return true;
            },
          );
        }
        assert.equal(redirectHits, 0);
        assert.equal(requests.length, cases.length);
        for (const request of requests) {
          assert.equal(request.method, "GET");
          assert(!request.url.startsWith("/redirect-target"));
          assert(!request.url.includes(key));
        }
      },
    );
  },
);

test(
  "响应超过 1 MiB 时无论声明长度还是分块传输都拒绝",
  { timeout: TIMEOUT },
  async () => {
    const key = "sk-oversize-secret";
    const canary = "OVERSIZE_CANARY_1e8a";
    const huge = JSON.stringify({
      data: Array.from({ length: 30_000 }, (_, index) => ({
        id: `model-${index}`,
        note: "xxxxxxxxxxxxxxxx",
      })),
      echo: `${key} ${canary}`,
    });
    assert(Buffer.byteLength(huge) > 1024 * 1024);
    await withMockServer(
      (request, response) => {
        response.writeHead(200, { "content-type": "application/json" });
        if ((request.url ?? "").startsWith("/length/")) {
          response.end(huge);
          return;
        }
        const split = Math.floor(huge.length / 2);
        response.write(huge.slice(0, split));
        response.end(huge.slice(split));
      },
      async (baseUrl, requests) => {
        for (const prefix of ["length", "chunked"]) {
          await assert.rejects(
            listProviderModels(
              "openai",
              `${baseUrl}/${prefix}/v1`,
              key,
              new AbortController().signal,
            ),
            (error: unknown) => {
              assertSanitized(error, [key, canary], /大小限制/);
              return true;
            },
          );
        }
        assert.equal(requests.length, 2);
      },
    );
  },
);

test(
  "分页总响应字节数受限，超过累计 2 MiB 时停止",
  { timeout: TIMEOUT },
  async () => {
    const key = "sk-budget-secret";
    const padding = "x".repeat(750_000);
    await withMockServer(
      (request, response) => {
        const url = new URL(request.url ?? "/", "http://mock");
        const token = url.searchParams.get("pageToken");
        const index = token ? Number(token.slice(1)) : 1;
        sendJson(response, 200, {
          models: [
            { name: "models/gemini-2.5-flash", description: padding },
          ],
          nextPageToken: `p${index + 1}`,
        });
      },
      async (baseUrl, requests) => {
        await assert.rejects(
          listProviderModels(
            "gemini",
            `${baseUrl}/v1beta`,
            key,
            new AbortController().signal,
          ),
          (error: unknown) => {
            assertSanitized(error, [key, padding.slice(0, 64)], /大小限制/);
            return true;
          },
        );
        assert.equal(requests.length, 3);
        const tokens = requests.map((request) =>
          new URL(request.url, "http://mock").searchParams.get("pageToken"),
        );
        assert.deepEqual(tokens, [null, "p2", "p3"]);
      },
    );
  },
);

test(
  "调用前取消不发请求，传输中取消或超时以对应的 AbortError / TimeoutError 结束",
  { timeout: TIMEOUT },
  async () => {
    const key = "sk-abort-secret";
    let markReceived: () => void = () => {};
    const received = new Promise<void>((resolve) => {
      markReceived = resolve;
    });
    await withMockServer(
      (request, response) => {
        if ((request.url ?? "").startsWith("/hang/")) {
          response.writeHead(200, { "content-type": "application/json" });
          response.write('{"data":[');
          markReceived();
          return;
        }
        sendJson(response, 200, { data: [{ id: "should-not-be-requested" }] });
      },
      async (baseUrl, requests) => {
        const preAborted = new AbortController();
        preAborted.abort();
        await assert.rejects(
          listProviderModels(
            "openai",
            `${baseUrl}/never/v1`,
            key,
            preAborted.signal,
          ),
          (error: unknown) => {
            assert(error instanceof Error);
            assert.equal(error.name, "AbortError");
            assert(!error.message.includes(key));
            return true;
          },
        );
        assert.equal(requests.length, 0);

        const controller = new AbortController();
        const pending = listProviderModels(
          "openai",
          `${baseUrl}/hang/v1`,
          key,
          controller.signal,
        );
        await received;
        controller.abort();
        await assert.rejects(pending, (error: unknown) => {
          assert(error instanceof Error);
          assert.equal(error.name, "AbortError");
          assert(!error.message.includes(key));
          return true;
        });
        assert.equal(requests.length, 1);

        await assert.rejects(
          listProviderModels(
            "openai",
            `${baseUrl}/hang/v1`,
            key,
            AbortSignal.timeout(80),
          ),
          (error: unknown) => {
            assert(error instanceof Error);
            assert.equal(error.name, "TimeoutError");
            assert(!error.message.includes(key));
            return true;
          },
        );
        assert.equal(requests.length, 2);
      },
    );
  },
);

test(
  "拒绝含控制字符的密钥、未知服务商和带凭据或查询串的地址，且不发请求",
  { timeout: TIMEOUT },
  async () => {
    const unsafeKey = "sk-header-CANARY\r\nX-Injected: 1";
    await withMockServer(
      (_request, response) =>
        sendJson(response, 200, { data: [{ id: "should-not-request" }] }),
      async (baseUrl, requests) => {
        for (const provider of ["openai", "anthropic", "gemini"] as Provider[]) {
          await assert.rejects(
            listProviderModels(
              provider,
              `${baseUrl}/${provider}/v1`,
              unsafeKey,
              new AbortController().signal,
            ),
            (error: unknown) => {
              assertSanitized(
                error,
                ["sk-header-CANARY", "X-Injected"],
                /API Key 格式无效/,
              );
              return true;
            },
          );
        }
        await assert.rejects(
          listProviderModels(
            "unknown" as Provider,
            `${baseUrl}/v1`,
            "sk-unknown-CANARY",
            new AbortController().signal,
          ),
          (error: unknown) => {
            assertSanitized(error, ["sk-unknown-CANARY"], /不支持的服务商/);
            return true;
          },
        );
        for (const badUrl of [
          "not a url",
          "ftp://example.test/v1",
          "https://user:pass@example.test/v1",
          "https://example.test/v1?key=sk-url-CANARY",
          "https://example.test/v1#frag",
        ]) {
          await assert.rejects(
            listProviderModels(
              "openai",
              badUrl,
              "sk-url-CANARY",
              new AbortController().signal,
            ),
            (error: unknown) => {
              assertSanitized(
                error,
                ["sk-url-CANARY", "user", "pass", "frag"],
                /服务商地址无效/,
              );
              return true;
            },
          );
        }
        assert.equal(requests.length, 0);
      },
    );
  },
);

test(
  "Magpie 目录 403 使用结构化分类且不泄露正文或密钥，DeepSeek 保持通用 403 文案",
  { timeout: TIMEOUT },
  async () => {
    const key = "sk-magpie-403-secret";
    const canary = "MAGPIE_403_CANARY_8f2a";
    let code = "model_not_allowed";
    await withMockServer(
      (_request, response) =>
        sendJson(response, 403, {
          error: { message: `${canary} ${key}`, code },
        }),
      async (baseUrl, requests) => {
        await assert.rejects(
          listProviderModels(
            "magpie",
            `${baseUrl}/magpie/v1`,
            "",
            new AbortController().signal,
          ),
          (error: unknown) => {
            assertSanitized(
              error,
              [key, canary, "model_not_allowed"],
              /Magpie 本机网关 模型目录请求（GET \/models）被拒绝（HTTP 403）/,
            );
            assert.match((error as Error).message, /该模型被权限策略拒绝/);
            return true;
          },
        );

        code = "endpoint_disabled";
        await assert.rejects(
          listProviderModels(
            "magpie",
            `${baseUrl}/magpie/v1`,
            key,
            new AbortController().signal,
          ),
          (error: unknown) => {
            assertSanitized(
              error,
              [key, canary, "endpoint_disabled"],
              /Magpie 本机网关 模型目录请求（GET \/models）被拒绝（HTTP 403）/,
            );
            assert.match((error as Error).message, /模型目录接口未开放/);
            return true;
          },
        );

        code = "model_not_allowed";
        await assert.rejects(
          listProviderModels(
            "deepseek",
            `${baseUrl}/deepseek`,
            key,
            new AbortController().signal,
          ),
          (error: unknown) => {
            assertSanitized(error, [key, canary, "model_not_allowed"], /HTTP 403/);
            assert.doesNotMatch(
              (error as Error).message,
              /模型目录请求|被拒绝（HTTP 403）/,
            );
            assert.match((error as Error).message, /无法获取模型列表/);
            return true;
          },
        );

        assert.equal(requests.length, 3);
        assert.equal(requests[0].url, "/magpie/v1/models");
        assert.equal(requests[0].headers.authorization, undefined);
        assert.equal(requests[1].url, "/magpie/v1/models");
        assert.equal(requests[1].headers.authorization, `Bearer ${key}`);
        assert.equal(requests[2].url, "/deepseek/models");
        assert.equal(requests[2].headers.authorization, `Bearer ${key}`);
      },
    );
  },
);

test(
  "Magpie 与 DeepSeek 目录默认单次请求，明确 has_more/last_id 时沿同源固定路径有界分页",
  { timeout: TIMEOUT },
  async () => {
    const deepseekKey = "sk-deepseek-mock-key";
    const singleShotPayloads: unknown[] = [
      { object: "list", data: [{ id: "workbuddy-ai/deepseek-v4.1-flash" }] },
      {
        object: "list",
        data: [{ id: "workbuddy-ai/deepseek-v4.1-flash" }],
        has_more: false,
        last_id: "workbuddy-ai/deepseek-v4.1-flash",
      },
      {
        object: "list",
        data: [{ id: "workbuddy-ai/deepseek-v4.1-flash" }],
        has_more: "true",
        last_id: "workbuddy-ai/deepseek-v4.1-flash",
      },
      {
        object: "list",
        data: [{ id: "workbuddy-ai/deepseek-v4.1-flash" }],
        has_more: true,
        last_id: "",
      },
      {
        object: "list",
        data: [{ id: "workbuddy-ai/deepseek-v4.1-flash" }],
        has_more: true,
        last_id: "x".repeat(1025),
      },
      {
        object: "list",
        data: Array.from({ length: 200 }, (_, index) => ({
          id: `magpie-model-${index}`,
        })),
        has_more: true,
        last_id: "magpie-model-199",
      },
    ];
    for (const payload of singleShotPayloads) {
      await withMockServer(
        (_request, response) => sendJson(response, 200, payload),
        async (baseUrl, requests) => {
          const models = await listProviderModels(
            "magpie",
            `${baseUrl}/magpie/v1`,
            "",
            new AbortController().signal,
          );
          assert(models.length >= 1 && models.length <= 200);
          assert.equal(requests.length, 1);
          assert.equal(requests[0].method, "GET");
          assert.equal(requests[0].url, "/magpie/v1/models");
          assert.equal(requests[0].headers.authorization, undefined);
        },
      );
    }

    const urlCursor = "https://evil.example/steal?token=1";
    await withMockServer(
      (request, response) => {
        const url = new URL(request.url ?? "/", "http://mock");
        const afterId = url.searchParams.get("after_id");
        if (url.pathname === "/magpie/v1/models") {
          if (afterId === null) {
            sendJson(response, 200, {
              object: "list",
              data: [
                {
                  id: "workbuddy-ai/deepseek-v4.1-flash",
                  reasoning: true,
                  reasoning_levels: ["none", "low", "high", "max"],
                  native_endpoints: ["/v1/chat/completions"],
                  free: true,
                },
              ],
              has_more: true,
              last_id: urlCursor,
            });
            return;
          }
          if (afterId === urlCursor) {
            sendJson(response, 200, {
              object: "list",
              data: [
                {
                  id: "workbuddy-ai/deepseek-v4.1-flash",
                  reasoning_levels: ["low"],
                },
                {
                  id: "qwenwork/deepseek-flash",
                  reasoning: true,
                  reasoning_levels: ["low", "high", "max"],
                  native_endpoints: ["/v1/chat/completions"],
                  free: false,
                },
              ],
              has_more: false,
              last_id: "qwenwork/deepseek-flash",
            });
            return;
          }
        }
        if (url.pathname === "/deepseek/models") {
          if (afterId === null) {
            sendJson(response, 200, {
              object: "list",
              data: [{ id: "deepseek-flash", reasoning_levels: ["max"] }],
              has_more: true,
              last_id: "deepseek-flash",
            });
            return;
          }
          if (afterId === "deepseek-flash") {
            sendJson(response, 200, {
              object: "list",
              data: [{ id: "deepseek-v4.1-flash", reasoning_levels: ["high"] }],
              has_more: false,
              last_id: "deepseek-v4.1-flash",
            });
            return;
          }
        }
        sendJson(response, 404, {});
      },
      async (baseUrl, requests) => {
        const magpieCaps = new Map<string, ModelCapability>();
        const magpieModels = await listProviderModels(
          "magpie",
          `${baseUrl}/magpie/v1`,
          "",
          new AbortController().signal,
          magpieCaps,
        );
        assert.deepEqual(magpieModels, [
          "workbuddy-ai/deepseek-v4.1-flash",
          "qwenwork/deepseek-flash",
        ]);
        assert.deepEqual(Object.fromEntries(magpieCaps), {
          "workbuddy-ai/deepseek-v4.1-flash": {
            efforts: ["none", "low", "high", "max"],
            reasoning: true,
            nativeEndpoints: ["chat"],
            free: true,
          },
          "qwenwork/deepseek-flash": {
            efforts: ["low", "high", "max"],
            reasoning: true,
            nativeEndpoints: ["chat"],
            free: false,
          },
        });

        const deepseekCaps = new Map<string, ModelCapability>();
        const deepseekModels = await listProviderModels(
          "deepseek",
          `${baseUrl}/deepseek`,
          deepseekKey,
          new AbortController().signal,
          deepseekCaps,
        );
        assert.deepEqual(deepseekModels, [
          "deepseek-flash",
          "deepseek-v4.1-flash",
        ]);
        assert.equal(deepseekCaps.size, 0);

        assert.equal(requests.length, 4);
        assert.equal(requests[0].url, "/magpie/v1/models");
        assert.equal(requests[0].headers.authorization, undefined);
        const page2Url = new URL(requests[1].url, baseUrl);
        assert.equal(page2Url.origin, baseUrl);
        assert.equal(page2Url.pathname, "/magpie/v1/models");
        assert.equal(page2Url.searchParams.get("after_id"), urlCursor);
        assert.equal(requests[1].headers.authorization, undefined);
        assert.equal(requests[2].url, "/deepseek/models");
        assert.equal(requests[2].headers.authorization, `Bearer ${deepseekKey}`);
        const dsPage2Url = new URL(requests[3].url, baseUrl);
        assert.equal(dsPage2Url.pathname, "/deepseek/models");
        assert.equal(dsPage2Url.searchParams.get("after_id"), "deepseek-flash");
        assert.equal(requests[3].headers.authorization, `Bearer ${deepseekKey}`);
      },
    );
  },
);

test(
  "Magpie 目录分页受重复游标、最多 4 页和累计 2 MiB 总大小限制保护",
  { timeout: TIMEOUT },
  async () => {
    await withMockServer(
      (_request, response) =>
        sendJson(response, 200, {
          object: "list",
          data: [{ id: "workbuddy-ai/deepseek-v4.1-flash" }],
          has_more: true,
          last_id: "repeat-cursor",
        }),
      async (baseUrl, requests) => {
        const models = await listProviderModels(
          "magpie",
          `${baseUrl}/magpie/v1`,
          "",
          new AbortController().signal,
        );
        assert.deepEqual(models, ["workbuddy-ai/deepseek-v4.1-flash"]);
        assert.equal(requests.length, 2);
        assert.equal(
          new URL(requests[1].url, baseUrl).searchParams.get("after_id"),
          "repeat-cursor",
        );
      },
    );

    await withMockServer(
      (request, response) => {
        const afterId = new URL(request.url ?? "/", "http://mock").searchParams.get(
          "after_id",
        );
        const index = afterId ? Number(afterId.split("-")[1]) + 1 : 1;
        sendJson(response, 200, {
          object: "list",
          data: [{ id: `workbuddy-ai/deepseek-v4.1-flash-${index}` }],
          has_more: true,
          last_id: `cursor-${index}`,
        });
      },
      async (baseUrl, requests) => {
        const models = await listProviderModels(
          "magpie",
          `${baseUrl}/magpie/v1`,
          "",
          new AbortController().signal,
        );
        assert.deepEqual(models, [
          "workbuddy-ai/deepseek-v4.1-flash-1",
          "workbuddy-ai/deepseek-v4.1-flash-2",
          "workbuddy-ai/deepseek-v4.1-flash-3",
          "workbuddy-ai/deepseek-v4.1-flash-4",
        ]);
        assert.equal(requests.length, 4);
      },
    );

    const key = "sk-magpie-budget-secret";
    const padding = "x".repeat(750_000);
    await withMockServer(
      (request, response) => {
        const afterId = new URL(request.url ?? "/", "http://mock").searchParams.get(
          "after_id",
        );
        const index = afterId ? Number(afterId.slice(1)) : 1;
        sendJson(response, 200, {
          object: "list",
          data: [{ id: `deepseek-page-${index}`, description: padding }],
          has_more: true,
          last_id: `c${index + 1}`,
        });
      },
      async (baseUrl, requests) => {
        await assert.rejects(
          listProviderModels(
            "magpie",
            `${baseUrl}/magpie/v1`,
            key,
            new AbortController().signal,
          ),
          (error: unknown) => {
            assertSanitized(error, [key, padding.slice(0, 64)], /大小限制/);
            return true;
          },
        );
        assert.equal(requests.length, 3);
        const cursors = requests.map((request) =>
          new URL(request.url, baseUrl).searchParams.get("after_id"),
        );
        assert.deepEqual(cursors, [null, "c2", "c3"]);
      },
    );
  },
);
