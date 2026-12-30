import type { PracticePreRaceInfo } from "./boatrace-practice";

/** チャレンジの成績を、手入力の練習履歴と区別するための予想者名。 */
export const CHALLENGE_PREDICTOR = "チャレンジ";
export const CHALLENGE_STAKE_YEN = 100;

export const BOAT_VENUES = [
  ["01", "桐生"], ["02", "戸田"], ["03", "江戸川"], ["04", "平和島"], ["05", "多摩川"], ["06", "浜名湖"],
  ["07", "蒲郡"], ["08", "常滑"], ["09", "津"], ["10", "三国"], ["11", "びわこ"], ["12", "住之江"],
  ["13", "尼崎"], ["14", "鳴門"], ["15", "丸亀"], ["16", "児島"], ["17", "宮島"], ["18", "徳山"],
  ["19", "下関"], ["20", "若松"], ["21", "芦屋"], ["22", "福岡"], ["23", "唐津"], ["24", "大村"],
] as const satisfies readonly (readonly [string, string])[];

/** 出題できるレース数。日付 → 場コード → 件数。 */
export interface ChallengeMeta {
  minDate: string | null;
  maxDate: string | null;
  days: Record<string, Record<string, number>>;
}

export interface ChallengeOdds {
  /** pre-cutoff=締切前に記録、closing=締切時オッズ、unavailable=取得できず */
  phase: "pre-cutoff" | "closing" | "unavailable";
  prices: Partial<Record<string, number>>;
}

export type ChallengePeriod = "1m" | "3m" | "all" | "custom";

/** 日付を月単位で戻す。月末は繰り越さず、その月の末日に丸める。 */
export function monthsBefore(date: string, months: number): string {
  const [year, month, day] = date.split("-").map(Number);
  const first = new Date(Date.UTC(year, month - 1 - months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(day, last));
  return first.toISOString().slice(0, 10);
}

/** 収録範囲に含まれる月（YYYY-MM）。 */
export function monthsBetween(minDate: string, maxDate: string): string[] {
  const months: string[] = [];
  for (let month = minDate.slice(0, 7); month <= maxDate.slice(0, 7);) {
    months.push(month);
    const [y, m] = month.split("-").map(Number);
    month = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
  }
  return months;
}

/** 出題期間。「直近」は収録済みの最終日から数える。月の指定は順序が逆でも受け付ける。 */
export function challengeRange(
  period: ChallengePeriod,
  meta: Pick<ChallengeMeta, "minDate" | "maxDate">,
  custom: { from: string; to: string },
): { from: string; to: string } | null {
  if (!meta.minDate || !meta.maxDate) return null;
  if (period === "custom") {
    const [from, to] = [custom.from, custom.to].sort();
    return { from: `${from}-01`, to: `${to}-31` };
  }
  if (period === "all") return { from: meta.minDate, to: meta.maxDate };
  const from = monthsBefore(meta.maxDate, period === "1m" ? 1 : 3);
  return { from: from < meta.minDate ? meta.minDate : from, to: meta.maxDate };
}

export function countChallengeRaces(meta: ChallengeMeta, range: { from: string; to: string } | null) {
  const byVenue: Record<string, number> = {};
  if (!range) return byVenue;
  for (const [date, venues] of Object.entries(meta.days)) {
    if (date < range.from || date > range.to) continue;
    for (const [venue, count] of Object.entries(venues)) byVenue[venue] = (byVenue[venue] ?? 0) + count;
  }
  return byVenue;
}

/** 選手名・級別とスタート展示が6艇そろっているか。勝率などの欠けは「—」で出題する。 */
export function isChallengeReady(race: PracticePreRaceInfo): boolean {
  return race.entries.every((e) => e.name !== "" && e.grade !== null) &&
    race.exhibition.entries.every((e) => e.course !== null && e.st !== null && e.st !== "");
}

export interface RankedOdds { combination: string; odds: number; rank: number }

/** オッズの低い順。同じオッズは同じ人気にする。 */
export function rankOdds(prices: ChallengeOdds["prices"]): RankedOdds[] {
  const sorted = Object.entries(prices)
    .filter((e): e is [string, number] => typeof e[1] === "number" && e[1] > 0)
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
  let rank = 0;
  return sorted.map(([combination, odds], i) => {
    if (i === 0 || odds !== sorted[i - 1][1]) rank = i + 1;
    return { combination, odds, rank };
  });
}

/** スタート展示の表示位置（秒）。正はスタート線の手前、負はフライング。 */
export function startSeconds(st: string | null): number | null {
  const match = /^([FL]?)0?\.(\d+)$/i.exec(st?.trim() ?? "");
  if (!match) return null;
  const seconds = Number(`0.${match[2]}`);
  return match[1].toUpperCase() === "F" ? -seconds : seconds;
}
