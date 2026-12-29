import { describe, expect, it } from "vitest";
import { buildRaceInputFromDetail } from "../apps/web/src/PredictionDeskPanel";
import { collectPastRuns, conditionScores, distanceRisk, isFade, pastFormFields } from "../packages/shared/src/past-form";
import {
  buildPredictionDeskChatPrompt, buildPredictionDeskPrompt, normalizeRaceInput, parsePredictionDeskChatOutput, parsePredictionDeskOutput,
} from "../packages/shared/src/prediction-desk";
import { stripMarketText, toOddsFreeRaceInput } from "../packages/shared/src/rule-trials";
import { runPredictionDeskJob } from "../scripts/prediction-desk-runner";

const DAY = "2027-01-10";
const run = (date_jst: string, distance_m: number, finish: number | null, corners: number[] = [], over = {}) =>
  ({ date_jst, track: "高知", distance_m, going: "重", finish, corners, field_size: 10, ...over });
/** 短距離では好走し、1700mでは2番手から9着に失速した馬。 */
const fader = [
  run("2026-12-13", 1300, 5, [5, 5, 2, 3], { field_size: 8 }), run("2026-11-14", 1300, 2, [3, 4, 3, 3]),
  run("2026-10-28", 1700, 9, [2, 2, 2, 2], { track: "門別" }), run("2026-10-06", 1000, 1, [1, 1], { track: "門別", field_size: 12 }),
];
const steady = [run("2026-12-13", 1600, 2, [4, 4, 3]), run("2026-11-14", 1600, 3, [5, 5, 4])];
const untried = [run("2026-12-13", 1300, 1, [1, 1]), run("2026-11-29", 1300, 3, [2, 2])];
const runs = (...lists: unknown[][]) => collectPastRuns(DAY, ...lists);

const detail = (fields: unknown[][]) => ({
  race: { race_date_jst: DAY, race_number: 7, name: "テスト特別", scheduled_start_at: `${DAY}T09:10:00Z` },
  track: { name: "高知" }, course: { surface: "ダート", distance_m: 1800 },
  entries: fields.map((_, i) => ({ horse_number: i + 1, horse: { horse_name: `テスト馬${i + 1}` }, past5: [] })),
  snapshots: [],
}) as never;
const field = [fader, steady, untried, steady, steady];
const race = () => buildRaceInputFromDetail(detail(field), [], { horses: field.map((recent_runs, i) => ({ horse_number: i + 1, recent_runs })) } as never);

const answer = (axis: number, trios: number[][]) => ({
  bet_pattern: "custom", axis: [{ horse_number: axis, reason: "x" }], partners: [2, 3].filter((n) => n !== axis).map((n) => ({ horse_number: n, reason: "x" })), longshots: [],
  bets: trios.map((selections) => ({ ticket_type: "trio", selections, suggested_amount_yen: 100, bucket: "solid", reason: "x" })),
  rationale: "x", trend_summary: "x", pace_scenario: { pace: "middle", summary: "x" },
});

describe("近走の読み取り", () => {
  it("調査で読んだ近走の着順・頭数・通過順・失速を予想AIに渡す", () => {
    const horse = race().horses[0]!;
    expect(horse.recent_runs).toContain("2026-10-28 門別1700m 重 9着/10頭 通過2-2-2-2 先行して失速");
    expect(horse.recent_runs).not.toContain("?着");
    expect(horse.running_style).toContain("先行");
    expect(horse.aptitude).toContain("高知: 5着/8頭、2着/10頭");
    expect(horse.distance_record).toContain("前走から500m延長。近い距離（±200m）: 1700m 9着/10頭");
  });
  it("保存済みの成績で欠けだけを埋め、当日以降の成績は使わない", () => {
    const merged = runs([run("2026-12-13", 1300, null)], [
      { run_date_jst: "2026-12-13", track: "高知", distance_m: 1300, finish_position: 4, corner_positions_json: [3], field_size: 9, finish_time_s: 85.1 },
      { run_date_jst: DAY, track: "高知", distance_m: 1800, finish_position: 1, field_size: 9 },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ finish: 4, corners: [3], field_size: 10, time_s: 85.1 });
  });
  it("着順が頭数を超える走は着順未確認にする", () => {
    expect(pastFormFields(runs([run("2026-12-13", 1300, 12)]), { track: "高知", distance_m: 1300, going: null }).recent_runs).toContain("着順未確認");
  });
  it("比較予想の市場情報の除去で消えない", () => {
    for (const h of toOddsFreeRaceInput(race()).raceInput.horses) for (const v of [h.recent_runs, h.aptitude, h.distance_record, h.running_style]) expect(stripMarketText(v).removed).toEqual([]);
    expect(toOddsFreeRaceInput(race()).raceInput.horses[0]!.distance_risk).toBeTruthy();
  });
});

describe("距離が合わない馬", () => {
  it("近い距離で大敗し、短い距離でだけ好走した馬を、延長のときに外す", () => {
    expect(distanceRisk(runs(fader), 1800)).toContain("通過2-2-2-2から失速");
    expect(isFade(runs(fader)[2]!)).toBe(true);
    expect(distanceRisk(runs(fader), 1300)).toBeNull();
    expect(distanceRisk(runs(fader), null)).toBeNull();
  });
  it("未経験の馬、近い距離で崩れていない馬、着順の読めない馬は外さない", () => {
    expect(distanceRisk(runs(untried), 1800)).toBeNull();
    expect(distanceRisk(runs([...fader, run("2026-09-01", 1800, 3)]), 1800)).toBeNull();
    expect(distanceRisk(runs(fader.map((r) => ({ ...r, finish: null }))), 1800)).toBeNull();
  });
  it("プロンプトに除外の理由を載せ、選ばれても軸と買い目から外して警告する", () => {
    const input = normalizeRaceInput(race());
    const docs = { rulesMarkdown: "r", systemPromptMarkdown: "s", raceInput: input };
    expect(buildPredictionDeskPrompt(docs)).toContain("# 距離が合わない馬（除外）\n- 1番 テスト馬1");
    const raw = { ...answer(2, [[1, 2, 3], [2, 3, 4]]), longshots: [{ horse_number: 1, reason: "x" }] };
    const output = parsePredictionDeskOutput(raw, input);
    expect(output.longshots).toEqual([]);
    expect(output.bets.map((b) => b.selections)).toEqual([[2, 3, 4]]);
    expect(output.pattern_warnings.join()).toContain("1番: 距離が合わないため");
    expect(() => parsePredictionDeskOutput(answer(1, []), input)).toThrow("距離の合わない馬");
  });
  it("チャットでは本人が頼めば使え、警告だけ残す", () => {
    const input = normalizeRaceInput(race());
    const chat = parsePredictionDeskChatOutput({ reply: "はい", revised: true, output: answer(1, [[1, 2, 3]]) }, input);
    expect(chat.output!.axis[0]!.horse_number).toBe(1);
    expect(chat.output!.bets).toHaveLength(1);
    expect(chat.output!.pattern_warnings.join()).toContain("距離が合わない判定の馬を使っています");
    expect(buildPredictionDeskChatPrompt({ rulesMarkdown: "r", systemPromptMarkdown: "s", raceInput: input, currentVersion: null, currentOutput: null, history: [], userMessage: "?" }))
      .toContain("ユーザーが今回のメッセージで");
  });
  it("該当馬がいなければプロンプトに節を足さない", () => {
    const input = normalizeRaceInput({ ...race(), horses: race().horses.map((h) => ({ ...h, distance_risk: null })) });
    expect(buildPredictionDeskPrompt({ rulesMarkdown: "r", systemPromptMarkdown: "s", raceInput: input })).not.toContain("# 距離が合わない馬");
  });
  it("AIが除外馬を選んだら1回だけ選び直させる", async () => {
    const prompts: string[] = [];
    const job = (second: number) => runPredictionDeskJob({
      rawRaceInput: race(), workDir: "/tmp/unused", rulesMarkdown: "r", systemPromptMarkdown: "s", env: {},
      deps: { geminiRunner: async (_d, prompt) => { prompts.push(prompt); return answer(prompt.includes("# 選び直し") ? second : 1, [[2, 3, 4]]) as never; } },
    });
    expect((await job(2)).output.axis[0]!.horse_number).toBe(2);
    expect(prompts).toHaveLength(2);
    await expect(job(1)).rejects.toThrow("距離の合わない馬");
    expect(prompts).toHaveLength(4);
  });
});

describe("近走からの点数", () => {
  const timed = (time: number) => [run("2026-12-13", 1400, 4, [4, 4], { finish_time_s: time }), run("2026-11-29", 1400, 4, [4, 4], { finish_time_s: time })];
  const score = (list: unknown[][], distance_m = 1400) => conditionScores(list.map((l) => runs(l)), { date: DAY, distance_m });
  it("着順が同じなら時計の速い馬を上にし、平均は50点になる", () => {
    const r = score([timed(90), timed(93), timed(96)]);
    expect(r.timed).toBe(true);
    expect(r.scores[0]!.score).toBeGreaterThan(r.scores[1]!.score);
    expect(r.scores[1]!.score).toBeGreaterThan(r.scores[2]!.score);
    expect(r.scores.reduce((a, s) => a + s.score, 0) / 3).toBeCloseTo(50, 0);
  });
  it("同じ着順でも、今回に近い距離での大敗を重く見る", () => {
    const near = score([[run("2026-12-13", 1800, 9), run("2026-11-14", 1300, 1)], [run("2026-12-13", 1300, 9), run("2026-11-14", 1800, 1)]], 1800).scores;
    expect(near[1]!.score).toBeGreaterThan(near[0]!.score);
  });
  it("時計の無い馬が多ければ時計を使わず、読めない馬は平均の50点にする", () => {
    const r = score([timed(90), steady, untried, []]);
    expect(r).toMatchObject({ timed: false, known: 3 });
    expect(r.scores[3]).toEqual({ score: 50, known: false });
  });
  it("指数は近走の計算で埋め、既にある指数とは混ぜない", () => {
    const built = race();
    expect(built.horses.every((h) => h.index_score !== null)).toBe(true);
    expect(built.unconfirmed_notes[0]).toContain("指数は近走");
    const own = buildRaceInputFromDetail(detail(field), [{ horse_number: 1, total_score: 70 }] as never, null);
    expect(own.horses.map((h) => h.index_score)).toEqual([70, null, null, null, null]);
  });
});
