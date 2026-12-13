import { BOATS, type BoatRecord } from "./boatrace";
import { extractB13V2Features } from "./boatrace-b13-v2";
import type { ResearchDay } from "./boatrace-research-explorer";

export const BUILDER_FEATURES = [
  { key: "grade", label: "級別", hint: "A1(+1)〜B2(-1)。+で上位級重視" },
  { key: "exTime", label: "展示タイム", hint: "レース内z-score反転。+で好タイム重視" },
  { key: "exSt", label: "展示ST", hint: "レース内z-score反転。+で好スタート重視" },
  { key: "course", label: "艇番 / コース", hint: "展示コース(無ければ艇番)。+でイン重視" },
  { key: "soloF", label: "展示F（単独F）", hint: "1艇のみF時に+1。+で単独Fボーナス" },
  { key: "tilt", label: "チルト", hint: "レース内平均との差。+で跳ねチルト重視" },
  { key: "weight", label: "体重（軽さ）", hint: "レース内z-score反転。+で軽量艇重視" },
] as const;

export type BuilderFeatureKey = (typeof BUILDER_FEATURES)[number]["key"];
export type BuilderWeights = Record<BuilderFeatureKey, number>;
export type BuilderTicketCount = 1 | 2;
export type BuilderHeadMode = "fixed" | "split";

export interface BuilderConfig {
  weights: BuilderWeights;
  ticketCount: BuilderTicketCount;
  headMode: BuilderHeadMode;
  requirePreCutoffExhibition?: boolean;
}

export interface BuilderPreset {
  id: string;
  name: string;
  weights: BuilderWeights;
  ticketCount: BuilderTicketCount;
  headMode: BuilderHeadMode;
  updatedAt: string;
  builtIn?: boolean;
}

export interface BuilderRace {
  id: string;
  date: string;
  venue: string;
  venueName: string;
  number: number;
  cutoff: string | null;
  hasPreCutoffExhibition: boolean;
  /** 各特徴量ごとに6艇分（1号艇〜6号艇）の正規化済み値 */
  features: Record<BuilderFeatureKey, number[]>;
  /** 既存モデル名 -> 締切前保存買い目（3連単） */
  predictions: Record<string, string[]>;
  result?: {
    status: "official" | "void";
    payouts: Record<string, number>;
    refundBoats: number[];
    special?: { per100: number; winning: string[] };
  };
}

export interface BuilderDay {
  date: string;
  races: BuilderRace[];
}

export interface BuilderStats {
  n: number;
  hits: number;
  refunded: number;
  pending: number;
  excluded: number;
  stake: number;
  returned: number;
  net: number;
  hitRate: number | null;
  roi: number | null;
}

export interface BuilderVenueBreakdown extends BuilderStats {
  venue: string;
  venueName: string;
}

export interface BuilderModelAgreement {
  model: string;
  comparable: number;
  exactFirstMatches: number;
  anyOverlapMatches: number;
  fullSetMatches: number;
  exactFirstRate: number | null;
  anyOverlapRate: number | null;
  fullSetRate: number | null;
}

export interface BuilderBacktestResult {
  total: BuilderStats;
  firstHalf: BuilderStats & { from: string | null; to: string | null };
  secondHalf: BuilderStats & { from: string | null; to: string | null };
  venues: BuilderVenueBreakdown[];
  agreements: BuilderModelAgreement[];
}

export const DEFAULT_BUILDER_WEIGHTS: BuilderWeights = {
  grade: 30,
  exTime: 25,
  exSt: 15,
  course: 50,
  soloF: 0,
  tilt: 0,
  weight: 0,
};

export const BUILTIN_BUILDER_PRESETS: BuilderPreset[] = [
  {
    id: "builtin-balanced",
    name: "標準バランス（イン+級別+展示）",
    weights: { ...DEFAULT_BUILDER_WEIGHTS },
    ticketCount: 2,
    headMode: "fixed",
    updatedAt: "2026-12-01T00:00:00.000Z",
    builtIn: true,
  },
  {
    id: "builtin-exhibition",
    name: "展示特化（タイム+ST+チルト）",
    weights: { grade: 15, exTime: 55, exSt: 35, course: 35, soloF: 0, tilt: 20, weight: 0 },
    ticketCount: 2,
    headMode: "split",
    updatedAt: "2026-12-01T00:00:00.000Z",
    builtIn: true,
  },
  {
    id: "builtin-solo-f",
    name: "単独Fボーナス検証",
    weights: { grade: 25, exTime: 25, exSt: 10, course: 45, soloF: 40, tilt: 0, weight: 0 },
    ticketCount: 2,
    headMode: "fixed",
    updatedAt: "2026-12-01T00:00:00.000Z",
    builtIn: true,
  },
];

const before = (at: string | null | undefined, cutoff: number) => Date.parse(at ?? "") < cutoff;

function zScoreInverted(values: (number | null)[]): number[] {
  const valid = values.filter((v): v is number => v !== null && Number.isFinite(v));
  if (valid.length < 2) return BOATS.map(() => 0);
  const mean = valid.reduce((a, b) => a + b, 0) / valid.length;
  const sd = Math.sqrt(valid.reduce((s, v) => s + (v - mean) ** 2, 0) / valid.length);
  if (sd <= 1e-9) return BOATS.map(() => 0);
  return values.map((v) => (v !== null && Number.isFinite(v) ? (mean - v) / sd : 0));
}

function meanCentered(values: (number | null)[]): number[] {
  const valid = values.filter((v): v is number => v !== null && Number.isFinite(v));
  if (valid.length < 2) return BOATS.map(() => 0);
  const mean = valid.reduce((a, b) => a + b, 0) / valid.length;
  return values.map((v) => (v !== null && Number.isFinite(v) ? v - mean : 0));
}

function extractWeightValues(race: BoatRecord, cutoff: number): (number | null)[] {
  const exFetched = race.exhibition?.evidence?.fetchedAt;
  if (!race.exhibition || !before(exFetched, cutoff)) return BOATS.map(() => null);
  return BOATS.map((boat) => {
    const adj = race.exhibition?.adjustedWeights?.[boat];
    if (typeof adj === "number" && Number.isFinite(adj)) return adj;
    const raw = race.exhibition?.weights?.[boat];
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
    return null;
  });
}

export function extractBuilderDay(day: ResearchDay): BuilderDay {
  const forecasts = new Map(day.shadowPredictions.map((f) => [f.raceId, f]));
  const races: BuilderRace[] = day.records.map((race) => {
    const cutoff = Math.min(
      Date.parse(race.cutoff ?? ""),
      Date.parse(race.freeze?.cutoff ?? race.cutoff ?? ""),
    );
    const f = extractB13V2Features(race, { preCutoffExhibitionOnly: true });
    const grade = f.gradePoints.map((gp) => (gp !== null ? (gp - 2.5) / 1.5 : 0));
    const exTime = f.timeZ.map((z) => (z !== null && Number.isFinite(z) ? -z : 0));
    const exSt = zScoreInverted(f.exhibitionSTs ?? BOATS.map(() => null));
    const course = BOATS.map((boat, idx) => {
      const c = f.exhibitionCourses?.[idx] ?? boat;
      return (3.5 - c) / 2.5;
    });
    const fFlags = f.exhibitionF.map((flag) => flag === true);
    const fCount = fFlags.filter(Boolean).length;
    const soloF = fFlags.map((flag) => (fCount === 1 && flag ? 1 : 0));
    const tilt = meanCentered(f.exhibitionTilts ?? BOATS.map(() => null));
    const weight = zScoreInverted(extractWeightValues(race, cutoff));

    const forecast = forecasts.get(race.id);
    const frozen = forecast && before(forecast.frozenAt, Math.min(cutoff, Date.parse(forecast.cutoff)))
      ? forecast
      : undefined;
    const predictions: Record<string, string[]> = {};
    for (const [model, pred] of Object.entries(frozen?.predictions ?? {})) {
      if (pred && Array.isArray(pred.tickets) && pred.tickets.length > 0) {
        predictions[model] = pred.tickets.filter((t) => /^[1-6]-[1-6]-[1-6]$/.test(t));
      }
    }

    return {
      id: race.id,
      date: race.date,
      venue: race.venue,
      venueName: race.venueName,
      number: race.number,
      cutoff: race.freeze?.cutoff ?? race.cutoff,
      hasPreCutoffExhibition: f.exhibitionPreCutoff && f.exhibitionSource !== null,
      features: { grade, exTime, exSt, course, soloF, tilt, weight },
      predictions,
      ...(race.result
        ? {
            result: {
              status: race.result.status,
              payouts: race.result.payouts,
              refundBoats: race.result.refundBoats,
              ...(race.result.special ? { special: race.result.special } : {}),
            },
          }
        : {}),
    };
  });
  return { date: day.date, races };
}

export function scoreBuilderBoats(race: BuilderRace, weights: BuilderWeights): number[] {
  const scores = BOATS.map((boat, idx) => {
    let total = 0;
    for (const { key } of BUILDER_FEATURES) {
      total += (weights[key] || 0) * (race.features[key]?.[idx] ?? 0);
    }
    return { boat, total };
  });
  scores.sort((a, b) => (b.total - a.total) || (a.boat - b.boat));
  return scores.map((s) => s.boat);
}

export function generateBuilderTickets(
  ranking: readonly number[],
  ticketCount: BuilderTicketCount,
  headMode: BuilderHeadMode,
): string[] {
  if (ranking.length < 3) return [];
  const [b1, b2, b3] = ranking;
  const first = `${b1}-${b2}-${b3}`;
  if (ticketCount === 1) return [first];
  const second = headMode === "fixed" ? `${b1}-${b3}-${b2}` : `${b2}-${b1}-${b3}`;
  return [first, second];
}

function emptyStats(): BuilderStats {
  return { n: 0, hits: 0, refunded: 0, pending: 0, excluded: 0, stake: 0, returned: 0, net: 0, hitRate: null, roi: null };
}

function finalizeStats(s: BuilderStats): BuilderStats {
  return {
    ...s,
    net: s.returned - s.stake,
    hitRate: s.n > 0 ? s.hits / s.n : null,
    roi: s.stake > 0 ? s.returned / s.stake : null,
  };
}

function settleRace(
  race: BuilderRace,
  tickets: string[],
  acc: BuilderStats,
) {
  const result = race.result;
  if (!result) { acc.pending++; return; }
  if (result.status === "void" || result.special || !Object.keys(result.payouts).length) {
    acc.excluded++;
    return;
  }
  const active = tickets.filter((key) =>
    key.split("-").every((b) => !result.refundBoats.includes(Number(b))),
  );
  const cost = tickets.length * 100;
  if (active.length > 0) {
    acc.n++;
    if (active.some((key) => Object.hasOwn(result.payouts, key))) acc.hits++;
  } else {
    acc.refunded++;
  }
  acc.stake += cost;
  acc.returned += (tickets.length - active.length) * 100 +
    active.reduce((sum, key) => sum + (result.payouts[key] ?? 0), 0);
}

export function evaluateBuilderBacktest(
  races: readonly BuilderRace[],
  config: BuilderConfig,
): BuilderBacktestResult {
  const filtered = config.requirePreCutoffExhibition
    ? races.filter((r) => r.hasPreCutoffExhibition)
    : races;

  const sorted = [...filtered].sort((a, b) =>
    a.date.localeCompare(b.date) ||
    ((Date.parse(a.cutoff ?? "") || 0) - (Date.parse(b.cutoff ?? "") || 0)) ||
    a.id.localeCompare(b.id),
  );

  const totalAcc = emptyStats();
  const venueMap = new Map<string, { venue: string; venueName: string; stats: BuilderStats }>();
  const modelMap = new Map<string, {
    comparable: number;
    exactFirstMatches: number;
    anyOverlapMatches: number;
    fullSetMatches: number;
  }>();

  const settledEntries: { race: BuilderRace; tickets: string[] }[] = [];

  for (const race of sorted) {
    const ranking = scoreBuilderBoats(race, config.weights);
    const tickets = generateBuilderTickets(ranking, config.ticketCount, config.headMode);
    settleRace(race, tickets, totalAcc);

    let venueBucket = venueMap.get(race.venue);
    if (!venueBucket) {
      venueBucket = { venue: race.venue, venueName: race.venueName, stats: emptyStats() };
      venueMap.set(race.venue, venueBucket);
    }
    settleRace(race, tickets, venueBucket.stats);

    if (
      race.result &&
      race.result.status !== "void" &&
      !race.result.special &&
      Object.keys(race.result.payouts).length > 0
    ) {
      settledEntries.push({ race, tickets });
    }

    for (const [model, modelTickets] of Object.entries(race.predictions)) {
      const sliced = modelTickets.slice(0, config.ticketCount);
      if (!sliced.length) continue;
      let m = modelMap.get(model);
      if (!m) {
        m = { comparable: 0, exactFirstMatches: 0, anyOverlapMatches: 0, fullSetMatches: 0 };
        modelMap.set(model, m);
      }
      m.comparable++;
      if (tickets[0] && sliced[0] === tickets[0]) m.exactFirstMatches++;
      const mySet = new Set(tickets);
      const otherSet = new Set(sliced);
      if ([...mySet].some((t) => otherSet.has(t))) m.anyOverlapMatches++;
      if (mySet.size === otherSet.size && [...mySet].every((t) => otherSet.has(t))) m.fullSetMatches++;
    }
  }

  const mid = Math.floor(settledEntries.length / 2);
  const firstEntries = settledEntries.slice(0, mid);
  const secondEntries = settledEntries.slice(mid);

  const firstAcc = emptyStats();
  for (const item of firstEntries) settleRace(item.race, item.tickets, firstAcc);
  const secondAcc = emptyStats();
  for (const item of secondEntries) settleRace(item.race, item.tickets, secondAcc);

  const venues: BuilderVenueBreakdown[] = [...venueMap.values()]
    .map((v) => ({ venue: v.venue, venueName: v.venueName, ...finalizeStats(v.stats) }))
    .sort((a, b) => (b.roi ?? -1) - (a.roi ?? -1) || a.venue.localeCompare(b.venue));

  const agreements: BuilderModelAgreement[] = [...modelMap.entries()]
    .map(([model, m]) => ({
      model,
      ...m,
      exactFirstRate: m.comparable > 0 ? m.exactFirstMatches / m.comparable : null,
      anyOverlapRate: m.comparable > 0 ? m.anyOverlapMatches / m.comparable : null,
      fullSetRate: m.comparable > 0 ? m.fullSetMatches / m.comparable : null,
    }))
    .sort((a, b) => (b.anyOverlapRate ?? -1) - (a.anyOverlapRate ?? -1) || a.model.localeCompare(b.model));

  return {
    total: finalizeStats(totalAcc),
    firstHalf: {
      ...finalizeStats(firstAcc),
      from: firstEntries[0]?.race.date ?? null,
      to: firstEntries.at(-1)?.race.date ?? null,
    },
    secondHalf: {
      ...finalizeStats(secondAcc),
      from: secondEntries[0]?.race.date ?? null,
      to: secondEntries.at(-1)?.race.date ?? null,
    },
    venues,
    agreements,
  };
}
