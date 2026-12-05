/**
 * 締切前に観測可能なレース条件およびモデル固有予測条件を網羅抽出する。
 * 結果・配当・事後展示・オッズは一切参照しない。
 */
import { BOATS, type BoatRecord } from "../boatrace";
import { gradeFeatures } from "../boatrace-b11";
import { analyzeExhibitionTendency, type B13V2RaceFeatures } from "../boatrace-b13-v2";
import type { ConditionTag, ModelPredictionSnapshot } from "./types";

const VENUE_NAMES: Record<string, string> = {
  "01": "桐生", "02": "戸田", "03": "江戸川", "04": "平和島", "05": "多摩川", "06": "浜名湖",
  "07": "蒲郡", "08": "常滑", "09": "津", "10": "三国", "11": "びわこ", "12": "住之江",
  "13": "尼崎", "14": "鳴門", "15": "丸亀", "16": "児島", "17": "宮島", "18": "徳山",
  "19": "下関", "20": "若松", "21": "芦屋", "22": "福岡", "23": "唐津", "24": "大村",
};

export function venueDisplayName(venue: string, fallback?: string): string {
  return VENUE_NAMES[venue] ?? fallback ?? venue;
}

function tag1(axis: string, value: string, label: string): ConditionTag {
  return { key: `${axis}:${value}`, axis, value, label, order: 1 };
}

function tag2(a: ConditionTag, b: ConditionTag): ConditionTag {
  return {
    key: `${a.key}&${b.key}`,
    axis: `${a.axis}&${b.axis}`,
    value: `${a.value}&${b.value}`,
    label: `${a.label} × ${b.label}`,
    order: 2,
  };
}

export function extractTimeOfDayJst(cutoffIso: string | null | undefined): { value: string; label: string } {
  if (!cutoffIso) return { value: "unknown", label: "時間帯:不明" };
  const m = /T(\d{2}):\d{2}:\d{2}\+09:00$/.exec(cutoffIso);
  if (!m) {
    const ms = Date.parse(cutoffIso);
    if (!Number.isFinite(ms)) return { value: "unknown", label: "時間帯:不明" };
    const h = new Date(ms + 9 * 3_600_000).getUTCHours();
    if (h <= 10) return { value: "morning", label: "時間帯:朝(〜10時)" };
    if (h <= 14) return { value: "noon", label: "時間帯:昼(11-14時)" };
    if (h <= 17) return { value: "afternoon", label: "時間帯:夕方(15-17時)" };
    return { value: "night", label: "時間帯:ナイター(18時〜)" };
  }
  const h = Number(m[1]);
  if (h <= 10) return { value: "morning", label: "時間帯:朝(〜10時)" };
  if (h <= 14) return { value: "noon", label: "時間帯:昼(11-14時)" };
  if (h <= 17) return { value: "afternoon", label: "時間帯:夕方(15-17時)" };
  return { value: "night", label: "時間帯:ナイター(18時〜)" };
}

/** 3連単分布から1着最有力艇（周辺確率最大）を抽出する。 */
export function top1BoatFromPrediction(
  distribution: readonly { combination: string; probability: number }[] | null,
  tickets: readonly string[],
): number | null {
  if (distribution && distribution.length > 0) {
    const firstProb = new Array<number>(7).fill(0);
    for (const d of distribution) {
      const b1 = Number(d.combination.split("-")[0]);
      if (b1 >= 1 && b1 <= 6) firstProb[b1] += d.probability;
    }
    let best = 0;
    let bestP = -1;
    for (const b of BOATS) {
      if (firstProb[b] > bestP) {
        bestP = firstProb[b];
        best = b;
      }
    }
    return best > 0 ? best : null;
  }
  if (tickets.length > 0) {
    const b1 = Number(tickets[0].split("-")[0]);
    return b1 >= 1 && b1 <= 6 ? b1 : null;
  }
  return null;
}

/**
 * レース共通の締切前条件（1次）を抽出する。
 * 結果・配当・事後展示は絶対に使わない。
 */
export function extractBaseRaceConditions(
  race: BoatRecord,
  features: B13V2RaceFeatures,
): { tags: ConditionTag[]; byAxis: Map<string, ConditionTag>; scenario: string; exhibitionOrder: string | null } {
  const tags: ConditionTag[] = [];
  const push = (t: ConditionTag) => {
    tags.push(t);
    return t;
  };

  // 1. 場
  const vName = venueDisplayName(race.venue, race.venueName);
  push(tag1("venue", race.venue, `場:${vName}(${race.venue})`));

  // 2. レース番号帯
  const rBand = race.number <= 4 ? ["early", "レース:前半(1-4R)"]
    : race.number <= 8 ? ["mid", "レース:中盤(5-8R)"]
    : ["late", "レース:終盤(9-12R)"];
  push(tag1("race_no", rBand[0], rBand[1]));

  // 3. 締切時間帯JST
  const tod = extractTimeOfDayJst(race.cutoff);
  push(tag1("tod", tod.value, tod.label));

  // 4. 1号艇級別
  const b1Grade = race.entries.find((e) => e.boat === 1)?.grade_original ?? "missing";
  push(tag1("boat1", b1Grade, `1号艇:${b1Grade}`));

  // 5. 級別σ区分
  const grades = BOATS.map((b) => race.entries.find((e) => e.boat === b)?.grade_original ?? null);
  const sigma = gradeFeatures(grades).sigma;
  const sigmaTag = sigma === null ? ["missing", "級別σ:欠損"]
    : sigma <= 0.5 ? ["small", "級別σ:小(≤0.5)"]
    : sigma < 1.0 ? ["medium", "級別σ:中(0.5-1.0)"]
    : ["large", "級別σ:大(≥1.0)"];
  push(tag1("sigma", sigmaTag[0], sigmaTag[1]));

  // 6. 内3艇降順
  const innerTag = features.innerDesc === null ? ["missing", "内3艇降順:不明"]
    : features.innerDesc ? ["true", "内3艇降順:あり"]
    : ["false", "内3艇降順:なし"];
  push(tag1("inner_desc", innerTag[0], innerTag[1]));

  // 7. 1号艇と他艇の級別差
  const b1Diff = features.b1MinusOthers;
  const b1DiffTag = b1Diff === null ? ["missing", "1号艇級別差:不明"]
    : b1Diff >= 0.6 ? ["strong", "1号艇級別差:優勢(≥+0.6)"]
    : b1Diff >= -0.2 ? ["even", "1号艇級別差:拮抗(-0.2〜+0.6)"]
    : ["weak", "1号艇級別差:劣勢(<-0.2)"];
  push(tag1("b1_diff", b1DiffTag[0], b1DiffTag[1]));

  // 8. A1級艇数
  const allGradesPresent = grades.every((g) => g !== null);
  const a1Count = grades.filter((g) => g === "A1").length;
  const a1Tag = !allGradesPresent ? ["missing", "A1艇数:不明"]
    : a1Count === 0 ? ["0", "A1艇数:0艇"]
    : a1Count === 1 ? ["1", "A1艇数:1艇"]
    : ["2plus", "A1艇数:2艇以上"];
  push(tag1("a1_count", a1Tag[0], a1Tag[1]));

  // 9. 締切前展示有無
  push(tag1(
    "exhibition",
    features.hasCompleteExhibition ? "complete" : "missing",
    features.hasCompleteExhibition ? "展示:完全取得" : "展示:欠損",
  ));

  // 10. 展示シナリオ
  const tendency = analyzeExhibitionTendency(features);
  const scenarioLabels: Record<string, string> = {
    in_dominant: "展示:イン優勢",
    in_vulnerable: "展示:イン不安",
    course_change: "展示:コース変動",
    outer_attack: "展示:外攻め気配",
    standard: "展示:標準",
    unavailable: "展示:未取得",
  };
  push(tag1("scenario", tendency.scenario, scenarioLabels[tendency.scenario] ?? `展示:${tendency.scenario}`));

  // 11. 展示枠なり
  const wakuTag = !features.hasCompleteExhibition || features.exhibitionWakunari === null
    ? ["missing", "枠なり:不明"]
    : features.exhibitionWakunari ? ["true", "枠なり:あり"]
    : ["false", "枠なり:進入変動"];
  push(tag1("wakunari", wakuTag[0], wakuTag[1]));

  // 12. 展示F有無
  const hasF = features.hasCompleteExhibition
    ? features.exhibitionF.some((f) => f === true)
    : null;
  const fTag = hasF === null ? ["missing", "展示F:不明"]
    : hasF ? ["present", "展示F:あり"]
    : ["none", "展示F:なし"];
  push(tag1("ex_f", fTag[0], fTag[1]));

  // 13. 1号艇展示タイム順位
  const c1Rank = features.hasCompleteExhibition ? tendency.metrics.c1TimeRank : null;
  const c1RankTag = c1Rank === null ? ["missing", "1号艇展示T:不明"]
    : c1Rank <= 2 ? ["top2", "1号艇展示T:上位(1-2位)"]
    : c1Rank <= 4 ? ["mid", "1号艇展示T:中位(3-4位)"]
    : ["bottom2", "1号艇展示T:下位(5-6位)"];
  push(tag1("c1_time_rank", c1RankTag[0], c1RankTag[1]));

  // 14. 展示タイムばらつき
  const tStd = features.hasCompleteExhibition ? features.timeStd : null;
  const tStdTag = tStd === null ? ["missing", "展示T差:不明"]
    : tStd < 0.04 ? ["tight", "展示T差:僅差(<0.04)"]
    : tStd < 0.07 ? ["normal", "展示T差:標準(0.04-0.07)"]
    : ["wide", "展示T差:大差(≥0.07)"];
  push(tag1("time_std", tStdTag[0], tStdTag[1]));

  const byAxis = new Map(tags.map((t) => [t.axis, t] as const));
  return { tags, byAxis, scenario: tendency.scenario, exhibitionOrder: tendency.metrics.exhibitionOrder };
}

/** 2次交互作用の軸ペア定義（締切前特徴の組合せ）。 */
const INTERACTION_PAIRS: readonly (readonly [string, string])[] = [
  ["boat1", "scenario"],
  ["boat1", "sigma"],
  ["boat1", "race_no"],
  ["boat1", "tod"],
  ["boat1", "c1_time_rank"],
  ["boat1", "inner_desc"],
  ["scenario", "tod"],
  ["scenario", "sigma"],
  ["scenario", "race_no"],
  ["exhibition", "b1_diff"],
  ["tod", "race_no"],
  ["top1_boat", "boat1"],
  ["prob_band", "scenario"],
  ["prob_band", "boat1"],
];

/**
 * モデル固有の予測由来条件と2次交互作用条件を含めた完全な条件タグ一覧を返す。
 */
export function extractModelRaceConditions(
  race: BoatRecord,
  features: B13V2RaceFeatures,
  prediction: Pick<ModelPredictionSnapshot, "probability" | "top1Boat">,
): ConditionTag[] {
  const { tags, byAxis } = extractBaseRaceConditions(race, features);
  const all = [...tags];
  const map = new Map(byAxis);

  // 15. モデル買い目合計予測確率帯
  const p = prediction.probability;
  const pTag = p === null ? tag1("prob_band", "none", "予測確率帯:非確率モデル")
    : p >= 0.15 ? tag1("prob_band", "high", "予測確率帯:高(≥15%)")
    : p >= 0.08 ? tag1("prob_band", "mid", "予測確率帯:中(8-15%)")
    : tag1("prob_band", "low", "予測確率帯:低(<8%)");
  all.push(pTag);
  map.set(pTag.axis, pTag);

  // 16. モデル1着最有力艇の枠帯
  const top1 = prediction.top1Boat;
  const top1Tag = top1 === null ? tag1("top1_boat", "none", "予想1着:なし")
    : top1 === 1 ? tag1("top1_boat", "1", "予想1着:1号艇")
    : top1 <= 3 ? tag1("top1_boat", "inner23", "予想1着:2-3号艇")
    : tag1("top1_boat", "outer456", "予想1着:4-6号艇");
  all.push(top1Tag);
  map.set(top1Tag.axis, top1Tag);

  // 2次交互作用タグ
  for (const [axisA, axisB] of INTERACTION_PAIRS) {
    const a = map.get(axisA);
    const b = map.get(axisB);
    if (!a || !b) continue;
    // 欠損同士や意味の薄い不明タグの交互作用は除外
    if (a.value === "missing" || b.value === "missing" || a.value === "unknown" || b.value === "unknown" || a.value === "none" || b.value === "none") {
      continue;
    }
    all.push(tag2(a, b));
  }

  return all;
}
