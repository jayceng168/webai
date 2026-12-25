import assert from "node:assert/strict";
import { test } from "node:test";
import { parseModelResponse, parseModelResponseDetailed } from "../server/app.ts";
import { createPart } from "../src/address.ts";
import { leaderboard } from "../src/analysis.ts";
import { locationFields } from "../src/metadata.ts";
import {
  coordinates,
  distanceMeters,
  proximityScore,
  scoreCandidate,
} from "../src/scoring.ts";
import { parsePoint, reverseParts, reversePoint } from "../src/geocoding.ts";
import {
  afterAddressEdit,
  canPickMap,
  canRemoveCoordinates,
  confirmMapLookup,
  concreteAddress,
  selectionFromPhoto,
  type Selection,
} from "../src/location.ts";
import { decryptAnswer, encryptLocation } from "../src/vault.ts";
import { evaluatePhoto, scoreSnapshot } from "../src/proof.ts";

const origin = { lat: 0, lng: 0 };
const north = (meters: number) => ({
  lat: (meters * 180) / Math.PI / 6371008.8,
  lng: 0,
});
const city = createPart("城市", "杭州");
const country = createPart("国家", "中国");
const prediction = (meters: number, confidence = 0.01) => ({
  address: [
    { label: "country", value: "CN" },
    { label: "city", value: "上海" },
  ],
  gps: north(meters),
  confidence,
});

test("球面距离以米为单位；含 20 米满分，之后单调不增，跨日界线取短弧", () => {
  assert.deepEqual(
    [0, 19, 20, 20.00001, 200, 2000, 20000, 200000, 2000000, 20015000].map(
      proximityScore,
    ),
    [100, 100, 100, 99.9, 80, 60, 40, 20, 0, 0],
  );
  for (let m = 1; m <= 20_100_000; m *= 1.001) {
    assert.ok(proximityScore(m) >= proximityScore(m + 1));
    assert.equal(proximityScore(m), proximityScore(m));
  }
  assert.throws(() => proximityScore(NaN));
  assert.throws(() => proximityScore(-1));
  for (const lat of [-85, -60, -30, 0, 23.4567, 30, 41, 80]) {
    const a = { lat, lng: 0 };
    assert.equal(distanceMeters(a, { lat: lat + north(20).lat, lng: 0 }), 20);
    assert.equal(
      proximityScore(
        distanceMeters(a, { lat: lat + north(20.00001).lat, lng: 0 }),
      ),
      99.9,
    );
  }
  assert.ok(
    distanceMeters({ lat: 0, lng: 179.99995 }, { lat: 0, lng: -179.99995 }) <
      12,
  );
  assert.throws(() => distanceMeters(origin, { lat: 91, lng: 0 }));
});

test("逐候选取地址与 GPS 高分，不按信心加权；不拿最佳备选替换首选", () => {
  const nearby = scoreCandidate(prediction(200), [country, city], origin);
  assert.deepEqual(
    [nearby.addressScore, nearby.gpsScore, nearby.basis, nearby.score],
    [50, 80, "gps", 80],
  );
  assert.equal(
    scoreCandidate(prediction(200, 1), [country, city], origin).score,
    nearby.score,
  );
  const far = scoreCandidate(prediction(20000), [country, city], origin);
  assert.deepEqual(
    [far.addressScore, far.gpsScore, far.score, far.basis],
    [50, 40, 50, "address"],
  );
  assert.equal(scoreCandidate(prediction(0), [country], origin).basis, "both");
  assert.equal(scoreCandidate(prediction(19), [], origin).score, 100);
  assert.equal(scoreCandidate(prediction(0), [city]).score, 0);
  assert.equal(
    scoreCandidate({ ...prediction(0), gps: undefined }, [], origin).score,
    0,
  );
  const [result] = leaderboard(
    [
      {
        provider: "ollama",
        id: "m",
        model: "m",
        candidates: [prediction(200), prediction(0)],
      },
    ],
    [country, city],
    origin,
  );
  assert.equal(result.primary.score, 80);
  assert.equal(result.predictions[0].score, 100);
});

test("接收 GPS-only、WGS84 别名和零值；无效坐标不能变成满分", () => {
  const guesses = parseModelResponse(
    JSON.stringify({
      candidates: [
        { gps: origin },
        { coordinates: { latitude: 3, longitude: 5 } },
        { lat: -90, lon: 180 },
      ],
    }),
  );
  assert.deepEqual(
    guesses.map((g) => g.gps),
    [origin, { lat: 3, lng: 5 }, { lat: -90, lng: 180 }],
  );
  for (const lat of [null, "0", true, 91, -90.01, undefined, NaN, Infinity]) {
    assert.equal(coordinates(lat, 0), undefined);
    assert.deepEqual(
      parseModelResponse(JSON.stringify([{ gps: { lat, lng: 0 } }])),
      [],
    );
  }
  const [valid] = parseModelResponse(
    JSON.stringify([{ gps: { lat: 4, lng: -181 }, address: "保留地址" }]),
  );
  assert.equal(valid.gps, null);
  assert.equal(valid.address[0].value, "保留地址");
});

test("模型结果诊断区分主动空候选与无效首选，不提升后续候选", () => {
  assert.deepEqual(parseModelResponseDetailed('{"candidates":[]}'), {
    candidates: [],
    diagnostic: { code: "empty_candidates", candidateCount: 0 },
  });

  const invalidFirst = parseModelResponseDetailed(JSON.stringify({
    candidates: [
      { address: [{ label: "unknown-internal-label", value: "PRIVATE_PLACE_SENTINEL" }], gps: { lat: 91, lng: 0 } },
      { address: [{ label: "city", value: "有效备选" }], gps: null },
    ],
  }));
  assert.deepEqual(invalidFirst.candidates, []);
  assert.deepEqual(invalidFirst.diagnostic, {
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
  });
  assert(!JSON.stringify(invalidFirst.diagnostic).includes("PRIVATE_PLACE_SENTINEL"));

  const unsupported = parseModelResponseDetailed('{"candidates":[null]}');
  assert.equal(unsupported.diagnostic?.code, "invalid_first_candidate");
  if (unsupported.diagnostic?.code === "invalid_first_candidate")
    assert.deepEqual(unsupported.diagnostic.firstCandidate.reasons, ["candidate_not_object", "address_missing", "gps_missing_or_invalid"]);

  const stringAddress = parseModelResponseDetailed(JSON.stringify({ candidates: [
    { address: "合成完整地址", gps: { lat: 91, lng: 0 } },
  ] }));
  assert.equal(stringAddress.diagnostic, undefined);
  assert.equal(stringAddress.candidates[0]?.address[0]?.label, "full_address");
  assert.equal(stringAddress.candidates[0]?.address[0]?.value, "合成完整地址");

  const malformedEntry = parseModelResponseDetailed(JSON.stringify({ candidates: [
    { address: [{ malformed: "SECRET SHAPE SENTINEL" }], gps: null },
  ] }));
  assert.equal(malformedEntry.diagnostic?.code, "invalid_first_candidate");
  assert(!JSON.stringify(malformedEntry.diagnostic).includes("SECRET SHAPE SENTINEL"));
  if (malformedEntry.diagnostic?.code === "invalid_first_candidate") {
    assert.equal(malformedEntry.diagnostic.firstCandidate.invalidEntryCount, 1);
    assert.deepEqual(malformedEntry.diagnostic.firstCandidate.reasons, ["address_entries_invalid_shape", "gps_missing_or_invalid"]);
  }

  const placeholder = parseModelResponseDetailed(JSON.stringify({ candidates: [
    { address: [{ label: "city", value: "未知" }], gps: null },
  ] }));
  assert.equal(placeholder.diagnostic?.code, "invalid_first_candidate");
  if (placeholder.diagnostic?.code === "invalid_first_candidate") {
    assert.equal(placeholder.diagnostic.firstCandidate.placeholderValueCount, 1);
    assert.deepEqual(placeholder.diagnostic.firstCandidate.reasons, ["address_values_empty_or_invalid", "gps_missing_or_invalid"]);
  }

  for (const [address, expectedReason] of [
    [[], "address_has_no_entries"],
    [[{ label: "city", value: 42 }], "address_values_empty_or_invalid"],
    [null, "address_entries_invalid_shape"],
  ] as const) {
    const result = parseModelResponseDetailed(JSON.stringify({ candidates: [{ address, gps: null }] }));
    assert.equal(result.diagnostic?.code, "invalid_first_candidate");
    if (result.diagnostic?.code === "invalid_first_candidate") {
      assert(result.diagnostic.firstCandidate.reasons.includes(expectedReason));
      assert(!JSON.stringify(result.diagnostic).includes("42"));
    }
  }

  const missingAddress = parseModelResponseDetailed('{"candidates":[{"gps":null}]}');
  assert.equal(missingAddress.diagnostic?.code, "invalid_first_candidate");
  if (missingAddress.diagnostic?.code === "invalid_first_candidate")
    assert(missingAddress.diagnostic.firstCandidate.reasons.includes("address_missing"));
});

test("本机保留原始坐标精度；支持输入、逆查层级、异常返回和去重", async () => {
  const meta = await locationFields({
    latitude: 30.250000481,
    longitude: 120.166666666,
  });
  assert.equal(meta.gps, "30.250000, 120.166667");
  assert.equal(meta.point?.lat, 30.250000481);
  assert.deepEqual(parsePoint("  -12.5， 100.4 "), { lat: -12.5, lng: 100.4 });
  for (const invalid of ["30,", "30", "91,0", "0 181", "1,2,3", "23N,40E"])
    assert.equal(parsePoint(invalid), undefined);
  assert.deepEqual(
    reverseParts({
      address: {
        country: "中国",
        state: "浙江省",
        city: "杭州",
        county: "西湖区",
        town: "杭州",
        road: "测试路",
        house_number: "8",
        postcode: "000000",
        building: "合成楼",
      },
    }).map((p) => p.value),
    ["中国", "浙江省", "杭州", "西湖区", "测试路", "8", "000000", "合成楼"],
  );
  assert.deepEqual(reverseParts({ address: { road: 123 } }), []);
  assert.deepEqual(reverseParts(null), []);
});

test("查址仅发送同意的单个坐标，不携带站点凭据；仅城市/区县/邮编/孤立门牌或网络失败不产出 GPS 并限制频率", async (t) => {
  let calls = 0;
  let mode:
    | "ok"
    | "coarse"
    | "city"
    | "district"
    | "postcode"
    | "broad"
    | "house"
    | "down" = "ok";
  t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
    calls++;
    assert.equal(input.origin, "https://nominatim.openstreetmap.org");
    assert.equal(input.pathname, "/reverse");
    assert.equal(input.searchParams.get("lat"), "0.000000");
    assert.equal(input.searchParams.get("lon"), "0.000000");
    assert.equal(init.credentials, "omit");
    assert.equal(init.referrerPolicy, "origin");
    assert.equal(init.cache, "no-store");
    assert.equal(init.redirect, "error");
    assert.equal(init.body, undefined);
    if (mode === "down") throw new TypeError("合成网络故障");
    if (mode === "coarse")
      return Response.json({ address: { country: "中国", state: "浙江省" } });
    if (mode === "city")
      return Response.json({
        address: { country: "中国", state: "浙江省", city: "合成城市" },
      });
    if (mode === "district")
      return Response.json({
        address: { country: "中国", state: "浙江省", county: "合成区" },
      });
    if (mode === "postcode")
      return Response.json({ address: { postcode: "310000" } });
    if (mode === "broad")
      return Response.json({
        address: {
          country: "中国",
          state: "浙江省",
          city: "合成城市",
          county: "合成区",
          postcode: "310000",
        },
      });
    if (mode === "house")
      return Response.json({
        address: {
          country: "中国",
          state: "浙江省",
          city: "合成城市",
          house_number: "8号",
        },
      });
    return Response.json({
      address: {
        country: "中国",
        state: "浙江省",
        city: "合成城市",
        road: "合成路",
      },
    });
  });
  const signal = new AbortController().signal;
  await assert.rejects(reversePoint({ lat: 999, lng: 1 }, signal), /无效/);
  assert.equal(calls, 0);
  const concrete = await reversePoint(origin, signal);
  assert.equal(concrete[2].value, "合成城市");
  assert.deepEqual(
    concrete.slice(4).map((row) => [row.label, row.value]),
    [["道路", "合成路"]],
  );
  await assert.rejects(reversePoint(origin, signal), /稍等/);
  assert.equal(calls, 1);
  const pause = () => new Promise((resolve) => setTimeout(resolve, 1150));

  // 只有国家/省份不算具体地址：报错且不返回可确认的层级。
  mode = "coarse";
  await pause();
  await assert.rejects(reversePoint(origin, signal), /未找到具体地址/);
  assert.equal(calls, 2);
  // 仅城市名、仅区县名、仅邮编、城市+区县+邮编、或孤立门牌都不足以同步精确 GPS。
  for (const broad of [
    "city",
    "district",
    "postcode",
    "broad",
    "house",
  ] as const) {
    mode = broad;
    await pause();
    await assert.rejects(reversePoint(origin, signal), /未找到具体地址/);
  }
  assert.equal(calls, 7);
  // 上游/网络失败：错误提示不承诺保留任何坐标，仍可走纯手填地址路径。
  mode = "down";
  await pause();
  await assert.rejects(reversePoint(origin, signal), /查址服务暂时不可用/);
  assert.equal(calls, 8);
  // 失败之后仍能重试成功。
  mode = "ok";
  await pause();
  const retried = await reversePoint(origin, signal);
  assert.equal(retried[2].value, "合成城市");
  assert.equal(retried[4].label, "道路");
  assert.equal(retried[4].value, "合成路");
  assert.equal(calls, 9);
});

test("GPS 与地址同一密文，支持仅 GPS 和旧版答案；公开快照不含坐标或逐层得分", async () => {
  const point = { lat: 31.12345678, lng: 121.456789 };
  const parts = [createPart("路名", "真实地址标记")];
  for (const rows of [parts, []]) {
    const { key, vault } = await encryptLocation(rows, point);
    assert.doesNotMatch(
      JSON.stringify(vault),
      /真实地址标记|31\.12345|121\.45678/,
    );
    assert.deepEqual(await decryptAnswer(vault, key), {
      parts: rows,
      gps: point,
    });
    const photo = {
      id: "id",
      title: "title",
      created: 1,
      visible: true,
      shared: false,
      outdated: false,
      revision: "rev",
      vault,
      results: [
        {
          provider: "ollama" as const,
          model: "m",
          candidates: [{ address: [], gps: point, confidence: 0.01 }],
          created: 2,
        },
      ],
    };
    const scores = await evaluatePhoto(photo, key);
    assert.deepEqual(scoreSnapshot({ ...photo, scores }), {
      share: true,
      revision: "rev",
      scores: [{ provider: "ollama", model: "m", score: 100, best: 100, medianMs: null, timedScore: null, timedAttempts: 0 }],
    });
  }
  const old = await encryptLocation(parts);
  assert.deepEqual(await decryptAnswer(old.vault, old.key), {
    parts,
    gps: undefined,
  });
  await assert.rejects(encryptLocation([], { lat: 100, lng: 0 }));
});

test("原图 GPS 只读：地址修改/删除/导入都不能解除照片坐标，只解除地图坐标", () => {
  const point = { lat: 30.250000481, lng: 120.166666666 };
  const photo = selectionFromPhoto(point);
  assert.ok(photo);
  assert.deepEqual(photo, { point, source: "照片" });
  // 保留原图坐标精度，并且返回独立副本，页面状态不能反向改动原图读数。
  assert.equal(photo.point.lat, 30.250000481);
  assert.notEqual(photo.point, point);
  for (const invalid of [
    undefined,
    { lat: 91, lng: 0 },
    { lat: 30, lng: -181 },
    { lat: NaN, lng: 120 },
    { lat: 30, lng: Infinity },
  ])
    assert.equal(selectionFromPhoto(invalid), undefined);

  // 有照片 GPS：不提供地图选点，也不能移除；任何地址操作后原样保留。
  assert.equal(canPickMap(photo), false);
  assert.equal(canRemoveCoordinates(photo), false);
  assert.deepEqual(afterAddressEdit(photo), photo);
  assert.equal(afterAddressEdit(photo)?.source, "照片");
  assert.equal(afterAddressEdit(photo)?.point.lat, 30.250000481);
  assert.equal(afterAddressEdit(photo)?.point.lng, 120.166666666);

  // 无 GPS 或已有地图 GPS：仍可选点；只有地图来源可以移除或随地址编辑解除。
  const map: Selection = { point: { lat: 31.2, lng: 121.5 }, source: "地图" };
  assert.equal(canPickMap(undefined), true);
  assert.equal(canPickMap(map), true);
  assert.equal(canRemoveCoordinates(undefined), false);
  assert.equal(canRemoveCoordinates(map), true);
  assert.equal(afterAddressEdit(map), undefined);
  assert.equal(afterAddressEdit(undefined), undefined);
});

test("地图 GPS 只在同时具备有效坐标与具体地址时生成；仅城市/区县/邮编/孤立门牌都拒绝，街路、社区、乡镇、地标、完整地址可确认", () => {
  const point = { lat: 30.252178, lng: 120.163894 };
  const rawRows = (address: Record<string, string>) =>
    reverseParts({ address });
  const rows = (...values: string[]) => [
    createPart("国家 / 地区", values[0] ?? ""),
    createPart("省 / 州", values[1] ?? ""),
    createPart("城市", values[2] ?? ""),
    createPart("区 / 县", values[3] ?? ""),
  ];
  const empty = rows();
  assert.equal(concreteAddress([]), false);
  assert.equal(concreteAddress(empty), false);

  // 国家级、省级、市级、区县级名称及邮编都是大范围信息，不能据此同步精确 GPS。
  const adminOnly = rawRows({
    country: "中国",
    state: "浙江省",
    city: "杭州",
    county: "西湖区",
  });
  assert.deepEqual(adminOnly.map((row) => row.value), [
    "中国",
    "浙江省",
    "杭州",
    "西湖区",
  ]);
  assert.equal(concreteAddress(adminOnly), false);
  const cityOnly = rawRows({ city: "杭州" });
  assert.deepEqual(cityOnly.map((row) => row.value), ["", "", "杭州", ""]);
  assert.equal(concreteAddress(cityOnly), false);
  const districtOnly = rawRows({ county: "合成区" });
  assert.deepEqual(districtOnly.map((row) => row.value), ["", "", "", "合成区"]);
  assert.equal(concreteAddress(districtOnly), false);
  const postcodeOnly = rawRows({ postcode: "310000" });
  assert.deepEqual(
    postcodeOnly.slice(4).map((row) => [row.label, row.value]),
    [["邮编", "310000"]],
  );
  assert.equal(concreteAddress(postcodeOnly), false);
  const broadWithPostcode = rawRows({
    country: "中国",
    state: "浙江省",
    city: "杭州",
    county: "西湖区",
    postcode: "310000",
  });
  assert.deepEqual(broadWithPostcode.map((row) => row.value), [
    "中国",
    "浙江省",
    "杭州",
    "西湖区",
    "310000",
  ]);
  assert.equal(concreteAddress(broadWithPostcode), false);

  // 道路：真实街路可以确认；即使其余四行为空，也按标签而非行号识别。
  const roadRows = rawRows({
    country: "中国",
    state: "浙江省",
    city: "杭州",
    county: "西湖区",
    road: "文三路",
  });
  assert.equal(concreteAddress(roadRows), true);
  assert.deepEqual(
    roadRows.slice(4).map((row) => [row.label, row.value]),
    [["道路", "文三路"]],
  );
  const roadOnly = rawRows({ road: "测试路" });
  assert.deepEqual(
    roadOnly.slice(4).map((row) => [row.label, row.value]),
    [["道路", "测试路"]],
  );
  assert.equal(concreteAddress(roadOnly), true);

  // 社区/村/小区/住宅区/片区（含 suburb）属于更细的定位信息。
  const villageRows = rawRows({ village: "龙井村" });
  assert.deepEqual(
    villageRows.slice(4).map((row) => [row.label, row.value]),
    [["社区 / 村", "龙井村"]],
  );
  for (const address of [
    { village: "龙井村" },
    { neighbourhood: "某社区" },
    { residential: "某小区" },
    { suburb: "某小区" },
  ]) {
    assert.equal(
      concreteAddress(rawRows(address)),
      true,
      JSON.stringify(address),
    );
  }

  // 乡镇/街道（town/township/subdistrict）映射到“乡镇 / 街道”行并可确认。
  const townRows = rawRows({ town: "某镇" });
  assert.deepEqual(
    townRows.slice(4).map((row) => [row.label, row.value]),
    [["乡镇 / 街道", "某镇"]],
  );
  for (const address of [
    { town: "某镇" },
    { township: "某乡" },
    { subdistrict: "某街道" },
  ]) {
    assert.equal(
      concreteAddress(rawRows(address)),
      true,
      JSON.stringify(address),
    );
  }

  // 地标/建筑/兴趣点属于具体地点。
  const landmarkRows = rawRows({ amenity: "合成楼" });
  assert.deepEqual(
    landmarkRows.slice(4).map((row) => [row.label, row.value]),
    [["地标", "合成楼"]],
  );
  for (const address of [
    { building: "合成楼" },
    { amenity: "合成楼" },
    { tourism: "合成馆" },
    { historic: "合成塔" },
    { shop: "合成店" },
    { leisure: "合成公园" },
  ]) {
    assert.equal(
      concreteAddress(rawRows(address)),
      true,
      JSON.stringify(address),
    );
  }

  // 孤立门牌号不能单独确认地图坐标：数字、带“号”、字母数字门牌都拒绝。
  const houseRows = rawRows({ house_number: "8号" });
  assert.deepEqual(
    houseRows.slice(4).map((row) => [row.label, row.value]),
    [["门牌号", "8号"]],
  );
  for (const value of ["8", "8号", "12A", "88号"]) {
    assert.equal(concreteAddress(rawRows({ house_number: value })), false, value);
    assert.equal(concreteAddress([createPart("门牌号", value)]), false, value);
  }
  // 门牌值本身含街路/小区/建筑线索，或另有 road 行时，才可以确认。
  const cuedHouseRows = rawRows({ house_number: "灵隐路8号" });
  assert.deepEqual(
    cuedHouseRows.slice(4).map((row) => [row.label, row.value]),
    [["门牌号", "灵隐路8号"]],
  );
  for (const value of [
    "灵隐路8号",
    "灵隐路8号院",
    "灵隐路某小区3幢",
    "灵隐路8号合成楼",
  ]) {
    assert.equal(concreteAddress(rawRows({ house_number: value })), true, value);
    assert.equal(concreteAddress([createPart("门牌号", value)]), true, value);
  }
  const roadWithHouseRows = rawRows({ road: "灵隐路", house_number: "8号" });
  assert.deepEqual(
    roadWithHouseRows.slice(4).map((row) => [row.label, row.value]),
    [
      ["道路", "灵隐路"],
      ["门牌号", "8号"],
    ],
  );
  assert.equal(concreteAddress(roadWithHouseRows), true);

  // 手动维护的规范标签同样按标签判定；完整地址必须是可用的非占位值。
  const complete = createPart("完整地址", "浙江省杭州市西湖区文三路8号");
  for (const row of [
    createPart("道路", "测试路"),
    createPart("社区 / 村", "龙井村"),
    createPart("乡镇 / 街道", "某镇"),
    createPart("门牌号", "灵隐路8号"),
    createPart("地标", "合成楼"),
    complete,
  ]) {
    assert.equal(concreteAddress([row]), true, row.label);
  }

  // 空白、占位词、纯数字/门牌形状、邮编形状都不算具体地址。
  for (const invalid of [
    [createPart("道路", "")],
    [createPart("道路", "   ")],
    [createPart("道路", "道路")],
    [createPart("道路", "310000")],
    [createPart("道路", "12345")],
    [createPart("社区 / 村", "小区")],
    [createPart("地标", "地标")],
    [createPart("完整地址", "完整地址")],
    [createPart("完整地址", "")],
    [createPart("门牌号", "")],
    [createPart("门牌号", "8号")],
    [createPart("门牌号", "12A")],
    [createPart("门牌号", "310000")],
    [createPart("门牌号", "无")],
  ]) {
    assert.equal(concreteAddress(invalid), false, JSON.stringify(invalid));
  }

  // 确认需要有效坐标 + 具体地址，两者缺一不可。
  for (const bad of [undefined, { lat: 999, lng: 0 }, { lat: NaN, lng: 120 }]) {
    for (const accepted of [roadRows, [complete]])
      assert.equal(confirmMapLookup(bad as never, accepted), undefined);
  }
  for (const rejected of [
    empty,
    [],
    adminOnly,
    cityOnly,
    districtOnly,
    postcodeOnly,
    broadWithPostcode,
    houseRows,
    [createPart("门牌号", "8号")],
    [createPart("道路", "")],
    [createPart("道路", "道路")],
  ]) {
    assert.equal(
      confirmMapLookup(point, rejected),
      undefined,
      JSON.stringify(rejected),
    );
  }
  for (const accepted of [
    roadRows,
    roadOnly,
    villageRows,
    townRows,
    cuedHouseRows,
    roadWithHouseRows,
    landmarkRows,
    [complete],
  ]) {
    const result = confirmMapLookup(point, accepted);
    assert.ok(result, JSON.stringify(accepted));
    assert.equal(result.selection.source, "地图");
    assert.deepEqual(result.selection.point, point);
    assert.deepEqual(result.rows, accepted);
  }

  // 确认结果是副本：之后编辑/删除地址或重选地图不会改动查址结果本身。
  const confirmed = confirmMapLookup(point, roadRows);
  assert.ok(confirmed);
  assert.deepEqual(confirmed.selection, {
    point: { lat: 30.252178, lng: 120.163894 },
    source: "地图",
  });
  assert.deepEqual(confirmed.rows, roadRows);
  assert.notEqual(confirmed.rows, roadRows);
  assert.notEqual(confirmed.selection.point, point);
  confirmed.rows[0].value = "被改写";
  confirmed.rows[4].value = "被改写";
  confirmed.selection.point.lat = 0;
  assert.equal(roadRows[0].value, "中国");
  assert.equal(roadRows[4].value, "文三路");
  assert.equal(point.lat, 30.252178);
});

test("手填地址仅按地址评分、仅保存地址，不生成 GPS 也不改变加密格式", async () => {
  const parts = [createPart("国家 / 地区", "中国"), createPart("省 / 州", "浙江省"), createPart("城市", "杭州"), createPart("区 / 县", "西湖区")];
  const guess = {
    address: [
      { label: "country", value: "中国" },
      { label: "province", value: "浙江省" },
      { label: "city", value: "杭州" },
      { label: "district", value: "西湖区" },
    ],
    gps: { lat: 31, lng: 121 },
    confidence: 0.5,
  };
  const manual = scoreCandidate(guess, parts, undefined);
  assert.equal(manual.addressScore, 100);
  assert.equal(manual.gpsScore, undefined);
  assert.equal(manual.basis, "address");
  assert.equal(manual.score, 100);
  const mapped = scoreCandidate(guess, parts, { lat: 31, lng: 121 });
  assert.equal(mapped.gpsScore, 100);
  assert.equal(mapped.basis, "both");
  const [ranked] = leaderboard(
    [{ provider: "ollama", id: "m", model: "m", candidates: [guess] }],
    parts,
    undefined,
  );
  assert.equal(ranked.primary.basis, "address");
  assert.equal(ranked.primary.score, 100);
  // 同一模型预测挂上地图 GPS 后坐标参与评分；无 GPS 时坐标完全不参与。
  const [withMap] = leaderboard(
    [{ provider: "ollama", id: "m", model: "m", candidates: [guess] }],
    parts,
    { lat: 31, lng: 121 },
  );
  assert.equal(withMap.primary.basis, "both");
  assert.equal(withMap.primary.gpsScore, 100);
  assert.equal(withMap.primary.score, 100);

  const { key, vault } = await encryptLocation(parts, undefined);
  assert.doesNotMatch(JSON.stringify(vault), /杭州|西湖区|"gps"|"point"/);
  const saved = await decryptAnswer(vault, key);
  assert.deepEqual(saved, { parts, gps: undefined });
  // 旧版答案解密兼容返回 gps: undefined；地址仍然完整，且没有任何地图/照片坐标。
  assert.equal(saved.gps, undefined);
});
