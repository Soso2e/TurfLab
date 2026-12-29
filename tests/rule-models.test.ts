import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { buildRaceInputFromDetail } from "../apps/web/src/PredictionDeskPanel";
import { RuleTrialPanel } from "../apps/web/src/RuleTrialPanel";
import {
  buildPredictionDeskChatPrompt, buildPredictionDeskPrompt, evaluatePredictionChecklist, normalizeRaceInput,
  type PredictionDeskRaceInput,
} from "../packages/shared/src/prediction-desk";
import { MemoryRepository } from "../packages/shared/src/repository";
import {
  composeRulesMarkdown, matchRuleModel, RULE_MODEL_REGISTRY, selectRuleModels, validateRuleModelRegistry,
  type RuleModelManifest, type RuleModelRegistry, type RuleModelStatus,
} from "../packages/shared/src/rule-models";
import {
  buildRuleTrialReport, mechanicalIndexTop3, parseRuleTrialOutput, stripMarketText, toOddsFreeRaceInput, top3Horses,
  type RuleTrialReport, type RuleTrialRow,
} from "../packages/shared/src/rule-trials";
import { aiForecastFromAnswer } from "../scripts/independent-ai-assessment";
import { applyRuleModel, checkRuleModelFiles } from "../scripts/rule-model-files";
import { axisMissDifference } from "../scripts/rule-trial-report";
import { runRuleTrialArm, type RuleTrialJob } from "../scripts/rule-trial-runner";
import { recordManualResult } from "../workers/api/src/manual-flow";
import { PredictionDeskStore } from "../workers/api/src/prediction-desk";
import { buildTrialFacts } from "../workers/api/src/rule-trials";

const NOW = "2027-01-10T05:00:00.000Z";
const START = "2027-01-10T17:00:00+09:00";
const AFTER = "2027-01-10T09:00:00.000Z";
const DOCS = { rulesMarkdown: "共通ルール\n", systemPromptMarkdown: "システム\n" };
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
type Json = Record<string, unknown>;

function race(overrides: Json = {}) {
  return {
    date_jst: "2027-01-10", track: "高知", race_no: 5, race_name: "基準特別", scheduled_start_at_jst: START,
    surface: "ダート", distance_m: 1400, race_class: "C2", going: "良", weather: "晴", trends: "前残り", source: "test",
    retrieved_at: "2027-01-10T12:00:00+09:00",
    horses: [1, 2, 3, 4].map((n) => ({
      horse_number: n, horse_name: `基準馬${n}`, jockey: `騎手${n}`, draw_number: n, weight_kg: 55, odds: n * 2.5, index_score: 80 - n * 3,
      recent_runs: `高知1400m ${n}着`, aptitude: "良", running_style: n === 1 ? "逃げ" : "差し", experience_note: null, distance_record: "1-1-1-1",
    })),
    ...overrides,
  };
}
function answer(overrides: Json = {}) {
  return {
    bet_pattern: "custom", axis: [{ horse_number: 1, reason: "指数" }],
    partners: [{ horse_number: 2, reason: "相手" }, { horse_number: 3, reason: "相手" }], longshots: [],
    bets: [{ ticket_type: "trio", selections: [1, 2, 3], suggested_amount_yen: 600, reason: "本線" }],
    rationale: "根拠", trend_summary: "傾向", pace_scenario: { pace: "middle", summary: "展開" }, risks: [], missing_data: [],
    forecast: {
      win_probabilities: [0.4, 0.3, 0.2, 0.1].map((p, i) => ({ horse_number: i + 1, p })),
      top3_probabilities: [0.9, 0.8, 0.7, 0.6].map((p, i) => ({ horse_number: i + 1, p })),
      corner_ranks: [1, 2, 3, 4].map((n) => ({ horse_number: n, first: n, last: n })), pace_class: "middle", pace_z: null, reason_categories: ["form"],
    },
    ...overrides,
  };
}
function storage() {
  const map = new Map<string, unknown>();
  return {
    map,
    async get<T = unknown>(k: string) { return structuredClone(map.get(k)) as T | undefined; },
    async put<T = unknown>(k: string, v: T) { map.set(k, structuredClone(v)); },
  };
}
function client(store: PredictionDeskStore, repo?: MemoryRepository) {
  return async <T = Json>(route: string, body?: unknown, now = NOW) => {
    const res = await store.route(new Request(`https://local/api/prediction-desk${route}`, body === undefined ? {} : {
      method: "POST", body: JSON.stringify(body),
    }), { repo, now });
    return { status: res.status, data: (await res.json()) as T };
  };
}
function withStatus(changes: { id: string; to: RuleModelStatus; races?: number; approved?: boolean }[], models?: RuleModelManifest[]): RuleModelRegistry {
  const events = structuredClone(RULE_MODEL_REGISTRY.events);
  for (const m of (models ?? []).filter((x) => !RULE_MODEL_REGISTRY.models.includes(x)))
    events.push({ seq: events.length + 1, at: NOW, model_id: m.id, version: m.version, from: null, to: "testing", reason: "test", manifest_sha256: "a".repeat(64) });
  for (const c of changes)
    events.push({
      seq: events.length + 1, at: NOW, model_id: c.id, version: "v0.1", from: "testing", to: c.to, reason: "test",
      ...(c.approved === false ? {} : { approval: { approved_by: "owner", approved_at: NOW, reference: "PR" } }),
      forward_validation: { unused_race_count: c.races ?? 30, report_reference: "report" },
    });
  return { schema_version: "rule-model-registry-v1", models: models ?? RULE_MODEL_REGISTRY.models, events };
}
const adoptedKochi = () => withStatus([{ id: "kochi", to: "adopted" }]);

describe("rule model registry", () => {
  it("matches every folder, body and registered manifest", async () => {
    expect(await checkRuleModelFiles()).toEqual([]);
    const root = "prompts/rule-models";
    const folders = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory())
      .flatMap((d) => readdirSync(path.join(root, d.name)).map((v) => `${d.name}@${v}`)).sort();
    expect(folders).toEqual(RULE_MODEL_REGISTRY.models.map((m) => `${m.id}@${m.version}`).sort());
  });
  it("adopts only with 30 forward races and explicit approval, and never revives a rejected version", () => {
    expect(validateRuleModelRegistry(adoptedKochi())).toEqual([]);
    expect(validateRuleModelRegistry(withStatus([{ id: "kochi", to: "adopted", races: 29 }])).join()).toContain("30レース");
    expect(validateRuleModelRegistry(withStatus([{ id: "kochi", to: "adopted", approved: false }])).join()).toContain("承認");
    const revived = withStatus([{ id: "kochi", to: "rejected" }, { id: "kochi", to: "testing" }]);
    revived.events.at(-1)!.from = "rejected";
    expect(validateRuleModelRegistry(revived).join()).toContain("変更できません");
  });
  it("rejects market conditions and in-place edits of a version", async () => {
    const bad = structuredClone(RULE_MODEL_REGISTRY);
    (bad.models[0].conditions as Json).popularity = { max: 3 };
    expect(validateRuleModelRegistry(bad).join()).toContain("オッズ・人気");
    const edited = structuredClone(RULE_MODEL_REGISTRY);
    edited.models[0].evidence.sample_size = 99;
    expect((await checkRuleModelFiles(process.cwd(), edited)).join()).toContain("登録時と違います");
  });
  it("applies 高知 and 笠松 only at their own track and keeps them out of the normal prediction", () => {
    const pick = (track: string) => selectRuleModels(normalizeRaceInput(race({ track })));
    expect(pick("高知").testing.map((m) => m.id)).toEqual(["kochi"]);
    expect(pick("高知競馬場").testing.map((m) => m.id)).toEqual(["kochi"]);
    expect(pick("笠松").testing.map((m) => m.id)).toEqual(["kasamatsu"]);
    expect(pick("大井").testing).toEqual([]);
    for (const t of ["高知", "笠松", "大井"]) expect(pick(t).adopted).toBeNull();
  });
  it("prefers the more specific adopted model, refuses ties, and does not guess missing values", () => {
    const base = RULE_MODEL_REGISTRY.models[0];
    const sprint: RuleModelManifest = { ...base, id: "kochi-1400", forecaster_id: "rule-kochi-1400", conditions: { tracks: ["高知"], distance_m: { min: 1400, max: 1400 } } };
    const twin: RuleModelManifest = { ...base, id: "kochi-twin", forecaster_id: "rule-kochi-twin" };
    const input = normalizeRaceInput(race());
    const adopt = (...m: RuleModelManifest[]) => withStatus(m.map((x) => ({ id: x.id, to: "adopted" as const })), [...RULE_MODEL_REGISTRY.models, ...m.filter((x) => x !== base)]);
    expect(selectRuleModels(input, adopt(base, sprint)).adopted?.id).toBe("kochi-1400");
    const tie = selectRuleModels(input, adopt(base, twin));
    expect(tie.adopted).toBeNull();
    expect(tie.conflict).toContain("共通ルールだけ");
    expect(matchRuleModel(sprint, { ...input, distance_m: null })).toMatchObject({ matched: false, undetermined: ["距離"] });
  });
});

describe("normal prediction stays unchanged", () => {
  it("keeps the pre-implementation prompts byte for byte", () => {
    // ルールモデル導入前（main 11543bb）に同じ入力で記録した値。
    const input = normalizeRaceInput(race());
    expect(sha(buildPredictionDeskPrompt({ ...DOCS, raceInput: input }))).toBe("fd657b963fee4593daed9ef344747f316392eb2fa9db75cd1da75061a91af72a");
    expect(sha(buildPredictionDeskChatPrompt({ ...DOCS, raceInput: input, currentVersion: null, currentOutput: null, history: [], userMessage: "質問" })))
      .toBe("63b531df8a2c8f08f87a5299de70908e5bd073695994ecf8d2077fb0650fe952");
    expect(sha(JSON.stringify(evaluatePredictionChecklist(input)))).toBe("94f1fe8de269302211282b573b6837ce07bcbff90757255522ccfa3308b41313");
    expect(composeRulesMarkdown(DOCS.rulesMarkdown, null)).toBe(DOCS.rulesMarkdown);
  });
  it("uses the same adopted model for single, batch, and chat, and records it on each revision", async () => {
    const store = new PredictionDeskStore(storage(), adoptedKochi());
    const call = client(store);
    const job = (await call("/jobs", { race_input: race(), register_manual_record: false })).data as Json;
    expect(job.rule_model).toMatchObject({ id: "kochi", version: "v0.1" });
    const batch = (await call<{ jobs: Json[] }>("/batch", { race_input: race(), models: ["a", "b"] })).data;
    expect(batch.jobs.map((j) => j.rule_model)).toEqual([job.rule_model, job.rule_model]);
    await call(`/jobs/${job.job_id}/complete`, { output: answer(), prompt: "使った指示文", selected_model: "gemini-helium-medium" });
    const session = (await call<{ revisions: Json[] }>(`/sessions?race_key=${encodeURIComponent("2027-01-10|高知|5")}`)).data;
    expect(session.revisions[0].rule_model).toEqual(job.rule_model);
    const chat = (await call<{ job: Json }>("/chat", { race_input: race(), message: "相手は?" })).data;
    expect(chat.job.rule_model).toEqual(job.rule_model);
    expect((await call(`/jobs/${job.job_id}/prompt`)).data).toMatchObject({ prompt: "使った指示文", rule_model: job.rule_model, selected_model: "gemini-helium-medium" });
  });
  it("keeps the original rule model when a common-rules prediction is revised after an adoption", async () => {
    const shared = storage();
    const before = client(new PredictionDeskStore(shared));
    const job = (await before("/jobs", { race_input: race(), register_manual_record: false })).data as Json;
    await before(`/jobs/${job.job_id}/complete`, { output: answer() });
    const chat = await client(new PredictionDeskStore(shared, adoptedKochi()))<{ job: Json }>("/chat", { race_input: race(), message: "改訂" });
    expect(chat.data.job.rule_model).toBeNull();
  });
  it("does not run a rule model whose text differs from the registered hash", async () => {
    const m = RULE_MODEL_REGISTRY.models[0];
    const ref = { id: m.id, version: m.version, name: m.name, sha256: m.rules_sha256 };
    expect(await applyRuleModel("共通", ref)).toContain("逃げ・先行");
    await expect(applyRuleModel("共通", { ...ref, sha256: "0".repeat(64) })).rejects.toThrow("HASH_MISMATCH");
  });
});

describe("odds-free trial input", () => {
  it("drops odds and popularity from every prompt field without guessing", () => {
    expect(stripMarketText("高知1400m 3番人気2着 / 高知1300m 1着").text).toBe("高知1400m 2着 / 高知1300m 1着");
    expect(stripMarketText("前残り。1番人気が飛ぶ日。内有利").text).toBe("前残り。内有利");
    expect(stripMarketText("単勝2.8倍").text).toBeNull();
    expect(stripMarketText("差し有利").text).toBe("差し有利");
    const dirty = race({ trends: "配当が荒れている" });
    dirty.horses[0].experience_note = "オッズ妙味あり" as unknown as null;
    const { raceInput, removed } = toOddsFreeRaceInput(normalizeRaceInput(dirty));
    expect(raceInput.horses.every((h) => h.odds === null && !h.unconfirmed_fields.includes("odds"))).toBe(true);
    expect(raceInput.trends).toBeNull();
    expect(JSON.stringify(raceInput)).not.toMatch(/人気|オッズ|配当/);
    expect(removed).toHaveLength(2);
  });
  it("rejects bets outside the shared virtual budget instead of repairing them", () => {
    const input = toOddsFreeRaceInput(normalizeRaceInput(race())).raceInput;
    expect(parseRuleTrialOutput(answer(), input).bets).toHaveLength(1);
    expect(parseRuleTrialOutput(answer({ bets: [] }), input).bets).toEqual([]);
    expect(() => parseRuleTrialOutput(answer({ bets: [{ ticket_type: "trio", selections: [1, 2, 3], suggested_amount_yen: 100, reason: "x" }] }), input)).toThrow("600円");
    expect(() => parseRuleTrialOutput(answer({ bets: [{ ticket_type: "trifecta", selections: [1, 2, 3], suggested_amount_yen: 600, reason: "x" }] }), input)).toThrow("三連複だけ");
  });
  it("marks the mechanical arm as insufficient when an index is missing or tied", () => {
    const input = (scores: (number | null)[]) => ({ ...normalizeRaceInput(race()), horses: normalizeRaceInput(race()).horses.map((h, i) => ({ ...h, index_score: scores[i] })) });
    expect(mechanicalIndexTop3(input([70, 90, 80, 60]))).toMatchObject({ ok: true, ranked: [2, 3, 1] });
    expect(mechanicalIndexTop3(input([70, 90, null, 60]))).toMatchObject({ ok: false });
    expect(mechanicalIndexTop3(input([70, 90, 80, 70]))).toMatchObject({ ok: false, reason: "指数3位が同点" });
  });
  it("reads dead heats as sharing a rank", () => {
    expect(top3Horses([[1], [2, 3], [4]])).toEqual([1, 2, 3]);
    expect(top3Horses([[1], [2], [3, 4], [5]])).toEqual([1, 2, 3, 4]);
  });
});

type TrialResponse = { trials: { settlement: string; trial: { arms: Json[]; race_input: PredictionDeskRaceInput; classifications: Json[] }; rows: RuleTrialRow[] }[] };
const KEY = "2027-01-10|高知|5";

async function runArms(call: ReturnType<typeof client>, reply: (armId: string) => Json = () => answer(), now = NOW) {
  const ledgerRoot = await mkdtemp(path.join(os.tmpdir(), "rule-trial-"));
  const prompts: Record<string, string> = {};
  for (;;) {
    const { job } = (await call<{ job: (RuleTrialJob & { kind: string }) | null }>("/jobs/claim", { worker_id: "w", capabilities: ["rule_trial"] }, now)).data;
    if (!job) break;
    expect(job.kind).toBe("rule_trial");
    const result = await runRuleTrialArm({
      job, docs: DOCS, workDir: ledgerRoot, ledgerRoot, clock: () => now,
      invoke: async (_dir, prompt) => { prompts[job.arm_id] = prompt; return reply(job.arm_id) as never; },
    });
    await call(`/rule-trials/${result.route}`, result.body, now);
  }
  return { prompts, ledgerRoot };
}

describe("rule trials", () => {
  it("registers once before the start, and only for a matching testing model", async () => {
    const call = client(new PredictionDeskStore(storage()));
    expect((await call("/jobs", { race_input: race({ track: "大井" }) })).data.rule_trial).toMatchObject({ status: "skipped" });
    expect((await call("/jobs", { race_input: race() }, AFTER)).data.rule_trial).toMatchObject({ status: "skipped", reason: expect.stringContaining("発走") });
    expect((await call("/jobs", { race_input: race() })).data.rule_trial).toMatchObject({ status: "registered", arms: ["baseline", "kochi@v0.1", "mechanical-index3"] });
    const again = await call("/batch", { race_input: race({ track: "高知競馬場", going: "不良" }), models: ["a"] });
    expect(again.data.rule_trial).toMatchObject({ status: "already_registered" });
    const { trials } = (await call<TrialResponse>(`/rule-trials?race_key=${encodeURIComponent(KEY)}`)).data;
    expect(trials[0].trial.race_input.going).toBe("良");
  });
  it("gives trials only to capable runners, after normal jobs, and leaves the desk untouched", async () => {
    const repo = new MemoryRepository();
    const call = client(new PredictionDeskStore(storage()), repo);
    const job = (await call("/jobs", { race_input: race(), register_manual_record: false })).data as Json;
    const first = (await call<{ job: Json }>("/jobs/claim", { capabilities: ["rule_trial"] })).data.job;
    expect(first.job_id).toBe(job.job_id);
    await call(`/jobs/${job.job_id}/complete`, { output: answer() });
    expect((await call("/jobs/claim", {})).data.job).toBeNull();
    const session = (await call(`/sessions?race_key=${encodeURIComponent(KEY)}`)).data;
    const status = (await call("/status")).data.counts;
    await runArms(call);
    expect((await call(`/sessions?race_key=${encodeURIComponent(KEY)}`)).data).toEqual({ ...session, runner: expect.anything() });
    expect((await call("/status")).data.counts).toEqual(status);
    for (const t of ["predictions", "virtual_bets", "reference_adoptions"] as const) expect(await repo.list(t)).toEqual([]);
  });
  it("changes only the rule text between arms, hides odds, and stores prompt, model and version", async () => {
    const mem = storage();
    const call = client(new PredictionDeskStore(mem));
    await call("/jobs", { race_input: race(), register_manual_record: false });
    const jobs = (await call<{ jobs: Json[] }>("/jobs")).data.jobs;
    await call("/jobs/claim", {});
    await call(`/jobs/${jobs[0].job_id}/complete`, { output: answer() });
    const { prompts, ledgerRoot } = await runArms(call);
    const base = prompts.baseline, model = prompts["kochi@v0.1"];
    expect(model).toContain("# 個別ルールモデル: 高知競馬予想モデル v0.1");
    expect(base).not.toContain("個別ルールモデル");
    const start = model.indexOf("\n\n# 個別ルールモデル"), end = model.indexOf("\n\n# チェックリスト状態");
    expect(model.slice(0, start) + model.slice(end)).toBe(base);
    expect(base).not.toMatch(/オッズ一覧|2\.5倍/);
    const { trials } = (await call<TrialResponse>(`/rule-trials?race_key=${encodeURIComponent(KEY)}`)).data;
    const arm = trials[0].trial.arms.find((a) => a.arm_id === "kochi@v0.1")!;
    expect(arm).toMatchObject({ status: "completed", selected_model: "gemini-helium-medium", rule_model: { version: "v0.1" }, forecast: { forecaster: { id: "rule-kochi-v0-1" } } });
    expect((await call(`/rule-trials/prompt?trial_id=${encodeURIComponent(KEY)}&arm_id=${encodeURIComponent("kochi@v0.1")}`)).data.prompt).toBe(model);
    expect(existsSync(path.join(ledgerRoot, "forecasts", "2027-01-10"))).toBe(true);
  });
  it("scores all arms from the Core result, keeps misses, and requires evidence for a classification", async () => {
    const repo = new MemoryRepository();
    const call = client(new PredictionDeskStore(storage()), repo);
    const job = (await call("/jobs", { race_input: race() })).data as Json;
    await call("/jobs/claim", {});
    const done = (await call<{ manual_record_result: { race: { race_id: string } } }>(`/jobs/${job.job_id}/complete`, { output: answer() })).data;
    await runArms(call, (arm) => (arm === "baseline" ? answer({ axis: [{ horse_number: 3, reason: "x" }], partners: [{ horse_number: 1, reason: "y" }], bets: [{ ticket_type: "trio", selections: [1, 3, 4], suggested_amount_yen: 600, reason: "x" }] }) : answer()));
    await recordManualResult(repo, {
      race_id: done.manual_record_result.race.race_id, finish_order: [[1], [2], [3], [4]],
      payouts: [{ ticket_type: "trio", selections: [1, 2, 3], payout_per_100_yen: 1200 }],
    }, AFTER);
    const { trials } = (await call<TrialResponse>(`/rule-trials?race_key=${encodeURIComponent(KEY)}`, undefined, AFTER)).data;
    const by = (id: string) => trials[0].rows.find((r) => r.arm_id === id)!;
    expect(by("kochi@v0.1")).toMatchObject({ hit: true, payout_yen: 7200, axis_top3: true, partner_found: 2, partner_total: 2 });
    expect(by("mechanical-index3")).toMatchObject({ hit: true, stake_yen: 600, payout_yen: 7200 });
    expect(by("baseline")).toMatchObject({ hit: false, stake_yen: 600, axis_top3: true, partner_found: 1, miss_facts: [expect.stringContaining("2番")] });
    const classify = (evidence: string[], arm = "baseline") => call("/rule-trials/classify", { trial_id: KEY, arm_id: arm, category: "accident", evidence, judge: "human", judged_by: "owner" }, AFTER);
    expect((await classify([])).data).toMatchObject({ category: "insufficient", requested_category: "accident" });
    expect((await classify(["公式の競走中止の記載"])).data.category).toBe("accident");
    await expect(classify(["x"], "kochi@v0.1")).rejects.toThrow("外れだけ");
    const report = (await call<{ report: RuleTrialReport; reference_popularity3: Json }>("/rule-trials/report", undefined, AFTER)).data;
    expect(report.report.overall.find((s) => s.arm_id === "baseline")).toMatchObject({ n: 1, misses: { accident: 1 } });
    expect(report.report.adoption_gate).toEqual([expect.objectContaining({ forward_races: 1, required: 30 })]);
    expect(report.reference_popularity3).toMatchObject({ n: 1, payout_yen: 7200 });
  });
  it("keeps failures and late arms in the registered count", async () => {
    const call = client(new PredictionDeskStore(storage()));
    await call("/rule-trials", { race_input: race() });
    await runArms(call, (arm) => (arm === "baseline" ? { broken: true } : answer()));
    await call("/rule-trials", { race_input: race({ race_no: 6 }) });
    await call("/jobs/claim", { capabilities: ["rule_trial"] }, AFTER);
    const { report } = (await call<{ report: RuleTrialReport }>("/rule-trials/report", undefined, AFTER)).data;
    expect(report.overall.find((s) => s.arm_id === "baseline")).toMatchObject({ races_registered: 2, failed: 1, late: 1, completed: 0 });
    expect(report.overall.find((s) => s.arm_id === "kochi@v0.1")).toMatchObject({ races_registered: 2, completed: 1, late: 1, result_pending: 1 });
  });
  it("refuses a switched AI model, changed common rules, and a changed body under the same version", async () => {
    const mem = storage();
    const call = client(new PredictionDeskStore(mem));
    await call("/rule-trials", { race_input: race() });
    const send = async (extra: Json) => {
      const { job } = (await call<{ job: RuleTrialJob }>("/jobs/claim", { capabilities: ["rule_trial"] })).data;
      return (await call("/rule-trials/complete", { trial_id: job.trial_id, arm_id: job.arm_id, output: answer(), prompt: "p", selected_model: job.ai_model, common_rules_sha256: "c1", system_prompt_sha256: "s1", rule_model_sha256: job.rule_model?.sha256, ...extra })).data;
    };
    expect(await send({})).toMatchObject({ status: "completed" });
    expect(await send({ common_rules_sha256: "c2" })).toMatchObject({ status: "failed", error: expect.stringContaining("共通ルール") });
    await call("/rule-trials", { race_input: race({ race_no: 7 }) });
    expect(await send({ selected_model: "claude" })).toMatchObject({ status: "failed", error: expect.stringContaining("AIモデル") });
    const changed = structuredClone(RULE_MODEL_REGISTRY);
    changed.models[0].rules_sha256 = "f".repeat(64);
    await expect(client(new PredictionDeskStore(mem, changed))("/rule-trials", { race_input: race({ race_no: 8 }) })).rejects.toThrow("新しい版");
  });
  it("appends result revisions, needs a source, and refuses results before the start", async () => {
    const call = client(new PredictionDeskStore(storage()));
    await call("/rule-trials", { race_input: race() });
    const result = { trial_id: KEY, finish_order: [1, 2, 3], trio_payouts: [{ selections: [1, 2, 3], payout_per_100_yen: 12000 }], source: "公式" };
    await expect(call("/rule-trials/result", result)).rejects.toThrow("発走前");
    await expect(call("/rule-trials/result", { ...result, source: "" }, AFTER)).rejects.toThrow("出典");
    expect((await call("/rule-trials/result", result, AFTER)).data.revision).toBe(1);
    expect((await call("/rule-trials/result", result, AFTER)).data.revision).toBe(2);
    const { report } = (await call<{ report: RuleTrialReport }>("/rule-trials/report", undefined, AFTER)).data;
    expect(report.overall.find((s) => s.arm_id === "mechanical-index3")).toMatchObject({ n: 1, payout_yen: 72000 });
    expect(report.high_payout_races.find((s) => s.arm_id === "mechanical-index3")?.n).toBe(1);
    expect(report.learning_domain).toEqual([]);
  });
  it("does not start a trial for a race whose result is already stored", async () => {
    const repo = new MemoryRepository();
    const call = client(new PredictionDeskStore(storage()), repo);
    const input = race({ track: "大井" });
    const job = (await call("/jobs", { race_input: input })).data as Json;
    await call("/jobs/claim", {});
    const done = (await call<{ manual_record_result: { race: { race_id: string } } }>(`/jobs/${job.job_id}/complete`, { output: answer() })).data;
    await recordManualResult(repo, { race_id: done.manual_record_result.race.race_id, finish_order: [[1], [2], [3], [4]], payouts: [{ ticket_type: "trio", selections: [1, 2, 3], payout_per_100_yen: 500 }] }, AFTER);
    const registry = structuredClone(RULE_MODEL_REGISTRY);
    registry.models[0].conditions.tracks = ["大井"];
    const trial = await client(new PredictionDeskStore(storage(), registry), repo)("/rule-trials", { race_input: input });
    expect(trial.data).toMatchObject({ status: "skipped", reason: expect.stringContaining("結果が登録済み") });
  });
  it("uses only earlier races as facts and says so when nothing is known", async () => {
    const input = normalizeRaceInput(race());
    const perf = (n: number, date: string, no: number, finish: number, corners: number[] = []) => ({
      performance_id: `${n}-${date}-${no}`, horse_id: `h${n}`, horse_name: `基準馬${n}`, run_date_jst: date, track: "高知", race_number: no,
      distance_m: 1400, finish_position: finish, field_size: 8, corner_positions_json: corners,
    });
    const repo = (rows: Json[]) => ({ list: async (t: string) => (t === "performances" ? rows : []) }) as unknown as MemoryRepository;
    const facts = await buildTrialFacts(repo([
      perf(1, "2027-01-03", 4, 2), perf(2, "2027-01-03", 4, 1), perf(1, "2027-01-10", 5, 1), perf(2, "2027-01-10", 5, 2), perf(9, "2027-01-10", 3, 1, [1, 1]), perf(8, "2027-01-10", 7, 1, [8, 8]),
    ]), input);
    expect(facts).toEqual(["直接対決 2027-01-03 高知4R 1400m: 2番 1着、1番 2着", "当日の先のレースの勝ち馬の脚質: 逃げ・先行 1/1（通過順を確認できたレースだけ）"]);
    expect((await buildTrialFacts(repo([]), input)).every((f) => f.includes("未確認"))).toBe(true);
  });
});

describe("race name and going hand-over", () => {
  it("passes the stored race name, final flag, and pre-start going to the desk", async () => {
    const tables: Record<string, Json[]> = {
      tracks: [{ track_id: "t", name: "高知" }], course_layouts: [{ course_id: "c", track_id: "t", surface: "ダート", distance_m: 1300 }],
      races: [{ race_id: "r", course_id: "c", race_date_jst: "2027-01-10", race_number: 12, name: "一発逆転 ファイナルレース", scheduled_start_at: START }],
      race_entries: [1, 2, 3].map((n) => ({ entry_id: `e${n}`, race_id: "r", horse_id: `h${n}`, horse_number: n })),
      horses: [1, 2, 3].map((n) => ({ horse_id: `h${n}`, horse_name: `馬${n}` })),
      race_snapshots: [
        { snapshot_id: "1", race_id: "r", captured_at: "2027-01-10T02:00:00Z", going: "稍重", weather: "雨", source: "公式" },
        { snapshot_id: "2", race_id: "r", captured_at: "2027-01-10T04:00:00Z", going: "重", weather: null, source: "公式" },
        { snapshot_id: "3", race_id: "r", captured_at: "2027-01-10T09:00:00Z", going: "不良", weather: "晴", source: "公式" },
      ],
      performances: [
        { performance_id: "a", horse_id: "h1", run_date_jst: "2027-01-10", track: "高知", distance_m: 1300, finish_position: 1 },
        { performance_id: "b", horse_id: "h1", run_date_jst: "2027-01-03", track: "高知", distance_m: 1300, finish_position: 4 },
      ],
    };
    const repo = { list: async (t: string) => tables[t] ?? [], get: async () => undefined } as unknown as MemoryRepository;
    const call = client(new PredictionDeskStore(storage()), repo);
    const { race_input } = (await call<{ race_input: PredictionDeskRaceInput }>("/fetch-race-data", { date_jst: "2027-01-10", track: "高知競馬場", race_no: 12 })).data;
    expect(race_input).toMatchObject({ race_name: "一発逆転 ファイナルレース", is_final_race: true, going: "重", weather: "雨" });
    expect(race_input.horses[0].recent_runs).toBe("2027-01-03 高知1300m 4着");
    const built = buildRaceInputFromDetail({ race: tables.races[0], track: tables.tracks[0], course: tables.course_layouts[0], entries: tables.race_entries, snapshots: tables.race_snapshots } as never);
    expect(selectRuleModels(built).testing.map((m) => m.id)).toEqual(["kochi"]);
    expect(built).toMatchObject({ track: "高知", surface: "ダート", distance_m: 1300, race_name: "一発逆転 ファイナルレース", is_final_race: true, going: "重", weather: "雨" });
  });
  it("shows which rules apply without claiming a trial exists", () => {
    const html = renderToStaticMarkup(createElement(RuleTrialPanel, { raceInput: normalizeRaceInput(race()), raceKey: KEY, api: async () => ({}), active: false, refreshKey: "" }));
    expect(html).toContain("共通ルールだけ");
    expect(html).toContain("高知競馬予想モデル v0.1（通常予想には使いません）");
  });
});

describe("report", () => {
  it("excludes development races, separates buckets, and never claims from a small sample", () => {
    const row = (i: number, arm: string, axis: boolean, extra: Partial<RuleTrialRow> = {}): RuleTrialRow => ({
      trial_id: `t${i}`, race_key: `t${i}`, date_jst: `2027-02-${String(1 + (i % 10)).padStart(2, "0")}`, track: "高知", distance_m: 1400, going: null, field_size: 9, ai_model: "g",
      arm_id: arm, arm_status: "completed", is_development: false, settlement: "settled", exclusion_bucket: "normal", bought: true, axis_top3: axis,
      partner_found: 1, partner_total: 2, hit: false, stake_yen: 600, refund_yen: 0, payout_yen: 0, miss_facts: [], miss_category: null, ...extra,
    });
    const make = (n: number) => Array.from({ length: n }, (_, i) => [row(i, "baseline", false), row(i, "kochi@v0.1", true)]).flat();
    expect(axisMissDifference(make(29), "kochi@v0.1", "baseline").verdict).toBe("insufficient_sample");
    expect(axisMissDifference(make(40), "kochi@v0.1", "baseline").verdict).toBe("better_but_below_claim_threshold");
    const report = buildRuleTrialReport([...make(3), row(9, "kochi@v0.1", true, { is_development: true })]);
    expect(report.scope).toMatchObject({ races: 3, development_races_excluded: 1 });
    expect(report.paired.find((p) => p.versus_arm_id === "baseline")).toMatchObject({ n: 3, axis_model_only: 3 });
    expect(report.by_condition.find((c) => c.condition === "馬場")?.value).toBe("未確認");
  });
  it("accepts the trial forecast in the existing forecast contract", () => {
    const built = aiForecastFromAnswer(answer() as never, {
      race: { race_number: 5, race_date_jst: "2027-01-10", scheduled_start_at: START }, track: { name: "高知" }, course: {},
      entries: [1, 2, 3, 4].map((n) => ({ horse_number: n, status: "active" })),
    }, { forecasterId: "rule-common", modelVersion: "g", modelKnowledgeCutoff: null, generatedAt: NOW, cutoffAt: NOW, inputHash: "a".repeat(64) });
    expect(built.status).toBe("valid");
  });
  it("documents every registered model body without market-based instructions", () => {
    for (const m of RULE_MODEL_REGISTRY.models)
      expect(readFileSync(`prompts/rule-models/${m.id}/${m.version}/rules.md`, "utf8")).not.toMatch(/人気|オッズ|配当/);
  });
});
