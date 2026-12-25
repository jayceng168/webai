import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  magpieAutoProtocol,
  magpieEndpointAllowed,
  magpieProtocolSelectable,
} from "../src/relay.ts";

const source = (name: string) =>
  readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");

test("Magpie 思考档位选择只使用服务商声明的 effort 列表", () => {
  const field = source("ModelFields.tsx");
  assert.match(field, /const declaredEfforts = capabilityEfforts\(protocol, capability\) \?\? \[\]/);
  assert.match(field, /\{declaredEfforts\.map\(\(effort\) => \(/);
  assert.match(field, /服务商声明档位：\{effort\}/);
  assert.match(field, /capabilityEfforts/);
  assert.match(field, /provider === "compatible" \|\| provider === "magpie"/);
  assert.match(field, /\? \{ thinking: item\.thinking \}/);
  assert.match(field, /\{ thinking: item\.thinking \}/);
  assert.match(source("analysis.ts"), /if \(config\.thinking\) body\.set\("thinking", config\.thinking\)/);
  assert.match(source("Challenge.tsx"), /if \(item\.thinking\) body\.set\("thinking", item\.thinking\)/);
});

test("Magpie 选择框与结果的思考回执展示解析档位和未验证提示", () => {
  const field = source("ModelFields.tsx");
  const runs = source("TestRuns.tsx");
  const app = source("App.tsx");
  const challenge = source("Challenge.tsx");
  assert.match(field, /thinkingChoiceNote\(/);
  assert.match(field, /未经验证/);
  assert.match(runs, /thinkingReceiptSuffix\(row\.thinkingRequest, row\.thinkingVerified\)/);
  assert.match(app, /thinkingReceiptSuffix\(item\.thinkingChoice \?\? item\.thinkingRequest, item\.thinkingVerified\)/);
  assert.match(challenge, /thinkingReceiptSuffix\(row\.thinkingChoice \?\? row\.thinkingRequest, row\.thinkingVerified\)/);
});

test("Magpie 模型面板显示本机网关说明，不显示通用 API Key 输入框", () => {
  const field = source("ModelFields.tsx");
  const start = field.indexOf("const apiKeyField =");
  const end = field.indexOf("return (", start);
  assert.ok(start >= 0 && end > start);
  const block = field.slice(start, end);
  assert.match(block, /provider === "magpie" \? \(/);
  assert.match(block, /本机 Magpie 网关无需 API Key，请先在本机启动 Magpie。/);
  const magpieBranch = block.match(/provider === "magpie" \? \(([\s\S]*?)\) : \(/);
  assert.ok(magpieBranch);
  assert.equal(magpieBranch[1].includes('name="apiKey"'), false);
  assert.equal(magpieBranch[1].includes('type="password"'), false);
  assert.match(block, /<label className="model-field model-field-key">/);
});

test("无目录能力时 Magpie 只显示服务商默认，不误称自动最高", () => {
  const field = source("ModelFields.tsx");
  assert.match(field, /服务商默认（当前不指定思考档）/);
  assert.match(field, /未声明时使用服务商默认且不指定思考档/);
  assert.match(field, /当前使用服务商默认，不在请求中指定思考档位/);
  assert.match(field, /validUntil: Date\.now\(\) \+ \(provider === "magpie" \? 55 : 13\) \* 60_000/);
  assert.match(field, /entry\.validUntil > now &&\s*!entry\.detectedOnly/);
});

test("Magpie 不显示第三方中转地址与协议检测，协议选择使用接口协议文案", () => {
  const field = source("ModelFields.tsx");
  assert.match(field, /const relay = provider === "compatible";/);
  assert.match(field, /\{relay && \(/);
  assert.match(field, /const protocolLabel = relay \? "中转协议" : "接口协议";/);
  assert.match(field, /aria-label=\{protocolLabel\}/);
  const app = source("App.tsx");
  assert.match(app, /item\.provider !== "ollama" &&\s*\n\s*item\.provider !== "magpie" &&/);
  const cleared = app.indexOf("本次 API Key 已清空");
  assert.ok(cleared > 0);
  assert.match(app.slice(cleared - 400, cleared), /item\.provider !== "magpie"/);
});

test("Magpie 模型选项按声明的 native endpoint 过滤，并自动切换唯一可用协议", () => {
  const field = source("ModelFields.tsx");
  assert.match(field, /const nativeEndpoints = capability\?\.nativeEndpoints;/);
  assert.match(field, /const endpointAllowed = \(name: string\) => \{/);
  assert.match(field, /return magpieEndpointAllowed\(/);
  assert.match(field, /modelPresets\[provider\]\.filter\(endpointAllowed\)/);
  assert.match(field, /magpieProtocolSelectable\(nativeEndpoints\)/);
  assert.match(field, /const nextProtocol = magpieAutoProtocol\(/);
  assert.match(field, /relayProtocol: nextProtocol/);
  assert.match(field, /provider === "magpie" &&\s*catalogValid &&\s*magpieProtocolSelectable\(nativeEndpoints\)/);
});

test("Magpie 单端点模型从 chat 初始态仍可选，选择 responses-only 后自动切到 responses", () => {
  // The live directory's responses-only entry is codex/gpt-6.3-astra.
  const responsesOnly = ["responses"];
  assert.equal(magpieEndpointAllowed(responsesOnly, "chat"), true);
  assert.equal(magpieAutoProtocol(responsesOnly, "chat"), "responses");
  // Both-protocol models remain protocol-filtered; explicit empty declarations
  // are hidden, while a missing declaration stays selectable.
  assert.equal(magpieEndpointAllowed(["chat", "responses"], "chat"), true);
  assert.equal(magpieEndpointAllowed(["chat", "responses"], "responses"), true);
  assert.equal(magpieEndpointAllowed(["chat"], "responses"), true);
  assert.equal(magpieEndpointAllowed([], "chat"), false);
  assert.equal(magpieEndpointAllowed(undefined, "chat"), true);
  assert.equal(magpieAutoProtocol(["chat", "responses"], "chat"), undefined);
  assert.equal(magpieAutoProtocol(["chat"], "chat"), undefined);
});

test("Magpie 未声明端点的动态路由允许显式选协议，但必须标成未验证", () => {
  assert.equal(magpieProtocolSelectable(undefined), true);
  assert.equal(magpieProtocolSelectable(["chat"]), false);
  assert.equal(magpieProtocolSelectable(["responses"]), false);
  assert.equal(magpieProtocolSelectable(["chat", "responses"]), true);
  const field = source("ModelFields.tsx");
  assert.match(field, /provider === "magpie" &&\s*catalogValid &&\s*magpieProtocolSelectable\(nativeEndpoints\)/);
  assert.match(field, /原生端点未声明 · 此协议尚未验证/);
  assert.match(field, /费用未标注/);
});

test("Magpie 预设不再把没有 native endpoint 的 auto 路由作为可选初始模型", () => {
  const catalog = readFileSync(new URL("../server/catalog.ts", import.meta.url), "utf8");
  assert.match(catalog, /model: "workbuddy-ai\/deepseek-v4\.1-flash"/);
  const start = catalog.indexOf("  magpie: [");
  const end = catalog.indexOf("  // Third-party", start);
  assert.ok(start >= 0 && end > start);
  const block = catalog.slice(start, end);
  assert.match(block, /"workbuddy-ai\/deepseek-v4\.1-flash"/);
  assert.equal(block.includes("auto/"), false);
});

test("照片挑战更改思考档位后不复用旧档结果，重复授权仍能找到旧记录", () => {
  const challenge = source("Challenge.tsx");
  const fields = source("ModelFields.tsx");
  assert.match(challenge, /function priorFor\(item: Model\)[\s\S]*?return prior;/);
  assert.match(challenge, /return !!prior\?\.length && prior\[0\]\?\.thinkingChoice === \(item\.thinking \?\? "auto"\) && !repeat\.has\(key\);/);
  assert.match(challenge, /const sameThinking = prior\?\.\[0\]\?\.thinkingChoice === \(item\.thinking \?\? "auto"\);/);
  assert.match(challenge, /if \(prior && !sameThinking && !repeat\.has\(priorKey\)\)[\s\S]*?不同思考档位/);
  assert.match(challenge, /if \(prior\) headers\["X-Repeat-Run"\] = String\(prior\.length\);/);
  assert.match(challenge, /已有 \{prior\.length\} 次\{sameThinking \? "" : " · 思考档位不同"\}，可能计费/);
  const thinkingStart = fields.indexOf('name="thinking"');
  assert.ok(thinkingStart >= 0, "thinking selector must exist");
  const selectHandler = fields
    .slice(thinkingStart)
    .match(/onChange=\{\(e\) =>\s*changeModel\([\s\S]*?\n\s*\)\s*\n\s*\}/);
  assert.ok(selectHandler, "thinking selector must update model state");
  assert.doesNotMatch(selectHandler[0], /,\s*true\s*,?\s*\)/, "changing thinking must clear prior billable consent");
});

test("Magpie 切换协议保留目录与仍然有效的思考档位，并避免下拉视觉回退误导", () => {
  const fields = source("ModelFields.tsx");
  assert.match(fields, /if \(provider === "magpie"\) \{[\s\S]*?const keepThinking =[\s\S]*?setCatalogs\([\s\S]*?relayProtocol: nextProtocol/);
  assert.match(fields, /已选档位：\{thinkingChoice\}（需重新读取目录确认）/);
  assert.match(fields, /const thinkingChanged = next\.some\(/);
  assert.match(fields, /updateModels\(next, !thinkingChanged\);/);
});
