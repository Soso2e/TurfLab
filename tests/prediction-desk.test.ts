import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MemoryRepository } from "../packages/shared/src/repository";
import {
  DEFAULT_PREDICTION_DESK_MODELS,
  MODEL_WEIGHT_UPDATE_MIN_UNUSED_RACES,
  PREDICTION_RULES_DOC_PATH,
  PREDICTION_SYSTEM_PROMPT_DOC_PATH,
  TRIO_PAYOUT_EXCLUSION_THRESHOLD_YEN,
  buildPredictionDeskPrompt,
  canProposeModelWeightUpdate,
  evaluateLearningExclusion,
  evaluatePredictionChecklist,
  normalizeRaceInput,
  parsePredictionDeskOutput,
  toManualRecordPayload,
} from "../packages/shared/src/prediction-desk";
import {
  PredictionDeskStore,
  type PredictionDeskStorage,
} from "../workers/api/src/prediction-desk";
import { recordManualResult } from "../workers/api/src/manual-flow";
import {
  invokeWithQuotaFallback,
  resolvePredictionDeskModelCandidates,
  runPredictionDeskJob,
} from "../scripts/prediction-desk-runner";

const PRE_START = "2026-12-26T06:00:00.000Z"; // 15:00 JST (before 16:00 JST)
const RESULT_TIME = "2026-12-26T07:30:00.000Z"; // 16:30 JST

function createMemoryDeskStorage(): PredictionDeskStorage {
  const map = new Map<string, unknown>();
  return {
    async get<T = unknown>(key: string) {
      return map.get(key) as T | undefined;
    },
    async put<T = unknown>(key: string, value: T) {
      map.set(key, structuredClone(value));
    },
  };
}

function sampleCompleteRaceInput(overrides: Record<string, unknown> = {}) {
  return {
    date_jst: "2026-12-26",
    track: "高知",
    race_no: 11,
    race_name: "テスト特別",
    scheduled_start_at_jst: "2026-12-26T16:00:00+09:00",
    surface: "ダート",
    distance_m: 1400,
    race_class: "C1",
    is_final_race: false,
    going: "稍重",
    weather: "晴",
    trends: "内前有利。上がり3Fの持続戦。",
    pace_note: "逃げ1頭で平均〜ややスロー想定",
    source: "NAR公式出馬表",
    source_url: "https://www.keiba.go.jp/",
    retrieved_at: "2026-12-26T14:30:00+09:00",
    horses: [
      {
        horse_number: 1,
        horse_name: "テストアルファ",
        jockey: "赤岡修次",
        draw_number: 1,
        weight_kg: 56,
        odds: 2.8,
        index_score: 78,
        recent_runs: "前走高知1400m 1着",
        aptitude: "高知ダート1400m 3-1-0-0",
        running_style: "先行",
        experience_note: "重賞経験あり",
        distance_record: "3-1-0-0",
      },
      {
        horse_number: 2,
        horse_name: "テストブラボー",
        jockey: "宮川実",
        draw_number: 2,
        weight_kg: 56,
        odds: 4.5,
        index_score: 73,
        recent_runs: "前走高知1400m 2着",
        aptitude: "稍重巧者",
        running_style: "逃げ",
        experience_note: "高知在籍10戦",
        distance_record: "2-3-1-1",
      },
      {
        horse_number: 3,
        horse_name: "テストチャーリー",
        jockey: "永森大智",
        draw_number: 3,
        weight_kg: 55,
        odds: 7.2,
        index_score: 69,
        recent_runs: "前走高知1300m 3着",
        aptitude: "差し脚堅実",
        running_style: "差し",
        experience_note: "距離延長歓迎",
        distance_record: "1-2-2-2",
      },
      {
        horse_number: 4,
        horse_name: "テストデルタ",
        jockey: "林謙佑",
        draw_number: 4,
        weight_kg: 54,
        odds: 15.0,
        index_score: 64,
        recent_runs: "前走高知1400m 4着",
        aptitude: "内枠なら浮上",
        running_style: "中団",
        experience_note: "叩き2戦目",
        distance_record: "0-1-2-3",
      },
    ],
    ...overrides,
  };
}

function samplePukupukutanOutput(overrides: Record<string, unknown> = {}) {
  return {
    bet_pattern: "pukupukutan",
    axis: [{ horse_number: 1, horse_name: "テストアルファ", reason: "指数・距離実績ともに最上位" }],
    partners: [
      { horse_number: 2, horse_name: "テストブラボー", reason: "単騎逃げ残り濃厚" },
      { horse_number: 3, horse_name: "テストチャーリー", reason: "末脚安定で3着候補" },
    ],
    longshots: [{ horse_number: 4, horse_name: "テストデルタ", reason: "内枠立ち回りで展開ハマり期待" }],
    bets: [
      { ticket_type: "trio", selections: [1, 2, 3], suggested_amount_yen: 100, bucket: "solid", reason: "本線三連複" },
      { ticket_type: "trio", selections: [1, 2, 4], suggested_amount_yen: 100, bucket: "longshot", reason: "ワンチャン三連複" },
      { ticket_type: "trifecta", selections: [1, 2, 3], suggested_amount_yen: 100, bucket: "trifecta_bonus", reason: "ぷくぷくたん三連単" },
    ],
    rationale: "指数と経験・距離実績の両輪で1番軸。最後にオッズを確認しても妙味十分。",
    trend_summary: "稍重で内前有利のトラックバイアス。",
    pace_scenario: {
      pace: "middle",
      summary: "2番が逃げ、1番が番手から抜け出す。",
      favored: [1, 2],
      unfavored: [3],
    },
    risks: ["2番が競られた場合のハイペース化"],
    missing_data: [],
    is_provisional: false,
    odds_reviewed_last: true,
    real_money: false,
    ...overrides,
  };
}

describe("prediction-desk docs", () => {
  it("keeps live rule and system prompt documents with required poire principles", async () => {
    const [rules, prompt] = await Promise.all([
      readFile(path.join(process.cwd(), PREDICTION_RULES_DOC_PATH), "utf8"),
      readFile(path.join(process.cwd(), PREDICTION_SYSTEM_PROMPT_DOC_PATH), "utf8"),
    ]);

    for (const word of [
      "三連複",
      "1軸6点",
      "2軸",
      "軸2",
      "硬い3+ワンチャン3",
      "4頭ボックス",
      "ぷくぷくたん",
      "オッズは最後",
      "暫定",
      "11,000円超",
      "ファイナル",
      "30レース以上",
      "自動変更は禁止",
    ]) {
      expect(rules).toContain(word);
    }
    expect(prompt).toContain("pukupukutan");
    expect(prompt).toContain("is_provisional");
    expect(prompt).toContain("real_money");
  });
});

describe("prediction-desk checklist, prompt ordering, and governance", () => {
  it("evaluates complete vs missing checklist and forces provisional flag", () => {
    const complete = normalizeRaceInput(sampleCompleteRaceInput());
    const okChecklist = evaluatePredictionChecklist(complete);
    expect(okChecklist.complete).toBe(true);
    expect(okChecklist.is_provisional).toBe(false);

    const incomplete = normalizeRaceInput(
      sampleCompleteRaceInput({ going: null, trends: null, retrieved_at: null }),
    );
    const ngChecklist = evaluatePredictionChecklist(incomplete);
    expect(ngChecklist.complete).toBe(false);
    expect(ngChecklist.is_provisional).toBe(true);
    expect(ngChecklist.missing_items.length).toBeGreaterThanOrEqual(3);

    const parsed = parsePredictionDeskOutput(
      samplePukupukutanOutput({ is_provisional: false }),
      incomplete,
      ngChecklist,
    );
    expect(parsed.is_provisional).toBe(true);
    expect(parsed.real_money).toBe(false);
    expect(parsed.auto_weight_update).toBe(false);
  });

  it("places odds section after evaluation data in assembled prompt", () => {
    const race = normalizeRaceInput(sampleCompleteRaceInput());
    const prompt = buildPredictionDeskPrompt({
      rulesMarkdown: "# ルール",
      systemPromptMarkdown: "# システム",
      raceInput: race,
    });
    const horseDataIndex = prompt.indexOf("# 出走馬データ表（オッズ除外");
    const oddsIndex = prompt.indexOf("# 【最後に参照】オッズ一覧");
    expect(horseDataIndex).toBeGreaterThan(-1);
    expect(oddsIndex).toBeGreaterThan(horseDataIndex);
  });

  it("excludes trio payout > 11000 and final races from learning", () => {
    expect(TRIO_PAYOUT_EXCLUSION_THRESHOLD_YEN).toBe(11_000);
    expect(
      evaluateLearningExclusion({ trio_payout_per_100_yen: 11_000, is_final_race: false }).excluded,
    ).toBe(false);
    const over = evaluateLearningExclusion({ trio_payout_per_100_yen: 11_010, is_final_race: false });
    expect(over.excluded).toBe(true);
    expect(over.bucket).toBe("high_payout_outlier");

    const finalRace = evaluateLearningExclusion({ trio_payout_per_100_yen: 1_500, is_final_race: true });
    expect(finalRace.excluded).toBe(true);
    expect(finalRace.bucket).toBe("final_race");
  });

  it("forbids automatic model weight updates and requires 30 unused races + human approval", () => {
    expect(MODEL_WEIGHT_UPDATE_MIN_UNUSED_RACES).toBe(30);
    const g1 = canProposeModelWeightUpdate({ unused_race_count: 29, human_approved: true });
    expect(g1.auto_update_allowed).toBe(false);
    expect(g1.can_propose_manual_update).toBe(false);

    const g2 = canProposeModelWeightUpdate({ unused_race_count: 30, human_approved: false });
    expect(g2.auto_update_allowed).toBe(false);
    expect(g2.can_propose_manual_update).toBe(false);

    const g3 = canProposeModelWeightUpdate({ unused_race_count: 30, human_approved: true });
    expect(g3.auto_update_allowed).toBe(false);
    expect(g3.can_propose_manual_update).toBe(true);
  });

  it("warns when pukupukutan bet composition deviates from 2 trio + 1 trifecta", () => {
    const race = normalizeRaceInput(sampleCompleteRaceInput());
    const parsed = parsePredictionDeskOutput(
      samplePukupukutanOutput({
        bets: [
          { ticket_type: "trio", selections: [1, 2, 3], suggested_amount_yen: 100, bucket: "solid", reason: "test" },
        ],
      }),
      race,
    );
    expect(parsed.pattern_warnings.length).toBeGreaterThan(0);
    expect(parsed.pattern_warnings[0]).toContain("ぷくぷくたん");
  });
});

describe("prediction-desk runner model selection and fallback", () => {
  it("orders default Antigravity Helium -> Hydrogen -> Codex fallback", () => {
    const candidates = resolvePredictionDeskModelCandidates(undefined, {});
    expect(candidates[0]).toEqual({ provider: "gemini", model: DEFAULT_PREDICTION_DESK_MODELS[0] });
    expect(candidates[1]).toEqual({ provider: "gemini", model: DEFAULT_PREDICTION_DESK_MODELS[1] });
    expect(candidates[2]?.provider).toBe("codex");
  });

  it("falls back automatically when primary model hits quota error", async () => {
    const candidates = resolvePredictionDeskModelCandidates("gemini-4-helium-medium", {});
    const invoked = await invokeWithQuotaFallback({
      directory: ".tmp/test-fallback",
      prompt: "test",
      candidates,
      deps: {
        geminiRunner: async (_dir, _prompt, model) => {
          if (model === "gemini-4-helium-medium") {
            throw new Error("QUOTA_EXHAUSTED");
          }
          return samplePukupukutanOutput();
        },
        codexRunner: async () => {
          throw new Error("SHOULD_NOT_BE_CALLED");
        },
      },
    });
    expect(invoked.selected_model).toBe("gemini-4-hydrogen-medium");
    expect(invoked.selected_provider).toBe("gemini");
    expect(invoked.model_selection_log[0]).toContain("QUOTA_EXHAUSTED");
    expect(invoked.model_selection_log[1]).toContain(":ok");
  });

  it("runs full job using live repo docs and builds manual record payload", async () => {
    const result = await runPredictionDeskJob({
      rawRaceInput: sampleCompleteRaceInput(),
      workDir: ".tmp/test-run",
      jobId: "desk-test-1",
      now: PRE_START,
      deps: {
        geminiRunner: async () => samplePukupukutanOutput(),
      },
    });
    expect(result.output.bet_pattern).toBe("pukupukutan");
    expect(result.manual_record_payload.prediction).toBeTruthy();
    expect(Array.isArray(result.manual_record_payload.bets)).toBe(true);
    expect((result.manual_record_payload.bets as unknown[]).length).toBe(3);
  });
});

describe("prediction-desk API job lifecycle and manual record / settlement / review integration", () => {
  it("creates, claims, completes a job and links into manual record, settlement, and review", async () => {
    const storage = createMemoryDeskStorage();
    const store = new PredictionDeskStore(storage);
    const repo = new MemoryRepository();

    const statusRes = await store.route(
      new Request("https://local/api/prediction-desk/status", { method: "GET" }),
      { repo, now: PRE_START },
    );
    const statusJson = (await statusRes.json()) as Record<string, unknown>;
    expect(statusJson.real_money).toBe(false);
    expect(statusJson.auto_weight_update).toBe(false);

    const previewRes = await store.route(
      new Request("https://local/api/prediction-desk/preview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ race_input: sampleCompleteRaceInput() }),
      }),
      { repo, now: PRE_START },
    );
    expect(previewRes.status).toBe(200);
    const previewJson = (await previewRes.json()) as Record<string, unknown>;
    expect(typeof previewJson.prompt).toBe("string");

    const createRes = await store.route(
      new Request("https://local/api/prediction-desk/jobs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          job_id: "desk-e2e-1",
          race_input: sampleCompleteRaceInput(),
          producer: "prediction-desk",
        }),
      }),
      { repo, now: PRE_START },
    );
    expect(createRes.status).toBe(201);

    const claimRes = await store.route(
      new Request("https://local/api/prediction-desk/jobs/claim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ worker_id: "test-worker" }),
      }),
      { repo, now: PRE_START },
    );
    const claimJson = (await claimRes.json()) as { job: { job_id: string; status: string } };
    expect(claimJson.job.job_id).toBe("desk-e2e-1");
    expect(claimJson.job.status).toBe("running");

    const completeRes = await store.route(
      new Request("https://local/api/prediction-desk/jobs/desk-e2e-1/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          selected_model: "gemini-4-helium-medium",
          model_selection_log: ["gemini:gemini-4-helium-medium:ok"],
          output: samplePukupukutanOutput(),
          register_manual_record: true,
        }),
      }),
      { repo, now: PRE_START },
    );
    expect(completeRes.status).toBe(200);
    const completed = (await completeRes.json()) as {
      status: string;
      manual_record_result: { status: string; race: { race_id: string }; bets: unknown[] };
    };
    expect(completed.status).toBe("completed");
    expect(completed.manual_record_result.status).toBe("complete");
    expect(completed.manual_record_result.bets.length).toBe(3);

    const raceId = completed.manual_record_result.race.race_id;
    const settled = await recordManualResult(
      repo,
      {
        race_id: raceId,
        finish_order: [[1], [2], [3], [4]],
        payouts: [
          { ticket_type: "trio", selections: [1, 2, 3], payout_per_100_yen: 1200 },
          { ticket_type: "trifecta", selections: [1, 2, 3], payout_per_100_yen: 4800 },
        ],
        review: {
          observations: ["1番軸・2番相手・3番3着で的中"],
          hypotheses: ["稍重の内前有利が効いた"],
        },
      },
      RESULT_TIME,
    );
    expect(settled.status).toBe("complete");
    expect(settled.review).toBeTruthy();

    // Ensure direct payload conversion stays compatible.
    const manualPayload = toManualRecordPayload(
      normalizeRaceInput(sampleCompleteRaceInput()),
      parsePredictionDeskOutput(samplePukupukutanOutput(), normalizeRaceInput(sampleCompleteRaceInput())),
    );
    expect(manualPayload.race).toBeTruthy();
  });

  it("records failed job cleanly", async () => {
    const store = new PredictionDeskStore(createMemoryDeskStorage());
    await store.createJob(
      { job_id: "desk-fail-1", race_input: sampleCompleteRaceInput() },
      PRE_START,
    );
    const failRes = await store.route(
      new Request("https://local/api/prediction-desk/jobs/desk-fail-1/fail", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ error: "QUOTA_EXHAUSTED" }),
      }),
      { now: PRE_START },
    );
    expect(failRes.status).toBe(200);
    const failed = (await failRes.json()) as { status: string; error: string };
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe("QUOTA_EXHAUSTED");
  });
});
