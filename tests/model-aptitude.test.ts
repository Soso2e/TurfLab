import { describe, expect, it } from "vitest";
import { BOATS, type BoatRecord, type BoatResult, type Grade } from "../packages/shared/src/boatrace";
import { extractB13V2Features } from "../packages/shared/src/boatrace-b13-v2";
import type { StrategyForecast } from "../packages/shared/src/boatrace-strategy";
import {
  benjaminiHochberg,
  buildModelAptitudeProfile,
  evaluateDiscoveryPersistence,
  evaluateModelRaceAptitude,
  evaluateSelectionValidity,
  extractModelRaceConditions,
  formatInspectionMarkdown,
  inspectRaceAcrossModels,
  runAptitudeWalkForward,
  stripFutureRaceData,
  type AptitudeConfig,
  type ModelObservation,
} from "../packages/shared/src/aptitude";

function makeRace(
  id: string,
  date: string,
  venue: string,
  number: number,
  grades: readonly Grade[],
  cutoffHour = 15,
  withExhibition = true,
  result?: BoatResult,
): BoatRecord {
  const cutoff = `${date}T${String(cutoffHour).padStart(2, "0")}:00:00+09:00`;
  const preAt = `${date}T${String(cutoffHour - 1).padStart(2, "0")}:50:00+09:00`;
  return {
    id,
    date,
    venue,
    venueName: venue,
    number,
    cutoff,
    program: { url: `https://example.test/${id}`, fetchedAt: preAt },
    entries: BOATS.map((b, i) => ({ boat: b, name: `Racer${b}`, grade_original: grades[i] })),
    ...(withExhibition
      ? {
          exhibition: {
            evidence: { url: `https://example.test/${id}/ex`, fetchedAt: preAt },
            entries: BOATS.map((b) => ({ boat: b, course: b, st: "0.14", flying: false })),
            times: { 1: 6.72, 2: 6.78, 3: 6.80, 4: 6.82, 5: 6.84, 6: 6.86 },
          },
        }
      : {}),
    ...(result ? { result } : {}),
  };
}

function makeResult(date: string, winner: string, payoutPer100: number, fetchedAt?: string): BoatResult {
  const order = winner.split("-").map(Number);
  const rest = BOATS.filter((b) => !order.includes(b));
  return {
    evidence: { url: "https://example.test/res", fetchedAt: fetchedAt ?? `${date}T23:00:00+09:00` },
    status: "official",
    payouts: { [winner]: payoutPer100 },
    refundBoats: [],
    courses: BOATS.map((b) => ({ boat: b, course: b, st: "0.15", flying: false })),
    finishes: [...order, ...rest].map((boat, idx) => ({ boat, position: String(idx + 1) })),
  };
}

function makeObservation(
  idx: number,
  date: string,
  boat1: Grade,
  hit: boolean,
  payout: number,
  modelId = "ModelA",
): ModelObservation {
  const race = makeRace(`r-${idx}`, date, "06", 10, [boat1, "B1", "B1", "B1", "B1", "B1"]);
  const features = extractB13V2Features(race, { preCutoffExhibitionOnly: true });
  const conds = extractModelRaceConditions(race, features, { probability: 0.16, top1Boat: 1 });
  return {
    raceId: race.id,
    date,
    cutoff: race.cutoff!,
    at: `${date}T14:59:59+09:00`,
    modelId,
    tickets: ["1-2-3", "1-3-2"],
    probability: 0.16,
    distribution: [
      { combination: "1-2-3", probability: 0.10 },
      { combination: "1-3-2", probability: 0.06 },
    ],
    nativeAllowed: true,
    conditions: conds,
    outcome: {
      payout: hit ? payout : 0,
      refund: 0,
      net: (hit ? payout : 0) - 200,
      hit,
      normal: true,
      order: hit ? "1-2-3" : "4-5-6",
      logLoss: hit ? 2.3 : 5.0,
    },
  };
}

describe("model aptitude system", () => {
  it("extracts strictly pre-cutoff conditions unaffected by race results or late exhibition", () => {
    const resA = makeResult("2026-11-10", "1-2-3", 900);
    const resB = makeResult("2026-11-10", "6-5-4", 98000);
    const raceA = makeRace("r1", "2026-11-10", "06", 11, ["A1", "A2", "B1", "B1", "B1", "B2"], 15, true, resA);
    const raceB = makeRace("r1", "2026-11-10", "06", 11, ["A1", "A2", "B1", "B1", "B1", "B2"], 15, true, resB);

    const safeA = stripFutureRaceData(raceA, "2026-11-10T14:59:00+09:00");
    const safeB = stripFutureRaceData(raceB, "2026-11-10T14:59:00+09:00");
    expect(safeA.result).toBeUndefined();
    expect(safeB.result).toBeUndefined();

    const fA = extractB13V2Features(safeA, { preCutoffExhibitionOnly: true });
    const fB = extractB13V2Features(safeB, { preCutoffExhibitionOnly: true });
    const cA = extractModelRaceConditions(safeA, fA, { probability: 0.18, top1Boat: 1 });
    const cB = extractModelRaceConditions(safeB, fB, { probability: 0.18, top1Boat: 1 });
    expect(cA.map((c) => c.key)).toEqual(cB.map((c) => c.key));
    expect(cA.some((c) => c.key === "boat1:A1")).toBe(true);
    expect(cA.some((c) => c.key === "boat1:A1&race_no:late")).toBe(true);

    // 締切後の展示は stripFutureRaceData で除去される
    const lateExRace: BoatRecord = {
      ...raceA,
      exhibition: {
        ...raceA.exhibition!,
        evidence: { url: "https://example.test/late", fetchedAt: "2026-11-10T15:05:00+09:00" },
      },
    };
    const safeLate = stripFutureRaceData(lateExRace, "2026-11-10T14:59:00+09:00");
    expect(safeLate.exhibition).toBeUndefined();
  });

  it("discovers genuine strengths/weaknesses while rejecting single-outlier spikes and unstable signals", () => {
    const obs: ModelObservation[] = [];
    // 20日間 × 4R = 80R
    // A1は前半・後半とも安定して高ROI、B1は前半・後半とも安定して低ROI
    // A2は1発だけ50,000円の大穴が当たっただけの偽陽性候補
    // B2は前半だけ当たり、後半は全滅（不安定）
    let idx = 0;
    for (let d = 1; d <= 20; d++) {
      const date = `2026-11-${String(d).padStart(2, "0")}`;
      // A1: 毎回2R、50%的中・600円払戻 (ROI 150%)
      obs.push(makeObservation(idx++, date, "A1", true, 600));
      obs.push(makeObservation(idx++, date, "A1", false, 0));
      // B1: 毎回2R、全外れ (ROI 0%)
      obs.push(makeObservation(idx++, date, "B1", false, 0));
      obs.push(makeObservation(idx++, date, "B1", false, 0));
      // A2: 毎回2R、初日1回だけ50,000円の大穴（最大払戻除外でROI 0%）
      obs.push(makeObservation(idx++, date, "A2", d === 1, d === 1 ? 50000 : 0));
      obs.push(makeObservation(idx++, date, "A2", false, 0));
      // B2: 前半10日は全的中(600円)、後半10日は全外れ（前後半不一致）
      obs.push(makeObservation(idx++, date, "B2", d <= 10, d <= 10 ? 600 : 0));
      obs.push(makeObservation(idx++, date, "B2", false, 0));
    }

    const profile = buildModelAptitudeProfile("ModelA", "ModelA", "candidate", "2026-11-21", obs);
    expect(profile.conditions["boat1:A1"].classification).toBe("strength");
    expect(profile.conditions["boat1:B1"].classification).toBe("weakness");
    // 1発大穴のA2は得意条件にならない（最大払戻除外＋キャップでブロック）
    expect(profile.conditions["boat1:A2"].classification).not.toBe("strength");
    // 前後半不一致のB2は得意条件にならない
    expect(profile.conditions["boat1:B2"].periodConsistent).toBe(false);
    expect(profile.conditions["boat1:B2"].classification).not.toBe("strength");

    // 独立検証期間での再現率チェック
    const valObs: ModelObservation[] = [];
    for (let d = 21; d <= 30; d++) {
      const date = `2026-11-${String(d).padStart(2, "0")}`;
      valObs.push(makeObservation(idx++, date, "A1", true, 600));
      valObs.push(makeObservation(idx++, date, "A1", false, 0));
      valObs.push(makeObservation(idx++, date, "B1", false, 0));
      valObs.push(makeObservation(idx++, date, "B1", false, 0));
    }
    const persistence = evaluateDiscoveryPersistence(profile, valObs);
    expect(persistence.strengthPersistenceRate).toBe(1);
    expect(persistence.weaknessPersistenceRate).toBe(1);
  });

  it("computes Benjamini-Hochberg FDR q-values monotonically within [0, 1]", () => {
    const q = benjaminiHochberg([
      { key: "a", p: 0.001 },
      { key: "b", p: 0.02 },
      { key: "c", p: 0.03 },
      { key: "d", p: 0.8 },
    ]);
    expect(q.get("a")!).toBeCloseTo(0.004, 6);
    expect(q.get("b")!).toBeLessThanOrEqual(q.get("c")!);
    expect(q.get("d")!).toBeLessThanOrEqual(1);
  });

  it("evaluates each model independently on the same race and compares suitable models", () => {
    const obsA: ModelObservation[] = [];
    const obsB: ModelObservation[] = [];
    let idx = 0;
    for (let d = 1; d <= 20; d++) {
      const date = `2026-11-${String(d).padStart(2, "0")}`;
      // ModelAはA1が得意・B1が苦手
      obsA.push(makeObservation(idx++, date, "A1", true, 700, "ModelA"));
      obsA.push(makeObservation(idx++, date, "A1", false, 0, "ModelA"));
      obsA.push(makeObservation(idx++, date, "B1", false, 0, "ModelA"));
      obsA.push(makeObservation(idx++, date, "B1", false, 0, "ModelA"));
      // ModelBは逆にA1が苦手・B1が得意
      obsB.push(makeObservation(idx++, date, "A1", false, 0, "ModelB"));
      obsB.push(makeObservation(idx++, date, "A1", false, 0, "ModelB"));
      obsB.push(makeObservation(idx++, date, "B1", true, 700, "ModelB"));
      obsB.push(makeObservation(idx++, date, "B1", false, 0, "ModelB"));
    }

    const profA = buildModelAptitudeProfile("ModelA", "Model A", "main", "2026-11-21", obsA);
    const profB = buildModelAptitudeProfile("ModelB", "Model B", "candidate", "2026-11-21", obsB);
    const profiles = new Map([["ModelA", profA], ["ModelB", profB]]);

    // 1号艇A1のレースを入力 → ModelAは適性あり、ModelBは適性なし
    const targetRace = makeRace("target-1", "2026-11-22", "06", 10, ["A1", "B1", "B1", "B1", "B1", "B1"]);
    const features = extractB13V2Features(targetRace, { preCutoffExhibitionOnly: true });
    const insp = inspectRaceAcrossModels(
      targetRace,
      features,
      profiles,
      [
        {
          modelId: "ModelA",
          prediction: {
            tickets: ["1-2-3", "1-3-2"],
            probability: 0.16,
            top1Boat: 1,
            top5: [{ combination: "1-2-3", probability: 0.10 }],
            nativeAllowed: true,
            distribution: [{ combination: "1-2-3", probability: 0.10 }, { combination: "1-3-2", probability: 0.06 }],
          },
        },
        {
          modelId: "ModelB",
          prediction: {
            tickets: ["2-1-3", "3-1-2"],
            probability: 0.16,
            top1Boat: 2,
            top5: [{ combination: "2-1-3", probability: 0.09 }],
            nativeAllowed: true,
            distribution: [{ combination: "2-1-3", probability: 0.09 }, { combination: "3-1-2", probability: 0.07 }],
          },
        },
      ],
      { policy: "positive", evaluatedAt: "2026-11-22T14:59:00+09:00" },
    );

    const resA = insp.models.find((m) => m.modelId === "ModelA")!;
    const resB = insp.models.find((m) => m.modelId === "ModelB")!;
    expect(resA.verdict).toBe("suitable");
    expect(resA.buy).toBe(true);
    expect(resB.verdict).toBe("unsuitable");
    expect(resB.buy).toBe(false);
    expect(insp.suitableModels.map((m) => m.modelId)).toEqual(["ModelA"]);
    expect(insp.comparison.consensusTickets[0].combination).toBe("1-2-3");

    const md = formatInspectionMarkdown(insp);
    expect(md).toContain("ModelA");
    expect(md).toContain("ModelB");
    expect(md).toContain("適性モデルの予想比較");
  });

  it("prevents future result leakage in walk-forward backtest and records counterfactual skips", () => {
    const races = new Map<string, BoatRecord>();
    const results = new Map<string, BoatResult[]>();
    const resultsMutated = new Map<string, BoatResult[]>();
    const forecasts: StrategyForecast[] = [];

    // 14日分の合成データ（各日6R）
    for (let d = 1; d <= 14; d++) {
      const date = `2026-11-${String(d).padStart(2, "0")}`;
      for (let rNo = 1; rNo <= 6; rNo++) {
        const id = `${date}-06-${rNo}`;
        const b1: Grade = rNo <= 3 ? "A1" : "B1";
        const race = makeRace(id, date, "06", rNo, [b1, "B1", "B1", "B1", "B1", "B1"]);
        races.set(id, race);
        // A1は当たり、B1は外れ
        const res = makeResult(date, b1 === "A1" ? "1-2-3" : "4-5-6", b1 === "A1" ? 700 : 1200);
        results.set(id, [res]);
        // 最終日(14日)の結果だけを改変したコピー（14日の事前判定に影響してはならない）
        const resMut = d === 14 ? makeResult(date, "6-5-4", 99000) : res;
        resultsMutated.set(id, [resMut]);

        forecasts.push({
          raceId: id,
          date,
          cutoff: race.cutoff!,
          at: `${date}T14:59:59+09:00`,
          modelId: "B01",
          tickets: ["1-2-3", "1-3-2"],
          probability: null,
          distribution: null,
          existingScore: 0.5,
          existingAllowed: true,
          modelScore: 0.5,
          nativeAllowed: true,
          conditions: [`venue:06`, `boat1:${b1}`],
        });
      }
    }

    const cfg: AptitudeConfig = {
      payoutCapYen: 3000,
      minSamplesOrder1: 10,
      minSamplesOrder2: 15,
      priorWeightOrder1: 10,
      priorWeightOrder2: 15,
      edgeThreshold: 0.03,
      suitableScoreThreshold: 0.02,
      unsuitableScoreThreshold: -0.02,
      minProfileSamples: 20,
    };

    const wf1 = runAptitudeWalkForward(forecasts, races, results, { from: "2026-11-08", to: "2026-11-14", config: cfg });
    const wf2 = runAptitudeWalkForward(forecasts, races, resultsMutated, { from: "2026-11-08", to: "2026-11-14", config: cfg });

    // 最終日の結果を改変しても、最終日の事前適性スコア・購入判断は1ビットも変わらない（リークゼロ）
    const day14_1 = wf1.records.filter((r) => r.date === "2026-11-14");
    const day14_2 = wf2.records.filter((r) => r.date === "2026-11-14");
    expect(day14_1.length).toBe(6);
    expect(day14_1.map((r) => ({ id: r.raceId, score: r.aptitudeScore, verdict: r.verdict, buy: r.policyDecisions.positive.buy })))
      .toEqual(day14_2.map((r) => ({ id: r.raceId, score: r.aptitudeScore, verdict: r.verdict, buy: r.policyDecisions.positive.buy })));

    // 見送り対象も含め全件記録されている
    expect(wf1.totalRecords).toBe(7 * 6);
    const posReport = wf1.aptitudeReports.find((r) => r.modelId === "B01" && r.policy === "positive")!;
    expect(posReport.validity.adopted.settled).toBeGreaterThan(0);
    expect(posReport.validity.skipped.settled).toBeGreaterThan(0);
    expect(posReport.validity.roiLift!).toBeGreaterThan(0);
    // 対照群比較が生成されている
    expect(wf1.controlComparison.length).toBe(1);
    expect(wf1.controlStrategyCount).toBe(13); // 1モデル × 13戦略
  });

  it("evaluates selection validity counterfactual metrics accurately", () => {
    const prof = buildModelAptitudeProfile("M1", "M1", "main", "2026-11-20", []);
    const eval1 = evaluateModelRaceAptitude(
      prof,
      { id: "r1", date: "2026-11-21", cutoff: "2026-11-21T15:00:00+09:00" },
      "2026-11-21T14:59:00+09:00",
      [],
      { tickets: ["1-2-3", "1-3-2"], probability: 0.12, top1Boat: 1, top5: [], nativeAllowed: true, distribution: null },
      "positive",
    );
    expect(eval1.decisionReason).toBe("warmup");

    const val = evaluateSelectionValidity("M1", "positive", [], new Map());
    expect(val.adopted.settled).toBe(0);
    expect(val.roiLift).toBeNull();
  });
});
