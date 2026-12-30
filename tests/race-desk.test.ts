import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseRaceDeskPlan, parseSources, RACE_DESK_FILL_TEXT, RACE_DESK_MAX_WEB_PER_DAY, RACE_DESK_REVISE_TEXT, type RaceDeskFacts, type RaceDeskMessage } from "../packages/shared/src/race-desk";
import { MemoryRepository } from "../packages/shared/src/repository";
import { obj, rows, type Row } from "../packages/shared/src/domain";
import { route } from "../workers/api/src/index";
import { PredictionDeskStore, type PredictionDeskJob } from "../workers/api/src/prediction-desk";
import { RaceDeskStore, raceDeskFacts } from "../workers/api/src/race-desk";
import { processRaceDeskJob, type RaceDeskJobInput } from "../scripts/race-desk-runner";
import { blobSha } from "../scripts/github-bridge";

const DAY = "2026-12-29";
const NOW = "2026-12-29T05:00:00.000Z";
const name = (i: number) => `テスト馬${i}`;

/** 架空の高知7R（1600m）。1番は前走1300mで失速、4番は近走なし。 */
function report(race_no = 7): Row {
  return {
    schema_version: "1", report_type: "chatgpt_daily_reference", core_importable: false, date_jst: DAY, generated_at: "2026-12-29T04:00:00.000Z",
    workflow_version: "research-v1", producer: "codex_cli", model: "gpt-test",
    races: [{
      track: "高知", jurisdiction: "NAR", race_name: `テスト${race_no}R`, race_no, race_key_human: `${DAY}|高知|${race_no}R`,
      scheduled_start_at_jst: `${DAY}T18:00:00+09:00`, distance_m: 1600, surface: "ダート",
      research: {
        source_url: `https://www.keiba.go.jp/KeibaWeb/TodayRaceInfo/DebaTable?k_raceDate=2026%2F12%2F29&k_babaCode=31&k_raceNo=${race_no}`,
        headcount: 6, weather: null, going: null,
      },
      horses: [1, 2, 3, 4, 5, 6].map((i) => ({
        horse_number: i, horse_name: race_no === 7 ? name(i) : `別レース馬${i}`, jockey: `騎手${i}`, draw_number: i, weight_kg: 55, status: "active", jockey_observation: null,
        recent_runs: i === 4 ? [] : [{ date_jst: "2026-12-01", track: "高知", distance_m: 1300, going: "良", finish: i === 1 ? 6 : i, corners: i === 1 ? [1, 1, 4] : [i], field_size: 8, carried_weight_kg: 55 }],
      })),
    }],
  };
}
const forecast = (axis: number, partner: number) => ({
  bet_pattern: "custom", axis: [{ horse_number: axis, horse_name: name(axis), reason: "距離が合う" }],
  partners: [{ horse_number: partner, horse_name: name(partner), reason: "安定" }, { horse_number: 2, horse_name: name(2), reason: "近走" }], longshots: [],
  bets: [{ ticket_type: "trio", selections: [axis, partner, 2], suggested_amount_yen: 100, bucket: "solid", reason: "本線" }],
  rationale: "1番は距離が合わない", trend_summary: "未確認", pace_scenario: { pace: "middle", summary: "平均", favored: [], unfavored: [] },
  risks: [], missing_data: [], is_provisional: true, odds_reviewed_last: true,
});

async function setup(answer: (prompt: string) => Row = () => ({})) {
  const repo = new MemoryRepository();
  const saved = new Map<string, unknown>();
  const storage = {
    get: async <T,>(k: string) => structuredClone(saved.get(k)) as T | undefined,
    put: async (k: string, v: unknown) => { saved.set(k, structuredClone(v)); },
  };
  const desk = new PredictionDeskStore(storage), store = new RaceDeskStore(storage);
  const clock = { now: NOW };
  const api = async (url: string, body?: unknown): Promise<Row> => {
    const request = new Request(`http://localhost/api${url}`, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (url.startsWith("/race-desk")) return obj(await (await store.route(request, { repo, now: clock.now, desk })).json());
    if (url.startsWith("/prediction-desk")) return obj(await (await desk.route(request, { repo, now: clock.now, aiCashYen: 100_000 })).json());
    return obj(await route(repo, request, clock.now));
  };
  const register = async (race_no?: number) => {
    const content = JSON.stringify(report(race_no));
    const receipt = await api("/github-bridge/reference-register", { path: `daily/${DAY}/morning-reference-v${race_no ?? 7}.json`, sha: blobSha(content), repository: "local/codex", document: JSON.parse(content) });
    expect(rows(receipt.races)[0]).toMatchObject({ status: "pack_ready" });
    return String(rows(receipt.races)[0]!.race_id);
  };
  const raceId = await register();
  const exchange = await mkdtemp(path.join(tmpdir(), "turflab-race-desk-"));
  const calls: { prompt: string; webSearch: boolean | undefined }[] = [];
  const url = (id = raceId) => `/race-desk/races/${encodeURIComponent(id)}`;
  const run = async () => {
    clock.now = new Date(Date.parse(clock.now) + 60_000).toISOString();
    const claimed = await api("/race-desk/jobs/claim", { worker_id: "w" });
    if (!claimed.job) return null;
    return processRaceDeskJob(claimed.job as unknown as RaceDeskJobInput, {
      api, exchange, workDir: path.join(exchange, "jobs"), now: () => new Date(clock.now),
      history: claimed.history as unknown as RaceDeskMessage[], webLeft: Number(claimed.web_left),
      deps: {
        geminiRunner: async (_d, prompt, _m, webSearch) => { calls.push({ prompt, webSearch }); return answer(prompt); },
        codexRunner: async () => { throw new Error("CODEX_EXIT_FAILED"); },
      },
    });
  };
  const say = (text: string, id = raceId) => api(url(id), { text });
  const last = async (id = raceId) => rows((await api(url(id))).messages).at(-1)!;
  return { repo, api, desk, run, say, last, calls, clock, raceId, exchange, register, url };
}
const isFill = (p: string) => p.includes("need は不足している馬");
const isResearch = (p: string) => p.includes("調べること:");
/** 4番の近走2走と、馬場・天候。 */
const filled = (): Row => ({
  weather: "晴", going: "稍重", track_notes: [], limitations: [],
  horses: [{
    horse_number: 4, horse_name: name(4), jockey_notes: [],
    recent_runs: [2, 9].map((d) => ({
      date_jst: `2026-11-0${d}`, track: "高知", race_no: 5, surface: "ダート", distance_m: 1600, going: "良", field_size: 10, horse_number: 3, finish: 2, corners: [3, 2],
      finish_time_s: 105.2, last_3f_s: 39.8,
      source_url: `https://www.keiba.go.jp/KeibaWeb/TodayRaceInfo/RaceMarkTable?k_raceDate=2026%2F11%2F0${d}&k_raceNo=5&k_babaCode=31`,
    })),
  }],
});

describe("質問", () => {
  it("そのレースの資料だけを渡し、オッズ・人気は渡さない", async () => {
    const t = await setup(() => ({ reply: "1番は距離延長が不安です。", research: null, fill: null, revise: null }));
    const other = await t.register(8);
    const horse = (await t.repo.list("race_entries")).find((e) => e.race_id === t.raceId && e.horse_number === 1)!;
    await t.repo.put("performances", {
      schema_version: "0.2", created_at: NOW, performance_id: "p1", horse_id: horse.horse_id!, run_date_jst: "2026-11-20", track: "高知",
      distance_m: 1300, finish_position: 3, field_size: 9, popularity: 7, win_odds: 43.2,
    });
    await t.say("距離が合わなそうな馬は？");
    expect(await t.run()).toMatchObject({ status: "completed" });
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]!.webSearch).toBe(false);
    const { prompt } = t.calls[0]!;
    expect(prompt).toContain('"change_from_last_m":300');
    expect(prompt).toContain('"corners":[1,1,4]');
    expect(prompt).toContain("2026-11-20");
    expect(prompt).not.toMatch(/別レース馬|43\.2|popularity|win_odds/);
    expect(await t.last()).toMatchObject({ text: "1番は距離延長が不安です。", model: "gemini-helium-medium" });
    expect((await t.api(t.url(other))).messages).toEqual([]);
  });

  it("資料に無いことはネットで調べ、確かめた出典を付ける", async () => {
    const t = await setup((p): Row => isResearch(p)
      ? { reply: "前走後に休養していました。", sources: [{ title: "公式", url: "https://www.keiba.go.jp/x" }, { title: "危険", url: "javascript:alert(1)" }] }
      : { reply: "調べます。", research: "2番の休養理由" });
    await t.say("2番はなぜ間隔が空いた？");
    await t.run();
    expect(t.calls.map((c) => c.webSearch)).toEqual([false, true]);
    expect(await t.last()).toMatchObject({ text: "前走後に休養していました。", sources: [{ title: "公式", url: "https://www.keiba.go.jp/x" }] });
    expect((await t.api(t.url())).web_used).toBe(1);
  });

  it("完了の返事だけが届かず送り直されても、回答は1つだけ残る", async () => {
    const t = await setup(() => ({ reply: "回答です。" }));
    await t.say("質問");
    const { job } = await t.api("/race-desk/jobs/claim", { worker_id: "w" });
    const done = `/race-desk/jobs/${String(obj(job).job_id)}/complete`;
    await t.api(done, { reply: "回答です。" });
    expect(obj((await t.api(done, { reply: "回答です。" })).job).status).toBe("completed");
    expect(rows((await t.api(t.url())).messages).filter((m) => m.role === "assistant")).toHaveLength(1);
  });

  it("検索結果の要約で答えたときは、出どころとページを開いていないことを添える", async () => {
    const t = await setup((p): Row => isResearch(p)
      ? { reply: "良馬場の見込みです。", sources: [], summary_sites: ["netkeiba", "netkeiba", 3] } : { reply: "調べます。", research: "馬場" });
    await t.say("馬場は？");
    await t.run();
    expect((await t.last()).text).toBe("良馬場の見込みです。\n（検索結果の要約によります。出どころ: netkeiba。ページ自体は開いていません）");
  });

  it("何も補えなかったときは、理由を伝える", async () => {
    const t = await setup(() => ({ weather: null, going: null, track_notes: [], horses: [], limitations: ["curl.exe の実行は拒否"] }));
    await t.say(RACE_DESK_FILL_TEXT);
    await t.run();
    const text = String((await t.last()).text);
    expect(text).toContain("公式ページを開いて確かめられた情報だけ");
    expect(text).not.toContain("curl");
  });

  it("レース一覧は、レースが増えても同じ表を1回しか読まない", async () => {
    const t = await setup();
    await t.register(8);
    const reads = new Map<string, number>();
    const list = t.repo.list.bind(t.repo);
    t.repo.list = async (table) => { reads.set(table, (reads.get(table) ?? 0) + 1); return list(table); };
    const cards = rows((await t.api(`/races?date=${DAY}`)).races);
    expect(cards.map((c) => [c.track_name, c.race_number, c.entry_count])).toEqual([["高知", 7, 6], ["高知", 8, 6]]);
    expect(Math.max(...reads.values())).toBe(1);
  });

  it("ネットで調べられなくても、理由を返して終わる", async () => {
    const t = await setup((p) => { if (isResearch(p)) throw new Error("GEMINI_TIMEOUT"); return { reply: "調べます。", research: "x" }; });
    await t.say("調べて");
    expect(await t.run()).toMatchObject({ status: "completed" });
    expect(String((await t.last()).text)).toContain("ネットで調べられませんでした");
  });

  it("処理中の二重送信を断り、中断は1回だけやり直す", async () => {
    const t = await setup();
    await t.say("質問");
    await expect(t.say("もう一つ")).rejects.toThrow("処理中");
    for (const attempts of [1, 2]) expect(obj((await t.api("/race-desk/jobs/claim", { worker_id: "w" })).job).attempts).toBe(attempts);
    expect((await t.api("/race-desk/jobs/claim", { worker_id: "w" })).job).toBeNull();
    expect(await t.last()).toMatchObject({ tone: "error" });
  });
});

describe("補完", () => {
  it("足りない馬の近走と馬場をDBに保存し、増えた分を伝える", async () => {
    const t = await setup(filled);
    await t.say(RACE_DESK_FILL_TEXT);
    expect(await t.run()).toMatchObject({ status: "completed" });
    expect(t.calls).toHaveLength(1);
    const message = await t.last();
    expect(message).toMatchObject({ data_changed: true });
    expect(String(message.text)).toContain("馬場: 稍重");
    expect(String(message.text)).toContain("4番テスト馬4: 近走2走");
    const facts = await raceDeskFacts(t.repo, t.raceId, t.clock.now);
    expect(facts.race).toMatchObject({ going: "稍重", weather: "晴" });
    expect(rows(facts.horses[3]!.runs)).toHaveLength(2);
    expect(rows(facts.horses[0]!.runs)[0]).toMatchObject({ date_jst: "2026-12-01", finish: 6 });
    expect(await t.repo.list("performances")).toHaveLength(2);
    expect(await readdir(path.join(t.exchange, "daily", DAY))).toHaveLength(1);
  });

  it("何も見つからなければDBを変えない", async () => {
    const t = await setup(() => ({ horses: [], weather: null, going: null }));
    const before = await t.repo.list("race_snapshots");
    await t.say(RACE_DESK_FILL_TEXT);
    await t.run();
    expect(String((await t.last()).text)).toContain("新しく確認できた情報はありませんでした");
    expect(await t.repo.list("race_snapshots")).toEqual(before);
  });

  it("上限と発走後は受け付けない", async () => {
    const t = await setup((p): Row => isFill(p) ? { horses: [] } : { reply: "a" });
    for (let i = 0; i < RACE_DESK_MAX_WEB_PER_DAY; i++) { await t.say(RACE_DESK_FILL_TEXT); await t.run(); }
    await t.say(RACE_DESK_FILL_TEXT);
    expect(String((await t.last()).text)).toContain("上限");
    t.clock.now = "2026-12-29T09:30:00.000Z";
    await t.say(RACE_DESK_REVISE_TEXT);
    expect(String((await t.last()).text)).toContain("発走後");
    expect((await t.api("/race-desk/jobs/claim", { worker_id: "w" })).job).toBeNull();
  });
});

describe("予想の作り直し", () => {
  it("会話の指示で新しい版を作り、採用するまで今の予想と仮想購入を変えない", async () => {
    const t = await setup(() => ({ reply: "1番を外して作り直します。", revise: "1番は距離が合わないので軸と相手から外す" }));
    await t.say("1番を外して予想を変えて");
    await t.run();
    expect(await t.last()).toMatchObject({ revision: { status: "queued" } });
    await expect(t.say("まだ？")).rejects.toThrow("処理中");
    const job = obj((await t.api("/prediction-desk/jobs/claim", { worker_id: "w" })).job) as unknown as PredictionDeskJob;
    expect(job.user_message).toContain("1番は距離が合わない");
    expect(job.race_input.horses[0]!.recent_runs).toContain("2026-12-01 高知1300m 良 6着/8頭 通過1-1-4");
    await t.api(`/prediction-desk/jobs/${job.job_id}/complete`, {
      chat_output: { reply: "3番を軸にしました。", revised: true, output: forecast(3, 5) }, selected_model: "gemini-helium-medium",
    });
    const revision = obj((await t.last()).revision);
    expect(revision).toMatchObject({ status: "completed", version: 1, adopted: false, axis: [{ horse_number: 3 }] });
    expect(await t.repo.list("predictions")).toEqual([]);
    expect(await t.repo.list("virtual_bets")).toEqual([]);

    await t.api("/prediction-desk/revisions/register", { race_key: revision.race_key!, version: 1 });
    expect(obj((await t.last()).revision).adopted).toBe(true);
    expect(await t.repo.list("virtual_bets")).toHaveLength(1);
    // 登録後の順位は、買い目の馬番順ではなく、軸、相手の順になる。
    const facts = await raceDeskFacts(t.repo, t.raceId, t.clock.now);
    expect(rows(facts.prediction!.ranking).slice(0, 3).map((r) => r.horse_number)).toEqual([3, 5, 2]);
  });

  it("補ってから作り直す頼みは、補った情報で作り直す", async () => {
    const t = await setup((p) => isFill(p) ? filled() : { reply: "補って作り直します。", fill: [4], revise: "補った近走を反映する" });
    await t.say("4番の近走を補って予想も変えて");
    await t.run();
    expect(String((await t.last()).text)).toContain("近走2走");
    const job = obj((await t.api("/prediction-desk/jobs/claim", { worker_id: "w" })).job) as unknown as PredictionDeskJob;
    expect(job.race_input.horses[3]!.recent_runs).toContain("2026-11-09 高知");
    expect(job.race_input.going).toBe("稍重");
  });
});

it("AIの判断は、できない作業と出走していない馬を落とす", () => {
  const facts = { race: { started: false }, horses: [{ horse_number: 1 }] } as unknown as RaceDeskFacts;
  expect(parseRaceDeskPlan({ reply: "a", fill: [1, 99], research: "x", revise: "y" }, facts, 1)).toEqual({ reply: "a", fill: [1], research: "x", revise: "y" });
  expect(parseRaceDeskPlan({ reply: "a", fill: [], research: "x" }, facts, 0)).toEqual({ reply: "a", fill: null, research: null, revise: null });
  expect(parseRaceDeskPlan({ reply: "a", fill: [], revise: "y" }, { ...facts, race: { started: true } }, 1)).toMatchObject({ fill: null, revise: null });
  expect(() => parseRaceDeskPlan({}, facts, 1)).toThrow();
  expect(parseSources([{ url: "http://a.test" }, { url: "https://u:p@a.test" }, null])).toEqual([]);
});
