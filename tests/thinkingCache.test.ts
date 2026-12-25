import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import sharp from "sharp";

import { app } from "../server/app.ts";

const candidateText = JSON.stringify({
  candidates: [{
    address: [{ label: "city", value: "杭州" }],
    confidence: 0.6,
    gps: null,
    reasoning: "测试返回。",
  }],
});

async function listen(server: http.Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

test("saved-photo results preserve thinking choice and cannot be reused under another choice", { timeout: 30_000 }, async (t) => {
  const seen: Record<string, unknown>[] = [];
  const gateway = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>; } catch { /* multipart */ }
    if (request.url?.endsWith("/models")) {
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: [{
        id: "jvs-free/gpt-6.1-sol",
        reasoning: true,
        reasoning_levels: ["low", "medium", "high", "xhigh", "max"],
        native_endpoints: ["/v1/responses"],
      }] }));
      return;
    }
    seen.push(body);
    response.writeHead(200, { "Content-Type": "text/event-stream" }).end([
      "event: response.output_text.delta",
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: candidateText })}`,
      "",
      "event: response.completed",
      `data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: candidateText }] }] } })}`,
      "",
      "data: [DONE]",
      "",
    ].join("\n"));
  });
  const oldBase = process.env.MAGPIE_BASE_URL;
  const oldKey = process.env.MAGPIE_API_KEY;
  process.env.MAGPIE_BASE_URL = await listen(gateway);
  delete process.env.MAGPIE_API_KEY;
  const server = http.createServer(app);
  t.after(() => {
    server.close(); server.closeAllConnections();
    gateway.close(); gateway.closeAllConnections();
    if (oldBase === undefined) delete process.env.MAGPIE_BASE_URL;
    else process.env.MAGPIE_BASE_URL = oldBase;
    if (oldKey === undefined) delete process.env.MAGPIE_API_KEY;
    else process.env.MAGPIE_API_KEY = oldKey;
  });
  const origin = await listen(server);

  const registration = await fetch(origin + "/api/register", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Detective": "web" },
    body: JSON.stringify({ name: "thinking-cache-" + Date.now().toString(36), password: "temporary-password" }),
  });
  assert.equal(registration.status, 200);
  const cookie = registration.headers.get("set-cookie")!.split(";")[0];

  const catalog = await fetch(origin + "/api/models/catalog", {
    method: "POST",
    headers: { cookie, "X-Detective": "web", "Content-Type": "application/json", "X-Model-Consent": "catalog", "X-Relay-Protocol": "responses" },
    body: JSON.stringify({ provider: "magpie" }),
  });
  assert.equal(catalog.status, 200);

  const image = await sharp({ create: { width: 64, height: 48, channels: 3, background: "#657788" } }).jpeg().toBuffer();
  const upload = new FormData();
  upload.set("title", "思考档位缓存回归");
  upload.set("visible", "0");
  upload.set("answer", JSON.stringify({ parts: [{ label: "city", value: "杭州" }] }));
  upload.set("image", new Blob([image], { type: "image/jpeg" }), "cache-test.jpg");
  const uploaded = await fetch(origin + "/api/photos", {
    method: "POST", headers: { cookie, "X-Detective": "web", "X-Photo-Consent": "store" }, body: upload,
  });
  assert.equal(uploaded.status, 201, await uploaded.clone().text());
  const photo = await uploaded.json() as { id: string };

  const analyze = (choice?: string, repeat?: string) => {
    const body = new FormData();
    body.set("provider", "magpie");
    body.set("model", "jvs-free/gpt-6.1-sol");
    if (choice) body.set("thinking", choice);
    return fetch(origin + `/api/photos/${photo.id}/analyze`, {
      method: "POST",
      headers: { cookie, "X-Detective": "web", "X-Photo-Consent": "confirmed", "X-Relay-Protocol": "responses", ...(repeat ? { "X-Repeat-Run": repeat } : {}) },
      body,
    });
  };

  const low = await analyze("low");
  assert.equal(low.status, 200, await low.clone().text());
  const lowReceipt = await low.json() as { thinkingChoice: string; thinkingSetting: string; attempts: number };
  assert.deepEqual([lowReceipt.thinkingChoice, lowReceipt.thinkingSetting, lowReceipt.attempts], ["low", "low", 1]);
  assert.deepEqual((seen[0].reasoning as { effort: string }).effort, "low");

  const changedWithoutConsent = await analyze("highest");
  assert.equal(changedWithoutConsent.status, 409);
  assert.equal(seen.length, 1, "mismatched thinking must not reach the gateway");
  assert.match((await changedWithoutConsent.json() as { error: string }).error, /不同思考档位/u);

  const highest = await analyze("highest", "1");
  assert.equal(highest.status, 200, await highest.clone().text());
  const highReceipt = await highest.json() as { thinkingChoice: string; thinkingSetting: string; attempts: number };
  assert.deepEqual([highReceipt.thinkingChoice, highReceipt.thinkingSetting, highReceipt.attempts], ["highest", "max", 2]);
  assert.deepEqual((seen[1].reasoning as { effort: string }).effort, "max");

  const highestReuse = await analyze("highest");
  assert.equal(highestReuse.status, 200);
  const reuseReceipt = await highestReuse.json() as { thinkingChoice: string; thinkingSetting: string; attempts: number; recorded: boolean };
  assert.deepEqual([reuseReceipt.thinkingChoice, reuseReceipt.thinkingSetting, reuseReceipt.attempts, reuseReceipt.recorded], ["highest", "max", 2, false]);
  assert.equal(seen.length, 2);

  const autoMismatch = await analyze();
  assert.equal(autoMismatch.status, 409);
  assert.equal(seen.length, 2);

  const detail = await fetch(origin + `/api/photos/${photo.id}`, { headers: { cookie, "X-Detective": "web" } });
  assert.equal(detail.status, 200);
  const rows = (await detail.json() as { results: { thinkingChoice: string; thinkingSetting: string }[] }).results;
  assert.deepEqual(rows.map((row) => [row.thinkingChoice, row.thinkingSetting]), [["highest", "max"], ["low", "low"]]);

  const scoresResponse = await fetch(origin + `/api/photos/${photo.id}/scores`, { headers: { cookie, "X-Detective": "web" } });
  assert.equal(scoresResponse.status, 200);
  const scores = await scoresResponse.json() as { myRuns: { thinkingChoice: string; thinkingSetting: string }[] };
  assert.deepEqual(scores.myRuns.map((row) => [row.thinkingChoice, row.thinkingSetting]), [["low", "low"], ["highest", "max"]]);
});
