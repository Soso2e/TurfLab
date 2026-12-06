/**
 * モデル固有の独立したレース適性判定および、任意レースに対する全モデル横断検査・適性モデル比較。
 * 共通選別ではなく、各モデルが自身の過去 out-of-sample プロファイルのみで独立に判断する。
 */
import type { BoatRecord } from "../boatrace";
import type { B13V2RaceFeatures } from "../boatrace-b13-v2";
import { extractBaseRaceConditions, extractModelRaceConditions, venueDisplayName } from "./features";
import {
  APTITUDE_POLICIES,
  APTITUDE_VERSION,
  DEFAULT_APTITUDE_CONFIG,
  type AptitudeConfidence,
  type AptitudeConfig,
  type AptitudeDecisionReason,
  type AptitudePolicy,
  type AptitudeVerdict,
  type ConditionEvidence,
  type ConditionTag,
  type ConsensusTicket,
  type ModelAptitudeProfile,
  type ModelPredictionSnapshot,
  type ModelRaceAptitude,
  type RaceAptitudeInspection,
} from "./types";

function pct(v: number | null, digits = 1): string {
  return v === null ? "—" : `${(v * 100).toFixed(digits)}%`;
}

function signedPt(v: number | null): string {
  if (v === null) return "—";
  const pt = v * 100;
  return `${pt >= 0 ? "+" : ""}${pt.toFixed(1)}pt`;
}

/** 過去スコア分布（昇順）から上位 targetPct% に入るための閾値を返す。 */
export function quantileThreshold(sortedScores: readonly number[], topFraction: number, minCount = 30): number | null {
  if (sortedScores.length < minCount) return null;
  const idx = Math.min(sortedScores.length - 1, Math.max(0, Math.floor(sortedScores.length * (1 - topFraction))));
  return sortedScores[idx];
}

/**
 * あるモデルが自身のプロファイルのみを用いて、対象レースの適性を独立判定する。
 */
export function evaluateModelRaceAptitude(
  profile: ModelAptitudeProfile,
  race: { id: string; date: string; cutoff: string },
  evaluatedAt: string,
  conditions: readonly ConditionTag[],
  prediction: ModelPredictionSnapshot,
  policy: AptitudePolicy = "positive",
  config: AptitudeConfig = DEFAULT_APTITUDE_CONFIG,
): ModelRaceAptitude {
  const matchedConditions: ConditionEvidence[] = [];
  let weightedSum = 0;
  let weightTotal = 0;

  for (const tag of conditions) {
    const perf = profile.conditions[tag.key];
    if (!perf) continue;
    const minN = tag.order === 1 ? config.minSamplesOrder1 : config.minSamplesOrder2;
    // 2次交互作用は1次条件と重複するため、寄与重みを抑えて過剰カウントを防ぐ
    const orderFactor = tag.order === 1 ? 1.0 : 0.65;
    const consistencyFactor = perf.periodConsistent ? 1.0 : 0.35;
    const activeWeight = perf.settled >= minN ? perf.reliability * orderFactor * consistencyFactor : 0;
    const contribution = activeWeight > 0 ? perf.shrunkEdge * activeWeight : 0;

    if (activeWeight > 0) {
      weightedSum += contribution;
      weightTotal += activeWeight;
    }

    matchedConditions.push({
      key: tag.key,
      axis: tag.axis,
      label: tag.label,
      order: tag.order,
      classification: perf.classification,
      settled: perf.settled,
      hits: perf.hits,
      hitRate: perf.hitRate,
      roi: perf.roi,
      trimmedRoi: perf.trimmedRoi,
      roiDiff: perf.roiDiff,
      shrunkEdge: perf.shrunkEdge,
      periodConsistent: perf.periodConsistent,
      fdrQValue: perf.fdrQValue,
      contribution,
    });
  }

  const aptitudeScore = weightTotal > 0 ? weightedSum / weightTotal : 0;
  const expectedCappedRoi = profile.baseline.cappedRoi + aptitudeScore;

  const matchedStrengths = matchedConditions
    .filter((c) => c.classification === "strength")
    .sort((a, b) => b.shrunkEdge - a.shrunkEdge || b.settled - a.settled);
  const matchedWeaknesses = matchedConditions
    .filter((c) => c.classification === "weakness")
    .sort((a, b) => a.shrunkEdge - b.shrunkEdge || b.settled - a.settled);

  // 信頼度の算出
  const significantCount = matchedStrengths.length + matchedWeaknesses.length;
  const activeCount = matchedConditions.filter((c) => c.classification !== "insufficient").length;
  const confidence: AptitudeConfidence =
    profile.trainingRaces < config.minProfileSamples || activeCount < 3
      ? "low"
      : significantCount >= 2 || (significantCount >= 1 && Math.abs(aptitudeScore) >= config.suitableScoreThreshold)
        ? "high"
        : "medium";

  // 適性判定（suitable / neutral / unsuitable）
  let verdict: AptitudeVerdict = "neutral";
  if (profile.trainingRaces >= config.minProfileSamples) {
    if (aptitudeScore >= config.suitableScoreThreshold || (matchedStrengths.length >= 2 && matchedWeaknesses.length === 0 && aptitudeScore > 0)) {
      verdict = "suitable";
    } else if (aptitudeScore <= config.unsuitableScoreThreshold || (matchedWeaknesses.length >= 2 && matchedStrengths.length === 0 && aptitudeScore < 0)) {
      verdict = "unsuitable";
    }
  }

  // ポリシーごとの購入判断
  const decision = decideByPolicy(
    policy,
    verdict,
    aptitudeScore,
    prediction,
    profile,
    config,
  );

  // 人間が読んで直感的にわかる日本語の判断理由
  const summaryReason = buildSummaryReason(
    verdict,
    decision.reason,
    aptitudeScore,
    confidence,
    profile.trainingRaces,
    matchedStrengths,
    matchedWeaknesses,
  );

  return {
    modelId: profile.modelId,
    modelLabel: profile.modelLabel,
    role: profile.role,
    raceId: race.id,
    date: race.date,
    cutoff: race.cutoff,
    evaluatedAt,
    verdict,
    policy,
    buy: decision.buy,
    decisionReason: decision.reason,
    aptitudeScore,
    expectedCappedRoi,
    threshold: decision.threshold,
    confidence,
    summaryReason,
    matchedStrengths,
    matchedWeaknesses,
    matchedConditions: matchedConditions.sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution)),
    prediction,
  };
}

export function decideByPolicy(
  policy: AptitudePolicy,
  verdict: AptitudeVerdict,
  aptitudeScore: number,
  prediction: Pick<ModelPredictionSnapshot, "tickets" | "nativeAllowed">,
  profile: Pick<ModelAptitudeProfile, "trainingRaces" | "historicalScores">,
  config: AptitudeConfig = DEFAULT_APTITUDE_CONFIG,
): { buy: boolean; reason: AptitudeDecisionReason; threshold: number | null } {
  if (!prediction.tickets.length) return { buy: false, reason: "no-tickets", threshold: null };
  if (!prediction.nativeAllowed) return { buy: false, reason: "native-skip", threshold: null };
  if (profile.trainingRaces < config.minProfileSamples) {
    return { buy: false, reason: "warmup", threshold: null };
  }

  if (policy === "avoid-weak") {
    if (verdict === "unsuitable") return { buy: false, reason: "aptitude-unsuitable", threshold: config.unsuitableScoreThreshold };
    return {
      buy: true,
      reason: verdict === "suitable" ? "aptitude-suitable" : "aptitude-neutral-bet",
      threshold: config.unsuitableScoreThreshold,
    };
  }
  if (policy === "positive") {
    if (verdict === "unsuitable") return { buy: false, reason: "aptitude-unsuitable", threshold: 0 };
    if (aptitudeScore > 0) {
      return {
        buy: true,
        reason: verdict === "suitable" ? "aptitude-suitable" : "aptitude-neutral-bet",
        threshold: 0,
      };
    }
    return { buy: false, reason: "aptitude-neutral-skip", threshold: 0 };
  }

  // top50 / top30: モデル自身の過去 out-of-sample 適性スコア分布の分位で判定（リークゼロ）
  const topFraction = policy === "top50" ? 0.5 : 0.3;
  const th = quantileThreshold(profile.historicalScores, topFraction, 30);
  if (th === null) return { buy: false, reason: "warmup", threshold: null };
  if (aptitudeScore >= th) {
    return {
      buy: true,
      reason: verdict === "suitable" ? "aptitude-suitable" : "aptitude-neutral-bet",
      threshold: th,
    };
  }
  return { buy: false, reason: "below-quantile", threshold: th };
}

export function evaluateAllPolicies(
  verdict: AptitudeVerdict,
  aptitudeScore: number,
  prediction: Pick<ModelPredictionSnapshot, "tickets" | "nativeAllowed">,
  profile: Pick<ModelAptitudeProfile, "trainingRaces" | "historicalScores">,
  config: AptitudeConfig = DEFAULT_APTITUDE_CONFIG,
): Record<AptitudePolicy, { buy: boolean; reason: AptitudeDecisionReason; threshold: number | null }> {
  const out = {} as Record<AptitudePolicy, { buy: boolean; reason: AptitudeDecisionReason; threshold: number | null }>;
  for (const p of APTITUDE_POLICIES) {
    out[p] = decideByPolicy(p, verdict, aptitudeScore, prediction, profile, config);
  }
  return out;
}

function buildSummaryReason(
  verdict: AptitudeVerdict,
  reason: AptitudeDecisionReason,
  score: number,
  confidence: AptitudeConfidence,
  trainingRaces: number,
  strengths: readonly ConditionEvidence[],
  weaknesses: readonly ConditionEvidence[],
): string {
  if (reason === "no-tickets") return "モデルの買い目が生成されないため見送り。";
  if (reason === "native-skip") return "モデル固有の事前見送り条件に該当（研究用予測は記録）。";
  if (reason === "warmup") return `過去観測が不足(${trainingRaces}R)のため適性学習ウォームアップ中。`;

  const parts: string[] = [];
  if (strengths.length > 0) {
    const top = strengths.slice(0, 2).map((s) => `${s.label}(n=${s.settled}, ROI${pct(s.roi)}, ${signedPt(s.roiDiff)})`).join(" / ");
    parts.push(`得意条件${strengths.length}件: ${top}`);
  }
  if (weaknesses.length > 0) {
    const top = weaknesses.slice(0, 2).map((w) => `${w.label}(n=${w.settled}, ROI${pct(w.roi)}, ${signedPt(w.roiDiff)})`).join(" / ");
    parts.push(`苦手条件${weaknesses.length}件: ${top}`);
  }
  if (parts.length === 0) {
    parts.push("突出した得意・苦手条件なし（中立）");
  }
  const verdictLabel = verdict === "suitable" ? "適性あり" : verdict === "unsuitable" ? "適性なし(見送り)" : "中立";
  const scoreStr = `${score >= 0 ? "+" : ""}${(score * 100).toFixed(2)}pt`;
  return `${parts.join("；")}。適性スコア${scoreStr}(信頼度:${confidence}) → ${verdictLabel}`;
}

/**
 * 任意のレースを入力し、全モデルの適性判定・判断理由・過去条件別成績と、
 * 適性ありモデルの抽出・予想比較を一括生成する。
 */
export function inspectRaceAcrossModels(
  race: BoatRecord,
  features: B13V2RaceFeatures,
  profiles: ReadonlyMap<string, ModelAptitudeProfile>,
  modelPredictions: readonly { modelId: string; prediction: ModelPredictionSnapshot }[],
  options: { policy?: AptitudePolicy; evaluatedAt?: string; config?: AptitudeConfig } = {},
): RaceAptitudeInspection {
  const policy = options.policy ?? "positive";
  const config = options.config ?? DEFAULT_APTITUDE_CONFIG;
  const evaluatedAt = options.evaluatedAt ?? new Date().toISOString();
  const base = extractBaseRaceConditions(race, features);
  const cutoff = race.cutoff ?? `${race.date}T12:00:00+09:00`;

  const models: ModelRaceAptitude[] = [];
  for (const item of modelPredictions) {
    const profile = profiles.get(item.modelId);
    if (!profile) continue;
    const conds = extractModelRaceConditions(race, features, item.prediction);
    models.push(
      evaluateModelRaceAptitude(
        profile,
        { id: race.id, date: race.date, cutoff },
        evaluatedAt,
        conds,
        item.prediction,
        policy,
        config,
      ),
    );
  }

  // 適性スコア降順で整列
  models.sort((a, b) => b.aptitudeScore - a.aptitudeScore || a.modelId.localeCompare(b.modelId));

  // 適性あり（verdict === "suitable" または buy === true）のモデルを抽出
  const suitableModels = models.filter((m) => m.verdict === "suitable" || m.buy);

  // 適性モデル間の買い目コンセンサス
  const ticketMap = new Map<string, { models: string[]; probs: number[] }>();
  for (const m of suitableModels) {
    for (const t of m.prediction.tickets) {
      const cur = ticketMap.get(t) ?? { models: [], probs: [] };
      cur.models.push(m.modelId);
      const distP = m.prediction.distribution?.find((d) => d.combination === t)?.probability;
      if (distP !== undefined) cur.probs.push(distP);
      ticketMap.set(t, cur);
    }
  }
  const consensusTickets: ConsensusTicket[] = [...ticketMap.entries()]
    .map(([combination, info]) => ({
      combination,
      modelCount: info.models.length,
      models: info.models,
      avgProbability: info.probs.length ? info.probs.reduce((s, p) => s + p, 0) / info.probs.length : null,
    }))
    .sort((a, b) => b.modelCount - a.modelCount || (b.avgProbability ?? -1) - (a.avgProbability ?? -1) || a.combination.localeCompare(b.combination));

  // 1着最有力艇の投票分布
  const top1Map = new Map<number, string[]>();
  for (const m of suitableModels) {
    if (m.prediction.top1Boat !== null) {
      const arr = top1Map.get(m.prediction.top1Boat) ?? [];
      arr.push(m.modelId);
      top1Map.set(m.prediction.top1Boat, arr);
    }
  }
  const top1BoatVotes = [...top1Map.entries()]
    .map(([boat, ms]) => ({ boat, count: ms.length, models: ms }))
    .sort((a, b) => b.count - a.count || a.boat - b.boat);

  // 適性モデル間の買い目一致度
  const pairwiseAgreement: RaceAptitudeInspection["comparison"]["pairwiseAgreement"] = [];
  for (let i = 0; i < suitableModels.length; i++) {
    for (let j = i + 1; j < suitableModels.length; j++) {
      const a = suitableModels[i];
      const b = suitableModels[j];
      const shared = a.prediction.tickets.filter((t) => b.prediction.tickets.includes(t));
      pairwiseAgreement.push({
        modelA: a.modelId,
        modelB: b.modelId,
        overlap: shared.length,
        sharedTickets: shared,
      });
    }
  }

  return {
    version: APTITUDE_VERSION,
    inspectedAt: evaluatedAt,
    policy,
    race: {
      id: race.id,
      date: race.date,
      venue: race.venue,
      venueName: venueDisplayName(race.venue, race.venueName),
      number: race.number,
      cutoff: race.cutoff,
      entries: race.entries.map((e) => ({ boat: e.boat, name: e.name, grade: e.grade_original })),
      hasCompleteExhibition: features.hasCompleteExhibition,
      exhibitionScenario: base.scenario,
      exhibitionOrder: base.exhibitionOrder,
    },
    raceConditions: base.tags,
    models,
    suitableModels,
    comparison: {
      totalModels: models.length,
      suitableCount: models.filter((m) => m.verdict === "suitable").length,
      neutralCount: models.filter((m) => m.verdict === "neutral").length,
      unsuitableCount: models.filter((m) => m.verdict === "unsuitable").length,
      buyCount: models.filter((m) => m.buy).length,
      consensusTickets,
      top1BoatVotes,
      pairwiseAgreement,
    },
  };
}

/** 任意レースの全モデル適性判定レポートをMarkdown形式で整形する。 */
export function formatInspectionMarkdown(insp: RaceAptitudeInspection): string {
  const lines: string[] = [
    `# レース適性判定レポート: ${insp.race.date} ${insp.race.venueName}(${insp.race.venue}) ${insp.race.number}R`,
    "",
    `- レースID: \`${insp.race.id}\` / 締切: ${insp.race.cutoff ?? "不明"} / 評価ポリシー: \`${insp.policy}\``,
    `- 展示: ${insp.race.hasCompleteExhibition ? `取得済 (${insp.race.exhibitionScenario}, 進入:${insp.race.exhibitionOrder ?? "—"})` : "未取得"}`,
    `- 出走艇: ${insp.race.entries.map((e) => `${e.boat}号艇:${e.grade ?? "?"}`).join(" / ")}`,
    `- 判定サマリ: 適性あり ${insp.comparison.suitableCount} / 中立 ${insp.comparison.neutralCount} / 適性なし ${insp.comparison.unsuitableCount}（購入対象 ${insp.comparison.buyCount}/${insp.comparison.totalModels} モデル）`,
    "",
    "## 1. 全モデル適性判定一覧",
    "",
    "|モデル|判定|購入|適性スコア|信頼度|買い目|予測確率|判断理由|",
    "|---|---|---|---:|---|---|---:|---|",
    ...insp.models.map((m) => {
      const verdictJa = m.verdict === "suitable" ? "適性あり" : m.verdict === "unsuitable" ? "適性なし" : "中立";
      const scoreStr = `${m.aptitudeScore >= 0 ? "+" : ""}${(m.aptitudeScore * 100).toFixed(2)}pt`;
      return `|${m.modelId}|${verdictJa}|${m.buy ? "BUY" : "SKIP"}|${scoreStr}|${m.confidence}|${m.prediction.tickets.join(", ") || "—"}|${pct(m.prediction.probability)}|${m.summaryReason}|`;
    }),
    "",
    "## 2. 適性モデルの予想比較",
    "",
  ];

  if (insp.suitableModels.length === 0) {
    lines.push("適性あり（または購入対象）と判定されたモデルはありません。全モデル見送り（研究用予測は記録済み）。", "");
  } else {
    lines.push(
      "### 適性モデルの買い目コンセンサス",
      "",
      "|買い目|支持モデル数|平均確率|支持モデル|",
      "|---|---:|---:|---|",
      ...insp.comparison.consensusTickets.slice(0, 10).map((c) =>
        `|${c.combination}|${c.modelCount}|${pct(c.avgProbability)}|${c.models.join(", ")}|`,
      ),
      "",
      "### 1着最有力艇の票分布（適性モデル）",
      "",
      ...insp.comparison.top1BoatVotes.map((v) => `- **${v.boat}号艇**: ${v.count}モデル (${v.models.join(", ")})`),
      "",
    );
  }

  lines.push("## 3. モデル別の発火条件と過去成績（上位条件）", "");
  for (const m of insp.models) {
    const notable = [...m.matchedStrengths, ...m.matchedWeaknesses];
    const shown = notable.length > 0 ? notable.slice(0, 5) : m.matchedConditions.filter((c) => c.settled >= 20).slice(0, 3);
    if (shown.length === 0) continue;
    lines.push(
      `### ${m.modelId} (${m.verdict} / スコア ${m.aptitudeScore >= 0 ? "+" : ""}${(m.aptitudeScore * 100).toFixed(2)}pt)`,
      "",
      "|条件|区分|過去n|的中率|ROI|最大除外ROI|ベース比|縮小エッジ|前後半一致|",
      "|---|---|---:|---:|---:|---:|---:|---:|---|",
      ...shown.map((c) =>
        `|${c.label}|${c.classification}|${c.settled}|${pct(c.hitRate)}|${pct(c.roi)}|${pct(c.trimmedRoi)}|${signedPt(c.roiDiff)}|${signedPt(c.shrunkEdge)}|${c.periodConsistent ? "○" : "×"}|`,
      ),
      "",
    );
  }

  return lines.join("\n");
}
