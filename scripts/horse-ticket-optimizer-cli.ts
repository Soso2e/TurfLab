// Horse Ticket Optimizer — 実運用予測(exchange) & 比較レポート生成CLI
// 読み取り専用で %LOCALAPPDATA%\TurfLab\local-predictions\exchange を参照し、
// オッズ・人気を一切使わず同一事前予測上で7戦略×1〜12点・3頭同時確率・見送り条件を評価する。
//
// 使い方:
//   npx tsx scripts/horse-ticket-optimizer-cli.ts [--exchange-dir <path>] [--out-json <path>] [--out-md <path>]

import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_JOINT_MODELS,
  JOINT_MODEL_IDS,
  JOINT_MODEL_LABELS,
  SAFETY_FLAGS,
  STRATEGY_IDS,
  STRATEGY_LABELS,
  TICKET_OPTIMIZER_VERSION,
  TRIO_PAYOUT_EXCLUSION_THRESHOLD_YEN,
  classifyRaceExclusion,
  diagnoseRaceSelection,
  estimateTrioProbabilities,
  evaluateStrategyResults,
  selectTrioTickets,
  trioKey,
  type JointModelId,
  type OptimizerCalibrationRow,
  type OptimizerHorse,
  type OptimizerRaceMeta,
  type OptimizerSnapshot,
  type OptimizerSnapshotStrategyRow,
  type SettledRaceOutcome,
  type TicketStrategyId,
} from "../packages/shared/src/horse-ticket-optimizer";
import { scoreWeights } from "../packages/shared/src/scoring";

interface ExchangeRaceCase {
  meta: OptimizerRaceMeta;
  horses: OptimizerHorse[];
  outcome: SettledRaceOutcome;
  bucket: "design_case" | "final_race" | "high_payout_outlier" | "normal";
}

function getArg(flag: string, fallback: string): string {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  return fallback;
}

function walkJsonFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...walkJsonFiles(full));
    else if (entry.name.endsWith(".json")) results.push(full);
  }
  return results.sort();
}

function computeSixFactorScore(components: Record<string, unknown>): number {
  let weighted = 0;
  for (const [key, weight] of Object.entries(scoreWeights)) {
    const raw = Number(components[key] ?? 50);
    const val = Number.isFinite(raw) ? Math.max(0, Math.min(100, raw)) : 50;
    weighted += Math.round(val * 100) * weight;
  }
  return Math.round(weighted / 100) / 100;
}

function loadExchangeCases(exchangeDir: string): {
  cases: ExchangeRaceCase[];
  excludedDesignCases: string[];
} {
  const resultFiles = walkJsonFiles(path.join(exchangeDir, "results"));
  const payoutByRace = new Map<
    string,
    { trioPayout: number | null; trioSelections: number[] | null }
  >();

  for (const file of resultFiles) {
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf-8"));
      const rid = String(data?.result?.race_id ?? data?.race_id ?? "");
      if (!rid) continue;
      const payouts = Array.isArray(data?.payouts) ? data.payouts : [];
      const trio = payouts.find(
        (p: Record<string, unknown>) => p?.ticket_type === "trio",
      );
      if (!trio) continue;
      const payVal = Number(trio.payout_per_100_yen);
      const sels = Array.isArray(trio.selections_json)
        ? trio.selections_json.map(Number)
        : null;
      payoutByRace.set(rid, {
        trioPayout: Number.isFinite(payVal) && payVal > 0 ? payVal : null,
        trioSelections: sels && sels.length === 3 ? sels : null,
      });
    } catch {
      continue;
    }
  }

  // catalog / race metadata for race_name / track / race_no (optional)
  const raceInfoById = new Map<
    string,
    { track?: string; race_no?: number; race_name?: string; is_final_race?: boolean }
  >();
  for (const file of walkJsonFiles(path.join(exchangeDir, "catalog"))) {
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf-8"));
      const races = Array.isArray(data?.races)
        ? data.races
        : data?.race
          ? [data.race]
          : [];
      for (const r of races) {
        const rid = String(r?.race_id ?? "");
        if (!rid) continue;
        const name = String(r?.name ?? r?.race_name ?? "");
        const raceNo = Number(r?.race_number ?? r?.race_no);
        raceInfoById.set(rid, {
          track: typeof r?.track === "string" ? r.track : undefined,
          race_no: Number.isInteger(raceNo) ? raceNo : undefined,
          race_name: name || undefined,
          is_final_race:
            r?.is_final_race === true || /ファイナル|最終/.test(name),
        });
      }
    } catch {
      continue;
    }
  }

  const outcomeFiles = walkJsonFiles(path.join(exchangeDir, "outcomes"));
  const chosenOutcome = new Map<string, Record<string, unknown>>();
  for (const file of outcomeFiles) {
    try {
      const d = JSON.parse(fs.readFileSync(file, "utf-8"));
      const rid = String(d?.race_id ?? "");
      if (!rid) continue;
      const evals = Array.isArray(d?.evaluations) ? d.evaluations : [];
      if (evals.length < 3) continue;
      const prev = chosenOutcome.get(rid);
      // final を優先、同格ならsaved_atが新しいもの（ただし発走前予測のみ）
      if (!prev) {
        chosenOutcome.set(rid, d);
      } else if (
        prev.prediction_status !== "final" &&
        d.prediction_status === "final"
      ) {
        chosenOutcome.set(rid, d);
      } else if (
        prev.prediction_status === d.prediction_status &&
        String(d.saved_at ?? "") > String(prev.saved_at ?? "")
      ) {
        chosenOutcome.set(rid, d);
      }
    } catch {
      continue;
    }
  }

  const cases: ExchangeRaceCase[] = [];
  const excludedDesignCases: string[] = [];

  for (const [rid, d] of chosenOutcome.entries()) {
    const actualTop3 = Array.isArray(d.actual_top3)
      ? d.actual_top3.map(Number).filter((n: number) => Number.isInteger(n) && n >= 1)
      : [];
    if (actualTop3.length !== 3 || new Set(actualTop3).size !== 3) continue;

    const evals = Array.isArray(d.evaluations) ? d.evaluations : [];
    const horses: OptimizerHorse[] = [];
    for (const ev of evals) {
      const hn = Number(ev?.horse_number);
      const comp = (ev?.components ?? {}) as Record<string, unknown>;
      if (!Number.isInteger(hn) || hn < 1) continue;
      horses.push({
        horse_number: hn,
        score: computeSixFactorScore(comp),
        components: {
          ability: Number(comp.ability ?? 50),
          course: Number(comp.course ?? 50),
          pace: Number(comp.pace ?? 50),
          going: Number(comp.going ?? 50),
          draw_weight: Number(comp.draw_weight ?? 50),
          horse_jockey_course: Number(comp.horse_jockey_course ?? 50),
        },
        running_style: "unknown",
      });
    }
    if (horses.length < 4) continue;

    const sorted = [...horses].sort(
      (a, b) => b.score - a.score || a.horse_number - b.horse_number,
    );
    const info = raceInfoById.get(rid) ?? {};
    const pay = payoutByRace.get(rid);
    const meta: OptimizerRaceMeta = {
      race_id: rid,
      date_jst: String(d.race_date_jst ?? "unknown"),
      track: info.track ?? null,
      race_no: info.race_no ?? null,
      race_name: info.race_name ?? null,
      is_final_race: info.is_final_race ?? false,
    };
    const trioPayout = pay?.trioPayout ?? null;
    const bucket = classifyRaceExclusion(meta, trioPayout);
    if (bucket === "design_case") {
      excludedDesignCases.push(`${meta.date_jst}|${meta.track ?? ""}|${meta.race_no ?? ""}|${rid}`);
      continue;
    }

    cases.push({
      meta,
      horses: sorted,
      outcome: {
        race: meta,
        actual_top3: actualTop3,
        trio_payout_per_100_yen: trioPayout,
        predicted_axis: sorted[0].horse_number,
      },
      bucket,
    });
  }

  cases.sort(
    (a, b) =>
      a.meta.date_jst.localeCompare(b.meta.date_jst) ||
      a.meta.race_id.localeCompare(b.meta.race_id),
  );
  return { cases, excludedDesignCases };
}

function evaluateCalibration(
  cases: ExchangeRaceCase[],
  modelId: JointModelId,
): OptimizerCalibrationRow {
  const cfg = DEFAULT_JOINT_MODELS[modelId];
  let logLossSum = 0;
  let brierSum = 0;
  let brierN = 0;
  let top1Hits = 0;
  let top3Exact = 0;
  let top1ProbSum = 0;

  for (const c of cases) {
    const est = estimateTrioProbabilities(c.horses, cfg);
    const actualKey = trioKey(c.outcome.actual_top3);
    const actualTrioProb = est.trios.find((t) => t.key === actualKey)?.probability ?? 1e-6;
    logLossSum += -Math.log(Math.max(1e-6, actualTrioProb));

    const actualSet = new Set(c.outcome.actual_top3);
    for (const h of c.horses) {
      const p = est.top3.get(h.horse_number) ?? 0;
      const y = actualSet.has(h.horse_number) ? 1 : 0;
      brierSum += (p - y) ** 2;
      brierN += 1;
    }

    const axis = c.horses[0].horse_number;
    if (actualSet.has(axis)) top1Hits += 1;
    top1ProbSum += est.top3.get(axis) ?? 0;
    const predTop3Key = trioKey(c.horses.slice(0, 3).map((h) => h.horse_number));
    if (predTop3Key === actualKey) top3Exact += 1;
  }

  const n = cases.length || 1;
  return {
    model_id: modelId,
    label: JOINT_MODEL_LABELS[modelId],
    dataset: "exchange_actual",
    races: cases.length,
    trio_log_loss: Math.round((logLossSum / n) * 10000) / 10000,
    top3_brier: Math.round((brierSum / (brierN || 1)) * 10000) / 10000,
    top1_hit_rate: Math.round((top1Hits / n) * 10000) / 10000,
    top3_exact_rate: Math.round((top3Exact / n) * 10000) / 10000,
    mean_top1_prob: Math.round((top1ProbSum / n) * 10000) / 10000,
  };
}

function main() {
  const defaultExchange = path.join(
    process.env.LOCALAPPDATA ?? "",
    "TurfLab",
    "local-predictions",
    "exchange",
  );
  const exchangeDir = getArg("--exchange-dir", defaultExchange);
  const outJson = getArg(
    "--out-json",
    path.join("apps", "web", "src", "data", "horse-ticket-optimizer-snapshot.json"),
  );
  const outMd = getArg(
    "--out-md",
    path.join("docs", "experiments", "horse-ticket-optimizer-report.md"),
  );

  const { cases, excludedDesignCases } = loadExchangeCases(exchangeDir);
  const normalCases = cases.filter((c) => c.bucket === "normal");
  const finalCases = cases.filter((c) => c.bucket === "final_race");
  const highPayoutCases = cases.filter((c) => c.bucket === "high_payout_outlier");
  const evalCases = normalCases.length >= 10 ? normalCases : cases;

  const dates = cases.map((c) => c.meta.date_jst).sort();
  const dateRange: [string, string] | null = dates.length
    ? [dates[0], dates[dates.length - 1]]
    : null;

  // Baseline: axis1, 6 tickets, harville
  const baselineEntries = evalCases.map((c) => ({
    outcome: c.outcome,
    selection: selectTrioTickets(c.horses, "axis1", 6, DEFAULT_JOINT_MODELS.harville),
  }));
  const baselineMetrics = evaluateStrategyResults(baselineEntries, {
    strategy: "axis1",
    model_id: "harville",
    target_tickets: 6,
  });

  const ticketCounts = [1, 2, 3, 4, 6, 8, 10, 12];
  const strategyRows: OptimizerSnapshotStrategyRow[] = [];

  for (const strategy of STRATEGY_IDS) {
    for (const k of ticketCounts) {
      const entries = evalCases.map((c) => ({
        outcome: c.outcome,
        selection: selectTrioTickets(c.horses, strategy, k, DEFAULT_JOINT_MODELS.harville),
      }));
      const m = evaluateStrategyResults(entries, {
        strategy,
        model_id: "harville",
        target_tickets: k,
      });
      strategyRows.push({
        strategy,
        label: STRATEGY_LABELS[strategy],
        tickets: k,
        model_id: "harville",
        dataset: "exchange_actual",
        total_races: m.total_races,
        played_races: m.played_races,
        coverage_rate: m.coverage_rate,
        hit_count: m.hit_count,
        hit_rate: m.hit_rate,
        avg_tickets: m.avg_tickets,
        total_stake_yen: m.total_stake_yen,
        total_payout_yen: m.total_payout_yen,
        roi: m.roi,
        roi_excl_top1: m.roi_excl_top1,
        top1_payout_share: m.top1_payout_share,
        max_drawdown_yen: m.max_drawdown_yen,
        max_losing_streak: m.max_losing_streak,
        delta_hit_rate_vs_baseline:
          Math.round((m.hit_rate - baselineMetrics.hit_rate) * 10000) / 10000,
        delta_roi_vs_baseline:
          m.roi !== null && baselineMetrics.roi !== null
            ? Math.round((m.roi - baselineMetrics.roi) * 100) / 100
            : null,
      });
    }
  }

  // Calibration across joint models
  const calibration: OptimizerCalibrationRow[] = JOINT_MODEL_IDS.map((mid) =>
    evaluateCalibration(evalCases, mid),
  );

  // Skip / adaptive ticket count rules (strictly odds-free)
  const skipRuleSpecs: Array<{
    rule_id: string;
    label: string;
    pick: (c: ExchangeRaceCase) => ReturnType<typeof selectTrioTickets> | null;
  }> = [
    {
      rule_id: "baseline_all_6",
      label: "基準: 全レース 1軸6点",
      pick: (c) => selectTrioTickets(c.horses, "axis1", 6, DEFAULT_JOINT_MODELS.harville),
    },
    {
      rule_id: "adaptive_band",
      label: "適応点数（自信度別 3/6/9点・見送りあり）",
      pick: (c) => {
        const diag = diagnoseRaceSelection(c.horses);
        if (diag.skip_recommended) return null;
        return selectTrioTickets(
          c.horses,
          "combo_prob",
          diag.recommended_max_tickets,
          DEFAULT_JOINT_MODELS.henery_discount,
        );
      },
    },
    {
      rule_id: "focus_gap_ge_3",
      label: "首位差3.0以上のみ 本線3点",
      pick: (c) => {
        const diag = diagnoseRaceSelection(c.horses);
        if (diag.gap_1_2 < 3.0) return null;
        return selectTrioTickets(c.horses, "core_focus", 3, DEFAULT_JOINT_MODELS.harville);
      },
    },
    {
      rule_id: "high_axis_top3_6pt",
      label: "軸3着内推定50%以上のみ 1軸6点",
      pick: (c) => {
        const diag = diagnoseRaceSelection(c.horses);
        if (diag.axis_top3_prob < 0.5) return null;
        return selectTrioTickets(c.horses, "axis1", 6, DEFAULT_JOINT_MODELS.harville);
      },
    },
    {
      rule_id: "agreement_only_6pt",
      label: "モデル上位一致度0.8以上のみ 組合せ確率順6点",
      pick: (c) => {
        const diag = diagnoseRaceSelection(c.horses);
        if (diag.model_agreement < 0.8) return null;
        return selectTrioTickets(
          c.horses,
          "combo_prob",
          6,
          DEFAULT_JOINT_MODELS.henery_discount,
        );
      },
    },
  ];

  const skipRules = skipRuleSpecs.map((spec) => {
    const m = evaluateStrategyResults(
      evalCases.map((c) => ({ outcome: c.outcome, selection: spec.pick(c) })),
      { strategy: "combo_prob", model_id: "harville", target_tickets: 6 },
    );
    return {
      rule_id: spec.rule_id,
      label: spec.label,
      played_races: m.played_races,
      total_races: m.total_races,
      coverage_rate: m.coverage_rate,
      hit_rate: m.hit_rate,
      roi: m.roi,
      avg_tickets: m.avg_tickets,
    };
  });

  // Findings (honest, data-driven)
  const bestAt6 = [...strategyRows]
    .filter((r) => r.tickets === 6)
    .sort((a, b) => (b.roi ?? -1) - (a.roi ?? -1))[0];
  const bestAt3 = [...strategyRows]
    .filter((r) => r.tickets === 3)
    .sort((a, b) => (b.roi ?? -1) - (a.roi ?? -1))[0];
  const bestCal = [...calibration].sort((a, b) => a.trio_log_loss - b.trio_log_loss)[0];

  const findings: string[] = [
    `実運用6項目予測（${dateRange ? `${dateRange[0]}〜${dateRange[1]}` : "期間不明"}）の通常母集団 ${evalCases.length}R で比較（ファイナル別枠 ${finalCases.length}R・払戻${TRIO_PAYOUT_EXCLUSION_THRESHOLD_YEN.toLocaleString()}円超外れ値 ${highPayoutCases.length}R）。`,
    `基準「1軸6点」は的中率 ${(baselineMetrics.hit_rate * 100).toFixed(1)}%（${baselineMetrics.hit_count}/${baselineMetrics.played_races}）、回収率 ${baselineMetrics.roi ?? "—"}%、最高配当1件除外後ROI ${baselineMetrics.roi_excl_top1 ?? "—"}%。`,
    bestAt6
      ? `同点数6点比較の最高回収率は「${bestAt6.label}」${bestAt6.roi ?? "—"}%（的中率 ${(bestAt6.hit_rate * 100).toFixed(1)}%、基準差 ${bestAt6.delta_roi_vs_baseline ?? "—"}pt）。`
      : "6点比較の集計データなし。",
    bestAt3
      ? `少点数3点比較の最高回収率は「${bestAt3.label}」${bestAt3.roi ?? "—"}%（的中率 ${(bestAt3.hit_rate * 100).toFixed(1)}%、基準6点比 ${(bestAt3.delta_hit_rate_vs_baseline * 100).toFixed(1)}pt）。`
      : "3点比較の集計データなし。",
    bestCal
      ? `3頭同時確率の対数損失最良は「${bestCal.label}」（${bestCal.trio_log_loss}）。`
      : "確率較正データなし。",
    "本集計は標本数が限られるため統計的な優位性は断定しない。モデル重みの変更は行わない。",
  ];

  // Time-series split (first half vs second half) for baseline 6pt vs combo_prob 6pt vs combo_prob 3pt
  const mid = Math.floor(evalCases.length / 2);
  const firstHalf = evalCases.slice(0, mid);
  const secondHalf = evalCases.slice(mid);
  const splitEval = (subset: ExchangeRaceCase[], strat: TicketStrategyId, k: number) =>
    evaluateStrategyResults(
      subset.map((c) => ({
        outcome: c.outcome,
        selection: selectTrioTickets(c.horses, strat, k, DEFAULT_JOINT_MODELS.harville),
      })),
      { strategy: strat, model_id: "harville", target_tickets: k },
    );

  const snapshot: OptimizerSnapshot = {
    version: TICKET_OPTIMIZER_VERSION,
    generated_at: new Date().toISOString(),
    safety: SAFETY_FLAGS,
    exclusions: {
      arima_2026_12_27_excluded: true,
      saga_6r_2026_12_27_excluded: true,
      excluded_design_cases: excludedDesignCases,
      final_races_separated: finalCases.length,
      high_payout_outliers_separated: highPayoutCases.length,
    },
    datasets: {
      exchange_actual: {
        races_total: cases.length,
        races_normal: normalCases.length,
        races_final: finalCases.length,
        races_high_payout: highPayoutCases.length,
        date_range: dateRange,
        has_trio_payouts: evalCases.some((c) => c.outcome.trio_payout_per_100_yen !== null),
      },
    },
    baseline: {
      strategy: "axis1",
      tickets: 6,
      model_id: "harville",
      note: "既存6点方式（1頭軸流し・6点・Harville確率順）を同一対象レース・同一予測で基準比較",
    },
    strategies: strategyRows,
    calibration,
    skip_rules: skipRules,
    findings,
  };

  fs.mkdirSync(path.dirname(outJson), { recursive: true });
  fs.writeFileSync(outJson, JSON.stringify(snapshot, null, 2), "utf-8");

  // Markdown report
  const fmtPct = (v: number | null) => (v === null ? "—" : `${(v * 100).toFixed(1)}%`);
  const fmtRoi = (v: number | null) => (v === null ? "—" : `${v.toFixed(1)}%`);

  const lines: string[] = [
    "# Horse Ticket Optimizer — 買い目選択最適化・比較レポート",
    "",
    `- バージョン: \`${TICKET_OPTIMIZER_VERSION}\``,
    `- 生成時刻: \`${snapshot.generated_at}\``,
    `- データ期間: ${dateRange ? `${dateRange[0]} 〜 ${dateRange[1]}` : "不明"}`,
    `- 対象母集団（通常）: **${evalCases.length}R**（全体 ${cases.length}R ／ ファイナル別枠 ${finalCases.length}R ／ 三連複11,000円超外れ値 ${highPayoutCases.length}R）`,
    `- 既知事例除外: 有馬記念（2026-12-27）・佐賀6R（2026-12-27）を独立検証から除外（該当件数: ${excludedDesignCases.length}）`,
    `- 厳守事項: オッズ・人気不使用（\`uses_odds: false\`）／払戻は事後評価のみ／実資金購入なし（\`real_money: false\`）／増額・マーチンゲールなし／モデル重み自動変更なし（\`auto_weight_update: false\`）`,
    "",
    "## 1. 主要な所見（正直な評価）",
    "",
    ...findings.map((f) => `- ${f}`),
    "",
    "## 2. 3頭同時確率モデルの校正比較",
    "",
    "| モデル | 対象R | Trio対数損失 ↓ | Top3 Brier ↓ | 軸馬3着内率 | 上位3頭完全的中率 | 軸馬推定平均確率 |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...calibration.map(
      (c) =>
        `| ${c.label} | ${c.races} | ${c.trio_log_loss.toFixed(4)} | ${c.top3_brier.toFixed(4)} | ${fmtPct(c.top1_hit_rate)} | ${fmtPct(c.top3_exact_rate)} | ${fmtPct(c.mean_top1_prob)} |`,
    ),
    "",
    "## 3. 同一予測固定・戦略×点数比較（基準: 1軸流し6点）",
    "",
    "| 戦略 | 点数 | 的中数/対象R | 的中率 | 基準差(的中) | 回収率 | 最高配当除外ROI | 最高配当依存率 | 最大DD | 最大連敗 |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...strategyRows
      .filter((r) => [1, 3, 4, 6, 10, 12].includes(r.tickets))
      .map(
        (r) =>
          `| ${r.label} | ${r.tickets} | ${r.hit_count}/${r.played_races} | ${fmtPct(r.hit_rate)} | ${(r.delta_hit_rate_vs_baseline * 100 >= 0 ? "+" : "")}${(r.delta_hit_rate_vs_baseline * 100).toFixed(1)}pt | ${fmtRoi(r.roi)} | ${fmtRoi(r.roi_excl_top1)} | ${fmtPct(r.top1_payout_share)} | ¥${(r.max_drawdown_yen ?? 0).toLocaleString()} | ${r.max_losing_streak} |`,
      ),
    "",
    "## 4. 時系列分割（前半 / 後半）での安定性確認",
    "",
    "| 戦略 | 前半R | 前半的中率 | 前半ROI | 後半R | 後半的中率 | 後半ROI |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...(
      [
        ["1軸流し", "axis1", 6],
        ["組合せ確率順", "combo_prob", 6],
        ["組合せ確率順", "combo_prob", 3],
        ["本線集中", "core_focus", 3],
        ["2軸流し", "axis2", 3],
        ["BOX", "box", 4],
      ] as Array<[string, TicketStrategyId, number]>
    ).map(([label, strat, k]) => {
      const a = splitEval(firstHalf, strat, k);
      const b = splitEval(secondHalf, strat, k);
      return `| ${label} ${k}点 | ${a.played_races} | ${fmtPct(a.hit_rate)} | ${fmtRoi(a.roi)} | ${b.played_races} | ${fmtPct(b.hit_rate)} | ${fmtRoi(b.roi)} |`;
    }),
    "",
    "## 5. 必要点数・見送り条件（オッズ不使用）",
    "",
    "| ルール | 購入R/全R | 購入対象率 | 平均点数 | 的中率 | 回収率 |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    ...skipRules.map(
      (s) =>
        `| ${s.label} | ${s.played_races}/${s.total_races} | ${fmtPct(s.coverage_rate)} | ${s.avg_tickets.toFixed(2)} | ${fmtPct(s.hit_rate)} | ${fmtRoi(s.roi)} |`,
    ),
    "",
    "## 6. 軸飛びレースの別集計と外れ値",
    "",
    `- 基準「1軸6点」での軸馬3着内レース: ${baselineMetrics.axis_hit_races}R ／ 軸飛び（4着以下）: ${baselineMetrics.axis_fail_races}R`,
    `- 軸飛び時の的中率（1軸6点）: ${fmtPct(baselineMetrics.axis_fail_hit_rate)}（構造上0%）`,
    `- 参考: 高配当外れ値（11,000円超）別枠: ${highPayoutCases.length}R ／ ファイナル別枠: ${finalCases.length}R`,
    "",
    "## 7. 注意事項・今後の検証課題",
    "",
    "- `exchange` の実運用予測データには脚質（逃げ/先行/差し/追込）の構造化ラベルが欠測しているため、`pace_correlated` モデルでは脚質不明馬に相関補正を適用せず Henery/Stern 割引相当として動作する。",
    "- 実払戻付きの通常母集団が約60R規模であり、単発高配当や短期の揺らぎの影響が大きい。**改善や優位性を断定せず**、今後の未使用レース（30R以上、可能なら数百R）で前向きに再検証する。",
    "- 既存モデルの重み変更や本番自動購入への接続は行わない。",
    "",
  ];

  fs.mkdirSync(path.dirname(outMd), { recursive: true });
  fs.writeFileSync(outMd, lines.join("\n"), "utf-8");

  console.log(
    JSON.stringify(
      {
        ok: true,
        races_total: cases.length,
        races_normal: normalCases.length,
        races_final: finalCases.length,
        races_high_payout: highPayoutCases.length,
        excluded_design_cases: excludedDesignCases.length,
        outJson,
        outMd,
      },
      null,
      2,
    ),
  );
}

main();
