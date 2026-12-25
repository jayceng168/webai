import assert from "node:assert/strict";
import test from "node:test";
import {
  analyzePhoto,
  createModel,
  hasDuplicateModels,
  isAnalysisDiagnostic,
  leaderboard,
  photoRequest,
  sanitizeAnalysisDiagnostic,
  type Outcome,
} from "../src/analysis.ts";
import { api, ApiError } from "../src/api.ts";
import { createPart, splitAddress } from "../src/address.ts";
import { relayRequestHeaders } from "../src/relay.ts";
import { scoreCandidate } from "../src/scoring.ts";

test("上传仅允许模型、服务商和匿名文件名，密钥只进入专用请求头", async () => {
  const photo = new File(["synthetic"], "private-place.jpg", {
    type: "image/jpeg",
  });
  const model = {
    ...createModel("openai"),
    key: "dummy-key",
    address: "private-answer",
    labels: ["private-label"],
  };
  const { signal } = new AbortController();
  const request = photoRequest(photo, model, signal);
  assert(request.body instanceof FormData);
  assert.deepEqual([...request.body.keys()], ["provider", "model", "image"]);
  const image = request.body.get("image");
  assert(image instanceof File);
  assert.equal(image.name, "photo.jpg");
  assert.deepEqual(request.headers, {
    "X-Detective": "web",
    "X-Photo-Consent": "confirmed",
    "X-Provider-Key": "dummy-key",
  });
  assert.equal(request.credentials, "same-origin");
  assert.equal(request.redirect, "error");
  const payload = await new Response(request.body).text();
  assert.doesNotMatch(payload, /private-|dummy-key/);
  assert.deepEqual(
    photoRequest(photo, { ...model, provider: "ollama" }, signal).headers,
    { "X-Detective": "web", "X-Photo-Consent": "confirmed" },
  );
});

test("手动最高思考档位只在显式选择时发送 thinking 字段", () => {
  const photo = new File(["synthetic"], "private-place.jpg", {
    type: "image/jpeg",
  });
  const { signal } = new AbortController();
  const model = createModel("openai");

  const auto = photoRequest(photo, model, signal);
  assert.deepEqual([...auto.body.keys()], ["provider", "model", "image"]);
  assert.equal(auto.body.get("thinking"), null);

  const forced = photoRequest(photo, { ...model, thinking: "highest" }, signal);
  assert.deepEqual([...forced.body.keys()], [
    "provider",
    "model",
    "thinking",
    "image",
  ]);
  assert.equal(forced.body.get("thinking"), "highest");
});

test("analyzePhoto 保留最高的显式请求标记与响应的思考档位及来源", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const sent =
      init?.body instanceof FormData ? init.body.get("thinking") : null;
    return new Response(
      JSON.stringify({
        candidates: [
          { address: [{ label: "city", value: "杭州" }], confidence: 0.8 },
        ],
        durationMs: 12,
        thinkingSetting: "high",
        thinkingChoice: sent === "highest" ? "highest" : "auto",
        thinkingSource: "declared",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;
  try {
    const { signal } = new AbortController();
    const photo = new File(["synthetic"], "private-place.jpg", {
      type: "image/jpeg",
    });
    const result = await analyzePhoto(
      photo,
      { ...createModel("openai"), thinking: "highest" },
      signal,
    );
    assert.equal(result.thinkingRequest, "highest");
    assert.equal(result.thinkingSetting, "high");
    assert.equal(result.thinkingChoice, "highest");
    assert.equal(result.thinkingSource, "declared");
    const auto = await analyzePhoto(photo, createModel("openai"), signal);
    assert.equal(auto.thinkingRequest, undefined);
    assert.equal(auto.thinkingChoice, "auto");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("analyzePhoto 将安全的模型解析诊断透传到失败结果", async () => {
  const originalFetch = globalThis.fetch;
  const diagnostic = {
    code: "invalid_first_candidate",
    candidateCount: 2,
    candidateCountCapped: false,
    firstCandidate: {
      shape: "object",
      addressType: "array",
      normalizedAddressCount: 0,
      addressEntryCount: 1,
      recognizedLabelCount: 0,
      nonEmptyValueCount: 0,
      placeholderValueCount: 0,
      invalidValueCount: 0,
      invalidEntryCount: 0,
      gpsFieldPresent: true,
      gpsValid: false,
      reasons: ["address_labels_unrecognized", "gps_missing_or_invalid"],
    },
  } as const;
  globalThis.fetch = (async () => new Response(JSON.stringify({
    error: "安全诊断测试",
    diagnostic,
  }), { status: 502, headers: { "Content-Type": "application/json" } })) as typeof fetch;
  try {
    const { signal } = new AbortController();
    const photo = new File(["synthetic"], "private-place.jpg", { type: "image/jpeg" });
    const result = await analyzePhoto(photo, createModel("openai"), signal);
    assert.equal(result.error, "安全诊断测试");
    assert.deepEqual(result.diagnostic, diagnostic);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("通用 API 错误仅保留白名单结构诊断", async () => {
  const originalFetch = globalThis.fetch;
  const diagnostic = {
    code: "invalid_first_candidate",
    candidateCount: 2,
    candidateCountCapped: false,
    privateLocation: "PRIVATE_PLACE_SENTINEL",
    firstCandidate: {
      shape: "object",
      addressType: "array",
      normalizedAddressCount: 0,
      addressEntryCount: 1,
      recognizedLabelCount: 0,
      nonEmptyValueCount: 0,
      placeholderValueCount: 0,
      invalidValueCount: 0,
      invalidEntryCount: 0,
      gpsFieldPresent: true,
      gpsValid: false,
      reasons: ["address_labels_unrecognized", "gps_missing_or_invalid"],
      raw: "DO_NOT_FORWARD",
    },
  };
  globalThis.fetch = (async () => new Response(JSON.stringify({
    error: "模型响应没有有效首选。",
    diagnostic,
  }), { status: 502, headers: { "Content-Type": "application/json" } })) as typeof fetch;
  try {
    await assert.rejects(api("photos/test/analyze"), (err: unknown) => {
      assert(err instanceof ApiError);
      assert.equal(err.message, "模型响应没有有效首选。");
      assert.equal(err.diagnostic?.code, "invalid_first_candidate");
      assert(!JSON.stringify(err.diagnostic).includes("PRIVATE_PLACE_SENTINEL"));
      assert(!JSON.stringify(err.diagnostic).includes("DO_NOT_FORWARD"));
      return true;
    });
    assert.equal(isAnalysisDiagnostic({ ...diagnostic, candidateCount: 129 }), false);
    assert.equal(
      sanitizeAnalysisDiagnostic({
        ...diagnostic,
        firstCandidate: {
          ...diagnostic.firstCandidate,
          reasons: ["private upstream detail"],
        },
      }),
      undefined,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("主榜只看首选，保留并列名次，失败项不参与", () => {
  const country = createPart("国家", "中国");
  const city = createPart("城市", "杭州");
  const guess = (value: string) => ({
    address: [
      { label: "country", value: "中国" },
      { label: "city", value },
    ],
    confidence: 0.9,
  });
  const outcomes: Outcome[] = [
    {
      id: "a",
      provider: "ollama",
      model: "a",
      candidates: [guess("宁波"), guess("杭州")],
    },
    { id: "b", provider: "ollama", model: "b", candidates: [guess("杭州")] },
    {
      id: "c",
      provider: "ollama",
      model: "c",
      candidates: [],
      error: "failed",
    },
  ];
  const ranked = leaderboard(outcomes, [country, city]);
  assert.deepEqual(
    ranked.map((row) => [row.id, row.primary.score]),
    [
      ["b", 100],
      ["a", 50],
    ],
  );
  assert.equal(ranked[1].predictions[0].index, 1);
  assert.deepEqual(
    leaderboard(outcomes, [country]).map((row) => row.primary.score),
    [100, 100],
  );
  assert.equal(leaderboard(outcomes, [createPart("城市", "宁波")])[0].id, "a");
});

test("临时排名按同一模型历次成功的首选均分，失败不覆盖成绩，修改答案后全部重算", () => {
  const guess = (value: string) => ({address:[{label:"city",value}],confidence:0.7});
  const config = {id:"1",provider:"ollama" as const,model:"llava:7b"};
  const rows: Outcome[] = [
    {...config,candidates:[guess("上海"),guess("杭州")],durationMs:1200},
    {...config,candidates:[guess("上海")],durationMs:900},
    {...config,id:"new-row",candidates:[guess("杭州")],durationMs:20000},
    {...config,candidates:[],error:"failed"},
    {...config,provider:"compatible",candidates:[guess("杭州")]},
  ];
  const board = leaderboard(rows,[createPart("城市","杭州")]);
  assert.equal(board.length,2);
  assert.equal(board[0].provider,"compatible");
  assert.equal(board[1].score,100/3);
  assert.equal(board[1].typicalMs,1200);
  assert.equal(board[1].history.length,3);
  assert.equal(leaderboard(rows,[createPart("城市","上海")])[0].score,200/3);
});

test("相同模型去除首尾空格后禁止重复，允许跨服务商同名对比", () => {
  const model = createModel("openai");
  assert(
    hasDuplicateModels([model, { ...model, model: " " + model.model + " " }]),
  );
  assert(!hasDuplicateModels([model, { ...model, provider: "openrouter" }]));
});

test("自定义中转始终显式发送协议头，请求携带规范化根地址", () => {
  const photo = new File(["synthetic"], "private-place.jpg", {
    type: "image/jpeg",
  });
  const { signal } = new AbortController();
  const relay = {
    ...createModel("compatible"),
    model: "vision-model",
    baseUrl: "https://relay.example.com/v1/chat/completions/",
    key: "dummy-key",
  };
  const chat = photoRequest(photo, { ...relay, relayProtocol: "chat" }, signal);
  assert.deepEqual(chat.headers, {
    "X-Detective": "web",
    "X-Photo-Consent": "confirmed",
    "X-Provider-Base-URL": "https://relay.example.com/v1",
    "X-Relay-Protocol": "chat",
    "X-Provider-Key": "dummy-key",
  });

  const responses = photoRequest(
    photo,
    { ...relay, relayProtocol: "responses" },
    signal,
  );
  assert.deepEqual(responses.headers, {
    "X-Detective": "web",
    "X-Photo-Consent": "confirmed",
    "X-Provider-Base-URL": "https://relay.example.com/v1",
    "X-Relay-Protocol": "responses",
    "X-Provider-Key": "dummy-key",
  });

  // A complete /responses URL implies responses when no explicit choice is set.
  const inferred = photoRequest(
    photo,
    { ...relay, baseUrl: "https://relay.example.com/v1/responses/" },
    signal,
  );
  assert.equal(
    (inferred.headers as Record<string, string>)["X-Relay-Protocol"],
    "responses",
  );
  // Explicit chat sends both the normalized root and an explicit chat header,
  // so a URL ending in /responses cannot override the user's choice.
  const explicitChat = photoRequest(
    photo,
    {
      ...relay,
      baseUrl: "https://relay.example.com/v1/responses/",
      relayProtocol: "chat",
    },
    signal,
  );
  assert.equal(
    (explicitChat.headers as Record<string, string>)["X-Relay-Protocol"],
    "chat",
  );
  assert.equal(
    (explicitChat.headers as Record<string, string>)["X-Provider-Base-URL"],
    "https://relay.example.com/v1",
  );
  // A site-default compatible relay (no base URL on the client) still states
  // chat explicitly instead of relying on the server default.
  const siteDefault = photoRequest(
    photo,
    { ...relay, baseUrl: undefined },
    signal,
  );
  assert.equal(
    (siteDefault.headers as Record<string, string>)["X-Relay-Protocol"],
    "chat",
  );
  assert.equal(
    (siteDefault.headers as Record<string, string>)["X-Provider-Base-URL"],
    undefined,
  );

  // Non-compatible providers never receive relay-only headers.
  const builtIn = photoRequest(
    photo,
    {
      ...createModel("openai"),
      baseUrl: "https://relay.example.com/v1",
      relayProtocol: "responses",
    },
    signal,
  );
  assert.equal(
    (builtIn.headers as Record<string, string>)["X-Relay-Protocol"],
    undefined,
  );
  assert.equal(
    (builtIn.headers as Record<string, string>)["X-Provider-Base-URL"],
    undefined,
  );
});

test("目录与预检共用的中转请求头始终显式声明协议", () => {
  assert.deepEqual(
    relayRequestHeaders({
      provider: "compatible",
      baseUrl: "https://relay.example.com/v1/chat/completions/",
      relayProtocol: "chat",
    }),
    {
      "X-Provider-Base-URL": "https://relay.example.com/v1",
      "X-Relay-Protocol": "chat",
    },
  );
  assert.deepEqual(
    relayRequestHeaders({
      provider: "compatible",
      baseUrl: "https://relay.example.com/v1",
      relayProtocol: "responses",
    }),
    {
      "X-Provider-Base-URL": "https://relay.example.com/v1",
      "X-Relay-Protocol": "responses",
    },
  );
  // Site-default compatible relays have no base URL in the browser, but still
  // state chat explicitly; a URL ending in /responses defaults to responses.
  assert.deepEqual(relayRequestHeaders({ provider: "compatible" }), {
    "X-Relay-Protocol": "chat",
  });
  assert.deepEqual(
    relayRequestHeaders({ provider: "compatible", relayProtocol: "responses" }),
    { "X-Relay-Protocol": "responses" },
  );
  assert.deepEqual(
    relayRequestHeaders({
      provider: "compatible",
      baseUrl: "https://relay.example.com/v1/responses/",
      relayProtocol: "chat",
    }),
    {
      "X-Provider-Base-URL": "https://relay.example.com/v1",
      "X-Relay-Protocol": "chat",
    },
  );
  assert.deepEqual(
    relayRequestHeaders({ provider: "openai", relayProtocol: "responses" }),
    {},
  );
});

test("临时排名与查重按规范化中转地址和协议区分，非兼容模型不受影响", () => {
  const relay = {
    id: "relay-a",
    provider: "compatible" as const,
    model: "vision-model",
    key: "",
    baseUrl: "https://relay-a.example.com",
    relayProtocol: "chat" as const,
  };
  const sameRelay = {
    ...relay,
    id: "relay-a-full",
    baseUrl: "https://relay-a.example.com/v1/chat/completions/",
  };
  const responses = {
    ...relay,
    id: "relay-a-responses",
    baseUrl: "https://relay-a.example.com/v1/responses/",
    relayProtocol: "responses" as const,
  };
  const otherRelay = {
    ...relay,
    id: "relay-b",
    baseUrl: "https://relay-b.example.com/v1",
  };
  assert(hasDuplicateModels([relay, sameRelay]));
  assert(!hasDuplicateModels([relay, responses]));
  assert(!hasDuplicateModels([relay, otherRelay]));
  assert(
    !hasDuplicateModels([
      { ...relay, baseUrl: undefined },
      { ...relay, baseUrl: undefined, relayProtocol: "responses" },
    ]),
  );
  assert(
    hasDuplicateModels([
      { ...relay, baseUrl: undefined, relayProtocol: "chat" },
      { ...relay, baseUrl: undefined },
    ]),
  );
  assert(
    hasDuplicateModels([
      { ...relay, baseUrl: "https://relay-a.example.com/gateway" },
      {
        ...relay,
        baseUrl: "https://relay-a.example.com/gateway/chat/completions/",
      },
    ]),
  );

  const builtIn = {
    id: "built-in",
    provider: "openai" as const,
    model: "gpt-4.1-mini",
    key: "",
  };
  assert(
    hasDuplicateModels([
      builtIn,
      { ...builtIn, id: "built-in-responses", relayProtocol: "responses" },
    ]),
  );

  const guess = (value: string) => ({
    address: [{ label: "city", value }],
    confidence: 0.8,
  });
  const outcomes: Outcome[] = [
    { ...relay, candidates: [guess("杭州")] },
    { ...sameRelay, candidates: [guess("杭州")] },
    { ...responses, candidates: [guess("宁波")] },
    { ...otherRelay, candidates: [guess("宁波")] },
  ];
  const board = leaderboard(outcomes, [createPart("城市", "杭州")]);
  assert.equal(board.length, 3);
  const chatGroup = board.find((row) =>
    row.history.some((entry) => entry.id === "relay-a"),
  )!;
  assert.deepEqual(
    chatGroup.history.map((entry) => entry.id),
    ["relay-a", "relay-a-full"],
  );
  assert.equal(chatGroup.score, 100);
  assert.equal(
    board.find((row) => row.history.some((entry) => entry.id === "relay-a-responses"))!
      .score,
    0,
  );
  assert.equal(
    board.find((row) => row.history.some((entry) => entry.id === "relay-b"))!.score,
    0,
  );

  // Legacy non-compatible records keep grouping without relay protocol fields.
  const builtInBoard = leaderboard(
    [
      { ...builtIn, id: "a", candidates: [guess("杭州")] },
      {
        ...builtIn,
        id: "b",
        relayProtocol: "responses",
        candidates: [guess("宁波")],
      },
    ],
    [createPart("城市", "杭州")],
  );
  assert.equal(builtInBoard.length, 1);
  assert.equal(builtInBoard[0].history.length, 2);
});

test("分析结果保留自定义中转的规范化地址与有效协议", async () => {
  const originalFetch = globalThis.fetch;
  const calls: { init?: RequestInit }[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ init });
    return new Response(
      JSON.stringify({
        candidates: [
          {
            address: [{ label: "city", value: "杭州" }],
            confidence: 0.8,
          },
        ],
        durationMs: 12,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;
  try {
    const { signal } = new AbortController();
    const photo = new File(["synthetic"], "private-place.jpg", {
      type: "image/jpeg",
    });
    const result = await analyzePhoto(
      photo,
      {
        ...createModel("compatible"),
        model: "vision-model",
        baseUrl: "https://relay.example.com/v1/responses/",
        relayProtocol: "responses",
        key: "dummy-key",
      },
      signal,
    );
    assert.equal(result.baseUrl, "https://relay.example.com/v1");
    assert.equal(result.relayProtocol, "responses");
    assert.equal(
      (calls[0].init?.headers as Record<string, string>)["X-Relay-Protocol"],
      "responses",
    );

    const builtIn = await analyzePhoto(
      photo,
      {
        ...createModel("openai"),
        baseUrl: "https://relay.example.com/v1/responses",
        relayProtocol: "responses",
      },
      signal,
    );
    assert.equal(builtIn.baseUrl, undefined);
    assert.equal(builtIn.relayProtocol, undefined);
    assert.equal(
      (calls[1].init?.headers as Record<string, string>)["X-Relay-Protocol"],
      undefined,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("分段地址兼容中文短横线、换行、自定义标签、国际地名和带连字符的门牌", () => {
  assert.deepEqual(
    splitAddress("中国-浙江省-杭州市-西湖区").map((row) => row.value),
    ["中国", "浙江省", "杭州市", "西湖区"],
  );
  assert.deepEqual(
    splitAddress("国家：法国\n城市: Aix-en-Provence\n门牌号：12-14"),
    [
      { label: "国家", value: "法国" },
      { label: "城市", value: "Aix-en-Provence" },
      { label: "门牌号", value: "12-14" },
    ],
  );
  assert.equal(splitAddress("美国, 加州, 洛杉矶").length, 3);
  assert.equal(splitAddress("  ").length, 0);
});

test("浏览器内置国家名可识别两位地区代码及中英文", () => {
  for (const [expected, value] of [
    ["西班牙", "ES"],
    ["巴西", "Brazil"],
    ["JP", "日本"],
    ["意大利", "Italy"],
  ]) {
    const result = scoreCandidate(
      { address: [{ label: "country", value }], confidence: 0.5 },
      [createPart("国家", expected)],
    );
    assert.equal(result.score, 100);
  }
});

test("Magpie 的已声明思考档位逐字进入 thinking 字段并携带协议头", () => {
  const photo = new File(["synthetic"], "private-place.jpg", {
    type: "image/jpeg",
  });
  const { signal } = new AbortController();
  const model = {
    ...createModel("magpie"),
    model: "auto/gpt-6.1-sol",
    thinking: "low" as const,
    relayProtocol: "responses" as const,
  };
  const request = photoRequest(photo, model, signal);
  assert.equal(request.body instanceof FormData, true);
  assert.equal((request.body as FormData).get("thinking"), "low");
  assert.equal((request.body as FormData).get("provider"), "magpie");
  const headers = request.headers as Record<string, string>;
  assert.equal(headers["X-Relay-Protocol"], "responses");
  assert.equal(headers["X-Provider-Base-URL"], undefined);
});

test("思考回执区分已声明的具体档位与未验证状态", async () => {
  const { thinkingReceiptSuffix } = await import("../src/analysis.ts");
  assert.equal(thinkingReceiptSuffix("auto"), "");
  assert.match(thinkingReceiptSuffix("low", false), /已请求思考档位 low（服务端解析）/);
  assert.match(thinkingReceiptSuffix("low", false), /厂商执行未验证/);
  assert.match(thinkingReceiptSuffix("highest"), /请求最高兼容档位（服务端解析）/);
});
