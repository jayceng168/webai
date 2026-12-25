import {
  validPoint,
  type Coordinates,
  type LocationPart,
} from "./scoring";

// Where a scoring coordinate came from. There is deliberately no "manual"
// source: coordinates can only come from the photo itself or from a map point
// whose reverse-geocoded address the user explicitly confirmed.
export type LocationSource = "照片" | "地图";
export type Selection = { point: Coordinates; source: LocationSource };

// A photo's own valid GPS is locked for as long as that photo is loaded.
export function selectionFromPhoto(
  point?: Coordinates,
): Selection | undefined {
  if (!validPoint(point)) return undefined;
  return { point: { lat: point.lat, lng: point.lng }, source: "照片" };
}

// Editing, clearing, deleting or importing address rows breaks the tie between
// a map-selected coordinate and the confirmed address. The photo's own GPS is
// never affected by address edits.
export function afterAddressEdit(
  selection?: Selection,
): Selection | undefined {
  return selection?.source === "地图" ? undefined : selection;
}

export function canPickMap(selection?: Selection) {
  return selection?.source !== "照片";
}

export function canRemoveCoordinates(selection?: Selection) {
  return selection?.source === "地图";
}

// Reverse geocoding at zoom=18 may still come back with only a postcode or an
// administrative area (country / province / city / district). Those identify
// too large an area to justify storing a precise map coordinate. A map
// coordinate is only confirmed together with street-level or finer information:
// a road, a community / village / neighbourhood, a town or subdistrict, or a
// landmark / building / POI. A postcode or a standalone house number is never
// enough, and neither is a bare city or district name.
const BROAD_LABELS = new Set([
  "国家",
  "国家地区",
  "地区",
  "country",
  "省",
  "州",
  "省州",
  "province",
  "state",
  "region",
  "城市",
  "市",
  "city",
  "municipality",
  "区",
  "县",
  "区县",
  "district",
  "county",
  "borough",
  "行政区",
  "citydistrict",
  "statedistrict",
  "邮编",
  "邮政编码",
  "postcode",
  "postalcode",
  "zip",
  "zipcode",
]);
const ROAD_LABELS = new Set([
  "道路",
  "街",
  "街道",
  "路",
  "路名",
  "街路",
  "大道",
  "巷",
  "弄",
  "胡同",
  "street",
  "road",
  "avenue",
  "lane",
  "boulevard",
  "drive",
  "highway",
  "pedestrian",
  "footway",
  "path",
]);
const COMMUNITY_LABELS = new Set([
  "社区",
  "村",
  "小区",
  "住宅区",
  "社区村",
  "乡镇",
  "镇",
  "乡",
  "乡镇街道",
  "town",
  "township",
  "subdistrict",
  "village",
  "hamlet",
  "neighbourhood",
  "neighborhood",
  "quarter",
  "residential",
  "community",
]);
const LANDMARK_LABELS = new Set([
  "地标",
  "建筑",
  "楼",
  "大厦",
  "兴趣点",
  "景点",
  "设施",
  "商店",
  "poi",
  "landmark",
  "building",
  "amenity",
  "tourism",
  "attraction",
  "historic",
  "shop",
  "leisure",
]);
const COMPLETE_LABELS = new Set([
  "完整地址",
  "详细地址",
  "地址",
  "fulladdress",
  "address",
]);
const HOUSE_LABELS = new Set([
  "门牌号",
  "门牌",
  "housenumber",
  "buildingnumber",
]);

const POSTAL_VALUE =
  /^(?:\d{3,10}|\d{3,5}[-\s]\d{3,4}|[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}|[A-Z]\d[A-Z]\s*\d[A-Z]\d|\d{4}\s?[A-Z]{2})$/i;
const PLACEHOLDER_VALUE =
  /^(?:路|道路|街|街道|路名|街路|大道|巷|弄|胡同|小区|社区|村|乡镇|镇|乡|地标|建筑|地址|完整地址|未知|不详|无|暂无|其他|none|n\/a|unknown|road|street|village|address|building)$/i;
const FINE_CUE_ZH =
  /(?:路|街|大道|巷|弄|胡同|小区|社区|村|镇|乡|楼|大厦|广场|公园|景区|馆|中心|医院|学校|大学|酒店|宾馆|店|站|机场|码头|花园|苑)/;
const FINE_CUE_EN =
  /\b(?:road|rd|street|st|avenue|ave|lane|ln|boulevard|blvd|drive|dr|highway|hwy|building|bldg|tower|plaza|square|park|garden|gardens|village|hamlet|neighbourhood|neighborhood|residential|quarter|hotel|hospital|school|university|college|station|airport|mall|market|shop|store|restaurant|museum|library|theatre|theater|church|temple)\b/i;

function labelKey(label: string) {
  return label
    .trim()
    .toLowerCase()
    .replace(/[\s/／\\、,，·|｜()（）-]+/g, "");
}

function usableValue(raw: string) {
  const value = raw.trim();
  if (value.length < 2) return false;
  if (POSTAL_VALUE.test(value)) return false;
  // Bare house numbers ("8", "8号") or pure digits are not a street address.
  if (/^[\d\s\-–—]+$/.test(value) || /^\d+\s*号$/.test(value)) return false;
  if (PLACEHOLDER_VALUE.test(value)) return false;
  if (/^[\s\p{P}\p{S}]+$/u.test(value)) return false;
  if (/^(?:邮编|邮政编码|postcode|postal\s*code|zip)(?:[:：\s]|$)/i.test(value))
    return false;
  return true;
}

function hasFineCue(value: string) {
  return FINE_CUE_ZH.test(value) || FINE_CUE_EN.test(value);
}

export function concreteAddress(rows: readonly LocationPart[]) {
  return rows.some((row) => {
    const value = row.value.trim();
    const label = labelKey(row.label);
    // Explicit broad administrative levels / postcodes never confirm a point,
    // even if someone put a longer string in that row.
    if (BROAD_LABELS.has(label)) return false;
    if (!usableValue(value)) return false;
    if (ROAD_LABELS.has(label) || COMMUNITY_LABELS.has(label)) return true;
    if (LANDMARK_LABELS.has(label)) return true;
    // A house-number row cannot confirm a map point on its own. It only
    // qualifies when the value itself also names a street, community or
    // building (e.g. "灵隐路8号"); a bare "8" or "8号" is not locatable alone.
    if (HOUSE_LABELS.has(label)) return hasFineCue(value);
    // The complete-address row is an explicit full address supplied by the
    // lookup adapter; a usable non-placeholder value is enough. Postcodes,
    // bare numbers and blank values were already rejected above.
    if (COMPLETE_LABELS.has(label)) return true;
    // Unknown/custom labels are accepted only when their value clearly names a
    // street-level or finer place; this keeps a lone city/district/postcode
    // from slipping through under an arbitrary label.
    return hasFineCue(value);
  });
}

// The single transition that introduces map-derived GPS. A map point alone is
// never enough: both a valid point and a concrete address are required.
export function confirmMapLookup(
  point: Coordinates,
  rows: readonly LocationPart[],
): { selection: Selection; rows: LocationPart[] } | undefined {
  if (!validPoint(point) || !concreteAddress(rows)) return undefined;
  return {
    selection: { point: { lat: point.lat, lng: point.lng }, source: "地图" },
    rows: rows.map((row) => ({ ...row })),
  };
}
