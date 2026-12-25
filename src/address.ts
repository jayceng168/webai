import { rowId } from "./analysis";
import type { LocationPart } from "./scoring";

export const levels = [
  "国家 / 地区",
  "省 / 州",
  "市",
  "区 / 县",
  "乡镇 / 街道",
  "社区 / 村",
  "道路",
  "门牌号",
  "邮编",
  "地标",
  "完整地址",
];
export function createPart(label = "", value = ""): LocationPart {
  return { label, id: rowId(), value };
}
export function initialParts() {
  return levels.slice(0, 4).map((label) => createPart(label));
}

// Split at explicit boundaries. Keep hyphens in names and house numbers intact.
export function splitAddress(text: string) {
  const input = text.trim();
  const delimiter = /[\n>＞|｜→]/u.test(input)
    ? /[\n>＞|｜→]/u
    : /[,，]/u.test(input)
      ? /[,，]/u
      : /\s+-\s+|(?<=\p{Script=Han})-(?=\p{Script=Han})/u;
  return input
    .split(delimiter)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part, i) => {
      const labelEnd = part.search(/[:：]/u);
      const label =
        labelEnd > 0
          ? part.slice(0, labelEnd).trim()
          : i < levels.length - 1
            ? levels[i]
            : "第 " + (i + 1) + " 层";
      return {
        label,
        value: labelEnd > 0 ? part.slice(labelEnd + 1).trim() : part,
      };
    });
}
