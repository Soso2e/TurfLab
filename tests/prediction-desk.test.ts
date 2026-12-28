import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MemoryRepository } from "../packages/shared/src/repository";
import {
  DEFAULT_PREDICTION_DESK_MODELS,
  MODEL_WEIGHT_UPDATE_MIN_UNUSED_RACES,
  PREDICTION_RULES_DOC_PATH,
  PREDICTION_SYSTEM_PROMPT_DOC_PATH,
  TRIO_PAYOUT_EXCLUSION_THRESHOLD_YEN,
  buildPredictionComparison,
  buildPredictionDeskChatPrompt,
  buildPredictionDeskPrompt,
  canProposeModelWeightUpdate,
  evaluateLearningExclusion,
  evaluatePredictionChecklist,
  normalizeRaceInput,
  parsePredictionDeskChatOutput,
  parsePredictionDeskOutput,
  predictionDeskRaceKey,
  toManualRecordPayload,
} from "../packages/shared/src/prediction-desk";
import {
  PredictionDeskStore,
  type PredictionDeskStorage,
} from "../workers/api/src/prediction-desk";
import { recordManualResult } from "../workers/api/src/manual-flow";
import {
  acquireWorkerLock,
  computeBackoffMs,
  invokeWithQuotaFallback,
  releaseWorkerLock,
  resolvePredictionDeskModelCandidates,
  runPredictionDeskChatJob,
  runPredictionDeskJob,
  runWorkerLoop,
} from "../scripts/prediction-desk-runner";
import {
  PredictionDeskPanel,
  buildRaceInputFromDetail,
} from "../apps/web/src/PredictionDeskPanel";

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
  it("accepts a two-horse quinella and rejects three horses on it", () => {
    const race = normalizeRaceInput(sampleCompleteRaceInput());
    const checklist = evaluatePredictionChecklist(race);
    const bet = { ticket_type: "quinella", selections: [2, 1], suggested_amount_yen: 100, bucket: "solid", reason: "上位2頭" };
    const output = parsePredictionDeskOutput(samplePukupukutanOutput({ bet_pattern: "custom", bets: [bet] }), race, checklist);
    expect(output.bets[0]).toMatchObject({ ticket_type: "quinella", selections: [1, 2] });
    expect(() => parsePredictionDeskOutput(
      samplePukupukutanOutput({ bet_pattern: "custom", bets: [{ ...bet, selections: [1, 2, 3] }] }), race, checklist,
    )).toThrow("2頭");
  });

  it("hands stored past runs to the AI without the race's own result, odds or popularity", () => {
    const run = (run_date_jst: string, finish_position: number) => ({
      run_date_jst, finish_position, track: "高知", surface: "dirt", distance_m: 1400, field_size: 10, going: "良",
      finish_time_s: 91.2, last_3f_s: 39.5, corner_positions_json: [3, 2], popularity: 7, win_odds: 45.6,
    });
    const built = buildRaceInputFromDetail({
      race: { race_date_jst: "2026-12-26", track: "高知", race_no: 11, race_name: "テスト" },
      entries: [
        { horse_number: 1, horse_name: "アルファ", past3: [run("2026-11-01", 4), run("2026-12-26", 1), run("2026-12-05", 2)] },
        { horse_number: 2, horse_name: "ブラボー", past3: [] },
      ],
    });
    const text = built.horses[0].recent_runs!;
    expect(text.startsWith("2026-12-05 高知ダ1400m 良 2着/10頭 91.2秒 上がり39.5 通過3-2 / 2026-11-01")).toBe(true);
    expect(text).not.toContain("2026-12-26");
    expect(text).not.toMatch(/45\.6|人気/);
    expect(built.horses[0].unconfirmed_fields).not.toContain("recent_runs");
    expect(built.horses[1].unconfirmed_fields).toContain("recent_runs");
  });

  it("orders default Antigravity Helium -> Hydrogen -> Codex fallback", () => {
    const candidates = resolvePredictionDeskModelCandidates(undefined, {});
    expect(candidates[0]).toEqual({ provider: "gemini", model: DEFAULT_PREDICTION_DESK_MODELS[0] });
    expect(candidates[1]).toEqual({ provider: "gemini", model: DEFAULT_PREDICTION_DESK_MODELS[1] });
    expect(candidates[2]?.provider).toBe("codex");
  });

  it("falls back automatically when primary model hits quota error", async () => {
    const candidates = resolvePredictionDeskModelCandidates("gemini-helium-medium", {});
    const invoked = await invokeWithQuotaFallback({
      directory: ".tmp/test-fallback",
      prompt: "test",
      candidates,
      deps: {
        geminiRunner: async (_dir, _prompt, model) => {
          if (model === "gemini-helium-medium") {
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
          selected_model: "gemini-helium-medium",
          model_selection_log: ["gemini:gemini-helium-medium:ok"],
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

describe("prediction-desk chat, revision versioning, runner heartbeat, and UI", () => {
  it("builds chat prompt with rules, system prompt, race data, odds last, and history", () => {
    const race = normalizeRaceInput(sampleCompleteRaceInput());
    const output = parsePredictionDeskOutput(samplePukupukutanOutput(), race);
    const prompt = buildPredictionDeskChatPrompt({
      rulesMarkdown: "# ルール本文",
      systemPromptMarkdown: "# システム本文",
      raceInput: race,
      currentVersion: 1,
      currentOutput: output,
      history: [
        {
          id: "m1",
          role: "user",
          content: "逃げ馬が競られたら？",
          job_id: "j1",
          version: null,
          model: null,
          created_at: PRE_START,
        },
      ],
      userMessage: "馬場が稍重残りなら？",
    });

    expect(prompt).toContain("# ルール本文");
    expect(prompt).toContain("# システム本文");
    expect(prompt).toContain("逃げ馬が競られたら？");
    expect(prompt).toContain("馬場が稍重残りなら？");
    expect(prompt.indexOf("# 【最後に参照】オッズ一覧")).toBeGreaterThan(
      prompt.indexOf("# 出走馬データ表（オッズ除外）"),
    );
  });

  it("tracks runner heartbeat online/offline state in status and sessions", async () => {
    const store = new PredictionDeskStore(createMemoryDeskStorage());

    const beforeRes = await store.route(
      new Request("https://local/api/prediction-desk/status", { method: "GET" }),
      { now: "2026-12-26T06:00:00.000Z" },
    );
    const before = (await beforeRes.json()) as { runner: { online: boolean; last_seen_at: string | null } };
    expect(before.runner.online).toBe(false);
    expect(before.runner.last_seen_at).toBeNull();

    await store.route(
      new Request("https://local/api/prediction-desk/worker/heartbeat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ worker_id: "local-pc-1" }),
      }),
      { now: "2026-12-26T06:00:10.000Z" },
    );

    const onlineRes = await store.route(
      new Request("https://local/api/prediction-desk/status", { method: "GET" }),
      { now: "2026-12-26T06:00:25.000Z" },
    );
    const online = (await onlineRes.json()) as { runner: { online: boolean; worker_id: string } };
    expect(online.runner.online).toBe(true);
    expect(online.runner.worker_id).toBe("local-pc-1");

    const staleRes = await store.route(
      new Request("https://local/api/prediction-desk/status", { method: "GET" }),
      { now: "2026-12-26T06:01:00.000Z" },
    );
    const stale = (await staleRes.json()) as { runner: { online: boolean } };
    expect(stale.runner.online).toBe(false);
  });

  it("supports chat Q&A without revision and chat revision kept as v2 connected to manual record", async () => {
    const store = new PredictionDeskStore(createMemoryDeskStorage());
    const repo = new MemoryRepository();
    const raceInput = sampleCompleteRaceInput();
    const raceKey = predictionDeskRaceKey(normalizeRaceInput(raceInput));

    // 1. Initial prediction job -> v1
    await store.route(
      new Request("https://local/api/prediction-desk/jobs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ job_id: "desk-chat-v1", race_input: raceInput }),
      }),
      { repo, now: PRE_START },
    );
    await store.route(
      new Request("https://local/api/prediction-desk/jobs/desk-chat-v1/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          selected_model: "gemini-helium-medium",
          output: samplePukupukutanOutput(),
        }),
      }),
      { repo, now: PRE_START },
    );

    // 2. Chat Q&A only (no revision)
    const qaRes = await store.route(
      new Request("https://local/api/prediction-desk/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          job_id: "desk-chat-qa",
          race_key: raceKey,
          message: "1番の不安点はどこ？",
        }),
      }),
      { repo, now: PRE_START },
    );
    expect(qaRes.status).toBe(201);
    await store.route(
      new Request("https://local/api/prediction-desk/jobs/desk-chat-qa/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          selected_model: "gemini-4-hydrogen-medium",
          chat_output: {
            reply: "2番が競られてハイペースになった場合の消耗がリスクです。",
            revised: false,
            output: null,
          },
        }),
      }),
      { repo, now: PRE_START },
    );

    // 3. Chat revision -> creates v2 without overwriting v1
    const revRes = await store.route(
      new Request("https://local/api/prediction-desk/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          job_id: "desk-chat-v2",
          race_key: raceKey,
          message: "馬場が稍重残りなら相手を絞って三連複1点増やさないで再構成して",
        }),
      }),
      { repo, now: PRE_START },
    );
    expect(revRes.status).toBe(201);
    await store.route(
      new Request("https://local/api/prediction-desk/jobs/desk-chat-v2/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          selected_model: "gemini-helium-medium",
          chat_output: {
            reply: "稍重残りを反映し、前残りの4番を本線相手に繰り上げてv2を作成しました。",
            revised: true,
            output: samplePukupukutanOutput({
              rationale: "稍重残りを重視し、v2で内前有利を再評価。",
              bets: [
                { ticket_type: "trio", selections: [1, 3, 4], suggested_amount_yen: 100, bucket: "solid", reason: "改訂本線三連複" },
                { ticket_type: "trio", selections: [2, 3, 4], suggested_amount_yen: 100, bucket: "longshot", reason: "改訂ワンチャン三連複" },
                { ticket_type: "trifecta", selections: [1, 3, 4], suggested_amount_yen: 100, bucket: "trifecta_bonus", reason: "改訂ぷくぷくたん三連単" },
              ],
            }),
          },
          register_manual_record: false,
        }),
      }),
      { repo, now: PRE_START },
    );

    const sessionRes = await store.route(
      new Request(
        `https://local/api/prediction-desk/sessions?race_key=${encodeURIComponent(raceKey)}`,
        { method: "GET" },
      ),
      { repo, now: PRE_START },
    );
    const session = (await sessionRes.json()) as {
      messages: Array<{ role: string; version: number | null }>;
      revisions: Array<{ version: number; kind: string; manual_record_result: unknown }>;
    };
    expect(session.revisions.length).toBe(2);
    expect(session.revisions[0].version).toBe(1);
    expect(session.revisions[0].kind).toBe("predict");
    expect(session.revisions[1].version).toBe(2);
    expect(session.revisions[1].kind).toBe("chat");
    expect(session.revisions[1].manual_record_result).toBeNull();
    expect(session.messages.length).toBe(5); // v1 assistant + qa user/assistant + v2 user/assistant

    // 4. Register v2 revision explicitly into manual record
    const registerRes = await store.route(
      new Request("https://local/api/prediction-desk/revisions/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ race_key: raceKey, version: 2 }),
      }),
      { repo, now: PRE_START },
    );
    expect(registerRes.status).toBe(200);
    const registered = (await registerRes.json()) as {
      revision: { version: number; manual_record_result: { status: string; race: { race_id: string } } };
    };
    expect(registered.revision.manual_record_result.status).toBe("complete");
    expect(registered.revision.manual_record_result.race.race_id).toBeTruthy();
  });

  it("runs chat job via runner helper with live docs and enforces provisional flag", async () => {
    const incomplete = sampleCompleteRaceInput({ going: null });
    const parsed = parsePredictionDeskChatOutput(
      {
        reply: "稍重前提での再評価です。",
        revised: true,
        output: samplePukupukutanOutput({ is_provisional: false }),
      },
      normalizeRaceInput(incomplete),
    );
    expect(parsed.revised).toBe(true);
    expect(parsed.output?.is_provisional).toBe(true);
    expect(parsed.output?.real_money).toBe(false);

    const runResult = await runPredictionDeskChatJob({
      rawRaceInput: sampleCompleteRaceInput(),
      currentVersion: 1,
      currentOutput: parsePredictionDeskOutput(
        samplePukupukutanOutput(),
        normalizeRaceInput(sampleCompleteRaceInput()),
      ),
      history: [],
      userMessage: "相手を絞るなら？",
      workDir: ".tmp/test-chat-run",
      deps: {
        geminiRunner: async () => ({
          reply: "相手は2番と3番に絞る案が妥当です。",
          revised: false,
          output: null,
        }),
      },
    });
    expect(runResult.chat_output.revised).toBe(false);
    expect(runResult.prompt).toContain("相手を絞るなら？");
  });

  it("builds race input from detail without fabricating missing fields and renders PredictionDeskPanel", () => {
    const detail = {
      race: {
        race_id: "r1",
        race_date_jst: "2026-12-26",
        track: "高知",
        race_no: 11,
        race_name: "テスト特別",
        scheduled_start_at: "2026-12-26T16:00:00+09:00",
        surface: "ダート",
        distance_m: 1400,
      },
      entries: [
        {
          entry_id: "e1",
          horse_number: 1,
          horse_name: "アルファ",
          jockey: { jockey_name: "赤岡修次" },
          weight_kg: 56,
        },
        {
          entry_id: "e2",
          horse_number: 2,
          horse_name: "ブラボー",
          jockey: { jockey_name: "宮川実" },
          weight_kg: 55,
        },
      ],
    };

    const built = buildRaceInputFromDetail(detail);
    expect(built.going).toBeNull();
    expect(built.trends).toBeNull();
    expect(built.horses[0].odds).toBeNull();
    expect(built.horses[0].unconfirmed_fields).toContain("odds");

    const html = renderToStaticMarkup(
      createElement(PredictionDeskPanel, {
        detail,
        api: async () => ({}),
        active: false,
      }),
    );
    expect(html).toContain("予想AI窓口");
    expect(html).toContain("ランナー未起動");
    expect(html).toContain("暫定");
    expect(html).toContain("予想を実行");
    expect(html).toContain("予想AIチャット");
    expect(html).toContain("real_money: false");
  });

  it("requeues stale running jobs on claim/heartbeat and supports explicit requeue", async () => {
    const store = new PredictionDeskStore(createMemoryDeskStorage());
    const created = await store.createJob(
      { race_input: sampleCompleteRaceInput() },
      "2026-12-26T05:00:00.000Z",
    );
    const claimed = await store.claimNext("worker-old", "2026-12-26T05:00:05.000Z");
    expect(claimed?.job_id).toBe(created.job_id);
    expect(claimed?.status).toBe("running");

    // 10分超過後の heartbeat で stale running が queued に自動復旧される
    const hbRes = await store.route(
      new Request("http://127.0.0.1:8787/api/prediction-desk/worker/heartbeat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ worker_id: "worker-new" }),
      }),
      { now: "2026-12-26T05:11:00.000Z" },
    );
    expect(hbRes.status).toBe(200);
    const hbBody = (await hbRes.json()) as {
      requeued_stale_count: number;
      requeued_job_ids: string[];
      runner: { requeued_stale_count: number; worker_id: string };
    };
    expect(hbBody.requeued_stale_count).toBe(1);
    expect(hbBody.requeued_job_ids).toEqual([created.job_id]);
    expect(hbBody.runner.requeued_stale_count).toBe(1);
    expect(hbBody.runner.worker_id).toBe("worker-new");

    const reclaimed = await store.claimNext("worker-new", "2026-12-26T05:11:05.000Z");
    expect(reclaimed?.job_id).toBe(created.job_id);
    expect(reclaimed?.worker_id).toBe("worker-new");

    // failed ジョブの明示 requeue
    await store.failJob(created.job_id, { error: "TEMP_ERROR" }, "2026-12-26T05:11:10.000Z");
    const reqRes = await store.route(
      new Request(
        `http://127.0.0.1:8787/api/prediction-desk/jobs/${encodeURIComponent(created.job_id)}/requeue`,
        { method: "POST" },
      ),
      { now: "2026-12-26T05:11:20.000Z" },
    );
    expect(reqRes.status).toBe(200);
    const requeued = (await reqRes.json()) as { status: string; error: string | null };
    expect(requeued.status).toBe("queued");
    expect(requeued.error).toBeNull();
  });

  it("supports exponential backoff, stale lock recovery, and abortable worker loop", async () => {
    expect(computeBackoffMs(0, 1000, 10_000)).toBe(1000);
    expect(computeBackoffMs(1, 1000, 10_000)).toBe(1000);
    expect(computeBackoffMs(2, 1000, 10_000)).toBe(2000);
    expect(computeBackoffMs(3, 1000, 10_000)).toBe(4000);
    expect(computeBackoffMs(10, 1000, 10_000)).toBe(10_000);

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "turflab-desk-lock-"));
    try {
      const lockPath = path.join(tmpDir, "worker.lock");
      // 存在しないPIDのstale lockを書き込んで自動復旧を確認
      await writeFile(lockPath, "999999\n", "utf8");
      const first = await acquireWorkerLock(lockPath, process.pid);
      expect(first.acquired).toBe(true);
      expect(first.archivedStalePid).toBe(999999);
      await releaseWorkerLock(lockPath, process.pid);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }

    let calls = 0;
    let heartbeats = 0;
    const errors: Array<{ count: number; delay: number }> = [];
    const result = await runWorkerLoop({
      runOnce: async () => {
        calls += 1;
        if (calls === 1) throw new Error("TRANSIENT");
        if (calls === 2) return true;
        return false;
      },
      heartbeat: async () => {
        heartbeats += 1;
      },
      intervalMs: 50,
      maxBackoffMs: 200,
      maxIterations: 3,
      onError: (_err, count, delay) => {
        errors.push({ count, delay });
      },
    });
    expect(result.iterations).toBe(3);
    expect(result.errors).toBe(1);
    expect(result.consecutiveErrors).toBe(0);
    expect(heartbeats).toBe(1);
    expect(errors).toEqual([{ count: 1, delay: 500 }]);
  });

  it("fetches race data from local repository with provenance and explicit unconfirmed fields", async () => {
    const tables = new Map<string, Map<string, Record<string, unknown>>>();
    const seed = (table: string, idKey: string, row: Record<string, unknown>) => {
      let map = tables.get(table);
      if (!map) {
        map = new Map();
        tables.set(table, map);
      }
      map.set(String(row[idKey]), row);
    };
    const stubRepo = {
      async list(table: string) {
        return [...(tables.get(table)?.values() ?? [])];
      },
      async get(table: string, id: string) {
        return tables.get(table)?.get(id);
      },
    } as unknown as MemoryRepository;

    seed("tracks", "track_id", {
      track_id: "trk-kochi",
      name: "高知",
      jurisdiction: "NAR",
    });
    seed("course_layouts", "course_id", {
      course_id: "crs-kochi-1400",
      track_id: "trk-kochi",
      surface: "ダート",
      distance_m: 1400,
    });
    seed("races", "race_id", {
      race_id: "race-kochi-11",
      course_id: "crs-kochi-1400",
      race_date_jst: "2026-12-26",
      race_no: 11,
      race_name: "テスト特別",
      scheduled_start_at: "2026-12-26T16:00:00+09:00",
      going: "稍重",
      weather: null,
      source: "NAR公式出馬表",
      source_url: "https://www.keiba.go.jp/",
      retrieved_at: "2026-12-26T14:30:00+09:00",
    });
    seed("horses", "horse_id", { horse_id: "h1", horse_name: "アルファ" });
    seed("horses", "horse_id", { horse_id: "h2", horse_name: "ブラボー" });
    seed("horses", "horse_id", { horse_id: "h3", horse_name: "チャーリー" });
    seed("jockeys", "jockey_id", { jockey_id: "j1", jockey_name: "赤岡修次" });
    seed("race_entries", "entry_id", {
      entry_id: "e1",
      race_id: "race-kochi-11",
      horse_id: "h1",
      jockey_id: "j1",
      horse_number: 1,
      draw_number: 1,
      weight_kg: 56,
    });
    seed("race_entries", "entry_id", {
      entry_id: "e2",
      race_id: "race-kochi-11",
      horse_id: "h2",
      horse_number: 2,
      draw_number: 2,
      weight_kg: 55,
    });
    seed("race_entries", "entry_id", {
      entry_id: "e3",
      race_id: "race-kochi-11",
      horse_id: "h3",
      horse_number: 3,
      draw_number: 3,
      weight_kg: 54,
    });
    seed("odds_snapshots", "odds_snapshot_id", {
      odds_snapshot_id: "odd-1",
      race_id: "race-kochi-11",
      horse_number: 1,
      ticket_type: "win",
      odds: 2.8,
      source: "NAR公式オッズ",
      retrieved_at: "2026-12-26T14:40:00+09:00",
    });
    seed("performances", "performance_id", {
      performance_id: "p1",
      horse_id: "h1",
      run_date_jst: "2026-12-10",
      track_name: "高知",
      distance_m: 1400,
      finish_position: 1,
    });

    const store = new PredictionDeskStore(createMemoryDeskStorage());
    const res = await store.route(
      new Request("http://127.0.0.1:8787/api/prediction-desk/fetch-race-data", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ race_id: "race-kochi-11" }),
      }),
      { repo: stubRepo, now: "2026-12-26T06:00:00.000Z" },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      race_input: {
        track: string;
        going: string | null;
        weather: string | null;
        horses: Array<{ horse_number: number; horse_name: string; jockey: string | null; odds: number | null; recent_runs: string | null; unconfirmed_fields: string[] }>;
      };
      sources: Array<{ key: string; status: string; source: string | null }>;
      unconfirmed_summary: string[];
      checklist: { is_provisional: boolean };
    };
    expect(body.race_input.track).toBe("高知");
    expect(body.race_input.going).toBe("稍重");
    expect(body.race_input.weather).toBeNull();
    expect(body.race_input.horses).toHaveLength(3);
    expect(body.race_input.horses[0].jockey).toBe("赤岡修次");
    expect(body.race_input.horses[0].odds).toBe(2.8);
    expect(body.race_input.horses[0].recent_runs).toContain("1着");
    // 未取得項目は推測で埋めず unconfirmed に明示
    expect(body.race_input.horses[1].odds).toBeNull();
    expect(body.race_input.horses[1].unconfirmed_fields).toContain("odds");
    expect(body.checklist.is_provisional).toBe(true);
    expect(body.sources.find((s) => s.key === "entries")?.status).toBe("ok");
    expect(body.sources.find((s) => s.key === "odds")?.status).toBe("partial");
    expect(body.unconfirmed_summary.length).toBeGreaterThan(0);
  });

  it("creates multi-model batch jobs and builds comparison consensus summary", async () => {
    const store = new PredictionDeskStore(createMemoryDeskStorage());
    const raceInput = sampleCompleteRaceInput();
    const batchRes = await store.route(
      new Request("http://127.0.0.1:8787/api/prediction-desk/batch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          race_input: raceInput,
          models: ["gemini-4-helium-medium", "gemini-4-hydrogen-medium"],
        }),
      }),
      { now: "2026-12-26T05:00:00.000Z" },
    );
    expect(batchRes.status).toBe(201);
    const batch = (await batchRes.json()) as {
      batch_id: string;
      race_key: string;
      models: string[];
      jobs: Array<{ job_id: string; requested_model: string; batch_id: string }>;
    };
    expect(batch.models).toEqual(["gemini-4-helium-medium", "gemini-4-hydrogen-medium"]);
    expect(batch.jobs).toHaveLength(2);
    expect(batch.jobs[0].batch_id).toBe(batch.batch_id);

    // 1つ目のモデルを完了
    await store.completeJob(
      batch.jobs[0].job_id,
      {
        selected_model: "gemini-4-helium-medium",
        output: samplePukupukutanOutput({
          axis: [{ horse_number: 1, horse_name: "アルファ", reason: "先行安定" }],
          partners: [
            { horse_number: 2, horse_name: "ブラボー", reason: "好位差し" },
            { horse_number: 3, horse_name: "チャーリー", reason: "展開待ち" },
          ],
          longshots: [],
          bets: [
            {
              ticket_type: "trio",
              selections: [1, 2, 3],
              suggested_amount_yen: 200,
              bucket: "solid",
              reason: "本線",
            },
          ],
        }),
      },
      { now: "2026-12-26T05:01:00.000Z" },
    );

    // 2つ目のモデルを完了（同じ軸1番、相手が一部異なる）
    await store.completeJob(
      batch.jobs[1].job_id,
      {
        selected_model: "gemini-4-hydrogen-medium",
        output: samplePukupukutanOutput({
          axis: [{ horse_number: 1, horse_name: "アルファ", reason: "指数トップ" }],
          partners: [
            { horse_number: 2, horse_name: "ブラボー", reason: "末脚評価" },
            { horse_number: 4, horse_name: "デルタ", reason: "一発警戒" },
          ],
          longshots: [],
          bets: [
            {
              ticket_type: "trio",
              selections: [1, 2, 3],
              suggested_amount_yen: 200,
              bucket: "solid",
              reason: "共通本線",
            },
            {
              ticket_type: "trio",
              selections: [1, 2, 4],
              suggested_amount_yen: 100,
              bucket: "longshot",
              reason: "穴目",
            },
          ],
        }),
      },
      { now: "2026-12-26T05:02:00.000Z" },
    );

    const sessionRes = await store.route(
      new Request(
        `http://127.0.0.1:8787/api/prediction-desk/sessions?race_key=${encodeURIComponent(batch.race_key)}`,
      ),
      { now: "2026-12-26T05:02:10.000Z" },
    );
    expect(sessionRes.status).toBe(200);
    const session = (await sessionRes.json()) as {
      comparison: ReturnType<typeof buildPredictionComparison>;
      batches: Array<{ batch_id: string }>;
    };
    expect(session.batches).toHaveLength(1);
    expect(session.comparison.completed_count).toBe(2);
    expect(session.comparison.unanimous_axis).toEqual([1]);
    expect(session.comparison.split_horses).toEqual([3, 4]);
    expect(session.comparison.common_bet_keys).toEqual(["trio:1-2-3"]);

    // UI レンダリングで新ボタンが表示されることも確認
    const html = renderToStaticMarkup(
      createElement(PredictionDeskPanel, {
        detail: {
          race: {
            race_id: "race-kochi-11",
            race_date_jst: "2026-12-26",
            track: "高知",
            race_no: 11,
            race_name: "テスト特別",
          },
          entries: [
            { entry_id: "e1", horse_number: 1, horse_name: "アルファ" },
            { entry_id: "e2", horse_number: 2, horse_name: "ブラボー" },
            { entry_id: "e3", horse_number: 3, horse_name: "チャーリー" },
          ],
        },
        api: async () => ({}),
        active: false,
      }),
    );
    expect(html).toContain("レースデータ自動取得");
    expect(html).toContain("複数AIで同時実行");
    expect(html).toContain("比較モデル");
  });
});
