/**
 * 競馬予想練習ポータル用 Webスクレイピング＆インポートCLI。
 *
 * keiba.go.jp（公式）から対象3場（園田・高知・大井、名古屋除外）の
 * レース一覧・出馬表（過去走/天候/馬場/オッズ/人気）・結果（着順/三連複・単勝払戻）を
 * レート制限を守って取得し、`POST /api/keiba/practice/import` へ登録する。
 *
 * Usage:
 *   npx tsx scripts/keiba-practice-scrape.ts [--date YYYY-MM-DD] [--from YYYY-MM-DD --to YYYY-MM-DD] [--dry-run]
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { NAR_BABA_CODES } from "../packages/shared/src/course-catalog";
import {
  assessKeibaRaceDataCompleteness,
  estimateRunningStyleFromCorners,
  fillPopularityFromWinOdds,
  isKeibaFinalRace,
  isKeibaPracticeTrack,
  KEIBA_PRACTICE_TRACKS,
  KEIBA_TRAINING_PAYOUT_THRESHOLD_YEN,
  parseCornerOrder,
  type KeibaPracticeHorseRecord,
  type KeibaPracticeRaceRecord,
  type KeibaPracticeTrack,
} from "../packages/shared/src/keiba-practice";
import { assignChronologicalSplits, type PracticeSplit } from "../packages/shared/src/practice-core";
import { parseKeibaMarkTable, type ParsedOfficialResult } from "./keiba-html-parser";
import {
  narDebaTableUrl,
  narMarkTableUrl,
  narRaceListUrl,
  parseNarDebaTable,
  parseNarRaceList,
  parseNarRaceMarkRunners,
  type NarDebaTableParsed,
  type NarRaceSummary,
  type NarRunnerResult,
} from "./keiba-results-scraper";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function jstDateIso(offsetDays = 0): string {
  return new Date(Date.now() + 9 * 3600_000 - offsetDays * 86_400_000).toISOString().slice(0, 10);
}

function enumerateDates(fromIso: string, toIso: string): string[] {
  const dates: string[] = [];
  const start = new Date(`${fromIso}T00:00:00Z`);
  const end = new Date(`${toIso}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) {
    throw new Error(`Invalid date range: ${fromIso}..${toIso}`);
  }
  for (let cur = start; cur <= end; cur = new Date(cur.getTime() + 86_400_000)) {
    dates.push(cur.toISOString().slice(0, 10));
    if (dates.length > 120) {
      throw new Error("Date range too large (max 120 days)");
    }
  }
  return dates;
}

function assertImportOrigin(origin: string, remoteCore: boolean): string {
  const url = new URL(origin);
  const loopback =
    url.protocol === "http:" &&
    (url.hostname === "127.0.0.1" || url.hostname === "::1") &&
    /^\d+$/.test(url.port);
  if (loopback) return url.origin;
  if (!remoteCore) throw new Error("LOOPBACK_REQUIRED");
  const clean =
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    (url.pathname === "" || url.pathname === "/") &&
    !url.search &&
    !url.hash;
  if (!clean) throw new Error("REMOTE_CORE_ORIGIN_INVALID");
  return url.origin;
}

function parseCourseText(courseText: string): {
  surface: "ダート" | "芝";
  turn: string | null;
  distanceM: number | null;
} {
  const surface: "ダート" | "芝" = courseText.includes("芝") ? "芝" : "ダート";
  const turnMatch = courseText.match(/(右|左|直)/);
  const distMatch = courseText.match(/(\d{3,4})\s*[mｍ]?/);
  const distanceM = distMatch ? Number(distMatch[1]) : null;
  return {
    surface,
    turn: turnMatch ? turnMatch[1] : null,
    distanceM: distanceM && Number.isInteger(distanceM) && distanceM >= 400 ? distanceM : null,
  };
}

export function buildKeibaPracticeRecordFromScraped(params: {
  summary: NarRaceSummary;
  deba: NarDebaTableParsed | null;
  runners: NarRunnerResult[];
  officialResult: ParsedOfficialResult;
  split?: PracticeSplit;
}): KeibaPracticeRaceRecord | null {
  const { summary, deba, runners, officialResult } = params;
  if (!isKeibaPracticeTrack(summary.trackName)) return null;
  if (runners.length < 5) return null;

  const parseFinish = (pos: string): number | null => {
    const n = Number(pos);
    return Number.isInteger(n) && n >= 1 ? n : null;
  };

  const withFinish = runners.map((r) => ({
    runner: r,
    finishPosition: parseFinish(r.position),
  }));
  const f1 = withFinish.filter((x) => x.finishPosition === 1);
  const f2 = withFinish.filter((x) => x.finishPosition === 2);
  const f3 = withFinish.filter((x) => x.finishPosition === 3);
  if (f1.length !== 1 || f2.length !== 1 || f3.length !== 1) return null;

  const courseFallback = parseCourseText(summary.course_text);
  const distanceM = deba?.distance_m ?? courseFallback.distanceM;
  if (!distanceM || distanceM <= 0) return null;

  const surface = deba?.surface ?? courseFallback.surface;
  const turn = deba?.turn ?? courseFallback.turn;
  const weather = summary.weather ?? deba?.weather ?? null;
  const going = summary.going ?? deba?.going ?? null;

  const debaByHorse = new Map(
    (deba?.horses ?? []).map((h) => [h.horse_number, h] as const),
  );

  const horses: KeibaPracticeHorseRecord[] = withFinish
    .slice()
    .sort((a, b) => a.runner.horse_number - b.runner.horse_number)
    .map(({ runner, finishPosition }) => {
      const d = debaByHorse.get(runner.horse_number);
      const priorRuns = d?.prior_runs ?? [];
      return {
        horseNumber: runner.horse_number,
        drawNumber: runner.bracket ?? d?.draw_number ?? null,
        horseName: runner.horse_name || d?.horse_name || `${runner.horse_number}番`,
        sex: runner.sex ?? d?.sex ?? null,
        age: runner.age ?? d?.age ?? null,
        jockey: runner.jockey || d?.jockey || null,
        weightKg: runner.weight_kg ?? d?.weight_kg ?? null,
        trainer: runner.trainer ?? d?.trainer ?? null,
        bodyWeightKg: runner.body_weight_kg ?? d?.body_weight_kg ?? null,
        bodyWeightChangeKg: runner.body_weight_change_kg ?? d?.body_weight_change_kg ?? null,
        totalRecord: d?.total_record ?? null,
        trackRecord: d?.track_record ?? null,
        distanceRecord: d?.distance_record ?? null,
        bestTime: d?.best_time ?? null,
        estimatedRunningStyle: estimateRunningStyleFromCorners(priorRuns),
        priorRuns,
        finishPosition,
        finishTime: runner.time ?? null,
        margin: runner.margin ?? null,
        last3f: runner.last3f ?? null,
        corners: parseCornerOrder(runner.corners),
        popularity: runner.popularity ?? d?.popularity ?? null,
        winOdds: runner.win_odds ?? d?.win_odds ?? null,
      };
    });

  fillPopularityFromWinOdds(horses);

  const top3: [number, number, number] = [
    f1[0].runner.horse_number,
    f2[0].runner.horse_number,
    f3[0].runner.horse_number,
  ];
  const trioCombination = [...top3].sort((a, b) => a - b).join("-");

  const trioPayout = officialResult.payouts.find(
    (p) =>
      p.ticket_type === "trio" &&
      [...p.selections_json].sort((a, b) => a - b).join("-") === trioCombination,
  );
  const trioPayoutPer100 = trioPayout ? trioPayout.payout_per_100_yen : null;
  const trioOdds = trioPayoutPer100 != null ? Number((trioPayoutPer100 / 100).toFixed(1)) : null;

  const winPayout = officialResult.payouts.find(
    (p) => p.ticket_type === "win" && p.selections_json[0] === top3[0],
  );
  const winPayoutPer100 = winPayout ? winPayout.payout_per_100_yen : null;

  const raceName = summary.race_name || deba?.race_name || `${summary.race_no}R`;
  const raceClass = summary.race_class || null;
  const isFinalRace = isKeibaFinalRace(raceName, raceClass);
  const excludeFromTraining =
    trioPayoutPer100 != null && trioPayoutPer100 > KEIBA_TRAINING_PAYOUT_THRESHOLD_YEN;

  return {
    raceId: `${summary.dateIso}-${summary.trackName}-${summary.race_no}`,
    date: summary.dateIso,
    track: summary.trackName,
    raceNumber: summary.race_no,
    raceName,
    raceClass,
    scheduledStartAt: summary.scheduled_start_at_jst,
    surface,
    turn,
    distanceM,
    fieldSize: summary.field_size || horses.length,
    weather,
    going,
    isFinalRace,
    excludeFromTraining,
    trainingExclusionReason: excludeFromTraining ? "trio_payout_over_11000" : null,
    split: params.split ?? "test",
    horses,
    officialResult: {
      top3,
      trioCombination,
      trioOdds,
      trioPayoutPer100,
      winPayoutPer100,
    },
  };
}

export async function scrapeKeibaPracticeRaces(options: {
  dates: string[];
  tracks?: readonly KeibaPracticeTrack[];
  delayMs?: number;
  fetchFn?: typeof fetch;
  splitMode?: PracticeSplit | "auto";
}): Promise<{
  records: KeibaPracticeRaceRecord[];
  errors: string[];
  scannedVenues: number;
  scannedRaces: number;
}> {
  const fetchFn = options.fetchFn ?? fetch;
  const delayMs = options.delayMs ?? 400;
  const tracks = (options.tracks && options.tracks.length > 0
    ? options.tracks
    : KEIBA_PRACTICE_TRACKS
  ).filter((t): t is KeibaPracticeTrack => isKeibaPracticeTrack(t));

  const records: KeibaPracticeRaceRecord[] = [];
  const errors: string[] = [];
  let scannedVenues = 0;
  let scannedRaces = 0;

  for (const dateIso of options.dates) {
    for (const track of tracks) {
      const babaCode = NAR_BABA_CODES[track];
      if (!babaCode) continue;

      if (scannedVenues > 0 && delayMs > 0) await sleep(delayMs);
      scannedVenues++;

      const listUrl = narRaceListUrl(babaCode, dateIso);
      let listHtml: string;
      try {
        const res = await fetchFn(listUrl, { signal: AbortSignal.timeout(12_000) });
        if (!res.ok) {
          errors.push(`RaceList HTTP ${res.status}: ${dateIso} ${track}`);
          continue;
        }
        listHtml = await res.text();
      } catch (err) {
        errors.push(`RaceList fetch error (${dateIso} ${track}): ${String(err)}`);
        continue;
      }

      const summaries = parseNarRaceList(listHtml, babaCode, dateIso);
      for (const summary of summaries) {
        if (!summary.has_result) continue;
        scannedRaces++;

        const markUrl = summary.mark_url ?? narMarkTableUrl(babaCode, dateIso, summary.race_no);
        const debaUrl = summary.deba_url ?? narDebaTableUrl(babaCode, dateIso, summary.race_no);

        try {
          if (delayMs > 0) await sleep(delayMs);
          const markRes = await fetchFn(markUrl, { signal: AbortSignal.timeout(12_000) });
          if (!markRes.ok) {
            errors.push(`RaceMarkTable HTTP ${markRes.status}: ${dateIso} ${track} ${summary.race_no}R`);
            continue;
          }
          const markHtml = await markRes.text();
          const officialResult = parseKeibaMarkTable(markHtml);
          const runners = parseNarRaceMarkRunners(markHtml);
          if (!officialResult.finish_order_json.length || !runners.length) continue;

          let deba: NarDebaTableParsed | null = null;
          if (delayMs > 0) await sleep(delayMs);
          try {
            const debaRes = await fetchFn(debaUrl, { signal: AbortSignal.timeout(12_000) });
            if (debaRes.ok) {
              deba = parseNarDebaTable(await debaRes.text());
            }
          } catch {
            // DebaTable取得失敗時はnullで継続（落とさない）
          }

          const record = buildKeibaPracticeRecordFromScraped({
            summary,
            deba,
            runners,
            officialResult,
            split: options.splitMode && options.splitMode !== "auto" ? options.splitMode : "test",
          });
          if (record) records.push(record);
        } catch (err) {
          errors.push(`Race parse error (${dateIso} ${track} ${summary.race_no}R): ${String(err)}`);
        }
      }
    }
  }

  if ((!options.splitMode || options.splitMode === "auto") && options.dates.length > 1 && records.length >= 3) {
    const splitMap = assignChronologicalSplits(
      records.map((r) => ({ id: r.raceId, date: r.date })),
    );
    for (const r of records) {
      r.split = splitMap.get(r.raceId) ?? "test";
    }
  }

  records.sort((a, b) => a.date.localeCompare(b.date) || a.track.localeCompare(b.track) || a.raceNumber - b.raceNumber);
  return { records, errors, scannedVenues, scannedRaces };
}

async function main() {
  const { values } = parseArgs({
    options: {
      date: { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
      tracks: { type: "string" },
      "delay-ms": { type: "string", default: "400" },
      split: { type: "string", default: "auto" },
      "data-home": { type: "string" },
      origin: { type: "string", default: "http://127.0.0.1:8787" },
      "remote-core": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      "batch-size": { type: "string", default: "50" },
    },
  });

  const targetDate = values.date;
  const fromIso = values.from ?? targetDate ?? jstDateIso(0);
  const toIso = values.to ?? targetDate ?? fromIso;
  const dates = enumerateDates(fromIso, toIso);

  const requestedTracks = values.tracks
    ? values.tracks
        .split(",")
        .map((s) => s.trim())
        .filter((s): s is KeibaPracticeTrack => isKeibaPracticeTrack(s))
    : [...KEIBA_PRACTICE_TRACKS];

  const delayMs = Math.max(200, Number(values["delay-ms"]) || 400);
  const splitMode = (["auto", "train", "val", "test"].includes(values.split!)
    ? values.split
    : "auto") as PracticeSplit | "auto";

  const dataHome =
    values["data-home"] ??
    process.env.TURFLAB_HOME ??
    path.join(process.env.LOCALAPPDATA ?? process.cwd(), "TurfLab");
  const coreOrigin = assertImportOrigin(
    values.origin!,
    values["remote-core"] === true || process.env.TURFLAB_REMOTE_CORE === "1",
  );
  const batchSize = Math.max(10, Math.min(200, Number(values["batch-size"]) || 50));

  const token = values["dry-run"]
    ? undefined
    : (await readFile(path.join(dataHome, ".dev.vars"), "utf8")).match(
        /^API_TOKEN="([0-9]{8}|[A-Za-z0-9_-]{24,})"\r?$/m,
      )?.[1];
  if (!values["dry-run"] && !token) throw new Error("API_TOKEN_MISSING");

  const scraped = await scrapeKeibaPracticeRaces({
    dates,
    tracks: requestedTracks,
    delayMs,
    splitMode,
  });

  if (values["dry-run"]) {
    let withTrioPayout = 0;
    let withWeatherGoing = 0;
    let withPopularity = 0;
    let withCorners = 0;
    let finalRaceCount = 0;
    let trainingExcludedCount = 0;
    const completenessLevels: Record<string, number> = {};
    for (const r of scraped.records) {
      if (r.officialResult.trioPayoutPer100 != null) withTrioPayout++;
      if (r.weather && r.going) withWeatherGoing++;
      if (r.horses.some((h) => h.popularity != null)) withPopularity++;
      if (r.horses.some((h) => (h.corners?.length ?? 0) > 0)) withCorners++;
      if (r.isFinalRace) finalRaceCount++;
      if (r.excludeFromTraining) trainingExcludedCount++;
      const comp = assessKeibaRaceDataCompleteness(r);
      completenessLevels[comp.level] = (completenessLevels[comp.level] ?? 0) + 1;
    }
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          dates: { from: fromIso, to: toIso, count: dates.length },
          tracks: requestedTracks,
          scannedVenues: scraped.scannedVenues,
          scannedRaces: scraped.scannedRaces,
          totalEligible: scraped.records.length,
          withTrioPayout,
          withWeatherGoing,
          withPopularity,
          withCorners,
          finalRaceCount,
          trainingExcludedCount,
          completenessLevels,
          errorCount: scraped.errors.length,
          errors: scraped.errors.slice(0, 10),
        },
        null,
        2,
      ),
    );
    return;
  }

  let totalImported = 0;
  let totalSkipped = 0;
  let totalHistoryUpdated = 0;
  for (let i = 0; i < scraped.records.length; i += batchSize) {
    const chunk = scraped.records.slice(i, i + batchSize);
    const res = await fetch(`${coreOrigin}/api/keiba/practice/import`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ races: chunk }),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      throw new Error(`Import failed (${res.status}): ${await res.text()}`);
    }
    const json = (await res.json()) as {
      imported: number;
      skipped: number;
      historyUpdated?: number;
    };
    totalImported += json.imported;
    totalSkipped += json.skipped;
    totalHistoryUpdated += json.historyUpdated ?? 0;
  }

  console.log(
    JSON.stringify(
      {
        dates: { from: fromIso, to: toIso, count: dates.length },
        tracks: requestedTracks,
        totalEligible: scraped.records.length,
        imported: totalImported,
        skipped: totalSkipped,
        historyUpdated: totalHistoryUpdated,
        errorCount: scraped.errors.length,
      },
      null,
      2,
    ),
  );
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]).endsWith(path.basename(import.meta.url));
if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
