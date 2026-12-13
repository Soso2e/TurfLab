import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  immutableLocalFile,
  callBucket,
  claimLocalWorker,
  autoTrackPolicy,
  isAllowedAutoTrack,
  isJstWeekend,
  LocalPredictionWorker,
  MAX_AUTO_RACES,
  mergeSameDayTrends,
  normalizeOfficialResultDocument,
  reviewNotes,
  sanitizeSameDayPriorRaces,
} from "../scripts/local-prediction-worker";
import { localFiles } from "../scripts/github-bridge";
import { MemoryRepository } from "../packages/shared/src/repository";
import { obj, rows, str, type Row } from "../packages/shared/src/domain";
import {
  confirmMaster,
  previewMaster,
  inputPack,
} from "../workers/api/src/race-wizard";
import { route } from "../workers/api/src/index";
import { wizardDraft, wizardRequest, wizardAnswer } from "./wizard-fixture";

afterEach(() => vi.useRealTimers());

it("reports a saved virtual bet after race day, even with incomplete odds", async () => {
  const now = new Date("2026-11-15T02:00:00Z");
  const home = await mkdtemp(path.join(tmpdir(), "turflab-saved-bet-"));
  const exchange = path.join(home, "exchange");
  const race = { race_id: "r1", race_date_jst: "2026-11-14", scheduled_start_at: "2026-11-14T08:00:00Z" };
  const picks = [{ ticket_type: "win", selections_json: [1], amount_yen: 100 }];
  await immutableLocalFile(exchange, "plans/2026-11-14/r1-hit.json", JSON.stringify({ race_id: "r1", picks }));
  await immutableLocalFile(exchange, "prerace/2026-11-14/r1.json", JSON.stringify({ odds_complete: false }));
  const official_result = {
    official_status: "official", finish_order_json: [[1]], entry_status_json: { "1": "finished" },
    payouts: [{ ticket_type: "win", selections_json: [1], payout_per_100_yen: 450 }],
  };
  const api = async (url: string): Promise<Row> =>
    url === "/daily-state" ? { races: [{ race, official_result }] } : {};
  const worker = new LocalPredictionWorker(home, api, "", "fixture", async () => ({}));
  await worker.init();
  const status = await worker.tick(now);
  expect(status.race_bet_plans).toEqual([expect.objectContaining({
    race_id: "r1", missing_ev_reason: "単勝オッズが全頭分そろわず未作成",
    plans: [expect.objectContaining({ lane: "hit", picks, returned_yen: 450 })],
  })]);
});

it("retains old comparisons and uses Core result IDs after the race leaves daily state", async () => {
  const now = new Date("2026-11-13T13:00:00Z");
  const home = await mkdtemp(path.join(tmpdir(), "turflab-outcome-replay-"));
  const exchange = path.join(home, "exchange");
  const oldDate = "2026-11-10";
  const lab = {
    race_id: "older", race_date_jst: oldDate, saved_at: "2026-11-10T02:00:00Z",
    scheduled_start_at: "2026-11-10T03:00:00Z", ranking: [{ horse_number: 1 }],
  };
  const existing = JSON.stringify({
    lab_path: `lab/${oldDate}/first.json`, result_id: "core-result", result_revision: 1,
    race_id: "older", race_date_jst: oldDate,
  });
  await immutableLocalFile(exchange, `lab/${oldDate}/first.json`, JSON.stringify(lab));
  await immutableLocalFile(exchange, `lab/${oldDate}/second.json`, JSON.stringify(lab));
  await immutableLocalFile(exchange, `outcomes/${oldDate}/first-r1.json`, existing);
  await immutableLocalFile(exchange, `results/${oldDate}/older-official-v1.json`, JSON.stringify({
    result: { race_id: "older", revision: 1, official_status: "official" },
  }));
  const api = vi.fn(async (route: string): Promise<Row> => {
    if (route === "/local-predictions/official-results") return {
      results: [{
        race_id: "older", result_id: "core-result", revision: 1, official_status: "official",
        finish_order_json: [[1]], entry_status_json: { "1": "finished" }, payouts: [],
      }],
    };
    return { races: [] };
  });
  const infer = vi.fn(async () => ({}));
  const worker = new LocalPredictionWorker(home, api, "", "fixture", infer);
  await worker.init();
  await worker.tick(now);
  await worker.tick(now);
  expect(api).toHaveBeenCalledWith("/local-predictions/official-results", { race_ids: ["older"] });
  expect(await readFile(path.join(exchange, "outcomes", oldDate, "first-r1.json"), "utf8")).toBe(existing);
  const saved = JSON.parse(await readFile(path.join(exchange, "outcomes", oldDate, "second-r1.json"), "utf8"));
  expect(saved).toMatchObject({ result_id: "core-result", result_revision: 1, actual_winners: [1] });
  expect(infer).not.toHaveBeenCalled();
});

it.each([500, 401, 403])(
  "continues after a race fetch failure but stops on authentication failure (%s)",
  async (status) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = new Date("2026-11-09T13:00:00Z");
    vi.setSystemTime(now);
    const home = await mkdtemp(path.join(tmpdir(), "turflab-local-failure-"));
    const races = ["first", "second"].map((race_id) => ({
      race: {
        race_id,
        race_date_jst: "2026-11-09",
        scheduled_start_at: "2026-11-09T14:00:00Z",
      },
      predictions: [],
    }));
    const api = vi.fn(async (url: string): Promise<Row> => {
      if (url === "/daily-state") return { races };
      if (url === "/races/first") throw new Error(`CORE_HTTP_${status}`);
      if (url === "/races/second") return { snapshots: [] };
      return {};
    });
    const infer = vi.fn(async () => ({}));
    const worker = new LocalPredictionWorker(home, api, "", "fixture", infer);
    await worker.init();
    if (status === 500) {
      const report = await worker.tick(now);
      expect(report.blocked_jobs).toBe(1);
      expect(report.job_issues).toContainEqual({
        job: "first",
        reason: "CORE_HTTP_500",
      });
      expect(api).toHaveBeenCalledWith("/races/second");
      expect(api).toHaveBeenCalledWith("/analytics/ranks");
    } else {
      await expect(worker.tick(now)).rejects.toThrow(`CORE_HTTP_${status}`);
      expect(api).not.toHaveBeenCalledWith("/races/second");
    }
    expect(infer).not.toHaveBeenCalled();
  },
);

it("does not repeat an ambiguous CLI invocation after restart", async () => {
  const now = new Date("2026-11-09T01:00:00Z");
  const home = await mkdtemp(path.join(tmpdir(), "turflab-local-ambiguous-"));
  const infer = vi.fn(async () => {
    throw new Error("CODEX_TIMEOUT");
  });
  const api = async () => ({ races: [] });
  const worker = new LocalPredictionWorker(home, api, "", "fixture", infer);
  await worker.init();
  expect((await worker.tick(now)).blocked_jobs).toBe(1);
  const restarted = new LocalPredictionWorker(home, api, "", "fixture", infer);
  await restarted.init();
  expect((await restarted.tick(now)).blocked_jobs).toBe(1);
  expect(infer).toHaveBeenCalledTimes(1);
});

it("keeps local evidence immutable and rejects another worker", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "turflab-local-test-"));
  const name = "daily/2026-11-09/morning-reference-v1.json";
  await immutableLocalFile(root, name, "{}");
  await immutableLocalFile(root, name, "{}");
  await expect(
    immutableLocalFile(root, name, '{"changed":true}'),
  ).rejects.toThrow("CONFLICT");
  await expect(
    immutableLocalFile(root, "../secret.json", "{}"),
  ).rejects.toThrow("PATH");
  expect(await localFiles(root)).toHaveLength(1);
  expect(await readFile(path.join(root, name), "utf8")).toBe("{}");
  const release = await claimLocalWorker(root);
  await expect(claimLocalWorker(root)).rejects.toThrow("ALREADY_RUNNING");
  await release();
});

it("runs a fixed pack through the existing Core and resumes without another AI call", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const now = "2026-11-09T01:00:00.000Z";
  vi.setSystemTime(now);
  const repo = new MemoryRepository();
  const input = wizardRequest(wizardDraft(now));
  const preview = await previewMaster(repo, input, now);
  const saved = await confirmMaster(
    repo,
    { ...input, preview_hash: preview.preview_hash, confirmed: true },
    now,
  );
  const pack = await inputPack(repo, str(saved, "snapshot_id"), now);
  const infer = vi.fn(async (_directory: string, prompt: string) =>
    prompt.includes("最大")
      ? {
          schema_version: "1",
          report_type: "chatgpt_daily_reference",
          date_jst: "2026-11-09",
          generated_at: now,
          core_importable: false,
          races: [],
        }
      : wizardAnswer(pack, now),
  );
  const api = async (url: string, body?: unknown) =>
    obj(
      await route(
        repo,
        new Request("http://local/api" + url, {
          method: body ? "POST" : "GET",
          headers: { "Content-Type": "application/json" },
          body: body ? JSON.stringify(body) : undefined,
        }),
        now,
      ),
    );
  const home = await mkdtemp(path.join(tmpdir(), "turflab-local-core-"));
  const worker = new LocalPredictionWorker(
    home,
    api,
    "53項目",
    "fixture",
    infer,
  );
  await worker.init();
  await worker.tick(new Date(now));
  expect(infer).toHaveBeenCalledTimes(2);
  expect(await repo.list("predictions")).toEqual([
    expect.objectContaining({ status: "locked" }),
  ]);
  expect(await repo.list("virtual_bets")).toHaveLength(0);
  const restarted = new LocalPredictionWorker(
    home,
    api,
    "53項目",
    "fixture",
    infer,
  );
  await restarted.init();
  await restarted.tick(new Date(now));
  expect(infer).toHaveBeenCalledTimes(2);
  expect(await repo.list("predictions")).toHaveLength(1);
});

it("keeps an incomplete analysis as an unadopted Lab record, not a Core prediction", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const now = "2026-11-09T01:00:00.000Z";
  vi.setSystemTime(now);
  const repo = new MemoryRepository();
  const input = wizardRequest(wizardDraft(now));
  const preview = await previewMaster(repo, input, now);
  await confirmMaster(
    repo,
    { ...input, preview_hash: preview.preview_hash, confirmed: true },
    now,
  );
  const infer = vi.fn(async (_directory: string, prompt: string): Promise<Row> =>
    prompt.includes("最大")
      ? { races: [], limitations: [] }
      : {
          blocked: true,
          reason: "枠の傾向資料なし",
          missing: [{ horse_number: null, component: "draw_weight", detail: "枠別集計なし" }],
          lab_evaluations: [{
            horse_number: 1, horse_name: "x",
            components: { ability: 60, course: 50, pace: 55, going: 50, draw_weight: null, horse_jockey_course: 40 },
            rationale: "研究用",
          }],
        },
  );
  const api = async (url: string, body?: unknown) =>
    obj(await route(repo, new Request("http://local/api" + url, {
      method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    }), now));
  const home = await mkdtemp(path.join(tmpdir(), "turflab-local-lab-"));
  const worker = new LocalPredictionWorker(home, api, "53項目", "fixture", infer);
  await worker.init();
  const report = await worker.tick(new Date(now));
  expect(report.job_issues).toContainEqual(expect.objectContaining({
    missing: [expect.objectContaining({ component: "draw_weight" })],
  }));
  expect(await repo.list("predictions")).toHaveLength(0);
  const labDir = path.join(home, "exchange", "lab", "2026-11-09");
  const lab = await readdir(labDir);
  expect(lab).toHaveLength(1);
  const record = JSON.parse(await readFile(path.join(labDir, lab[0]), "utf8"));
  expect(record).toMatchObject({ lane: "lab", adopted: false, saved_at: now });
  expect(record.evaluations[0].components.draw_weight).toBeNull();
});

it("keeps a separate CLI budget for official results", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const now = new Date("2026-11-09T05:00:00Z");
  vi.setSystemTime(now);
  const home = await mkdtemp(path.join(tmpdir(), "turflab-local-budget-"));
  const races = [{
    race: { race_id: "done", race_date_jst: "2026-11-09", scheduled_start_at: "2026-11-09T03:00:00Z" },
    entries: [], predictions: [],
  }];
  const api = vi.fn(async (url: string): Promise<Row> =>
    url === "/daily-state" ? { races } : {});
  const infer = vi.fn(async () => ({ blocked: true, reason: "公表待ち" }));
  const worker = new LocalPredictionWorker(home, api, "", "fixture", infer, 0, undefined, 1);
  await worker.init();
  const report = await worker.tick(now);
  expect(infer).toHaveBeenCalledTimes(1);
  expect(String(infer.mock.calls[0])).toContain("公式結果");
  expect(report.job_issues).toContainEqual(expect.objectContaining({ reason: "本日のCLI呼出し上限に到達" }));
});

it("re-submits a stored complete result after Core rejected it, without another CLI call", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const now = new Date("2026-11-10T08:30:00Z");
  vi.setSystemTime(now);
  const home = await mkdtemp(path.join(tmpdir(), "turflab-local-resubmit-"));
  const races = [{
    race: { race_id: "done", race_date_jst: "2026-11-10", scheduled_start_at: "2026-11-10T07:00:00Z" },
    entries: [], predictions: [],
  }];
  const answer = { bridge_version: "1", result: { race_id: "done" }, payouts: [] };
  let reject = true;
  const posted: Row[] = [];
  const api = vi.fn(async (url: string, body?: unknown): Promise<Row> => {
    if (url === "/daily-state") return { races };
    if (url === "/github-bridge/official-result") {
      posted.push(obj(body));
      if (reject) throw new Error("CORE_HTTP_400");
    }
    return {};
  });
  const infer = vi.fn(async () => answer);
  const worker = new LocalPredictionWorker(home, api, "", "fixture", infer, 0, undefined, 5);
  await worker.init();
  await worker.tick(now);
  expect(infer).toHaveBeenCalledTimes(1);
  reject = false;
  // Next 6-hour slot: a new job key, but the stored answer is reused.
  const later = new Date("2026-11-10T09:30:00Z");
  vi.setSystemTime(later);
  await worker.tick(later);
  expect(infer).toHaveBeenCalledTimes(1);
  expect(posted).toHaveLength(2);
  expect((await readdir(path.join(home, "jobs"))).filter((j) => j.includes("-result-"))).toHaveLength(1);
  expect(obj(posted[1].document)).toEqual(answer);
});

it("uses helperInfer for research/result/review tasks and infer for prediction tasks", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const now = new Date("2026-11-09T05:00:00Z");
  vi.setSystemTime(now);
  const home = await mkdtemp(path.join(tmpdir(), "turflab-local-helper-"));
  const races = [{
    race: { race_id: "done", race_date_jst: "2026-11-09", scheduled_start_at: "2026-11-09T03:00:00Z" },
    entries: [], predictions: [],
  }];
  const api = vi.fn(async (url: string): Promise<Row> =>
    url === "/daily-state" ? { races } : {});
  const infer = vi.fn(async () => ({ blocked: true, reason: "prediction mock" }));
  const helperInfer = vi.fn(async () => ({ blocked: true, reason: "helper mock" }));
  const worker = new LocalPredictionWorker(
    home, api, "", "fixture-model", infer, 0, undefined, 1, helperInfer, "gemini-4-hydrogen-medium",
  );
  await worker.init();
  await worker.tick(now);
  expect(helperInfer).toHaveBeenCalled();
  expect(infer).not.toHaveBeenCalled();
});


it("draws research, prediction and result jobs from separate daily budgets", () => {
  expect(callBucket("2026-11-11-research-3")).toBe("research");
  expect(callBucket("2026-11-11-history-abc")).toBe("research");
  expect(callBucket("2026-11-11-going-abc-5")).toBe("research");
  expect(callBucket("2026-11-11-prerace-abc")).toBe("research");
  expect(callBucket("2026-11-11-abc123-context-v3")).toBe("predict");
  expect(callBucket("2026-11-11-abc123-context-v1")).toBe("predict");
  expect(callBucket("2026-11-11-abc123-free-v3")).toBe("predict");
  expect(callBucket("2026-11-11-result-abc-2")).toBe("after");
  expect(callBucket("2026-11-11-review-abc")).toBe("after");
});

it("selects at most three races a day and reports per-race stages", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const now = new Date("2026-11-11T01:00:00Z");
  vi.setSystemTime(now);
  const home = await mkdtemp(path.join(tmpdir(), "turflab-local-stages-"));
  const races = [{
    race: { race_id: "later", name: "特別", race_number: 9, race_date_jst: "2026-11-11",
      scheduled_start_at: "2026-11-11T06:00:00Z" },
    entries: [], predictions: [],
  }];
  const api = vi.fn(async (url: string): Promise<Row> =>
    url === "/daily-state" ? { races } : {});
  const prompts: string[] = [];
  const infer = vi.fn(async (_dir: string, prompt: string) => {
    prompts.push(prompt);
    return { races: [], limitations: ["fixture"] };
  });
  const worker = new LocalPredictionWorker(home, api, "", "fixture", infer);
  await worker.init();
  const report = await worker.tick(now);
  expect(MAX_AUTO_RACES).toBe(3);
  expect(prompts.find((p) => p.includes("最大"))).toContain(`最大${MAX_AUTO_RACES - 1}R`);
  expect(report.race_stages).toContainEqual(expect.objectContaining({
    race_id: "later", stage: 1, detail: "固定入力の作成待ち",
  }));
});

it("fills past runs from the owner's NAR CSV before any CLI call", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "turflab-csv-first-"));
  const { mkdir, writeFile } = await import("node:fs/promises");
  await mkdir(path.join(home, "nar-csv"), { recursive: true });
  await writeFile(path.join(home, "nar-csv", "results.csv"),
    "競馬場,競走年月日,レース番号,枠番,馬番,騎手名,着順,馬名\n名古屋,2026/10/20,5,3,3,騎手一,2,アルファ\n");
  const memory = (filled: boolean) => ({
    runs_complete: false,
    horses: [{ horse_number: 1, horse_id: "h1", horse_name: "アルファ", jockey_name: "騎手一", runs_missing: filled ? 2 : 3,
      saved_runs: filled ? [{ date_jst: "2026-10-20" }] : [], fields_missing: [], jockey_notes: [] }],
  });
  let saved = false;
  const posted: Row[] = [];
  const api = vi.fn(async (url: string, body?: unknown): Promise<Row> => {
    if (url === "/local-predictions/entity-memory") return memory(saved);
    if (url === "/local-predictions/run-records/csv") {
      posted.push(obj(body));
      saved = true;
      return { filled_fields: 6 };
    }
    return {};
  });
  const infer = vi.fn(async () => ({}));
  const worker = new LocalPredictionWorker(home, api, "", "fixture", infer, 0, undefined, 5);
  const pack = { snapshot_id: "s1", race: { jurisdiction: "NAR" } };
  const after = await (worker as unknown as { memoryWithCsv(p: Row, d: string): Promise<Row> }).memoryWithCsv(pack, "2026-11-13");
  expect(infer).not.toHaveBeenCalled();
  const record = (posted[0].records as Row[])[0];
  expect(record).toMatchObject({ horse_id: "h1", before_date: "2026-11-13", run: { date_jst: "2026-10-20", finish: 2, horse_number: 3, jockey: "騎手一", field_size: 1 } });
  expect(String(record.file_sha256)).toMatch(/^[0-9a-f]{64}$/);
  expect((after.horses as Row[])[0].runs_missing).toBe(2);
});

it("normalizes reviewNotes from plain strings or structured objects with bounds", () => {
  expect(reviewNotes(["  素直なメモ  ", "二行目"])).toEqual(["素直なメモ", "二行目"]);
  expect(
    reviewNotes([
      { category: "race_and_data_integrity", fact: "全頭finishedで完了" },
      { target: "confidence", proposal: "欠測時は上限を下げる" },
      { step: 1, timing: "事後", action: "公式ラップを補完" },
      { id: "H1", hypothesis: "内枠先行が残った" },
      { field: "laps", detail: "ラップ未取得" },
    ]),
  ).toEqual([
    "[race_and_data_integrity] 全頭finishedで完了",
    "[confidence] 欠測時は上限を下げる",
    "[事後/1] 公式ラップを補完",
    "[H1] 内枠先行が残った",
    "[laps] ラップ未取得",
  ]);
  const longText = "あ".repeat(520);
  const bounded = reviewNotes(Array.from({ length: 15 }, (_, idx) => `${idx}:${longText}`));
  expect(bounded).toHaveLength(12);
  expect(bounded[0]).toHaveLength(500);
  expect(bounded[0].endsWith("…")).toBe(true);
  expect(() => reviewNotes("not-an-array")).toThrow("LOCAL_INVALID_REVIEW");
  expect(() => reviewNotes([""])).toThrow("LOCAL_INVALID_REVIEW");
  expect(() => reviewNotes([123])).toThrow("LOCAL_INVALID_REVIEW");
});

it("normalizes excluded entry status and bogus refund_rule_json on paid official results", () => {
  const raw: Row = {
    result: {
      race_id: "r1",
      entry_status_json: { "1": "finished", "2": "scratched", "8": "excluded" },
    },
    payouts: [
      {
        ticket_type: "win",
        selections_json: [1],
        payout_per_100_yen: 130,
        refund_rule_json: { reason: "scratched", scratched_horse_numbers: [2], refund_per_100_yen: 100 },
      },
      {
        ticket_type: "quinella",
        selections_json: [1, 2],
        payout_per_100_yen: 0,
        refund_rule_json: { kind: "refund", scope: "selection", refund_per_100_yen: 100 },
      },
    ],
  };
  const normalized = normalizeOfficialResultDocument(raw);
  expect(obj(normalized.result).entry_status_json).toEqual({ "1": "finished", "2": "scratched", "8": "scratched" });
  expect(normalized.payouts).toEqual([
    { ticket_type: "win", selections_json: [1], payout_per_100_yen: 130, refund_rule_json: null },
    {
      ticket_type: "quinella",
      selections_json: [1, 2],
      payout_per_100_yen: 0,
      refund_rule_json: { kind: "refund", scope: "selection", refund_per_100_yen: 100 },
    },
  ]);
});

it.each<Row>([
  { kind: "scratched_refund", contains_horse_number: 5 },
  { reason: "scratched_contains_horse", refund_horse_number: 5 },
])("keeps scratched-horse refunds in entry status and preserves the same-bracket refund", (rule: Row) => {
  const win = { ticket_type: "win", selections_json: [1], payout_per_100_yen: 130, refund_rule_json: null };
  const inconsistent = { ticket_type: "trio", selections_json: [2], payout_per_100_yen: 100, refund_rule_json: rule };
  const raw: Row = {
    result: { entry_status_json: { "1": "finished", "5": "excluded" } },
    payouts: [
      win,
      { ticket_type: "trio", selections_json: [5], payout_per_100_yen: 100, refund_rule_json: rule },
      {
        ticket_type: "bracket_quinella", selections_json: [3, 3], payout_per_100_yen: 100,
        refund_rule_json: { kind: "scratched_same_bracket_refund", bracket_number: 3, horse_number: 5 },
      },
      inconsistent,
    ],
  };
  const normalized = normalizeOfficialResultDocument(raw);
  expect(obj(normalized.result).entry_status_json).toEqual({ "1": "finished", "5": "scratched" });
  expect(normalized.payouts).toEqual([
    win,
    {
      ticket_type: "bracket_quinella", selections_json: [3, 3], payout_per_100_yen: 0,
      refund_rule_json: { kind: "refund", scope: "selection", refund_per_100_yen: 100 },
    },
    inconsistent,
  ]);
});

it("builds simulation-vs-actual comparison and publishes local race_reviews", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "turflab-review-"));
  const exchange = path.join(home, "exchange");
  const raceId = "race-sim-1";

  await immutableLocalFile(exchange, `plans/2026-11-15/${raceId}-hit.json`, JSON.stringify({
    race_id: raceId,
    plan_lane: "hit",
    selection_source: "ai-independent-v2",
    simulation: { version: "pl-exact-v1", win: { "1": 0.42, "2": 0.25 }, top3: { "1": 0.81, "2": 0.64 } },
    picks: [{ ticket_type: "trio", selections_json: [1, 2, 3], amount_yen: 200 }],
  }));
  await immutableLocalFile(exchange, `results/2026-11-15/${raceId}-official-v1.json`, JSON.stringify({
    result: { race_id: raceId, revision: 1, official_status: "official" },
    pace_observation: { laps_s: [12.4, 11.1, 11.8], corners: ["1-2-3", "1-3-2"] },
  }));
  await immutableLocalFile(exchange, `lab/2026-11-15/${raceId}.json`, JSON.stringify({
    race_id: raceId,
    saved_at: "2026-11-15T01:00:00Z",
    ranking: [{ horse_number: 1, score: 82 }],
    independent_assessment: {
      scenario_decision: { main_pace: "middle", pace_reason: "先行2頭で平均", expected_order: [1, 2, 3] },
    },
  }));
  await immutableLocalFile(exchange, `reviews/2026-11-15/${raceId}-v1.json`, JSON.stringify({
    review_id: "local-review:1",
    result_id: "res-1",
    simulation_vs_actual: { expected_pace: "middle", pace_match: "match", divergence_reason: "想定通り" },
    observations_json: ["1番が好位から抜け出した"],
    hypotheses_json: ["平均ペースで先行有利"],
    unknowns_json: [],
    validation_plan_json: [],
    strategy_adjustment: ["三連複軸流しを継続"],
  }));

  const worker = new LocalPredictionWorker(home, async () => ({}), "", "fixture", async () => ({}));
  const reviews = await (worker as unknown as {
    raceReviews(races: Row[], day: string): Promise<Row[]>;
  }).raceReviews([{
    race: { race_id: raceId, race_date_jst: "2026-11-15" },
    official_result: {
      result_id: "res-1",
      revision: 1,
      official_status: "official",
      finish_order_json: [[1], [3], [2]],
      entry_status_json: { "1": "finished", "2": "finished", "3": "finished" },
      payouts: [{ ticket_type: "trio", selections_json: [1, 2, 3], payout_per_100_yen: 1250 }],
    },
  }], "2026-11-15");

  expect(reviews).toHaveLength(1);
  const comp = obj(reviews[0].simulation_comparison);
  expect(comp.sim_top_horses).toEqual([
    { horse_number: 1, win_prob: 0.42, top3_prob: 0.81, actual_finish: 1 },
    { horse_number: 2, win_prob: 0.25, top3_prob: 0.64, actual_finish: 3 },
  ]);
  expect(obj(comp.actual_pace).corners).toEqual(["1-2-3", "1-3-2"]);
  expect(obj((comp.plans_summary as Row[])[0])).toMatchObject({
    lane: "hit",
    stake_yen: 200,
    returned_yen: 2500,
    net_yen: 2300,
  });
  expect(obj(reviews[0].review)).toMatchObject({
    simulation_vs_actual: { expected_pace: "middle", pace_match: "match", divergence_reason: "想定通り" },
    observations: ["1番が好位から抜け出した"],
    strategy_adjustment: ["三連複軸流しを継続"],
  });
});

it("restricts automatic selection strictly to Sonoda (NAR) on JST weekdays and filters out other tracks", async () => {
  const weekday = "2026-11-24"; // Tuesday
  expect(isAllowedAutoTrack("園田", "NAR", weekday)).toBe(true);
  expect(isAllowedAutoTrack("園田競馬場", "NAR", weekday)).toBe(true);
  expect(isAllowedAutoTrack("高知", "NAR", weekday)).toBe(false);
  expect(isAllowedAutoTrack("高知競馬場", "NAR", weekday)).toBe(false);
  expect(isAllowedAutoTrack("東京", "JRA", weekday)).toBe(false);
  expect(isAllowedAutoTrack("東京競馬場", undefined, weekday)).toBe(false);
  expect(isAllowedAutoTrack("大井", "NAR", weekday)).toBe(false);
  expect(isAllowedAutoTrack("中山", "JRA", weekday)).toBe(false);
  expect(isAllowedAutoTrack("京都", "JRA", weekday)).toBe(false);
  expect(isAllowedAutoTrack("阪神", "JRA", weekday)).toBe(false);
  expect(isAllowedAutoTrack("園田", "JRA", weekday)).toBe(false);

  vi.useFakeTimers({ toFake: ["Date"] });
  const now = new Date("2026-11-24T01:00:00Z");
  vi.setSystemTime(now);
  const home = await mkdtemp(path.join(tmpdir(), "turflab-track-filter-"));
  const prompts: string[] = [];
  const infer = vi.fn(async (_dir: string, prompt: string) => {
    prompts.push(prompt);
    return {
      races: [
        {
          track: "高知", jurisdiction: "NAR", race_name: "高知ファイナル", race_no: 12,
          race_key_human: "2026-11-24|高知|12R",
          scheduled_start_at_jst: "2026-11-24T20:50:00+09:00",
          distance_m: 1400, surface: "ダート",
          horses: [{ horse_number: 1, horse_name: "コウチホース", jockey: "赤岡修次", status: "active" }],
          research: { source_url: "https://www.keiba.go.jp/KeibaWeb/TodayRaceInfo/DebaTable?k_babaCode=31", headcount: 1 },
        },
        {
          track: "園田", jurisdiction: "NAR", race_name: "園田メイン", race_no: 11,
          race_key_human: "2026-11-24|園田|11R",
          scheduled_start_at_jst: "2026-11-24T16:15:00+09:00",
          distance_m: 1400, surface: "ダート",
          horses: [{ horse_number: 1, horse_name: "ソノダホース", jockey: "吉村智洋", status: "active" }],
          research: { source_url: "https://www.keiba.go.jp/KeibaWeb/TodayRaceInfo/DebaTable?k_babaCode=27", headcount: 1 },
        },
        {
          track: "京都", jurisdiction: "JRA", race_name: "他場2", race_no: 11,
          race_key_human: "2026-11-24|京都|11R",
          scheduled_start_at_jst: "2026-11-24T15:35:00+09:00",
          distance_m: 1600, surface: "芝",
          horses: [{ horse_number: 1, horse_name: "キョウト", jockey: "騎手", status: "active" }],
          research: { source_url: "https://www.jra.go.jp/JRADB/accessD.html", headcount: 1 },
        },
      ],
      limitations: [],
    };
  });
  const api = vi.fn(async (url: string): Promise<Row> =>
    url === "/daily-state" ? { races: [] } : {});
  const worker = new LocalPredictionWorker(home, api, "", "fixture", infer);
  await worker.init();
  await worker.tick(now);

  const discoveryPrompt = prompts.find((p) => p.includes("対象競馬場は園田競馬"));
  expect(discoveryPrompt).toBeDefined();

  const dailyDir = path.join(home, "exchange", "daily", "2026-11-24");
  const files = await readdir(dailyDir);
  expect(files).toHaveLength(1);
  const report = JSON.parse(await readFile(path.join(dailyDir, files[0]), "utf8"));
  expect(report.races).toHaveLength(1);
  expect(report.races.map((r: { track: string }) => r.track)).toEqual(["園田"]);
  expect(report.limitations.join(" ")).toContain("対象外競馬場を除外");
});

it("sanitizes same-day prior races without future leaks and merges them into trends", () => {
  const sanitized = sanitizeSameDayPriorRaces([
    {
      race_no: 2,
      surface: "dirt",
      distance_m: 1400,
      field_size: 8,
      source_url: "https://www.keiba.go.jp/KeibaWeb/TodayRaceInfo/RaceMarkTable",
      runners: [
        { horse_number: 1, draw_number: 1, finish: 1, corners: [1, 1, 1, 1], last_3f_s: 39.2 },
        { horse_number: 2, draw_number: 2, finish: 2, corners: [2, 2, 2, 2], last_3f_s: 39.5 },
        { horse_number: 3, draw_number: 3, finish: 3, corners: [3, 3, 3, 3], last_3f_s: 39.7 },
        { horse_number: 6, draw_number: 6, finish: 4, corners: [6, 6, 6, 6], last_3f_s: 40.2 },
        { horse_number: 7, draw_number: 7, finish: 5, corners: [7, 7, 7, 7], last_3f_s: 40.5 },
        { horse_number: 8, draw_number: 8, finish: 6, corners: [8, 8, 8, 8], last_3f_s: 40.9 },
      ],
    },
    {
      race_no: 5,
      surface: "dirt",
      distance_m: 1400,
      source_url: "https://www.keiba.go.jp/KeibaWeb/TodayRaceInfo/RaceMarkTable",
      runners: [{ horse_number: 1, finish: 1, corners: [1] }],
    },
    {
      race_no: 6,
      surface: "dirt",
      distance_m: 1400,
      source_url: "https://www.keiba.go.jp/KeibaWeb/TodayRaceInfo/RaceMarkTable",
      runners: [{ horse_number: 1, finish: 1, corners: [1] }],
    },
    {
      race_no: 3,
      surface: "dirt",
      distance_m: 1400,
      source_url: "https://unofficial.example.com/result",
      runners: [{ horse_number: 1, finish: 1, corners: [1] }],
    },
  ], 5);

  expect(sanitized).toHaveLength(1);
  expect(sanitized[0].race_no).toBe(2);

  const extraRaces = [1, 3, 4].map((race_no) => ({
    ...sanitized[0],
    race_no,
  }));
  const pack: Row = {
    race: { race_id: "kochi-r5", scheduled_start_at: "2026-11-24T09:00:00Z" },
    course: { surface: "dirt", distance_m: 1400 },
  };
  const coreTrends: Row = {
    trends_version: "race-trends-v1",
    race_id: "kochi-r5",
    track_bias: { sampled_races: 0, eligible: false },
    same_day: { races: 0, top3_inner_draw_share: null, winners_inner_draw: 0 },
  };
  const merged = mergeSameDayTrends(
    coreTrends,
    { observed_at: "2026-11-24T08:00:00Z", prior_races: [...sanitized, ...extraRaces] },
    pack,
    "2026-11-24T08:30:00Z",
  );
  expect(merged).not.toBeNull();
  expect(obj(merged!.track_bias).sampled_races).toBe(4);
  expect(obj(merged!.track_bias).eligible).toBe(true);
  expect(obj(merged!.same_day).races).toBe(4);
  expect(obj(merged!.same_day).top3_inner_draw_share).toBe(1);
});

it("aborts AI invocation with LOCAL_WORKER_PAUSED when isPaused returns true", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "turflab-paused-"));
  const infer = vi.fn();
  const helperInfer = vi.fn();
  const api = async (routePath: string): Promise<Row> => {
    if (routePath === "/daily-state") return { races: [] };
    if (routePath === "/local-predictions/nar-csv/pending?include_data=1") return { files: [] };
    return {};
  };
  const worker = new LocalPredictionWorker(
    home,
    api,
    "",
    "gpt-6.2-sol",
    infer,
    24,
    undefined,
    10,
    helperInfer,
    "gemini-4-hydrogen-medium",
    6,
    false,
    "",
    undefined,
    undefined,
    async () => true,
  );
  await worker.init();
  await expect(
    (worker as unknown as {
      generate(key: string, prompt: string): Promise<Row | null>;
    }).generate("2026-12-01-research-1", "test"),
  ).rejects.toThrow("LOCAL_WORKER_PAUSED");
  expect(infer).not.toHaveBeenCalled();
  expect(helperInfer).not.toHaveBeenCalled();
});

it("imports a locked Core prediction for a Sonoda name-only race in freeMode even when Stage 1 history is blocked", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime("2026-12-09T00:05:00Z");
  const repo = new MemoryRepository();
  const home = await mkdtemp(path.join(tmpdir(), "turflab-sonoda-e2e-"));
  await mkdir(path.join(home, "nar-csv"), { recursive: true });
  await writeFile(
    path.join(home, "nar-csv", "sonoda.csv"),
    [
      "競馬場,競走年月日,レース番号,枠番,馬番,馬名,騎手名,着順,タイム,上がり3F",
      "園田,2026/12/02,1,1,1,ソノダワン,吉村智,1,1300,38.5",
      "園田,2026/12/02,1,2,2,モブア,下原理,2,1304,38.9",
      "園田,2026/12/03,1,1,1,モブイ,廣瀬航,1,1302,38.7",
      "園田,2026/12/03,1,2,2,ソノダツー,永井孝,2,1305,39.0",
    ].join("\n"),
    "utf8",
  );
  const api = async (url: string, body?: unknown) =>
    obj(await route(repo, new Request("http://local/api" + url, {
      method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), new Date().toISOString()));
  const helperInfer = vi.fn(async (dir: string, prompt: string): Promise<Row> => {
    await writeFile(path.join(dir, "receipt.json"), JSON.stringify({ finished_at: new Date().toISOString() }));
    if (prompt.includes("対象競馬場は園田競馬")) {
      return {
        races: [{
          track: "園田",
          jurisdiction: "NAR",
          race_name: "園田テスト特別",
          race_no: 11,
          race_key_human: "2026-12-09|園田|11R",
          scheduled_start_at_jst: "2026-12-09T16:05:00+09:00",
          distance_m: 1400,
          surface: "ダート",
          horses: [
            { horse_number: 1, horse_name: "ソノダワン", jockey: "吉村智洋", draw_number: 1, weight_kg: 56, status: "active", recent_runs: [] },
            { horse_number: 2, horse_name: "ソノダツー", jockey: "永井孝典", draw_number: 2, weight_kg: 55, status: "active", recent_runs: [] },
          ],
          research: {
            source_url: "https://www.keiba.go.jp/KeibaWeb/TodayRaceInfo/DebaTable?k_raceDate=2026%2f12%2f09&k_raceNo=11&k_babaCode=27",
            headcount: 2,
            weather: "晴",
            going: "重",
            selection_reason: "園田特別",
            limitations: [],
          },
        }],
        limitations: [],
      };
    }
    if (prompt.includes("まず直近1走を全頭調べ")) {
      return { blocked: true, reason: "直接HTTPS取得が環境ルールで制限" };
    }
    return { blocked: true, reason: "skip optional" };
  });
  const infer = vi.fn(async (dir: string, prompt: string): Promise<Row> => {
    await writeFile(path.join(dir, "receipt.json"), JSON.stringify({ finished_at: new Date().toISOString() }));
    if (!prompt.includes("AI自由予想モード")) return { blocked: true, reason: "skip" };
    const packs = await readdir(path.join(home, "exchange", "packs", "2026-12-09"));
    const latestFile = packs.sort().at(-1)!;
    const pack = obj(JSON.parse(await readFile(path.join(home, "exchange", "packs", "2026-12-09", latestFile), "utf8")).pack);
    const base = wizardAnswer(pack, new Date().toISOString());
    return {
      ...base,
      limitations: ["配列形式の補足メモ"],
      free_analysis: "園田自由予想メモ",
      hit_picks: [{ ticket_type: "quinella", selections_json: [1, 2], amount_yen: 600 }],
      horse_evaluations: rows(base.horse_evaluations).map((ev) => ({ ...ev, extra_ignored: 1 })),
    };
  });
  const worker = new LocalPredictionWorker(
    home, api, "", "gpt-6.2-sol", infer, 24, undefined, 10, helperInfer, "gemini-4-hydrogen-medium", 6, true,
  );
  await worker.init();
  for (let i = 0; i < 6; i++) {
    vi.setSystemTime(Date.parse("2026-12-09T00:05:00Z") + i * 60_000);
    await worker.tick(new Date());
  }
  const packs = await readdir(path.join(home, "exchange", "packs", "2026-12-09"));
  const latestPack = obj(JSON.parse(await readFile(path.join(home, "exchange", "packs", "2026-12-09", packs.sort().at(-1)!), "utf8")).pack);
  expect(obj(latestPack.provenance ?? {}).research).toBeUndefined();
  expect(rows(obj(obj(latestPack.research).jockey_stats).jockeys)).toMatchObject([
    { jockey: "吉村智洋", at_track: { starts: 1, wins: 1 } },
    { jockey: "永井孝典", at_track: { starts: 1, wins: 0, top3: 1 } },
  ]);
  const dash = await api("/races?date=2026-12-09");
  expect(rows(dash.races)).toMatchObject([
    { track_name: "園田", race_number: 11, prediction_status: "locked", missing: [] },
  ]);
  expect(await repo.list("predictions")).toEqual([
    expect.objectContaining({ status: "locked", kind: "morning" }),
  ]);
});

it("does not fabricate missing null component scores when importing freeMode answers", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime("2026-12-09T00:05:00Z");
  const repo = new MemoryRepository();
  const home = await mkdtemp(path.join(tmpdir(), "turflab-sonoda-null-"));
  const api = async (url: string, body?: unknown) =>
    obj(await route(repo, new Request("http://local/api" + url, {
      method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), new Date().toISOString()));
  const helperInfer = vi.fn(async (dir: string, prompt: string): Promise<Row> => {
    await writeFile(path.join(dir, "receipt.json"), JSON.stringify({ finished_at: new Date().toISOString() }));
    if (prompt.includes("対象競馬場は園田競馬")) {
      return {
        races: [{
          track: "園田",
          jurisdiction: "NAR",
          race_name: "園田欠測テスト",
          race_no: 10,
          race_key_human: "2026-12-09|園田|10R",
          scheduled_start_at_jst: "2026-12-09T15:30:00+09:00",
          distance_m: 1400,
          surface: "ダート",
          horses: [
            { horse_number: 1, horse_name: "テストア", jockey: "下原理", draw_number: 1, weight_kg: 56, status: "active", recent_runs: [] },
            { horse_number: 2, horse_name: "テストイ", jockey: "廣瀬航", draw_number: 2, weight_kg: 55, status: "active", recent_runs: [] },
          ],
          research: {
            source_url: "https://www.keiba.go.jp/KeibaWeb/TodayRaceInfo/DebaTable?k_raceDate=2026%2f12%2f09&k_raceNo=10&k_babaCode=27",
            headcount: 2,
            going: "重",
          },
        }],
        limitations: [],
      };
    }
    return { blocked: true, reason: "skip" };
  });
  const infer = vi.fn(async (dir: string): Promise<Row> => {
    await writeFile(path.join(dir, "receipt.json"), JSON.stringify({ finished_at: new Date().toISOString() }));
    const packs = await readdir(path.join(home, "exchange", "packs", "2026-12-09"));
    const pack = obj(JSON.parse(await readFile(path.join(home, "exchange", "packs", "2026-12-09", packs.sort().at(-1)!), "utf8")).pack);
    const base = wizardAnswer(pack, new Date().toISOString());
    return {
      ...base,
      horse_evaluations: rows(base.horse_evaluations).map((ev, idx) =>
        idx === 0
          ? { ...ev, components: { ...obj(ev.components), horse_jockey_course: null } }
          : ev),
    };
  });
  const worker = new LocalPredictionWorker(
    home, api, "", "gpt-6.2-sol", infer, 24, undefined, 10, helperInfer, "gemini-4-hydrogen-medium", 6, true,
  );
  await worker.init();
  for (let i = 0; i < 6; i++) {
    vi.setSystemTime(Date.parse("2026-12-09T00:05:00Z") + i * 60_000);
    await worker.tick(new Date());
  }
  expect(await repo.list("predictions")).toHaveLength(0);
  const dash = await api("/races?date=2026-12-09");
  expect(rows(dash.races)[0].prediction_status).toBe("missing");
});

it("allows Tokyo (JRA) primary and Kochi (NAR) secondary on JST weekends (#124)", async () => {
  expect(isJstWeekend("2026-12-11")).toBe(false); // Friday
  expect(isJstWeekend("2026-12-12")).toBe(true); // Saturday
  expect(isJstWeekend("2026-12-13")).toBe(true); // Sunday
  expect(isJstWeekend("2026-12-14")).toBe(false); // Monday

  const sunday = "2026-12-13";
  expect(autoTrackPolicy(sunday).priority).toEqual(["東京", "高知"]);
  expect(isAllowedAutoTrack("東京", "JRA", sunday)).toBe(true);
  expect(isAllowedAutoTrack("高知", "NAR", sunday)).toBe(true);
  expect(isAllowedAutoTrack("園田", "NAR", sunday)).toBe(false);
  expect(isAllowedAutoTrack("中山", "JRA", sunday)).toBe(false);
  expect(isAllowedAutoTrack("東京", "NAR", sunday)).toBe(false);
  expect(isAllowedAutoTrack("高知", "JRA", sunday)).toBe(false);

  vi.useFakeTimers({ toFake: ["Date"] });
  // 2026-12-13T01:00:00Z = 2026-12-13 10:00 JST (Sunday)
  const now = new Date("2026-12-13T01:00:00Z");
  vi.setSystemTime(now);
  const home = await mkdtemp(path.join(tmpdir(), "turflab-weekend-policy-"));
  const prompts: string[] = [];
  const infer = vi.fn(async (_dir: string, prompt: string) => {
    prompts.push(prompt);
    return {
      races: [
        {
          track: "園田", jurisdiction: "NAR", race_name: "園田除外", race_no: 11,
          race_key_human: "2026-12-13|園田|11R",
          scheduled_start_at_jst: "2026-12-13T16:15:00+09:00",
          distance_m: 1400, surface: "ダート",
          horses: [{ horse_number: 1, horse_name: "ソノダ", jockey: "吉村智洋", status: "active" }],
          research: { source_url: "https://www.keiba.go.jp/KeibaWeb/TodayRaceInfo/DebaTable?k_babaCode=27", headcount: 1 },
        },
        {
          track: "高知", jurisdiction: "NAR", race_name: "双名島特別", race_no: 11,
          race_key_human: "2026-12-13|高知|11R",
          scheduled_start_at_jst: "2026-12-13T20:20:00+09:00",
          distance_m: 1400, surface: "ダート",
          horses: [{ horse_number: 1, horse_name: "コウチA", jockey: "赤岡修次", status: "active" }],
          research: { source_url: "https://www.keiba.go.jp/KeibaWeb/TodayRaceInfo/DebaTable?k_babaCode=31", headcount: 1 },
        },
        {
          track: "東京", jurisdiction: "JRA", race_name: "東京メイン", race_no: 11,
          race_key_human: "2026-12-13|東京|11R",
          scheduled_start_at_jst: "2026-12-13T15:35:00+09:00",
          distance_m: 1600, surface: "芝",
          horses: [{ horse_number: 1, horse_name: "トウキョウA", jockey: "ルメール", status: "active" }],
          research: { source_url: "https://www.jra.go.jp/JRADB/accessD.html", headcount: 1 },
        },
        {
          track: "東京", jurisdiction: "JRA", race_name: "東京準メイン", race_no: 10,
          race_key_human: "2026-12-13|東京|10R",
          scheduled_start_at_jst: "2026-12-13T15:00:00+09:00",
          distance_m: 1400, surface: "ダート",
          horses: [{ horse_number: 1, horse_name: "トウキョウB", jockey: "武豊", status: "active" }],
          research: { source_url: "https://www.jra.go.jp/JRADB/accessD.html", headcount: 1 },
        },
        {
          track: "高知", jurisdiction: "NAR", race_name: "高知ファイナル", race_no: 12,
          race_key_human: "2026-12-13|高知|12R",
          scheduled_start_at_jst: "2026-12-13T20:50:00+09:00",
          distance_m: 1300, surface: "ダート",
          horses: [{ horse_number: 1, horse_name: "コウチB", jockey: "永森大智", status: "active" }],
          research: { source_url: "https://www.keiba.go.jp/KeibaWeb/TodayRaceInfo/DebaTable?k_babaCode=31", headcount: 1 },
        },
      ],
      limitations: [],
    };
  });
  const api = vi.fn(async (url: string): Promise<Row> =>
    url === "/daily-state" ? { races: [] } : {});
  const worker = new LocalPredictionWorker(home, api, "", "fixture", infer);
  await worker.init();
  await worker.tick(now);

  const discoveryPrompt = prompts.find((p) => p.includes("東京競馬（JRA）を最優先"));
  expect(discoveryPrompt).toBeDefined();

  const dailyDir = path.join(home, "exchange", "daily", "2026-12-13");
  const files = await readdir(dailyDir);
  expect(files).toHaveLength(1);
  const report = JSON.parse(await readFile(path.join(dailyDir, files[0]), "utf8"));
  // MAX_AUTO_RACES=3: Tokyo (2 races) prioritized first, then 1 Kochi race fills remaining slot; Sonoda excluded
  expect(report.races).toHaveLength(3);
  expect(report.races.map((r: { track: string }) => r.track)).toEqual(["東京", "東京", "高知"]);
  expect(report.limitations.join(" ")).toContain("対象外競馬場を除外");
});

it("falls back to Oi on JST weekdays when Sonoda is not held and skips when neither is held (#188)", async () => {
  const monday = "2026-12-14"; // Monday
  const sunday = "2026-12-13"; // Sunday

  // Unit policy checks
  const withSonoda = autoTrackPolicy(monday, ["園田", "大井"]);
  expect(withSonoda.priority).toEqual(["園田"]);
  expect(withSonoda.skip_discovery).toBe(false);
  expect(isAllowedAutoTrack("園田", "NAR", monday, withSonoda)).toBe(true);
  expect(isAllowedAutoTrack("大井", "NAR", monday, withSonoda)).toBe(false);

  const withOiOnly = autoTrackPolicy(monday, ["大井", "名古屋"]);
  expect(withOiOnly.priority).toEqual(["大井"]);
  expect(withOiOnly.skip_discovery).toBe(false);
  expect(isAllowedAutoTrack("大井", "NAR", monday, withOiOnly)).toBe(true);
  expect(isAllowedAutoTrack("大井競馬場", "NAR", monday, withOiOnly)).toBe(true);
  expect(isAllowedAutoTrack("名古屋", "NAR", monday, withOiOnly)).toBe(false);
  expect(isAllowedAutoTrack("園田", "NAR", monday, withOiOnly)).toBe(false);

  const withNeither = autoTrackPolicy(monday, ["川崎", "名古屋"]);
  expect(withNeither.priority).toEqual([]);
  expect(withNeither.skip_discovery).toBe(true);

  const unverified = autoTrackPolicy(monday, null);
  expect(unverified.priority).toEqual(["園田"]);
  expect(unverified.skip_discovery).toBe(false);
  expect(isAllowedAutoTrack("大井", "NAR", monday, unverified)).toBe(false);

  // Weekend policy remains unchanged regardless of weekdayVenues
  const weekendPolicy = autoTrackPolicy(sunday, ["大井"]);
  expect(weekendPolicy.priority).toEqual(["東京", "高知"]);
  expect(weekendPolicy.skip_discovery).toBe(false);

  const makeTopHtml = (babaCodes: string[]) =>
    `<html><body>${babaCodes
      .map((code) => `<a href="/KeibaWeb/TodayRaceInfo/RaceList?k_raceDate=2026%2F12%2F14&amp;k_babaCode=${code}">場</a>`)
      .join("")}</body></html>`;

  vi.useFakeTimers({ toFake: ["Date"] });
  const now = new Date("2026-12-14T01:00:00Z"); // 2026-12-14 10:00 JST (Monday)
  vi.setSystemTime(now);

  // Case 1: Sonoda not held, Oi held -> Oi selected, other tracks excluded
  {
    const home = await mkdtemp(path.join(tmpdir(), "turflab-oi-fallback-"));
    const prompts: string[] = [];
    const infer = vi.fn(async (_dir: string, prompt: string) => {
      prompts.push(prompt);
      return {
        races: [
          {
            track: "大井", jurisdiction: "NAR", race_name: "大井メイン", race_no: 11,
            race_key_human: "2026-12-14|大井|11R",
            scheduled_start_at_jst: "2026-12-14T20:10:00+09:00",
            distance_m: 1600, surface: "ダート",
            horses: [{ horse_number: 1, horse_name: "オオイホース", jockey: "矢野貴之", status: "active" }],
            research: { source_url: "https://www.keiba.go.jp/KeibaWeb/TodayRaceInfo/DebaTable?k_babaCode=20", headcount: 1 },
          },
          {
            track: "名古屋", jurisdiction: "NAR", race_name: "名古屋除外", race_no: 11,
            race_key_human: "2026-12-14|名古屋|11R",
            scheduled_start_at_jst: "2026-12-14T16:30:00+09:00",
            distance_m: 1500, surface: "ダート",
            horses: [{ horse_number: 1, horse_name: "ナゴヤホース", jockey: "岡部誠", status: "active" }],
            research: { source_url: "https://www.keiba.go.jp/KeibaWeb/TodayRaceInfo/DebaTable?k_babaCode=24", headcount: 1 },
          },
        ],
        limitations: [],
      };
    });
    const mockFetch = (async () => new Response(makeTopHtml(["20", "24"]), { status: 200 })) as unknown as typeof fetch;
    const api = vi.fn(async (url: string): Promise<Row> => (url === "/daily-state" ? { races: [] } : {}));
    const worker = new LocalPredictionWorker(
      home, api, "", "fixture", infer,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      mockFetch,
    );
    await worker.init();
    await worker.tick(now);

    expect(prompts.find((p) => p.includes("対象競馬場は大井競馬（NAR）のみ"))).toBeDefined();
    const dailyDir = path.join(home, "exchange", "daily", monday);
    const files = await readdir(dailyDir);
    expect(files).toHaveLength(1);
    const report = JSON.parse(await readFile(path.join(dailyDir, files[0]), "utf8"));
    expect(report.races.map((r: { track: string }) => r.track)).toEqual(["大井"]);
    expect(report.limitations.join(" ")).toContain("対象外競馬場を除外");
  }

  // Case 2: Both Sonoda (27) and Oi (20) held -> Sonoda only, Oi excluded
  {
    const home = await mkdtemp(path.join(tmpdir(), "turflab-sonoda-priority-"));
    const prompts: string[] = [];
    const infer = vi.fn(async (_dir: string, prompt: string) => {
      prompts.push(prompt);
      return {
        races: [
          {
            track: "大井", jurisdiction: "NAR", race_name: "大井除外", race_no: 11,
            race_key_human: "2026-12-14|大井|11R",
            scheduled_start_at_jst: "2026-12-14T20:10:00+09:00",
            distance_m: 1600, surface: "ダート",
            horses: [{ horse_number: 1, horse_name: "オオイ", jockey: "矢野貴之", status: "active" }],
            research: { source_url: "https://www.keiba.go.jp/KeibaWeb/TodayRaceInfo/DebaTable?k_babaCode=20", headcount: 1 },
          },
          {
            track: "園田", jurisdiction: "NAR", race_name: "園田メイン", race_no: 11,
            race_key_human: "2026-12-14|園田|11R",
            scheduled_start_at_jst: "2026-12-14T16:15:00+09:00",
            distance_m: 1400, surface: "ダート",
            horses: [{ horse_number: 1, horse_name: "ソノダ", jockey: "吉村智洋", status: "active" }],
            research: { source_url: "https://www.keiba.go.jp/KeibaWeb/TodayRaceInfo/DebaTable?k_babaCode=27", headcount: 1 },
          },
        ],
        limitations: [],
      };
    });
    const mockFetch = (async () => new Response(makeTopHtml(["20", "27"]), { status: 200 })) as unknown as typeof fetch;
    const api = vi.fn(async (url: string): Promise<Row> => (url === "/daily-state" ? { races: [] } : {}));
    const worker = new LocalPredictionWorker(
      home, api, "", "fixture", infer,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      mockFetch,
    );
    await worker.init();
    await worker.tick(now);

    expect(prompts.find((p) => p.includes("対象競馬場は園田競馬（NAR）のみ"))).toBeDefined();
    const dailyDir = path.join(home, "exchange", "daily", monday);
    const files = await readdir(dailyDir);
    const report = JSON.parse(await readFile(path.join(dailyDir, files[0]), "utf8"));
    expect(report.races.map((r: { track: string }) => r.track)).toEqual(["園田"]);
  }

  // Case 3: Neither Sonoda nor Oi held -> discovery skipped without calling infer
  {
    const home = await mkdtemp(path.join(tmpdir(), "turflab-neither-skip-"));
    const infer = vi.fn(async () => ({ races: [], limitations: [] }));
    const mockFetch = (async () => new Response(makeTopHtml(["21", "24"]), { status: 200 })) as unknown as typeof fetch;
    const api = vi.fn(async (url: string): Promise<Row> => (url === "/daily-state" ? { races: [] } : {}));
    const worker = new LocalPredictionWorker(
      home, api, "", "fixture", infer,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      mockFetch,
    );
    await worker.init();
    await worker.tick(now);

    expect(infer).not.toHaveBeenCalled();
    const files = await readdir(path.join(home, "exchange", "daily", monday)).catch(() => []);
    expect(files).toHaveLength(0);
  }

  // Case 4: Venue schedule fetch fails -> do not expand beyond Sonoda
  {
    const home = await mkdtemp(path.join(tmpdir(), "turflab-unverified-weekday-"));
    const prompts: string[] = [];
    const infer = vi.fn(async (_dir: string, prompt: string) => {
      prompts.push(prompt);
      return {
        races: [
          {
            track: "大井", jurisdiction: "NAR", race_name: "大井除外", race_no: 11,
            race_key_human: "2026-12-14|大井|11R",
            scheduled_start_at_jst: "2026-12-14T20:10:00+09:00",
            distance_m: 1600, surface: "ダート",
            horses: [{ horse_number: 1, horse_name: "オオイ", jockey: "矢野貴之", status: "active" }],
            research: { source_url: "https://www.keiba.go.jp/KeibaWeb/TodayRaceInfo/DebaTable?k_babaCode=20", headcount: 1 },
          },
        ],
        limitations: [],
      };
    });
    const mockFetch = (async () => new Response("error", { status: 503 })) as unknown as typeof fetch;
    const api = vi.fn(async (url: string): Promise<Row> => (url === "/daily-state" ? { races: [] } : {}));
    const worker = new LocalPredictionWorker(
      home, api, "", "fixture", infer,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      mockFetch,
    );
    await worker.init();
    await worker.tick(now);

    expect(prompts.find((p) => p.includes("対象競馬場は園田競馬（NAR）のみ"))).toBeDefined();
    const dailyDir = path.join(home, "exchange", "daily", monday);
    const files = await readdir(dailyDir);
    const report = JSON.parse(await readFile(path.join(dailyDir, files[0]), "utf8"));
    expect(report.races).toEqual([]);
  }
});
