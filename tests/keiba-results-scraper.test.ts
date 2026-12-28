import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  fetchNarOfficialResultDocument,
  parseNarDebaTable,
  parseNarRaceList,
  parseNarRaceMarkRunners,
  parseNarVenues,
  saveNarAllResults,
  scrapeAllNarResultsForDate,
} from "../scripts/keiba-results-scraper";

const topHtml = `
  <a href="/KeibaWeb/TodayRaceInfo/RaceList?k_raceDate=2026%2F11%2F24&amp;k_babaCode=11">水沢</a>
  <a href="/KeibaWeb/TodayRaceInfo/RaceList?k_raceDate=2026%2F11%2F24&amp;k_babaCode=24">名古屋</a>
  <a href="/KeibaWeb/TodayRaceInfo/RaceList?k_raceDate=2026%2F11%2F23&amp;k_babaCode=20">大井</a>
`;

const raceListHtml = `
<table>
  <tr class="data">
    <td>1R</td><td>11:40</td><td></td><td>C2</td>
    <td><a href="/KeibaWeb/TodayRaceInfo/DebaTable?k_raceDate=2026%2F11%2F24&amp;k_babaCode=11&amp;k_raceNo=1">テスト1R</a></td>
    <td>ダート1300m</td><td>晴</td><td>良</td><td>10</td>
    <td><a href="/KeibaWeb/TodayRaceInfo/RaceMarkTable?k_raceDate=2026%2F11%2F24&amp;k_babaCode=11&amp;k_raceNo=1">成績</a></td>
  </tr>
  <tr class="data">
    <td>2R</td><td>12:15</td><td></td><td>C2</td>
    <td><a href="/KeibaWeb/TodayRaceInfo/DebaTable?k_raceDate=2026%2F11%2F24&amp;k_babaCode=11&amp;k_raceNo=2">テスト2R</a></td>
    <td>ダート1400m</td><td>晴</td><td>良</td><td>10</td>
    <td>発売中</td>
  </tr>
</table>
`;

const markHtml = `
<table>
  <tr class="tBorder">
    <td class="a">1</td><td>1</td><td class="c">3</td>
    <td><a href="/HorseMarkInfo?id=1">サンプルワン</a></td><td>牡3</td>
    <td><a href="/RiderMarkInfo?id=1">騎手A</a></td><td>56.0</td><td>1:23.4</td>
    <td></td><td>39.0</td><td>1</td><td>1.8</td>
  </tr>
  <tr class="tBorder">
    <td class="a">2</td><td>2</td><td class="c">5</td>
    <td><a href="/HorseMarkInfo?id=2">サンプルツー</a></td><td>牝3</td>
    <td><a href="/RiderMarkInfo?id=2">騎手B</a></td><td>54.0</td><td>1:23.9</td>
    <td></td><td>39.5</td><td>2</td><td>4.5</td>
  </tr>
</table>
<table>
  <tr><td class="title">単勝</td><td class="a">3</td><td class="refundMoney">180円</td></tr>
  <tr><td class="title">馬複</td><td class="a">3 - 5</td><td class="refundMoney">420円</td></tr>
</table>
`;

describe("NAR全レース結果スクレイパー", () => {
  it("開催一覧・レース一覧・出走馬成績をパースする", () => {
    const venues = parseNarVenues(topHtml, "2026-11-24");
    expect(venues).toEqual([
      { babaCode: "11", dateSlash: "2026/11/24", dateIso: "2026-11-24", trackName: "水沢" },
      { babaCode: "24", dateSlash: "2026/11/24", dateIso: "2026-11-24", trackName: "名古屋" },
    ]);

    const races = parseNarRaceList(raceListHtml, "11", "2026-11-24");
    expect(races).toHaveLength(2);
    expect(races[0]).toMatchObject({
      race_no: 1,
      race_name: "テスト1R",
      race_class: "C2",
      scheduled_start_at_jst: "2026-11-24T11:40:00+09:00",
      weather: "晴",
      going: "良",
      field_size: 10,
      has_result: true,
    });
    expect(races[1].has_result).toBe(false);

    const runners = parseNarRaceMarkRunners(markHtml);
    expect(runners).toHaveLength(2);
    expect(runners[0]).toMatchObject({
      position: "1",
      bracket: 1,
      horse_number: 3,
      horse_name: "サンプルワン",
      jockey: "騎手A",
      weight_kg: 56,
      time: "1:23.4",
      popularity: 1,
      win_odds: 1.8,
    });
  });

  it("全レースの結果を取得し、購入買い目を紐付けて保存する", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "turflab-keiba-"));
    try {
      const plansDir = path.join(tmp, "plans", "2026-11-24");
      await mkdir(plansDir, { recursive: true });
      await writeFile(path.join(plansDir, "11-1-hit.json"), JSON.stringify({
        track: "水沢",
        race_number: 1,
        plan_type: "hit",
        tickets: [{ ticket_type: "wide", selections: [3, 5], stake_yen: 200 }],
      }));

      const fakeFetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("TodayRaceInfoTop")) return new Response(topHtml, { status: 200 });
        if (url.includes("RaceList") && url.includes("k_babaCode=11")) return new Response(raceListHtml, { status: 200 });
        if (url.includes("RaceList")) return new Response("<table></table>", { status: 200 });
        if (url.includes("RaceMarkTable")) return new Response(markHtml, { status: 200 });
        return new Response("", { status: 404 });
      }) as typeof fetch;

      const doc = await fetchNarOfficialResultDocument("race-1", "11", "2026-11-24", 1, [3, 5], fakeFetch);
      expect(doc).toMatchObject({
        bridge_version: "1",
        race_date_jst: "2026-11-24",
        result: { finish_order_json: [[3], [5]] },
      });

      const archive = await scrapeAllNarResultsForDate("2026-11-24", {
        fetchFn: fakeFetch,
        exchangeDir: tmp,
        delayMs: 0,
      });
      expect(archive.races).toHaveLength(2);
      expect(archive.races[0].official_result?.finish_order_json).toEqual([[3], [5]]);
      expect(archive.races[0].bought_bets).toEqual([
        { lane: "hit", ticket_type: "wide", selections: [3, 5], stake_yen: 200 },
      ]);
      expect(archive.races[1].official_result).toBeNull();

      const saved = await saveNarAllResults(tmp, "2026-11-24", archive);
      expect(saved).toContain("nar-all-results-v1.json");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("実HTMLの16列RaceMarkTableとDebaTableをパースできる", () => {
    const fullMarkHtml = `
    <table>
      <tr class="tBorder">
        <td class="a">1</td><td>5</td><td class="c">5</td>
        <td><a href="/HorseMarkInfo?id=1">クァンタムリープ</a></td><td>兵庫</td><td>牡 9</td><td>57.0</td>
        <td><a href="/RiderMarkInfo?id=1">吉村智 （兵庫）</a></td><td>高馬元</td><td>490(-8)</td>
        <td>1:35.6</td><td></td><td>42.6</td><td>3-4-3-3</td><td>1</td><td>3.5</td>
      </tr>
    </table>`;
    const runners = parseNarRaceMarkRunners(fullMarkHtml);
    expect(runners).toHaveLength(1);
    expect(runners[0]).toMatchObject({
      position: "1",
      bracket: 5,
      horse_number: 5,
      horse_name: "クァンタムリープ",
      sex: "牡",
      age: 9,
      weight_kg: 57,
      jockey: "吉村智",
      trainer: "高馬元",
      body_weight_kg: 490,
      body_weight_change_kg: -8,
      time: "1:35.6",
      last3f: 42.6,
      corners: "3-4-3-3",
      popularity: 1,
      win_odds: 3.5,
    });

    const debaHtml = `
    <div class="raceTitle">
      <h3>Ｃ３三３歳以上</h3>
      <div>ダート 1400ｍ（右） 天候：晴 馬場：稍重</div>
    </div>
    <table>
      <tr class="tBorder">
        <td>1</td><td>1</td><td>ミライチケット</td><td>田野豊（兵庫）</td><td>33.5 (7人気)</td>
        <td>全 0- 1- 0- 14 場 0- 1- 0- 6 距 0- 1- 0- 5 1:33.4</td>
        <td>9 26.12.03 良 12頭 園田 右1230 10番</td>
      </tr>
      <tr><td>牝3</td><td>55.0</td><td>前走レース</td></tr>
      <tr><td>リオンディーズ</td><td>松平幸（兵庫）</td><td>449 (0)</td></tr>
      <tr><td>血統</td><td>牧場</td><td>1:23.4 7-8-10-10 41.5</td></tr>
    </table>`;
    const deba = parseNarDebaTable(debaHtml);
    expect(deba.surface).toBe("ダート");
    expect(deba.distance_m).toBe(1400);
    expect(deba.turn).toBe("右");
    expect(deba.weather).toBe("晴");
    expect(deba.going).toBe("稍重");
    expect(deba.horses).toHaveLength(1);
    expect(deba.horses[0]).toMatchObject({
      draw_number: 1,
      horse_number: 1,
      horse_name: "ミライチケット",
      jockey: "田野豊",
      win_odds: 33.5,
      popularity: 7,
      sex: "牝",
      age: 3,
      weight_kg: 55,
      trainer: "松平幸",
      body_weight_kg: 449,
      body_weight_change_kg: 0,
      total_record: "0-1-0-14",
      track_record: "0-1-0-6",
      distance_record: "0-1-0-5",
      best_time: "1:33.4",
    });
    expect(deba.horses[0].prior_runs).toHaveLength(1);
    expect(deba.horses[0].prior_runs[0]).toMatchObject({
      date: "2026-12-03",
      track: "園田",
      distanceM: 1230,
      fieldSize: 12,
      finish: 9,
      corners: [7, 8, 10, 10],
      last3f: 41.5,
    });
  });

  it("同じ枠の2頭目（枠番のマスがない行）も読み、斤量とJRAの過去走を取り違えない", () => {
    const horse = (draw: string, number: number, name: string, weight: string, run: string) => `
      <tr class="tBorder">${draw}
        <td rowspan="5" class="horseNum">${number}</td>
        <td colspan="3"><a class="horseName">${name}</a></td>
        <td colspan="1"><a class="jockeyName">騎手${name}<span class="jockeyarea">（笠松）</span></a></td>
        <td class="odds_weight" rowspan="2"><span>6.4</span><br>(2人気)</td>
        <td rowspan="5" class="result rBorder"><table class="arrival noBorder"><tr><td>全 1-2-3-4</td></tr></table></td>
        <td><div class="raceInfo"><span class="pastRank">1</span> ${run}</div></td>
      </tr>
      <tr><td class="noBorder"><span>牡7</span></td><td class="noBorder">鹿毛</td><td>03.25生</td><td>${weight}</td><td>前走</td></tr>
      <tr><td colspan="3">父</td><td colspan="1"><a>調教師${name}（笠松）</a></td><td rowspan="2" class="odds_weight"></td><td>1人 528</td></tr>
      <tr><td colspan="3">母</td><td colspan="1">馬主</td><td>1:45.3 8-8-6-4 39.8</td></tr>
      <tr><td colspan="3">（母の父）</td><td colspan="1">牧場</td><td class="info"></td><td>0.0 相手馬</td></tr>`;
    const nar = "26.12.03 稍重 10頭<br>笠松 右1580 9番";
    const deba = parseNarDebaTable(`<table>
      ${horse('<td rowspan="5" class="courseNum course_06">6</td>', 6, "馬A", "57.0 3-1-0-5", nar)}
      ${horse('<td rowspan="10" class="courseNum course_07">7</td>', 7, "馬B", "▲53.0 0-0-0-1", nar)}
      ${horse("", 8, "馬C", "◇ 55.0 1-0-0-0", "26.07.05 良 16頭<br>Ｊ中京 芝左1600 3番")}
      ${horse('<td rowspan="5" class="courseNum course_08">8</td>', 9, "馬D", "56.5", "26.11.20 良 12頭<br>大井ナ 右1200 5番")}
    </table>`);
    expect(deba.horses.map((h) => [h.draw_number, h.horse_number, h.horse_name, h.weight_kg])).toEqual([
      [6, 6, "馬A", 57], [7, 7, "馬B", 53], [7, 8, "馬C", 55], [8, 9, "馬D", 56.5],
    ]);
    expect(deba.horses[2]).toMatchObject({
      jockey: "騎手馬C", trainer: "調教師馬C", win_odds: 6.4, popularity: 2, total_record: "1-2-3-4",
    });
    expect(deba.horses[1].prior_runs[0]).toMatchObject({
      track: "笠松", surface: "ダート", distanceM: 1580, fieldSize: 10, finish: 1, corners: [8, 8, 6, 4], last3f: 39.8,
    });
    expect(deba.horses[2].prior_runs[0]).toMatchObject({ track: "中京", surface: "芝", distanceM: 1600, fieldSize: 16 });
    expect(deba.horses[3].prior_runs[0]).toMatchObject({ track: "大井", surface: "ダート", distanceM: 1200 });
  });
});
