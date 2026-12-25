import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { Plugin } from "vite";

/**
 * Builds the browser city atlas from the installed city-timezones data.
 *
 * Only the five columns used by detectLocation/nearestCity are kept. The
 * generated JSON is never written into the source tree: this plugin emits it
 * as a content-hashed build asset and serves the same bytes from memory in
 * dev. The compact format is decoded by src/cityAtlas.ts.
 *
 * Layout (v1):
 *   lat, lng  base64url zig-zag varint deltas of coordinates scaled by 1e9
 *   iso2      dictionary of raw iso2 values (including numeric sentinels)
 *   ix        base64url bytes, one iso2 dictionary index per city
 *   province  dictionary of province strings
 *   px        two base64url digits (12 bits) per city, province dictionary index
 *   city      city names in original source order
 */
const ATLAS_VERSION = 1;
const COORD_SCALE = 1e9;
const BASE64URL =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const require = createRequire(import.meta.url);

type SourceCity = {
  lat: number;
  lng: number;
  iso2: string | number;
  province: string;
  city: string;
};

export type CityAtlasBundle = {
  /** Compact JSON payload, also the exact bytes served/emitted. */
  json: string;
  /** Truncated SHA-256 of the payload. */
  hash: string;
  /** Hashed file name without directory. */
  fileName: string;
  /** UTF-8 byte length of json. */
  bytes: number;
  cityCount: number;
};

let cachedBundle: CityAtlasBundle | undefined;

function encodeBase64Url(bytes: ArrayLike<number>): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1]! : 0;
    const b2 = has2 ? bytes[i + 2]! : 0;
    out += BASE64URL[b0 >> 2]! + BASE64URL[((b0 & 3) << 4) | (b1 >> 4)]!;
    if (has1) out += BASE64URL[((b1 & 15) << 2) | (b2 >> 6)]!;
    if (has2) out += BASE64URL[b2 & 63]!;
  }
  return out;
}

function encodeVarintCoordinates(values: readonly number[]): string {
  const bytes: number[] = [];
  let previous = 0;
  for (const value of values) {
    const scaled = Math.round(value * COORD_SCALE);
    if (
      !Number.isSafeInteger(scaled) ||
      scaled / COORD_SCALE !== value
    ) {
      throw new Error(
        `city atlas: coordinate ${value} cannot be represented exactly`,
      );
    }
    const delta = scaled - previous;
    previous = scaled;
    let zigzag = delta >= 0 ? delta * 2 : -delta * 2 - 1;
    while (zigzag >= 128) {
      bytes.push((zigzag % 128) | 128);
      zigzag = Math.floor(zigzag / 128);
    }
    bytes.push(zigzag);
  }
  return encodeBase64Url(bytes);
}

function encodeFixedIndex(value: number, width: number): string {
  let out = "";
  for (let i = 0; i < width; i++) {
    out = BASE64URL[value & 63]! + out;
    value = Math.floor(value / 64);
  }
  if (value !== 0) {
    throw new Error(`city atlas: index does not fit in ${width} base64 digits`);
  }
  return out;
}

/**
 * Generates (once per process) the compact atlas from the installed
 * city-timezones package. Exported for tests and tooling.
 */
export function buildCityAtlasBundle(): CityAtlasBundle {
  if (cachedBundle) return cachedBundle;

  const sourcePath = require.resolve("city-timezones/data/cityMap.json");
  const raw: unknown = JSON.parse(readFileSync(sourcePath, "utf8"));
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("city atlas: city-timezones cityMap.json is missing or empty");
  }

  const lat: number[] = [];
  const lng: number[] = [];
  const city: string[] = [];
  const iso2: (string | number)[] = [];
  const iso2Index = new Map<string, number>();
  const iso2Bytes: number[] = [];
  const province: string[] = [];
  const provinceIndex = new Map<string, number>();
  const provinceDigits: string[] = [];

  for (const item of raw as SourceCity[]) {
    const { lat: latitude, lng: longitude, iso2: iso, province: prov, city: name } =
      item ?? ({} as Partial<SourceCity>);
    if (
      typeof latitude !== "number" ||
      !Number.isFinite(latitude) ||
      typeof longitude !== "number" ||
      !Number.isFinite(longitude)
    ) {
      throw new Error("city atlas: invalid coordinates in cityMap.json");
    }
    if (typeof prov !== "string" || typeof name !== "string") {
      throw new Error("city atlas: invalid province/city in cityMap.json");
    }
    if (typeof iso !== "string" && typeof iso !== "number") {
      throw new Error("city atlas: invalid iso2 in cityMap.json");
    }

    lat.push(latitude);
    lng.push(longitude);
    city.push(name);

    // Keep the raw type/value: upstream data contains numeric -99 sentinels.
    const isoKey = `${typeof iso}:${String(iso)}`;
    let isoPosition = iso2Index.get(isoKey);
    if (isoPosition === undefined) {
      isoPosition = iso2.length;
      iso2Index.set(isoKey, isoPosition);
      iso2.push(iso);
    }
    if (isoPosition > 255) {
      throw new Error("city atlas: iso2 dictionary no longer fits in one byte");
    }
    iso2Bytes.push(isoPosition);

    let provincePosition = provinceIndex.get(prov);
    if (provincePosition === undefined) {
      provincePosition = province.length;
      provinceIndex.set(prov, provincePosition);
      province.push(prov);
    }
    if (provincePosition > 4095) {
      throw new Error("city atlas: province dictionary no longer fits in 12 bits");
    }
    provinceDigits.push(encodeFixedIndex(provincePosition, 2));
  }

  const payload = {
    v: ATLAS_VERSION,
    n: raw.length,
    lat: encodeVarintCoordinates(lat),
    lng: encodeVarintCoordinates(lng),
    iso2,
    ix: encodeBase64Url(iso2Bytes),
    province,
    px: provinceDigits.join(""),
    city,
  };
  const json = JSON.stringify(payload);
  const hash = createHash("sha256").update(json).digest("hex").slice(0, 12);
  cachedBundle = {
    json,
    hash,
    fileName: `city-atlas-${hash}.json`,
    bytes: Buffer.byteLength(json),
    cityCount: raw.length,
  };
  return cachedBundle;
}

function normalizeBase(base: string): string {
  if (!base) return "/";
  return base.endsWith("/") ? base : `${base}/`;
}

function normalizeAssetsDir(assetsDir: string): string {
  const trimmed = assetsDir.replace(/^\/+|\/+$/g, "");
  return trimmed ? `${trimmed}/` : "";
}

/**
 * Vite plugin that replaces the city-timezones runtime import with a single
 * same-origin JSON request for the compact, content-hashed atlas.
 */
export function cityAtlasPlugin(): Plugin {
  const atlas = buildCityAtlasBundle();
  let command: "serve" | "build" = "build";
  let base = "/";
  let assetsDir = "assets/";
  let devUrl = "";
  let buildUrl = "";

  const refreshUrls = () => {
    devUrl = `${base === "./" ? "/" : base}@city-atlas/${atlas.fileName}`;
    buildUrl = `${base}${assetsDir}${atlas.fileName}`;
  };

  return {
    name: "city-atlas",
    enforce: "pre",
    config(config, env) {
      command = env.command;
      base = normalizeBase(config.base ?? "/");
      assetsDir = normalizeAssetsDir(config.build?.assetsDir ?? "assets");
      refreshUrls();
      return {
        define: {
          __CITY_ATLAS_URL__: JSON.stringify(
            command === "serve" ? devUrl : buildUrl,
          ),
        },
      };
    },
    configResolved(config) {
      // Other plugins may adjust base/assetsDir; keep URLs in sync with the
      // resolved values. The define above already used this project's values.
      base = normalizeBase(config.base);
      assetsDir = normalizeAssetsDir(config.build.assetsDir);
      refreshUrls();
    },
    buildStart() {
      if (command !== "build") return;
      this.emitFile({
        type: "asset",
        fileName: `${assetsDir}${atlas.fileName}`,
        source: atlas.json,
      });
    },
    configureServer(server) {
      const devPrefix = `${base === "./" ? "/" : base}@city-atlas/`;
      server.middlewares.use((request, response, next) => {
        const pathname = (request.url ?? "").split("?")[0];
        if (!pathname.startsWith(devPrefix)) return next();
        if (pathname !== devUrl) {
          response.statusCode = 404;
          response.setHeader("Content-Type", "text/plain; charset=utf-8");
          response.end("Unknown city atlas revision");
          return;
        }
        response.statusCode = 200;
        response.setHeader("Content-Type", "application/json; charset=utf-8");
        response.setHeader("Content-Length", String(atlas.bytes));
        response.setHeader(
          "Cache-Control",
          "public, max-age=31536000, immutable",
        );
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.end(atlas.json);
      });
    },
  };
}
