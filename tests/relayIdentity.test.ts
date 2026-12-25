import assert from "node:assert/strict";
import test from "node:test";
import { validModelName } from "../server/catalog.ts";
import {
  normalizeRelayBase,
  relayModelLabel,
  relayModelPrefix,
  relayProtocol,
  storedModelId,
} from "../server/relayIdentity.ts";

test("中转根地址补 /v1，完整端点剥除且保留路径前缀", () => {
  assert.equal(normalizeRelayBase("https://relay.example.com"), "https://relay.example.com/v1");
  assert.equal(normalizeRelayBase(" https://relay.example.com/// "), "https://relay.example.com/v1");
  assert.equal(
    normalizeRelayBase("https://relay.example.com/v1/chat/completions/"),
    "https://relay.example.com/v1",
  );
  assert.equal(
    normalizeRelayBase("https://relay.example.com/v1/RESPONSES//"),
    "https://relay.example.com/v1",
  );
  assert.equal(
    normalizeRelayBase("https://relay.example.com/chat/completions"),
    "https://relay.example.com/v1",
  );
  assert.equal(
    normalizeRelayBase("https://relay.example.com/responses"),
    "https://relay.example.com/v1",
  );
  assert.equal(
    normalizeRelayBase("https://gateway.example.com/proxy/chat/completions"),
    "https://gateway.example.com/proxy",
  );
  assert.equal(
    normalizeRelayBase("https://gateway.example.com/proxy/responses/"),
    "https://gateway.example.com/proxy",
  );
  assert.equal(
    normalizeRelayBase("https://gateway.example.com/proxy"),
    "https://gateway.example.com/proxy",
  );
  assert.equal(
    normalizeRelayBase("https://Relay.Example.com:443/v1/"),
    "https://relay.example.com/v1",
  );
});

test("仅允许 HTTPS 或本机 HTTP 中转，拒绝账号、查询、片段和非法协议", () => {
  assert.equal(normalizeRelayBase("http://localhost:11434"), "http://localhost:11434/v1");
  assert.equal(
    normalizeRelayBase("http://127.0.0.1:11434/v1/chat/completions"),
    "http://127.0.0.1:11434/v1",
  );
  assert.equal(
    normalizeRelayBase("http://[::1]:8080/gateway/responses"),
    "http://[::1]:8080/gateway",
  );
  for (const bad of [
    "",
    "   ",
    "not a url",
    "ftp://relay.example.com/v1",
    "http://relay.example.com/v1",
    "http://127.0.0.2:11434/v1",
    "https://user:pass@relay.example.com/v1",
    "https://user@relay.example.com/v1",
    "https://@relay.example.com/v1",
    "https://relay.example.com/v1?key=secret",
    "https://relay.example.com/v1?",
    "https://relay.example.com/v1#fragment",
    "https://relay.example.com/v1#",
    "https://relay.example.com/v1 /chat/completions",
    "https://relay.example.com\\@evil.example/v1",
  ]) {
    assert.throws(() => normalizeRelayBase(bad), Error, bad);
  }
});

test("协议识别完整地址，显式协议优先", () => {
  assert.equal(relayProtocol("https://relay.example.com/v1/responses"), "responses");
  assert.equal(relayProtocol("https://relay.example.com/v1/RESPONSES/"), "responses");
  assert.equal(relayProtocol("https://relay.example.com/responses?x=1"), "responses");
  assert.equal(relayProtocol("https://relay.example.com/v1/chat/completions"), "chat");
  assert.equal(relayProtocol("https://relay.example.com/v1"), "chat");
  assert.equal(relayProtocol("https://relay.example.com/v1/responses", "chat"), "chat");
  assert.equal(relayProtocol("https://relay.example.com/v1", "responses"), "responses");
  assert.throws(() => relayProtocol("https://relay.example.com", "bad" as never), TypeError);
});

test("已保存中转模型 ID 稳定、合法、不可逆且不泄露地址", async () => {
  const id = await storedModelId(
    "gpt-4o-mini",
    "https://relay.example.com/v1/chat/completions/",
    "chat",
  );
  assert.match(id, validModelName);
  assert(id.startsWith(relayModelPrefix));
  assert.match(id, /^relayv1:gpt-4o-mini--m[0-9a-f]{16}--relay-[0-9a-f]{16}$/);
  assert(!id.includes("relay.example.com"));
  assert(!id.includes("chat"));
  assert.equal(
    id,
    await storedModelId("  gpt-4o-mini  ", "https://relay.example.com", "chat"),
  );
  assert.equal(
    id,
    await storedModelId("gpt-4o-mini", "https://relay.example.com/v1", "chat"),
  );
  assert.equal(relayModelLabel(id), "gpt-4o-mini");
  assert.equal(relayModelLabel("gpt-4o-mini"), "gpt-4o-mini");
});

test("中转模型 ID 区分地址、协议和模型，长名称仍唯一且不超限", async () => {
  const base = "https://relay.example.com/v1";
  const chat = await storedModelId("vision-model", base, "chat");
  const responses = await storedModelId("vision-model", base, "responses");
  assert.notEqual(chat, responses);
  assert.equal(
    responses,
    await storedModelId("vision-model", "https://relay.example.com/v1/responses/", "responses"),
  );
  assert.notEqual(chat, await storedModelId("vision-model", "https://other.example.com/v1", "chat"));
  assert.notEqual(chat, await storedModelId("vision-model-2", base, "chat"));
  // Root endpoints normalize to the same /v1 root as the base form.
  assert.equal(
    await storedModelId("vision-model", "https://relay.example.com/chat/completions", "chat"),
    await storedModelId("vision-model", "https://relay.example.com/v1", "chat"),
  );
  assert.equal(
    await storedModelId("vision-model", "https://relay.example.com/responses", "responses"),
    await storedModelId("vision-model", "https://relay.example.com/v1", "responses"),
  );

  const longA = "very-long-model-name/".repeat(6) + "a".repeat(10);
  const longB = longA.slice(0, -1) + "b";
  assert(longA.length > 120);
  const [idA, idB, longResponses] = await Promise.all([
    storedModelId(longA, base, "chat"),
    storedModelId(longB, base, "chat"),
    storedModelId(longA, base, "responses"),
  ]);
  for (const value of [idA, idB, longResponses]) {
    assert.match(value, validModelName);
    assert(value.length <= 120);
    assert(value.startsWith(relayModelPrefix));
  }
  assert.notEqual(idA, idB);
  assert.notEqual(idA, longResponses);
  assert.equal(relayModelLabel(idA), relayModelLabel(idB));
});

test("中转模型 ID 拒绝空模型、非法协议和非法地址", async () => {
  await assert.rejects(storedModelId("", "https://relay.example.com/v1", "chat"));
  await assert.rejects(storedModelId("   ", "https://relay.example.com/v1", "chat"));
  await assert.rejects(storedModelId("model", "http://relay.example.com/v1", "chat"));
  await assert.rejects(storedModelId("model", "https://relay.example.com/v1", "bad" as never));
});
