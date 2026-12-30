import { load } from "cheerio/slim";
import {
  BOATS, GRADES, BoatDataMissing, hasWeatherData, type BoatOdds, type BoatRace, type BoatResult,
  type BoatWeather, type Evidence, type Exhibition, type Grade,
} from "../../../packages/shared/src/boatrace";

const ROOT = "https://www.boatrace.jp/owpc/pc/race/";
type PageName = "index" | "raceindex" | "racelist" | "odds2tf" | "odds3t" | "odds3f" | "beforeinfo" | "raceresult";
type Page = { html: string; evidence: Evidence };

export interface RacelistEntry {
  boat: number;
  racerId: string | null;
  name: string;
  grade: Grade | null;
  flyingCount: number | null;
  lateCount: number | null;
  avgSt: number | null;
  nationalWinRate: number | null;
  national2Rate: number | null;
  national3Rate: number | null;
  localWinRate: number | null;
  local2Rate: number | null;
  local3Rate: number | null;
  motorNo: number | null;
  motor2Rate: number | null;
  motor3Rate: number | null;
  boatNo: number | null;
  boat2Rate: number | null;
  boat3Rate: number | null;
}

export type BeforeInfoWeather = BoatWeather;

export interface BeforeInfoDetails {
  entries: Exhibition[];
  times: Partial<Record<number, number>>;
  tilts: Partial<Record<number, number>>;
  weights: Partial<Record<number, number>>;
  adjustedWeights: Partial<Record<number, number>>;
  weather?: BeforeInfoWeather;
}

export function officialUrl(page: PageName, date: string, venue?: string, race?: number) {
  const query = new URLSearchParams({ hd: date.replaceAll("-", "") });
  if (venue) query.set("jcd", venue);
  if (race) query.set("rno", String(race));
  return ROOT + page + "?" + query;
}

export function japanDate(time = Date.now()) {
  return new Date(time + 9 * 60 * 60_000).toISOString().slice(0, 10);
}

const text = (value: string) => value.normalize("NFKC").trim().replace(/\s+/g, " ");
const clock = (date: string, value: string) => {
  const match = value.match(/(?:^|\D)([01]?\d|2[0-3]):([0-5]\d)(?!\d)/);
  return match ? `${date}T${match[1].padStart(2, "0")}:${match[2]}:00+09:00` : null;
};
const isBoat = (n: number) => BOATS.some((boat) => n === boat);

export function parseMeetingGrades(page: Page): Record<string, string> {
  const $ = load(page.html);
  const grades: Record<string, string> = {};
  for (const body of $("tbody").toArray()) {
    const href = $(body).find('a[href*="/race/raceindex?"]').first().attr("href");
    if (!href) continue;
    const code = new URL(href, ROOT).searchParams.get("jcd");
    const grade = $(body).children("tr").first().children("td").toArray()
      .flatMap(cell => ($(cell).attr("class") ?? "").split(/\s+/))
      .map(name => /^is-(SG|G[123]|ippan)[ab]?$/i.exec(name)?.[1])
      .find(Boolean);
    if (code && /^\d{2}$/.test(code) && grade) grades[code] = grade.toLowerCase() === "ippan" ? "一般" : grade.toUpperCase();
  }
  return grades;
}
const pageUrl = (page: Page) => new URL(page.evidence.url);
const dateOf = (page: Page) => pageUrl(page).searchParams.get("hd")?.replace(
  /^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3",
) ?? "";

export function parseVenues(page: Page) {
  const $ = load(page.html);
  const venues = new Map<string, string>();
  $("tbody tr").each((_, row) => {
    const href = $(row).find('a[href^="/owpc/pc/race/raceindex?"]').first().attr("href");
    const image = $(row).find('img[src*="/text_place1_"]').first().attr("alt");
    if (!href || !image) return;
    const query = new URL(href, ROOT).searchParams;
    const venue = query.get("jcd");
    if (query.get("hd") === pageUrl(page).searchParams.get("hd") && venue && /^(0[1-9]|1\d|2[0-4])$/.test(venue))
      venues.set(venue, text(image));
  });
  if (!venues.size) throw new BoatDataMissing("公式開催一覧を確認できません");
  return [...venues].map(([code, name]) => ({ code, name }));
}

export function parseProgram(page: Page, venueName: string): BoatRace[] {
  const $ = load(page.html);
  const date = dateOf(page);
  const venue = pageUrl(page).searchParams.get("jcd") ?? "";
  const races: BoatRace[] = [];
  $("tbody tr").each((_, row) => {
    const cells = $(row).children("td");
    const href = cells.eq(0).find('a[href^="/owpc/pc/race/racelist?"]').attr("href");
    if (!href) return;
    const query = new URL(href, ROOT).searchParams;
    const number = Number(query.get("rno"));
    const cutoff = clock(date, text(cells.eq(1).text()));
    if (!Number.isInteger(number) || number < 1 || number > 12 || query.get("jcd") !== venue ||
      query.get("hd") !== date.replaceAll("-", "")) return;
    const entries = BOATS.map((boat) => {
      const cell = cells.eq(boat + 2);
      const grade = text(cell.find(".is-fs12").last().text()) as Grade;
      return { boat, name: text(cell.find("a").first().text()), grade_original: GRADES.includes(grade) ? grade : null };
    });
    races.push({ id: `${date}-${venue}-${number}`, date, venue, venueName, number, cutoff, entries, program: page.evidence });
  });
  if (!races.length) throw new BoatDataMissing(`${venueName}の開催番組を確認できません`);
  return races;
}

export function parseOdds(page: Page, kind: "exacta" | "trifecta"): BoatOdds {
  const $ = load(page.html);
  const { phase, cutoff, updatedAt } = parseOddsStatus(page);
  const prices: Record<string, number> = {};
  // The first column group is first-place boat 1. Triple rows carry the second
  // boat in a rowspan, and every group has its own third-boat and price cells.
  const table = $("table").filter((_, el) => $(el).find("td.oddsPoint").length > 0).first();
  const firstHeader = table.find("thead th").first();
  const width = kind === "exacta" ? 2 : 3;
  let second = 0;
  if (text(firstHeader.text()) === "1") table.find("tbody tr").each((_, row) => {
    const cells = $(row).children("td");
    let offset = 0;
    if (kind === "trifecta") {
      if (cells.length === width * 6 && cells.eq(0).attr("rowspan") === "4") {
        second = Number(text(cells.eq(0).text()));
        offset = 1;
      } else if (cells.length !== (width - 1) * 6) return;
    } else if (cells.length !== width * 6) return;
    const boat = Number(text(cells.eq(offset).text()));
    const price = cells.eq(offset + 1);
    const raw = text(price.text());
    if (!price.hasClass("oddsPoint") || !/^\d+(?:,\d{3})*(?:\.\d+)?$/.test(raw) ||
      !isBoat(boat) || boat === 1 || (kind === "trifecta" && (!isBoat(second) || second === 1 || boat === second))) return;
    const key = kind === "exacta" ? `1-${boat}` : `1-${second}-${boat}`;
    prices[key] = Number(raw.replaceAll(",", ""));
  });
  return { phase, cutoff, updatedAt, evidence: page.evidence, prices };
}

/** 1行目のヘッダーから艇番だけを左から読む。実ページでは艇番の隣に選手名のセルが並ぶ。 */
function boatHeaders($: ReturnType<typeof load>, table: ReturnType<ReturnType<typeof load>>) {
  return table.find("thead tr").first().find("th").toArray()
    .map((el) => text($(el).text())).filter((value) => /^[1-6]$/.test(value)).map(Number);
}

/**
 * 3連単全120通りのオッズを取得する。公式テーブルは1着艇ごとに6列並ぶ構造。
 * 取得できない買い目（欠場・艇番重複など）はキー不在。欠損はキー不在として扱う。
 */
export function parseTrifectaFull(page: Page): Partial<Record<string, number>> {
  const $ = load(page.html);
  const prices: Partial<Record<string, number>> = {};
  const table = $("table").filter((_, el) => $(el).find("td.oddsPoint").length > 0).first();
  if (!table.length) return prices;

  const headers = boatHeaders($, table);
  const colCount = headers.length;
  if (colCount < 1 || colCount > 6 || headers[0] !== 1 || headers.some((b) => !isBoat(b))) return prices;

  // 各列の「現在の2着艇」を追跡
  const seconds = new Array<number>(colCount).fill(0);

  table.find("tbody tr").each((_, row) => {
    const cells = $(row).children("td");
    const len = cells.length;
    // 新しい2着艇の行: 3セル × colCount、継続行: 2セル × colCount
    const step = len === 3 * colCount ? 3 : len === 2 * colCount ? 2 : 0;
    if (!step) return;

    for (let col = 0; col < colCount; col++) {
      const base = col * step;
      if (step === 3) {
        const secondCell = cells.eq(base);
        if (secondCell.attr("rowspan") === "4") {
          seconds[col] = Number(text(secondCell.text()));
        }
      }
      const offset = step === 3 ? 1 : 0;
      const first = headers[col];
      const second = seconds[col];
      const third = Number(text(cells.eq(base + offset).text()));
      const priceCell = cells.eq(base + offset + 1);
      const raw = text(priceCell.text());
      if (!priceCell.hasClass("oddsPoint") || !/^\d+(?:,\d{3})*(?:\.\d+)?$/.test(raw)) continue;
      if (!isBoat(first) || !isBoat(second) || !isBoat(third)) continue;
      if (first === second || first === third || second === third) continue;
      prices[`${first}-${second}-${third}`] = Number(raw.replaceAll(",", ""));
    }
  });

  return prices;
}

/**
 * 3連複全20通りのオッズを取得する。3連単と同じ段組で、組番は昇順（例 "1-2-3"）。
 * 使わないマスは空欄（is-disabled）。取得できない組番はキー不在。
 */
export function parseTrioFull(page: Page): Partial<Record<string, number>> {
  const $ = load(page.html);
  const prices: Partial<Record<string, number>> = {};
  const table = $("table").filter((_, el) => $(el).find("td.oddsPoint").length > 0).first();
  if (!table.length) return prices;
  const headers = boatHeaders($, table);
  if (headers.join() !== BOATS.join()) return prices;
  const seconds = new Array<number>(6).fill(0);
  table.find("tbody tr").each((_, row) => {
    const cells = $(row).children("td");
    const step = cells.length === 18 ? 3 : cells.length === 12 ? 2 : 0;
    if (!step) return;
    for (let col = 0; col < 6; col++) {
      const base = col * step;
      if (step === 3) seconds[col] = Number(text(cells.eq(base).text()));
      const third = Number(text(cells.eq(base + step - 2).text()));
      const priceCell = cells.eq(base + step - 1);
      const raw = text(priceCell.text());
      if (!priceCell.hasClass("oddsPoint") || !/^\d+(?:,\d{3})*(?:\.\d+)?$/.test(raw)) continue;
      if (!isBoat(seconds[col]) || !isBoat(third) || headers[col] >= seconds[col] || seconds[col] >= third) continue;
      prices[`${headers[col]}-${seconds[col]}-${third}`] = Number(raw.replaceAll(",", ""));
    }
  });
  return prices;
}

/** オッズページの状態。open=発売中（更新時刻あり）、closed=締切時オッズ。 */
export function parseOddsStatus(page: Page): Pick<BoatOdds, "phase" | "cutoff" | "updatedAt"> {
  const $ = load(page.html);
  const update = text($(".tab4_refreshText").text());
  const updatedAt = /オッズ更新時間/.test(update) ? clock(dateOf(page), update) : null;
  const phase = /締切時オッズ/.test(text($(".tab4_time").text())) ? "closed" : updatedAt ? "open" : "missing";
  return { phase, cutoff: pageCutoff($, page), updatedAt };
}

export function parseExhibition(page: Page): Exhibition[] {
  const $ = load(page.html);
  const entries: Exhibition[] = [];
  $(".table1_boatImage1").each((index, row) => {
    const boat = Number(text($(row).find(".table1_boatImage1Number").text()));
    const st = text($(row).find(".table1_boatImage1Time").text()).split(" ")[0];
    if (isBoat(boat) && index < 6 && !entries.some((entry) => entry.boat === boat)) {
      const flying = /^F\./i.test(st) ? true : /^(?:L?\.|0\.)\d+$/.test(st) ? false : null;
      entries.push({ boat, course: index + 1, st, flying });
    }
  });
  return entries;
}

export function parseExhibitionTimes(page: Page): Partial<Record<number, number>> {
  const $ = load(page.html);
  const th = $("th").filter((_, el) => $(el).text().normalize("NFKC").replace(/\s+/g, "") === "展示タイム").first();
  const column = th.index();
  const times: Partial<Record<number, number>> = {};
  th.closest("table").children("tbody").each((_, body) => {
    const cells = $(body).find("tr").first().children("td");
    const boat = Number(text(cells.eq(0).text()));
    const raw = text(cells.eq(column).text());
    if (isBoat(boat) && /^\d+\.\d{2}$/.test(raw) && Number(raw) > 0) times[boat] = Number(raw);
  });
  return times;
}

const numOrNull = (raw: string): number | null => {
  const cleaned = raw.trim();
  if (!cleaned || /^[-―]+$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
};

export function parseRacelist(page: Page): RacelistEntry[] {
  const $ = load(page.html);
  const entries: RacelistEntry[] = [];
  $(".table1 table tbody").each((_, body) => {
    const cells = $(body).find("tr").first().children("td");
    if (cells.length < 8) return;
    const boat = Number(text(cells.eq(0).text()));
    if (!isBoat(boat) || entries.some((entry) => entry.boat === boat)) return;
    const profileCell = cells.eq(2);
    const profileText = text(profileCell.text());
    const idGrade = profileText.match(/^(\d{4})\s*\/\s*(A1|A2|B1|B2)\b/);
    const name = text(profileCell.find("a").first().text()) || profileText;
    const grade = (idGrade?.[2] ?? text(profileCell.find(".is-fs12").last().text())) as Grade;
    const stTokens = text(cells.eq(3).text()).split(" ").filter(Boolean);
    const fMatch = stTokens.find((t) => /^F\d+$/.test(t));
    const lMatch = stTokens.find((t) => /^L\d+$/.test(t));
    const stVal = stTokens.find((t) => /^(?:0)?\.\d+$/.test(t));
    const values = (column: number) => {
      // BR tags, including adjacent tags, separate three positional values.
      const content = cells.eq(column).clone();
      content.find("br").replaceWith("|");
      const raw = text(content.text());
      return raw.includes("|") ? raw.split("|").map((part) => part.trim()) : raw.split(" ");
    };
    const nat = values(4);
    const loc = values(5);
    const mot = values(6);
    const boa = values(7);
    entries.push({
      boat,
      racerId: idGrade?.[1] ?? null,
      name,
      grade: GRADES.includes(grade) ? grade : null,
      flyingCount: fMatch ? Number(fMatch.slice(1)) : null,
      lateCount: lMatch ? Number(lMatch.slice(1)) : null,
      avgSt: stVal ? numOrNull(stVal) : null,
      nationalWinRate: nat[0] ? numOrNull(nat[0]) : null,
      national2Rate: nat[1] ? numOrNull(nat[1]) : null,
      national3Rate: nat[2] ? numOrNull(nat[2]) : null,
      localWinRate: loc[0] ? numOrNull(loc[0]) : null,
      local2Rate: loc[1] ? numOrNull(loc[1]) : null,
      local3Rate: loc[2] ? numOrNull(loc[2]) : null,
      motorNo: mot[0] && /^\d+$/.test(mot[0]) ? Number(mot[0]) : null,
      motor2Rate: mot[1] ? numOrNull(mot[1]) : null,
      motor3Rate: mot[2] ? numOrNull(mot[2]) : null,
      boatNo: boa[0] && /^\d+$/.test(boa[0]) ? Number(boa[0]) : null,
      boat2Rate: boa[1] ? numOrNull(boa[1]) : null,
      boat3Rate: boa[2] ? numOrNull(boa[2]) : null,
    });
  });
  return entries.sort((a, b) => a.boat - b.boat);
}

export function parseBeforeInfoWeather(page: Page): BeforeInfoWeather {
  const $ = load(page.html);
  const wRoot = $(".weather1");
  const parseUnitNum = (selector: string, suffixRe: RegExp): number | null => {
    const raw = text(wRoot.find(`${selector} .weather1_bodyUnitLabelData`).first().text()).replace(suffixRe, "");
    return numOrNull(raw);
  };
  const weatherText = text(wRoot.find(".is-weather .weather1_bodyUnitLabelTitle").first().text()) || null;
  const windDirClass = wRoot.find(".is-windDirection .weather1_bodyUnitImage").first().attr("class") ?? "";
  const windDirMatch = windDirClass.match(/\bis-wind(\d+)\b/);
  const windDirection = windDirMatch ? Number(windDirMatch[1]) : null;
  const windRaw = text(wRoot.find(".is-wind .weather1_bodyUnitLabelData").first().text()).replace(/m$/i, "");
  const windSpeedM = windRaw === "無風" ? 0 : numOrNull(windRaw);
  return {
    weather: weatherText,
    temperatureC: parseUnitNum(".is-direction", /(?:℃|°C)$/i),
    windSpeedM,
    windDirection: windDirection !== null && Number.isFinite(windDirection) ? windDirection : null,
    waterTemperatureC: parseUnitNum(".is-waterTemperature", /(?:℃|°C)$/i),
    waveCm: parseUnitNum(".is-wave", /cm$/i),
  };
}

export function parseKimarite(page: Page): string | null {
  const $ = load(page.html);
  const th = $("th").filter((_, el) => text($(el).text()) === "決まり手").first();
  if (!th.length) return null;
  const val = text(th.closest("table").find("tbody td").first().text());
  return val && !/^[-―]+$/.test(val) ? val : null;
}

export function parseBeforeInfoDetails(page: Page): BeforeInfoDetails {
  const $ = load(page.html);
  const th = $("th").filter((_, el) => $(el).text().normalize("NFKC").replace(/\s+/g, "") === "展示タイム").first();
  const table = th.closest("table");
  const headers = table.find("thead th").toArray().map((el) => $(el).text().normalize("NFKC").replace(/\s+/g, ""));
  const col = (label: string) => headers.indexOf(label);
  const timeCol = col("展示タイム");
  const tiltCol = col("チルト");
  const weightCol = col("体重");
  const adjCol = col("調整重量");
  const times: Partial<Record<number, number>> = {};
  const tilts: Partial<Record<number, number>> = {};
  const weights: Partial<Record<number, number>> = {};
  const adjustedWeights: Partial<Record<number, number>> = {};
  table.children("tbody").each((_, body) => {
    const cells = $(body).find("tr").first().children("td");
    const boat = Number(text(cells.eq(0).text()));
    if (!isBoat(boat)) return;
    if (timeCol >= 0) {
      const raw = text(cells.eq(timeCol).text());
      if (/^\d+\.\d{2}$/.test(raw) && Number(raw) > 0) times[boat] = Number(raw);
    }
    if (tiltCol >= 0) {
      const val = numOrNull(text(cells.eq(tiltCol).text()));
      if (val !== null) tilts[boat] = val;
    }
    if (weightCol >= 0) {
      const raw = text(cells.eq(weightCol).text()).replace(/kg$/i, "");
      const val = numOrNull(raw);
      if (val !== null) weights[boat] = val;
    }
    if (adjCol >= 0) {
      const val = numOrNull(text(cells.eq(adjCol).text()));
      if (val !== null) adjustedWeights[boat] = val;
    }
  });
  return { entries: parseExhibition(page), times, tilts, weights, adjustedWeights, weather: parseBeforeInfoWeather(page) };
}

/** Race pages publish the venue-wide deadline row above the active tab. */
export function parsePageCutoff(page: Page) {
  return pageCutoff(load(page.html), page);
}

function pageCutoff($: ReturnType<typeof load>, page: Page) {
  const race = Number(pageUrl(page).searchParams.get("rno"));
  if (race < 1 || race > 12) return null;
  const header = $("td").filter((_, el) => text($(el).text()) === "締切予定時刻").first();
  return clock(dateOf(page), text(header.nextAll("td").eq(race - 1).text()));
}

export function parseResult(page: Page): BoatResult | null {
  const $ = load(page.html);
  const weather = parseBeforeInfoWeather(page);
  const base = {
    evidence: page.evidence,
    courses: parseExhibition(page),
    ...(hasWeatherData(weather) ? { weather } : {}),
  };
  const exactHeading = (label: string) => $("th").filter((_, el) => text($(el).text()) === label).first();
  const resultTable = exactHeading("勝式").closest("table");
  const triple = resultTable.find("tbody").filter((_, group) =>
    text($(group).find("tr").first().children("td").first().text()) === "3連単").first();
  const refundTable = exactHeading("返還").closest("table");
  const refundBoats = refundTable.find(".numberSet1_number").toArray()
    .map((node) => text($(node).text())).filter(Boolean).map(Number);
  const withdrawn = text($(".title12_title").text());
  const finishTable = exactHeading("着").closest("table");
  const finishes = finishTable.find("tbody tr").toArray().flatMap((row) => {
    const cells = $(row).children("td");
    const boat = Number(text(cells.eq(1).text()));
    return isBoat(boat) ? [{ boat, position: text(cells.eq(0).text()) }] : [];
  });
  if (/^(?:※\s*)?(?:レース中止|レースは中止[になりました。]*)[。.]?$/.test(withdrawn))
    return { ...base, status: "void", payouts: {}, refundBoats: [], finishes };
  if (!triple.length || !refundTable.length || refundBoats.some((boat) => !isBoat(boat))) return null;
  const refundLabel = text(refundTable.find("tbody").text());
  if (!refundBoats.length && !/^(?:なし|返還なし|[-―])?$/.test(refundLabel)) return null;
  const notes = text(exactHeading("備考").closest("table").find("tbody").text());
  if (!refundBoats.length && /返還艇あり/.test(notes)) return null;
  const payouts: Record<string, number> = {};
  const popularity: Record<string, number> = {};
  const hasPopularity = resultTable.find("thead th").toArray().some(node => text($(node).text()) === "人気");
  let special: number | undefined;
  const rows = triple.find("tr").toArray();
  for (const [index, row] of rows.entries()) {
    const cells = $(row).children("td");
    const combination = text(cells.eq(index === 0 ? 1 : 0).text()).replace(/\s+/g, "");
    const yen = text($(row).find(".is-payout1").text());
    if (!combination && !yen) continue;
    if (!/^¥(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(yen)) return null;
    const amount = Number(yen.slice(1).replaceAll(",", ""));
    if (!Number.isSafeInteger(amount) || amount <= 0) return null;
    if (index === 0 && rows.slice(1).every((item) => !text($(item).text()))) {
      if (combination === "不成立" && amount === 100)
        return { ...base, status: "void", payouts: {}, refundBoats, finishes };
      if (/^特(?:別払戻|払(?:い)?)$/.test(combination) && amount <= 100) {
        special = amount;
        break;
      }
    }
    if (!/^[1-6]-[1-6]-[1-6]$/.test(combination) || new Set(combination.split("-")).size !== 3 ||
      Object.hasOwn(payouts, combination) || combination.split("-").some((boat) => refundBoats.includes(Number(boat)))) return null;
    payouts[combination] = amount;
    if (hasPopularity) {
      const payoutCell = cells.filter((_, cell) => $(cell).find(".is-payout1").length > 0).first();
      const rankText = text(payoutCell.next("td").text()).normalize("NFKC");
      const rank = /^\d{1,3}$/.test(rankText) ? Number(rankText) : NaN;
      if (Number.isInteger(rank) && rank >= 1 && rank <= 120) popularity[combination] = rank;
    }
  }
  const top = finishes.filter((item) => /^[123]$/.test(item.position));
  const expected = top.flatMap((a) => top.flatMap((b) => top.flatMap((c) => {
    if (a.boat === b.boat || a.boat === c.boat || b.boat === c.boat) return [];
    const remaining = [...top];
    for (const entry of [a, b, c]) {
      if (remaining.some((item) => Number(item.position) < Number(entry.position))) return [];
      remaining.splice(remaining.indexOf(entry), 1);
    }
    return [`${a.boat}-${b.boat}-${c.boat}`];
  })));
  if (special && expected.length)
    return { ...base, status: "official", payouts, special: { per100: special, winning: expected }, refundBoats, finishes };
  if (!expected.length || expected.length !== Object.keys(payouts).length ||
    expected.some((key) => !Object.hasOwn(payouts, key))) return null;
  const researchPayouts: NonNullable<BoatResult["researchPayouts"]> = {};
  for (const [kind, label, separator] of [["exacta", "2連単", "-"], ["trio", "3連複", "="]] as const) {
    const targets = new Set(expected.map(key => {
      const boats = key.split("-");
      return kind === "exacta" ? boats.slice(0, 2).join("-") : boats.sort().join("-");
    }));
    const group = resultTable.find("tbody").filter((_, item) =>
      text($(item).find("tr").first().children("td").first().text()) === label).first();
    const lines: Record<string, number> = {};
    let valid = true;
    for (const [index, row] of group.find("tr").toArray().entries()) {
      const key = text($(row).children("td").eq(index === 0 ? 1 : 0).text()).replace(/\s+/g, "");
      const yen = text($(row).find(".is-payout1").text());
      if (!key && !yen) continue;
      const boats = key.split(separator);
      if (kind === "trio") boats.sort();
      const canonical = boats.join("-");
      const amount = /^¥(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(yen) ? Number(yen.slice(1).replaceAll(",", "")) : NaN;
      if (!targets.has(canonical) || Object.hasOwn(lines, canonical) || !Number.isSafeInteger(amount) || amount <= 0) {
        valid = false;
        break;
      }
      lines[canonical] = amount;
    }
    if (valid && Object.keys(lines).length === targets.size) researchPayouts[kind] = lines;
  }
  return { ...base, status: "official", payouts, refundBoats, finishes,
    ...(Object.keys(popularity).length ? { popularity } : {}),
    ...(Object.keys(researchPayouts).length ? { researchPayouts } : {}) };
}

export class BoatOfficialSource {
  private nextRequest = 0;
  private backoffUntil = 0;

  constructor(
    private request: typeof fetch = (input, init) => fetch(input, init),
    private minIntervalMs = 750,
  ) {}

  async page(url: string, timeoutMs = 12_000): Promise<Page> {
    const at = Math.max(Date.now(), this.nextRequest);
    this.nextRequest = at + this.minIntervalMs;
    if (at > Date.now()) await new Promise((resolve) => setTimeout(resolve, at - Date.now()));
    if (Date.now() < this.backoffUntil) throw new BoatDataMissing("公式サイトのアクセス制限により待機中");
    const response = await this.request(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "Cache-Control": "no-cache" },
    });
    if (response.status === 429 || response.status === 403 || response.status === 503) {
      const retry = response.headers.get("Retry-After");
      const wait = retry && /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry ?? "") - Date.now();
      this.backoffUntil = Date.now() + Math.max(60_000, wait || 0);
    }
    if (!response.ok) throw new BoatDataMissing(`公式サイト HTTP ${response.status}`);
    if (!response.headers.get("Content-Type")?.includes("text/html")) throw new BoatDataMissing("公式HTMLを取得できません");
    const html = await response.text();
    return { html, evidence: { url, fetchedAt: new Date().toISOString() } };
  }
}

export type AllTicketKind = "trifecta" | "trio" | "exacta" | "quinella" | "wide" | "win" | "place";

/**
 * Parses all ticket payouts (including quinella, wide, win, place) and kimarite
 * from an official raceresult page without altering parseResult().
 */
export function parseAllResultPayouts(page: Page): {
  payouts: Partial<Record<AllTicketKind, Record<string, number>>>;
  kimarite: string | null;
} {
  const $ = load(page.html);
  const exactHeading = (label: string) => $("th").filter((_, el) => text($(el).text()) === label).first();
  const resultTable = exactHeading("勝式").closest("table");
  const mapping: ReadonlyArray<readonly [AllTicketKind, string, boolean, number]> = [
    ["trifecta", "3連単", false, 3],
    ["trio", "3連複", true, 3],
    ["exacta", "2連単", false, 2],
    ["quinella", "2連複", true, 2],
    ["wide", "拡連複", true, 2],
    ["win", "単勝", false, 1],
    ["place", "複勝", false, 1],
  ];
  const payouts: Partial<Record<AllTicketKind, Record<string, number>>> = {};
  for (const [kind, label, unordered, boatCount] of mapping) {
    const group = resultTable.find("tbody").filter((_, item) =>
      text($(item).find("tr").first().children("td").first().text()) === label).first();
    if (!group.length) continue;
    const lines: Record<string, number> = {};
    for (const [index, row] of group.find("tr").toArray().entries()) {
      const rawKey = text($(row).children("td").eq(index === 0 ? 1 : 0).text()).replace(/\s+/g, "");
      const yen = text($(row).find(".is-payout1").text());
      if (!rawKey && !yen) continue;
      const amount = /^¥(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(yen) ? Number(yen.slice(1).replaceAll(",", "")) : NaN;
      if (!Number.isSafeInteger(amount) || amount <= 0) continue;
      const boats = rawKey.split(/[-=]/).filter(Boolean);
      if (boats.length !== boatCount || new Set(boats).size !== boatCount || boats.some((b) => !/^[1-6]$/.test(b))) continue;
      if (unordered) boats.sort((a, b) => Number(a) - Number(b));
      lines[boats.join("-")] = amount;
    }
    if (Object.keys(lines).length) payouts[kind] = lines;
  }
  return { payouts, kimarite: parseKimarite(page) };
}
