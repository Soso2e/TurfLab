/**
 * PracticeCore: 競技非依存の練習ポータル共通コア。
 * 競艇(6艇固定)や競馬(可変頭数)など各競技のアダプターが共通利用する
 * データ分割・指標計算・タグ・バケット集計を提供する。
 */

export const PRACTICE_SPLITS = ["train", "val", "test"] as const;
export type PracticeSplit = (typeof PRACTICE_SPLITS)[number];

export const PRACTICE_SPLIT_LABELS: Record<PracticeSplit, string> = {
  train: "練習 (70%)",
  val: "中間検証 (15%)",
  test: "最終検証 (15%)",
};

export interface PracticeTag {
  code: string;
  label: string;
}

export interface PracticeChronologicalItem {
  id: string;
  date: string; // YYYY-MM-DD
}

export interface PracticeSplitBoundary {
  trainRatio?: number; // default 0.70
  valRatio?: number; // default 0.15
}

/**
 * 時系列で練習(70%) / 中間(15%) / 最終検証(15%) に分割する。
 * 同一開催日(date)のレースは必ず同じ区分に割り当て、リークを防ぐ。
 */
export function assignChronologicalSplits<T extends PracticeChronologicalItem>(
  items: readonly T[],
  ratios: PracticeSplitBoundary = {},
): Map<string, PracticeSplit> {
  const trainRatio = ratios.trainRatio ?? 0.7;
  const valRatio = ratios.valRatio ?? 0.15;
  const result = new Map<string, PracticeSplit>();
  if (items.length === 0) return result;

  const byDate = new Map<string, T[]>();
  for (const item of items) {
    const list = byDate.get(item.date);
    if (list) list.push(item);
    else byDate.set(item.date, [item]);
  }

  const sortedDates = [...byDate.keys()].sort((a, b) => a.localeCompare(b));
  const total = items.length;
  const trainCutoff = total * trainRatio;
  const valCutoff = total * (trainRatio + valRatio);

  let cumulative = 0;
  for (const date of sortedDates) {
    const dayItems = byDate.get(date)!;
    const midpoint = cumulative + dayItems.length / 2;
    let split: PracticeSplit;
    if (midpoint < trainCutoff) {
      split = "train";
    } else if (midpoint < valCutoff) {
      split = "val";
    } else {
      split = "test";
    }
    for (const item of dayItems) {
      result.set(item.id, split);
    }
    cumulative += dayItems.length;
  }
  return result;
}

export function computeRate(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(denominator) || denominator <= 0) return null;
  return numerator / denominator;
}

export function computeRoi(totalPayoutYen: number, totalStakeYen: number): number | null {
  if (!Number.isFinite(totalStakeYen) || totalStakeYen <= 0) return null;
  return totalPayoutYen / totalStakeYen;
}

export interface PracticeStatsBucketCore {
  key: string;
  label: string;
  n: number;
  lowSample: boolean;
}

export const DEFAULT_LOW_SAMPLE_THRESHOLD = 10;

export function isLowSample(n: number, threshold = DEFAULT_LOW_SAMPLE_THRESHOLD): boolean {
  return n > 0 && n < threshold;
}

/**
 * 競技アダプターの契約インターフェース（6艇固定などの前提を持たない）。
 */
export interface PracticeAdapter<TPreRace, TAnswer, TResult, TStats> {
  readonly sport: string;
  sanitizePreRace(raw: unknown): TPreRace;
  evaluateAnswer(raw: unknown, answer: TAnswer): TResult;
  summarizeStats(entries: readonly unknown[]): TStats;
}
