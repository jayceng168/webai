import assert from "node:assert/strict";
import test from "node:test";
import { relayModelDisplay } from "../src/relay.ts";
import { storedModelId } from "../server/relayIdentity.ts";

test("排行榜与历史模型标签只显示可读模型名，不附加内部 relay 指纹", async () => {
  const chat = await storedModelId(
    "gpt-6-astra",
    "https://relay.example.com/v1",
    "chat",
  );
  const responses = await storedModelId(
    "gpt-6-astra",
    "https://relay.example.com/v1",
    "responses",
  );
  assert.notEqual(chat, responses, "internal relay identity stays isolated");
  assert.equal(relayModelDisplay(chat), "gpt-6-astra");
  assert.equal(relayModelDisplay(responses), "gpt-6-astra");
  assert.equal(relayModelDisplay("gpt-6-astra"), "gpt-6-astra");
  assert.equal(
    relayModelDisplay("relayv1:legacy-model--relay-0123456789abcdef"),
    "legacy-model",
  );
});
