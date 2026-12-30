import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  boardSummary, checkFetchedRace, fillMissingForm, parseFrontDeskAnswer, parseFrontDeskIntent, raceMetrics, FRONT_DESK_MAX_FETCH_PER_DAY,
  type FrontDeskBoard,
} from "../packages/shared/src/front-desk";
import { MemoryRepository } from "../packages/shared/src/repository";
import { obj, rows, type Row } from "../packages/shared/src/domain";
import { FrontDeskStore, frontDeskBoard } from "../workers/api/src/front-desk";
import { route } from "../workers/api/src/index";
import { processFrontDeskJob, type FrontDeskJobInput } from "../scripts/front-desk-runner";
import { blobSha } from "../scripts/github-bridge";
import { LocalPredictionWorker } from "../scripts/local-prediction-worker";

const DAY = "2026-12-29";
const NOW = "2026-12-29T05:00:00.000Z";

/** 架空の出馬表。gap が大きいほど1番の近走が良い。 */
function sheet(track: string, code: string, race_no: number, best = 1, over: Row = {}): Row {
  const horses = Array.from({ length: 8 }, (_, i) => ({
    horse_number: i + 1, horse_name: `テスト${track}${race_no}ノ${i + 1}`, jockey: `騎手${i + 1}`, draw_number: i + 1, weight_kg: 55, status: "active",
    jockey_observation: null,
    recent_runs: [1, 2, 3].map((k) => ({
      date_jst: `2026-12-0${k}`, track, distance_m: 1400, going: "良", finish: i === 0 ? best : Math.min(8, i + 2), corners: [i + 1], field_size: 8, carried_weight_kg: 55,
    })),
  }));
  return {
    races: [{
      track, jurisdiction: "NAR", race_name: `テスト${race_no}R`, race_no, race_key_human: `${DAY}|${track}|${race_no}R`,
      scheduled_start_at_jst: `${DAY}T${10 + race_no}:00:00+09:00`, distance_m: 1400, surface: "ダート", horses,
      research: {
        source_url: `https://www.keiba.go.jp/KeibaWeb/TodayRaceInfo/DebaTable?k_raceDate=2026%2F12%2F29&k_babaCode=${code}&k_raceNo=${race_no}`,
        headcount: 8, weather: null, going: null, selection_reason: "本人の指定", limitations: [],
      },
      ...over,
    }],
    limitations: [],
  };
}

async function setup(answer: (prompt: string) => Row) {
  const repo = new MemoryRepository();
  const saved = new Map<string, unknown>();
  const store = new FrontDeskStore({
    get: async <T,>(k: string) => structuredClone(saved.get(k)) as T | undefined,
    put: async (k, v) => { saved.set(k, structuredClone(v)); },
  });
  const clock = { now: NOW };
  const api = async (url: string, body?: unknown): Promise<Row> => {
    const request = new Request(`http://localhost/api${url}`, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!url.startsWith("/front-desk")) return obj(await route(repo, request, clock.now));
    return obj(await (await store.route(request, { repo, now: clock.now })).json());
  };
  const exchange = await mkdtemp(path.join(tmpdir(), "turflab-front-desk-"));
  const calls: { model: string; webSearch: boolean | undefined }[] = [];
  const run = async () => {
    clock.now = new Date(Date.parse(clock.now) + 60_000).toISOString();
    const claimed = await api("/front-desk/jobs/claim", { worker_id: "w" });
    if (!claimed.job) return null;
    return await processFrontDeskJob(claimed.job as unknown as FrontDeskJobInput, {
      api, exchange, workDir: path.join(exchange, "jobs"), now: () => new Date(clock.now),
      deps: {
        geminiRunner: async (_d, prompt, model, webSearch) => { calls.push({ model, webSearch }); return answer(prompt); },
        codexRunner: async () => { throw new Error("CODEX_EXIT_FAILED"); },
      },
    });
  };
  const say = (text: string) => api("/front-desk/messages", { text });
  const last = (view: Row) => String(rows(view.messages).at(-1)?.text);
  return { repo, api, run, say, last, exchange, calls, clock };
}

describe("依頼の読み取り", () => {
  it.each([
    ["高知の11Rを取ってきて", [["高知", 11]]],
    ["高知11R", [["高知", 11]]],
    ["今日の高知11R", [["高知", 11]]],
    ["高知の１０Ｒと１１Ｒ、大井9Rも取得してほしい", [["高知", 10], ["高知", 11], ["大井", 9]]],
    ["笠松の9〜11Rを追加して", [["笠松", 9], ["笠松", 10], ["笠松", 11]]],
    ["名古屋の3、5レースをお願い取得して", [["名古屋", 3], ["名古屋", 5]]],
    ["中山競馬場の11レース取得", [["中山", 11]]],
  ])("%s を取得依頼と読む", (text, expected) => {
    expect(parseFrontDeskIntent(text)).toEqual({ kind: "fetch", targets: expected.map(([track, race_no]) => ({ track, race_no })) });
  });
  it.each(["今日取得できているレースで一番自信があるのは？", "一番偏りがあるもの", "高知11Rの本命は？", "取得した高知11Rはどう？", "ありがとう"])(
    "%s を質問と読む", (text) => expect(parseFrontDeskIntent(text)).toEqual({ kind: "ask" }));
  it("場だけ・本日以外は聞き返しや断りにする", () => {
    expect(parseFrontDeskIntent("高知のレースを取ってきて")).toEqual({ kind: "incomplete", tracks: ["高知"] });
    expect(parseFrontDeskIntent("明日の高知11Rを取得して")).toEqual({ kind: "other_day" });
  });
});

describe("点数の計算", () => {
  const scores = [70, 60, 50, 40, 30].map((score, i) => ({ horse_number: i + 1, horse_name: "x", score }));
  it("自信度は1位と2位の差、偏りは上位3頭と残りの差", () => {
    expect(raceMetrics(scores)).toEqual({ confidence: 10, concentration: 25 });
    expect(raceMetrics(scores.slice(0, 4))).toBeNull();
  });
});

describe("取得", () => {
  it("ヘリウムのミディアムで取得し、DBと受渡しフォルダへ保存して報告する", async () => {
    const t = await setup(() => sheet("高知", "31", 11));
    expect(t.last(await t.say("高知の11Rを取ってきて"))).toContain("高知11Rの出馬表を取りに行きます");
    expect(await t.run()).toMatchObject({ status: "completed", selected_model: "gemini-helium-medium" });
    expect(t.calls).toEqual([{ model: "gemini-helium-medium", webSearch: true }]);
    const view = await t.api("/front-desk");
    expect(t.last(view)).toContain("取得しました。高知11R（21:00発走、8頭）");
    const race = rows(obj(view.board).races)[0]!;
    expect(race).toMatchObject({ track: "高知", race_no: 11, entry_count: 8, basis: "form", requested: true });
    expect((await t.api(`/front-desk/requested?date=${DAY}`)).race_ids).toEqual([race.race_id]);
    const [file] = await readdir(path.join(t.exchange, "daily", DAY));
    const report = JSON.parse(await readFile(path.join(t.exchange, "daily", DAY, file!), "utf8"));
    expect(report).toMatchObject({ collected_by: "front-desk", collector_model: "gemini-helium-medium", producer: "codex_cli" });
    // 日次ワーカーが同じファイルを後から読んでも、二重に登録しない。
    const again = await t.api("/github-bridge/reference-register", {
      path: `daily/${DAY}/${file}`, sha: blobSha(JSON.stringify(report)), repository: "local/codex", document: report,
    });
    expect(rows(again.races)[0]).toMatchObject({ status: "pack_ready", race_id: race.race_id });
    expect(await t.repo.list("race_snapshots")).toHaveLength(1);
    // 2回目は取得済みと答え、AIを呼ばない。
    expect(t.last(await t.say("高知11R"))).toBe("高知11Rは取得済みです。");
    expect(await t.run()).toBeNull();
  });

  it("公式ページを開かずに読んだ値は、そう伝えて記録に残す", async () => {
    const card = sheet("高知", "31", 11);
    const first = rows(rows(card.races)[0]!.horses)[0]!;
    first.recent_runs = rows(first.recent_runs).slice(0, 1);
    const t = await setup(() => card);
    await t.say("高知の11Rを取ってきて");
    await t.run();
    expect(t.last(await t.api("/front-desk"))).toContain("検索結果の要約から読んだ値です");
    expect(t.last(await t.api("/front-desk"))).toContain("近走が3走未満の馬は1番です");
    const [snapshot] = await t.repo.list("race_snapshots");
    expect(obj(obj(snapshot!.evidence_json).research).read_from).toBe("search_summary");

    const raw = sheet("高知", "31", 12);
    obj(rows(raw.races)[0]!.research).read_from = "official_page";
    const opened = await setup(() => raw);
    await opened.say("高知の12Rを取ってきて");
    await opened.run();
    expect(opened.last(await opened.api("/front-desk"))).toMatch(/^取得しました(?!.*検索結果の要約)/su);
  });

  it("別のレースや欠けた出馬表は登録せず、理由を伝える", async () => {
    const t = await setup(() => sheet("高知", "31", 10));
    await t.say("高知の11Rを取ってきて");
    expect(await t.run()).toMatchObject({ status: "failed" });
    const view = await t.api("/front-desk");
    expect(rows(view.messages).at(-1)).toMatchObject({ tone: "error", text: "高知11Rを取得できませんでした。頼んだレースと違う出馬表が返ってきました。" });
    expect(await t.repo.list("races")).toHaveLength(0);
  });

  it("出典の場違い・頭数不足・発走済みを止め、不正な近走だけを落とす", () => {
    const target = { track: "高知", race_no: 11 };
    expect(() => checkFetchedRace(sheet("高知", "20", 11), target, DAY, NOW)).toThrow("出典の競馬場");
    expect(() => checkFetchedRace(sheet("高知", "31", 11), target, DAY, "2026-12-29T13:00:00Z")).toThrow("すでに発走");
    const short = sheet("高知", "31", 11);
    (rows(short.races)[0]!.horses as Row[]).pop();
    expect(() => checkFetchedRace(short, target, DAY, NOW)).toThrow("全頭");
    const bad = sheet("高知", "31", 11);
    rows(rows(rows(bad.races)[0]!.horses)[0]!.recent_runs)[0]!.date_jst = DAY;
    expect(rows(rows(checkFetchedRace(bad, target, DAY, NOW).horses)[0]!.recent_runs)).toHaveLength(2);
    expect(() => checkFetchedRace({ races: [], limitations: ["本日は開催なし"] }, target, DAY, NOW)).toThrow("本日は開催なし");
  });

  /** 8頭中4頭の近走が欠けた出馬表。1〜3番は頭数、4番は近走そのものが無い。 */
  function gappy() {
    const raw = sheet("高知", "31", 11);
    const horses = rows(rows(raw.races)[0]!.horses);
    for (const h of horses.slice(0, 3)) for (const r of rows(h.recent_runs)) r.field_size = null;
    horses[3]!.recent_runs = [];
    return raw;
  }
  const isRefill = (prompt: string) => prompt.includes("読み直す");

  it("近走を読み落とした馬だけを1回読み直し、点数を出す", async () => {
    const prompts: string[] = [];
    const t = await setup((prompt) => {
      prompts.push(prompt);
      return isRefill(prompt) ? { horses: rows(rows(sheet("高知", "31", 11).races)[0]!.horses) } : gappy();
    });
    await t.say("高知の11Rを取ってきて");
    expect(await t.run()).toMatchObject({ status: "completed" });
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("テスト高知11ノ4");
    expect(prompts[1]).not.toContain("テスト高知11ノ5");
    expect(rows(obj((await t.api("/front-desk")).board).races)[0]).toMatchObject({ basis: "form", unavailable_reason: null });
  });

  it("読み直しに失敗しても、最初の出馬表は登録する", async () => {
    const t = await setup((prompt) => { if (isRefill(prompt)) throw new Error("GEMINI_EXIT_FAILED"); return gappy(); });
    await t.say("高知の11Rを取ってきて");
    expect(await t.run()).toMatchObject({ status: "completed" });
    expect(t.last(await t.api("/front-desk"))).toContain("8頭中4頭");
  });

  it("発走が近ければ読み直さない", async () => {
    const t = await setup(() => gappy());
    t.clock.now = "2026-12-29T11:50:00.000Z";
    await t.say("高知の11Rを取ってきて");
    expect(await t.run()).toMatchObject({ status: "completed" });
    expect(t.calls).toHaveLength(1);
  });

  it("読み直しは欠けだけを埋め、食い違う走と別の馬は使わない", () => {
    const race = checkFetchedRace(gappy(), { track: "高知", race_no: 11 }, DAY, NOW);
    const run = (over: Row) => ({ date_jst: "2026-12-01", track: "高知", distance_m: 1400, going: "良", finish: 1, corners: [2], field_size: 9, carried_weight_kg: 55, ...over });
    const filled = rows(fillMissingForm(race, { horses: [
      { horse_number: 1, horse_name: "テスト高知11ノ1", recent_runs: [run({}), run({ date_jst: "2026-12-02", finish: 5 }), run({ date_jst: "2026-12-03", distance_m: 1600 })] },
      { horse_number: 2, horse_name: "別の馬", recent_runs: [run({ finish: 3 })] },
      { horse_number: 5, horse_name: "テスト高知11ノ5", recent_runs: [run({ finish: 6, field_size: 12 })] },
    ] }, DAY).horses);
    const sizes = (h: Row) => Object.fromEntries(rows(h.recent_runs).map((r) => [String(r.date_jst), r.field_size]));
    expect(sizes(filled[0]!)).toEqual({ "2026-12-01": 9, "2026-12-02": null, "2026-12-03": null });
    expect(rows(filled[0]!.recent_runs).find((r) => r.date_jst === "2026-12-01")).toMatchObject({ finish: 1, corners: [1] });
    expect(filled.slice(1)).toEqual(rows(race.horses).slice(1));
  });

  it("1日の上限を超えた依頼と、同じ依頼の重複を受け付けない", async () => {
    const t = await setup(() => ({}));
    expect(t.last(await t.say("高知1〜7Rを取得して"))).toContain("6レースまで");
    await t.say("高知1〜6Rを取得して");
    expect(t.last(await t.say("高知6Rを取得して"))).toContain("取得の途中");
    await t.say("大井1〜6Rを取得して");
    const view = await t.say("笠松1Rを取得して");
    expect(t.last(view)).toContain("上限");
    expect(view.fetch_used).toBe(FRONT_DESK_MAX_FETCH_PER_DAY);
  });

  it("中断された依頼は1回だけやり直し、その後は失敗として伝える", async () => {
    const t = await setup(() => ({}));
    await t.say("高知11Rを取得して");
    for (const attempts of [1, 2]) expect(obj((await t.api("/front-desk/jobs/claim", { worker_id: "w" })).job).attempts).toBe(attempts);
    expect((await t.api("/front-desk/jobs/claim", { worker_id: "w" })).job).toBeNull();
    expect(t.last(await t.api("/front-desk"))).toContain("途中で止まりました");
  });
});

describe("質問", () => {
  it("計算済みの順位をAIに渡し、触れたレースを開けるようにする", async () => {
    let asked = "";
    const t = await setup((prompt) => {
      if (prompt.includes("総合窓口です")) { asked = prompt; return { reply: "高知11Rです。", races: ["高知11R", "架空1R"], fetch: [{ track: "大井", race_no: 5 }] }; }
      return prompt.includes("高知 11R") ? sheet("高知", "31", 11, 1) : sheet("大井", "20", 9, 5);
    });
    await t.say("高知11Rと大井9Rを取ってきて");
    await t.run();
    await t.run();
    const board = obj((await t.api("/front-desk")).board) as unknown as FrontDeskBoard;
    expect(board.races.map((r) => r.track)).toEqual(["大井", "高知"]);
    expect(board.races.find((r) => r.race_id === board.confidence_order[0])?.track).toBe("高知");
    await t.say("今日一番自信があるのは？");
    await t.run();
    expect(asked).toContain('"confidence_order":["高知11R","大井9R"]');
    expect(asked).not.toMatch(/win_odds|popularity/);
    const view = await t.api("/front-desk");
    // 本人が書いていない大井5Rの取得は、AIが挙げても受け付けない。
    expect(view.active_jobs).toEqual([]);
    expect(rows(view.messages).at(-1)).toMatchObject({ text: "高知11Rです。", race_ids: [board.confidence_order[0]], model: "gemini-helium-medium" });
    expect(t.calls.at(-1)?.webSearch).toBe(false);
  });

  it("AIが使えないときは計算結果だけを答える", async () => {
    let down = false;
    const t = await setup(() => { if (down) throw new Error("GEMINI_EXIT_FAILED"); return sheet("高知", "31", 11); });
    await t.say("高知11R");
    await t.run();
    down = true;
    await t.say("一番自信があるのは？");
    await t.run();
    expect(t.last(await t.api("/front-desk"))).toMatch(/計算結果だけ[\s\S]*自信度が一番高いのは高知11R/);
  });

  it("発走後のレースを順位から外し、当日の結果を近走に混ぜない", async () => {
    const t = await setup((p) => (p.includes("高知 11R") ? sheet("高知", "31", 11) : sheet("大井", "20", 9)));
    await t.say("高知11Rと大井9R");
    await t.run();
    await t.run();
    const before = await frontDeskBoard(t.repo, { date: DAY, now: NOW });
    const entry = (await t.repo.list("race_entries"))[0]!;
    await t.repo.put("performances", { schema_version: "0.2", created_at: NOW, horse_id: entry.horse_id!, performance_id: "same-day", run_date_jst: DAY, track: "高知", finish_position: 8, field_size: 8 });
    const after = await frontDeskBoard(t.repo, { date: DAY, now: "2026-12-29T10:30:00.000Z" });
    expect(after.races.map((r) => r.ranking)).toEqual(before.races.map((r) => r.ranking));
    expect(after.confidence_order).toHaveLength(1);
    expect(after.ranked_scope).toBe("upcoming");
    expect(boardSummary(after)).toContain("高知11R");
  });

  it("回答の形が崩れていれば使わない", () => {
    expect(() => parseFrontDeskAnswer({})).toThrow();
    expect(parseFrontDeskAnswer({ reply: "a", fetch: [{ track: "ロンシャン", race_no: 1 }] }).fetch).toEqual([]);
  });
});

it("窓口で頼んだレースは、自動選定3レースの枠を使わない", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const now = new Date("2026-12-29T03:00:00Z");
    vi.setSystemTime(now);
    const races = ["a", "b", "c"].map((race_id) => ({
      race: { race_id, race_date_jst: DAY, scheduled_start_at: "2026-12-29T02:00:00Z" }, predictions: [],
    }));
    const researched = async (race_ids: string[]) => {
      const home = await mkdtemp(path.join(tmpdir(), "turflab-front-slots-"));
      const infer = vi.fn(async () => ({ races: [], limitations: ["なし"] }));
      const worker = new LocalPredictionWorker(home, async (url): Promise<Row> =>
        url === "/daily-state" ? { races } : url.startsWith("/front-desk/requested") ? { race_ids } : {}, "", "fixture", infer);
      await worker.init();
      await worker.tick(now);
      return (await readdir(path.join(home, "jobs"))).some((name) => name.includes("-research-"));
    };
    expect(await researched([])).toBe(false);
    expect(await researched(["a"])).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
