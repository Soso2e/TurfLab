import { describe, expect, it } from "vitest";
import {
  DEFAULT_JOINT_MODELS,
  SAFETY_FLAGS,
  STRATEGY_IDS,
  classifyRaceExclusion,
  diagnoseRaceSelection,
  estimateTrioProbabilities,
  evaluateStrategyResults,
  isKnownDesignCase,
  normalizeTrio,
  selectTrioTickets,
  type OptimizerHorse,
} from "../packages/shared/src/horse-ticket-optimizer";

function makeSampleHorses(): OptimizerHorse[] {
  return [
    { horse_number: 1, score: 82, components: { ability: 85, course: 80, pace: 78, going: 80, draw_weight: 82, horse_jockey_course: 84 }, running_style: "front" },
    { horse_number: 2, score: 77, components: { ability: 78, course: 76, pace: 74, going: 75, draw_weight: 78, horse_jockey_course: 79 }, running_style: "stalker" },
    { horse_number: 3, score: 73, components: { ability: 72, course: 74, pace: 76, going: 72, draw_weight: 71, horse_jockey_course: 72 }, running_style: "closer" },
    { horse_number: 4, score: 69, components: { ability: 68, course: 70, pace: 72, going: 69, draw_weight: 68, horse_jockey_course: 67 }, running_style: "front" },
    { horse_number: 5, score: 64, components: { ability: 63, course: 64, pace: 68, going: 65, draw_weight: 62, horse_jockey_course: 62 }, running_style: "stalker" },
    { horse_number: 6, score: 58, components: { ability: 58, course: 57, pace: 60, going: 59, draw_weight: 56, horse_jockey_course: 58 }, running_style: "closer" },
  ];
}

describe("horse-ticket-optimizer", () => {
  it("keeps strict safety flags (no odds, no popularity, no real money, no auto weight update)", () => {
    expect(SAFETY_FLAGS).toEqual({
      real_money: false,
      auto_weight_update: false,
      uses_odds: false,
      uses_popularity: false,
      martingale_allowed: false,
    });
  });

  it("excludes known design cases (Arima 2026-12-27 and Saga 6R 2026-12-27)", () => {
    expect(
      isKnownDesignCase({
        race_id: "arima",
        date_jst: "2026-12-27",
        track: "中山",
        race_no: 11,
        race_name: "有馬記念",
      }),
    ).toBe(true);
    expect(
      isKnownDesignCase({
        race_id: "saga-6",
        date_jst: "2026-12-27",
        track: "佐賀",
        race_no: 6,
        race_name: "C2",
      }),
    ).toBe(true);
    expect(
      classifyRaceExclusion(
        { race_id: "normal-1", date_jst: "2026-12-20", track: "大井", race_no: 5, race_name: "C1" },
        12500,
      ),
    ).toBe("high_payout_outlier");
    expect(
      classifyRaceExclusion(
        { race_id: "final-1", date_jst: "2026-12-20", track: "高知", race_no: 12, race_name: "ファイナルレース" },
        2000,
      ),
    ).toBe("final_race");
  });

  it("estimates normalized trio probabilities summing to 1 across all joint models", () => {
    const horses = makeSampleHorses();
    for (const cfg of Object.values(DEFAULT_JOINT_MODELS)) {
      const est = estimateTrioProbabilities(horses, cfg);
      expect(est.trios.length).toBe(20); // C(6, 3)
      const total = est.trios.reduce((s, t) => s + t.probability, 0);
      expect(total).toBeCloseTo(1, 5);
    }
    const harv = estimateTrioProbabilities(horses, DEFAULT_JOINT_MODELS.harville);
    const henery = estimateTrioProbabilities(horses, DEFAULT_JOINT_MODELS.henery_discount);
    // Henery割引はHarvilleより最上位馬の3着内過信を緩和する
    expect(henery.top3.get(1)!).toBeLessThan(harv.top3.get(1)!);
  });

  it("selects unique, bounded trio tickets for all strategies on identical pre-race predictions", () => {
    const horses = makeSampleHorses();
    for (const strategy of STRATEGY_IDS) {
      const sel = selectTrioTickets(horses, strategy, 6, DEFAULT_JOINT_MODELS.harville);
      expect(sel.tickets.length).toBeGreaterThan(0);
      expect(sel.tickets.length).toBeLessThanOrEqual(6);
      const keys = sel.tickets.map((t) => t.key);
      expect(new Set(keys).size).toBe(keys.length);
      expect(sel.safety.real_money).toBe(false);
      expect(sel.safety.uses_odds).toBe(false);
    }
    // 2軸流しは上位2頭(1, 2)を必ず含む
    const axis2 = selectTrioTickets(horses, "axis2", 4, DEFAULT_JOINT_MODELS.harville);
    expect(axis2.tickets.every((t) => t.selections.includes(1) && t.selections.includes(2))).toBe(true);
    // normalizeTrio は昇順正規化する
    expect(normalizeTrio([12, 4, 6])).toEqual([4, 6, 12]);
  });

  it("evaluates hit rate, ROI, drawdown, losing streak, and top1 outlier dependence accurately", () => {
    const horses = makeSampleHorses();
    const sel = selectTrioTickets(horses, "axis1", 1, DEFAULT_JOINT_MODELS.harville); // 1-2-3 only (100 yen/race)
    const metrics = evaluateStrategyResults(
      [
        {
          outcome: { race: { race_id: "r1", date_jst: "2026-12-01" }, actual_top3: [4, 5, 6], trio_payout_per_100_yen: 3000, predicted_axis: 1 },
          selection: sel,
        },
        {
          outcome: { race: { race_id: "r2", date_jst: "2026-12-02" }, actual_top3: [3, 1, 2], trio_payout_per_100_yen: 500, predicted_axis: 1 },
          selection: sel,
        },
        {
          outcome: { race: { race_id: "r3", date_jst: "2026-12-03" }, actual_top3: [2, 4, 6], trio_payout_per_100_yen: 1200, predicted_axis: 1 },
          selection: sel,
        },
      ],
      { strategy: "axis1", model_id: "harville", target_tickets: 1 },
    );
    expect(metrics.played_races).toBe(3);
    expect(metrics.hit_count).toBe(1);
    expect(metrics.total_stake_yen).toBe(300);
    expect(metrics.total_payout_yen).toBe(500);
    expect(metrics.roi).toBeCloseTo(166.67, 1);
    expect(metrics.roi_excl_top1).toBe(0);
    expect(metrics.top1_payout_share).toBe(1);
    expect(metrics.max_losing_streak).toBe(1);
    expect(metrics.max_drawdown_yen).toBe(100);
  });

  it("diagnoses skip recommendation for completely flat fields without using odds", () => {
    const flat: OptimizerHorse[] = Array.from({ length: 12 }, (_, idx) => ({
      horse_number: idx + 1,
      score: 50,
    }));
    const diag = diagnoseRaceSelection(flat);
    expect(diag.skip_recommended).toBe(true);
    expect(diag.recommended_band).toBe("skip");
  });
});
