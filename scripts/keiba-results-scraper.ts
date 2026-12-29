import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { load } from "cheerio/slim";
import { trackFromBabaCode } from "../packages/shared/src/course-catalog";
import type { Row } from "../packages/shared/src/domain";
import type { KeibaPriorRunSummary } from "../packages/shared/src/keiba-practice";
import { parseKeibaMarkTable, type ParsedOfficialResult } from "./keiba-html-parser";

const KEIBA_ROOT = "https://www.keiba.go.jp";
const TOP_URL = `${KEIBA_ROOT}/KeibaWeb/TodayRaceInfo/TodayRaceInfoTop`;

export interface NarVenue {
  babaCode: string;
  dateSlash: string;
  dateIso: string;
  trackName: string;
}

export interface NarRaceSummary {
  babaCode: string;
  trackName: string;
  dateIso: string;
  race_no: number;
  race_name: string;
  race_class: string;
  scheduled_start_at_jst: string | null;
  course_text: string;
  weather?: string | null;
  going?: string | null;
  field_size?: number | null;
  has_result: boolean;
  mark_url: string | null;
  deba_url: string | null;
}

export interface NarRunnerResult {
  position: string;
  bracket: number | null;
  horse_number: number;
  horse_name: string;
  sex?: string | null;
  age?: number | null;
  jockey: string;
  trainer?: string | null;
  weight_kg: number | null;
  body_weight_kg?: number | null;
  body_weight_change_kg?: number | null;
  time: string | null;
  margin?: string | null;
  last3f?: number | null;
  corners?: string | null;
  popularity: number | null;
  win_odds: number | null;
}

export interface NarDebaHorse {
  horse_number: number;
  draw_number: number | null;
  horse_name: string;
  sex: string | null;
  age: number | null;
  jockey: string | null;
  weight_kg: number | null;
  trainer: string | null;
  body_weight_kg: number | null;
  body_weight_change_kg: number | null;
  win_odds: number | null;
  popularity: number | null;
  total_record: string | null;
  track_record: string | null;
  distance_record: string | null;
  best_time: string | null;
  prior_runs: KeibaPriorRunSummary[];
}

export interface NarDebaTableParsed {
  surface: "ダート" | "芝";
  distance_m: number | null;
  turn: string | null;
  weather: string | null;
  going: string | null;
  race_name: string | null;
  horses: NarDebaHorse[];
}

export interface NarRaceArchiveEntry extends NarRaceSummary {
  official_result: ParsedOfficialResult | null;
  runners: NarRunnerResult[];
  bought_bets: Array<{
    lane: string;
    ticket_type: string;
    selections: number[];
    stake_yen: number;
  }>;
}

export interface NarDailyResultsArchive {
  schema_version: "1";
  date_jst: string;
  scraped_at: string;
  venues: NarVenue[];
  races: NarRaceArchiveEntry[];
}

const clean = (value: string) => value.normalize("NFKC").trim().replace(/\s+/g, " ");

export function narRaceListUrl(babaCode: string, dateIso: string): string {
  const [y, m, d] = dateIso.split("-");
  const dateQuery = `${y}%2F${m}%2F${d}`;
  return `${KEIBA_ROOT}/KeibaWeb/TodayRaceInfo/RaceList?k_raceDate=${dateQuery}&k_babaCode=${babaCode}`;
}

export function narDebaTableUrl(babaCode: string, dateIso: string, raceNo: number): string {
  const [y, m, d] = dateIso.split("-");
  const dateQuery = `${y}%2F${m}%2F${d}`;
  return `${KEIBA_ROOT}/KeibaWeb/TodayRaceInfo/DebaTable?k_raceDate=${dateQuery}&k_babaCode=${babaCode}&k_raceNo=${raceNo}`;
}

export function narMarkTableUrl(babaCode: string, dateIso: string, raceNo: number): string {
  const [y, m, d] = dateIso.split("-");
  const dateQuery = `${y}%2F${m}%2F${d}`;
  return `${KEIBA_ROOT}/KeibaWeb/TodayRaceInfo/RaceMarkTable?k_babaCode=${babaCode}&k_raceDate=${dateQuery}&k_raceNo=${raceNo}`;
}

export function parseNarVenues(html: string, targetDateIso: string): NarVenue[] {
  const targetSlash = targetDateIso.replaceAll("-", "/");
  const seen = new Set<string>();
  const venues: NarVenue[] = [];
  const regex = /RaceList\?[^"'<>]*k_raceDate=([^"'&<>]+)(?:&amp;|&)k_babaCode=(\d+)/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(html)) !== null) {
    const dateSlash = decodeURIComponent(match[1]);
    const babaCode = match[2].padStart(2, "0");
    if (dateSlash !== targetSlash || seen.has(babaCode)) continue;
    const trackName = trackFromBabaCode(babaCode);
    if (!trackName) continue;
    seen.add(babaCode);
    venues.push({ babaCode, dateSlash, dateIso: targetDateIso, trackName });
  }
  return venues;
}

export function parseNarRaceList(html: string, babaCode: string, dateIso: string): NarRaceSummary[] {
  const $ = load(html);
  const trackName = trackFromBabaCode(babaCode) ?? babaCode;
  const races: NarRaceSummary[] = [];

  $("tr.data").each((_, row) => {
    const cells = $(row).children("td");
    if (cells.length < 5) return;
    const raceMatch = clean(cells.eq(0).text()).match(/(\d+)\s*R/i);
    if (!raceMatch) return;
    const race_no = Number(raceMatch[1]);
    if (!Number.isInteger(race_no) || race_no < 1 || race_no > 12) return;

    const timeMatch = clean(cells.eq(1).text()).match(/([01]?\d|2[0-3]):([0-5]\d)/);
    const scheduled_start_at_jst = timeMatch
      ? `${dateIso}T${timeMatch[1].padStart(2, "0")}:${timeMatch[2]}:00+09:00`
      : null;
    const race_class = clean(cells.eq(3).text());
    const debaLink = $(row).find('a[href*="DebaTable"]').first();
    const markLink = $(row).find('a[href*="RaceMarkTable"]').first();
    const race_name = clean(debaLink.text() || cells.eq(4).text());
    const course_text = clean(cells.eq(5).text());
    const weather = cells.length > 6 ? clean(cells.eq(6).text()) || null : null;
    const going = cells.length > 7 ? clean(cells.eq(7).text()) || null : null;
    const fieldRaw = cells.length > 8 ? Number(clean(cells.eq(8).text())) : NaN;
    const field_size = Number.isInteger(fieldRaw) && fieldRaw > 0 ? fieldRaw : null;
    const debaHref = debaLink.attr("href");
    const markHref = markLink.attr("href");
    const has_result = Boolean(markHref);

    races.push({
      babaCode,
      trackName,
      dateIso,
      race_no,
      race_name,
      race_class,
      scheduled_start_at_jst,
      course_text,
      weather,
      going,
      field_size,
      has_result,
      mark_url: markHref ? new URL(markHref, KEIBA_ROOT).toString() : null,
      deba_url: debaHref ? new URL(debaHref, KEIBA_ROOT).toString() : null,
    });
  });

  return races;
}

function parseSexAge(raw: string): { sex: string | null; age: number | null } {
  const m = clean(raw).match(/^([牡牝セ騙])\s*(\d+)$/);
  if (!m) return { sex: null, age: null };
  return { sex: m[1], age: Number(m[2]) };
}

function parseBodyWeight(raw: string): { bodyWeightKg: number | null; bodyWeightChangeKg: number | null } {
  const text = clean(raw);
  const m = text.match(/^(\d{3})\s*\(([+-]?\d+)\)/);
  if (m) {
    return { bodyWeightKg: Number(m[1]), bodyWeightChangeKg: Number(m[2]) };
  }
  const simple = text.match(/^(\d{3})$/);
  if (simple) {
    return { bodyWeightKg: Number(simple[1]), bodyWeightChangeKg: null };
  }
  return { bodyWeightKg: null, bodyWeightChangeKg: null };
}

function stripAffil(raw: string): string {
  return clean(raw).replace(/[（(][^）)]*[）)]$/u, "").trim();
}

export function parseNarRaceMarkRunners(html: string): NarRunnerResult[] {
  const $ = load(html);
  const runners: NarRunnerResult[] = [];
  $("tr.tBorder").each((_, row) => {
    const position = clean($(row).find("td.a").first().text());
    const horse_number = Number(clean($(row).find("td.c").first().text()));
    if (!Number.isInteger(horse_number) || horse_number <= 0) return;

    const cells = $(row).children("td");
    const bracketRaw = Number(clean(cells.eq(1).text()));
    const bracket = Number.isInteger(bracketRaw) && bracketRaw >= 1 && bracketRaw <= 8 ? bracketRaw : null;
    const horse_name = clean($(row).find('a[href*="HorseMarkInfo"]').first().text() || cells.eq(3).text());

    // 実ページは16列（4:所属, 5:性齢, 6:斤量, 7:騎手, 8:調教師, 9:馬体重, 10:タイム, 11:着差, 12:上がり3F, 13:通過順, 14:人気, 15:単勝オッズ）
    // 簡易フィクスチャは12列（4:性齢, 5:騎手, 6:斤量, 7:タイム, 8:着差, 9:上がり3F, 10:人気, 11:単勝オッズ）
    const isFullLayout = cells.length >= 16;
    const sexAge = parseSexAge(cells.eq(isFullLayout ? 5 : 4).text());
    const jockeyRaw = clean(
      $(row).find('a[href*="RiderMarkInfo"]').first().text() || cells.eq(isFullLayout ? 7 : 5).text(),
    );
    const jockey = stripAffil(jockeyRaw);
    const trainer = isFullLayout ? stripAffil(cells.eq(8).text()) || null : null;
    const weightRaw = Number(clean(cells.eq(6).text()).replace(/[^\d.]/g, ""));
    const weight_kg = Number.isFinite(weightRaw) && weightRaw > 30 ? weightRaw : null;
    const bw = isFullLayout ? parseBodyWeight(cells.eq(9).text()) : { bodyWeightKg: null, bodyWeightChangeKg: null };
    const timeText = clean(cells.eq(isFullLayout ? 10 : 7).text());
    const time = /^\d+:\d{2}\.\d$|^\d{2}\.\d$/.test(timeText) ? timeText : null;
    const margin = isFullLayout ? clean(cells.eq(11).text()) || null : null;
    const last3fRaw = Number(clean(cells.eq(isFullLayout ? 12 : 9).text()));
    const last3f = Number.isFinite(last3fRaw) && last3fRaw > 20 && last3fRaw < 70 ? last3fRaw : null;
    const corners = isFullLayout ? clean(cells.eq(13).text()) || null : null;
    const popRaw = Number(clean(cells.eq(isFullLayout ? 14 : 10).text()));
    const popularity = Number.isInteger(popRaw) && popRaw > 0 ? popRaw : null;
    const oddsRaw = Number(clean(cells.eq(isFullLayout ? 15 : 11).text()));
    const win_odds = Number.isFinite(oddsRaw) && oddsRaw >= 1 ? oddsRaw : null;

    runners.push({
      position,
      bracket,
      horse_number,
      horse_name,
      sex: sexAge.sex,
      age: sexAge.age,
      jockey,
      trainer,
      weight_kg,
      body_weight_kg: bw.bodyWeightKg,
      body_weight_change_kg: bw.bodyWeightChangeKg,
      time,
      margin,
      last3f,
      corners,
      popularity,
      win_odds,
    });
  });
  return runners;
}

export function parseNarDebaTable(html: string): NarDebaTableParsed {
  const $ = load(html);
  const headerText = clean($(".raceTitle, .dataArea, .plusInfo, ul.dataInfo").text());
  const surfaceMatch = headerText.match(/(ダート|芝)\s*([0-9,]+)\s*[mｍ]\s*[（(](右|左|直)[）)]/i)
    ?? headerText.match(/(ダート|芝)\s*([0-9,]+)\s*[mｍ]/i);
  const surface: "ダート" | "芝" = surfaceMatch?.[1] === "芝" ? "芝" : "ダート";
  const distance_m = surfaceMatch?.[2] ? Number(surfaceMatch[2].replace(/,/g, "")) : null;
  const turn = surfaceMatch?.[3] ?? null;

  const weatherMatch = headerText.match(/天候[：:]\s*([^\s\u3000]+)/);
  const goingMatch = headerText.match(/馬場[：:]\s*([^\s\u3000]+)/);
  const weather = weatherMatch?.[1] ?? null;
  const going = goingMatch?.[1] ?? null;
  const race_name = clean($("h3").first().text()) || null;

  const horses: NarDebaHorse[] = [];
  let currentDraw: number | null = null;
  const allRows = $("tr.tBorder").first().parent().children("tr").toArray();

  for (let idx = 0; idx < allRows.length; idx++) {
    const row = allRows[idx];
    if (!$(row).hasClass("tBorder")) continue;
    const cells = $(row).children("td");
    if (cells.length < 6) continue;

    // 枠番のマスは枠の1頭目にだけあり、同じ枠の2頭目以降は馬番から始まる。
    const sharesDraw = cells.eq(0).hasClass("horseNum");
    const base = sharesDraw ? 0 : 1;
    if (!sharesDraw) {
      const drawRaw = Number(clean(cells.eq(0).text()));
      currentDraw = Number.isInteger(drawRaw) && drawRaw >= 1 && drawRaw <= 8 ? drawRaw : null;
    }
    const draw_number = currentDraw;
    const horse_number = Number(clean(cells.eq(base).text()));
    if (!Number.isInteger(horse_number) || horse_number <= 0) continue;

    const horse_name = clean(cells.eq(base + 1).text());
    const jockey = stripAffil(cells.eq(base + 2).text()) || null;

    const oddsCell = clean(cells.eq(base + 3).text());
    const oddsMatch = oddsCell.match(/(\d+(?:\.\d+)?)\s*\((\d+)人気\)/);
    const win_odds = oddsMatch ? Number(oddsMatch[1]) : null;
    const popularity = oddsMatch ? Number(oddsMatch[2]) : null;

    const recCell = clean(cells.eq(base + 4).text());
    const total_record = recCell.match(/全\s*(\d+-\s*\d+-\s*\d+-\s*\d+)/)?.[1]?.replace(/\s+/g, "") ?? null;
    const track_record = recCell.match(/場\s*(\d+-\s*\d+-\s*\d+-\s*\d+)/)?.[1]?.replace(/\s+/g, "") ?? null;
    const distance_record = recCell.match(/距\s*(\d+-\s*\d+-\s*\d+-\s*\d+)/)?.[1]?.replace(/\s+/g, "") ?? null;
    const best_time = recCell.match(/(\d+:\d{2}\.\d)/)?.[1] ?? null;

    // 次行〜最大3行を同馬の付帯情報として読む
    let sex: string | null = null;
    let age: number | null = null;
    let weight_kg: number | null = null;
    let trainer: string | null = null;
    let body_weight_kg: number | null = null;
    let body_weight_change_kg: number | null = null;
    const subRows: ReturnType<typeof $>[] = [];
    for (let off = 1; off <= 4 && idx + off < allRows.length; off++) {
      const next = allRows[idx + off];
      if ($(next).hasClass("tBorder")) break;
      subRows.push($(next));
    }

    if (subRows[0]) {
      const subCells = subRows[0].children("td");
      const sa = parseSexAge(subCells.eq(0).text());
      sex = sa.sex;
      age = sa.age;
      // 斤量は毛色・誕生日の後のマスに「▲57.0 3-1-0-5」（減量記号 斤量 斤量別成績）の形で入る。
      for (let c = 1; c <= 3 && weight_kg === null; c++) {
        const weight = Number(clean(subCells.eq(c).text()).match(/^[^\d.]*(\d{2}(?:\.\d)?)(?:\s|$)/)?.[1]);
        if (weight > 30) weight_kg = weight;
      }
    }
    if (subRows[1]) {
      const subCells = subRows[1].children("td");
      trainer = stripAffil(subCells.eq(1).text()) || null;
      const bw = parseBodyWeight(subCells.eq(2).text());
      body_weight_kg = bw.bodyWeightKg;
      body_weight_change_kg = bw.bodyWeightChangeKg;
    }

    const detailCells = subRows[2] ? subRows[2].children("td").toArray() : [];
    const prior_runs: KeibaPriorRunSummary[] = [];
    for (let rIdx = 0; rIdx < 5; rIdx++) {
      const cell = cells.eq(base + 5 + rIdx);
      if (!cell || cell.length === 0) continue;
      const cellText = clean(cell.text());
      if (!cellText) continue;

      const finishMatch = cellText.match(/^(\d+)\s+(\d{2})\.(\d{2})\.(\d{2})/);
      const dateMatch = cellText.match(/(\d{2})\.(\d{2})\.(\d{2})/);
      if (!dateMatch) continue;
      const date = `20${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}`;
      const finish = finishMatch ? Number(finishMatch[1]) : null;
      const fieldMatch = cellText.match(/(\d+)頭/);
      const fieldSize = fieldMatch ? Number(fieldMatch[1]) : null;
      // 地方は「笠松 右1580」、JRAは「Ｊ中京 芝左1600」、ナイターは「大井ナ 右1200」の形
      const courseMatch = cellText.match(/(?:\d+頭)?\s*(\S+)\s+(芝|ダ(?:ート)?)?\s*[右左直](?:外|内)?\s*(\d{3,4})/);
      const runTrack = courseMatch?.[1].replace(/^.*頭/, "").replace(/^[ＪJ]/, "").replace(/ナ$/, "") ?? "";
      const runSurface = courseMatch?.[2] === "芝" ? "芝" : "ダート";
      const runDist = courseMatch ? Number(courseMatch[3]) : null;

      let corners: number[] = [];
      let last3f: number | null = null;
      const dCell = detailCells[2 + rIdx];
      if (dCell) {
        const dText = clean($(dCell).text());
        const cornerMatch = dText.match(/(\d+(?:-\d+)+)/);
        if (cornerMatch) {
          corners = cornerMatch[1].split("-").map(Number).filter((n) => Number.isInteger(n) && n > 0);
        }
        const l3fMatch = dText.match(/\b(\d{2}\.\d)\b(?!\s*\d{2}\.\d)/g);
        if (l3fMatch && l3fMatch.length > 0) {
          const val = Number(l3fMatch[l3fMatch.length - 1]);
          if (Number.isFinite(val) && val > 25 && val < 60) last3f = val;
        }
      }

      prior_runs.push({
        date,
        track: runTrack,
        distanceM: runDist,
        surface: runSurface,
        fieldSize,
        finish,
        corners,
        last3f,
      });
    }

    horses.push({
      horse_number,
      draw_number,
      horse_name,
      sex,
      age,
      jockey,
      weight_kg,
      trainer,
      body_weight_kg,
      body_weight_change_kg,
      win_odds,
      popularity,
      total_record,
      track_record,
      distance_record,
      best_time,
      prior_runs,
    });
  }

  return {
    surface,
    distance_m,
    turn,
    weather,
    going,
    race_name,
    horses,
  };
}

export async function fetchNarOfficialResultDocument(
  raceId: string,
  babaCode: string,
  dateIso: string,
  raceNumber: number,
  registeredNumbers?: number[],
  fetchFn: typeof fetch = fetch,
): Promise<Row | null> {
  const url = narMarkTableUrl(babaCode, dateIso, raceNumber);
  const res = await fetchFn(url, { signal: AbortSignal.timeout(12_000) });
  if (!res.ok) return null;
  const html = await res.text();
  const parsed = parseKeibaMarkTable(html, registeredNumbers);
  if (!parsed.finish_order_json.length || !parsed.payouts.length) return null;
  const nowIso = new Date().toISOString();
  return {
    bridge_version: "1",
    source_verification: "official_page_checked",
    source_checked_at: nowIso,
    race_date_jst: dateIso,
    payouts_complete: true,
    published_at_basis: "retrieved_upper_bound",
    pace_observation: parsed.pace_observation,
    result: {
      race_id: raceId,
      revision: 1,
      official_status: "official",
      published_at: null,
      retrieved_at: nowIso,
      source_url: url,
      finish_order_json: parsed.finish_order_json,
      entry_status_json: parsed.entry_status_json,
      supersedes_result_id: null,
    },
    payouts: parsed.payouts,
  };
}

async function readBoughtBetsForDate(
  exchangeDir: string | undefined,
  dateIso: string,
): Promise<Map<string, NarRaceArchiveEntry["bought_bets"]>> {
  const byRace = new Map<string, NarRaceArchiveEntry["bought_bets"]>();
  if (!exchangeDir) return byRace;
  const plansDir = path.join(exchangeDir, "plans", dateIso);
  const files = await readdir(plansDir).catch(() => [] as string[]);
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    try {
      const plan = JSON.parse(await readFile(path.join(plansDir, file), "utf8")) as Record<string, unknown>;
      const track = String(plan.track ?? "").replace(/競馬場$/, "");
      const raceNo = Number(plan.race_number ?? plan.race_no ?? 0);
      if (!track || !raceNo) continue;
      const key = `${track}:${raceNo}`;
      const list = byRace.get(key) ?? [];
      const lane = String(plan.plan_type ?? plan.lane ?? file.replace(/\.json$/, ""));
      const tickets = Array.isArray(plan.tickets) ? plan.tickets : [];
      for (const t of tickets) {
        if (!t || typeof t !== "object") continue;
        const ticket = t as Record<string, unknown>;
        const selections = Array.isArray(ticket.selections)
          ? ticket.selections.map(Number).filter((n) => Number.isFinite(n) && n > 0)
          : [];
        if (!selections.length) continue;
        list.push({
          lane,
          ticket_type: String(ticket.ticket_type ?? "unknown"),
          selections,
          stake_yen: Number(ticket.stake_yen ?? ticket.amount_yen ?? 100),
        });
      }
      if (list.length) byRace.set(key, list);
    } catch {
      // Ignore malformed plan files
    }
  }
  return byRace;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function fetchNarVenuesForDate(
  dateIso: string,
  fetchFn: typeof fetch = fetch,
): Promise<NarVenue[] | null> {
  try {
    const topRes = await fetchFn(TOP_URL, { signal: AbortSignal.timeout(12_000) });
    if (!topRes.ok) return null;
    const html = await topRes.text();
    return parseNarVenues(html, dateIso);
  } catch {
    return null;
  }
}

export async function scrapeAllNarResultsForDate(
  dateIso: string,
  options: { fetchFn?: typeof fetch; exchangeDir?: string; delayMs?: number } = {},
): Promise<NarDailyResultsArchive> {
  const fetchFn = options.fetchFn ?? fetch;
  const delayMs = options.delayMs ?? 350;
  const topRes = await fetchFn(TOP_URL, { signal: AbortSignal.timeout(12_000) });
  if (!topRes.ok) throw new Error(`NAR Top HTTP ${topRes.status}`);
  const venues = parseNarVenues(await topRes.text(), dateIso);
  const boughtByRace = await readBoughtBetsForDate(options.exchangeDir, dateIso);
  const races: NarRaceArchiveEntry[] = [];

  for (const venue of venues) {
    if (delayMs > 0) await sleep(delayMs);
    const listUrl = `${KEIBA_ROOT}/KeibaWeb/TodayRaceInfo/RaceList?k_raceDate=${encodeURIComponent(venue.dateSlash)}&k_babaCode=${venue.babaCode}`;
    const listRes = await fetchFn(listUrl, { signal: AbortSignal.timeout(12_000) });
    if (!listRes.ok) continue;
    const summaries = parseNarRaceList(await listRes.text(), venue.babaCode, dateIso);
    for (const summary of summaries) {
      let official_result: ParsedOfficialResult | null = null;
      let runners: NarRunnerResult[] = [];
      if (summary.has_result && summary.mark_url) {
        if (delayMs > 0) await sleep(delayMs);
        const markRes = await fetchFn(summary.mark_url, { signal: AbortSignal.timeout(12_000) }).catch(() => null);
        if (markRes?.ok) {
          const markHtml = await markRes.text();
          const parsed = parseKeibaMarkTable(markHtml);
          if (parsed.finish_order_json.length > 0 && parsed.payouts.length > 0) {
            official_result = parsed;
            runners = parseNarRaceMarkRunners(markHtml);
          }
        }
      }
      races.push({
        ...summary,
        official_result,
        runners,
        bought_bets: boughtByRace.get(`${venue.trackName}:${summary.race_no}`) ?? [],
      });
    }
  }

  return {
    schema_version: "1",
    date_jst: dateIso,
    scraped_at: new Date().toISOString(),
    venues,
    races,
  };
}

export async function saveNarAllResults(
  exchangeDir: string,
  dateIso: string,
  archive: NarDailyResultsArchive,
): Promise<string> {
  const dir = path.join(exchangeDir, "keiba-results", dateIso);
  await mkdir(dir, { recursive: true });
  const target = path.join(dir, "nar-all-results-v1.json");
  const tmp = `${target}.tmp`;
  await writeFile(tmp, JSON.stringify(archive, null, 2), "utf8");
  await rename(tmp, target);
  return target;
}
