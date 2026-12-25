import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { MODEL_INFERENCE_TIMEOUT_MS, TEST_RUN_TTL_MS } from "../server/timeouts.ts";

const readSource = (name: string) =>
  readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");

test("界面超时文案与 60 分钟单次调用预算、70 分钟恢复窗口一致", () => {
  assert.equal(MODEL_INFERENCE_TIMEOUT_MS / 60_000, 60);
  assert.equal(TEST_RUN_TTL_MS / 60_000, 70);

  const app = readSource("App.tsx");
  const challenge = readSource("Challenge.tsx");
  const testRuns = readSource("TestRuns.tsx");
  const all = [app, challenge, testRuns].join("\n");

  for (const source of [app, challenge, testRuns]) {
    assert.match(source, /单次模型调用最长约 60 分钟/);
  }
  assert.doesNotMatch(app, /候选地点(?:由本站服务端|也会在服务端)内存暂存约 70 分钟/u);
  assert.match(app, /临时任务状态按登录会话暂存约 70 分钟/);
  assert.match(app, /候选地点只在临时请求\/结果处理路径中使用/u);
  assert.match(testRuns, /服务端临时记录保留约 70 分钟/);
  assert.match(testRuns, /约 70 分钟后过期/);
  assert.match(testRuns, /约 70 分钟的私有过期记录/);

  for (const stale of [
    "单次模型调用最长约 30 分钟",
    "临时任务状态约 30 分钟",
    "临时任务状态约 40 分钟",
    "内存暂存约 30 分钟",
    "内存暂存约 40 分钟",
    "临时记录保留约 40 分钟",
    "临时记录约 40 分钟",
    "约 30 分钟后过期",
    "约 40 分钟后过期",
    "约 30 分钟的私有过期记录",
    "约 40 分钟的私有过期记录",
  ]) {
    assert.equal(all.includes(stale), false, `过期文案仍在：${stale}`);
  }
});
