import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const readSource = (name: string) =>
  readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");

test("手动最高思考档位文案不宣称厂商必然执行", () => {
  const app = readSource("App.tsx");
  const challenge = readSource("Challenge.tsx");
  const modelFields = readSource("ModelFields.tsx");
  const testRuns = readSource("TestRuns.tsx");
  const analysis = readSource("analysis.ts");
  const all = [app, challenge, modelFields, testRuns].join("\n");

  for (const misleading of ["最高档位（强制）", "已请求最高档位（强制）", "实际档位"]) {
    assert.equal(all.includes(misleading), false, `误导文案仍在：${misleading}`);
  }

  for (const source of [app, challenge, testRuns]) {
    assert.match(source, /thinkingReceiptSuffix/);
  }
  assert.match(analysis, /请求最高兼容档位/);
  assert.match(modelFields, /服务商默认（当前不指定思考档）/);
  assert.match(modelFields, /厂商是否按此档位执行未经验证/);
  assert.match(modelFields, /响应 thinkingSetting 是服务端解析记录/);
  assert.match(app, /没有声明时使用服务商默认，不指定最高档/);
});
