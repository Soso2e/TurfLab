/**
 * モデル固有レース適性判定システム CLI（研究・仮想運用専用）。
 * 既存の本番購入設定・DB・残高・156戦略前向きプロトコルには一切触れない。
 *
 * サブコマンド:
 *   discover       全過去レースから各モデルの得意/苦手条件を網羅発見（時系列分割の再現率検証付き）
 *   backtest       時系列ウォークフォワード検証＋反実仮想検証＋既存156戦略対照群比較
 *   synergy        モデル間補完性・適性重複・予想一致精度・全見送り特徴の研究＋組み合わせ仮想戦略比較
 *   inspect        任意レース入力（--race-id または --race-json）に対する全モデル適性判定・予想比較
 *   lock           未使用データ前向き検証プロトコルの固定
 *   capture        締切前レースの全モデル予測＋適性判定（見送り含む）の不変記録
 *   forward-report 前向き記録の公式精算・適性判定妥当性検証・組み合わせ戦略評価・対照群比較
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { BoatRecord, BoatResult } from "../packages/shared/src/boatrace";
import { topThree } from "../packages/shared/src/boatrace-b13";
import { extractB13V2Features } from "../packages/shared/src/boatrace-b13-v2";
import { getStandardBenchmarkModels, type BenchmarkTrainingSample } from "../packages/shared/src/boatrace-model-benchmark";
import { mergeBoatArchives, type BoatArchiveInput } from "../packages/shared/src/boatrace-research";
import type { StrategyForecast } from "../packages/shared/src/boatrace-strategy";
import { buildStrategyForecasts, resultAt } from "../packages/shared/src/boatrace-strategy-research";
import {
  APTITUDE_POLICIES,
  APTITUDE_VERSION,
  DEFAULT_APTITUDE_CONFIG,
  ENSEMBLE_POLICIES,
  analyzeCrossModelSynergy,
  buildModelAptitudeProfile,
  buildObservationsFromForecasts,
  computeObservationOutcome,
  evaluateAllPolicies,
  evaluateDiscoveryPersistence,
  evaluateEnsembleStrategies,
  evaluateSelectionValidity,
  formatInspectionMarkdown,
  inspectRaceAcrossModels,
  runAptitudeWalkForward,
  stripFutureRaceData,
  top1BoatFromPrediction,
  type AptitudePolicy,
  type AptitudeResearchRecord,
  type CrossModelSynergyReport,
  type EnsembleEvaluationResult,
  type ModelAptitudeProfile,
  type ModelPredictionSnapshot,
} from "../packages/shared/src/aptitude";
import { simulateBoatBankroll, type BankrollBet } from "../packages/shared/src/boatrace-bankroll";
import { loadStrategyDataset, readResearchRows, writeResearchRows } from "./boatrace-strategy-research";

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const jsonStr = (v: unknown) => JSON.stringify(v, null, 2) + "\n";
const pct = (v: number | null, d = 1) => (v === null ? "—" : `${(v * 100).toFixed(d)}%`);
const signedPt = (v: number | null) => (v === null ? "—" : `${v >= 0 ? "+" : ""}${(v * 100).toFixed(1)}pt`);

function immutableWrite(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, jsonStr(value), { flag: "wx" });
}

function aptitudeCodeHash(): string {
  const files = [
    "scripts/boatrace-model-aptitude.ts",
    ...readdirSync("packages/shared/src/aptitude")
      .filter((f) => f.endsWith(".ts"))
      .map((f) => `packages/shared/src/aptitude/${f}`),
  ];
  return sha256(files.sort().map((f) => `${f}\n${sha256(readFileSync(f))}`).join("\n"));
}

async function loadOrBuildForecasts(
  data: ReturnType<typeof loadStrategyDataset>,
  options: { cache?: string; from?: string; to?: string },
): Promise<StrategyForecast[]> {
  if (options.cache) {
    const cacheDir = resolve(options.cache);
    const jsonlPath = join(cacheDir, "forecasts.jsonl");
    const jsonPath = join(cacheDir, "forecasts.json");
    if (existsSync(jsonlPath)) {
      const cached = await readResearchRows<StrategyForecast>(jsonlPath);
      const maxCachedDate = cached.reduce((m, f) => (f.date > m ? f.date : m), "");
      // キャッシュ以降の新しい日付がある場合は増分予測して結合（JST日付で+1日）
      const targetTo = options.to ?? data.races.reduce((m, r) => (r.date > m ? r.date : m), "");
      if (targetTo > maxCachedDate) {
        const nextDay = new Date(Date.parse(`${maxCachedDate}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
        const extra = buildStrategyForecasts(
          data.races.filter((r) => r.date <= targetTo),
          data.results,
          { from: nextDay, to: targetTo, historical: cached, models: getStandardBenchmarkModels() },
        );
        const seen = new Set(cached.map((f) => `${f.modelId}|${f.raceId}`));
        return [...cached, ...extra.forecasts.filter((f) => !seen.has(`${f.modelId}|${f.raceId}`))];
      }
      return cached;
    }
    if (existsSync(jsonPath)) {
      return JSON.parse(readFileSync(jsonPath, "utf8")) as StrategyForecast[];
    }
  }
  const built = buildStrategyForecasts(
    options.to ? data.races.filter((r) => r.date <= options.to!) : data.races,
    data.results,
    {
      from: options.from,
      to: options.to,
      models: getStandardBenchmarkModels(),
      progress: (date, tr, fc) => console.log(`[forecast] ${date}: training=${tr}, forecasts=${fc}`),
    },
  );
  return built.forecasts;
}

function buildDiscoveryMarkdown(
  profiles: Record<string, ModelAptitudeProfile>,
  persistence: ReturnType<typeof evaluateDiscoveryPersistence>[] | null,
  meta: { dataSha: string; splitDate?: string; totalForecasts: number; historical: boolean },
): string {
  const lines: string[] = [
    "# モデル別レース適性（得意条件・苦手条件）の網羅発見レポート",
    "",
    `- 生成時刻: ${new Date().toISOString()}`,
    `- データSHA: \`${meta.dataSha}\` / 履歴モード: ${meta.historical ? "長期バックフィル込み（仮定時刻含む探索用）" : "実収集アーカイブのみ"}`,
    `- 対象予測数: ${meta.totalForecasts.toLocaleString()}件 / モデル数: ${Object.keys(profiles).length}`,
    `- 過適合対策: 1R払戻上限キャップ ${DEFAULT_APTITUDE_CONFIG.payoutCapYen}円、経験ベイズ縮小(1次=${DEFAULT_APTITUDE_CONFIG.priorWeightOrder1}R / 2次=${DEFAULT_APTITUDE_CONFIG.priorWeightOrder2}R)、最大払戻除外確認、時系列前後半一貫性、BH-FDR補正`,
    "",
    "## 1. モデル別 発見サマリ",
    "",
    "|モデル|精算R|全体的中率|全体ROI|最大除外ROI|キャップROI|得意条件数|苦手条件数|最有力得意条件|最要注意苦手条件|",
    "|---|---:|---:|---:|---:|---:|---:|---:|---|---|",
  ];

  for (const p of Object.values(profiles)) {
    const topStr = p.strengths[0] ? `${p.strengths[0].label} (${signedPt(p.strengths[0].shrunkEdge)}, n=${p.strengths[0].settled})` : "—";
    const topWeak = p.weaknesses[0] ? `${p.weaknesses[0].label} (${signedPt(p.weaknesses[0].shrunkEdge)}, n=${p.weaknesses[0].settled})` : "—";
    lines.push(
      `|${p.modelId}|${p.baseline.settled}|${pct(p.baseline.hitRate)}|${pct(p.baseline.roi)}|${pct(p.baseline.trimmedRoi)}|${pct(p.baseline.cappedRoi)}|${p.strengths.length}|${p.weaknesses.length}|${topStr}|${topWeak}|`,
    );
  }
  lines.push("");

  if (persistence) {
    lines.push(
      `## 2. 時系列分割による発見条件の再現率検証（分割日: ${meta.splitDate}）`,
      "",
      "前半期間のみで自動発見した得意/苦手条件を、未使用の後半期間に固定適用した際の方向一致率（再現率）。",
      "",
      "|モデル|発見R|検証R|得意発見数|得意再現|得意再現率|苦手発見数|苦手再現|苦手再現率|",
      "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
      ...persistence.map((r) =>
        `|${r.modelId}|${r.discoveryRaces}|${r.validationRaces}|${r.discoveredStrengths}|${r.validatedStrengthsPositive}|${pct(r.strengthPersistenceRate)}|${r.discoveredWeaknesses}|${r.validatedWeaknessesNegative}|${pct(r.weaknessPersistenceRate)}|`,
      ),
      "",
    );
  }

  lines.push("## 3. 各モデルの得意条件・苦手条件トップ一覧", "");
  for (const p of Object.values(profiles)) {
    lines.push(`### ${p.modelId} (${p.modelLabel})`, "");
    if (p.strengths.length > 0) {
      lines.push(
        "**得意条件（上位5件）**",
        "",
        "|条件|次数|n|的中率|ROI|最大除外ROI|縮小エッジ|前後半一致|FDR q|",
        "|---|---:|---:|---:|---:|---:|---:|---|---:|",
        ...p.strengths.slice(0, 5).map((c) =>
          `|${c.label}|${c.order}|${c.settled}|${pct(c.hitRate)}|${pct(c.roi)}|${pct(c.trimmedRoi)}|${signedPt(c.shrunkEdge)}|${c.periodConsistent ? "○" : "×"}|${c.fdrQValue !== null ? c.fdrQValue.toFixed(3) : "—"}|`,
        ),
        "",
      );
    }
    if (p.weaknesses.length > 0) {
      lines.push(
        "**苦手条件（ワースト5件）**",
        "",
        "|条件|次数|n|的中率|ROI|最大除外ROI|縮小エッジ|前後半一致|FDR q|",
        "|---|---:|---:|---:|---:|---:|---:|---|---:|",
        ...p.weaknesses.slice(0, 5).map((c) =>
          `|${c.label}|${c.order}|${c.settled}|${pct(c.hitRate)}|${pct(c.roi)}|${pct(c.trimmedRoi)}|${signedPt(c.shrunkEdge)}|${c.periodConsistent ? "○" : "×"}|${c.fdrQValue !== null ? c.fdrQValue.toFixed(3) : "—"}|`,
        ),
        "",
      );
    }
  }
  return lines.join("\n");
}

function buildBacktestMarkdown(
  wf: ReturnType<typeof runAptitudeWalkForward>,
  meta: { dataSha: string; historical: boolean },
): string {
  const lines: string[] = [
    "# モデル固有レース適性判定 時系列ウォークフォワード検証レポート",
    "",
    `- 生成時刻: ${new Date().toISOString()}`,
    `- 評価期間: ${wf.evalFrom} 〜 ${wf.evalTo}（${wf.totalDates}開催日 / 記録レコード ${wf.totalRecords.toLocaleString()}件、見送り含む全件記録）`,
    `- データSHA: \`${meta.dataSha}\` / 履歴モード: ${meta.historical ? "長期バックフィル込み（探索・検証用）" : "実収集アーカイブのみ"}`,
    `- 対照群: 既存 ${wf.controlStrategyCount}戦略（none / existing / model）を同一母集団・10万円資金制約で比較`,
    "",
    "## 1. 既存156戦略（対照群） vs モデル固有適性判定（モデル別比較）",
    "",
    "|モデル|対照none ROI|対照existing ROI|対照最良戦略|対照最良ROI|適性最良ポリシー|適性購入率|適性ROI|適性純利益|最大除外純利益|対見送りROIリフト|",
    "|---|---:|---:|---|---:|---|---:|---:|---:|---:|---:|",
    ...wf.controlComparison.map((c) =>
      `|${c.modelId}|${pct(c.controlNoneRoi)}|${pct(c.controlExisting100Roi)}|${c.controlBestId}|${pct(c.controlBestRoi)}|${c.aptitudeBestPolicy}|${pct(c.aptitudeBestBuyRate)}|${pct(c.aptitudeBestRoi)}|${c.aptitudeBestNet}|${c.aptitudeBestTrimmedNet}|${signedPt(c.aptitudeBestRoiLift)}|`,
    ),
    "",
    "## 2. 適性判定そのものの検証（採用群 vs 見送り群の反実仮想比較）",
    "",
    "見送り対象にも予測を記録し、採用群と見送り群の成績差（ROIリフト）と日ブロック95%信頼区間を検証。",
    "",
    "|戦略|購入R|購入率|採用ROI|採用95%CI|見送りR|見送りROI|不適見送りROI|ROIリフト|リフト95%CI|回避損失(円)|残高|最大DD|",
    "|---|---:|---:|---:|---|---:|---:|---:|---:|---|---:|---:|---:|",
  ];

  const sortedReports = [...wf.aptitudeReports].sort(
    (a, b) => (b.validity.roiLift ?? -9) - (a.validity.roiLift ?? -9),
  );
  for (const r of sortedReports) {
    const v = r.validity;
    const ci = v.adopted.roiDayBootstrap95;
    const liftCi = v.roiLiftBootstrap95;
    lines.push(
      `|${r.strategyId}|${r.purchased}|${pct(r.buyRate)}|${pct(v.adopted.roi)}|${ci ? `${pct(ci[0])}–${pct(ci[1])}` : "—"}|${v.skipped.settled}|${pct(v.skipped.roi)}|${pct(v.unsuitableSkipped.roi)}|${signedPt(v.roiLift)}|${liftCi ? `${signedPt(liftCi[0])}–${signedPt(liftCi[1])}` : "—"}|${v.avoidedLossYen}|${r.bankroll.cash}|${r.bankroll.maxDrawdown}|`,
    );
  }
  lines.push("");

  lines.push("## 3. 適性スコア5分位別の実測成績（単調性チェック・代表モデル）", "");
  for (const modelId of ["B13Ens", "B13v4", "B13v3Ex", "B13v2Pre", "B01", "FIXED123"]) {
    const rep = wf.aptitudeReports.find((r) => r.modelId === modelId && r.policy === "positive");
    if (!rep || rep.validity.scoreQuintiles.length === 0) continue;
    lines.push(
      `### ${modelId}`,
      "",
      "|分位(1=低〜5=高)|スコア範囲|精算R|的中率|ROI|最大除外ROI|純損益|",
      "|---|---:|---:|---:|---:|---:|---:|",
      ...rep.validity.scoreQuintiles.map((q) =>
        `|Q${q.quintile}|${signedPt(q.minScore)}〜${signedPt(q.maxScore)}|${q.settled}|${pct(q.hitRate)}|${pct(q.roi)}|${pct(q.trimmedRoi)}|${q.net}|`,
      ),
      "",
    );
  }
  return lines.join("\n");
}

function buildSynergyMarkdown(
  synergyByPolicy: Record<string, CrossModelSynergyReport>,
  ensemble: EnsembleEvaluationResult,
  wf: ReturnType<typeof runAptitudeWalkForward>,
  meta: { dataSha: string; historical: boolean },
): string {
  const num = (v: number | null, d = 2) => (v === null ? "—" : v.toFixed(d));
  const yen = (v: number | null) => (v === null ? "—" : `${Math.round(v)}円`);
  const ci = (b: [number, number] | null) => (b ? `${pct(b[0])}〜${pct(b[1])}` : "—");
  const ciPt = (b: [number, number] | null) => (b ? `${signedPt(b[0])}〜${signedPt(b[1])}` : "—");

  const lines: string[] = [
    "# モデル間補完性・適性重複・予想一致精度・全見送り特徴・組み合わせ仮想戦略 研究レポート",
    "",
    `- 生成時刻: ${new Date().toISOString()}`,
    `- 評価期間: ${wf.evalFrom} 〜 ${wf.evalTo}（${wf.totalDates}開催日 / 対象レース ${ensemble.totalRaces.toLocaleString()}R / 記録レコード ${wf.totalRecords.toLocaleString()}件）`,
    `- データSHA: \`${meta.dataSha}\` / 履歴モード: ${meta.historical ? "長期バックフィル込み（探索・検証用）" : "実収集アーカイブのみ"}`,
    `- 比較対象: 既存対照群 ${wf.controlStrategyCount}戦略 / 単体適性 ${wf.aptitudeReports.length}戦略 / 組み合わせ仮想戦略 ${ensemble.strategies.length}戦略（全戦略 10万円初期資金・1R200円）`,
    "",
    "## 1. 組み合わせ仮想戦略 vs 単体適性戦略 vs 既存対照群（統合比較）",
    "",
    "|戦略ID|種別|購入R|購入率|平均参加モデル|的中率|ROI|95%日CI|最大除外ROI|純利益|最大除外純利益|対見送りリフト(95%CI)|対無条件投票差|最大DD|",
    "|---|---|---:|---:|---:|---:|---:|---|---:|---:|---:|---|---:|---:|",
  ];

  const sortedEnsemble = [...ensemble.strategies].sort((a, b) => (b.adopted.roi ?? -1) - (a.adopted.roi ?? -1));
  for (const s of sortedEnsemble) {
    lines.push(
      `|${s.spec.id}|組み合わせ|${s.purchased}|${pct(s.buyRate)}|${num(s.avgParticipatingModels, 1)}|${pct(s.adopted.hitRate)}|${pct(s.adopted.roi)}|${ci(s.adopted.roiDayBootstrap95)}|${pct(s.adopted.trimmedRoi)}|${s.bankroll.net}|${s.adopted.trimmedNet}|${signedPt(s.roiLiftVsSkipped)} (${ciPt(s.roiLiftBootstrap95)})|${signedPt(s.roiDiffVsAllModelsVote)}|${s.bankroll.maxDrawdown}|`,
    );
  }
  lines.push("");

  // 単体適性上位5戦略・既存対照群上位5戦略との並置サマリ
  const topSingle = [...wf.aptitudeReports]
    .filter((r) => r.validity.adopted.settled >= 100)
    .sort((a, b) => (b.validity.adopted.roi ?? -1) - (a.validity.adopted.roi ?? -1))
    .slice(0, 5);
  const topEnsemble = sortedEnsemble.filter((s) => s.adopted.settled >= 100).slice(0, 5);
  lines.push(
    "### 1.1 代表戦略の横並び比較（精算100R以上の上位群）",
    "",
    "|区分|戦略ID|購入R|購入率|的中率|ROI|最大除外ROI|純利益|最大DD|",
    "|---|---|---:|---:|---:|---:|---:|---:|---:|",
    ...topEnsemble.map((s) =>
      `|組み合わせ|${s.spec.id}|${s.purchased}|${pct(s.buyRate)}|${pct(s.adopted.hitRate)}|${pct(s.adopted.roi)}|${pct(s.adopted.trimmedRoi)}|${s.bankroll.net}|${s.bankroll.maxDrawdown}|`,
    ),
    ...topSingle.map((r) =>
      `|単体適性|${r.strategyId}|${r.purchased}|${pct(r.buyRate)}|${pct(r.validity.adopted.hitRate)}|${pct(r.validity.adopted.roi)}|${pct(r.validity.adopted.trimmedRoi)}|${r.bankroll.net}|${r.bankroll.maxDrawdown}|`,
    ),
    "",
  );

  for (const policy of ENSEMBLE_POLICIES) {
    const syn = synergyByPolicy[policy];
    if (!syn) continue;
    lines.push(
      `## 2. クロスモデル分析 [policy=${policy}]`,
      "",
      `- 対象レース: ${syn.totalRaces}R / 全ペア平均 適性採用Jaccard重複率: **${pct(syn.meanPairwiseJaccard)}** / 全ペア平均 日次損益相関: **${num(syn.meanDailyNetCorrelation, 3)}**`,
      "",
      "### 2.1 適性採用モデル数別の分布と成績（重複・難易度構造）",
      "",
      "|適性モデル数|R数|構成比|採用モデル平均的中率|採用モデル平均ROI|採用最大除外ROI|全モデル均等ROI(反実仮想)|1号艇1着率|1-2-3率|平均3連単配当|万舟率|",
      "|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
      ...syn.suitableCountDistribution.map((b) =>
        `|${b.suitableModelCount}|${b.raceCount}|${pct(b.raceShare)}|${pct(b.adoptedAvgHitRate)}|${pct(b.adoptedAvgRoi)}|${pct(b.adoptedAvgTrimmedRoi)}|${pct(b.allModelsRoi)}|${pct(b.boat1WinRate)}|${pct(b.in123Rate)}|${yen(b.meanWinningPayout)}|${pct(b.upset10kRate)}|`,
      ),
      "",
      "### 2.2 予想一致時の精度（同一買い目の推薦モデル数別：適性採用 vs 全モデル対照）",
      "",
      "|一致モデル数|適性買い目数|適性的中率|適性ROI|適性最大除外ROI|適性平均的中配当|対照(全モデル)買い目数|対照的中率|対照ROI|適性フィルタ差|",
      "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
      ...syn.ticketAgreementBuckets.map((b) => {
        const diff = b.aptitudeRoi !== null && b.allModelsRoi !== null ? b.aptitudeRoi - b.allModelsRoi : null;
        return `|${b.label}|${b.aptitudeTicketCount}|${pct(b.aptitudeHitRate)}|${pct(b.aptitudeRoi)}|${pct(b.aptitudeTrimmedRoi)}|${yen(b.aptitudeAvgWinningPayout)}|${b.allModelsTicketCount}|${pct(b.allModelsHitRate)}|${pct(b.allModelsRoi)}|${signedPt(diff)}|`;
      }),
      "",
      "### 2.3 1着予想艇（Top1）の一致率別成績（適性モデル2者以上採用レース）",
      "",
      "|Top1一致率帯|R数|構成比|参加適性モデル的中率|参加適性モデルROI|最大除外ROI|多数決1着的中率|1号艇予想割合|全モデル平均ROI|",
      "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
      ...syn.top1AgreementBuckets.map((b) =>
        `|${b.label}|${b.raceCount}|${pct(b.raceShare)}|${pct(b.avgHitRate)}|${pct(b.avgRoi)}|${pct(b.avgTrimmedRoi)}|${pct(b.consensusTop1WinRate)}|${pct(b.boat1PredictedShare)}|${pct(b.allModelsAvgRoi)}|`,
      ),
      "",
      "### 2.4 全モデル見送り時の特徴（反実仮想検証と過剰濃縮条件）",
      "",
      `- 全モデル見送りレース: **${syn.allSkip.allSkipRaces}R / ${syn.totalRaces}R（${pct(syn.allSkip.allSkipShare)}）**`,
      `- 反実仮想（全モデル均等買い）: 全見送り群 ROI **${pct(syn.allSkip.allSkipCounterfactual.roi)}** (95%CI ${ci(syn.allSkip.allSkipCounterfactual.roiDayBootstrap95)}, 最大除外 ${pct(syn.allSkip.allSkipCounterfactual.trimmedRoi)}) vs 採用あり群 ROI **${pct(syn.allSkip.anyBuyCounterfactual.roi)}** (95%CI ${ci(syn.allSkip.anyBuyCounterfactual.roiDayBootstrap95)})`,
      `- **ROI差（採用あり − 全見送り）: ${signedPt(syn.allSkip.roiGapAnyMinusAllSkip)} (95%日ブロックCI ${ciPt(syn.allSkip.roiGapBootstrap95)})**`,
      `- 全見送り群のレース構造: 1号艇1着率 ${pct(syn.allSkip.allSkipStructure.boat1WinRate)}（採用あり群 ${pct(syn.allSkip.anyBuyStructure.boat1WinRate)}）、1-2-3率 ${pct(syn.allSkip.allSkipStructure.in123Rate)}（同 ${pct(syn.allSkip.anyBuyStructure.in123Rate)}）、平均配当 ${yen(syn.allSkip.allSkipStructure.meanWinningPayout)}（同 ${yen(syn.allSkip.anyBuyStructure.meanWinningPayout)}）、万舟率 ${pct(syn.allSkip.allSkipStructure.upset10kRate)}（同 ${pct(syn.allSkip.anyBuyStructure.upset10kRate)}）`,
      `- 全見送り群での個別モデル最良成績: ${syn.allSkip.bestModelInAllSkip ? `${syn.allSkip.bestModelInAllSkip.modelId} (ROI ${pct(syn.allSkip.bestModelInAllSkip.roi)}, 的中率 ${pct(syn.allSkip.bestModelInAllSkip.hitRate)}, n=${syn.allSkip.bestModelInAllSkip.settled})` : "—"}`,
      "",
    );

    if (syn.allSkip.enrichedConditions.length > 0) {
      lines.push(
        "**全モデル見送りレースに過剰濃縮される締切前条件（上位10件）**",
        "",
        "|条件|次数|全体R|全見送りR|全見送り率|過剰濃縮倍率|全見送り時 全モデルROI|",
        "|---|---:|---:|---:|---:|---:|---:|",
        ...syn.allSkip.enrichedConditions.slice(0, 10).map((c) =>
          `|${c.label}|${c.order}|${c.totalRaces}|${c.allSkipRaces}|${pct(c.allSkipRate)}|${c.enrichmentRatio.toFixed(2)}x|${pct(c.allModelsRoiInAllSkip)}|`,
        ),
        "",
      );
    }

    // 補完性トップペア（低重複かつ補完ROIが高いペア、および高重複ペア）
    const highOverlap = [...syn.overlapPairs]
      .filter((p) => p.jaccard !== null)
      .sort((a, b) => (b.jaccard ?? 0) - (a.jaccard ?? 0))
      .slice(0, 6);
    const lowOverlap = [...syn.overlapPairs]
      .filter((p) => p.jaccard !== null)
      .sort((a, b) => (a.jaccard ?? 1) - (b.jaccard ?? 1))
      .slice(0, 6);

    lines.push(
      "### 2.5 モデル間の適性重複・補完性ペア（上位重複 vs 低重複・高補完）",
      "",
      "**重複が最も高いペア（上位6組）**",
      "",
      "|モデルA|モデルB|Jaccard重複|スコア相関|日次損益相関|両方採用|Aのみ採用ROI(n)|Bのみ採用ROI(n)|",
      "|---|---|---:|---:|---:|---:|---:|---:|",
      ...highOverlap.map((p) =>
        `|${p.modelA}|${p.modelB}|${pct(p.jaccard)}|${num(p.scoreCorrelation, 2)}|${num(p.dailyNetCorrelation, 2)}|${p.bothBuy}|${pct(p.onlyARoi)} (${p.onlyASettled})|${pct(p.onlyBRoi)} (${p.onlyBSettled})|`,
      ),
      "",
      "**重複が最も低い（補完性の高い）ペア（上位6組）**",
      "",
      "|モデルA|モデルB|Jaccard重複|スコア相関|日次損益相関|Aのみ採用ROI(n)|Bのみ採用ROI(n)|A外れ/見送り→B的中|和集合的中率|",
      "|---|---|---:|---:|---:|---:|---:|---:|---:|",
      ...lowOverlap.map((p) =>
        `|${p.modelA}|${p.modelB}|${pct(p.jaccard)}|${num(p.scoreCorrelation, 2)}|${num(p.dailyNetCorrelation, 2)}|${pct(p.onlyARoi)} (${p.onlyASettled})|${pct(p.onlyBRoi)} (${p.onlyBSettled})|${p.aMissBHitCount}|${pct(p.unionHitRate)}|`,
      ),
      "",
      "### 2.6 モデル別の単独／少数派採用貢献（他モデルが見送るレースでの活躍）",
      "",
      "|モデル|総採用R|単独採用R|単独的中率|単独ROI|少数派(≤2)採用R|少数派的中率|少数派ROI|",
      "|---|---:|---:|---:|---:|---:|---:|---:|",
      ...syn.modelUniqueContributions.map((u) =>
        `|${u.modelId}|${u.adoptedRaces}|${u.soloAdoptedRaces}|${pct(u.soloHitRate)}|${pct(u.soloRoi)}|${u.rareAdoptedRaces}|${pct(u.rareHitRate)}|${pct(u.rareRoi)}|`,
      ),
      "",
    );
  }

  return lines.join("\n");
}

interface AptitudeProtocol {
  version: typeof APTITUDE_VERSION;
  lockedAt: string;
  codeHash: string;
  dataSha: string;
  minProspectiveRaces: number;
  config: typeof DEFAULT_APTITUDE_CONFIG;
  profilesHash: string;
  baselineHash: string;
}

interface AptitudeForwardPacket {
  protocolHash: string;
  raceId: string;
  capturedAt: string;
  inputHash: string;
  records: AptitudeResearchRecord[];
}

async function liveArchive(runtimeRepo: string) {
  const vars = readFileSync(join(runtimeRepo, "workers/api/.dev.vars"), "utf8");
  const token = /^API_TOKEN="([A-Za-z0-9_-]+)"\r?$/m.exec(vars)?.[1];
  if (!token) throw new Error("Local API credential unavailable");
  const date = new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10);
  const res = await fetch(`http://127.0.0.1:8787/api/boatrace/archive?date=${date}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Local archive API returned ${res.status}`);
  const raw = await res.text();
  const archive = JSON.parse(raw) as BoatArchiveInput;
  if (archive.date !== date || !Array.isArray(archive.records)) throw new Error("Invalid live archive");
  return { raw, archive: { ...archive, file: "live-api" } };
}

function predictSingleRaceAllModels(
  targetRace: BoatRecord,
  trainingRaces: readonly BoatRecord[],
  results: ReadonlyMap<string, readonly BoatResult[]>,
  at: string,
): { features: ReturnType<typeof extractB13V2Features>; predictions: { modelId: string; prediction: ModelPredictionSnapshot }[] } {
  const asOf = `${targetRace.date}T00:00:00+09:00`;
  const training: BenchmarkTrainingSample[] = [];
  for (const r of trainingRaces) {
    if (r.date >= targetRace.date) continue;
    if (!r.cutoff || Date.parse(r.program.fetchedAt) >= Date.parse(r.cutoff)) continue;
    const res = resultAt(results.get(r.id) ?? [], asOf);
    if (!res || Date.parse(res.evidence.fetchedAt) <= Date.parse(r.cutoff)) continue;
    const order = topThree({ ...r, result: res });
    if (!order) continue;
    const safe = stripFutureRaceData(r, r.cutoff);
    training.push({ race: safe, features: extractB13V2Features(safe, { preCutoffExhibitionOnly: true }), order });
  }

  const safeTarget = stripFutureRaceData(targetRace, at);
  const features = extractB13V2Features(safeTarget, { preCutoffExhibitionOnly: true });
  const specs = getStandardBenchmarkModels();
  const predictions: { modelId: string; prediction: ModelPredictionSnapshot }[] = [];

  for (const spec of specs) {
    const fitted = training.length ? spec.fit(training) : null;
    const pred = fitted == null ? null : spec.predict(fitted, safeTarget, features);
    if (!pred) continue;
    const tickets = [...(pred.tickets ?? pred.distribution.slice(0, 2).map((d) => d.combination))];
    const probabilistic = spec.role !== "baseline" || spec.id === "B13";
    const probability = probabilistic
      ? pred.distribution.filter((d) => tickets.includes(d.combination)).reduce((s, d) => s + d.probability, 0)
      : null;
    const distribution = probabilistic ? [...pred.distribution] : null;
    predictions.push({
      modelId: spec.id,
      prediction: {
        tickets,
        probability,
        top1Boat: top1BoatFromPrediction(distribution, tickets),
        top5: distribution ? distribution.slice(0, 5) : [],
        nativeAllowed: !pred.skipped,
        distribution,
      },
    });
  }
  return { features, predictions };
}

export async function aptitudeCli() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      data: { type: "string" },
      out: { type: "string" },
      cache: { type: "string" },
      profiles: { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
      "split-date": { type: "string" },
      "race-id": { type: "string" },
      "race-json": { type: "string" },
      policy: { type: "string", default: "positive" },
      historical: { type: "boolean", default: false },
      runtime: { type: "string" },
    },
  });

  const command = positionals[0];
  if (!["discover", "backtest", "synergy", "inspect", "lock", "capture", "forward-report"].includes(command)) {
    throw new Error(
      "Usage: boatrace-model-aptitude.ts <discover|backtest|synergy|inspect|lock|capture|forward-report> --data <TurfLab-data-main> [--out <private-dir>] [--cache <dir>] [--profiles <profiles.json>] [--historical] [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--split-date YYYY-MM-DD] [--race-id <id> | --race-json <file>] [--policy avoid-weak|positive|top50|top30]",
    );
  }
  if (!values.data) throw new Error("--data <clean-main-checkout> is required");
  const dataRoot = resolve(values.data);
  const out = values.out ? resolve(values.out) : null;
  if (out && [dataRoot, process.cwd()].some((p) => out === p || out.startsWith(p + "\\") || out.startsWith(p + "/"))) {
    throw new Error("Use a private output directory outside both Git checkouts");
  }

  const data = loadStrategyDataset(dataRoot, values.historical);
  const raceById = new Map(data.races.map((r) => [r.id, r] as const));
  const modelMeta = new Map(getStandardBenchmarkModels().map((m) => [m.id, m] as const));

  if (command === "discover") {
    if (!out) throw new Error("discover requires --out <private-dir>");
    const forecasts = await loadOrBuildForecasts(data, { cache: values.cache, from: values.from, to: values.to });
    const filtered = forecasts.filter((f) => (!values.from || f.date >= values.from) && (!values.to || f.date <= values.to));
    const observations = buildObservationsFromForecasts(filtered, raceById, data.results);
    const modelIds = [...new Set(observations.map((o) => o.modelId))];
    const maxDate = filtered.reduce((m, f) => (f.date > m ? f.date : m), "0000-01-01");

    const profiles: Record<string, ModelAptitudeProfile> = {};
    for (const modelId of modelIds) {
      const meta = modelMeta.get(modelId);
      const mObs = observations.filter((o) => o.modelId === modelId);
      profiles[modelId] = buildModelAptitudeProfile(modelId, meta?.label ?? modelId, meta?.role ?? "unknown", maxDate, mObs);
    }

    let persistence: ReturnType<typeof evaluateDiscoveryPersistence>[] | null = null;
    if (values["split-date"]) {
      const split = values["split-date"];
      persistence = modelIds.map((modelId) => {
        const meta = modelMeta.get(modelId);
        const discObs = observations.filter((o) => o.modelId === modelId && o.date <= split);
        const valObs = observations.filter((o) => o.modelId === modelId && o.date > split);
        const discProf = buildModelAptitudeProfile(modelId, meta?.label ?? modelId, meta?.role ?? "unknown", split, discObs);
        return evaluateDiscoveryPersistence(discProf, valObs);
      });
    }

    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "profiles.json"), jsonStr(profiles));
    writeFileSync(join(out, "discovery.json"), jsonStr({
      version: APTITUDE_VERSION,
      generatedAt: new Date().toISOString(),
      dataSha: data.dataSha,
      historical: values.historical,
      splitDate: values["split-date"] ?? null,
      totalForecasts: filtered.length,
      profiles,
      persistence,
    }));
    writeFileSync(
      join(out, "discovery.md"),
      buildDiscoveryMarkdown(profiles, persistence, {
        dataSha: data.dataSha,
        splitDate: values["split-date"],
        totalForecasts: filtered.length,
        historical: values.historical,
      }),
    );
    console.log(`Discovered aptitude profiles for ${modelIds.length} models (${filtered.length} forecasts) -> ${out}`);
    return;
  }

  if (command === "backtest") {
    if (!out) throw new Error("backtest requires --out <private-dir>");
    const forecasts = await loadOrBuildForecasts(data, { cache: values.cache, to: values.to });
    const wf = runAptitudeWalkForward(forecasts, raceById, data.results, {
      from: values.from,
      to: values.to,
      progress: (date, i, total) => {
        if (i === 1 || i === total || i % 10 === 0) console.log(`[walk-forward] ${i}/${total} ${date}`);
      },
    });
    mkdirSync(out, { recursive: true });
    const recordsHash = writeResearchRows(join(out, "aptitude-records.jsonl"), wf.records);
    writeFileSync(join(out, "profiles.json"), jsonStr(wf.finalProfiles));
    const reportPayload = {
      version: APTITUDE_VERSION,
      generatedAt: new Date().toISOString(),
      dataSha: data.dataSha,
      codeHash: aptitudeCodeHash(),
      historical: values.historical,
      assumedTimeRaces: data.assumedTimeRaces,
      evalFrom: wf.evalFrom,
      evalTo: wf.evalTo,
      totalDates: wf.totalDates,
      totalRecords: wf.totalRecords,
      recordsHash,
      controlStrategyCount: wf.controlStrategyCount,
      controlComparison: wf.controlComparison,
      aptitudeReports: wf.aptitudeReports.map((r) => {
        const copy = { ...r } as Record<string, unknown>;
        delete copy.ledger;
        return copy;
      }),
    };
    writeFileSync(join(out, "report.json"), jsonStr(reportPayload));
    writeFileSync(join(out, "report.md"), buildBacktestMarkdown(wf, { dataSha: data.dataSha, historical: values.historical }));
    console.log(`Walk-forward aptitude backtest complete: ${wf.totalRecords} records, ${wf.aptitudeReports.length} aptitude strategies vs ${wf.controlStrategyCount} controls -> ${out}`);
    return;
  }

  if (command === "synergy") {
    if (!out) throw new Error("synergy requires --out <private-dir>");
    const forecasts = await loadOrBuildForecasts(data, { cache: values.cache, to: values.to });
    const wf = runAptitudeWalkForward(forecasts, raceById, data.results, {
      from: values.from,
      to: values.to,
      progress: (date, i, total) => {
        if (i === 1 || i === total || i % 10 === 0) console.log(`[synergy-wf] ${i}/${total} ${date}`);
      },
    });

    const finalOutcomes = new Map<string, NonNullable<ReturnType<typeof computeObservationOutcome>>>();
    for (const f of forecasts) {
      if (f.date < wf.evalFrom || f.date > wf.evalTo) continue;
      const res = resultAt(data.results.get(f.raceId) ?? []);
      const oc = computeObservationOutcome(f, res);
      if (oc) finalOutcomes.set(`${f.modelId}|${f.raceId}`, oc);
    }

    const synergyByPolicy: Record<string, CrossModelSynergyReport> = {};
    for (const pol of ENSEMBLE_POLICIES) {
      synergyByPolicy[pol] = analyzeCrossModelSynergy(wf.records, finalOutcomes, data.results, pol, wf.finalProfiles);
    }
    const ensemble = evaluateEnsembleStrategies(wf.records, data.results);

    mkdirSync(out, { recursive: true });
    writeResearchRows(join(out, "aptitude-records.jsonl"), wf.records);
    writeFileSync(join(out, "profiles.json"), jsonStr(wf.finalProfiles));
    writeFileSync(
      join(out, "synergy-report.json"),
      jsonStr({
        version: APTITUDE_VERSION,
        generatedAt: new Date().toISOString(),
        dataSha: data.dataSha,
        codeHash: aptitudeCodeHash(),
        historical: values.historical,
        evalFrom: wf.evalFrom,
        evalTo: wf.evalTo,
        totalDates: wf.totalDates,
        totalRaces: ensemble.totalRaces,
        totalRecords: wf.totalRecords,
        controlStrategyCount: wf.controlStrategyCount,
        controlComparison: wf.controlComparison,
        singleAptitudeSummary: wf.aptitudeReports.map((r) => ({
          strategyId: r.strategyId,
          modelId: r.modelId,
          policy: r.policy,
          purchased: r.purchased,
          buyRate: r.buyRate,
          roi: r.validity.adopted.roi,
          trimmedRoi: r.validity.adopted.trimmedRoi,
          net: r.bankroll.net,
          trimmedNet: r.validity.adopted.trimmedNet,
          maxDrawdown: r.bankroll.maxDrawdown,
          roiLift: r.validity.roiLift,
        })),
        ensemble,
        synergyByPolicy,
      }),
    );
    writeFileSync(
      join(out, "synergy-report.md"),
      buildSynergyMarkdown(synergyByPolicy, ensemble, wf, { dataSha: data.dataSha, historical: values.historical }),
    );
    console.log(
      `Cross-model synergy & ensemble study complete: ${ensemble.totalRaces} races, ${ensemble.strategies.length} ensemble strategies vs ${wf.aptitudeReports.length} single + ${wf.controlStrategyCount} control -> ${out}`,
    );
    return;
  }

  if (command === "inspect") {
    if (!values.profiles) throw new Error("inspect requires --profiles <profiles.json>");
    if (!values["race-id"] && !values["race-json"]) throw new Error("inspect requires --race-id <id> or --race-json <file>");
    const policy = values.policy as AptitudePolicy;
    if (!APTITUDE_POLICIES.includes(policy)) throw new Error(`Invalid policy: ${policy}`);

    const profilesObj = JSON.parse(readFileSync(resolve(values.profiles), "utf8")) as Record<string, ModelAptitudeProfile>;
    const profilesMap = new Map(Object.entries(profilesObj));

    const targetRace: BoatRecord | undefined = values["race-json"]
      ? (JSON.parse(readFileSync(resolve(values["race-json"]), "utf8")) as BoatRecord)
      : raceById.get(values["race-id"]!);
    if (!targetRace) throw new Error(`Race not found: ${values["race-id"] ?? values["race-json"]}`);

    const cutoffMs = targetRace.cutoff ? Date.parse(targetRace.cutoff) : Date.now();
    const at = new Date(cutoffMs - 1).toISOString();
    const { features, predictions } = predictSingleRaceAllModels(targetRace, data.races, data.results, at);
    const inspection = inspectRaceAcrossModels(targetRace, features, profilesMap, predictions, {
      policy,
      evaluatedAt: at,
    });
    const md = formatInspectionMarkdown(inspection);

    if (out) {
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, "inspection.json"), jsonStr(inspection));
      writeFileSync(join(out, "inspection.md"), md);
      console.log(`Saved race aptitude inspection -> ${out}`);
    } else {
      console.log(md);
    }
    return;
  }

  // ---- 前向き検証プロトコル（lock / capture / forward-report） ----
  if (!out) throw new Error(`${command} requires --out <private-dir>`);
  if (values.historical) throw new Error("Prospective mode forbids assumed historical timestamps");
  const lockPath = join(out, "protocol.json");

  if (command === "lock") {
    if (existsSync(lockPath)) throw new Error("Protocol already locked; use a new output directory");
    const today = new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10);
    const to = values.to ?? new Date(Date.parse(`${today}T00:00:00+09:00`) - 1).toISOString().slice(0, 10);
    if (to >= today) throw new Error("Prospective lock baseline must end before today");
    const forecasts = await loadOrBuildForecasts(data, { cache: values.cache, to });
    const wf = runAptitudeWalkForward(forecasts, raceById, data.results, { to });

    const baselineRaw = jsonStr(forecasts);
    const profilesRaw = jsonStr(wf.finalProfiles);
    immutableWrite(join(out, "baseline.json"), forecasts);
    immutableWrite(join(out, "profiles.json"), wf.finalProfiles);
    immutableWrite(lockPath, {
      version: APTITUDE_VERSION,
      lockedAt: new Date().toISOString(),
      codeHash: aptitudeCodeHash(),
      dataSha: data.dataSha,
      minProspectiveRaces: 500,
      config: DEFAULT_APTITUDE_CONFIG,
      profilesHash: sha256(profilesRaw),
      baselineHash: sha256(baselineRaw),
    } satisfies AptitudeProtocol);
    console.log(`Locked aptitude prospective protocol (${Object.keys(wf.finalProfiles).length} models) -> ${lockPath}`);
    return;
  }

  // capture / forward-report 共通の検証
  const protocolRaw = readFileSync(lockPath, "utf8");
  const protocol = JSON.parse(protocolRaw) as AptitudeProtocol;
  if (protocol.version !== APTITUDE_VERSION || protocol.codeHash !== aptitudeCodeHash()) {
    throw new Error("Frozen aptitude source changed; create a new protocol instead of modifying this one");
  }
  const profilesRaw = readFileSync(join(out, "profiles.json"), "utf8");
  if (sha256(profilesRaw) !== protocol.profilesHash) throw new Error("Profiles hash mismatch");
  const profilesObj = JSON.parse(profilesRaw) as Record<string, ModelAptitudeProfile>;
  const profilesMap = new Map(Object.entries(profilesObj));
  const protocolHash = sha256(protocolRaw);

  if (values.runtime) {
    const live = await liveArchive(resolve(values.runtime));
    data.races = mergeBoatArchives([...data.archives, live.archive]).races;
    for (const r of [...live.archive.records.flatMap((x) => (x.result ? [{ raceId: x.id, result: x.result }] : [])), ...(live.archive.revisions ?? [])]) {
      const list = data.results.get(r.raceId) ?? [];
      if (!list.some((v) => JSON.stringify(v) === JSON.stringify(r.result))) list.push(r.result);
      data.results.set(r.raceId, list);
    }
  }

  const forwardDir = join(out, "forward");
  const existingPackets: AptitudeForwardPacket[] = existsSync(forwardDir)
    ? readdirSync(forwardDir).filter((f) => f.endsWith(".json")).sort().map((f) => JSON.parse(readFileSync(join(forwardDir, f), "utf8")) as AptitudeForwardPacket)
    : [];
  for (const p of existingPackets) {
    if (p.protocolHash !== protocolHash) throw new Error("Forward packet protocolHash mismatch");
  }

  if (command === "capture") {
    const mutex = join(out, ".capture-lock");
    mkdirSync(mutex);
    try {
      const capturedIds = new Set(existingPackets.map((p) => p.raceId));
      const now = new Date().toISOString();
      const today = new Date(Date.parse(now) + 9 * 3_600_000).toISOString().slice(0, 10);
      if (Date.parse(now) <= Date.parse(protocol.lockedAt)) throw new Error("Capture predates protocol lock");

      const upcoming = data.races.filter(
        (r) =>
          !capturedIds.has(r.id) &&
          r.date === today &&
          r.cutoff &&
          Date.parse(r.cutoff) > Date.parse(now) &&
          Date.parse(r.cutoff) - Date.parse(now) <= 180_000 &&
          Date.parse(r.program.fetchedAt) < Date.parse(now),
      );
      let count = 0;
      for (const race of upcoming) {
        const { features, predictions } = predictSingleRaceAllModels(race, data.races, data.results, now);
        const inspection = inspectRaceAcrossModels(race, features, profilesMap, predictions, {
          policy: "positive",
          evaluatedAt: now,
          config: protocol.config,
        });
        const records: AptitudeResearchRecord[] = inspection.models.map((m) => {
          const prof = profilesMap.get(m.modelId)!;
          return {
            version: APTITUDE_VERSION,
            raceId: m.raceId,
            date: m.date,
            cutoff: m.cutoff,
            at: m.evaluatedAt,
            modelId: m.modelId,
            verdict: m.verdict,
            aptitudeScore: m.aptitudeScore,
            expectedCappedRoi: m.expectedCappedRoi,
            confidence: m.confidence,
            summaryReason: m.summaryReason,
            matchedStrengthKeys: m.matchedStrengths.map((s) => s.key),
            matchedWeaknessKeys: m.matchedWeaknesses.map((w) => w.key),
            conditionKeys: m.matchedConditions.map((c) => c.key),
            tickets: m.prediction.tickets,
            probability: m.prediction.probability,
            top1Boat: m.prediction.top1Boat,
            top5: m.prediction.top5,
            nativeAllowed: m.prediction.nativeAllowed,
            policyDecisions: evaluateAllPolicies(m.verdict, m.aptitudeScore, m.prediction, prof, protocol.config),
          };
        });
        // 保存直前に締切チェック（締切後の保存を拒否）
        if (Date.now() >= Date.parse(race.cutoff!)) continue;
        const safeInput = stripFutureRaceData(race, now);
        const inputHash = sha256(jsonStr(safeInput));
        const inputPath = join(out, "inputs", `race-${inputHash}.json`);
        if (!existsSync(inputPath)) immutableWrite(inputPath, safeInput);
        immutableWrite(join(forwardDir, `${race.id.replace(/[^A-Za-z0-9_-]/g, "_")}.json`), {
          protocolHash,
          raceId: race.id,
          capturedAt: now,
          inputHash,
          records,
        } satisfies AptitudeForwardPacket);
        count++;
      }
      console.log(`Captured ${count} prospective race(s) with all-model aptitude records (including skips).`);
    } finally {
      rmdirSync(mutex);
    }
    return;
  }

  // forward-report
  const allForwardRecords = existingPackets.flatMap((p) => p.records);
  const outcomes = new Map<string, NonNullable<ReturnType<typeof computeObservationOutcome>>>();
  for (const r of allForwardRecords) {
    const res = resultAt(data.results.get(r.raceId) ?? []);
    const oc = computeObservationOutcome({ at: r.at, tickets: r.tickets, distribution: null }, res);
    if (oc) outcomes.set(`${r.modelId}|${r.raceId}`, oc);
  }
  const modelIds = [...new Set(allForwardRecords.map((r) => r.modelId))];
  const summaryRows = modelIds.flatMap((modelId) => {
    const mRecs = allForwardRecords.filter((r) => r.modelId === modelId);
    return APTITUDE_POLICIES.map((policy) => {
      const planned = mRecs.filter((r) => r.policyDecisions[policy].buy);
      const bets: BankrollBet[] = planned.map((r) => ({
        raceId: r.raceId,
        boughtAt: r.at,
        tickets: r.tickets,
        stakePerTicket: 200 / r.tickets.length,
        results: (data.results.get(r.raceId) ?? []).filter((res) => Date.parse(res.evidence.fetchedAt) > Date.parse(r.at)),
      }));
      const sim = simulateBoatBankroll(bets, 100_000);
      const bankroll = { ...sim } as Record<string, unknown>;
      delete bankroll.ledger;
      const validity = evaluateSelectionValidity(modelId, policy, mRecs, outcomes);
      return { strategyId: `${modelId}/aptitude/${policy}`, modelId, policy, candidates: mRecs.length, bankroll, validity };
    });
  });

  const ensemble = evaluateEnsembleStrategies(allForwardRecords, data.results);
  const synergyByPolicy: Record<string, CrossModelSynergyReport> = {};
  for (const pol of ENSEMBLE_POLICIES) {
    synergyByPolicy[pol] = analyzeCrossModelSynergy(allForwardRecords, outcomes, data.results, pol, profilesObj);
  }

  const evalSummary = {
    version: APTITUDE_VERSION,
    generatedAt: new Date().toISOString(),
    protocolHash,
    prospectiveRaces: existingPackets.length,
    minProspectiveRaces: protocol.minProspectiveRaces,
    records: allForwardRecords.length,
    strategies: summaryRows,
    ensembleStrategies: ensemble.strategies,
    synergyByPolicy,
  };
  const evalHash = sha256(jsonStr({ summaryRows, ensembleStrategies: ensemble.strategies }));
  const evalPath = join(out, "evaluations", `${evalHash}.json`);
  if (!existsSync(evalPath)) immutableWrite(evalPath, evalSummary);

  const mdLines = [
    `# 前向き適性・組み合わせ仮想戦略 評価レポート（${existingPackets.length}/${protocol.minProspectiveRaces}R）`,
    "",
    `- 生成時刻: ${evalSummary.generatedAt}`,
    `- プロトコルハッシュ: \`${protocolHash}\``,
    `- 記録レース: ${existingPackets.length}R / 記録レコード: ${allForwardRecords.length}件`,
    "",
    "## 組み合わせ仮想戦略（前向き）",
    "",
    "|戦略ID|購入R|購入率|的中率|ROI|最大除外ROI|純利益|残高|最大DD|",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
    ...ensemble.strategies.map((s) =>
      `|${s.spec.id}|${s.purchased}|${pct(s.buyRate)}|${pct(s.adopted.hitRate)}|${pct(s.adopted.roi)}|${pct(s.adopted.trimmedRoi)}|${s.bankroll.net}|${s.bankroll.cash}|${s.bankroll.maxDrawdown}|`,
    ),
    "",
    "## 全モデル見送り状況（前向き）",
    "",
    ...ENSEMBLE_POLICIES.map((pol) => {
      const syn = synergyByPolicy[pol];
      return `- [${pol}] 全見送り ${syn.allSkip.allSkipRaces}/${syn.totalRaces}R (${pct(syn.allSkip.allSkipShare)}), 反実仮想ROI: 全見送り ${pct(syn.allSkip.allSkipCounterfactual.roi)} vs 採用あり ${pct(syn.allSkip.anyBuyCounterfactual.roi)}`;
    }),
    "",
  ];
  writeFileSync(join(out, "forward-latest.md"), mdLines.join("\n"));
  console.log(`Forward aptitude report: ${existingPackets.length}/${protocol.minProspectiveRaces} races (${allForwardRecords.length} records, ${ensemble.strategies.length} ensemble strategies) -> ${evalPath}`);
}

if (process.argv[1]?.endsWith("boatrace-model-aptitude.ts")) {
  aptitudeCli().catch((err: unknown) => {
    console.error(err instanceof Error ? err.stack ?? err.message : "Aptitude CLI failed");
    process.exitCode = 1;
  });
}
