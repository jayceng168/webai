import type { AnalysisDiagnostic, AnalysisDiagnosticReason } from "./analysis";

const reasonLabels: Record<AnalysisDiagnosticReason, string> = {
  candidate_not_object: "首候选不是对象",
  address_missing: "地址字段缺失",
  address_has_no_entries: "地址列表为空",
  address_entries_invalid_shape: "地址项结构无效",
  address_labels_unrecognized: "地址标签不受支持",
  address_values_empty_or_invalid: "地址值为空、类型无效或仅为未知/占位内容",
  gps_missing_or_invalid: "首候选 GPS 缺失或无效",
};

export function AnalysisDiagnosticDetails({
  diagnostic,
}: {
  diagnostic: AnalysisDiagnostic;
}) {
  return (
    <details className="analysis-diagnostic">
      <summary>安全诊断计数</summary>
      <p>诊断码：{diagnostic.code}。</p>
      {diagnostic.code === "empty_candidates" ? (
        <p>解析后的候选数：0。没有自动重试。</p>
      ) : (
        <>
          <p>
            候选数{diagnostic.candidateCountCapped ? "（最多显示 128）" : ""}：
            {diagnostic.candidateCount}；首选结构：
            {diagnostic.firstCandidate.shape}；地址类型：
            {diagnostic.firstCandidate.addressType}。
          </p>
          <p>
            首选失败原因：
            {diagnostic.firstCandidate.reasons.map((reason) => reasonLabels[reason]).join("；") || "未分类"}。
          </p>
          <p>
            地址项：{diagnostic.firstCandidate.addressEntryCount}；已识别标签：
            {diagnostic.firstCandidate.recognizedLabelCount}；规范化地址：
            {diagnostic.firstCandidate.normalizedAddressCount}；非空值：
            {diagnostic.firstCandidate.nonEmptyValueCount}；占位值：
            {diagnostic.firstCandidate.placeholderValueCount}；无效值：
            {diagnostic.firstCandidate.invalidValueCount}；无效项：
            {diagnostic.firstCandidate.invalidEntryCount}。
          </p>
          <p>
            GPS 字段：{diagnostic.firstCandidate.gpsFieldPresent ? "存在" : "缺失"}；
            坐标：{diagnostic.firstCandidate.gpsValid ? "有效" : "无效或缺失"}。
          </p>
        </>
      )}
    </details>
  );
}
