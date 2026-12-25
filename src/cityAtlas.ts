import type { CityData } from "city-timezones";

/**
 * The only city columns the production frontend consumes. iso2 keeps the
 * upstream type (string) even though a few raw rows carry numeric -99; the
 * decoder below preserves those values unchanged.
 */
export type AtlasCity = Pick<
  CityData,
  "lat" | "lng" | "iso2" | "province" | "city"
>;

// Injected by vite-plugin-city-atlas.ts in both dev and production builds.
declare const __CITY_ATLAS_URL__: string;

const ATLAS_VERSION = 1;
const COORD_SCALE = 1e9;
const BASE64URL =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const BASE64URL_CODES = (() => {
  const table = new Int8Array(128).fill(-1);
  for (let i = 0; i < BASE64URL.length; i++) {
    table[BASE64URL.charCodeAt(i)] = i;
  }
  return table;
})();

type EncodedAtlas = {
  v: number;
  n: number;
  lat: string;
  lng: string;
  iso2: (string | number)[];
  ix: string;
  province: string[];
  px: string;
  city: string[];
};

function base64Digit(code: number): number {
  const value = code >= 0 && code < 128 ? BASE64URL_CODES[code]! : -1;
  if (value < 0) throw new Error("城市库数据损坏：索引编码无效");
  return value;
}

function decodeBase64Url(text: string): Uint8Array {
  if (typeof text !== "string" || text.length % 4 === 1) {
    throw new Error("城市库数据损坏：Base64 编码无效");
  }
  const bytes = new Uint8Array((text.length * 6) >> 3);
  let accumulator = 0;
  let bits = 0;
  let position = 0;
  for (let i = 0; i < text.length; i++) {
    const value = base64Digit(text.charCodeAt(i));
    accumulator = (accumulator << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[position++] = (accumulator >> bits) & 255;
    }
  }
  return bytes;
}

function decodeCoordinates(
  text: string,
  count: number,
  label: string,
): Float64Array {
  const bytes = decodeBase64Url(text);
  const values = new Float64Array(count);
  let index = 0;
  let previous = 0;
  let position = 0;
  while (position < bytes.length) {
    if (index >= count) {
      throw new Error(`城市库数据损坏：${label} 数量超出预期`);
    }
    let zigzag = 0;
    let multiplier = 1;
    let byte: number;
    do {
      if (position >= bytes.length) {
        throw new Error(`城市库数据损坏：${label} 变长编码截断`);
      }
      byte = bytes[position++]!;
      zigzag += (byte & 127) * multiplier;
      multiplier *= 128;
    } while (byte & 128);
    const delta = zigzag % 2 === 0 ? zigzag / 2 : -(zigzag + 1) / 2;
    previous += delta;
    values[index++] = previous / COORD_SCALE;
  }
  if (index !== count) {
    throw new Error(`城市库数据损坏：${label} 数量不足`);
  }
  return values;
}

/**
 * Decodes the compact JSON emitted by vite-plugin-city-atlas.ts back into the
 * five-column city records, preserving source order and coordinate values.
 */
export function decodeCityAtlas(payload: unknown): AtlasCity[] {
  if (typeof payload !== "object" || payload === null) {
    throw new Error("城市库数据损坏：根节点无效");
  }
  const data = payload as Partial<EncodedAtlas>;
  if (data.v !== ATLAS_VERSION) {
    throw new Error("城市库数据版本不匹配");
  }
  const { n, iso2, province, city } = data;
  if (typeof n !== "number" || !Number.isInteger(n) || n <= 0) {
    throw new Error("城市库数据损坏：城市数量无效");
  }
  if (typeof data.lat !== "string" || typeof data.lng !== "string") {
    throw new Error("城市库数据损坏：缺少坐标列");
  }
  if (
    !Array.isArray(iso2) ||
    !Array.isArray(province) ||
    !Array.isArray(city) ||
    city.length !== n
  ) {
    throw new Error("城市库数据损坏：列长度不一致");
  }
  const lat = decodeCoordinates(data.lat, n, "纬度");
  const lng = decodeCoordinates(data.lng, n, "经度");
  const isoIndexes = decodeBase64Url(data.ix ?? "");
  if (isoIndexes.length !== n) {
    throw new Error("城市库数据损坏：iso2 索引数量不一致");
  }
  if (typeof data.px !== "string" || data.px.length !== n * 2) {
    throw new Error("城市库数据损坏：省份索引数量不一致");
  }

  const cities = new Array<AtlasCity>(n);
  for (let i = 0; i < n; i++) {
    const iso = iso2[isoIndexes[i]!];
    if (typeof iso !== "string" && typeof iso !== "number") {
      throw new Error("城市库数据损坏：iso2 索引越界");
    }
    const provincePosition =
      base64Digit(data.px.charCodeAt(i * 2)) * 64 +
      base64Digit(data.px.charCodeAt(i * 2 + 1));
    const provinceName = province[provincePosition];
    if (typeof provinceName !== "string") {
      throw new Error("城市库数据损坏：省份索引越界");
    }
    const cityName = city[i];
    if (typeof cityName !== "string") {
      throw new Error("城市库数据损坏：城市名称缺失");
    }
    cities[i] = {
      lat: lat[i]!,
      lng: lng[i]!,
      iso2: iso as string,
      province: provinceName,
      city: cityName,
    };
  }
  return cities;
}

let browserAtlas: Promise<readonly AtlasCity[]> | undefined;
let nodeAtlas: Promise<readonly AtlasCity[]> | undefined;
const NODE_CITY_MODULE = "city-timezones";

/**
 * Returns the city atlas for the current runtime.
 *
 * Browser: one same-origin fetch of the hashed static JSON, cached for the
 * lifetime of the page (a failed request clears the cache so it can retry).
 * Node/tests: lazily import the installed city-timezones package as before.
 * The variable specifier keeps Vite from bundling city-timezones into the web
 * build.
 */
export function loadCityAtlas(): Promise<readonly AtlasCity[]> {
  if (typeof window === "undefined") {
    if (!nodeAtlas) {
      nodeAtlas = import(/* @vite-ignore */ NODE_CITY_MODULE)
        .then((module) => module.cityMapping as readonly AtlasCity[])
        .catch((error: unknown) => {
          nodeAtlas = undefined;
          throw error;
        });
    }
    return nodeAtlas;
  }

  if (!browserAtlas) {
    browserAtlas = fetch(__CITY_ATLAS_URL__, { credentials: "same-origin" })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(`城市库资源加载失败（HTTP ${response.status}）`);
        }
        return decodeCityAtlas(await response.json());
      })
      .catch((error: unknown) => {
        browserAtlas = undefined;
        throw error;
      });
  }
  return browserAtlas;
}
