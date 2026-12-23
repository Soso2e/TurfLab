import { BoatOfficialCollection, sourcePhase } from "../workers/api/src/boatrace-official-collection";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BOATS, freezeBoatRace, settleBoatRace, summarizeBoatRaces, type BoatCapture, type BoatRecord, type Grade,
} from "../packages/shared/src/boatrace";
import { BoatCollector } from "../workers/api/src/boatrace-collector";
import { officialUrl, parseAllResultPayouts, parseBeforeInfoDetails, parseMeetingGrades, parseOdds, parseRacelist, parseResult, parseTrifectaFull } from "../workers/api/src/boatrace-official";
import { compareResearch, evaluateResearch, parseResearchRequest, RESEARCH_VERSION, researchRaces, type ResearchDay } from "../packages/shared/src/boatrace-research-explorer";

const date = "2026-11-23";
const cutoff = `${date}T15:27:00+09:00`;
const freezeTime = new Date(`${date}T15:25:00+09:00`);
const grades: Grade[] = ["A1", "B1", "A2", "B2", "A2", "A1"];
const programUrl = officialUrl("raceindex", date, "12");
const resultUrl = officialUrl("raceresult", date, "12", 1);
const evidence = (url: string, fetchedAt = freezeTime.toISOString()) => ({ url, fetchedAt });
const race: BoatRecord = {
  id: date + "-12-1", date, venue: "12", venueName: "住之江", number: 1, cutoff,
  program: evidence(programUrl, `${date}T14:00:00+09:00`),
  entries: BOATS.map((boat) => ({ boat, name: `選手${boat}`, grade_original: grades[boat - 1] })),
};
const exacta = { "1-2": 2, "1-3": 3, "1-4": 3, "1-5": 5, "1-6": 6 };
const trifecta = {
  "1-2-3": 10, "1-2-4": 8, "1-2-5": 8, "1-2-6": 20,
  "1-3-2": 10, "1-3-4": 8, "1-3-5": 6, "1-3-6": 5,
};
function capture(): BoatCapture {
  const odds = { phase: "open" as const, cutoff, updatedAt: `${date}T15:24:00+09:00` };
  return {
    exacta: { ...odds, evidence: evidence(officialUrl("odds2tf", date, "12", 1)), prices: { ...exacta } },
    trifecta: { ...odds, evidence: evidence(officialUrl("odds3t", date, "12", 1)), prices: { ...trifecta } },
    exhibition: { evidence: evidence(officialUrl("beforeinfo", date, "12", 1)), entries: [
      { boat: 1, course: 2, st: "F.01", flying: true },
      { boat: 2, course: 1, st: "F.01", flying: true },
      { boat: 4, course: 4, st: "F.01", flying: true },
      { boat: 5, course: 5, st: "F.01", flying: true },
    ] },
  };
}

function payouts(rows: string[], finishes: [number, number][], refund: number[] = []) {
  return `<table><thead><tr><th>着</th><th>枠</th></tr></thead><tbody>
    ${finishes.map(([boat, rank]) => `<tr><td>${rank}</td><td>${boat}</td></tr>`).join("")}
  </tbody></table><table><thead><tr><th>勝式</th></tr></thead><tbody>${rows.map((row, i) =>
    `<tr>${i ? "" : "<td>3連単</td>"}<td>${row.split("/")[0]}</td>
      <td><span class="is-payout1">&yen;${row.split("/")[1]}</span></td></tr>`).join("")}</tbody></table>
  <table><thead><tr><th>返還</th></tr></thead><tbody><tr><td>
    ${refund.map((boat) => `<span class="numberSet1_number">${boat}</span>`).join("")}
    <span class="numberSet1_number">&nbsp;</span></td></tr></tbody></table>`;
}

describe("競艇の凍結・比較・精算", () => {
  it("公式開催グレードと券種別払戻を別々に取り、締切前予想の共通レースを比較する", () => {
    const gradeHtml = '<table><tbody><tr><td class="is-G1b"></td><td><a href="/owpc/pc/race/raceindex?jcd=12">住之江</a></td></tr></tbody></table>';
    const grade = parseMeetingGrades({ html: gradeHtml, evidence: evidence(officialUrl("index", date)) });
    const payoutTable = payouts(["1-2-3/1,200"], [[1, 1], [2, 2], [3, 3], [4, 4]]);
    const html = payoutTable.replace("</tbody></table>\n  <table><thead><tr><th>返還", `</tbody>
      <tbody><tr><td>2連単</td><td>1-2</td><td class="is-payout1">&yen;380</td></tr></tbody>
      <tbody><tr><td>3連複</td><td>3=1=2</td><td class="is-payout1">&yen;260</td></tr></tbody>
      </table>\n  <table><thead><tr><th>返還`);
    const result = parseResult({ html, evidence: evidence(resultUrl) })!;
    expect(grade).toEqual({ "12": "G1" });
    expect(result.researchPayouts).toEqual({ exacta: { "1-2": 380 }, trio: { "1-2-3": 260 } });
    const prediction = { version: "v1", tickets: ["1-2-3", "2-1-3"] };
    const forecast = { raceId: race.id, cutoff, frozenAt: freezeTime.toISOString(),
      inputs: { gradePoints: [4, 2, 3, 1, 3, 4] }, predictions: { a: prediction, b: prediction } };
    const mirror = { ...race, id: date + "-12-2" };
    const day: ResearchDay = { date, records: [{ ...race, result }, { ...mirror, result }],
      shadowPredictions: [forecast, { ...forecast, raceId: mirror.id, frozenAt: new Date(cutoff).toISOString() }],
      observations: [], grades: grade };
    const rows = compareResearch(researchRaces([day]), ["a", "b"], ["exacta", "trio"], 2, "meeting");
    expect(rows[0]).toMatchObject({ candidates: 2, comparable: 1, count: 1, hits: 1, stake: 200, roi: 1.9 });
    expect(rows[1]).toMatchObject({ hits: 1, stake: 100, roi: 2.6 });
    expect(rows[4]?.label).toBe("住之江 G1");
    const old = { ...result, researchPayouts: undefined };
    day.records[0] = { ...race, result: old };
    expect(compareResearch(researchRaces([day]), ["a"], ["trio"], 2, "meeting")[0])
      .toMatchObject({ hits: 1, missing: 1, roi: null });
  });

  it("比較軸だけを変更し、検索・並び替え・条件差の分母を揃える", () => {
    const result = parseResult({ html: payouts(["1-2-3/1,200"], [[1, 1], [2, 2], [3, 3], [4, 4]]), evidence: evidence(resultUrl) })!;
    const records = [1, 2, 3, 4].map(number => ({ ...race, id: `${date}-12-${number}`, number, result }));
    const forecast = (record: BoatRecord, tickets: string[], frozenAt = freezeTime.toISOString()) => ({
      raceId: record.id, cutoff, frozenAt, inputs: { gradePoints: [4, 2, 3, 1, 3, 4] }, predictions: { a: { version: "v1", tickets } },
    });
    const weather = (name: string, windSpeedM: number) => ({ weather: name, windSpeedM,
      windDirection: null, temperatureC: null, waterTemperatureC: null, waveCm: null });
    const observations = [
      { raceId: records[0].id, at: freezeTime.toISOString(), weather: weather("晴", 2) },
      { raceId: records[1].id, at: freezeTime.toISOString(), weather: weather("雨", 7) },
      { raceId: records[3].id, at: freezeTime.toISOString(), weather: weather("晴", 8) },
      { raceId: records[0].id, at: cutoff, weather: weather("雨", 9) },
    ];
    const days = [{ date, records, observations, grades: { "12": "G1" }, shadowPredictions: [
      forecast(records[0], ["1-2-3", "1-2-4"]), forecast(records[1], ["2-1-3", "2-1-4"]),
      forecast(records[2], ["2-1-3"]), forecast(records[3], ["1-2-3"], cutoff),
    ] }];
    const input = { version: RESEARCH_VERSION, from: date, to: date, models: ["a"], kinds: ["trifecta"], limit: 2,
      group: "weather", filters: { weather: "晴", grade: "G1" }, contrast: "weather", search: "住之江 Ｇ１", sort: "wind" };
    const evaluated = evaluateResearch(researchRaces(days), parseResearchRequest(input));
    expect(evaluated.races.map(row => row.number)).toEqual([4, 1]);
    expect(evaluated.contrasts[0]).toMatchObject({ selected: { candidates: 2, comparable: 1, hits: 1, count: 1, roi: 6 },
      reference: { candidates: 1, comparable: 1, hits: 0, count: 1, roi: 0 }, hitRateDelta: 1, roiDelta: 6 });
    expect(() => parseResearchRequest({ ...input, from: "2026-11-31" })).toThrow();
    expect(() => parseResearchRequest({ ...input, contrast: "wind" })).toThrow();
    expect(() => parseResearchRequest({ ...input, group: "__proto__" })).toThrow();
  });
  it("公式級別を保持して展示Fだけ補正し、2連単と3連単の同オッズを艇番順に処理する", () => {
    const lock = freezeBoatRace(race, capture(), freezeTime);
    expect(lock.entries.map((row) => row.grade_adjusted)).toEqual(["A1", "A2", "A2", "B1", "A2", "A1"]);
    expect(lock.entries[1]).toMatchObject({ grade_original: "B1", exhibitionF: true, exhibitionCourse: 1 });
    expect(lock.entries[2]).toMatchObject({ grade_original: "A2", exhibitionF: null });
    expect(lock.exacta).toHaveLength(5);
    expect(lock.plans.adjusted).toMatchObject({ second: 2, tickets: [
      { combination: "1-2-4", odds: 8 }, { combination: "1-2-5", odds: 8 },
    ] });
    expect(lock.plans.control).toMatchObject({ second: 3, tickets: [
      { combination: "1-3-6", odds: 5 }, { combination: "1-3-5", odds: 6 },
    ] });
    expect(lock.plans.control.candidates).toHaveLength(4);
    const noExhibition = capture();
    noExhibition.exhibition = { evidence: null, entries: [] };
    const missing = freezeBoatRace(race, noExhibition, freezeTime);
    expect(missing.plans.adjusted).toEqual(missing.plans.control);
    expect(missing.entries.every((entry) => entry.exhibitionF === null)).toBe(true);
  });

  it("締切済オッズ・未来データ・古い価格・片側の候補欠損を拒否する", () => {
    expect(() => freezeBoatRace(race, capture(), new Date(cutoff))).toThrow("締切前");
    const late = capture();
    late.exacta.phase = "closed";
    expect(() => freezeBoatRace(race, late, freezeTime)).toThrow("オッズ");
    const future = capture();
    future.trifecta.evidence.fetchedAt = `${date}T15:25:01+09:00`;
    expect(() => freezeBoatRace(race, future, freezeTime)).toThrow("オッズ");
    const stale = capture();
    stale.exacta.updatedAt = `${date}T15:23:59+09:00`;
    expect(() => freezeBoatRace(race, stale, freezeTime)).toThrow("オッズ");
    const missing = capture();
    delete missing.trifecta.prices["1-3-2"];
    expect(() => freezeBoatRace(race, missing, freezeTime)).toThrow("1-3-2");
    const ghost = { ...race, entries: race.entries.filter((entry) => entry.boat !== 6) };
    expect(() => freezeBoatRace(ghost, capture(), freezeTime)).toThrow("6号艇");
  });

  it("公式三連単人気を組番ごとに取得し、欠損・範囲外は補完しない", () => {
    const html = payouts(["1-2-4/800", "1-2-5/900"], [[1, 1], [2, 2], [4, 3], [5, 3]])
      .replace("<th>勝式</th>", "<th>勝式</th><th>組番</th><th>払戻金</th><th>人気</th>")
      .replace("800</span></td>", "800</span></td><td>３</td>")
      .replace("900</span></td>", "900</span></td><td>121</td>");
    const result = parseResult({ html, evidence: evidence(resultUrl) });
    expect(result?.popularity).toEqual({ "1-2-4": 3 });
    expect(result?.payouts).toEqual({ "1-2-4": 800, "1-2-5": 900 });
  });

  it("公式同着の組番がそろった時だけ精算し、購入組番の返還を別計上する", () => {
    const result = (rows: string[], ranks: [number, number][], refund?: number[]) =>
      parseResult({ html: payouts(rows, ranks, refund), evidence: evidence(resultUrl) });
    const tied: [number, number][] = [[1, 1], [2, 2], [4, 3], [5, 3]];
    expect(result(["1-2-4/800"], tied)).toBeNull();
    expect(result(["1-2-4/800", "1-2-5/900"], tied)?.payouts).toEqual({ "1-2-4": 800, "1-2-5": 900 });
    const freeze = freezeBoatRace(race, capture(), freezeTime);
    const official = result(["1-2-4/800"], [[1, 1], [2, 2], [4, 3]], [5])!;
    const settled = { ...race, freeze, result: official };
    expect(settleBoatRace(settled, "adjusted")).toMatchObject({ stake: 200, payout: 800, refund: 100, net: 700, hit: true });
    const cancelled = { ...settled, result: result(["不成立/100"], [], [2])! };
    expect(settleBoatRace(cancelled, "adjusted")).toMatchObject({ stake: 200, payout: 0, refund: 200, net: 0, hit: false });
    const special = { ...settled, result: result(["特払/70"], [[6, 1], [2, 2], [4, 3]])! };
    expect(settleBoatRace(special, "adjusted")).toMatchObject({ stake: 200, payout: 140, special: 140, net: -60, hit: false });
    expect(settleBoatRace({ ...race, freeze }, "adjusted")).toBeNull();
    const stats = summarizeBoatRaces([settled, cancelled, { ...race, freeze }]);
    expect(stats).toMatchObject({ scheduled: 3, purchased: 3, settled: 2 });
    expect(stats.totals.adjusted).toMatchObject({ eligible: 1, hits: 1, hitRate: 1, roi: 2.75 });
    expect(stats.milestones.map((m) => m.totals)).toEqual([null, null, null]);
  });

  it("100・500・1000件の境界で、両方式を同じ精算済みレースで集計する", () => {
    const freeze = freezeBoatRace(race, capture(), freezeTime);
    const result = parseResult({
      html: payouts(["1-2-4/800"], [[1, 1], [2, 2], [4, 3]]), evidence: evidence(resultUrl),
    })!;
    const records = Array.from({ length: 1000 }, (_, i) => ({
      ...race, id: `race-${i}`, freeze, result,
    }));
    const stats = summarizeBoatRaces([...records, { ...race, freeze }]);
    expect(stats).toMatchObject({ scheduled: 1001, purchased: 1001, settled: 1000, observedFirstBoat: { races: 1000, wins: 1000 } });
    expect(stats.milestones.map((m) => [m.target, m.totals?.adjusted.roi, m.totals?.control.roi]))
      .toEqual([[100, 4, 0], [500, 4, 0], [1000, 4, 0]]);
  });
});

const td = (value: number | string, attributes = "") => `<td ${attributes}>${value}</td>`;
function oddsHtml(kind: "odds2tf" | "odds3t", phase: "open" | "closed" = "open") {
  const isExacta = kind === "odds2tf";
  const source = isExacta ? exacta as Record<string, number> : trifecta as Record<string, number>;
  const odds = (values: number[]) => td(source[values.join("-")] ?? 40, 'class="oddsPoint"');
  const blank = isExacta ? td(2) + odds([2, 1]) : td(2) + odds([2, 1, 3]);
  const rows = BOATS.slice(1).flatMap((second) => isExacta ?
    [td(second) + odds([1, second]) + blank.repeat(5)] :
    BOATS.filter((third) => third > 1 && second !== third)
      .map((third, index) => (index ? "" : td(second, 'rowspan="4"')) + td(third) +
        odds([1, second, third]) + ((index ? "" : td(1, 'rowspan="4"')) + blank).repeat(5)));
  return `${phase === "open" ? '<p class="tab4_refreshText">オッズ更新時間 15:24</p>' :
    '<p class="tab4_time">締切時オッズ</p>'}
    <table><tr><td>締切予定時刻</td><td>15:27</td></tr></table>
    <table><thead><tr><th>1</th></tr></thead><tbody>${rows.map((r) => `<tr>${r}</tr>`).join("")}</tbody></table>`;
}

it("公式の段組を解釈し、締切時オッズを明示する", () => {
  const odds = parseOdds({ html: oddsHtml("odds2tf"), evidence: evidence(officialUrl("odds2tf", date, "12", 1)) }, "exacta");
  expect(odds).toMatchObject({ cutoff, phase: "open", prices: exacta });
  const closed = parseOdds({ html: oddsHtml("odds3t", "closed"), evidence: evidence(officialUrl("odds3t", date, "12", 1)) }, "trifecta");
  expect(closed).toMatchObject({ phase: "closed", updatedAt: null, prices: trifecta });
  expect(Object.keys(closed.prices)).toHaveLength(20);
});

/**
 * 6列構造の3連単オッズHTMLフィクスチャを生成する。
 * 各行は全6列を含み、2着艇が変わる行（rowspan=4付き）と継続行（rowspan無し）が交互に現れる。
 * オッズ値は abc → a*100+b*10+c で確認しやすいダミー値を使用する。
 */
function trifectaFullHtml(): string {
  const price = (a: number, b: number, c: number) => td(a * 100 + b * 10 + c, 'class="oddsPoint"');
  const colHeaders = BOATS.map((b) => `<th>${b}</th>`).join("");
  // 各1着艇ごとに20行のセルリスト（rowspan行: 3セル、継続行: 2セル）を事前生成する
  const colCells: string[][] = BOATS.map((first) => {
    const cells: string[] = [];
    for (const second of BOATS.filter((s) => s !== first)) {
      for (const [ti, third] of BOATS.filter((t) => t !== first && t !== second).entries()) {
        // 2着艇が変わる最初の3着艇行はrowspan=4セルを追加
        if (ti === 0) cells.push(td(second, 'rowspan="4"') + td(third) + price(first, second, third));
        else cells.push(td(third) + price(first, second, third));
      }
    }
    return cells; // 20エントリ: (5秒×4三着)
  });
  // 全列のセル数は同じなので行ごとに横結合する
  const rowCount = colCells[0].length; // 20
  const tableRows = Array.from({ length: rowCount }, (_, i) =>
    `<tr>${colCells.map((col) => col[i]).join("")}</tr>`,
  );
  return `<p class="tab4_refreshText">オッズ更新時間 15:24</p>
    <table><tr><td>締切予定時刻</td><td>15:27</td></tr></table>
    <table><thead><tr>${colHeaders}</tr></thead><tbody>${tableRows.join("")}</tbody></table>`;
}

it("全6列の3連単テーブルから120通りをすべて取得できる", () => {
  const page = { html: trifectaFullHtml(), evidence: evidence(officialUrl("odds3t", date, "12", 1)) };
  const prices = parseTrifectaFull(page);
  const keys = Object.keys(prices);
  // 120 = 6×5×4
  expect(keys).toHaveLength(120);
  // 1着が1の組は20通り
  expect(keys.filter((k) => k.startsWith("1-"))).toHaveLength(20);
  // 1着が6の組も20通り
  expect(keys.filter((k) => k.startsWith("6-"))).toHaveLength(20);
  // 重複艇なし
  expect(keys.every((k) => new Set(k.split("-")).size === 3)).toBe(true);
  // 1着/2着/3着が異なる組番のオッズが正しい（例: 1-2-3 → 100+20+3=123）
  expect(prices["1-2-3"]).toBe(123);
  expect(prices["6-5-4"]).toBe(654);
  // 1列だけの従来パーサと同じ値を持つ
  const legacy = parseOdds(page, "trifecta");
  for (const [key, val] of Object.entries(legacy.prices)) {
    expect(prices[key]).toBe(val);
  }
});

it("parseTrifectaFull は thead 2行目があっても120通りを取得し、欠場艇の組番はキー不在にする", () => {
  const baseHtml = trifectaFullHtml();
  const withSecondHeaderRow = baseHtml.replace(
    "</tr></thead>",
    "</tr><tr><th>選手1</th><th>選手2</th><th>選手3</th><th>選手4</th><th>選手5</th><th>選手6</th></tr></thead>",
  ).replace('<td class="oddsPoint">654</td>', '<td class="oddsPoint">欠場</td>');
  const page = { html: withSecondHeaderRow, evidence: evidence(officialUrl("odds3t", date, "12", 1)) };
  const prices = parseTrifectaFull(page);
  expect(Object.keys(prices)).toHaveLength(119);
  expect(prices["6-5-4"]).toBeUndefined();
  expect(prices["1-2-3"]).toBe(123);
});

it("parseAllResultPayouts は 3連複・2連単の払戻を抽出し、不成立や不正組番を除外する", () => {
  const html = `<table>
    <thead><tr><th>勝式</th><th>組番</th><th>払戻金</th><th>人気</th></tr></thead>
    <tbody><tr><td>3連単</td><td>1-2-3</td><td class="is-payout1">¥1,200</td><td>1</td></tr></tbody>
    <tbody><tr><td>3連複</td><td>3=1=2</td><td class="is-payout1">¥450</td><td>2</td></tr></tbody>
    <tbody><tr><td>2連単</td><td>1-2</td><td class="is-payout1">¥320</td><td>1</td></tr></tbody>
    <tbody><tr><td>2連複</td><td>不成立</td><td class="is-payout1">¥100</td><td></td></tr></tbody>
  </table>`;
  const parsed = parseAllResultPayouts({ html, evidence: evidence(resultUrl) });
  expect(parsed.payouts.trio).toEqual({ "1-2-3": 450 });
  expect(parsed.payouts.exacta).toEqual({ "1-2": 320 });
  expect(parsed.payouts.quinella).toBeUndefined();
});

it("BoatCollector は freeze 時に trifectaFull を保存し、result 時に 3連複・2連単の払戻も保存する", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const database = new DatabaseSync(":memory:");
  const kv = new Map<string, unknown>();
  const state = { storage: {
    sql: { exec: (sql: string, ...bind: (string | number)[]) => {
      const statement = database.prepare(sql);
      const read = sql.trimStart().startsWith("SELECT");
      if (!read) statement.run(...bind);
      const rows = read ? statement.all(...bind) : [];
      return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() };
    } },
    transactionSync: (fn: () => void) => {
      database.exec("BEGIN");
      try {
        fn();
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
    get: async (key: string) => structuredClone(kv.get(key)),
    put: async (key: string | Record<string, unknown>, value?: unknown) => {
      for (const [k, v] of Object.entries(typeof key === "string" ? { [key]: value } : key)) kv.set(k, structuredClone(v));
    },
    setAlarm: async () => {},
    deleteAlarm: async () => {},
  } } as unknown as DurableObjectState;
  const path = `/owpc/pc/race/racelist?hd=20261123&jcd=12&rno=1`;
  const programRow = `<tr>${td(`<a href="${path}">1R</a>`)}${td("15:27")}${td("発売前")}${
    race.entries.map((entry) => td(`<a>${entry.name}</a><div class="is-fs12">${entry.grade_original}</div>`)).join("")
  }</tr>`;
  const racelist = `<div class="table1"><table>${race.entries.map((entry) => `
    <tbody><tr>${td(entry.boat.toString())}${td("")}
    ${td(`<div>123${entry.boat} / ${entry.grade_original}</div><a>${entry.name}</a>`)}
    ${td("F0 L0 .16")}${td("7.50<br>40.00<br>50.00")}${td("0.00<br><br>0.00")}
    ${td("62<br>40.00<br>50.00")}${td("30<br>40.00<br>50.00")}</tr></tbody>`).join("")}</table></div>`;
  const resultHtml = payouts(["1-2-3/1,200"], [[1, 1], [2, 2], [3, 3], [4, 4]]).replace(
    "</tbody></table>\n  <table><thead><tr><th>返還",
    `</tbody>
      <tbody><tr><td>2連単</td><td>1-2</td><td class="is-payout1">&yen;380</td></tr></tbody>
      <tbody><tr><td>3連複</td><td>1=2=3</td><td class="is-payout1">&yen;260</td></tr></tbody>
      </table>\n  <table><thead><tr><th>返還`,
  );
  const contents: Record<string, () => string> = {
    index: () => `<table><tbody><tr><td><img src="/text_place1_12.png" alt="住之江"></td>
      <td><a href="/owpc/pc/race/raceindex?hd=20261123&jcd=12">開催</a></td></tr></tbody></table>`,
    raceindex: () => `<table><tbody>${programRow}</tbody></table>`,
    racelist: () => racelist,
    odds2tf: () => oddsHtml("odds2tf"),
    odds3t: () => trifectaFullHtml(),
    beforeinfo: () => `<div class="table1_boatImage1"><span class="table1_boatImage1Number">2</span>
      <span class="table1_boatImage1Time">F.03</span></div>`,
    raceresult: () => resultHtml,
  };
  const source = { page: vi.fn(async (url: string) => {
    const page = new URL(url).pathname.split("/").at(-1)!;
    return { html: contents[page](), evidence: evidence(url, new Date().toISOString()) };
  }) };
  const request = (p: string, method = "GET") => new Request("https://example.test/api/boatrace/" + p, { method });
  try {
    vi.setSystemTime(new Date(`${date}T15:20:00+09:00`));
    const collector = new BoatCollector(state, source);
    await collector.route(request("collect", "POST"));
    await collector.alarm();
    vi.setSystemTime(freezeTime);
    await collector.alarm();
    const frozen = (await (await collector.route(request(`races/${race.id}`))).json() as { race: BoatRecord }).race;
    expect(Object.keys(frozen.freeze?.trifectaFull ?? {})).toHaveLength(120);
    expect(frozen.freeze?.trifectaFull?.["6-5-4"]).toBe(654);

    vi.setSystemTime(new Date(`${date}T16:00:00+09:00`));
    await collector.alarm();
    const settled = (await (await collector.route(request(`races/${race.id}`))).json() as { race: BoatRecord }).race;
    expect(settled.result?.researchPayouts).toEqual({ exacta: { "1-2": 380 }, trio: { "1-2-3": 260 } });
  } finally {
    database.close();
  }
});

afterEach(() => vi.useRealTimers());

it("30分に1レースを購入し、再起動後の精算・訂正・残高不足を同じ台帳で扱う", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const database = new DatabaseSync(":memory:");
  const kv = new Map<string, unknown>();
  let alarmTime = 0;
  const state = { storage: {
    sql: { exec: (sql: string, ...bind: (string | number)[]) => {
      const statement = database.prepare(sql);
      const read = sql.trimStart().startsWith("SELECT");
      if (!read) statement.run(...bind);
      const rows = read ? statement.all(...bind) : [];
      return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() };
    } },
    transactionSync: (fn: () => void) => {
      database.exec("BEGIN");
      try {
        fn();
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
    get: async (key: string) => structuredClone(kv.get(key)),
    put: async (key: string | Record<string, unknown>, value?: unknown) => {
      for (const [k, v] of Object.entries(typeof key === "string" ? { [key]: value } : key)) kv.set(k, structuredClone(v));
    },
    setAlarm: async (time: number) => { alarmTime = time; },
    deleteAlarm: async () => { alarmTime = 0; },
  } } as unknown as DurableObjectState;
  const path = `/owpc/pc/race/racelist?hd=20261123&jcd=12&rno=1`;
  let published = "";
  const programRow = (number: number, time: string) =>
    `<tr>${td(`<a href="${path.replace("rno=1", `rno=${number}`)}">${number}R</a>`)}${td(time)}${td("発売前")}${
      race.entries.map((entry) => td(`<a>${entry.name}</a><div class="is-fs12">${entry.grade_original}</div>`)).join("")
    }</tr>`;
  const racelist = `<div class="table1"><table>${race.entries.map((entry) => `
    <tbody><tr>${td(entry.boat.toString())}${td("")}
    ${td(`<div>123${entry.boat} / ${entry.grade_original}</div><a>${entry.name}</a>`)}
    ${td("F0 L0 .16")}${td("7.50<br>40.00<br>50.00")}${td("0.00<br><br>0.00")}
    ${td("62<br>40.00<br>50.00")}${td("30<br>40.00<br>50.00")}</tr></tbody>`).join("")}</table></div>`;
  const contents: Record<string, () => string> = {
    index: () => `<table><tbody><tr><td><img src="/text_place1_12.png" alt="住之江"></td>
      <td><a href="/owpc/pc/race/raceindex?hd=20261123&jcd=12">開催</a></td></tr></tbody></table>`,
    raceindex: () => `<table><tbody>${programRow(1, "15:27")}${programRow(2, "15:28")}${
      programRow(3, "15:57")}${programRow(4, "16:27")}</tbody></table>`,
    racelist: () => racelist,
    odds2tf: () => oddsHtml("odds2tf"),
    odds3t: () => oddsHtml("odds3t"),
    beforeinfo: () => `<div class="table1_boatImage1"><span class="table1_boatImage1Number">2</span>
      <span class="table1_boatImage1Time">F.03</span></div>`,
    raceresult: () => published,
  };
  const source = { page: vi.fn(async (url: string) => {
    const parsed = new URL(url);
    const page = parsed.pathname.split("/").at(-1)!;
    let html = contents[page]();
    if (parsed.searchParams.get("rno") === "3") {
      html = page === "raceresult" ? payouts(["不成立/100"], []) :
        html.replace("15:24", "15:54").replace("<td>15:27</td>", "<td>15:27</td><td>15:28</td><td>15:57</td>");
    }
    return { html, evidence: evidence(url, new Date().toISOString()) };
  }) };
  const request = (path: string, method = "GET") => new Request("https://example.test/api/boatrace/" + path, { method });
  const detail = `races/${race.id}`;
  try {
    vi.setSystemTime(new Date(`${date}T15:20:00+09:00`));
    let collector = new BoatCollector(state, source);
    const bankroll = async () => (await (await collector.route(request("status"))).json() as { bankroll: unknown }).bankroll;
    expect((await collector.route(request("collect", "POST"))).ok).toBe(true);
    expect(await bankroll()).toMatchObject({ initial: 100_000, balance: 100_000, stake: 0 });
    await collector.alarm();
    // 研究用B11×級別σ: 番組取得時点（締切前）に4R分を凍結し、購入台帳とは別表。
    const researchRows = database.prepare("SELECT race_id, frozen_at, body FROM boat_research ORDER BY race_id").all() as
      { race_id: string; frozen_at: string; body: string }[];
    expect(researchRows.map((row) => row.race_id)).toEqual([1, 2, 3, 4].map((n) => `${date}-12-${n}`));
    expect(researchRows[0].frozen_at).toBe(new Date(`${date}T15:20:00+09:00`).toISOString());
    expect(JSON.parse(researchRows[0].body)).toMatchObject({
      kind: "forward", evaluation: { b11: { status: "bet", branch: "inner-outer", tickets: ["1-2-3", "1-3-2"] }, sigmaClass: "large" },
    });
    expect(await bankroll()).toMatchObject({ stake: 0 });
    expect(alarmTime).toBeLessThan(Date.parse(cutoff) - 145_000);
    vi.setSystemTime(freezeTime);
    expect(await (await collector.route(request("purchase-pause", "POST"))).json()).toEqual({ purchasesPaused: true });
    collector = new BoatCollector(state, source);
    expect(await (await collector.route(request("status"))).json()).toMatchObject({ enabled: true, purchasesPaused: true });
    await collector.alarm();
    expect(await bankroll()).toMatchObject({ stake: 0 });
    expect(await (await collector.route(request("purchase-pause", "DELETE"))).json()).toEqual({ purchasesPaused: false });
    await collector.alarm();
    const saved = (await (await collector.route(request(detail))).json() as { race: BoatRecord }).race.freeze;
    expect(saved?.plans.adjusted.second).toBe(2);
    expect(await bankroll()).toMatchObject({ balance: 99_800, stake: 200, pending: 200 });
    expect(alarmTime).toBeLessThanOrEqual(Date.parse(`${date}T15:30:00+09:00`));
    collector = new BoatCollector(state, source);
    vi.setSystemTime(new Date(`${date}T15:26:00+09:00`));
    source.page.mockClear();
    await collector.alarm();
    expect(source.page.mock.calls.flat().some((url) => url.includes("/odds"))).toBe(false);
    expect(await (await collector.route(request(`races/${date}-12-2`))).json()).toMatchObject({ funded: false });
    vi.setSystemTime(new Date(`${date}T15:30:00+09:00`));
    await collector.alarm();
    expect(await (await collector.route(request(detail))).json()).toMatchObject({
      race: { freeze: saved, issue: "公式3連単払戻・返還情報の確定待ち" }, settlements: { adjusted: null },
    });
    vi.setSystemTime(new Date(`${date}T15:55:00+09:00`));
    await collector.alarm();
    expect(await (await collector.route(request(`races/${date}-12-3`))).json()).toMatchObject({ funded: true });
    expect(await bankroll()).toMatchObject({ balance: 99_600, stake: 400, pending: 400 });
    await collector.route(request("purchase-pause", "POST"));
    published = payouts(["1-2-4/800"], [[1, 1], [2, 2], [4, 3]], [5]);
    vi.setSystemTime(new Date(`${date}T16:00:00+09:00`));
    await collector.alarm();
    expect(await (await collector.route(request(detail))).json()).toMatchObject({
      funded: true, settlements: { adjusted: { net: 700 } }, revisions: [{ payouts: { "1-2-4": 800 } }],
    });
    expect(await bankroll()).toMatchObject({ balance: 100_700, stake: 400, payout: 800, refund: 300, pending: 0 });
    await collector.route(request("purchase-pause", "DELETE"));
    database.exec("INSERT INTO boat_auto_bets VALUES ('other', 0, 100600, 0, 0)");
    vi.setSystemTime(new Date(`${date}T16:25:00+09:00`));
    source.page.mockClear();
    await collector.alarm();
    expect(source.page.mock.calls.flat().some((url) => url.includes("/odds"))).toBe(false);
    expect(await bankroll()).toMatchObject({ balance: 100 });
    published = payouts(["1-2-4/900"], [[1, 1], [2, 2], [4, 3]], [5]);
    vi.setSystemTime(new Date(`${date}T16:30:00+09:00`));
    await collector.alarm();
    expect(await (await collector.route(request(detail))).json()).toMatchObject({
      race: { freeze: saved }, settlements: { adjusted: { net: 800 } },
      revisions: [{ payouts: { "1-2-4": 800 } }, { payouts: { "1-2-4": 900 } }],
    });
    expect(await bankroll()).toMatchObject({ balance: 200, payout: 900, refund: 300, pending: 0 });
    expect(await (await collector.route(request("stats"))).json()).toMatchObject({ settled: 2 });
    expect(await (await collector.route(request("archive?date=" + date))).json()).toMatchObject({
      date, officialObservations: expect.arrayContaining([
        expect.objectContaining({
          raceId: race.id, kind: "racelist", phase: "pre-cutoff", complete: true,
          entries: expect.arrayContaining([expect.objectContaining({ racerId: "1231", avgSt: 0.16,
            localWinRate: 0, local2Rate: null, local3Rate: 0, motorNo: 62, boatNo: 30 })]),
        }),
      ]), records: [
        { freeze: saved },
        { id: `${date}-12-2`, exhibition: { entries: [{ boat: 2, st: "F.03", flying: true }] }, result: { payouts: { "1-2-4": 900 } } },
        { id: `${date}-12-3` },
        { id: `${date}-12-4` },
      ],
      autoBets: [{ race_id: race.id, stake: 200, payout: 900, refund: 100 },
        { race_id: `${date}-12-3`, stake: 200, payout: 0, refund: 200 }],
      revisions: [
        { raceId: race.id },
        { raceId: race.id },
        { raceId: `${date}-12-2` },
        { raceId: `${date}-12-2` },
        { raceId: `${date}-12-3` },
      ],
    });
    // 研究凍結は後続の再取得・結果取得で書き換わらず、アーカイブと研究画面APIに出る。
    const archive = await (await collector.route(request("archive?date=" + date))).json() as { research: { raceId: string; frozenAt: string; kind: string }[] };
    expect(archive.research.map((item) => item.raceId)).toEqual(researchRows.map((row) => row.race_id));
    expect(archive.research[0]).toMatchObject({ kind: "forward", frozenAt: researchRows[0].frozen_at });
    const research = await (await collector.route(request("research?date=" + date))).json() as {
      forward: { total: number }; reconstructed: { total: number }; races: { kind: string }[];
    };
    expect(research.forward.total).toBe(4);
    expect(research.reconstructed.total).toBe(4);
    expect(research.races.every((item) => item.kind === "forward")).toBe(true);
    expect(await (await collector.route(request(`races/${date}-12-1`))).json()).toMatchObject({ research: { kind: "forward" } });
    expect(await (await collector.route(request("races?date=" + date))).json()).toMatchObject({
      races: [{ research: { sigmaClass: "large", missingBoats: [] } }, {}, {}, {}],
    });
  } finally {
    database.close();
  }
});

describe("公式出走表(racelist)と直前情報詳細(beforeinfo)の抽出", () => {
  it("racelistから登録番号・級別・平均ST・勝率・モーター2連率等を抽出する", () => {
    const html = `<div class="table1"><table>
      <tbody><tr><td>締切予定時刻</td><td>10:45</td></tr></tbody>
      <tbody><tr>
        <td>1</td><td></td>
        <td>4448 / A1 <a href="#">青木 玄太</a> 滋賀/滋賀 38歳/52.0kg</td>
        <td>F0 L0 0.16</td>
        <td>6.48 43.41 65.12</td>
        <td>6.71 58.82 58.82</td>
        <td>24 21.43 35.71</td>
        <td>33 32.00 53.33</td>
      </tr></tbody>
      <tbody><tr>
        <td>2</td><td></td>
        <td>5320 / B1 <a href="#">新人 選手</a> 群馬/群馬 20歳/47.0kg</td>
        <td>F1 L0 -</td>
        <td>1.50 0.00 5.00</td>
        <td>- - -</td>
        <td>53 37.70 50.82</td>
        <td>37 42.86 52.86</td>
      </tr></tbody>
    </table></div>`;
    const entries = parseRacelist({ html, evidence: evidence(officialUrl("racelist", date, "15", 12)) });
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      boat: 1, racerId: "4448", grade: "A1", flyingCount: 0, lateCount: 0, avgSt: 0.16,
      nationalWinRate: 6.48, national2Rate: 43.41, localWinRate: 6.71,
      motorNo: 24, motor2Rate: 21.43, boatNo: 33, boat2Rate: 32.0,
    });
    expect(entries[1]).toMatchObject({
      boat: 2, racerId: "5320", grade: "B1", flyingCount: 1, lateCount: 0, avgSt: null,
      nationalWinRate: 1.5, localWinRate: null, motorNo: 53, motor2Rate: 37.7,
    });
  });

  it("beforeinfoから展示タイム・チルト・体重・調整重量・展示STを抽出する", () => {
    const html = `<table><thead><tr><th>枠</th><th>写真</th><th>ボートレーサー</th><th>体重</th><th>展示タイム</th><th>チルト</th><th>プロペラ</th><th>部品交換</th><th>前走成績</th><th>調整重量</th></tr></thead>
      <tbody><tr><td>1</td><td></td><td>選手1</td><td>52.0kg</td><td>6.76</td><td>-0.5</td><td></td><td></td><td></td><td>0.5</td></tr></tbody>
      <tbody><tr><td>2</td><td></td><td>選手2</td><td>47.5kg</td><td>6.69</td><td>0.0</td><td></td><td></td><td></td><td></td></tr></tbody>
    </table>
    <div class="table1_boatImage1"><span class="table1_boatImage1Number">1</span><span class="table1_boatImage1Time">.08</span></div>
    <div class="table1_boatImage1"><span class="table1_boatImage1Number">2</span><span class="table1_boatImage1Time">F.01</span></div>`;
    const details = parseBeforeInfoDetails({ html, evidence: evidence(officialUrl("beforeinfo", date, "15", 12)) });
    expect(details.times).toEqual({ 1: 6.76, 2: 6.69 });
    expect(details.tilts).toEqual({ 1: -0.5, 2: 0 });
    expect(details.weights).toEqual({ 1: 52.0, 2: 47.5 });
    expect(details.adjustedWeights).toEqual({ 1: 0.5 });
    expect(details.entries).toEqual([
      { boat: 1, course: 1, st: ".08", flying: false },
      { boat: 2, course: 2, st: "F.01", flying: true },
    ]);
  });
});

it("uses the earlier observed cutoff and treats responses completed at the cutoff as post-cutoff", () => {
  const program = Date.parse("2026-11-27T04:03:00Z");
  const page = "2026-11-27T04:00:00Z";
  expect(sourcePhase("2026-11-27T03:59:59.999Z", program, page, false)?.phase).toBe("pre-cutoff");
  expect(sourcePhase(page, program, page, false)?.phase).toBe("post-cutoff");
  expect(sourcePhase("2026-11-27T03:59:59Z", program, page, true)?.phase).toBe("post-cutoff");
  expect(sourcePhase(page, 0, null, false)).toBeNull();
});

it("processes more than six simultaneous race deadlines and keeps completed-after-deadline responses out of live evidence", async () => {
  vi.useFakeTimers();
  const now = Date.parse("2026-11-27T03:50:00Z");
  const deadline = now + 8 * 60_000;
  vi.setSystemTime(now);
  const database = new DatabaseSync(":memory:");
  try {
    const sql = { exec: (query: string, ...bind: (string | number)[]) => {
      const statement = database.prepare(query);
      const read = query.trimStart().startsWith("SELECT");
      if (!read) statement.run(...bind);
      const rows = read ? statement.all(...bind) : [];
      return { toArray: () => rows, one: () => rows[0] };
    } } as unknown as SqlStorage;
    sql.exec("CREATE TABLE boat_races (id TEXT PRIMARY KEY, date TEXT, cutoff INTEGER, body TEXT)");
    const boats = [1, 2, 3, 4, 5, 6];
    const html = `<table><thead><tr><th>艇</th><th>展示タイム</th></tr></thead>
      ${boats.map((boat) => `<tbody><tr><td>${boat}</td><td>6.85</td></tr></tbody>`).join("")}</table>
      ${boats.map((boat) => `<div class="table1_boatImage1"><span class="table1_boatImage1Number">${boat}</span>
      <span class="table1_boatImage1Time">.12</span></div>`).join("")}`;
    const source = { page: vi.fn(async (url: string) => {
      const page = new URL(url);
      const exhibition = page.pathname.endsWith("beforeinfo");
      const late = page.searchParams.get("jcd") === "08";
      return { html: exhibition ? html : "", evidence: { url, fetchedAt: new Date(late ? deadline : now).toISOString() } };
    }) };
    const collection = new BoatOfficialCollection(sql, source);
    collection.initialize();
    for (let venue = 1; venue <= 8; venue++) {
      const code = String(venue).padStart(2, "0");
      const record = { ...race, id: `2026-11-27-${code}-1`, date: "2026-11-27", venue: code, number: 1 };
      sql.exec("INSERT INTO boat_races VALUES (?, ?, ?, ?)", record.id, record.date, deadline, JSON.stringify(record));
    }
    collection.seed("2026-11-27", now);
    const save = vi.fn();
    expect(await collection.collect(now, true, save)).toBe(6);
    expect(await collection.collect(now, true, save)).toBe(6);
    expect(await collection.collect(now, true, save)).toBe(4);
    expect(save).toHaveBeenCalledTimes(7);
    expect(collection.observations("2026-11-27").map(({ phase }) => phase).sort())
      .toEqual(["post-cutoff", ...Array(7).fill("pre-cutoff")]);
    expect(collection.coverage("2026-11-27", deadline)).toMatchObject({
      denominator: 8, preCutoffExhibition: 7, rate: 7 / 8, postCutoffObservations: 1,
    });
  } finally {
    database.close();
    vi.useRealTimers();
  }
});

describe("研究スタジオ拡張（新規集計軸・前半後半・買い方指標・高速化）", () => {
  it("新規7集計軸を締切前データのみから算出し、フィルタ・内訳・比較に使える", () => {
    const result = parseResult({ html: payouts(["1-2-3/1,000"], [[1, 1], [2, 2], [3, 3], [4, 4]]), evidence: evidence(resultUrl) })!;
    const r1: BoatRecord = {
      ...race,
      id: `${date}-12-1`,
      number: 1,
      cutoff: `${date}T10:30:00+09:00`, // 〜11時台
      entries: [
        { boat: 1, name: "選手1", grade_original: "A1" },
        { boat: 2, name: "選手2", grade_original: "A1" },
        { boat: 3, name: "選手3", grade_original: "B1" },
        { boat: 4, name: "選手4", grade_original: "B1" },
        { boat: 5, name: "選手5", grade_original: "B2" },
        { boat: 6, name: "選手6", grade_original: "B1" },
      ],
      exhibition: {
        evidence: evidence(officialUrl("beforeinfo", date, "12", 1), `${date}T10:20:00+09:00`),
        entries: [
          { boat: 1, course: 1, st: ".08", flying: false },
          { boat: 2, course: 2, st: "F.02", flying: true },
          { boat: 3, course: 3, st: ".15", flying: false },
          { boat: 4, course: 4, st: ".18", flying: false },
          { boat: 5, course: 5, st: ".20", flying: false },
          { boat: 6, course: 6, st: ".12", flying: false },
        ],
        times: { 1: 6.70, 2: 6.75, 3: 6.80, 4: 6.82, 5: 6.85, 6: 6.90 },
      },
      result,
    };
    const r2: BoatRecord = {
      ...race,
      id: `${date}-12-9`,
      number: 9,
      cutoff: `${date}T19:10:00+09:00`, // 19時台〜
      entries: BOATS.map((boat) => ({ boat, name: `選手${boat}`, grade_original: "B1" })),
      exhibition: {
        evidence: evidence(officialUrl("beforeinfo", date, "12", 9), `${date}T19:10:00+09:00`), // 締切と同刻 → リーク防止で除外
        entries: BOATS.map((boat) => ({ boat, course: boat, st: ".10", flying: false })),
        times: { 1: 6.70, 2: 6.80 },
      },
      result,
    };
    const day: ResearchDay = {
      date,
      records: [r1, r2],
      shadowPredictions: [
        { raceId: r1.id, cutoff: r1.cutoff!, frozenAt: `${date}T10:25:00+09:00`,
          inputs: { gradePoints: [4, 4, 2, 2, 1, 2] }, predictions: { a: { version: "v1", tickets: ["1-2-3", "1-3-2"] } } },
        { raceId: r2.id, cutoff: r2.cutoff!, frozenAt: `${date}T19:05:00+09:00`,
          inputs: { gradePoints: [2, 2, 2, 2, 2, 2] }, predictions: { a: { version: "v1", tickets: ["1-2-3", "2-1-3"] } } },
      ],
      observations: [],
      grades: { "12": "G1" },
    };
    const races = researchRaces([day]);
    expect(races[0].groups).toMatchObject({
      exhibitionF: "単独F",
      boat1Grade: "A1",
      a1Count: "2以上",
      cutoffSlot: "〜11時台",
      raceBand: "1-4R",
      boat1St: "0.00〜0.09",
      boat1ExTop: "1号艇が1位",
    });
    expect(races[1].groups).toMatchObject({
      exhibitionF: "未取得",
      boat1Grade: "B1",
      a1Count: "0",
      cutoffSlot: "19時台〜",
      raceBand: "9-12R",
      boat1St: "未取得",
      boat1ExTop: "未取得",
    });

    const evaluated = evaluateResearch(races, parseResearchRequest({
      version: RESEARCH_VERSION,
      from: date,
      to: date,
      models: ["a"],
      kinds: ["trifecta"],
      limit: 2,
      group: "exhibitionF",
      filters: { boat1Grade: "A1", boat1ExTop: "1号艇が1位" },
      contrast: "boat1Grade",
    }));
    expect(evaluated.candidates).toBe(1);
    expect(evaluated.contrasts[0]).toMatchObject({
      selected: { candidates: 1, hits: 1 },
      reference: { candidates: 0 },
    });
  });

  it("前半/後半の回収率・2点目だけの限界回収率・頭同じ/違う2点の内訳を集計する", () => {
    const d1 = "2026-11-20";
    const d2 = "2026-11-21";
    const res123 = parseResult({ html: payouts(["1-2-3/1,000"], [[1, 1], [2, 2], [3, 3], [4, 4]]), evidence: evidence(resultUrl) })!;
    const res132 = parseResult({ html: payouts(["1-3-2/1,200"], [[1, 1], [3, 2], [2, 3], [4, 4]]), evidence: evidence(resultUrl) })!;
    const res456 = parseResult({ html: payouts(["4-5-6/2,000"], [[4, 1], [5, 2], [6, 3], [1, 4]]), evidence: evidence(resultUrl) })!;

    const makeDay = (d: string, items: { num: number; tickets: string[]; result: NonNullable<BoatRecord["result"]> }[]): ResearchDay => ({
      date: d,
      grades: { "12": "G1" },
      observations: [],
      records: items.map(item => ({
        ...race, id: `${d}-12-${item.num}`, date: d, number: item.num, cutoff: `${d}T15:00:00+09:00`,
        program: evidence(programUrl, `${d}T12:00:00+09:00`),
        result: item.result,
      })),
      shadowPredictions: items.map(item => ({
        raceId: `${d}-12-${item.num}`,
        cutoff: `${d}T15:00:00+09:00`,
        frozenAt: `${d}T14:55:00+09:00`,
        inputs: { gradePoints: [4, 2, 3, 1, 3, 4] },
        predictions: { a: { version: "v1", tickets: item.tickets } },
      })),
    });

    const days = [
      // 前半: 1Rは2点目(1-3-2)で的中(1200円/200円), 頭同じ2点
      makeDay(d1, [{ num: 1, tickets: ["1-2-3", "1-3-2"], result: res132 }]),
      // 後半: 1Rは1点目(1-2-3)で的中(1000円/200円)頭同じ2点、2Rはハズレ(0円/200円)頭違う2点
      makeDay(d2, [
        { num: 1, tickets: ["1-2-3", "1-4-2"], result: res123 },
        { num: 2, tickets: ["1-2-3", "2-1-3"], result: res456 },
      ]),
    ];

    const row = compareResearch(researchRaces(days), ["a"], ["trifecta"], 2)[0];
    // 全体: 3R, 600円投入, 2200円回収
    expect(row.roi).toBeCloseTo(2200 / 600);
    // 前半(d1): 1R, 200円投入, 1200円回収 → 6.0
    expect(row.firstHalf).toMatchObject({ count: 1, hits: 1, stake: 200, returned: 1200, roi: 6 });
    // 後半(d2): 2R, 400円投入, 1000円回収 → 2.5
    expect(row.secondHalf).toMatchObject({ count: 2, hits: 1, stake: 400, returned: 1000, roi: 2.5 });
    // 2点目だけ: 3R(300円投入), d1-1Rのみ的中(1200円) → 4.0
    expect(row.secondTicket).toMatchObject({ count: 3, hits: 1, stake: 300, returned: 1200, roi: 4 });
    // 頭が同じ2点: d1-1R(1200円) + d2-1R(1000円) = 2R, 400円投入, 2200円回収 → 5.5
    expect(row.headBreakdown?.sameHead).toMatchObject({ count: 2, hits: 2, stake: 400, returned: 2200, roi: 5.5 });
    // 頭が違う2点: d2-2R(0円) = 1R, 200円投入, 0円回収 → 0
    expect(row.headBreakdown?.differentHead).toMatchObject({ count: 1, hits: 0, stake: 200, returned: 0, roi: 0 });
  });

  it("POST /api/boatrace/research-query が31日範囲をまとめて処理し、開催グレードをDBキャッシュして再フェッチしない", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      const sql = { exec: (query: string, ...bind: (string | number)[]) => {
        const statement = database.prepare(query);
        const read = query.trimStart().startsWith("SELECT");
        if (!read) statement.run(...bind);
        const rows = read ? statement.all(...bind) : [];
        return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() };
      } } as unknown as SqlStorage;
      const state = {
        storage: { sql, get: async () => undefined, put: async () => {} },
      } as unknown as DurableObjectState;
      const gradeHtml = '<table><tbody><tr><td class="is-G1b"></td><td><a href="/owpc/pc/race/raceindex?jcd=12">住之江</a></td></tr></tbody></table>';
      const page = vi.fn(async (url: string) => ({ html: gradeHtml, evidence: evidence(url) }));
      const collector = new BoatCollector(state, { page });
      // route() 呼び出しでテーブルが初期化されるが、先に1回 status 等を呼んで初期化する
      await collector.route(new Request("http://localhost/api/boatrace/history"));

      const startMs = Date.parse("2026-10-01T00:00:00Z");
      for (let i = 0; i < 31; i++) {
        const d = new Date(startMs + i * 86_400_000).toISOString().slice(0, 10);
        const id = `${d}-12-1`;
        const rec: BoatRecord = {
          ...race, id, date: d, cutoff: `${d}T15:00:00+09:00`,
          program: evidence(programUrl, `${d}T12:00:00+09:00`),
          result: parseResult({ html: payouts(["1-2-3/1,000"], [[1, 1], [2, 2], [3, 3], [4, 4]]), evidence: evidence(resultUrl) })!,
        };
        sql.exec("INSERT INTO boat_races VALUES (?, ?, ?, ?, 0, 0)", id, d, JSON.stringify(rec), Date.parse(rec.cutoff!));
        const pred = {
          raceId: id, cutoff: rec.cutoff, frozenAt: `${d}T14:55:00+09:00`,
          inputs: { gradePoints: [4, 2, 3, 1, 3, 4] },
          predictions: { a: { version: "v1", tickets: ["1-2-3", "1-3-2"] } },
        };
        sql.exec("INSERT INTO boat_shadow_predictions VALUES (?, ?, ?, ?)", id, d, pred.frozenAt, JSON.stringify(pred));
      }

      const body = JSON.stringify({
        version: RESEARCH_VERSION,
        from: "2026-10-01",
        to: "2026-10-31",
        models: ["a"],
        kinds: ["trifecta"],
        limit: 2,
        group: "grade",
        filters: {},
      });
      const res1 = await collector.route(new Request("http://localhost/api/boatrace/research-query", { method: "POST", body }));
      expect(res1.status).toBe(200);
      const json1 = await res1.json() as { candidates: number; rows: { label: string; firstHalf: { count: number }; secondHalf: { count: number } }[] };
      expect(json1.candidates).toBe(31);
      expect(json1.rows[0].firstHalf.count).toBe(16);
      expect(json1.rows[0].secondHalf.count).toBe(15);
      expect(page).toHaveBeenCalledTimes(31);

      // 別インスタンス（再起動後）でも DB キャッシュが使われ、外部HTTP呼び出しは 0 回になる
      const page2 = vi.fn(async (url: string) => ({ html: gradeHtml, evidence: evidence(url) }));
      const collector2 = new BoatCollector(state, { page: page2 });
      const res2 = await collector2.route(new Request("http://localhost/api/boatrace/research-query", { method: "POST", body }));
      expect(res2.status).toBe(200);
      expect(page2).toHaveBeenCalledTimes(0);
    } finally {
      database.close();
    }
  });

  it("archiveとresearch-dayに全国・当地勝率とモーター2連率を投入し、無風・結果気象を補完する", async () => {
    const weatherHtml = `
      <div class="weather1">
        <div class="weather1_bodyUnit is-direction"><span class="weather1_bodyUnitLabelData">20.0℃</span></div>
        <div class="weather1_bodyUnit is-weather"><span class="weather1_bodyUnitLabelTitle">晴</span></div>
        <div class="weather1_bodyUnit is-wind"><span class="weather1_bodyUnitLabelData">無風</span></div>
        <div class="weather1_bodyUnit is-windDirection"><p class="weather1_bodyUnitImage is-wind1"></p></div>
        <div class="weather1_bodyUnit is-waterTemperature"><span class="weather1_bodyUnitLabelData">18.0℃</span></div>
        <div class="weather1_bodyUnit is-wave"><span class="weather1_bodyUnitLabelData">0cm</span></div>
      </div>`;
    const resultWithWeather = parseResult({
      html: `${payouts(["1-2-3/1,000"], [[1, 1], [2, 2], [3, 3], [4, 4]])}${weatherHtml}`,
      evidence: evidence(resultUrl),
    })!;
    expect(resultWithWeather.weather).toEqual({
      weather: "晴",
      temperatureC: 20,
      windSpeedM: 0,
      windDirection: 1,
      waterTemperatureC: 18,
      waveCm: 0,
    });

    const database = new DatabaseSync(":memory:");
    try {
      const sql = { exec: (query: string, ...bind: (string | number)[]) => {
        const statement = database.prepare(query);
        const read = query.trimStart().startsWith("SELECT");
        if (!read) statement.run(...bind);
        const rows = read ? statement.all(...bind) : [];
        return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() };
      } } as unknown as SqlStorage;
      const state = {
        storage: { sql, get: async () => undefined, put: async () => {} },
      } as unknown as DurableObjectState;
      const gradeHtml = '<table><tbody><tr><td class="is-G1b"></td><td><a href="/owpc/pc/race/raceindex?jcd=12">住之江</a></td></tr></tbody></table>';
      const collector = new BoatCollector(state, { page: async (url: string) => ({ html: gradeHtml, evidence: evidence(url) }) });
      await collector.route(new Request("http://localhost/api/boatrace/history"));
      const rec: BoatRecord = {
        ...race,
        result: resultWithWeather,
      };
      sql.exec("INSERT INTO boat_races VALUES (?, ?, ?, ?, 0, 0)", race.id, date, JSON.stringify(rec), Date.parse(cutoff));
      sql.exec(
        "INSERT INTO boat_official_observations VALUES (?, 'racelist', 'pre-cutoff', 100, ?)",
        race.id,
        JSON.stringify({
          raceId: race.id,
          kind: "racelist",
          phase: "pre-cutoff",
          cutoff,
          evidence: evidence(officialUrl("racelist", date, "12", 1), freezeTime.toISOString()),
          complete: true,
          entries: [1, 2, 3, 4, 5, 6].map((boat) => ({
            boat,
            racerId: `400${boat}`,
            name: `選手${boat}`,
            grade: "A1",
            flyingCount: 0,
            lateCount: 0,
            avgSt: 0.15,
            nationalWinRate: 7.0 - boat * 0.2,
            national2Rate: 50,
            national3Rate: 65,
            localWinRate: 6.8 - boat * 0.2,
            local2Rate: 48,
            local3Rate: 62,
            motorNo: 10 + boat,
            motor2Rate: 42.5 - boat,
            motor3Rate: 58,
            boatNo: 20 + boat,
            boat2Rate: 35,
            boat3Rate: 50,
          })),
        }),
      );
      sql.exec(
        "INSERT INTO boat_official_observations VALUES (?, 'beforeinfo', 'post-cutoff', 6, ?)",
        race.id,
        JSON.stringify({
          raceId: race.id,
          kind: "beforeinfo",
          phase: "post-cutoff",
          cutoff,
          evidence: evidence(officialUrl("beforeinfo", date, "12", 1), `${date}T12:10:00+09:00`),
          complete: true,
          entries: [1, 2, 3, 4, 5, 6].map((boat) => ({ boat, course: boat, st: ".12", flying: false })),
          times: { 1: 6.71, 2: 6.72, 3: 6.73, 4: 6.74, 5: 6.75, 6: 6.76 },
          weather: { weather: "曇り", temperatureC: 19, windSpeedM: 2, windDirection: 3, waterTemperatureC: 17, waveCm: 1 },
        }),
      );

      const archiveRes = await collector.route(new Request(`http://localhost/api/boatrace/archive?date=${date}`));
      expect(archiveRes.status).toBe(200);
      const archiveBody = await archiveRes.json() as { records: BoatRecord[] };
      expect(archiveBody.records[0].entries[0]).toMatchObject({
        nationalWinRate: 6.8,
        localWinRate: 6.6,
        motor2Rate: 41.5,
      });
      expect(archiveBody.records[0].exhibition?.weather).toMatchObject({ weather: "曇り", windSpeedM: 2, waveCm: 1 });

      const researchRes = await collector.route(new Request(`http://localhost/api/boatrace/research-day?date=${date}`));
      expect(researchRes.status).toBe(200);
      const researchBody = await researchRes.json() as { records: BoatRecord[] };
      expect(researchBody.records[0].entries[0]).toMatchObject({
        nationalWinRate: 6.8,
        localWinRate: 6.6,
        motor2Rate: 41.5,
      });
      // research-day の records.exhibition には post-cutoff beforeinfo を混入させない
      expect(researchBody.records[0].exhibition).toBeUndefined();

      const studioRes = await collector.route(new Request(`http://localhost/api/boatrace/research-day?date=${date}&view=studio`));
      expect(studioRes.status).toBe(200);
      const studioBody = await studioRes.json() as { races: { groups: { weather: string; wind: string; wave: string }; metrics: { wind: number | null; wave: number | null }; trifectaFull?: Record<string, number> }[] };
      // researchRaces の締切前気象には result.weather をリークさせない
      expect(studioBody.races[0].groups).toMatchObject({ weather: "未取得", wind: "未取得", wave: "未取得" });
      expect(studioBody.races[0].metrics).toMatchObject({ wind: null, wave: null });
      expect(studioBody.races[0].trifectaFull).toBeUndefined();
    } finally {
      database.close();
    }
  });

  it("research-day?view=studio は freeze.trifectaFull を露出する", async () => {
    const { researchRaces } = await import("../packages/shared/src/boatrace-research-explorer");
    const date = "2026-12-20";
    const cutoff = `${date}T15:00:00+09:00`;
    const sampleTrifectaFull: Record<string, number> = { "1-2-3": 5.4, "2-1-3": 14.2, "6-5-4": 654 };
    const race: BoatRecord = {
      id: `${date}-12-1`,
      date,
      venue: "12",
      venueName: "住之江",
      number: 1,
      cutoff,
      program: { url: officialUrl("raceindex", date, "12", 1), fetchedAt: `${date}T09:00:00+09:00` },
      entries: [1, 2, 3, 4, 5, 6].map((boat) => ({ boat, name: `選手${boat}`, grade_original: "A1" })),
      freeze: {
        version: "trifecta-two-v1",
        frozenAt: `${date}T14:58:00+09:00`,
        cutoff,
        program: { url: officialUrl("raceindex", date, "12", 1), fetchedAt: `${date}T09:00:00+09:00` },
        stakePerTicket: 100,
        entries: [1, 2, 3, 4, 5, 6].map((boat) => ({
          boat, name: `選手${boat}`, grade_original: "A1", grade_adjusted: "A1",
          exhibitionF: false, exhibitionST: ".15", exhibitionCourse: boat, exhibitionSeconds: 6.7 + boat * 0.01,
        })),
        evidence: {
          exacta: { url: officialUrl("odds2tf", date, "12", 1), fetchedAt: `${date}T14:58:00+09:00` },
          trifecta: { url: officialUrl("odds3t", date, "12", 1), fetchedAt: `${date}T14:58:00+09:00` },
          exhibition: null,
        },
        updatedAt: { exacta: `${date}T14:57:00+09:00`, trifecta: `${date}T14:57:00+09:00` },
        exacta: [{ combination: "1-2", odds: 2.5 }],
        plans: {
          adjusted: { second: 2, candidates: [{ combination: "1-2-3", odds: 5.4 }], tickets: [{ combination: "1-2-3", odds: 5.4 }] },
          control: { second: 2, candidates: [{ combination: "1-2-3", odds: 5.4 }], tickets: [{ combination: "1-2-3", odds: 5.4 }] },
        },
        trifectaFull: sampleTrifectaFull,
      },
    };
    const [out] = researchRaces([{ date, records: [race], shadowPredictions: [], grades: { "12": "一般" }, observations: [] }]);
    expect(out.trifectaFull).toEqual(sampleTrifectaFull);
  });
});
