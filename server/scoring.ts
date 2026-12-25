export type LocationPart = { id: string; label: string; value: string };
export type GuessedPart = { label: string; value: string };
export type Coordinates = { lat: number; lng: number };
export function validPoint(point: unknown): point is Coordinates {
  if (!point || typeof point !== "object") return false;
  const { lat, lng } = point as Coordinates;
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180
  );
}
export function coordinates(lat: unknown, lng: unknown) {
  const point = { lat, lng };
  if (validPoint(point)) return point;
}
export function distanceMeters(a: Coordinates, b: Coordinates) {
  if (!validPoint(a) || !validPoint(b)) throw Error("无效经纬度");
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) *
      Math.cos(b.lat * rad) *
      Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  const meters =
    2 * 6371008.8 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, h))));
  // Subtracting nearby latitudes can turn exactly 20 m into 20.0000000004.
  // Snap only machine-level noise at the threshold, never a rounded display value.
  return Math.abs(meters - 20) < 1e-8 ? 20 : meters;
}
// 20 m → 100, 200 m → 80, 2 km → 60, 20 km → 40, 200 km → 20, 2000 km → 0.
export function proximityScore(meters: number) {
  if (!Number.isFinite(meters) || meters < 0) throw Error("无效距离");
  if (meters <= 20) return 100;
  // Rounding to one decimal must never turn a near miss into a perfect hit.
  return Math.max(0, Math.min(99.9, 100 - 20 * Math.log10(meters / 20)));
}
export type Candidate = {
  address: GuessedPart[];
  // New responses always include gps; pre-v3 records may have omitted it.
  gps?: Coordinates | null;
  confidence: number;
  reasoning?: string;
};
export type RankedPart = {
  label: string;
  guessed: string;
  matched: boolean;
};
export type RankedCandidate = Candidate & {
  score: number;
  addressScore: number;
  gpsScore?: number;
  meters?: number;
  basis: "address" | "gps" | "both";
  parts: RankedPart[];
};

export type AddressCategory =
  | "country"
  | "region"
  | "city"
  | "district"
  | "locality"
  | "neighborhood"
  | "street"
  | "houseNumber"
  | "postalCode"
  | "landmark"
  | "fullAddress";

export const categoryAliases: Record<AddressCategory, string[]> = {
  country: [
    "country",
    "nation",
    "country/region",
    "国家",
    "国别",
    "国家/地区",
    "国家地区",
    "所在国家",
    "国",
  ],
  region: [
    "region",
    "province",
    "state",
    "admin1",
    "territory",
    "省",
    "州",
    "省/州",
    "省州",
    "省份",
    "自治区",
    "特别行政区",
    "省级",
    "省级行政区",
    "一级行政区",
    "大区",
    "所在省份",
    "所在省",
  ],
  city: [
    "city",
    "prefecture",
    "municipality",
    "admin2",
    "市",
    "城市",
    "地级市",
    "地级行政区",
    "直辖市",
    "所在城市",
    "所在市",
  ],
  district: [
    "district",
    "county",
    "admin3",
    "arrondissement",
    "县",
    "区",
    "郡",
    "旗",
    "区县",
    "县区",
    "县级市",
    "自治县",
    "县级行政区",
    "所在区县",
    "所在区",
    "所在县",
  ],
  locality: [
    "locality",
    "town",
    "township",
    "subdistrict",
    "admin4",
    "乡",
    "镇",
    "乡镇",
    "街道",
    "街道办",
    "乡镇街道",
    "乡级行政区",
  ],
  neighborhood: [
    "neighborhood",
    "neighbourhood",
    "suburb",
    "community",
    "quarter",
    "block",
    "village",
    "社区",
    "村",
    "行政村",
    "小区",
    "居民区",
    "街区",
    "商圈",
    "社区/村",
  ],
  street: [
    "street",
    "road",
    "avenue",
    "lane",
    "drive",
    "boulevard",
    "道路",
    "路名",
    "路",
    "街",
    "巷",
    "弄",
    "胡同",
    "大道",
  ],
  houseNumber: [
    "house",
    "house number",
    "building",
    "building name",
    "unit",
    "门牌",
    "门牌号",
    "门牌号码",
    "楼栋",
    "楼号",
    "楼栋号",
    "户号",
    "单元",
    "建筑名",
  ],
  postalCode: [
    "postal code",
    "postcode",
    "zip",
    "zip code",
    "邮编",
    "邮政编码",
  ],
  landmark: [
    "landmark",
    "poi",
    "place",
    "attraction",
    "地标",
    "地标建筑",
    "附近地标",
    "景点",
    "场所",
    "兴趣点",
    "地点",
    "建筑",
  ],
  fullAddress: [
    "address",
    "full address",
    "complete address",
    "完整地址",
    "详细地址",
    "全地址",
    "完整位置",
    "完整地点",
    "地址",
  ],
};

const countryEquivalents = [
  ["china", "cn", "中国", "中华人民共和国", "prc", "peoplesrepublicofchina"],
  [
    "usa",
    "us",
    "美国",
    "美利坚合众国",
    "unitedstates",
    "unitedstatesofamerica",
    "theunitedstatesofamerica",
  ],
  [
    "uk",
    "英国",
    "大不列颠及北爱尔兰联合王国",
    "unitedkingdom",
    "greatbritain",
    "britain",
  ],
  ["southkorea", "韩国", "大韩民国", "republicofkorea", "kr"],
  ["japan", "日本"],
  ["france", "法国", "法兰西共和国"],
  ["germany", "德国", "德意志联邦共和国"],
  ["canada", "加拿大"],
  ["australia", "澳大利亚", "澳洲"],
  ["singapore", "新加坡", "新加坡共和国", "republicofsingapore"],
  ["hongkong", "香港", "香港特别行政区", "hongkongsar"],
  ["macao", "澳门", "澳门特别行政区", "macau", "macaosar"],
  ["taiwan", "台湾", "台湾地区"],
];

const equivalentTokenMap = new Map<string, string>();
for (const group of countryEquivalents) {
  const canonical = group[0];
  for (const alias of group) {
    equivalentTokenMap.set(compact(alias), canonical);
  }
}

// Built-in region names work offline and avoid sending the answer to a geocoder.
if (typeof Intl.DisplayNames === "function") {
  const regions = ["zh-Hans", "zh-Hant", "en"].map(
    (locale) =>
      new Intl.DisplayNames(locale, { type: "region", fallback: "none" }),
  );
  for (let i = 0; i < 26 * 26; i++) {
    const code = String.fromCharCode(65 + Math.floor(i / 26), 65 + (i % 26));
    const names = regions
      .map((region) => region.of(code))
      .filter((value): value is string => !!value);
    if (!names.length) continue;
    const canonical =
      names
        .map((name) => equivalentTokenMap.get(compact(name)))
        .find(Boolean) ?? compact(code);
    for (const name of [code, ...names])
      equivalentTokenMap.set(compact(name), canonical);
  }
}
function fold(value: string) {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[’`]/g, "'");
}

export function compact(value: string) {
  return fold(value).replace(/[^\p{L}\p{N}]+/gu, "");
}

function canonicalToken(value: string) {
  const cleaned = compact(value);
  return equivalentTokenMap.get(cleaned) ?? cleaned;
}

const categories = new Map<string, AddressCategory>();
for (const category of Object.keys(categoryAliases) as AddressCategory[]) {
  for (const word of categoryAliases[category])
    categories.set(compact(word), category);
}
export function categoryForLabel(label: string) {
  const base = compact(label)
    .replace(/^所在/u, "")
    .replace(/(?:层级名称|层级字段|层级|名称|字段)$/u, "");
  const known = categories.get(base);
  if (known) return known;
  const names = label
    .normalize("NFKC")
    .split("/")
    .map((word) => categories.get(compact(word)));
  if (names[0] && names.every((name) => name === names[0])) return names[0];
}
const endings: Partial<Record<AddressCategory, RegExp>> = {
  region:
    /(?:维吾尔自治区|壮族自治区|回族自治区|自治区|特别行政区|省|都|府|市)$/u,
  city: /(?:自治州|广域市|特别市|市)$/u,
  district: /(?:自治县|自治旗|区|县|郡|旗|市)$/u,
  locality: /(?:街道|镇|乡)$/u,
};
export function variants(value: string, category?: AddressCategory) {
  const text = fold(value).trim();
  const names = [text, ...text.split(/[()[\]【】|]/u)];
  if (category !== "houseNumber" && category !== "postalCode")
    names.push(...names.flatMap((name) => name.split("/")));
  const forms = new Set<string>();
  for (const name of names) {
    const token = compact(name);
    if (!token) continue;
    if (category === "houseNumber") {
      forms.add(name.replace(/\s/g, "").replace(/号$/u, ""));
      continue;
    }
    forms.add(category === "country" ? canonicalToken(token) : token);
    const ending = category && endings[category];
    if (!ending) continue;
    const short = token.replace(ending, "");
    if (short.length >= 2 && !["成都", "京都"].includes(token))
      forms.add(short);
    const english = compact(
      name
        .trim()
        .replace(
          /^(?:city|province|state|county|district|municipality) of /,
          "",
        )
        .replace(
          / (?:province|prefecture|county|district|region|township)$/,
          "",
        ),
    );
    if (english) forms.add(english);
  }
  return forms;
}
function sameValue(
  expected: string,
  guess: string,
  category?: AddressCategory,
) {
  const accepted = variants(expected, category);
  return [...variants(guess, category)].some((form) => accepted.has(form));
}
export function fullForms(value: string) {
  const exact = compact(value);
  const simple = exact
    .replace(/^(?:中华人民共和国|中国)/u, "")
    .replace(/省(?=\p{Script=Han})/gu, "");
  return [...new Set([exact, simple].filter(Boolean))];
}
function fullAddressEquivalent(expected: string, guess: string) {
  const forms = fullForms(expected);
  return fullForms(guess).some((form) => forms.includes(form));
}
export function scoreCandidate(
  candidate: Candidate,
  parts: LocationPart[],
  gps?: Coordinates,
): RankedCandidate {
  const rows = parts
    .map((part, index) => ({
      ...part,
      index,
      category: categoryForLabel(part.label),
    }))
    .filter((part) => part.value.trim());
  const guesses = candidate.address.map((guess) => ({
    ...guess,
    value: guess.value.trim(),
    category: categoryForLabel(guess.label),
  }));
  const used = new Set<number>();
  const assigned = new Map<number, string>();
  // Resolve names first. The answer text must never influence which guess gets selected.
  for (const row of rows) {
    const found = guesses.findIndex(
      (guess, index) =>
        !used.has(index) &&
        (row.category
          ? row.category === guess.category
          : compact(row.label) === compact(guess.label)),
    );
    if (found < 0) continue;
    used.add(found);
    assigned.set(row.index, guesses[found].value);
  }
  const combined = guesses
    .filter((g) => g.category !== "fullAddress")
    .map((g) => g.value.split("(")[0].split("（")[0].trim())
    .filter(Boolean)
    .join(" ");
  let fullUsed = false;
  const scoredParts = rows.map((row): RankedPart => {
    const label = row.label.trim() || "层级 " + (row.index + 1);
    let guessed = assigned.get(row.index) ?? "";
    if (row.category === "fullAddress") {
      guessed = fullUsed ? "" : guessed || combined;
      fullUsed = true;
      return {
        label,
        guessed,
        matched: !!guessed && fullAddressEquivalent(row.value, guessed),
      };
    }
    if (!assigned.has(row.index) && !used.has(row.index)) {
      const positional = guesses[row.index];
      if (
        positional &&
        positional.category !== "fullAddress" &&
        (!row.category || !positional.label)
      ) {
        guessed = positional.value;
        used.add(row.index);
      }
    }
    return {
      label,
      guessed,
      matched: !!guessed && sameValue(row.value, guessed, row.category),
    };
  });
  const hits = scoredParts.filter((part) => part.matched).length;
  const addressScore = scoredParts.length
    ? (hits * 100) / scoredParts.length
    : 0;
  const meters =
    validPoint(gps) && validPoint(candidate.gps)
      ? distanceMeters(gps, candidate.gps)
      : undefined;
  const gpsScore = meters === undefined ? undefined : proximityScore(meters);
  const basis =
    !scoredParts.length && gps
      ? "gps"
      : gpsScore === addressScore
        ? "both"
        : (gpsScore ?? 0) > addressScore
          ? "gps"
          : "address";
  return {
    ...candidate,
    parts: scoredParts,
    addressScore,
    gpsScore,
    meters,
    basis,
    score: Math.max(addressScore, gpsScore ?? 0),
  };
}
export function rankCandidates(
  candidates: Candidate[],
  parts: LocationPart[],
  gps?: Coordinates,
) {
  return candidates
    .map((candidate, index) => ({
      ...scoreCandidate(candidate, parts, gps),
      index,
    }))
    .sort(
      (left, right) =>
        right.score - left.score || right.confidence - left.confidence,
    );
}
