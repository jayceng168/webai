import { createPart, levels } from "./address";
import { concreteAddress } from "./location";
import { coordinates, validPoint, type Coordinates } from "./scoring";

export const formatGPS = ({ lat, lng }: Coordinates) =>
  `${lat.toFixed(6)}, ${lng.toFixed(6)}`;
export function parsePoint(text: string) {
  const fields = text.trim().split(/[,，\s]+/);
  if (
    fields.length !== 2 ||
    !fields.every((v) => /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(v))
  )
    return;
  return coordinates(Number(fields[0]), Number(fields[1]));
}

export function reverseParts(input: unknown) {
  if (!input || typeof input !== "object") return [];
  const address = (input as { address?: Record<string, unknown> }).address;
  if (!address || typeof address !== "object") return [];
  const seen = new Set<string>();
  const fields = [
    ["country"],
    ["state", "province", "region"],
    ["city", "municipality", "state_district"],
    ["city_district", "district", "county", "borough"],
    ["town", "township", "subdistrict"],
    ["village", "neighbourhood", "quarter", "residential", "hamlet", "suburb"],
    ["road", "pedestrian", "footway", "path"],
    ["house_number"],
    ["postcode"],
    [
      "attraction",
      "tourism",
      "amenity",
      "historic",
      "building",
      "shop",
      "leisure",
    ],
  ];
  const result = fields.map((keys, index) => {
    let value = "";
    for (const key of keys) {
      const raw = address[key];
      if (typeof raw !== "string" || !raw.trim() || seen.has(raw.trim()))
        continue;
      value = raw.trim().slice(0, 200);
      seen.add(value);
      break;
    }
    return createPart(levels[index], value);
  });
  if (!seen.size) return [];
  return result.filter((item, index) => index < 4 || item.value);
}

// Only invoked by the explicit one-point consent action. No proxy, address,
// file, account cookies, page path, keys or model identifiers are sent.
let nextLookup = 0;
export async function reversePoint(point: Coordinates, signal: AbortSignal) {
  if (!validPoint(point)) throw Error("坐标无效。");
  if (Date.now() < nextLookup) throw Error("请稍等一秒再查址。");
  nextLookup = Date.now() + 1100;
  const url = new URL("https://nominatim.openstreetmap.org/reverse");
  url.search = new URLSearchParams({
    format: "jsonv2",
    lat: point.lat.toFixed(6),
    lon: point.lng.toFixed(6),
    zoom: "18",
    addressdetails: "1",
    "accept-language": "zh-CN,zh,en",
  }).toString();
  try {
    const response = await fetch(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "origin",
      redirect: "error",
    });
    if (!response.ok) throw Error();
    const rows = reverseParts(await response.json());
    if (concreteAddress(rows)) return rows;
  } catch {
    signal.throwIfAborted();
    throw Error(
      "查址服务暂时不可用，未修改任何地址或坐标。请重试、更换选点，或手动填写地址（仅按地址评分）。",
    );
  }
  throw Error(
    "该点附近未找到具体地址，未修改任何地址或坐标。请更换选点重试，或手动填写地址（仅按地址评分）。",
  );
}
