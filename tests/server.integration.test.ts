import assert from "node:assert/strict";
import { app, responseSchema } from "../server/app.ts";
import { providerIds, providers, promptVersion } from "../server/catalog.ts";
import { EventEmitter, once } from "node:events";
import http from "node:http";
import net from "node:net";
import test from "node:test";
import sharp from "sharp";

type RecordedRequest = {
  path: string | undefined;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown> | null;
  rawBody: string;
};

const candidates = {
  candidates: [
    {
      address: [
        { label: "country", value: "中国 (China)" },
        { label: "region", value: "浙江省 (Zhejiang)" },
        { label: "city", value: "杭州市 (Hangzhou)" },
        { label: "district", value: "西湖区 (Xihu)" },
      ],
      confidence: 0.68,
      gps: { lat: 30.254, lng: 120.191 },
      reasoning: "景观和建筑与当地环境相符。",
    },
  ],
};

async function listen(server: net.Server | http.Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

async function createImageWithExif() {
  return sharp({
    create: {
      width: 96,
      height: 64,
      channels: 3,
      background: { r: 80, g: 120, b: 95 },
    },
  })
    .jpeg({ quality: 90 })
    .withMetadata({
      exif: {
        IFD0: {
          Make: "PRIVATE_TEST_CAMERA",
          ImageDescription: "PRIVATE_TEST_EXIF_LOCATION",
        },
      },
    })
    .toBuffer();
}

async function createForm(image: Buffer, provider: string, model: string) {
  const form = new FormData();
  form.append("provider", provider);
  form.append("model", model);
  form.append("image", new Blob([image], { type: "image/jpeg" }), "photo.jpg");
  return form;
}

test(
  "all provider adapters redact image metadata and never forward the supplied address",
  { timeout: 20_000 },
  async (t) => {
    const requests: RecordedRequest[] = [];
    const progress = new EventEmitter();
    let nextResponse: "slow" | "error" | "empty-candidates" | "invalid-first" | undefined;
    const mockProvider = http.createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> | null = null;
      try {
        body = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        // Assertions below report invalid provider request formats.
      }
      requests.push({
        path: request.url,
        headers: request.headers,
        body,
        rawBody,
      });

      if (nextResponse === "slow") {
        nextResponse = undefined;
        response.once("close", () => progress.emit("closed"));
        progress.emit("started");
        return;
      }
      if (nextResponse === "error") {
        nextResponse = undefined;
        response.writeHead(401, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({ error: { message: "hidden upstream text" } }),
        );
        return;
      }

      const responseMode = nextResponse;
      const result = responseMode === "empty-candidates"
        ? JSON.stringify({ candidates: [] })
        : responseMode === "invalid-first"
          ? JSON.stringify({
              candidates: [
                { address: [{ label: "unsupported-private-label", value: "PRIVATE_PLACE_SENTINEL" }], gps: { lat: 91, lng: 0 } },
                candidates.candidates[0],
              ],
            })
          : JSON.stringify(candidates);
      if (responseMode === "empty-candidates" || responseMode === "invalid-first")
        nextResponse = undefined;
       let payload: unknown;
       if (request.url?.endsWith("/models")) {
         payload = {data:[{id:"directory-only"},{id:"bad id"},{id:"relayv1:spoof--relay-0123456789abcdef"}]};
      } else if (request.url === "/compatible/v1/chat/completions") {
        payload = { choices: [{ message: { content: [{type:"text", text:result}] } }] };
      } else if (request.url?.endsWith("/v1/chat/completions")) {
        payload = { choices: [{ message: { content: result } }] };
      } else if (request.url?.endsWith("/responses")) {
        payload = {
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: result }],
            },
          ],
        };
      } else if (request.url === "/anthropic/v1/messages") {
        payload = {
          content: [
            {
              type: "text",
              text: `Model response\n\`\`\`json\n${result}\n\`\`\``,
            },
          ],
        };
      } else if (
        request.url === `/gemini/v1beta/models/${providers.gemini.model}:streamGenerateContent?alt=sse`
      ) {
        payload = { candidates: [{ content: { parts: [{ text: result }] } }] };
      } else if (request.url === "/api/chat") {
        payload = { message: { content: result }, done: true };
      } else {
        response.writeHead(404).end();
        return;
      }

      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          ...(payload as object),
          model: "vision-release",
          system_fingerprint: "fp_123",
          ...(request.url?.includes("/gemini/")
            ? { modelVersion: "gemini-release" }
            : {}),
        }),
      );
    });

    const upstreamOrigin = await listen(mockProvider);
    const server = http.createServer(app);
    t.after(() => {
      server.close();
      server.closeAllConnections();
      mockProvider.close();
      mockProvider.closeAllConnections();
    });
    const origin = await listen(server);
    for (const id of providerIds) {
      const path =
        id === "ollama"
          ? ""
          : id === "gemini"
            ? "/gemini/v1beta"
            : "/" + id + "/v1";
      process.env[id.toUpperCase() + "_BASE_URL"] = upstreamOrigin + path;
      process.env[id.toUpperCase() + "_API_KEY"] = "";
    }
    const registered = await fetch(origin+"/api/register", {
      method:"POST",headers:{"Content-Type":"application/json","X-Detective":"web"},
      body:JSON.stringify({name:"适配测试",password:"temporary-password"}),
    });
    assert.equal(registered.status,200);
    const cookie=registered.headers.get("set-cookie")!.split(";")[0];
    const consent = { cookie, "X-Detective":"web", "X-Photo-Consent": "confirmed" };
    const image = await createImageWithExif();
    const originalMetadata = await sharp(image).metadata();
    assert(originalMetadata.exif && originalMetadata.exif.length > 0);

    const realAddressSecret = "PRIVATE_REAL_ADDRESS_SENTINEL";
    const providerCases = [
      {
        provider: "openai",
        model: providers.openai.model,
        apiKey: "openai-test-key",
        path: "/openai/v1/chat/completions",
        getImage(request: RecordedRequest) {
          assert.equal(request.headers.authorization, "Bearer openai-test-key");
          const messages = request.body?.messages as Array<{
            content: Array<Record<string, { url: string }>>;
          }>;
          const imagePart = messages[0].content.find((part) => part.image_url);
          assert(
            imagePart &&
              imagePart.image_url.url.startsWith("data:image/jpeg;base64,"),
          );
          return imagePart.image_url.url.split(",")[1];
        },
      },
      {
        provider: "anthropic",
        model: providers.anthropic.model,
        apiKey: "anthropic-test-key",
        path: "/anthropic/v1/messages",
        getImage(request: RecordedRequest) {
          assert.equal(request.headers["x-api-key"], "anthropic-test-key");
          const messages = request.body?.messages as Array<{
            content: Array<{
              type: string;
              source?: { media_type: string; data: string };
            }>;
          }>;
          const imagePart = messages[0].content.find(
            (part) => part.type === "image",
          );
          assert(imagePart?.source);
          assert.equal(imagePart.source.media_type, "image/jpeg");
          return imagePart.source.data;
        },
      },
      {
        provider: "gemini",
        model: providers.gemini.model,
        apiKey: "gemini-test-key",
        path: `/gemini/v1beta/models/${providers.gemini.model}:streamGenerateContent?alt=sse`,
        getImage(request: RecordedRequest) {
          assert.equal(request.headers["x-goog-api-key"], "gemini-test-key");
          const contents = request.body?.contents as Array<{
            parts: Array<{ inlineData?: { mimeType: string; data: string } }>;
          }>;
          const imagePart = contents[0].parts.find((part) => part.inlineData);
          assert.equal(imagePart?.inlineData?.mimeType, "image/jpeg");
          return imagePart?.inlineData?.data ?? "";
        },
      },
      {
        provider: "ollama",
        model: providers.ollama.model,
        apiKey: "",
        path: "/api/chat",
        getImage(request: RecordedRequest) {
          const messages = request.body?.messages as Array<{
            images: string[];
          }>;
          assert.equal(request.body?.stream, false);
          return messages[0].images[0];
        },
      },
    ];

    for (const provider of providerIds) {
      if (providerCases.some(row=>row.provider===provider)) continue;
      providerCases.push({
        ...providerCases[0],
        provider,
        model: provider === "compatible" ? "gpt-4o-mini" : providers[provider].model,
        path: "/" + provider + "/v1/chat/completions",
      });
    }
    process.env.COMPATIBLE_BASE_URL=upstreamOrigin+"/compatible/v1/chat/completions/";
    const catalog = await fetch(origin + "/api/providers");
    assert.equal(catalog.headers.get("cache-control"), "no-store, max-age=0");
    assert.deepEqual(
      Object.keys((await catalog.json()) as object),
      providerIds,
    );
    const declined = await fetch(origin + "/api/analyze", {
      method: "POST",
      headers: {cookie,"X-Detective":"web"},
      body: await createForm(image, "ollama", providers.ollama.model),
    });
    assert.equal(declined.status, 403);
    for (const route of ["analyze","photos/not-saved/analyze","models/check","models/catalog"]) {
      const anonymous = await fetch(origin + "/api/"+route, {
        method:"POST", headers:{"X-Detective":"web","X-Photo-Consent":"confirmed"},
        body:await createForm(image,"ollama",providers.ollama.model),
      });
      assert.equal(anonymous.status,401,route);
    }
    const unlisted = await fetch(origin+"/api/analyze", {
      method:"POST",headers:consent,body:await createForm(image,"ollama","user-chosen-model"),
    });
    assert.equal(unlisted.status,400);
    assert.match((await unlisted.json()).error,/列表/);
    const prompt = await fetch(origin + "/api/prompt");
    assert.deepEqual(await prompt.json(), {
      text: responseSchema,
      version: promptVersion,
    });
    const preflightHeaders = {
      cookie,
      "Content-Type": "application/json",
      "X-Detective": "web",
      "X-Model-Consent": "check",
    };
    for (const [headers, body, expected] of [
      [preflightHeaders, {provider:"ollama", model:"user-chosen-model"}, 400],
      [
        { ...preflightHeaders, "X-Model-Consent": "" },
        { provider: "ollama", model: "m" },
        403,
      ],
      [
        preflightHeaders,
        { provider: "ollama", model: "m", address: realAddressSecret },
        400,
      ],
      [
        preflightHeaders,
        { provider: "ollama", model: "m", prompt: "override" },
        400,
      ],
      [
        preflightHeaders,
        { provider: "ollama", model: "m", gps: { lat: 1, lng: 2 } },
        400,
      ],
    ] as const) {
      const check = await fetch(origin + "/api/models/check", {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      assert.equal(check.status, expected);
    }
    assert.equal(requests.length, 0);
    const other = await fetch(origin+"/api/register", {
      method:"POST",headers:{"Content-Type":"application/json","X-Detective":"web"},
      body:JSON.stringify({name:"其他测试",password:"other-test-password"}),
    });
    assert.equal(other.status,200);
    const otherCookie=other.headers.get("set-cookie")!.split(";")[0];
    const lookup = (action:"check"|"catalog", session=cookie, key="test-one") => fetch(origin+"/api/models/"+action,{
      method:"POST", headers:{...preflightHeaders,cookie:session,"X-Model-Consent":action,"X-Provider-Key":key},
      body:JSON.stringify({provider:"compatible",...(action==="check" ? {model:"directory-only"} : {})}),
    });
    assert.equal((await lookup("check")).status,400);
    const directory=await lookup("catalog");
    assert.equal(directory.status,200);
    assert.deepEqual((await directory.json()).models,["directory-only"]);
    assert.equal(requests.at(-1)?.path,"/compatible/v1/models");
    assert.equal((await lookup("check",otherCookie)).status,400);
    assert.equal((await lookup("check",cookie,"test-two")).status,400);
    assert.equal(requests.length,1);
    assert.equal((await lookup("check")).status,200);
    assert.equal(requests.at(-1)?.path,"/compatible/v1/chat/completions");
    process.env.COMPATIBLE_BASE_URL=upstreamOrigin;
    assert.equal((await lookup("check")).status,400);
    assert.equal((await lookup("catalog")).status,200);
    assert.equal(requests.at(-1)?.path,"/v1/models");
    assert.equal((await lookup("check")).status,200);
    assert.equal(requests.at(-1)?.path,"/v1/chat/completions");
    assert.equal(requests.length,4);
    // A test user may supply a private compatible relay for this request only.
    // It must use the supplied key (never the server's env key), and the same
    // normalized prefix must be used for both directory and inference.
    const customBase = upstreamOrigin + "/custom/v1/chat/completions/";
    const customHeaders = {
      ...preflightHeaders,
      "X-Provider-Base-URL": customBase,
      "X-Provider-Key": "custom-user-key",
    };
    const customCatalog = await fetch(origin + "/api/models/catalog", {
      method: "POST",
      headers: { ...customHeaders, "X-Model-Consent": "catalog" },
      body: JSON.stringify({ provider: "compatible" }),
    });
    assert.equal(customCatalog.status, 200);
    assert.deepEqual((await customCatalog.json()).models, ["directory-only"]);
    assert.equal(requests.at(-1)?.path, "/custom/v1/models");
    const customCheck = await fetch(origin + "/api/models/check", {
      method: "POST",
      headers: { ...customHeaders, "X-Model-Consent": "check" },
      body: JSON.stringify({ provider: "compatible", model: "directory-only" }),
    });
    assert.equal(customCheck.status, 200);
    assert.equal(requests.at(-1)?.path, "/custom/v1/chat/completions");
    assert.equal(requests.at(-1)?.headers.authorization, "Bearer custom-user-key");
    const customMissingKey = await fetch(origin + "/api/models/catalog", {
      method: "POST",
      headers: { ...preflightHeaders, "X-Provider-Base-URL": customBase, "X-Model-Consent": "catalog" },
      body: JSON.stringify({ provider: "compatible" }),
    });
    assert.equal(customMissingKey.status, 400);
    const invalidCustom = await fetch(origin + "/api/models/catalog", {
      method: "POST",
      headers: {
        ...preflightHeaders,
        "X-Provider-Base-URL": "https://relay.example/v1?leak=1",
        "X-Provider-Key": "custom-user-key",
        "X-Model-Consent": "catalog",
      },
      body: JSON.stringify({ provider: "compatible" }),
    });
    assert.equal(invalidCustom.status, 400);
    const otherOverride = await fetch(origin + "/api/models/catalog", {
      method: "POST",
      headers: {
        ...preflightHeaders,
        "X-Provider-Base-URL": customBase,
        "X-Provider-Key": "openai-test-key",
        "X-Model-Consent": "catalog",
      },
      body: JSON.stringify({ provider: "openai" }),
    });
    assert.equal(otherOverride.status, 400);
    const customAnalyze = await fetch(origin + "/api/analyze", {
      method: "POST",
      headers: {
        ...consent,
        "X-Provider-Base-URL": customBase,
        "X-Provider-Key": "custom-user-key",
      },
      body: await createForm(image, "compatible", "gpt-4o-mini"),
    });
    assert.equal(customAnalyze.status, 200);
    assert.equal((await customAnalyze.json()).provider, "compatible");
    assert.equal(requests.at(-1)?.path, "/custom/v1/chat/completions");
    assert.equal(requests.at(-1)?.headers.authorization, "Bearer custom-user-key");

    const requestsBeforeNonCompatible = requests.length;
    const nonCompatibleAnalyze = await fetch(origin + "/api/analyze", {
      method: "POST",
      headers: {
        ...consent,
        "X-Provider-Base-URL": customBase,
        "X-Provider-Key": "openai-test-key",
      },
      body: await createForm(image, "openai", providers.openai.model),
    });
    assert.equal(nonCompatibleAnalyze.status, 400);
    assert.equal(requests.length, requestsBeforeNonCompatible);
    assert.equal(
      ((await nonCompatibleAnalyze.json()) as { error?: string }).error,
      "只有第三方中转服务允许填写自定义接收端。",
    );

    const savedForm = new FormData();
    savedForm.append("title", "挑战照片");
    savedForm.append("visible", "0");
    savedForm.append("image", new Blob([image], { type: "image/jpeg" }), "challenge.jpg");
    savedForm.append(
      "proof",
      JSON.stringify({
        version: 1,
        nonce: "0123456789abcdef01234567",
        ciphertext: Buffer.from("saved-photo-challenge-proof-0001").toString("base64"),
      }),
    );
    const savedResponse = await fetch(origin + "/api/photos", {
      method: "POST",
      headers: { cookie, "X-Detective": "web", "X-Photo-Consent": "store" },
      body: savedForm,
    });
    assert.equal(savedResponse.status, 201);
    const savedPhoto = (await savedResponse.json()) as { id: string };
    // A saved challenge may use a user-supplied relay. Its history is keyed by
    // an opaque receiver+protocol identifier, never by the address or the key.
    process.env.COMPATIBLE_API_KEY = "site-fallback-secret";
    requests.length = 0;
    const challengeUrl = origin + "/api/photos/" + savedPhoto.id + "/analyze";
    const challengeForm = (model = "gpt-4o-mini") => {
      const form = new FormData();
      form.append("provider", "compatible");
      form.append("model", model);
      return form;
    };
    const challengeHeaders = {
      ...consent,
      "X-Provider-Base-URL": customBase,
      "X-Provider-Key": "custom-user-key",
    };
    const challenge = (
      headers: Record<string, string> = challengeHeaders,
      model = "gpt-4o-mini",
    ) =>
      fetch(challengeUrl, {
        method: "POST",
        headers,
        body: challengeForm(model),
      });

    const savedMissingKey = await challenge({
      ...consent,
      "X-Provider-Base-URL": customBase,
    });
    assert.equal(savedMissingKey.status, 400);
    const savedMissingKeyText = await savedMissingKey.text();
    assert.match(savedMissingKeyText, /自己的 API Key/u);
    assert(!savedMissingKeyText.includes("site-fallback-secret"));
    assert.equal(requests.length, 0);

    const savedInvalidProtocol = await challenge({
      ...challengeHeaders,
      "X-Relay-Protocol": "grpc",
    });
    assert.equal(savedInvalidProtocol.status, 400);
    assert.equal(requests.length, 0);

    const savedReservedModel = await challenge(
      challengeHeaders,
      "relayv1:forged--relay-0123456789abcdef",
    );
    assert.equal(savedReservedModel.status, 400);
    assert.match(await savedReservedModel.text(), /保留格式/u);
    assert.equal(requests.length, 0);

    for (const [mode, expectedCode] of [
      ["empty-candidates", "empty_candidates"],
      ["invalid-first", "invalid_first_candidate"],
    ] as const) {
      nextResponse = mode;
      const beforeDiagnostic = requests.length;
      const diagnosticResponse = await challenge();
      const diagnosticBody = (await diagnosticResponse.json()) as {
        error?: string;
        diagnostic?: {
          code?: string;
          candidateCountCapped?: boolean;
          firstCandidate?: Record<string, unknown>;
        };
      };
      assert.equal(diagnosticResponse.status, 502, JSON.stringify(diagnosticBody));
      assert.equal(diagnosticBody.diagnostic?.code, expectedCode);
      assert.equal(
        requests.length,
        beforeDiagnostic + 1,
        "diagnostic failures must not retry upstream",
      );
      const safeBody = JSON.stringify(diagnosticBody);
      assert(!safeBody.includes("PRIVATE_PLACE_SENTINEL"));
      assert(!safeBody.includes("unsupported-private-label"));
      assert(!safeBody.includes("custom-user-key"));
      if (expectedCode === "empty_candidates")
        assert.match(diagnosticBody.error ?? "", /安全解析后未包含候选结果/u);
      else {
        assert.match(diagnosticBody.error ?? "", /首选无效/u);
        assert.match(diagnosticBody.error ?? "", /GPS 缺失或无效/u);
        assert.match(diagnosticBody.error ?? "", /地址标签不受支持/u);
        assert.equal(diagnosticBody.diagnostic?.candidateCountCapped, false);
        assert.equal(diagnosticBody.diagnostic?.firstCandidate?.gpsValid, false);
        const firstCandidate = diagnosticBody.diagnostic?.firstCandidate as Record<string, unknown>;
        assert.deepEqual(firstCandidate.reasons, ["address_labels_unrecognized", "gps_missing_or_invalid"]);
        assert.equal(firstCandidate.addressEntryCount, 1);
        assert.equal(firstCandidate.recognizedLabelCount, 0);
        assert.equal(firstCandidate.normalizedAddressCount, 0);
        assert.equal(firstCandidate.nonEmptyValueCount, 0);
        assert.equal(firstCandidate.placeholderValueCount, 0);
        assert.equal(firstCandidate.invalidValueCount, 0);
        assert.equal(firstCandidate.invalidEntryCount, 0);
      }
    }
    requests.length = 0;

    const firstChallenge = await challenge();
    assert.equal(firstChallenge.status, 200);
    const firstResult = (await firstChallenge.json()) as Record<string, any>;
    const firstStored = firstResult.model as string;
    assert.equal(firstResult.provider, "compatible");
    assert.equal(firstResult.recorded, true);
    assert.equal(firstResult.attempts, 1);
    assert.equal(firstResult.rawModel, "gpt-4o-mini");
    assert.equal(firstResult.storedModelId, firstStored);
    assert.match(firstStored, /^relayv1:/);
    assert.equal(firstResult.candidates.length, 1);
    assert.equal("evidence" in firstResult, false);
    assert(!firstStored.includes("custom-user-key"));
    assert(!firstStored.includes("site-fallback-secret"));
    assert(!firstStored.includes("custom"));
    assert(!firstStored.includes("127.0.0.1"));
    const firstReceipt = JSON.stringify(firstResult);
    for (const forbidden of [
      customBase,
      "custom-user-key",
      "site-fallback-secret",
      realAddressSecret,
      "hidden upstream text",
    ])
      assert(!firstReceipt.includes(forbidden), forbidden);
    assert.equal(requests.length, 1);
    const firstUpstream = requests.at(-1)!;
    assert.equal(firstUpstream.path, "/custom/v1/chat/completions");
    assert.equal(firstUpstream.headers.authorization, "Bearer custom-user-key");
    assert.equal(firstUpstream.headers.cookie, undefined);
    assert.equal(firstUpstream.body?.model, "gpt-4o-mini");
    assert(!firstUpstream.rawBody.includes(realAddressSecret));
    assert(!firstUpstream.rawBody.includes("custom-user-key"));

    const detailAfterFirst = (await (
      await fetch(origin + "/api/photos/" + savedPhoto.id, { headers: { cookie } })
    ).json()) as Record<string, any>;
    assert.equal(detailAfterFirst.results.length, 1);
    assert.equal(detailAfterFirst.results[0].provider, "compatible");
    assert.equal(detailAfterFirst.results[0].model, firstStored);
    assert(!JSON.stringify(detailAfterFirst).includes(customBase));
    assert(!JSON.stringify(detailAfterFirst).includes("custom-user-key"));
    assert(!JSON.stringify(detailAfterFirst).includes("site-fallback-secret"));

    const cachedAgain = await challenge();
    assert.equal(cachedAgain.status, 200);
    const cachedAgainResult = (await cachedAgain.json()) as Record<string, any>;
    assert.equal(cachedAgainResult.recorded, false);
    assert.equal(cachedAgainResult.attempts, 1);
    assert.equal(cachedAgainResult.model, firstStored);
    assert.equal(cachedAgainResult.rawModel, "gpt-4o-mini");
    assert.equal(requests.length, 1);

    const staleRepeat = await challenge({
      ...challengeHeaders,
      "X-Repeat-Run": "0",
    });
    assert.equal(staleRepeat.status, 409);
    assert.equal(requests.length, 1);

    nextResponse = "empty-candidates";
    const failedRepeat = await challenge({
      ...challengeHeaders,
      "X-Repeat-Run": "1",
    });
    const failedRepeatBody = (await failedRepeat.json()) as {
      diagnostic?: { code?: string };
    };
    assert.equal(failedRepeat.status, 502);
    assert.equal(failedRepeatBody.diagnostic?.code, "empty_candidates");
    assert.equal(requests.length, 2, "an explicit repeat makes exactly one new upstream call");

    const cachedAfterFailedRepeat = await challenge();
    assert.equal(cachedAfterFailedRepeat.status, 200);
    const cachedAfterFailedRepeatBody = (await cachedAfterFailedRepeat.json()) as Record<string, any>;
    assert.equal(cachedAfterFailedRepeatBody.recorded, false);
    assert.equal(cachedAfterFailedRepeatBody.attempts, 1);
    assert.equal(cachedAfterFailedRepeatBody.model, firstStored);
    assert.equal(requests.length, 2, "a failed repeat does not auto-retry and does not replace the prior success");

    const repeated = await challenge({
      ...challengeHeaders,
      "X-Repeat-Run": "1",
    });
    assert.equal(repeated.status, 200);
    const repeatedResult = (await repeated.json()) as Record<string, any>;
    assert.equal(repeatedResult.recorded, true);
    assert.equal(repeatedResult.attempts, 2);
    assert.equal(repeatedResult.model, firstStored);
    assert.equal(repeatedResult.rawModel, "gpt-4o-mini");
    assert.equal(requests.length, 3);
    assert.equal(requests.at(-1)?.body?.model, "gpt-4o-mini");

    const cachedAfterRepeat = await challenge();
    assert.equal(cachedAfterRepeat.status, 200);
    const cachedAfterRepeatResult = (await cachedAfterRepeat.json()) as Record<string, any>;
    assert.equal(cachedAfterRepeatResult.recorded, false);
    assert.equal(cachedAfterRepeatResult.attempts, 2);
    assert.equal(requests.length, 3);

    // A different spelling of the same receiver must resolve to the same ID.
    const sameReceiverAgain = await challenge({
      ...challengeHeaders,
      "X-Provider-Base-URL": upstreamOrigin + "/custom/v1",
    });
    assert.equal(sameReceiverAgain.status, 200);
    const sameReceiverAgainResult = (await sameReceiverAgain.json()) as Record<string, any>;
    assert.equal(sameReceiverAgainResult.recorded, false);
    assert.equal(sameReceiverAgainResult.attempts, 2);
    assert.equal(sameReceiverAgainResult.model, firstStored);
    assert.equal(requests.length, 3);

    const responsesHeaders = {
      ...challengeHeaders,
      "X-Relay-Protocol": "responses",
    };
    const responsesFirst = await challenge(responsesHeaders);
    assert.equal(responsesFirst.status, 200);
    const responsesResult = (await responsesFirst.json()) as Record<string, any>;
    const responsesStored = responsesResult.model as string;
    assert.equal(responsesResult.provider, "compatible");
    assert.equal(responsesResult.recorded, true);
    assert.equal(responsesResult.attempts, 1);
    assert.equal(responsesResult.rawModel, "gpt-4o-mini");
    assert.equal(responsesResult.storedModelId, responsesStored);
    assert.match(responsesStored, /^relayv1:/);
    assert.notEqual(responsesStored, firstStored);
    assert.equal(responsesResult.candidates.length, 1);
    assert.equal(requests.length, 4);
    const responsesUpstream = requests.at(-1)!;
    assert.equal(responsesUpstream.path, "/custom/v1/responses");
    assert.equal(responsesUpstream.headers.authorization, "Bearer custom-user-key");
    assert.equal(responsesUpstream.headers.cookie, undefined);
    assert.equal(responsesUpstream.body?.model, "gpt-4o-mini");
    assert.equal("messages" in (responsesUpstream.body ?? {}), false);
    const responsesInput = responsesUpstream.body?.input as Array<{
      role: string;
      content: Array<Record<string, unknown>>;
    }>;
    assert.equal(responsesInput[0].role, "user");
    assert.deepEqual(
      responsesInput[0].content.map((part) => part.type),
      ["input_text", "input_image"],
    );
    assert.equal(responsesInput[0].content[0].text, responseSchema);
    const responsesImageUrl = String(responsesInput[0].content[1].image_url);
    assert.match(responsesImageUrl, /^data:image\/jpeg;base64,/);
    const forwardedResponsesMetadata = await sharp(
      Buffer.from(responsesImageUrl.split(",")[1], "base64"),
    ).metadata();
    assert.equal(forwardedResponsesMetadata.exif, undefined);
    assert(!responsesUpstream.rawBody.includes(realAddressSecret));
    assert(!responsesUpstream.rawBody.includes("custom-user-key"));

    const responsesCached = await challenge(responsesHeaders);
    assert.equal(responsesCached.status, 200);
    const responsesCachedResult = (await responsesCached.json()) as Record<string, any>;
    assert.equal(responsesCachedResult.recorded, false);
    assert.equal(responsesCachedResult.attempts, 1);
    assert.equal(responsesCachedResult.model, responsesStored);
    assert.equal(requests.length, 4);

    const chatUnaffected = await challenge();
    assert.equal(chatUnaffected.status, 200);
    const chatUnaffectedResult = (await chatUnaffected.json()) as Record<string, any>;
    assert.equal(chatUnaffectedResult.recorded, false);
    assert.equal(chatUnaffectedResult.attempts, 2);
    assert.equal(chatUnaffectedResult.model, firstStored);
    assert.equal(requests.length, 4);

    const responsesRepeated = await challenge({
      ...responsesHeaders,
      "X-Repeat-Run": "1",
    });
    assert.equal(responsesRepeated.status, 200);
    const responsesRepeatedResult = (await responsesRepeated.json()) as Record<string, any>;
    assert.equal(responsesRepeatedResult.recorded, true);
    assert.equal(responsesRepeatedResult.attempts, 2);
    assert.equal(responsesRepeatedResult.model, responsesStored);
    assert.equal(requests.length, 5);
    assert.equal(requests.at(-1)?.path, "/custom/v1/responses");

    // The root domain normalizes to /v1 and is a distinct receiver.
    const otherReceiverHeaders = {
      ...consent,
      "X-Provider-Base-URL": upstreamOrigin + "/",
      "X-Provider-Key": "custom-user-key",
    };
    const otherReceiver = await challenge(otherReceiverHeaders);
    assert.equal(otherReceiver.status, 200);
    const otherResult = (await otherReceiver.json()) as Record<string, any>;
    const otherStored = otherResult.model as string;
    assert.equal(otherResult.recorded, true);
    assert.equal(otherResult.attempts, 1);
    assert.equal(otherResult.rawModel, "gpt-4o-mini");
    assert.match(otherStored, /^relayv1:/);
    assert.notEqual(otherStored, firstStored);
    assert.notEqual(otherStored, responsesStored);
    assert.equal(requests.length, 6);
    assert.equal(requests.at(-1)?.path, "/v1/chat/completions");
    assert.equal(requests.at(-1)?.headers.authorization, "Bearer custom-user-key");

    const otherReceiverAgain = await challenge({
      ...otherReceiverHeaders,
      "X-Provider-Base-URL": upstreamOrigin + "/v1/chat/completions/",
    });
    assert.equal(otherReceiverAgain.status, 200);
    const otherReceiverAgainResult = (await otherReceiverAgain.json()) as Record<string, any>;
    assert.equal(otherReceiverAgainResult.recorded, false);
    assert.equal(otherReceiverAgainResult.attempts, 1);
    assert.equal(otherReceiverAgainResult.model, otherStored);
    assert.equal(requests.length, 6);

    const detailAfterChallenges = (await (
      await fetch(origin + "/api/photos/" + savedPhoto.id, { headers: { cookie } })
    ).json()) as Record<string, any>;
    // Each attempt is a result row: chat 2 + responses 2 + other receiver 1.
    assert.equal(detailAfterChallenges.results.length, 5);
    for (const row of detailAfterChallenges.results) {
      assert.equal(row.provider, "compatible");
      assert.match(row.model, /^relayv1:/);
    }
    assert.deepEqual(
      new Set(detailAfterChallenges.results.map((row: any) => row.model)),
      new Set([firstStored, responsesStored, otherStored]),
    );
    const detailAfterChallengesText = JSON.stringify(detailAfterChallenges);
    for (const forbidden of [
      customBase,
      upstreamOrigin,
      "custom-user-key",
      "site-fallback-secret",
    ])
      assert(!detailAfterChallengesText.includes(forbidden), forbidden);
    for (const recorded of requests) {
      assert.equal(recorded.headers.authorization, "Bearer custom-user-key");
      assert(!recorded.rawBody.includes("site-fallback-secret"));
      assert(!recorded.rawBody.includes("custom-user-key"));
    }
    process.env.COMPATIBLE_API_KEY = "";
    process.env.COMPATIBLE_BASE_URL=upstreamOrigin+"/compatible/v1/chat/completions/";
    requests.length = 0;
    for (const item of providerCases) {
      const check = await fetch(origin + "/api/models/check", {
        method: "POST",
        headers: {
          ...preflightHeaders,
          ...(item.apiKey ? { "X-Provider-Key": item.apiKey } : {}),
        },
        body: JSON.stringify({ provider: item.provider, model: item.model }),
      });
      assert.equal(check.status, 200);
      assert.deepEqual(await check.json(), {
        reportedModel:
          item.provider === "gemini" ? "gemini-release" : "vision-release",
        fingerprint: "fp_123",
      });
      const preflight = requests.at(-1)!;
      assert.equal(preflight.path, item.path);
      assert.match(preflight.rawBody, /Reply with OK\./);
      assert.doesNotMatch(
        preflight.rawBody,
        /images|image_url|inlineData|private and is never included|PRIVATE_|gps/,
      );
    }
    assert.equal(requests.length, providerCases.length);
    requests.length = 0;
    for (const item of providerCases) {
      const response = await fetch(origin + "/api/analyze", {
        method: "POST",
        headers: {
          ...consent,
          ...(item.apiKey ? { "X-Provider-Key": item.apiKey } : {}),
        },
        body: await createForm(image, item.provider, item.model),
      });
      const result = (await response.json()) as {
        provider?: string;
        candidates?: Array<{
          address: Array<{ value: string }>;
          gps?: { lat: number; lng: number };
        }>;
        promptVersion?: string;
        error?: string;
      };

      assert.equal(response.status, 200, JSON.stringify(result));
      assert.equal(result.provider, item.provider);
      assert.equal(result.candidates?.length, 1);
      assert.equal(result.promptVersion, promptVersion);
      assert.equal("evidence" in result, false);
      assert.deepEqual(
        result.candidates?.[0].gps,
        candidates.candidates[0].gps,
      );
      assert.equal(requests.length, providerCases.indexOf(item) + 1);

      const upstreamRequest = requests.at(-1);
      assert(upstreamRequest);
      assert.equal(upstreamRequest.headers.cookie,undefined);
      assert.equal(upstreamRequest.path, item.path);
      assert(!upstreamRequest.rawBody.includes(realAddressSecret));
      assert(upstreamRequest.rawBody.includes("private and is never included"));
      assert.ok(
        upstreamRequest.rawBody.includes(JSON.stringify(responseSchema)),
        item.provider + " must use the same fixed prompt",
      );

      const forwardedImage = Buffer.from(
        item.getImage(upstreamRequest),
        "base64",
      );
      const forwardedMetadata = await sharp(forwardedImage).metadata();
      assert.equal(forwardedMetadata.format, "jpeg");
      assert.equal(forwardedMetadata.exif, undefined);
      assert.equal(forwardedMetadata.xmp, undefined);
      assert.equal(forwardedMetadata.iptc, undefined);
    }

    const beforeExtraField = requests.length;
    const extraAddressForm = await createForm(
      image,
      "ollama",
      providers.ollama.model,
    );
    extraAddressForm.append("address", realAddressSecret);
    const extraAddressResponse = await fetch(origin + "/api/analyze", {
      method: "POST",
      headers: consent,
      body: extraAddressForm,
    });
    const extraAddressResult = (await extraAddressResponse.json()) as {
      error?: string;
    };
    assert.equal(extraAddressResponse.status, 400);
    assert.match(extraAddressResult.error ?? "", /地址/u);
    assert.equal(requests.length, beforeExtraField);

    const missingKeyResponse = await fetch(origin + "/api/analyze", {
      method: "POST",
      headers: consent,
      body: await createForm(image, "openai", providers.openai.model),
    });
    const missingKeyResult = (await missingKeyResponse.json()) as {
      error?: string;
    };
    assert.equal(missingKeyResponse.status, 400);
    assert.match(missingKeyResult.error ?? "", /API Key/u);

    nextResponse="error";
    const invalidModelResponse = await fetch(origin + "/api/analyze", {
      method: "POST",
      headers: { ...consent, "X-Provider-Key": "openai-test-key" },
      body: await createForm(image, "openai", providers.openai.model),
    });
    const invalidModelResult = (await invalidModelResponse.json()) as {
      error?: string;
    };
    assert.equal(invalidModelResponse.status, 502);
    assert.match(invalidModelResult.error ?? "", /OpenAI 返回 HTTP 401/u);
    assert(
      !JSON.stringify(invalidModelResult).includes("hidden upstream text"),
    );

    const beforeRejected = requests.length;
    for (const [file, status] of [
      [Buffer.from("invalid"), 415],
      [Buffer.alloc(12 * 1024 * 1024 + 1), 400],
    ] as const) {
      const rejected = await fetch(origin + "/api/analyze", {
        method: "POST",
        headers: consent,
        body: await createForm(file, "ollama", providers.ollama.model),
      });
      assert.equal(rejected.status, status);
    }
    assert.equal(requests.length, beforeRejected);

    // Keep one upstream request open and verify that cancellation releases its slot.
    const controller = new AbortController();
    const started = once(progress, "started");
    const closed = once(progress, "closed");
    nextResponse="slow";
    const slow = fetch(origin + "/api/analyze", {
      method: "POST",
      headers: consent,
      signal: controller.signal,
      body: await createForm(image, "ollama", providers.ollama.model),
    });
    await started;
    const send = async () =>
      fetch(origin + "/api/analyze", {
        method: "POST",
        headers: consent,
        body: await createForm(image, "ollama", providers.ollama.model),
      });
    const busy = await send();
    assert.equal(busy.status, 429);
    assert.equal(requests.length, beforeRejected + 1);
    controller.abort();
    await assert.rejects(slow, { name: "AbortError" });
    await closed;
    const retry = await send();
    assert.equal(retry.status, 200);
  },
);

test(
  "compatible relay normalizes endpoints and supports safe Responses chat, preflight and errors",
  { timeout: 20_000 },
  async (t) => {
    const requests: RecordedRequest[] = [];
    let redirectHits = 0;
    const sentinels = {
      error: "UPSTREAM_PRIVATE_ERROR_SENTINEL",
      partial: "UPSTREAM_PRIVATE_PARTIAL_SENTINEL",
      refusal: "UPSTREAM_PRIVATE_REFUSAL_SENTINEL",
      nonJson: "UPSTREAM_PRIVATE_NON_JSON_SENTINEL",
    };
    const result = JSON.stringify(candidates);
    const mockProvider = http.createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> | null = null;
      try {
        body = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        // Assertions below report invalid provider request formats.
      }
      requests.push({
        path: request.url,
        headers: request.headers,
        body,
        rawBody,
      });
      const path = request.url ?? "";
      const authKey = String(request.headers.authorization ?? "").replace(
        /^Bearer\s+/i,
        "",
      );
      const json = (status: number, payload: unknown) => {
        response.writeHead(status, { "Content-Type": "application/json" });
        response.end(JSON.stringify(payload));
      };
      if (path === "/redirect-target") {
        redirectHits++;
        json(200, { ok: true });
        return;
      }
      if (
        path === "/redir/models" ||
        path === "/redir/v1/chat/completions" ||
        path === "/redir/v1/responses"
      ) {
        response.writeHead(302, { Location: "/redirect-target" }).end();
        return;
      }
      if (
        path === "/missing/models" ||
        path === "/unauth/models" ||
        path === "/down/models"
      ) {
        const status =
          path === "/missing/models"
            ? 404
            : path === "/unauth/models"
              ? 401
              : 500;
        json(status, { error: { message: sentinels.error } });
        return;
      }
      if (
        path === "/text/v1/models" ||
        path === "/text/v1/chat/completions" ||
        path === "/text/v1/responses"
      ) {
        response.writeHead(200, { "Content-Type": "text/plain" });
        response.end(sentinels.nonJson);
        return;
      }
      if (path === "/forbidden/models") {
        json(403, {
          error: {
            message: sentinels.error,
            type: "new_api_error",
            code: "endpoint_disabled",
          },
        });
        return;
      }
      if (path === "/forbidden-quota/models") {
        json(403, { error: { code: "insufficient_quota" } });
        return;
      }
      if (path === "/forbidden-unknown/models") {
        response.writeHead(403, { "Content-Type": "text/html" });
        response.end("<html><body>" + sentinels.error + "</body></html>");
        return;
      }
      if (path.endsWith("/models")) {
        json(200, {
          data: [
            { id: "directory-only" },
            { id: "bad id" },
            { id: "relayv1:spoof--relay-0123456789abcdef" },
            { id: "contains-key-" + authKey },
          ],
        });
        return;
      }
      const model = typeof body?.model === "string" ? body.model : "";
      if (path.endsWith("/chat/completions") || path.endsWith("/responses")) {
        if (model === "mistral-large-4-0") {
          json(403, { error: { message: sentinels.error } });
          return;
        }
        const structured403: Record<string, string> = {
          "grok-4.7": "endpoint_disabled",
          "glm-5.4": "model_not_allowed",
          "kimi-k3.1-pro": "access_denied",
          "qwen-vl-max-latest": "insufficient_quota",
          "qwen3-vl-plus": "image_not_supported",
          "deepseek-flash": "model_not_found",
          "MiniMax-M4": "invalid_image",
          "doubao-seed-2-1-pro-260915": "image_too_large",
          "deepseek-v4.1-flash-1214": "rate_limit_exceeded",
          "minimax/minimax-m4": "image_size_invalid",
        };
        if (structured403[model]) {
          json(403, {
            error: { message: sentinels.error, code: structured403[model] },
          });
          return;
        }
        if (model === "gemini-3.8-flash") {
          response.writeHead(403, { "Content-Type": "text/html" });
          response.end("<html>" + sentinels.error + "</html>");
          return;
        }
        if (model === "claude-opus-4-7") {
          json(404, { error: { message: sentinels.error } });
          return;
        }
        if (model === "claude-haiku-4-5") {
          json(401, { error: { message: sentinels.error } });
          return;
        }
        if (model === "gemini-2.5-flash") {
          json(500, { error: { message: sentinels.error } });
          return;
        }
      }
      if (path.endsWith("/chat/completions")) {
        json(200, {
          choices: [{ message: { content: result } }],
          model:
            model === "gpt-4o" ? "leak-" + authKey : "vision-release",
          system_fingerprint: "fp_123",
        });
        return;
      }
      if (path.endsWith("/responses")) {
        if (model === "gpt-5.4") {
          json(200, {
            status: "incomplete",
            incomplete_details: { reason: "max_output_tokens" },
            model: "vision-release",
            output: [
              {
                type: "message",
                role: "assistant",
                content: [
                  {
                    type: "output_text",
                    text: "partial " + sentinels.partial,
                  },
                ],
              },
            ],
          });
          return;
        }
        if (model === "gpt-5.5") {
          json(200, {
            status: "failed",
            error: { message: sentinels.error },
            output: [],
          });
          return;
        }
        if (model === "claude-sonnet-4-5") {
          json(200, {
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "refusal", refusal: sentinels.refusal }],
              },
            ],
          });
          return;
        }
        if (model === "gpt-4o-mini") {
          json(200, {
            output_text: result,
            model: "vision-release",
            system_fingerprint: "fp_123",
          });
          return;
        }
        if (model === "gpt-4.1") {
          json(200, {
            output: [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "text", text: result }],
              },
            ],
            model: "vision-release",
            system_fingerprint: "fp_123",
          });
          return;
        }
        if (model === "gpt-4.1-mini") {
          json(200, {
            output: result,
            model: "vision-release",
            system_fingerprint: "fp_123",
          });
          return;
        }
        json(200, {
          id: "resp_1",
          object: "response",
          status: "completed",
          model: "vision-release",
          system_fingerprint: "fp_123",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: result }],
            },
          ],
        });
        return;
      }
      json(404, { error: { message: sentinels.error } });
    });

    const upstreamOrigin = await listen(mockProvider);
    const server = http.createServer(app);
    t.after(() => {
      server.close();
      server.closeAllConnections();
      mockProvider.close();
      mockProvider.closeAllConnections();
    });
    const origin = await listen(server);
    process.env.COMPATIBLE_API_KEY = "site-key-sentinel";
    process.env.COMPATIBLE_BASE_URL = upstreamOrigin + "/site-default/v1";
    process.env.OPENAI_API_KEY = "";
    process.env.OPENAI_BASE_URL = upstreamOrigin + "/openai/v1";
    const registered = await fetch(origin + "/api/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Detective": "web" },
      body: JSON.stringify({
        name: "协议测试",
        password: "protocol-test-password",
      }),
    });
    assert.equal(registered.status, 200);
    const cookie = registered.headers.get("set-cookie")!.split(";")[0];
    const consent = {
      cookie,
      "X-Detective": "web",
      "X-Photo-Consent": "confirmed",
    };
    const preflightHeaders = {
      cookie,
      "Content-Type": "application/json",
      "X-Detective": "web",
      "X-Model-Consent": "check",
    };
    const userHeaders = {
      "X-Provider-Base-URL": upstreamOrigin,
      "X-Provider-Key": "relay-user-key",
    };
    const responsesHeaders = {
      ...userHeaders,
      "X-Relay-Protocol": "responses",
    };
    const image = await createImageWithExif();
    const realAddressSecret = "PRIVATE_REAL_ADDRESS_SENTINEL";
    const check = (
      provider: string,
      model: string,
      headers: Record<string, string> = {},
    ) =>
      fetch(origin + "/api/models/check", {
        method: "POST",
        headers: { ...preflightHeaders, ...headers },
        body: JSON.stringify({ provider, model }),
      });
    const catalog = (headers: Record<string, string> = {}) =>
      fetch(origin + "/api/models/catalog", {
        method: "POST",
        headers: {
          ...preflightHeaders,
          "X-Model-Consent": "catalog",
          ...headers,
        },
        body: JSON.stringify({ provider: "compatible" }),
      });
    const analyze = async (
      model: string,
      headers: Record<string, string> = {},
      provider = "compatible",
    ) =>
      fetch(origin + "/api/analyze", {
        method: "POST",
        headers: { ...consent, ...headers },
        body: await createForm(image, provider, model),
      });
    const assertSafe = (text: string, extra: string[] = []) => {
      for (const forbidden of [
        sentinels.error,
        sentinels.partial,
        sentinels.refusal,
        sentinels.nonJson,
        "relay-user-key",
        "site-key-sentinel",
        upstreamOrigin,
        ...extra,
      ])
        assert(!text.includes(forbidden), `leaked ${forbidden}: ${text}`);
    };
    const expectFailure = async (
      pending: Promise<Response>,
      pattern: RegExp,
      before: number,
      label: string,
    ) => {
      const failed = await pending;
      const text = await failed.text();
      assert.equal(failed.status, 502, `${label}: ${text}`);
      assert.match(text, pattern, `${label}: ${text}`);
      assertSafe(text);
      assert.equal(
        requests.length,
        before + 1,
        `${label}: exactly one upstream request, no automatic retry`,
      );
      return text;
    };

    // Root address normalizes to /v1. Directory entries are scoped by protocol.
    requests.length = 0;
    let response = await catalog(userHeaders);
    assert.equal(response.status, 200);
    assert.deepEqual(
      ((await response.json()) as { models: string[] }).models,
      ["directory-only"],
    );
    assert.equal(requests.length, 1);
    assert.equal(requests.at(-1)!.path, "/v1/models");
    assert.equal(requests.at(-1)!.headers.authorization, "Bearer relay-user-key");
    assert.equal(requests.at(-1)!.headers.cookie, undefined);

    response = await check("compatible", "directory-only", responsesHeaders);
    assert.equal(response.status, 400);
    assert.match(await response.text(), /列表/u);
    assert.equal(requests.length, 1);

    response = await catalog(responsesHeaders);
    assert.equal(response.status, 200);
    assert.deepEqual(
      ((await response.json()) as { models: string[] }).models,
      ["directory-only"],
    );
    assert.equal(requests.length, 2);
    assert.equal(requests.at(-1)!.path, "/v1/models");

    response = await check("compatible", "directory-only", responsesHeaders);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      reportedModel: "vision-release",
      fingerprint: "fp_123",
    });
    assert.equal(requests.length, 3);
    const preflightResponses = requests.at(-1)!;
    assert.equal(preflightResponses.path, "/v1/responses");
    assert.equal(
      preflightResponses.headers.authorization,
      "Bearer relay-user-key",
    );
    assert.equal(preflightResponses.headers.cookie, undefined);
    const preflightResponsesBody = preflightResponses.body ?? {};
    assert.equal(preflightResponsesBody.model, "directory-only");
    assert.equal("messages" in preflightResponsesBody, false);
    assert.equal(preflightResponsesBody.max_output_tokens, 16);
    assert.equal("reasoning" in preflightResponsesBody, false);
    const preflightResponsesText = JSON.stringify(preflightResponsesBody);
    assert.match(preflightResponsesText, /Reply with OK\./);
    assert.doesNotMatch(
      preflightResponsesText,
      /input_image|image_url|inlineData|PRIVATE_|gps|base64|messages/,
    );

    response = await check("compatible", "directory-only", userHeaders);
    assert.equal(response.status, 200);
    assert.equal(requests.length, 4);
    assert.equal(requests.at(-1)!.path, "/v1/chat/completions");

    // Prefix and complete-endpoint URLs resolve to the same gateway prefix.
    let before = requests.length;
    response = await check("compatible", "gpt-4o-mini", {
      ...userHeaders,
      "X-Provider-Base-URL": upstreamOrigin + "/gateway/chat/completions/",
    });
    assert.equal(response.status, 200);
    assert.equal(requests.length, before + 1);
    assert.equal(requests.at(-1)!.path, "/gateway/chat/completions");

    before = requests.length;
    response = await check("compatible", "gpt-4o-mini", {
      ...userHeaders,
      "X-Provider-Base-URL": upstreamOrigin + "/gateway/responses/",
    });
    assert.equal(response.status, 200);
    assert.equal(requests.length, before + 1);
    assert.equal(requests.at(-1)!.path, "/gateway/responses");
    assert.equal("messages" in (requests.at(-1)!.body ?? {}), false);

    before = requests.length;
    response = await check("compatible", "gpt-4o-mini", {
      ...userHeaders,
      "X-Provider-Base-URL": upstreamOrigin + "/gateway/responses/",
      "X-Relay-Protocol": " RESPONSES ",
    });
    assert.equal(response.status, 200);
    assert.equal(requests.length, before + 1);
    assert.equal(requests.at(-1)!.path, "/gateway/responses");

    // Explicit protocol selection wins over the URL suffix.
    before = requests.length;
    response = await check("compatible", "gpt-4o-mini", {
      ...userHeaders,
      "X-Provider-Base-URL": upstreamOrigin + "/override/responses",
      "X-Relay-Protocol": "chat",
    });
    assert.equal(response.status, 200);
    assert.equal(requests.length, before + 1);
    assert.equal(requests.at(-1)!.path, "/override/chat/completions");
    assert.match(requests.at(-1)!.rawBody, /Reply with OK\./);

    before = requests.length;
    response = await check("compatible", "gpt-4o-mini", {
      ...userHeaders,
      "X-Provider-Base-URL": upstreamOrigin + "/override/chat/completions",
      "X-Relay-Protocol": "responses",
    });
    assert.equal(response.status, 200);
    assert.equal(requests.length, before + 1);
    assert.equal(requests.at(-1)!.path, "/override/responses");

    before = requests.length;
    response = await catalog({
      ...userHeaders,
      "X-Provider-Base-URL": upstreamOrigin + "/gateway/chat/completions/",
    });
    assert.equal(response.status, 200);
    assert.equal(requests.length, before + 1);
    assert.equal(requests.at(-1)!.path, "/gateway/models");

    before = requests.length;
    response = await catalog({
      ...userHeaders,
      "X-Provider-Base-URL": upstreamOrigin + "/gateway/responses/",
    });
    assert.equal(response.status, 200);
    assert.equal(requests.length, before + 1);
    assert.equal(requests.at(-1)!.path, "/gateway/models");

    // Invalid or blank receiver addresses are rejected before any upstream I/O.
    before = requests.length;
    for (const badBase of [
      "https://relay.example/v1?leak=1",
      "https://relay.example/v1#frag",
      "https://user:pass@relay.example/v1",
      "http://relay.example/v1",
      "ftp://relay.example/v1",
      "https://relay.example/v1/chat/completions?x=1",
    ]) {
      const headers = { ...userHeaders, "X-Provider-Base-URL": badBase };
      const invalidCatalog = await catalog(headers);
      assert.equal(invalidCatalog.status, 400, badBase);
      const invalidCatalogText = await invalidCatalog.text();
      assert.match(invalidCatalogText, /地址无效/u);
      assertSafe(invalidCatalogText, [
        badBase,
        "relay.example",
        "leak=1",
        "user:pass",
        "frag",
      ]);
      const invalidAnalyze = await analyze("gpt-4o-mini", headers);
      assert.equal(invalidAnalyze.status, 400, badBase);
      const invalidAnalyzeText = await invalidAnalyze.text();
      assert.match(invalidAnalyzeText, /地址无效/u);
      assertSafe(invalidAnalyzeText, [
        badBase,
        "relay.example",
        "leak=1",
        "user:pass",
        "frag",
      ]);
    }
    response = await catalog({ ...userHeaders, "X-Provider-Base-URL": "   " });
    assert.equal(response.status, 400);
    assert.match(await response.text(), /请填写第三方中转的接收端地址/u);
    assert.equal(requests.length, before);

    // Protocol validation and non-compatible providers never hit upstream.
    before = requests.length;
    response = await check("compatible", "gpt-4o-mini", {
      ...userHeaders,
      "X-Relay-Protocol": "grpc",
    });
    assert.equal(response.status, 400);
    const badProtocolText = await response.text();
    assert.match(badProtocolText, /不支持的 X-Relay-Protocol/u);
    assert.match(badProtocolText, /chat/u);
    assert.match(badProtocolText, /responses/u);
    response = await analyze("gpt-4o-mini", {
      ...userHeaders,
      "X-Relay-Protocol": "grpc",
    });
    assert.equal(response.status, 400);
    assert.match(await response.text(), /不支持的 X-Relay-Protocol/u);
    response = await check("openai", providers.openai.model, {
      "X-Provider-Key": "openai-test-key",
      "X-Relay-Protocol": "responses",
    });
    assert.equal(response.status, 400);
    assert.match(await response.text(), /只有第三方中转/u);
    response = await analyze(
      providers.openai.model,
      {
        "X-Provider-Key": "openai-test-key",
        "X-Relay-Protocol": "responses",
      },
      "openai",
    );
    assert.equal(response.status, 400);
    assert.match(await response.text(), /只有第三方中转/u);
    assert.equal(requests.length, before);

    // A custom address never falls back to the site key; the site default does.
    before = requests.length;
    const noKeyHeaders = { "X-Provider-Base-URL": upstreamOrigin };
    response = await catalog(noKeyHeaders);
    assert.equal(response.status, 400);
    const noKeyCatalogText = await response.text();
    assert.match(noKeyCatalogText, /自己的 API Key/u);
    assertSafe(noKeyCatalogText);
    response = await analyze("gpt-4o-mini", noKeyHeaders);
    assert.equal(response.status, 400);
    const noKeyAnalyzeText = await response.text();
    assert.match(noKeyAnalyzeText, /自己的 API Key/u);
    assertSafe(noKeyAnalyzeText);
    assert.equal(requests.length, before);
    response = await check("compatible", "gpt-4o-mini");
    assert.equal(response.status, 200);
    assert.equal(requests.length, before + 1);
    assert.equal(requests.at(-1)!.path, "/site-default/v1/chat/completions");
    assert.equal(
      requests.at(-1)!.headers.authorization,
      "Bearer site-key-sentinel",
    );

    // A site default ending in /responses is unambiguous when the caller
    // states its protocol: the explicit header always wins over the env URL.
    process.env.COMPATIBLE_BASE_URL =
      upstreamOrigin + "/env-responses/v1/responses";
    before = requests.length;
    response = await check("compatible", "gpt-4o-mini", {
      "X-Relay-Protocol": "chat",
    });
    assert.equal(response.status, 200);
    assert.equal(requests.length, before + 1);
    assert.equal(
      requests.at(-1)!.path,
      "/env-responses/v1/chat/completions",
    );
    assert.equal(
      requests.at(-1)!.headers.authorization,
      "Bearer site-key-sentinel",
    );
    before = requests.length;
    response = await check("compatible", "gpt-4o-mini", {
      "X-Relay-Protocol": "responses",
    });
    assert.equal(response.status, 200);
    assert.equal(requests.length, before + 1);
    assert.equal(requests.at(-1)!.path, "/env-responses/v1/responses");
    assert.equal(
      requests.at(-1)!.headers.authorization,
      "Bearer site-key-sentinel",
    );
    // Without a header, a complete /responses URL is still recognized.
    before = requests.length;
    response = await check("compatible", "gpt-4o-mini");
    assert.equal(response.status, 200);
    assert.equal(requests.length, before + 1);
    assert.equal(requests.at(-1)!.path, "/env-responses/v1/responses");
    process.env.COMPATIBLE_BASE_URL = upstreamOrigin + "/site-default/v1";

    // Client-supplied stored-ID lookalikes are rejected and never persisted.
    before = requests.length;
    response = await check(
      "compatible",
      "relayv1:forged--relay-0123456789abcdef",
      userHeaders,
    );
    assert.equal(response.status, 400);
    assert.match(await response.text(), /保留格式/u);
    response = await analyze(
      "relayv1:forged--relay-0123456789abcdef",
      responsesHeaders,
    );
    assert.equal(response.status, 400);
    assert.match(await response.text(), /保留格式/u);
    assert.equal(requests.length, before);

    // Homepage Responses inference: image sanitized, reasoning mapped, raw model kept.
    before = requests.length;
    response = await analyze("openai/gpt-5.4", responsesHeaders);
    assert.equal(response.status, 200);
    const homeResult = (await response.json()) as Record<string, any>;
    assert.equal(homeResult.provider, "compatible");
    assert.equal(homeResult.model, "openai/gpt-5.4");
    assert.equal(homeResult.candidates.length, 1);
    assert.equal(homeResult.thinkingSetting, "xhigh");
    assert.equal(homeResult.recorded, false);
    assert.equal("storedModelId" in homeResult, false);
    assert.equal("rawModel" in homeResult, false);
    assert.equal(requests.length, before + 1);
    const homeUpstream = requests.at(-1)!;
    assert.equal(homeUpstream.path, "/v1/responses");
    assert.equal(homeUpstream.headers.authorization, "Bearer relay-user-key");
    assert.equal(homeUpstream.headers.cookie, undefined);
    assert.equal(homeUpstream.body?.model, "openai/gpt-5.4");
    assert.deepEqual(homeUpstream.body?.reasoning, { effort: "xhigh" });
    assert.equal("messages" in (homeUpstream.body ?? {}), false);
    const homeInput = homeUpstream.body?.input as Array<{
      role: string;
      content: Array<Record<string, unknown>>;
    }>;
    assert.equal(homeInput[0].role, "user");
    assert.deepEqual(
      homeInput[0].content.map((part) => part.type),
      ["input_text", "input_image"],
    );
    assert.equal(homeInput[0].content[0].text, responseSchema);
    const homeImageUrl = String(homeInput[0].content[1].image_url);
    assert.match(homeImageUrl, /^data:image\/jpeg;base64,/);
    const homeMetadata = await sharp(
      Buffer.from(homeImageUrl.split(",")[1], "base64"),
    ).metadata();
    assert.equal(homeMetadata.format, "jpeg");
    assert.equal(homeMetadata.exif, undefined);
    assert.equal(homeMetadata.xmp, undefined);
    assert.equal(homeMetadata.iptc, undefined);
    assert(!homeUpstream.rawBody.includes(realAddressSecret));
    assert(!homeUpstream.rawBody.includes("PRIVATE_"));
    assert(!homeUpstream.rawBody.includes("relay-user-key"));

    // All supported Responses text locations parse to the same candidates.
    for (const model of ["gpt-4o", "gpt-4o-mini", "gpt-4.1", "gpt-4.1-mini"]) {
      before = requests.length;
      response = await analyze(model, responsesHeaders);
      assert.equal(response.status, 200, model);
      const parsed = (await response.json()) as Record<string, any>;
      assert.equal(parsed.provider, "compatible");
      assert.equal(parsed.model, model);
      assert.equal(parsed.candidates.length, 1, model);
      assert.equal(
        parsed.candidates[0].gps.lat,
        candidates.candidates[0].gps.lat,
        model,
      );
      assert.equal(requests.length, before + 1, model);
      assert.equal(requests.at(-1)!.path, "/v1/responses");
    }

    before = requests.length;
    response = await analyze("gpt-4o-mini", userHeaders);
    assert.equal(response.status, 200);
    const chatHome = (await response.json()) as Record<string, any>;
    assert.equal(chatHome.provider, "compatible");
    assert.equal(chatHome.model, "gpt-4o-mini");
    assert.equal(chatHome.candidates.length, 1);
    assert.equal(requests.length, before + 1);
    assert.equal(requests.at(-1)!.path, "/v1/chat/completions");
    assert.match(requests.at(-1)!.rawBody, /"messages"/);

    // Provider metadata that echoes the user's key is dropped from evidence.
    before = requests.length;
    response = await check("compatible", "gpt-4o", userHeaders);
    assert.equal(response.status, 200);
    const leakEvidence = await response.json();
    assert.deepEqual(leakEvidence, { fingerprint: "fp_123" });
    assertSafe(JSON.stringify(leakEvidence), ["leak-"]);
    assert.equal(requests.length, before + 1);

    // Failed/incomplete/refused Responses and HTTP errors are safe and single-shot.
    before = requests.length;
    await expectFailure(
      analyze("gpt-5.4", responsesHeaders),
      /回答未完成/u,
      before,
      "incomplete Responses",
    );
    assert.equal(requests.at(-1)!.path, "/v1/responses");

    before = requests.length;
    await expectFailure(
      analyze("gpt-5.5", responsesHeaders),
      /失败的 Responses 结果/u,
      before,
      "failed Responses",
    );
    assert.equal(requests.at(-1)!.path, "/v1/responses");

    before = requests.length;
    await expectFailure(
      analyze("claude-sonnet-4-5", responsesHeaders),
      /拒绝回答/u,
      before,
      "refused Responses",
    );
    assert.equal(requests.at(-1)!.path, "/v1/responses");

    before = requests.length;
    await expectFailure(
      analyze("claude-opus-4-7", userHeaders),
      /HTTP 404/u,
      before,
      "chat 404",
    );
    const chat404Text = await expectFailure(
      analyze("claude-opus-4-7", userHeaders),
      /未找到 Chat Completions 接口/u,
      requests.length,
      "chat 404 hint",
    );
    assert.match(chat404Text, /改用 Responses 协议/u);
    assert.match(chat404Text, /根域或 \/v1 前缀/u);
    assert.equal(requests.at(-1)!.path, "/v1/chat/completions");

    before = requests.length;
    const responses404Text = await expectFailure(
      analyze("claude-opus-4-7", responsesHeaders),
      /HTTP 404/u,
      before,
      "responses 404",
    );
    assert.match(responses404Text, /未找到 Responses 接口/u);
    assert.match(responses404Text, /改用 Chat Completions 协议/u);
    assert.match(responses404Text, /根域或 \/v1 前缀/u);
    assert.equal(requests.at(-1)!.path, "/v1/responses");

    for (const [headers, path, label] of [
      [userHeaders, "/v1/chat/completions", "chat"],
      [responsesHeaders, "/v1/responses", "responses"],
    ] as const) {
      before = requests.length;
      await expectFailure(
        analyze("claude-haiku-4-5", headers),
        /HTTP 401/u,
        before,
        `${label} 401`,
      );
      assert.match(requests.at(-1)!.path ?? "", /./);
      assert.equal(requests.at(-1)!.path, path);
      const unauthorized = await (await analyze("claude-haiku-4-5", headers)).text();
      assert.match(unauthorized, /鉴权失败/u);
      before = requests.length;
      const forbidden = await expectFailure(
        analyze("mistral-large-4-0", headers),
        /HTTP 403/u,
        before,
        `${label} 403`,
      );
      const protocolName =
        label === "chat" ? "Chat Completions 协议" : "Responses 协议";
      assert.match(
        forbidden,
        new RegExp(`照片推理（${protocolName}）被拒绝（HTTP 403）`, "u"),
      );
      assert.match(forbidden, /无法从响应中确认具体原因/u);
      assert.doesNotMatch(forbidden, /鉴权失败|API Key|切换协议/u);
      assert.equal(requests.at(-1)!.path, path);
      before = requests.length;
      await expectFailure(
        analyze("gemini-2.5-flash", headers),
        /HTTP 500/u,
        before,
        `${label} 500`,
      );
      assert.equal(requests.at(-1)!.path, path);
    }

    // Structured upstream 403 details are mapped, per stage and protocol, to a
    // small allow-list of fixed safe reasons. Message text never becomes a reason.
    const structured403Cases = [
      ["grok-4.7", "接口未开放"],
      ["glm-5.4", "该模型被权限策略拒绝"],
      ["kimi-k3.1-pro", "权限相关错误码"],
      ["qwen-vl-max-latest", "额度或配额不足"],
      ["qwen3-vl-plus", "该模型或接口不支持图片输入"],
      ["deepseek-flash", "模型不存在或不可用"],
      ["MiniMax-M4", "图片被拒绝"],
      ["doubao-seed-2-1-pro-260915", "图片过大"],
      ["deepseek-v4.1-flash-1214", "请求触发限流"],
      ["minimax/minimax-m4", "图片被拒绝"],
    ] as const;
    for (const [headers, protocolName, path] of [
      [userHeaders, "Chat Completions 协议", "/v1/chat/completions"],
      [responsesHeaders, "Responses 协议", "/v1/responses"],
    ] as const) {
      for (const [model, reason] of structured403Cases) {
        before = requests.length;
        const text = await expectFailure(
          analyze(model, headers),
          /被拒绝（HTTP 403）/u,
          before,
          `${protocolName} ${model} photo 403`,
        );
        assert.match(text, new RegExp(`照片推理（${protocolName}）`, "u"));
        assert.match(text, new RegExp(reason, "u"));
        assert.doesNotMatch(text, /[a-z]+_[a-z_]+| 等）/u);
        assert.equal(requests.at(-1)!.path, path);

        before = requests.length;
        const preflight = await expectFailure(
          check("compatible", model, headers),
          /被拒绝（HTTP 403）/u,
          before,
          `${protocolName} ${model} preflight 403`,
        );
        assert.match(preflight, new RegExp(`文本预检（${protocolName}）`, "u"));
        // Image-related codes can only be trusted for an actual photo request.
        const imageOnlyCode =
          model === "qwen3-vl-plus" ||
          model === "MiniMax-M4" ||
          model === "doubao-seed-2-1-pro-260915" ||
          model === "minimax/minimax-m4";
        assert.match(
          preflight,
          imageOnlyCode
            ? /无法从响应中确认具体原因/u
            : new RegExp(reason, "u"),
        );
        assert.doesNotMatch(preflight, /[a-z]+_[a-z_]+| 等）/u);
        assert.equal(requests.at(-1)!.path, path);
      }

      before = requests.length;
      const unknown403 = await expectFailure(
        analyze("gemini-3.8-flash", headers),
        /被拒绝（HTTP 403）/u,
        before,
        `${protocolName} unknown HTML 403`,
      );
      assert.match(
        unknown403,
        new RegExp(`照片推理（${protocolName}）被拒绝（HTTP 403）`, "u"),
      );
      assert.match(unknown403, /无法从响应中确认具体原因/u);
      assert.doesNotMatch(unknown403, /鉴权失败|API Key|切换协议/u);
      assert.equal(requests.at(-1)!.path, path);
    }

    // Non-JSON success bodies and redirects are rejected without following or retrying.
    for (const headers of [
      { ...userHeaders, "X-Provider-Base-URL": upstreamOrigin + "/text/v1" },
      {
        ...responsesHeaders,
        "X-Provider-Base-URL": upstreamOrigin + "/text/v1",
      },
    ]) {
      before = requests.length;
      await expectFailure(
        analyze("gpt-4o-mini", headers),
        /不是有效 JSON/u,
        before,
        "non-JSON body",
      );
      assert.equal(requests.length, before + 1);
    }
    for (const headers of [
      { ...userHeaders, "X-Provider-Base-URL": upstreamOrigin + "/redir/v1" },
      {
        ...responsesHeaders,
        "X-Provider-Base-URL": upstreamOrigin + "/redir/v1",
      },
    ]) {
      before = requests.length;
      await expectFailure(
        analyze("gpt-4o-mini", headers),
        /无法连接第三方中转/u,
        before,
        "redirecting inference",
      );
      assert.equal(redirectHits, 0);
    }

    for (const [suffix, pattern] of [
      ["/missing", /模型目录接口/u],
      ["/unauth", /HTTP 401/u],
      ["/down", /HTTP 500/u],
      ["/text/v1", /模型列表格式无效/u],
      ["/redir", /不会跟随重定向/u],
      ["/forbidden", /模型目录接口未开放/u],
      ["/forbidden-quota", /额度或配额不足/u],
      ["/forbidden-unknown", /无法从响应中确认具体原因/u],
    ] as const) {
      before = requests.length;
      response = await catalog({
        ...userHeaders,
        "X-Provider-Base-URL": upstreamOrigin + suffix,
      });
      const catalogErrorText = await response.text();
      assert.equal(response.status, 502, `${suffix}: ${catalogErrorText}`);
      assert.match(catalogErrorText, pattern, suffix);
      assertSafe(catalogErrorText);
      assert.equal(requests.length, before + 1, suffix);
    }
    for (const suffix of ["/forbidden", "/forbidden-quota", "/forbidden-unknown"]) {
      before = requests.length;
      response = await catalog({
        ...userHeaders,
        "X-Provider-Base-URL": upstreamOrigin + suffix,
      });
      const catalog403Text = await response.text();
      assert.equal(response.status, 502, `${suffix}: ${catalog403Text}`);
      assert.match(catalog403Text, /模型目录请求（GET \/models）被拒绝（HTTP 403）/u);
      assert.match(catalog403Text, /第三方中转（OpenAI 兼容）/u);
      assertSafe(catalog403Text);
      assert.equal(requests.length, before + 1, suffix);
    }
    assert.equal(redirectHits, 0);
  },
);
