/**
 * モデル固有レース適性判定の時系列ウォークフォワード検証・反実仮想検証・既存156戦略対照群比較。
 * すべての学習は評価日より前に確定した out-of-sample 結果のみを使用する（リーク完全防止）。
 */
import type { BoatRecord, BoatResult } from "../boatrace";
import { topThree } from "../boatrace-b13";
import { extractB13V2Features } from "../boatrace-b13-v2";
import { simulateBoatBankroll, type BankrollBet } from "../boatrace-bankroll";

type BankrollResult = ReturnType<typeof simulateBoatBankroll>;
import { getStandardBenchmarkModels } from "../boatrace-model-benchmark";
import { strategySpecs, type StrategyForecast } from "../boatrace-strategy";
import { evaluateStrategies, resultAt, type ResultHistory } from "../boatrace-strategy-research";
import { buildModelAptitudeProfile, wilsonInterval } from "./discovery";
import { evaluateAllPolicies, evaluateModelRaceAptitude } from "./evaluator";
import { extractModelRaceConditions, top1BoatFromPrediction } from "./features";
import {
  APTITUDE_POLICIES,
  APTITUDE_VERSION,
  DEFAULT_APTITUDE_CONFIG,
  type AptitudeConfig,
  type AptitudePolicy,
  type AptitudeResearchRecord,
  type GroupPerformanceSummary,
  type ModelAptitudeProfile,
  type ModelObservation,
  type ModelPredictionSnapshot,
  type SelectionValidityReport,
} from "./types";

const before = (a: string | null | undefined, b: string) => Boolean(a && Date.parse(a) < Date.parse(b));

/** 予測時刻より後に取得されたレース結果から、本番と同一会計規則で収支・的中・log lossを算出する。 */
export function computeObservationOutcome(
  forecast: Pick<StrategyForecast, "at" | "tickets" | "distribution">,
  result: BoatResult | undefined,
): ModelObservation["outcome"] {
  if (!result || !(Date.parse(result.evidence.fetchedAt) > Date.parse(forecast.at))) return null;
  if (result.status === "official" && !Object.keys(result.payouts).length && !result.special) return null;
  if (!forecast.tickets.length) return null;

  const unit = 200 / forecast.tickets.length;
  let payout = 0;
  let refund = 0;
  for (const t of forecast.tickets) {
    if (result.status === "void" || t.split("-").some((b) => result.refundBoats.includes(Number(b)))) {
      refund += unit;
    } else {
      const base = (result.payouts[t] ?? 0) + (result.special && !result.special.winning.includes(t) ? result.special.per100 : 0);
      payout += (base * unit) / 100;
    }
  }
  const order = topThree({ result } as BoatRecord)?.join("-") ?? null;
  const normal = result.status === "official" && !result.special && !result.refundBoats.length && order !== null;
  const hit = Boolean(normal && order && forecast.tickets.includes(order));
  const logLoss =
    normal && order && forecast.distribution
      ? -Math.log(Math.max(1e-15, forecast.distribution.find((d) => d.combination === order)?.probability ?? 0))
      : null;

  return { payout, refund, net: payout + refund - 200, hit, normal, order, logLoss };
}

/** 締切前の安全な BoatRecord を構築（結果および締切後展示を除去）。 */
export function stripFutureRaceData(r: BoatRecord, at: string): BoatRecord {
  const { freeze, exhibition, ...program } = r;
  delete program.result;
  return {
    ...program,
    ...(freeze && before(freeze.frozenAt, at) ? { freeze } : {}),
    ...(exhibition && before(exhibition.evidence?.fetchedAt, at) ? { exhibition } : {}),
  };
}

/**
 * 既存の StrategyForecast[] と BoatRecord マップから、締切前条件タグ付きの ModelObservation[] を構築する。
 * 結果は `asOf` より前に取得済みのものだけを解決する。
 */
export function buildObservationsFromForecasts(
  forecasts: readonly StrategyForecast[],
  raceById: ReadonlyMap<string, BoatRecord>,
  results: ResultHistory,
  asOf = "9999-01-01T00:00:00Z",
): ModelObservation[] {
  const featureCache = new Map<string, ReturnType<typeof extractB13V2Features>>();
  const out: ModelObservation[] = [];

  for (const f of forecasts) {
    const rawRace = raceById.get(f.raceId);
    if (!rawRace) continue;
    const cacheKey = `${f.raceId}|${f.at}`;
    let features = featureCache.get(cacheKey);
    const safe = stripFutureRaceData(rawRace, f.at);
    if (!features) {
      features = extractB13V2Features(safe, { preCutoffExhibitionOnly: true });
      featureCache.set(cacheKey, features);
    }
    const top1Boat = top1BoatFromPrediction(f.distribution, f.tickets);
    const conditions = extractModelRaceConditions(safe, features, { probability: f.probability, top1Boat });
    const res = resultAt(results.get(f.raceId) ?? [], asOf);
    const outcome = computeObservationOutcome(f, res);
    out.push({
      raceId: f.raceId,
      date: f.date,
      cutoff: f.cutoff,
      at: f.at,
      modelId: f.modelId,
      tickets: f.tickets,
      probability: f.probability,
      distribution: f.distribution,
      nativeAllowed: f.nativeAllowed,
      conditions,
      outcome,
    });
  }
  return out;
}

function summarizeGroup(
  records: readonly AptitudeResearchRecord[],
  outcomes: ReadonlyMap<string, NonNullable<ModelObservation["outcome"]>>,
): GroupPerformanceSummary {
  const settled = records.flatMap((r) => {
    const o = outcomes.get(`${r.modelId}|${r.raceId}`);
    return o ? [{ r, o }] : [];
  });
  const normal = settled.filter((x) => x.o.normal);
  const hits = normal.filter((x) => x.o.hit).length;
  const stake = settled.length * 200;
  const payout = settled.reduce((s, x) => s + x.o.payout, 0);
  const refund = settled.reduce((s, x) => s + x.o.refund, 0);
  const net = payout + refund - stake;
  const maxPayout = settled.reduce((m, x) => Math.max(m, x.o.payout), 0);
  const trimmedNet = net - maxPayout;
  const llRows = normal.filter((x) => x.o.logLoss !== null);

  // 日ブロック1000回の決定的ブートストラップ
  const byDay = new Map<string, { net: number; stake: number }>();
  for (const x of settled) {
    const cur = byDay.get(x.r.date) ?? { net: 0, stake: 0 };
    cur.net += x.o.net;
    cur.stake += 200;
    byDay.set(x.r.date, cur);
  }
  const days = [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([, v]) => v);
  const boot: number[] = [];
  if (days.length >= 2) {
    let seed = 20261205;
    for (let i = 0; i < 1000; i++) {
      let n = 0;
      let st = 0;
      for (let j = 0; j < days.length; j++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const d = days[Math.floor((seed / 0x1_0000_0000) * days.length)];
        n += d.net;
        st += d.stake;
      }
      boot.push(st > 0 ? 1 + n / st : 1);
    }
    boot.sort((a, b) => a - b);
  }

  return {
    count: records.length,
    settled: settled.length,
    normal: normal.length,
    hits,
    hitRate: normal.length ? hits / normal.length : null,
    hitRate95: wilsonInterval(hits, normal.length),
    stake,
    payout,
    refund,
    net,
    roi: stake > 0 ? (payout + refund) / stake : null,
    roiDayBootstrap95: boot.length ? [boot[24], boot[974]] : null,
    trimmedNet,
    trimmedRoi: stake > 0 ? (payout + refund - maxPayout) / stake : null,
    logLoss: llRows.length ? llRows.reduce((s, x) => s + x.o.logLoss!, 0) / llRows.length : null,
  };
}

/**
 * 適性判定そのものの妥当性（採用群 vs 見送り群の反実仮想比較、日ブロックペアbootstrap、5分位単調性）を算出する。
 */
export function evaluateSelectionValidity(
  modelId: string,
  policy: AptitudePolicy,
  records: readonly AptitudeResearchRecord[],
  outcomes: ReadonlyMap<string, NonNullable<ModelObservation["outcome"]>>,
): SelectionValidityReport {
  const adoptedRecs = records.filter((r) => r.policyDecisions[policy].buy);
  const skippedRecs = records.filter((r) => !r.policyDecisions[policy].buy);
  const unsuitableRecs = skippedRecs.filter((r) => r.verdict === "unsuitable");

  const adopted = summarizeGroup(adoptedRecs, outcomes);
  const skipped = summarizeGroup(skippedRecs, outcomes);
  const unsuitableSkipped = summarizeGroup(unsuitableRecs, outcomes);

  const roiLift = adopted.roi !== null && skipped.roi !== null ? adopted.roi - skipped.roi : null;
  const trimmedRoiLift =
    adopted.trimmedRoi !== null && skipped.trimmedRoi !== null ? adopted.trimmedRoi - skipped.trimmedRoi : null;
  const hitRateLift =
    adopted.hitRate !== null && skipped.hitRate !== null ? adopted.hitRate - skipped.hitRate : null;
  const logLossDiff =
    adopted.logLoss !== null && skipped.logLoss !== null ? adopted.logLoss - skipped.logLoss : null;

  // 日ブロック・ペアブートストラップ（同日の採用群と非採用群のROI差）
  const dates = [...new Set(records.map((r) => r.date))].sort();
  const dayStats = dates.map((d) => {
    let aNet = 0, aStake = 0, sNet = 0, sStake = 0;
    for (const r of records) {
      if (r.date !== d) continue;
      const o = outcomes.get(`${r.modelId}|${r.raceId}`);
      if (!o) continue;
      if (r.policyDecisions[policy].buy) {
        aNet += o.net;
        aStake += 200;
      } else {
        sNet += o.net;
        sStake += 200;
      }
    }
    return { aNet, aStake, sNet, sStake };
  });

  let roiLiftBootstrap95: [number, number] | null = null;
  if (dayStats.length >= 2 && adopted.settled > 0 && skipped.settled > 0) {
    let seed = 20261205;
    const diffs: number[] = [];
    for (let i = 0; i < 1000; i++) {
      let aNet = 0, aStake = 0, sNet = 0, sStake = 0;
      for (let j = 0; j < dayStats.length; j++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const d = dayStats[Math.floor((seed / 0x1_0000_0000) * dayStats.length)];
        aNet += d.aNet; aStake += d.aStake;
        sNet += d.sNet; sStake += d.sStake;
      }
      if (aStake > 0 && sStake > 0) {
        diffs.push(1 + aNet / aStake - (1 + sNet / sStake));
      }
    }
    if (diffs.length >= 200) {
      diffs.sort((a, b) => a - b);
      roiLiftBootstrap95 = [diffs[Math.floor(diffs.length * 0.025)], diffs[Math.floor(diffs.length * 0.975)]];
    }
  }

  // 適性スコア5分位別成績（単調性の検証）
  const settledAll = records
    .flatMap((r) => {
      const o = outcomes.get(`${r.modelId}|${r.raceId}`);
      return o ? [{ r, o }] : [];
    })
    .sort((a, b) => a.r.aptitudeScore - b.r.aptitudeScore || a.r.raceId.localeCompare(b.r.raceId));

  const scoreQuintiles: SelectionValidityReport["scoreQuintiles"] = [];
  if (settledAll.length >= 5) {
    for (let q = 0; q < 5; q++) {
      const start = Math.floor((settledAll.length * q) / 5);
      const end = Math.floor((settledAll.length * (q + 1)) / 5);
      const slice = settledAll.slice(start, end);
      if (slice.length === 0) continue;
      const normal = slice.filter((x) => x.o.normal);
      const hits = normal.filter((x) => x.o.hit).length;
      const stake = slice.length * 200;
      const payout = slice.reduce((s, x) => s + x.o.payout, 0);
      const refund = slice.reduce((s, x) => s + x.o.refund, 0);
      const maxPayout = slice.reduce((m, x) => Math.max(m, x.o.payout), 0);
      scoreQuintiles.push({
        quintile: q + 1,
        minScore: slice[0].r.aptitudeScore,
        maxScore: slice[slice.length - 1].r.aptitudeScore,
        settled: slice.length,
        hits,
        hitRate: normal.length ? hits / normal.length : null,
        roi: stake > 0 ? (payout + refund) / stake : null,
        trimmedRoi: stake > 0 ? (payout + refund - maxPayout) / stake : null,
        net: payout + refund - stake,
      });
    }
  }

  return {
    modelId,
    policy,
    adopted,
    skipped,
    unsuitableSkipped,
    roiLift,
    roiLiftBootstrap95,
    trimmedRoiLift,
    hitRateLift,
    logLossDiff,
    avoidedLossYen: skipped.net,
    scoreQuintiles,
  };
}

export interface AptitudeStrategyBacktestRow {
  strategyId: string;
  modelId: string;
  policy: AptitudePolicy;
  candidates: number;
  purchased: number;
  buyRate: number | null;
  bankroll: Omit<BankrollResult, "ledger">;
  validity: SelectionValidityReport;
  ledger: BankrollResult["ledger"];
}

export interface ControlComparisonRow {
  modelId: string;
  controlNoneRoi: number | null;
  controlNoneNet: number;
  controlExisting100Roi: number | null;
  controlExisting100Net: number;
  controlBestId: string;
  controlBestRoi: number | null;
  controlBestNet: number;
  aptitudeBestPolicy: AptitudePolicy;
  aptitudeBestRoi: number | null;
  aptitudeBestNet: number;
  aptitudeBestBuyRate: number | null;
  aptitudeBestRoiLift: number | null;
  aptitudeBestTrimmedNet: number;
}

export interface WalkForwardAptitudeResult {
  version: typeof APTITUDE_VERSION;
  evalFrom: string;
  evalTo: string;
  totalDates: number;
  totalRecords: number;
  records: AptitudeResearchRecord[];
  finalProfiles: Record<string, ModelAptitudeProfile>;
  aptitudeReports: AptitudeStrategyBacktestRow[];
  controlComparison: ControlComparisonRow[];
  controlStrategyCount: number;
}

/**
 * 全モデル対象の時系列ウォークフォワード適性検証を実行する。
 * - 各日 D では date < D かつ当日 00:00 JST 前に確定した結果のみからモデル別適性プロファイルを構築。
 * - 見送り対象も含め全予測と判定を AptitudeResearchRecord に記録。
 * - 既存156戦略を対照群として同一期間・同一資金制約（10万円・1R200円）で直接比較。
 */
export function runAptitudeWalkForward(
  forecasts: readonly StrategyForecast[],
  raceById: ReadonlyMap<string, BoatRecord>,
  results: ResultHistory,
  options: {
    from?: string;
    to?: string;
    config?: AptitudeConfig;
    initialBankroll?: number;
    progress?: (date: string, index: number, total: number) => void;
  } = {},
): WalkForwardAptitudeResult {
  const config = options.config ?? DEFAULT_APTITUDE_CONFIG;
  const initialBankroll = options.initialBankroll ?? 100_000;
  const modelSpecs = getStandardBenchmarkModels();
  const modelMeta = new Map(modelSpecs.map((m) => [m.id, m] as const));
  const modelIds = [...new Set(forecasts.map((f) => f.modelId))];

  const dates = [...new Set(forecasts.map((f) => f.date))].sort();
  const evalFrom = options.from ?? dates[0] ?? "9999-12-31";
  const evalTo = options.to ?? dates[dates.length - 1] ?? "0000-01-01";

  // 特徴量と条件タグは締切前情報だけなので事前に一括抽出（結果はまだ付与しない！）
  const preObsByDate = new Map<string, { forecast: StrategyForecast; conditions: ReturnType<typeof extractModelRaceConditions>; top1Boat: number | null }[]>();
  const featureCache = new Map<string, ReturnType<typeof extractB13V2Features>>();

  for (const f of forecasts) {
    const rawRace = raceById.get(f.raceId);
    if (!rawRace) continue;
    const cacheKey = `${f.raceId}|${f.at}`;
    const safe = stripFutureRaceData(rawRace, f.at);
    let features = featureCache.get(cacheKey);
    if (!features) {
      features = extractB13V2Features(safe, { preCutoffExhibitionOnly: true });
      featureCache.set(cacheKey, features);
    }
    const top1Boat = top1BoatFromPrediction(f.distribution, f.tickets);
    const conditions = extractModelRaceConditions(safe, features, { probability: f.probability, top1Boat });
    const list = preObsByDate.get(f.date) ?? [];
    list.push({ forecast: f, conditions, top1Boat });
    preObsByDate.set(f.date, list);
  }

  // 日次 expanding-window で適性プロファイルを更新しつつ、見送り含む全レコードを記録
  const pastForecastsByModel = new Map<string, { forecast: StrategyForecast; conditions: ReturnType<typeof extractModelRaceConditions> }[]>();
  const pastScoresByModel = new Map<string, number[]>();
  for (const id of modelIds) {
    pastForecastsByModel.set(id, []);
    pastScoresByModel.set(id, []);
  }

  const allRecords: AptitudeResearchRecord[] = [];
  const evalDates = dates.filter((d) => d <= evalTo);

  for (let di = 0; di < evalDates.length; di++) {
    const date = evalDates[di];
    const asOf = `${date}T00:00:00+09:00`;
    const dayItems = preObsByDate.get(date) ?? [];

    // 1. 当日開始前に確定した過去観測のみから各モデルの適性プロファイルを構築
    const dayProfiles = new Map<string, ModelAptitudeProfile>();
    for (const modelId of modelIds) {
      const past = pastForecastsByModel.get(modelId) ?? [];
      const obs: ModelObservation[] = past.map((p) => {
        const res = resultAt(results.get(p.forecast.raceId) ?? [], asOf);
        return {
          raceId: p.forecast.raceId,
          date: p.forecast.date,
          cutoff: p.forecast.cutoff,
          at: p.forecast.at,
          modelId,
          tickets: p.forecast.tickets,
          probability: p.forecast.probability,
          distribution: p.forecast.distribution,
          nativeAllowed: p.forecast.nativeAllowed,
          conditions: p.conditions,
          outcome: computeObservationOutcome(p.forecast, res),
        };
      });
      const meta = modelMeta.get(modelId);
      dayProfiles.set(
        modelId,
        buildModelAptitudeProfile(
          modelId,
          meta?.label ?? modelId,
          meta?.role ?? "unknown",
          date,
          obs,
          config,
          pastScoresByModel.get(modelId) ?? [],
        ),
      );
    }

    // 2. 当日の各レース×各モデルを独立判定（評価期間内なら記録、スコア履歴は全期間で蓄積）
    const dayScoresByModel = new Map<string, number[]>();
    for (const item of dayItems) {
      const f = item.forecast;
      const profile = dayProfiles.get(f.modelId)!;
      const pred: ModelPredictionSnapshot = {
        tickets: f.tickets,
        probability: f.probability,
        top1Boat: item.top1Boat,
        top5: f.distribution ? f.distribution.slice(0, 5) : [],
        nativeAllowed: f.nativeAllowed,
        distribution: f.distribution,
      };
      const evalRes = evaluateModelRaceAptitude(
        profile,
        { id: f.raceId, date: f.date, cutoff: f.cutoff },
        f.at,
        item.conditions,
        pred,
        "positive",
        config,
      );
      const policyDecisions = evaluateAllPolicies(
        evalRes.verdict,
        evalRes.aptitudeScore,
        pred,
        profile,
        config,
      );

      if (f.nativeAllowed && f.tickets.length > 0 && profile.trainingRaces >= config.minProfileSamples) {
        const arr = dayScoresByModel.get(f.modelId) ?? [];
        arr.push(evalRes.aptitudeScore);
        dayScoresByModel.set(f.modelId, arr);
      }

      if (date >= evalFrom && date <= evalTo) {
        allRecords.push({
          version: APTITUDE_VERSION,
          raceId: f.raceId,
          date: f.date,
          cutoff: f.cutoff,
          at: f.at,
          modelId: f.modelId,
          verdict: evalRes.verdict,
          aptitudeScore: evalRes.aptitudeScore,
          expectedCappedRoi: evalRes.expectedCappedRoi,
          confidence: evalRes.confidence,
          summaryReason: evalRes.summaryReason,
          matchedStrengthKeys: evalRes.matchedStrengths.map((s) => s.key),
          matchedWeaknessKeys: evalRes.matchedWeaknesses.map((w) => w.key),
          conditionKeys: item.conditions.map((c) => c.key),
          tickets: f.tickets,
          probability: f.probability,
          top1Boat: item.top1Boat,
          top5: f.distribution ? f.distribution.slice(0, 5) : [],
          nativeAllowed: f.nativeAllowed,
          policyDecisions,
        });
      }
    }

    // 3. 翌日以降の学習履歴へ追加
    for (const item of dayItems) {
      pastForecastsByModel.get(item.forecast.modelId)!.push({
        forecast: item.forecast,
        conditions: item.conditions,
      });
    }
    for (const [mId, scs] of dayScoresByModel.entries()) {
      pastScoresByModel.get(mId)!.push(...scs);
    }

    options.progress?.(date, di + 1, evalDates.length);
  }

  // 最終時点の全観測から最終プロファイルも生成（任意レース検査・前向きロック用）
  const finalProfiles: Record<string, ModelAptitudeProfile> = {};
  for (const modelId of modelIds) {
    const past = pastForecastsByModel.get(modelId) ?? [];
    const obs: ModelObservation[] = past.map((p) => {
      const res = resultAt(results.get(p.forecast.raceId) ?? []);
      return {
        raceId: p.forecast.raceId,
        date: p.forecast.date,
        cutoff: p.forecast.cutoff,
        at: p.forecast.at,
        modelId,
        tickets: p.forecast.tickets,
        probability: p.forecast.probability,
        distribution: p.forecast.distribution,
        nativeAllowed: p.forecast.nativeAllowed,
        conditions: p.conditions,
        outcome: computeObservationOutcome(p.forecast, res),
      };
    });
    const meta = modelMeta.get(modelId);
    finalProfiles[modelId] = buildModelAptitudeProfile(
      modelId,
      meta?.label ?? modelId,
      meta?.role ?? "unknown",
      evalTo,
      obs,
      config,
      pastScoresByModel.get(modelId) ?? [],
    );
  }

  // 最終確定結果マップ（事後採点用）
  const finalOutcomes = new Map<string, NonNullable<ModelObservation["outcome"]>>();
  for (const f of forecasts) {
    if (f.date < evalFrom || f.date > evalTo) continue;
    const res = resultAt(results.get(f.raceId) ?? []);
    const oc = computeObservationOutcome(f, res);
    if (oc) finalOutcomes.set(`${f.modelId}|${f.raceId}`, oc);
  }

  // 各モデル × 各適性ポリシーの資金リプレイ & 適性判定妥当性検証
  const aptitudeReports: AptitudeStrategyBacktestRow[] = [];
  for (const modelId of modelIds) {
    const modelRecs = allRecords
      .filter((r) => r.modelId === modelId)
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.raceId.localeCompare(b.raceId));

    for (const policy of APTITUDE_POLICIES) {
      const planned = modelRecs.filter((r) => r.policyDecisions[policy].buy);
      const bets: BankrollBet[] = planned.map((r) => ({
        raceId: r.raceId,
        boughtAt: r.at,
        tickets: r.tickets,
        stakePerTicket: 200 / r.tickets.length,
        results: (results.get(r.raceId) ?? []).filter((res) => Date.parse(res.evidence.fetchedAt) > Date.parse(r.at)),
      }));
      const bankrollFull = simulateBoatBankroll(bets, initialBankroll);
      const { ledger, ...bankroll } = bankrollFull;
      const validity = evaluateSelectionValidity(modelId, policy, modelRecs, finalOutcomes);
      aptitudeReports.push({
        strategyId: `${modelId}/aptitude/${policy}`,
        modelId,
        policy,
        candidates: modelRecs.length,
        purchased: bankroll.purchased,
        buyRate: modelRecs.length ? bankroll.purchased / modelRecs.length : null,
        bankroll,
        validity,
        ledger,
      });
    }
  }

  // 既存156戦略を対照群として同一期間・同一結果履歴で評価
  const controlSpecs = strategySpecs(modelIds);
  const controlEval = evaluateStrategies(forecasts, results, controlSpecs, { from: evalFrom, to: evalTo });
  const controlComparison: ControlComparisonRow[] = modelIds.map((modelId) => {
    const ctrl = controlEval.reports.filter((r) => r.spec.modelId === modelId);
    const none = ctrl.find((r) => r.spec.selection === "none" && r.spec.targetRate === 100);
    const ex100 = ctrl.find((r) => r.spec.selection === "existing" && r.spec.targetRate === 100);
    const ctrlBest = [...ctrl].sort((a, b) => (b.performance.roi ?? -1) - (a.performance.roi ?? -1))[0];
    const aptRows = aptitudeReports.filter((r) => r.modelId === modelId);
    const aptBest = [...aptRows].sort((a, b) => (b.validity.adopted.roi ?? -1) - (a.validity.adopted.roi ?? -1))[0];
    return {
      modelId,
      controlNoneRoi: none?.performance.roi ?? null,
      controlNoneNet: none?.bankroll.net ?? 0,
      controlExisting100Roi: ex100?.performance.roi ?? null,
      controlExisting100Net: ex100?.bankroll.net ?? 0,
      controlBestId: ctrlBest?.spec.id ?? "—",
      controlBestRoi: ctrlBest?.performance.roi ?? null,
      controlBestNet: ctrlBest?.bankroll.net ?? 0,
      aptitudeBestPolicy: aptBest.policy,
      aptitudeBestRoi: aptBest.validity.adopted.roi,
      aptitudeBestNet: aptBest.bankroll.net,
      aptitudeBestBuyRate: aptBest.buyRate,
      aptitudeBestRoiLift: aptBest.validity.roiLift,
      aptitudeBestTrimmedNet: aptBest.validity.adopted.trimmedNet,
    };
  });

  return {
    version: APTITUDE_VERSION,
    evalFrom,
    evalTo,
    totalDates: evalDates.filter((d) => d >= evalFrom).length,
    totalRecords: allRecords.length,
    records: allRecords,
    finalProfiles,
    aptitudeReports,
    controlComparison,
    controlStrategyCount: controlSpecs.length,
  };
}
