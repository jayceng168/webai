import assert from "node:assert/strict";
import test from "node:test";
import {
  rankCandidates,
  scoreCandidate,
  type Candidate,
  type LocationPart,
} from "../src/scoring.ts";

function part(label: string, value: string, index: number): LocationPart {
  return { id: String(index), label, value };
}

function candidate(
  address: Array<[string, string]>,
  confidence = 0.5,
): Candidate {
  return {
    address: address.map(([label, value]) => ({ label, value })),
    confidence,
  };
}

test("四个已填层级各占 25%，三项正确时得 75%", () => {
  const parts = [
    part("国家", "中国", 0),
    part("省份", "浙江省", 1),
    part("城市", "宁波市", 2),
    part("区县", "西湖区", 3),
  ];
  const score = scoreCandidate(
    candidate([
      ["country", "中国"],
      ["region", "浙江省"],
      ["city", "杭州市"],
      ["district", "西湖区"],
    ]),
    parts,
  );
  assert.equal(score.score, 75);
  assert.deepEqual(
    score.parts.map((item) => item.matched),
    [true, true, false, true],
  );
});

test("一层地址单独构成 100%，不因模型返回更多层而改变分母", () => {
  const score = scoreCandidate(
    candidate([
      ["country", "日本"],
      ["region", "东京都"],
      ["city", "东京"],
      ["landmark", "东京塔"],
    ]),
    [part("国家", "日本", 0)],
  );
  assert.equal(score.score, 100);
});

test("三层、五层和八层以上都按已填有效层数等权计分", () => {
  const guesses: Array<[string, string]> = [
    ["country", "中国"],
    ["region", "浙江省"],
    ["city", "杭州市"],
    ["district", "西湖区"],
    ["locality", "灵隐街道"],
    ["neighborhood", "灵隐社区"],
    ["street", "灵隐路"],
    ["house", "1号"],
    ["postal_code", "310000"],
    ["landmark", "灵隐寺"],
  ];

  const three = scoreCandidate(candidate(guesses), [
    part("国家", "中国", 0),
    part("省", "浙江", 1),
    part("市", "杭州", 2),
  ]);
  assert.equal(three.score, 100);

  const five = scoreCandidate(candidate(guesses), [
    part("国家", "中国", 0),
    part("省", "浙江省", 1),
    part("市", "杭州市", 2),
    part("区", "西湖区", 3),
    part("街道", "灵隐街道", 4),
  ]);
  assert.equal(five.score, 100);

  const ten = scoreCandidate(
    candidate(guesses),
    [
      ["国家", "中国"],
      ["省", "浙江"],
      ["市", "杭州"],
      ["区县", "西湖"],
      ["乡镇街道", "灵隐街道"],
      ["社区", "灵隐社区"],
      ["道路", "灵隐路"],
      ["门牌号", "1号"],
      ["邮编", "310000"],
      ["地标", "灵隐寺"],
    ].map(([label, value], index) => part(label, value, index)),
  );
  assert.equal(ten.score, 100);
});

test("标签顺序不同仍按语义类别匹配，并处理别名与全角字符", () => {
  const score = scoreCandidate(
    candidate([
      ["country", "中国"],
      ["region", "浙江省"],
      ["city", "杭州市"],
      ["district", "西湖区"],
    ]),
    [
      part("City／城市", "杭州", 0),
      part("所在国家", "中华人民共和国", 1),
      part("County", "西湖", 2),
      part("State / 省份", "浙江", 3),
    ],
  );
  assert.equal(score.score, 100);
});

test("多语言括号名称与行政后缀可正确比较", () => {
  const score = scoreCandidate(
    candidate([
      ["country", "日本 (Japan)"],
      ["region", "东京都 (Tokyo Metropolis)"],
      ["city", "东京 (Tokyo)"],
      ["street", "表参道 (Omotesando)"],
    ]),
    [
      part("国家", "Japan", 0),
      part("省份", "东京", 1),
      part("城市", "Tokyo", 2),
      part("道路", "Omotesandō", 3),
    ],
  );
  assert.equal(score.score, 100);
});

test("同一个模型层级不会被重复用于两个上传人层级", () => {
  const score = scoreCandidate(candidate([["district", "西湖区"]]), [
    part("区", "西湖区", 0),
    part("区县", "西湖区", 1),
  ]);
  assert.equal(score.score, 50);
  assert.equal(score.parts.filter((item) => item.matched).length, 1);
});

test("完整地址可匹配合并后的模型地址，并容忍省略国家前缀", () => {
  const score = scoreCandidate(
    candidate([
      ["full_address", "中国浙江省杭州市西湖区"],
      ["country", "中国"],
      ["region", "浙江省"],
      ["city", "杭州市"],
      ["district", "西湖区"],
    ]),
    [part("完整地址", "浙江杭州市西湖区", 0)],
  );
  assert.equal(score.score, 100);
});

test("名称相似但行政级别相差过远时不算命中", () => {
  const score = scoreCandidate(
    candidate([
      ["country", ""],
      ["region", ""],
      ["city", "Mexico City"],
    ]),
    [part("国家", "Mexico", 0)],
  );
  assert.equal(score.score, 0);
});

test("自定义层级按填写顺序兜底映射，且空层不占分母", () => {
  const score = scoreCandidate(
    candidate([
      ["country", "中国"],
      ["region", "浙江省"],
      ["city", "杭州市"],
      ["district", "西湖区"],
    ]),
    [
      part("第一段", "中国", 0),
      part("第二段", "浙江省", 1),
      part("第三段", "", 2),
      part("第四段", "北京市", 3),
    ],
  );
  assert.equal(score.score, 66.66666666666667);
});

test("候选按正确率排名，正确率相同时再按模型信心排序", () => {
  const parts = [part("国家", "中国", 0), part("城市", "杭州", 1)];
  const ranked = rankCandidates(
    [
      candidate(
        [
          ["country", "中国"],
          ["city", "北京"],
        ],
        0.9,
      ),
      candidate(
        [
          ["country", "中国"],
          ["city", "杭州"],
        ],
        0.2,
      ),
      candidate(
        [
          ["country", "中国"],
          ["city", "上海"],
        ],
        0.95,
      ),
    ],
    parts,
  );
  assert.deepEqual(
    ranked.map((item) => item.score),
    [100, 50, 50],
  );
  assert.equal(ranked[1].confidence, 0.95);
});
test("城市和区县不能交换得分，缺项显示未识别", () => {
  const result = scoreCandidate(
    candidate([
      ["city", "甲乙"],
      ["district", "丙丁"],
    ]),
    [part("城市", "丙丁", 0), part("县", "甲乙", 1), part("国家", "甲乙", 2)],
  );
  assert.equal(result.score, 0);
  assert.equal(result.parts[2].guessed, "");
});
test("完整地址不能只凭同一城市或相同前缀得分", () => {
  for (const guess of ["中国浙江省杭州市", "中国,浙江省,杭州市,上城区"]) {
    assert.equal(
      scoreCandidate(candidate([["full_address", guess]]), [
        part("完整地址", "中国,浙江省,杭州市,西湖区", 0),
      ]).score,
      0,
    );
  }
});
test("自定义名称优先于下标，门牌号中的分隔符有意义", () => {
  const result = scoreCandidate(
    candidate([
      ["house", "12"],
      ["校区", "东部"],
    ]),
    [part("校区", "东部", 0), part("门牌号", "1-2", 1)],
  );
  assert.equal(result.score, 50);
});
