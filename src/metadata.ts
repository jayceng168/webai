import { createPart, initialParts } from "./address";
import type { Coordinates, LocationPart } from "./scoring";
import { loadCityAtlas, type AtlasCity } from "./cityAtlas";

const provinces: Record<string, string> = {
  Beijing: "北京",
  Shanghai: "上海",
  Tianjin: "天津",
  Chongqing: "重庆",
  Zhejiang: "浙江",
  Jiangsu: "江苏",
  Guangdong: "广东",
  Guangxi: "广西",
  Fujian: "福建",
  Hainan: "海南",
  Hebei: "河北",
  Henan: "河南",
  Anhui: "安徽",
  Sichuan: "四川",
  Hunan: "湖南",
  Hubei: "湖北",
  Jiangxi: "江西",
  Shandong: "山东",
  Shanxi: "山西",
  Shaanxi: "陕西",
  Gansu: "甘肃",
  Yunnan: "云南",
  Guizhou: "贵州",
  Jilin: "吉林",
  Heilongjiang: "黑龙江",
  Liaoning: "辽宁",
  Xizang: "西藏",
  "Nei Mongol": "内蒙古",
  "Xinjiang Uygur": "新疆",
  "Ningxia Hui": "宁夏",
  Qinghai: "青海",
};
const cities: Record<string, string> = {
  Beijing: "北京",
  Shanghai: "上海",
  Tianjin: "天津",
  Chongqing: "重庆",
  Hangzhou: "杭州",
  Ningbo: "宁波",
  Guangzhou: "广州",
  Shenzhen: "深圳",
  Wuhan: "武汉",
  Nanjing: "南京",
  Suzhou: "苏州",
  Chengdu: "成都",
  Changsha: "长沙",
  Hefei: "合肥",
  Zhengzhou: "郑州",
  Jinan: "济南",
  Qingdao: "青岛",
  Xiamen: "厦门",
  Fuzhou: "福州",
  Dalian: "大连",
  Kunming: "昆明",
  Wuxi: "无锡",
  Harbin: "哈尔滨",
  Shenyang: "沈阳",
  Xian: "西安",
  "Xi'an": "西安",
};
export function nearestCity<T extends AtlasCity>(
  lat: number,
  lng: number,
  atlas: readonly T[],
) {
  let best: T | undefined;
  let distance = 65;
  const rad = Math.PI / 180;
  for (const city of atlas) {
    if (Math.abs(city.lat - lat) > 0.6) continue;
    const a =
      Math.sin(((city.lat - lat) * rad) / 2) ** 2 +
      Math.cos(lat * rad) *
        Math.cos(city.lat * rad) *
        Math.sin(((city.lng - lng) * rad) / 2) ** 2;
    const km = 12742 * Math.asin(Math.sqrt(a));
    if (km < distance) {
      best = city;
      distance = km;
    }
  }
  return best;
}
export type Detected = {
  parts: LocationPart[];
  gps?: string;
  point?: Coordinates;
  approximate: boolean;
};
export async function detectLocation(file: File): Promise<Detected> {
  const { default: exifr } = await import("exifr");
  // In a browser exifr can read just the file slices containing metadata.
  const source =
    typeof FileReader === "undefined" ? await file.arrayBuffer() : file;
  const meta =
    (await exifr.parse(source, {
      gps: true,
      iptc: true,
      xmp: true,
      exif: true,
      mergeOutput: true,
    })) ?? {};
  return locationFields(meta);
}
export async function locationFields(
  meta: Record<string, unknown>,
): Promise<Detected> {
  const read = (...keys: string[]) => {
    for (const key of keys) {
      const value = meta[key];
      if (typeof value === "string" && value.trim())
        return value.trim().slice(0, 200);
    }
    return "";
  };
  const lat = meta.latitude,
    lng = meta.longitude;
  let gps: string | undefined,
    city: AtlasCity | undefined,
    point: Coordinates | undefined;
  if (
    typeof lat === "number" &&
    typeof lng === "number" &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180
  ) {
    point = { lat, lng };
    gps = lat.toFixed(6) + ", " + lng.toFixed(6);
    city = nearestCity(lat, lng, await loadCityAtlas().catch(() => []));
  }
  const code =
    read("CountryCode", "CountryPrimaryLocationCode") ||
    (typeof city?.iso2 === "string" ? city.iso2 : "");
  const country =
    /^[A-Z]{2}$/.test(code) && typeof Intl.DisplayNames === "function"
      ? new Intl.DisplayNames(["zh"], { type: "region" }).of(code)
      : code;
  const parts = initialParts();
  parts[0].value =
    read("Country", "CountryName", "CountryPrimaryLocationName") ||
    country ||
    "";
  parts[1].value =
    read("State", "Province", "ProvinceState", "StateProvince") ||
    provinces[city?.province ?? ""] ||
    city?.province ||
    "";
  parts[2].value =
    read("City", "LocationCity") ||
    cities[city?.city ?? ""] ||
    city?.city ||
    "";
  if (
    !read("State", "Province", "ProvinceState", "StateProvince") &&
    parts[1].value === parts[2].value
  )
    parts[1].value = "";
  parts[3].value = read("District", "County");
  const detail = read(
    "Sublocation",
    "SubLocation",
    "Location",
    "LocationName",
    "ContentLocationName",
  );
  if (detail) parts.push(createPart("地标", detail));
  const address = read("Address", "FullAddress");
  if (address) parts.push(createPart("完整地址", address));
  return {
    parts,
    gps,
    point,
    approximate: !!city && !read("City", "LocationCity"),
  };
}
