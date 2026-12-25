import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cityMapping } from "city-timezones";
import {
  buildCityAtlasBundle,
  type CityAtlasBundle,
} from "../vite-plugin-city-atlas.ts";
import {
  decodeCityAtlas,
  loadCityAtlas,
  type AtlasCity,
} from "../src/cityAtlas.ts";
import { nearestCity } from "../src/metadata.ts";

const bundle = buildCityAtlasBundle();
const payload = JSON.parse(bundle.json) as Record<string, unknown>;
const decoded = decodeCityAtlas(payload);

function sameCity(
  expected: AtlasCity | undefined,
  actual: AtlasCity | undefined,
): boolean {
  if (expected === undefined || actual === undefined) {
    return expected === actual;
  }
  return (
    expected.lat === actual.lat &&
    expected.lng === actual.lng &&
    expected.iso2 === actual.iso2 &&
    expected.province === actual.province &&
    expected.city === actual.city
  );
}

test("精简资源只含所需五列，带内容哈希且体积显著缩小", (t) => {
  assert.deepEqual(Object.keys(payload).sort(), [
    "city",
    "iso2",
    "ix",
    "lat",
    "lng",
    "n",
    "province",
    "px",
    "v",
  ]);
  assert.equal(payload.v, 1);
  assert.equal(payload.n, cityMapping.length);
  for (const dropped of [
    "pop",
    "country",
    "iso3",
    "timezone",
    "exactCity",
    "city_ascii",
    "state_ansi",
    "exactProvince",
  ]) {
    assert.equal(Object.hasOwn(payload, dropped), false, dropped);
  }
  assert.equal(bundle.cityCount, 7329);
  assert.equal(
    bundle.hash,
    createHash("sha256").update(bundle.json).digest("hex").slice(0, 12),
  );
  assert.equal(bundle.fileName, `city-atlas-${bundle.hash}.json`);
  assert.equal(bundle.bytes, Buffer.byteLength(bundle.json, "utf8"));
  // Baseline city-timezones JS chunk was ~1,426 KB; keep the raw atlas far below it.
  assert.ok(bundle.bytes < 260_000, `atlas grew to ${bundle.bytes} bytes`);
  t.diagnostic(
    `atlas ${bundle.fileName}: ${bundle.bytes} bytes raw, ${bundle.cityCount} cities`,
  );
});

test("全部城市按原始顺序无损还原五列", () => {
  assert.equal(decoded.length, cityMapping.length);
  for (let i = 0; i < cityMapping.length; i++) {
    const source = cityMapping[i]!;
    const city = decoded[i]!;
    assert.deepEqual(Object.keys(city).sort(), [
      "city",
      "iso2",
      "lat",
      "lng",
      "province",
    ]);
    assert.strictEqual(city.lat, source.lat, `lat #${i} ${source.city}`);
    assert.strictEqual(city.lng, source.lng, `lng #${i} ${source.city}`);
    assert.strictEqual(city.iso2, source.iso2, `iso2 #${i} ${source.city}`);
    assert.strictEqual(
      city.province,
      source.province,
      `province #${i} ${source.city}`,
    );
    assert.strictEqual(city.city, source.city, `city #${i}`);
  }
  // Upstream rows with the numeric -99 iso2 sentinel keep their value and type.
  const numericIso = cityMapping
    .map((city, index) => ({ city, index }))
    .filter(({ city }) => typeof city.iso2 !== "string");
  assert.equal(numericIso.length, 7);
  for (const { index, city } of numericIso) {
    assert.strictEqual(decoded[index]!.iso2, -99);
    assert.strictEqual(typeof decoded[index]!.iso2, "number");
    assert.equal(decoded[index]!.city, city.city);
  }
  // Empty strings and accented names also survive the round trip.
  const emptyProvince = cityMapping.filter((city) => city.province === "").length;
  assert.equal(
    decoded.filter((city) => city.province === "").length,
    emptyProvince,
  );
  assert.ok(decoded.some((city) => city.city === "Tômbua"));
});

test("nearestCity 在所有城市附近与随机全球点上与原库结果一致", () => {
  const offsets: readonly [number, number][] = [
    [0, 0],
    [0.01, -0.01],
    [-0.25, 0.25],
    [0.59, -0.59],
  ];
  for (let i = 0; i < cityMapping.length; i++) {
    const { lat, lng, city } = cityMapping[i]!;
    for (const [dLat, dLng] of offsets) {
      const expected = nearestCity(lat + dLat, lng + dLng, cityMapping);
      const actual = nearestCity(lat + dLat, lng + dLng, decoded);
      assert.ok(
        sameCity(expected, actual),
        `${city} @ ${lat + dLat},${lng + dLng}: ${expected?.city} != ${actual?.city}`,
      );
    }
  }

  // Deterministic pseudo-random global probes, including oceans / poles where
  // nearestCity is expected to return undefined.
  let seed = 0x9e3779b9;
  const random = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 0x100000000;
  };
  for (let i = 0; i < 4000; i++) {
    const lat = random() * 180 - 90;
    const lng = random() * 360 - 180;
    const expected = nearestCity(lat, lng, cityMapping);
    const actual = nearestCity(lat, lng, decoded);
    assert.ok(
      sameCity(expected, actual),
      `probe ${lat},${lng}: ${expected?.city} != ${actual?.city}`,
    );
  }
});

test("Node 路径按需加载原库并保持导入/单测兼容", async () => {
  const first = loadCityAtlas();
  const second = loadCityAtlas();
  assert.strictEqual(first, second);
  const atlas = await first;
  assert.equal(atlas, cityMapping);
  assert.equal(atlas.length, 7329);
  const probe = cityMapping[0]!;
  const expected = nearestCity(probe.lat, probe.lng, cityMapping);
  const actual = nearestCity(probe.lat, probe.lng, atlas);
  assert.ok(sameCity(expected, actual));
  assert.equal(actual?.city, probe.city);
});

test("损坏或版本不匹配的资源会被拒绝", () => {
  const clone = (): Record<string, unknown> => structuredClone(payload);
  assert.throws(() => decodeCityAtlas({ ...clone(), v: 2 }), /版本/);
  assert.throws(() => decodeCityAtlas({ ...clone(), n: 1 }), /城市/);
  assert.throws(() => decodeCityAtlas({ ...clone(), lng: "!" }), /Base64|数量/);
  assert.throws(
    () => decodeCityAtlas({ ...clone(), city: ["only one"] }),
    /列长度/,
  );
  const badIso = clone();
  badIso.ix = "!";
  assert.throws(() => decodeCityAtlas(badIso), /损坏/);
  assert.throws(() => decodeCityAtlas(null), /根节点/);
});

test("浏览器路径同源按需一次加载，复用同一结果", async () => {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const originalFetch = globalThis.fetch;
  const globals = globalThis as unknown as {
    window?: unknown;
    __CITY_ATLAS_URL__?: string;
    fetch: typeof fetch;
  };
  try {
    globals.window = {};
    globals.__CITY_ATLAS_URL__ = `/assets/${bundle.fileName}`;
    globals.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      calls.push({ url: String(input), init });
      return new Response(bundle.json, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const first = loadCityAtlas();
    const second = loadCityAtlas();
    assert.strictEqual(first, second);
    const [a, b] = await Promise.all([first, second]);
    assert.strictEqual(a, b);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, `/assets/${bundle.fileName}`);
    assert.equal(calls[0]!.init?.credentials, "same-origin");
    assert.equal(a.length, cityMapping.length);
    assert.ok(sameCity(cityMapping[0], a[0]));
    assert.ok(sameCity(cityMapping[7328], a[7328]));
    assert.strictEqual(
      await loadCityAtlas(),
      a,
      "resolved atlas must stay cached",
    );
    assert.equal(calls.length, 1);
  } finally {
    delete globals.window;
    delete globals.__CITY_ATLAS_URL__;
    globals.fetch = originalFetch;
  }
});
