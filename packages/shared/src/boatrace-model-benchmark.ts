// 競艇モデル群の時系列バックテスト・モデル別・期間別・着順別精度ベンチマーク共通基盤。
// 新モデルはこのモジュールの BenchmarkModelSpec を実装して登録するだけで、同一条件で比較できる。
import { BOATS, type BoatRecord, type BoatResult, type Grade } from "./boatrace";
import { decideB11 } from "./boatrace-b11";
import { b13Distribution, fitB13, topThree } from "./boatrace-b13";
import {
  B13V2_CONFIG,
  extractB13V2Features,
  fitB13V2NoEx,
  fitB13V3Ex,
  predictB13V2,
  scoreDistribution,
  VIRTUAL_BANKROLL_INITIAL_YEN,
  type B13V2RaceFeatures,
} from "./boatrace-b13-v2";
import {
  computeRacePredictability,
  ensembleDistributions,
  fitB13V4,
  pickHeadFixedTop2,
  predictB13V4,
  type B13V4FittedModel,
} from "./boatrace-b13-v4";
import { fitHydro, predictHydro, type HydroFittedModel } from "./boatrace-hydro";

export interface RawBackfillRace {
  id: string;
  date: string;
  venue: string;
  venueName?: string;
  number: number;
  cutoff?: string | null;
  racelist?: {
    boat: number;
    name?: string;
    grade?: string | null;
  }[];
  beforeinfo?: {
    entries?: { boat: number; course: number | null; st: string | null; flying: boolean | null }[];
    times?: Record<string, number>;
    tilts?: Record<string, number>;
  };
  result?: {
    status: "official" | "void";
    courses?: { boat: number; course: number; st: string | null; flying: boolean | null }[];
    finishes?: { boat: number; position: string | number }[];
    refundBoats?: number[];
    payouts?: Record<string, number>;
    popularity?: Record<string, number>;
    special?: { per100: number; winning: string[] };
  };
}

const VALID_GRADES = new Set<string>(["B2", "B1", "A2", "A1"]);
function toGrade(g: string | null | undefined): Grade | null {
  return g && VALID_GRADES.has(g) ? (g as Grade) : null;
}

/** バックフィル1レースを展示チルト込みで BoatRecord（締切前取得相当）へ変換する。 */
export function convertBackfillToBoatRecord(raw: RawBackfillRace): BoatRecord {
  const cutoffIso = raw.cutoff ?? `${raw.date}T12:00:00+09:00`;
  const cutoffMs = Date.parse(cutoffIso);
  const preIso = new Date((Number.isFinite(cutoffMs) ? cutoffMs : Date.parse(`${raw.date}T12:00:00+09:00`)) - 5 * 60 * 1000).toISOString();
  const resultIso = `${raw.date}T23:30:00+09:00`;

  const times: Partial<Record<number, number>> = {};
  if (raw.beforeinfo?.times) {
    for (const [k, v] of Object.entries(raw.beforeinfo.times)) {
      const b = Number(k);
      if (Number.isInteger(b) && typeof v === "number" && Number.isFinite(v)) times[b] = v;
    }
  }
  const tilts: Partial<Record<number, number>> = {};
  if (raw.beforeinfo?.tilts) {
    for (const [k, v] of Object.entries(raw.beforeinfo.tilts)) {
      const b = Number(k);
      if (Number.isInteger(b) && typeof v === "number" && Number.isFinite(v)) tilts[b] = v;
    }
  }

  const exEntries = (raw.beforeinfo?.entries ?? [])
    .filter((e): e is { boat: number; course: number; st: string; flying: boolean } =>
      e.course !== null && e.st !== null && e.flying !== null,
    )
    .map((e) => ({ boat: e.boat, course: e.course, st: e.st, flying: e.flying }));

  const result: BoatResult | undefined = raw.result
    ? {
        evidence: {
          url: `https://www.boatrace.jp/owpc/pc/race/raceresult?rno=${raw.number}&jcd=${raw.venue}&hd=${raw.date.replace(/-/g, "")}`,
          fetchedAt: resultIso,
        },
        status: raw.result.status,
        payouts: raw.result.payouts ?? {},
        ...(raw.result.popularity ? { popularity: raw.result.popularity } : {}),
        ...(raw.result.special ? { special: raw.result.special } : {}),
        refundBoats: raw.result.refundBoats ?? [],
        courses: (raw.result.courses ?? []).map((c) => ({
          boat: c.boat,
          course: c.course,
          st: c.st ?? "",
          flying: c.flying,
        })),
        finishes: (raw.result.finishes ?? []).map((f) => ({
          boat: f.boat,
          position: String(f.position),
        })),
      }
    : undefined;

  return {
    id: raw.id,
    date: raw.date,
    venue: raw.venue,
    venueName: raw.venueName ?? raw.venue,
    number: raw.number,
    cutoff: cutoffIso,
    program: {
      url: `https://www.boatrace.jp/owpc/pc/race/racelist?rno=${raw.number}&jcd=${raw.venue}&hd=${raw.date.replace(/-/g, "")}`,
      fetchedAt: preIso,
    },
    entries: BOATS.map((b) => {
      const e = raw.racelist?.find((x) => x.boat === b);
      return { boat: b, name: e?.name ?? "", grade_original: toGrade(e?.grade) };
    }),
    ...(exEntries.length === 6
      ? {
          exhibition: {
            entries: exEntries,
            times,
            ...(Object.keys(tilts).length > 0 ? { tilts } : {}),
            evidence: {
              url: `https://www.boatrace.jp/owpc/pc/race/beforeinfo?rno=${raw.number}&jcd=${raw.venue}&hd=${raw.date.replace(/-/g, "")}`,
              fetchedAt: preIso,
            },
          },
        }
      : {}),
    ...(result ? { result } : {}),
  };
}

const isBefore = (a: string | null | undefined, b: string | null | undefined): boolean => {
  if (!a || !b) return false;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  return Number.isFinite(ta) && Number.isFinite(tb) && ta < tb;
};

/**
 * バックフィルと実収集アーカイブを統合する。
 * 重複するレースIDでは、実収集アーカイブに締切前番組＋結果が揃っていればアーカイブを優先し、
 * 欠損・事後収集のレースのみバックフィルで補完する。
 */
export function mergeBackfillAndArchives(
  backfillRaces: readonly BoatRecord[],
  archiveRaces: readonly BoatRecord[],
): { races: BoatRecord[]; sources: { backfillOnly: number; archivePreferred: number; backfillRepaired: number } } {
  const byId = new Map<string, BoatRecord>();
  let backfillOnly = 0;
  let archivePreferred = 0;
  let backfillRepaired = 0;

  for (const r of backfillRaces) {
    byId.set(r.id, r);
  }
  const bfIds = new Set(backfillRaces.map((r) => r.id));

  for (const ar of archiveRaces) {
    const bf = byId.get(ar.id);
    if (!bf) {
      byId.set(ar.id, ar);
      archivePreferred++;
      continue;
    }
    const arProgOk = isBefore(ar.program?.fetchedAt, ar.cutoff);
    const arHasResult = Boolean(ar.result && (ar.result.status === "void" || Object.keys(ar.result.payouts).length > 0));
    if (arProgOk && arHasResult) {
      // 展示チルト等、アーカイブに欠けていてバックフィルにある補助情報は補わない（厳密性維持）
      byId.set(ar.id, ar);
      archivePreferred++;
    } else {
      backfillRepaired++;
    }
  }
  backfillOnly = bfIds.size - backfillRepaired - archiveRaces.filter((a) => bfIds.has(a.id) && byId.get(a.id) === a).length;

  const races = [...byId.values()].sort((a, b) => a.date.localeCompare(b.date) || (a.cutoff ?? "").localeCompare(b.cutoff ?? "") || a.id.localeCompare(b.id));
  return { races, sources: { backfillOnly, archivePreferred, backfillRepaired } };
}

export interface BenchmarkTrainingSample {
  race: BoatRecord;
  features: B13V2RaceFeatures;
  order: readonly number[];
}

export interface BenchmarkPrediction {
  distribution: readonly { combination: string; probability: number }[];
  tickets?: readonly string[];
  skipped?: boolean;
}

export interface BenchmarkReplayPick {
  modelId: string;
  tickets: readonly string[];
  stakePerTicket: number;
  skipped: boolean;
}

export interface BenchmarkModelSpec {
  id: string;
  label: string;
  role: "main" | "adopted" | "legacy" | "baseline" | "candidate";
  stakePerTicket?: number;
  fit: (samples: readonly BenchmarkTrainingSample[]) => unknown | null;
  predict: (model: unknown, race: BoatRecord, features: B13V2RaceFeatures) => BenchmarkPrediction | null;
}

export interface BenchmarkMetrics {
  evaluated: number;
  applied: number;
  skipped: number;
  betRate: number | null;
  settled: number;
  hits: number;
  hitRate: number | null;
  top5Hits: number;
  top5HitRate: number | null;
  stake: number;
  payout: number;
  refund: number;
  net: number;
  roi: number | null;
  balanceEnd: number;
  maxDrawdown: number;
  logLoss: number | null;
  brierScore: number | null;
  firstHitRate: number | null;
  firstLogLoss: number | null;
  secondHitRate: number | null;
  secondCondHitRate: number | null;
  secondCondLogLoss: number | null;
  exactaHitRate: number | null;
  thirdCondHitRate: number | null;
  thirdCondLogLoss: number | null;
}

export interface BenchmarkPeriodSpec {
  id: string;
  label: string;
  from: string;
  to: string;
}

export interface BenchmarkReport {
  evalFrom: string;
  evalTo: string;
  totalRaces: number;
  evaluatedRaces: number;
  dates: string[];
  periods: {
    id: string;
    label: string;
    from: string;
    to: string;
    evaluatedRaces: number;
    models: Record<string, BenchmarkMetrics>;
  }[];
  overall: Record<string, BenchmarkMetrics>;
  daily: {
    date: string;
    trainingCount: number;
    evaluatedRaces: number;
    models: Record<string, BenchmarkMetrics>;
  }[];
}

interface MutableMetrics {
  evaluated: number;
  applied: number;
  skipped: number;
  settled: number;
  hits: number;
  top5Hits: number;
  stake: number;
  payout: number;
  refund: number;
  balance: number;
  peakBalance: number;
  maxDrawdown: number;
  llSum: number;
  llCount: number;
  brierSum: number;
  brierCount: number;
  firstHits: number;
  firstLlSum: number;
  secondHits: number;
  secondCondHits: number;
  secondCondLlSum: number;
  exactaHits: number;
  thirdCondHits: number;
  thirdCondLlSum: number;
  rankCount: number;
}

function makeMutableMetrics(): MutableMetrics {
  return {
    evaluated: 0,
    applied: 0,
    skipped: 0,
    settled: 0,
    hits: 0,
    top5Hits: 0,
    stake: 0,
    payout: 0,
    refund: 0,
    balance: VIRTUAL_BANKROLL_INITIAL_YEN,
    peakBalance: VIRTUAL_BANKROLL_INITIAL_YEN,
    maxDrawdown: 0,
    llSum: 0,
    llCount: 0,
    brierSum: 0,
    brierCount: 0,
    firstHits: 0,
    firstLlSum: 0,
    secondHits: 0,
    secondCondHits: 0,
    secondCondLlSum: 0,
    exactaHits: 0,
    thirdCondHits: 0,
    thirdCondLlSum: 0,
    rankCount: 0,
  };
}

function finishMetrics(m: MutableMetrics): BenchmarkMetrics {
  const effectiveStake = m.stake - m.refund;
  const rc = m.rankCount;
  return {
    evaluated: m.evaluated,
    applied: m.applied,
    skipped: m.skipped,
    betRate: m.evaluated ? m.applied / m.evaluated : null,
    settled: m.settled,
    hits: m.hits,
    hitRate: m.settled ? m.hits / m.settled : null,
    top5Hits: m.top5Hits,
    top5HitRate: rc ? m.top5Hits / rc : null,
    stake: m.stake,
    payout: m.payout,
    refund: m.refund,
    net: m.payout + m.refund - m.stake,
    roi: effectiveStake > 0 ? m.payout / effectiveStake : null,
    balanceEnd: m.balance,
    maxDrawdown: m.maxDrawdown,
    logLoss: m.llCount ? m.llSum / m.llCount : null,
    brierScore: m.brierCount ? m.brierSum / m.brierCount : null,
    firstHitRate: rc ? m.firstHits / rc : null,
    firstLogLoss: rc ? m.firstLlSum / rc : null,
    secondHitRate: rc ? m.secondHits / rc : null,
    secondCondHitRate: rc ? m.secondCondHits / rc : null,
    secondCondLogLoss: rc ? m.secondCondLlSum / rc : null,
    exactaHitRate: rc ? m.exactaHits / rc : null,
    thirdCondHitRate: rc ? m.thirdCondHits / rc : null,
    thirdCondLogLoss: rc ? m.thirdCondLlSum / rc : null,
  };
}

const EPS = 1e-12;

/** 3連単120通り分布から、1着・2着（周辺＆1着条件付き）・2連単・3着（1,2着条件付き）の精度を算出する。 */
export function scoreRankAccuracy(
  dist: readonly { combination: string; probability: number }[],
  actualOrder: readonly number[],
) {
  const [a1, a2, a3] = actualOrder;
  const firstProb = new Array<number>(7).fill(0);
  const secondProb = new Array<number>(7).fill(0);
  const secondGivenA1 = new Array<number>(7).fill(0);
  const thirdGivenA1A2 = new Array<number>(7).fill(0);
  const exactaProb = new Map<string, number>();

  for (const { combination, probability } of dist) {
    const parts = combination.split("-").map(Number);
    if (parts.length !== 3) continue;
    const [b1, b2, b3] = parts;
    firstProb[b1] += probability;
    secondProb[b2] += probability;
    const exKey = `${b1}-${b2}`;
    exactaProb.set(exKey, (exactaProb.get(exKey) ?? 0) + probability);
    if (b1 === a1) {
      secondGivenA1[b2] += probability;
      if (b2 === a2) {
        thirdGivenA1A2[b3] += probability;
      }
    }
  }

  const argmaxBoat = (arr: number[], exclude: number[] = []) => {
    let bestB = 0;
    let bestP = -1;
    for (const b of BOATS) {
      if (exclude.includes(b)) continue;
      if (arr[b] > bestP) {
        bestP = arr[b];
        bestB = b;
      }
    }
    return bestB;
  };

  const p1 = Math.max(firstProb[a1], EPS);
  const p1Total = Math.max(firstProb[a1], EPS);
  const p2Cond = Math.max(secondGivenA1[a2] / p1Total, EPS);
  const p2Total = Math.max(secondGivenA1[a2], EPS);
  const p3Cond = Math.max(thirdGivenA1A2[a3] / p2Total, EPS);

  let bestEx = "";
  let bestExP = -1;
  for (const [k, p] of exactaProb.entries()) {
    if (p > bestExP) {
      bestExP = p;
      bestEx = k;
    }
  }

  const actualStr = actualOrder.join("-");
  const top5Hit = dist.slice(0, 5).some((d) => d.combination === actualStr);

  return {
    top5Hit,
    firstHit: argmaxBoat(firstProb) === a1,
    firstLogLoss: -Math.log(p1),
    secondHit: argmaxBoat(secondProb) === a2,
    secondCondHit: argmaxBoat(secondGivenA1, [a1]) === a2,
    secondCondLogLoss: -Math.log(p2Cond),
    exactaHit: bestEx === `${a1}-${a2}`,
    thirdCondHit: argmaxBoat(thirdGivenA1A2, [a1, a2]) === a3,
    thirdCondLogLoss: -Math.log(p3Cond),
  };
}

/** 既存モデル群（本番メイン HydroEns・選別採用・候補・旧比較・ベースライン）の標準ベンチマーク定義を返す。 */
export function getStandardBenchmarkModels(): BenchmarkModelSpec[] {
  const noExCache = new WeakMap<readonly BenchmarkTrainingSample[], ReturnType<typeof fitB13V2NoEx>>();
  const v3Cache = new WeakMap<readonly BenchmarkTrainingSample[], ReturnType<typeof fitB13V3Ex>>();
  const v4Cache = new WeakMap<readonly BenchmarkTrainingSample[], ReturnType<typeof fitB13V4>>();
  const hydroCache = new WeakMap<readonly BenchmarkTrainingSample[], ReturnType<typeof fitHydro>>();
  const getNoEx = (samples: readonly BenchmarkTrainingSample[]) => {
    if (!noExCache.has(samples)) noExCache.set(samples, fitB13V2NoEx(samples));
    return noExCache.get(samples)!;
  };
  const getV3 = (samples: readonly BenchmarkTrainingSample[]) => {
    if (!v3Cache.has(samples)) v3Cache.set(samples, fitB13V3Ex(samples));
    return v3Cache.get(samples)!;
  };
  const getV4 = (samples: readonly BenchmarkTrainingSample[]) => {
    if (!v4Cache.has(samples)) v4Cache.set(samples, fitB13V4(samples));
    return v4Cache.get(samples)!;
  };
  const getHydro = (samples: readonly BenchmarkTrainingSample[]) => {
    if (!hydroCache.has(samples)) hydroCache.set(samples, fitHydro(samples, getNoEx(samples)));
    return hydroCache.get(samples)!;
  };
  return [
    {
      id: "HydroEns",
      label: "HydroEns (v3Ex+Hydroアンサンブル / 本番メイン)",
      role: "main",
      fit: (samples) => {
        const v3 = getV3(samples);
        const hydro = getHydro(samples);
        const noEx = getNoEx(samples);
        return v3 && hydro && noEx ? { v3, hydro, noEx } : null;
      },
      predict: (model, race, features) => {
        const m = model as { v3: NonNullable<ReturnType<typeof fitB13V3Ex>>; hydro: HydroFittedModel; noEx: NonNullable<ReturnType<typeof fitB13V2NoEx>> };
        const d3 = features.hasCompleteExhibition ? predictB13V2(m.v3, features).distribution : predictB13V2(m.noEx, features).distribution;
        const dh = predictHydro(m.hydro, race, features).distribution;
        const distribution = ensembleDistributions(d3, dh, 0.5);
        return { distribution };
      },
    },
    {
      id: "HydroEns-Sel",
      label: "HydroEns-Sel (v3Ex+Hydro + 予測しやすさ選別あり)",
      role: "adopted",
      fit: (samples) => {
        const v3 = getV3(samples);
        const hydro = getHydro(samples);
        const noEx = getNoEx(samples);
        return v3 && hydro && noEx ? { v3, hydro, noEx } : null;
      },
      predict: (model, race, features) => {
        const m = model as { v3: NonNullable<ReturnType<typeof fitB13V3Ex>>; hydro: HydroFittedModel; noEx: NonNullable<ReturnType<typeof fitB13V2NoEx>> };
        const d3 = features.hasCompleteExhibition ? predictB13V2(m.v3, features).distribution : predictB13V2(m.noEx, features).distribution;
        const dh = predictHydro(m.hydro, race, features).distribution;
        const distribution = ensembleDistributions(d3, dh, 0.5);
        const assessment = computeRacePredictability(race, features, dh, m.hydro.venueStats.venueB1Diff[race.venue] ?? 0);
        return { distribution, skipped: !assessment.recommended };
      },
    },
    {
      id: "Hydro",
      label: "Hydro (ガッツ・展示F相対踏み込み+展開PL / 確率精度基準)",
      role: "candidate",
      fit: (samples) => getHydro(samples),
      predict: (model, race, features) => predictHydro(model as HydroFittedModel, race, features),
    },
    {
      id: "Hydro-Head",
      label: "Hydro-Head (Hydro + 1着最有力固定Top2)",
      role: "candidate",
      fit: (samples) => getHydro(samples),
      predict: (model, race, features) => {
        const pred = predictHydro(model as HydroFittedModel, race, features);
        return { distribution: pred.distribution, tickets: pickHeadFixedTop2(pred.distribution) };
      },
    },
    {
      id: "B13Ens",
      label: "B13Ens (旧v3Ex+v4アンサンブル)",
      role: "legacy",
      fit: (samples) => {
        const v3 = getV3(samples);
        const v4 = getV4(samples);
        const noEx = getNoEx(samples);
        return v3 && v4 && noEx ? { v3, v4, noEx } : null;
      },
      predict: (model, race, features) => {
        const m = model as { v3: NonNullable<ReturnType<typeof fitB13V3Ex>>; v4: B13V4FittedModel; noEx: NonNullable<ReturnType<typeof fitB13V2NoEx>> };
        const d3 = features.hasCompleteExhibition ? predictB13V2(m.v3, features).distribution : predictB13V2(m.noEx, features).distribution;
        const d4 = predictB13V4(m.v4, race, features).distribution;
        const distribution = ensembleDistributions(d3, d4, 0.5);
        return { distribution };
      },
    },
    {
      id: "B13Ens-Sel",
      label: "B13Ens-Sel (旧v3Ex+v4 + 予測しやすさ選別あり)",
      role: "legacy",
      fit: (samples) => {
        const v3 = getV3(samples);
        const v4 = getV4(samples);
        const noEx = getNoEx(samples);
        return v3 && v4 && noEx ? { v3, v4, noEx } : null;
      },
      predict: (model, race, features) => {
        const m = model as { v3: NonNullable<ReturnType<typeof fitB13V3Ex>>; v4: B13V4FittedModel; noEx: NonNullable<ReturnType<typeof fitB13V2NoEx>> };
        const d3 = features.hasCompleteExhibition ? predictB13V2(m.v3, features).distribution : predictB13V2(m.noEx, features).distribution;
        const d4 = predictB13V4(m.v4, race, features).distribution;
        const distribution = ensembleDistributions(d3, d4, 0.5);
        const assessment = computeRacePredictability(race, features, d4, m.v4.venueStats.venueB1Diff[race.venue] ?? 0);
        return { distribution, skipped: !assessment.recommended };
      },
    },
    {
      id: "B13v4",
      label: "B13v4 (旧展開・段階別PL)",
      role: "legacy",
      fit: (samples) => getV4(samples),
      predict: (model, race, features) => predictB13V4(model as B13V4FittedModel, race, features),
    },
    {
      id: "B13v3Ex",
      label: "B13v3Ex (展示傾向・旧メイン)",
      role: "legacy",
      fit: (samples) => {
        const v3 = getV3(samples);
        const noEx = getNoEx(samples);
        return v3 && noEx ? { v3, noEx } : null;
      },
      predict: (model, _race, features) => {
        const m = model as { v3: NonNullable<ReturnType<typeof fitB13V3Ex>>; noEx: NonNullable<ReturnType<typeof fitB13V2NoEx>> };
        return features.hasCompleteExhibition ? predictB13V2(m.v3, features) : predictB13V2(m.noEx, features);
      },
    },
    {
      id: "B13",
      label: "B13 (既存v1・枠番PL)",
      role: "baseline",
      fit: (samples) => fitB13(samples.map((s) => s.order)),
      predict: (model) => ({ distribution: b13Distribution(model as number[]) }),
    },
    {
      id: "B11",
      label: "B11 (級別σ選別・見送りあり)",
      role: "baseline",
      fit: () => true,
      predict: (_model, race) => {
        const d = decideB11(BOATS.map((b) => race.entries.find((e) => e.boat === b)?.grade_original ?? null));
        if (d.status !== "bet") return { distribution: [], skipped: true };
        return {
          tickets: d.tickets,
          distribution: d.tickets.map((combination) => ({ combination, probability: 1 / d.tickets.length })),
        };
      },
    },
    {
      id: "B01",
      label: "B01 (1-2-3 / 1-3-2)",
      role: "baseline",
      fit: () => true,
      predict: () => ({
        tickets: ["1-2-3", "1-3-2"],
        distribution: [
          { combination: "1-2-3", probability: 0.5 },
          { combination: "1-3-2", probability: 0.5 },
        ],
      }),
    },
    {
      id: "B02",
      label: "B02 (1-2-3 / 1-2-4)",
      role: "baseline",
      fit: () => true,
      predict: () => ({
        tickets: ["1-2-3", "1-2-4"],
        distribution: [
          { combination: "1-2-3", probability: 0.5 },
          { combination: "1-2-4", probability: 0.5 },
        ],
      }),
    },
    {
      id: "FIXED123",
      label: "FIXED123 (1-2-3 × 200円)",
      role: "baseline",
      stakePerTicket: 200,
      fit: () => true,
      predict: () => ({
        tickets: ["1-2-3"],
        distribution: [{ combination: "1-2-3", probability: 1 }],
      }),
    },
  ];
}

function recordRaceToMetrics(
  m: MutableMetrics,
  race: BoatRecord,
  dist: readonly { combination: string; probability: number }[],
  tickets: readonly string[],
  stakePerTicket: number,
  isProbabilistic: boolean,
  skipped = false,
) {
  const res = race.result;
  if (!res) return;
  if (res.status === "official" && !Object.keys(res.payouts).length && !res.special) return;

  m.evaluated++;
  if (skipped) {
    m.skipped++;
  } else {
    m.applied++;
    let stake = 0;
    let payout = 0;
    let refund = 0;
    let hit = false;
    for (const t of tickets) {
      stake += stakePerTicket;
      const refunded = res.status === "void" || t.split("-").some((b) => res.refundBoats.includes(Number(b)));
      if (refunded) {
        refund += stakePerTicket;
      } else {
        const p100 = (res.payouts[t] ?? 0) + (res.special && !res.special.winning.includes(t) ? res.special.per100 : 0);
        const paid = (p100 * stakePerTicket) / 100;
        payout += paid;
        if (p100 > 0) hit = true;
      }
    }
    const fullRefund = refund === stake && stake > 0;
    if (!fullRefund) {
      m.settled++;
      m.hits += Number(hit);
    }
    m.stake += stake;
    m.payout += payout;
    m.refund += refund;
    m.balance += payout + refund - stake;
    if (m.balance > m.peakBalance) m.peakBalance = m.balance;
    const dd = m.peakBalance - m.balance;
    if (dd > m.maxDrawdown) m.maxDrawdown = dd;
  }

  const order = topThree(race);
  if (order && !skipped && dist.length > 0) {
    const actualStr = order.join("-");
    const sc = scoreDistribution(dist, actualStr);
    if (isProbabilistic && sc.logLoss !== null) {
      m.llSum += sc.logLoss;
      m.llCount++;
    }
    m.brierSum += sc.brierScore;
    m.brierCount++;

    if (isProbabilistic && dist.length >= 10) {
      const ra = scoreRankAccuracy(dist, order);
      m.rankCount++;
      if (ra.top5Hit) m.top5Hits++;
      if (ra.firstHit) m.firstHits++;
      m.firstLlSum += ra.firstLogLoss;
      if (ra.secondHit) m.secondHits++;
      if (ra.secondCondHit) m.secondCondHits++;
      m.secondCondLlSum += ra.secondCondLogLoss;
      if (ra.exactaHit) m.exactaHits++;
      if (ra.thirdCondHit) m.thirdCondHits++;
      m.thirdCondLlSum += ra.thirdCondLogLoss;
    }
  }
}

/**
 * 全過去レースを日次 expanding-window（前日までの確定結果のみで学習）で再予測し、
 * 同一レース・同一予算条件（1R=200円）でモデル別・期間別・着順別精度を評価する。
 */
export function runModelBenchmark(
  races: readonly BoatRecord[],
  models: readonly BenchmarkModelSpec[],
  options: {
    evalFrom?: string;
    periods?: readonly BenchmarkPeriodSpec[];
    preCutoffExhibitionOnly?: boolean;
    onPredictions?: (race: BoatRecord, picks: readonly BenchmarkReplayPick[]) => void;
  } = {},
): BenchmarkReport {
  const sorted = [...races].sort((a, b) => a.date.localeCompare(b.date) || (a.cutoff ?? "").localeCompare(b.cutoff ?? "") || a.id.localeCompare(b.id));
  const dates = [...new Set(sorted.map((r) => r.date))];
  const preCutoffEx = options.preCutoffExhibitionOnly ?? true;

  const evalFrom = options.evalFrom ?? (dates.length > 7 ? dates[7] : dates[0] ?? "0000-00-00");
  const evalTo = dates[dates.length - 1] ?? "9999-99-99";

  const periods: readonly BenchmarkPeriodSpec[] = options.periods ?? buildDefaultPeriods(evalFrom, evalTo);

  const overallStats = Object.fromEntries(models.map((m) => [m.id, makeMutableMetrics()]));
  const periodStats = periods.map((p) => ({
    spec: p,
    evaluatedRaces: 0,
    stats: Object.fromEntries(models.map((m) => [m.id, makeMutableMetrics()])),
  }));

  const featuresCache = new Map<string, B13V2RaceFeatures>();
  const getFeat = (r: BoatRecord) => {
    let f = featuresCache.get(r.id);
    if (!f) {
      f = extractB13V2Features(r, { preCutoffExhibitionOnly: preCutoffEx });
      featuresCache.set(r.id, f);
    }
    return f;
  };

  let evaluatedRaces = 0;
  const daily: BenchmarkReport["daily"] = [];

  for (const date of dates) {
    if (date < evalFrom || date > evalTo) continue;
    const asOf = `${date}T00:00:00+09:00`;
    const training: BenchmarkTrainingSample[] = [];
    for (const r of sorted) {
      if (r.date >= date) break;
      if (!isBefore(r.program.fetchedAt, r.cutoff) || !isBefore(r.result?.evidence.fetchedAt, asOf)) continue;
      const order = topThree(r);
      if (order) training.push({ race: r, features: getFeat(r), order });
    }
    if (!training.length) continue;

    const fitted = new Map<string, unknown>();
    for (const spec of models) {
      const m = spec.fit(training);
      if (m !== null) fitted.set(spec.id, m);
    }

    const targets = sorted.filter((r) => r.date === date);
    const dayStats = Object.fromEntries(models.map((m) => [m.id, makeMutableMetrics()]));
    let dayEvaluated = 0;

    for (const race of targets) {
      if (!isBefore(race.program.fetchedAt, race.cutoff)) continue;
      if (!race.result) continue;
      if (race.result.status === "official" && !Object.keys(race.result.payouts).length && !race.result.special) continue;

      const feat = getFeat(race);
      // 全モデルが予測可能なレースのみ同一条件で評価
      const preds = new Map<string, { dist: readonly { combination: string; probability: number }[]; tickets: readonly string[]; skipped: boolean }>();
      let allReady = true;
      for (const spec of models) {
        const m = fitted.get(spec.id);
        if (!m) {
          allReady = false;
          break;
        }
        const pred = spec.predict(m, race, feat);
        if (!pred) {
          allReady = false;
          break;
        }
        const skipped = Boolean(pred.skipped);
        const tickets = skipped ? [] : (pred.tickets ?? pred.distribution.slice(0, B13V2_CONFIG.ticketCount).map((d) => d.combination));
        preds.set(spec.id, { dist: pred.distribution, tickets, skipped });
      }
      if (!allReady) continue;

      options.onPredictions?.(race, models.map((spec) => {
        const p = preds.get(spec.id)!;
        return { modelId: spec.id, tickets: p.tickets,
          stakePerTicket: spec.stakePerTicket ?? B13V2_CONFIG.stakePerTicket, skipped: p.skipped };
      }));

      dayEvaluated++;
      evaluatedRaces++;
      for (const ps of periodStats) {
        if (date >= ps.spec.from && date <= ps.spec.to) ps.evaluatedRaces++;
      }

      for (const spec of models) {
        const p = preds.get(spec.id)!;
        const unit = spec.stakePerTicket ?? B13V2_CONFIG.stakePerTicket;
        const isProb = spec.role !== "baseline" || spec.id === "B13";
        recordRaceToMetrics(dayStats[spec.id], race, p.dist, p.tickets, unit, isProb, p.skipped);
        recordRaceToMetrics(overallStats[spec.id], race, p.dist, p.tickets, unit, isProb, p.skipped);
        for (const ps of periodStats) {
          if (date >= ps.spec.from && date <= ps.spec.to) {
            recordRaceToMetrics(ps.stats[spec.id], race, p.dist, p.tickets, unit, isProb, p.skipped);
          }
        }
      }
    }

    daily.push({
      date,
      trainingCount: training.length,
      evaluatedRaces: dayEvaluated,
      models: Object.fromEntries(models.map((m) => [m.id, finishMetrics(dayStats[m.id])])),
    });
  }

  return {
    evalFrom,
    evalTo,
    totalRaces: sorted.length,
    evaluatedRaces,
    dates: daily.map((d) => d.date),
    periods: periodStats.map((ps) => ({
      id: ps.spec.id,
      label: ps.spec.label,
      from: ps.spec.from,
      to: ps.spec.to,
      evaluatedRaces: ps.evaluatedRaces,
      models: Object.fromEntries(models.map((m) => [m.id, finishMetrics(ps.stats[m.id])])),
    })),
    overall: Object.fromEntries(models.map((m) => [m.id, finishMetrics(overallStats[m.id])])),
    daily,
  };
}

function buildDefaultPeriods(evalFrom: string, evalTo: string): BenchmarkPeriodSpec[] {
  const t0 = Date.parse(evalFrom);
  const t1 = Date.parse(evalTo);
  if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 <= t0) {
    return [{ id: "all", label: `全期間 (${evalFrom}〜${evalTo})`, from: evalFrom, to: evalTo }];
  }
  const midMs = t0 + Math.floor((t1 - t0) / 2);
  const mid = new Date(midMs).toISOString().slice(0, 10);
  const midNext = new Date(midMs + 86400_000).toISOString().slice(0, 10);
  const periods: BenchmarkPeriodSpec[] = [
    { id: "first_half", label: `前半 (${evalFrom}〜${mid})`, from: evalFrom, to: mid },
    { id: "second_half", label: `後半 (${midNext}〜${evalTo})`, from: midNext, to: evalTo },
  ];
  if (evalFrom <= "2026-11-23" && evalTo >= "2026-11-23") {
    periods.push({ id: "archive_window", label: `直近アーカイブ期間 (2026-11-23〜${evalTo})`, from: "2026-11-23", to: evalTo });
  }
  return periods;
}

/** ベンチマーク結果を Markdown 比較表（総合・着順別・期間別）へ整形する。 */
export function formatBenchmarkMarkdown(report: BenchmarkReport, models: readonly BenchmarkModelSpec[]): string {
  const pct = (v: number | null, d = 2) => (v === null ? "—" : `${(v * 100).toFixed(d)}%`);
  const num = (v: number | null, d = 4) => (v === null ? "—" : v.toFixed(d));
  const yen = (v: number) => `${v >= 0 ? "+" : ""}${v.toLocaleString("en-US")}円`;

  const lines: string[] = [];
  lines.push(`### 1. モデル別 総合・確率精度・着順別精度（${report.evalFrom} 〜 ${report.evalTo}、評価母数 ${report.evaluatedRaces}レース、1R=200円同一条件・初期仮想予算 ${VIRTUAL_BANKROLL_INITIAL_YEN.toLocaleString("en-US")}円）`);
  lines.push("");
  lines.push("| モデル | 購入/評価 (購入率) | 的中率 (的中/精算) | 回収率 (ROI) | 収支 | 仮想残高 | 最大DD | 3連単LL | Brier | Top5率 | 1着的中 / LL | 2着条件的中 / LL | 3着条件的中 / LL |");
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const spec of models) {
    const m = report.overall[spec.id];
    lines.push(
      `| **${spec.id}** | ${m.applied}/${m.evaluated} (${pct(m.betRate, 1)}) | ${pct(m.hitRate)} (${m.hits}/${m.settled}) | ${pct(m.roi, 1)} | ${yen(m.net)} | ${m.balanceEnd.toLocaleString("en-US")}円 | ${m.maxDrawdown.toLocaleString("en-US")}円 | ${num(m.logLoss, 4)} | ${num(m.brierScore, 5)} | ${pct(m.top5HitRate, 1)} | ${pct(m.firstHitRate, 1)} / ${num(m.firstLogLoss, 4)} | ${pct(m.secondCondHitRate, 1)} / ${num(m.secondCondLogLoss, 4)} | ${pct(m.thirdCondHitRate, 1)} / ${num(m.thirdCondLogLoss, 4)} |`,
    );
  }

  lines.push("");
  lines.push("### 2. 期間別パフォーマンス比較");
  lines.push("");
  lines.push("| 期間 | 母数R | モデル | 購入率 | 的中率 | 回収率 (ROI) | 収支 | 3連単LL | 1着LL | 2着条件LL |");
  lines.push("| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const p of report.periods) {
    for (const spec of models) {
      if (spec.role === "baseline" && spec.id !== "B13" && spec.id !== "B11" && spec.id !== "B01") continue;
      const m = p.models[spec.id];
      lines.push(
        `| ${p.label} | ${p.evaluatedRaces} | **${spec.id}** | ${pct(m.betRate, 1)} | ${pct(m.hitRate)} | ${pct(m.roi, 1)} | ${yen(m.net)} | ${num(m.logLoss, 4)} | ${num(m.firstLogLoss, 4)} | ${num(m.secondCondLogLoss, 4)} |`,
      );
    }
  }
  return lines.join("\n");
}
