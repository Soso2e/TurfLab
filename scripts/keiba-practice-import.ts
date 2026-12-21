/**
 * 競馬予想練習ポータル用データインポートCLI。
 *
 * `<DataHome>/local-predictions/nar-csv` に保存された NAR 公式CSV（racelist / horselist）から
 * 対象3場（園田・高知・大井）の出題可能レースを構築し、
 * `POST /api/keiba/practice/import` へバッチ登録する。
 *
 * Usage:
 *   npx tsx scripts/keiba-practice-import.ts [--data-home <dir>] [--origin http://127.0.0.1:8787] [--dry-run]
 */
import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { parseArgs, promisify } from "node:util";
import {
  assessKeibaRaceDataCompleteness,
  estimateRunningStyleFromCorners,
  fillPopularityFromWinOdds,
  isKeibaFinalRace,
  isKeibaPracticeTrack,
  KEIBA_TRAINING_PAYOUT_THRESHOLD_YEN,
  type KeibaPracticeHorseRecord,
  type KeibaPracticeRaceRecord,
  type KeibaPriorRunSummary,
} from "../packages/shared/src/keiba-practice";
import { assignChronologicalSplits } from "../packages/shared/src/practice-core";
import { zipTar } from "./nar-csv-import";
import { parseCsv } from "./nar-csv-stats";

const runExec = promisify(execFile);

interface ManifestEntry {
  sha256: string;
  original_name: string;
  kind: string;
  rows: number;
}

interface IndexedHorseRun {
  date: string;
  track: string;
  raceNumber: number;
  distanceM: number | null;
  surface: string | null;
  fieldSize: number | null;
  finish: number | null;
  corners: number[];
  last3f: number | null;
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

function formatYmd(raw: string): string | null {
  const s = raw.trim();
  if (/^\d{8}$/.test(s)) {
    return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  return null;
}

function formatStartAt(date: string, rawTime: string): string | null {
  const s = rawTime.trim();
  if (!/^\d{3,4}$/.test(s)) return null;
  const padded = s.padStart(4, "0");
  const hh = Number(padded.slice(0, 2));
  const mm = Number(padded.slice(2, 4));
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return `${date}T${padded.slice(0, 2)}:${padded.slice(2, 4)}:00+09:00`;
}

function parsePositiveInt(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number(raw.trim());
  return Number.isInteger(n) && n > 0 ? n : null;
}

function parsePositiveFloat(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseSignedInt(raw: string | undefined): number | null {
  if (!raw) return null;
  const s = raw.trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isInteger(n) ? n : null;
}

function optStr(raw: string | undefined): string | null {
  const s = raw?.trim();
  return s ? s : null;
}

function formatNarFinishTime(raw: string | undefined): string | null {
  const s = raw?.trim();
  if (!s) return null;
  const compact = s.match(/^(\d?)([0-5]\d)(\d)$/);
  if (compact) {
    const min = compact[1] ? Number(compact[1]) : 0;
    return min > 0 ? `${min}:${compact[2]}.${compact[3]}` : `${Number(compact[2])}.${compact[3]}`;
  }
  return s;
}

/**
 * NAR公式のコーナー通過順文字列（例: "10-1-8-(4,9)-(5,11)"）から
 * 馬番 -> 通過順位（1始まり）のマップを作成する。
 */
export function parseCornerPositions(raw: string | undefined): Map<number, number> {
  const result = new Map<number, number>();
  if (!raw) return result;
  const cleaned = raw.trim();
  if (!cleaned) return result;

  // "(4,9)" のような併走グループは同じ順位、それ以外は "-", ",", "=" 区切りで順位を進める
  const tokens: string[] = [];
  let current = "";
  let inParen = false;
  for (const ch of cleaned) {
    if (ch === "(") {
      inParen = true;
      current += ch;
    } else if (ch === ")") {
      inParen = false;
      current += ch;
    } else if ((ch === "-" || ch === "," || ch === "=") && !inParen) {
      if (current) tokens.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);

  let rank = 1;
  for (const tok of tokens) {
    const nums = tok.match(/\d+/g);
    if (!nums || nums.length === 0) continue;
    for (const numStr of nums) {
      const horseNo = Number(numStr);
      if (Number.isInteger(horseNo) && horseNo >= 1 && !result.has(horseNo)) {
        result.set(horseNo, rank);
      }
    }
    rank += nums.length;
  }
  return result;
}

export interface ArchiveOddsIndex {
  winOddsByRace: Map<string, Map<number, number>>;
  trioOddsByRace: Map<string, number>;
}

/**
 * NARオッズCSVの1行を解析し、対象レースの単勝オッズ・的中三連複オッズを蓄積する。
 */
export function collectNarOddsLine(
  line: string,
  targetTrioCombos: ReadonlyMap<string, string>,
  index: ArchiveOddsIndex,
): void {
  if (!line) return;
  const cols = line.split(",");
  if (cols.length < 8) return;
  const track = cols[0]?.trim();
  if (!track || !isKeibaPracticeTrack(track)) return;
  const ticket = cols[3]?.trim();
  if (ticket !== "単勝" && ticket !== "３連複" && ticket !== "3連複") return;

  const date = formatYmd(cols[1] ?? "");
  const raceNumber = parsePositiveInt(cols[2]);
  if (!date || !raceNumber) return;
  const raceKey = `${date}|${track}|${raceNumber}`;
  const targetCombo = targetTrioCombos.get(raceKey);
  if (!targetCombo) return;

  const odds = parsePositiveFloat(cols[7]);
  if (odds == null) return;

  if (ticket === "単勝") {
    const horseNo = parsePositiveInt(cols[4]);
    if (horseNo == null) return;
    let map = index.winOddsByRace.get(raceKey);
    if (!map) {
      map = new Map<number, number>();
      index.winOddsByRace.set(raceKey, map);
    }
    map.set(horseNo, odds);
  } else {
    const n1 = parsePositiveInt(cols[4]);
    const n2 = parsePositiveInt(cols[5]);
    const n3 = parsePositiveInt(cols[6]);
    if (n1 == null || n2 == null || n3 == null) return;
    const combo = [n1, n2, n3].sort((a, b) => a - b).join("-");
    if (combo === targetCombo) {
      index.trioOddsByRace.set(raceKey, odds);
    }
  }
}

async function readOddsCsvFile(
  filePath: string,
  targetTrioCombos: ReadonlyMap<string, string>,
  index: ArchiveOddsIndex,
): Promise<void> {
  const rl = createInterface({
    input: createReadStream(filePath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  let isFirst = true;
  for await (const rawLine of rl) {
    const line = isFirst ? rawLine.replace(/^\uFEFF/, "") : rawLine;
    if (isFirst) {
      isFirst = false;
      if (!line.includes("賭式") && !line.includes("オッズ")) break;
      continue;
    }
    collectNarOddsLine(line, targetTrioCombos, index);
  }
}

async function loadArchiveOdds(
  narArchiveDir: string,
  targetTrioCombos: ReadonlyMap<string, string>,
): Promise<ArchiveOddsIndex> {
  const index: ArchiveOddsIndex = {
    winOddsByRace: new Map(),
    trioOddsByRace: new Map(),
  };
  let entries: string[];
  try {
    entries = await readdir(narArchiveDir);
  } catch {
    return index;
  }

  const zipFiles = entries.filter((f) => /_odds\.zip$/i.test(f)).sort();
  for (const zipName of zipFiles) {
    const tmp = await mkdtemp(path.join(tmpdir(), "keiba-practice-odds-"));
    try {
      await runExec(zipTar(), ["-xf", path.join(narArchiveDir, zipName), "-C", tmp]);
      const inner = (await readdir(tmp)).filter((f) => /\.csv$/i.test(f)).sort();
      for (const csvName of inner) {
        await readOddsCsvFile(path.join(tmp, csvName), targetTrioCombos, index);
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  const plainCsvs = entries.filter((f) => /_odds\.csv$/i.test(f)).sort();
  for (const csvName of plainCsvs) {
    await readOddsCsvFile(path.join(narArchiveDir, csvName), targetTrioCombos, index);
  }
  return index;
}

async function main() {
  const { values } = parseArgs({
    options: {
      "data-home": { type: "string" },
      "nar-csv-dir": { type: "string" },
      "nar-archive-dir": { type: "string" },
      origin: { type: "string", default: "http://127.0.0.1:8787" },
      "remote-core": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      "batch-size": { type: "string", default: "50" },
    },
  });

  const dataHome =
    values["data-home"] ??
    process.env.TURFLAB_HOME ??
    path.join(process.env.LOCALAPPDATA ?? process.cwd(), "TurfLab");
  const narCsvDir =
    values["nar-csv-dir"] ?? path.join(dataHome, "local-predictions", "nar-csv");
  const narArchiveDir =
    values["nar-archive-dir"] ?? path.join(dataHome, "local-predictions", "nar-archive");
  const coreOrigin = assertImportOrigin(
    values.origin!,
    values["remote-core"] === true || process.env.TURFLAB_REMOTE_CORE === "1",
  );
  const batchSize = Math.max(10, Math.min(500, Number(values["batch-size"]) || 200));

  const token = values["dry-run"]
    ? undefined
    : (await readFile(path.join(dataHome, ".dev.vars"), "utf8")).match(
        /^API_TOKEN="([0-9]{8}|[A-Za-z0-9_-]{24,})"\r?$/m,
      )?.[1];
  if (!values["dry-run"] && !token) throw new Error("API_TOKEN_MISSING");

  const manifest: ManifestEntry[] = JSON.parse(
    await readFile(path.join(narCsvDir, "manifest.json"), "utf8"),
  );

  interface RawRace {
    raceKey: string;
    date: string;
    track: string;
    raceNumber: number;
    raceName: string;
    raceClass: string | null;
    scheduledStartAt: string | null;
    surface: "ダート" | "芝";
    turn: string | null;
    distanceM: number;
    fieldSize: number;
    weather: string | null;
    going: string | null;
    cornerMaps: Map<number, number>[];
    horses: RawHorse[];
  }

  interface RawHorse {
    horseNumber: number;
    drawNumber: number | null;
    horseName: string;
    sex: string | null;
    age: number | null;
    jockey: string | null;
    weightKg: number | null;
    trainer: string | null;
    bodyWeightKg: number | null;
    bodyWeightChangeKg: number | null;
    totalRecord: string | null;
    trackRecord: string | null;
    distanceRecord: string | null;
    bestTime: string | null;
    finishPosition: number | null;
    finishTime: string | null;
    margin: string | null;
    last3f: number | null;
    popularity: number | null;
  }

  const allRaces = new Map<string, RawRace>();

  for (const entry of manifest) {
    if (entry.kind !== "race_conditions") continue;
    const rows = parseCsv(await readFile(path.join(narCsvDir, `${entry.sha256}.csv`), "utf8"));
    if (rows.length < 2) continue;
    const hdr = rows[0].map((h) => h.replace(/^\uFEFF/, "").trim());
    const col = (name: string) => hdr.indexOf(name);
    const iTrack = col("競馬場");
    const iDate = col("競走年月日");
    const iRaceNo = col("レース番号");
    const iTime = col("発走時刻");
    const iName = col("レース名");
    const iSurface = col("芝ダート区分");
    const iTurn = col("回り");
    const iDist = col("距離");
    const iField = col("頭数");
    const iCond = col("条件");
    const iWeather = col("天候");
    const iGoing = col("馬場");
    const iC1 = col("コーナー通過順1");
    const iC2 = col("コーナー通過順2");
    const iC3 = col("コーナー通過順3");
    const iC4 = col("コーナー通過順4");

    for (const r of rows.slice(1)) {
      if (r.length < 5) continue;
      const track = r[iTrack]?.trim();
      const date = formatYmd(r[iDate] ?? "");
      const raceNumber = parsePositiveInt(r[iRaceNo]);
      const distanceM = parsePositiveInt(r[iDist]);
      if (!track || !date || !raceNumber || !distanceM) continue;

      const raceKey = `${date}|${track}|${raceNumber}`;
      const cornerMaps = [iC1, iC2, iC3, iC4]
        .filter((idx) => idx >= 0)
        .map((idx) => parseCornerPositions(r[idx]))
        .filter((m) => m.size > 0);

      allRaces.set(raceKey, {
        raceKey,
        date,
        track,
        raceNumber,
        raceName: optStr(r[iName]) ?? `${raceNumber}R`,
        raceClass: optStr(r[iCond]),
        scheduledStartAt: iTime >= 0 ? formatStartAt(date, r[iTime] ?? "") : null,
        surface: r[iSurface]?.trim() === "芝" ? "芝" : "ダート",
        turn: optStr(r[iTurn]),
        distanceM,
        fieldSize: parsePositiveInt(r[iField]) ?? 0,
        weather: iWeather >= 0 ? optStr(r[iWeather]) : null,
        going: iGoing >= 0 ? optStr(r[iGoing]) : null,
        cornerMaps,
        horses: [],
      });
    }
  }

  const horseHistory = new Map<string, IndexedHorseRun[]>();

  for (const entry of manifest) {
    if (entry.kind !== "horse_results") continue;
    const rows = parseCsv(await readFile(path.join(narCsvDir, `${entry.sha256}.csv`), "utf8"));
    if (rows.length < 2) continue;
    const hdr = rows[0].map((h) => h.replace(/^\uFEFF/, "").trim());
    const col = (name: string) => hdr.indexOf(name);
    const iTrack = col("競馬場");
    const iDate = col("競走年月日");
    const iRaceNo = col("レース番号");
    const iDraw = col("枠番");
    const iHorseNo = col("馬番");
    const iHorseName = col("馬名");
    const iSex = col("性");
    const iAge = col("齢");
    const iJockey = col("騎手名");
    const iWeight = col("負担重量");
    const iTrainer = col("調教師");
    const iBodyWt = col("馬体重");
    const iBodyChg = col("馬体重増減");
    const iTotalRec = col("全成績");
    const iTrackRec = col("当競馬場成績");
    const iDistRec = col("うち当距離成績");
    const iBestTime = col("最高タイム");
    const iFinish = col("着順");
    const iTime = col("タイム");
    const iMargin = col("着差");
    const iLast3f = col("上がり3F");
    const iPop = col("人気");

    for (const r of rows.slice(1)) {
      if (r.length < 5) continue;
      const track = r[iTrack]?.trim();
      const date = formatYmd(r[iDate] ?? "");
      const raceNumber = parsePositiveInt(r[iRaceNo]);
      const horseNumber = parsePositiveInt(r[iHorseNo]);
      const horseName = optStr(r[iHorseName]);
      if (!track || !date || !raceNumber || !horseNumber || !horseName) continue;

      const raceKey = `${date}|${track}|${raceNumber}`;
      const race = allRaces.get(raceKey);
      if (!race) continue;

      const finishPosition = parsePositiveInt(r[iFinish]);
      const last3f = parsePositiveFloat(r[iLast3f]);

      race.horses.push({
        horseNumber,
        drawNumber: parsePositiveInt(r[iDraw]),
        horseName,
        sex: optStr(r[iSex]),
        age: parsePositiveInt(r[iAge]),
        jockey: optStr(r[iJockey]),
        weightKg: parsePositiveFloat(r[iWeight]),
        trainer: optStr(r[iTrainer]),
        bodyWeightKg: parsePositiveInt(r[iBodyWt]),
        bodyWeightChangeKg: parseSignedInt(r[iBodyChg]),
        totalRecord: optStr(r[iTotalRec]),
        trackRecord: optStr(r[iTrackRec]),
        distanceRecord: optStr(r[iDistRec]),
        bestTime: optStr(r[iBestTime]),
        finishPosition,
        finishTime: formatNarFinishTime(r[iTime]),
        margin: optStr(r[iMargin]),
        last3f,
        popularity: parsePositiveInt(r[iPop]),
      });

      const corners = race.cornerMaps
        .map((m) => m.get(horseNumber))
        .filter((pos): pos is number => pos !== undefined);

      const histList = horseHistory.get(horseName) ?? [];
      histList.push({
        date,
        track,
        raceNumber,
        distanceM: race.distanceM,
        surface: race.surface,
        fieldSize: race.fieldSize || null,
        finish: finishPosition,
        corners,
        last3f,
      });
      horseHistory.set(horseName, histList);
    }
  }

  for (const list of horseHistory.values()) {
    list.sort((a, b) => b.date.localeCompare(a.date) || b.raceNumber - a.raceNumber);
  }

  const eligibleRaw: RawRace[] = [];
  for (const race of allRaces.values()) {
    if (!isKeibaPracticeTrack(race.track)) continue;
    if (race.horses.length < 5) continue;
    const f1 = race.horses.filter((h) => h.finishPosition === 1);
    const f2 = race.horses.filter((h) => h.finishPosition === 2);
    const f3 = race.horses.filter((h) => h.finishPosition === 3);
    if (f1.length !== 1 || f2.length !== 1 || f3.length !== 1) continue;
    eligibleRaw.push(race);
  }

  const splitMap = assignChronologicalSplits(
    eligibleRaw.map((r) => ({ id: `${r.date}-${r.track}-${r.raceNumber}`, date: r.date })),
  );

  const targetTrioCombos = new Map<string, string>();
  for (const race of eligibleRaw) {
    const f1 = race.horses.find((h) => h.finishPosition === 1)!;
    const f2 = race.horses.find((h) => h.finishPosition === 2)!;
    const f3 = race.horses.find((h) => h.finishPosition === 3)!;
    const combo = [f1.horseNumber, f2.horseNumber, f3.horseNumber].sort((a, b) => a - b).join("-");
    targetTrioCombos.set(race.raceKey, combo);
  }
  const oddsIndex = await loadArchiveOdds(narArchiveDir, targetTrioCombos);

  const records: KeibaPracticeRaceRecord[] = eligibleRaw.map((race) => {
    const raceId = `${race.date}-${race.track}-${race.raceNumber}`;
    const f1 = race.horses.find((h) => h.finishPosition === 1)!;
    const f2 = race.horses.find((h) => h.finishPosition === 2)!;
    const f3 = race.horses.find((h) => h.finishPosition === 3)!;
    const top3: [number, number, number] = [f1.horseNumber, f2.horseNumber, f3.horseNumber];
    const trioCombination = [...top3].sort((a, b) => a - b).join("-");
    const raceWinOdds = oddsIndex.winOddsByRace.get(race.raceKey);
    const trioOdds = oddsIndex.trioOddsByRace.get(race.raceKey) ?? null;
    const trioPayoutPer100 = trioOdds != null ? Math.round(trioOdds * 100) : null;
    const firstWinOdds = raceWinOdds?.get(f1.horseNumber) ?? null;
    const winPayoutPer100 = firstWinOdds != null ? Math.round(firstWinOdds * 100) : null;

    const horses: KeibaPracticeHorseRecord[] = race.horses
      .slice()
      .sort((a, b) => a.horseNumber - b.horseNumber)
      .map((h) => {
        const priorRuns: KeibaPriorRunSummary[] = (horseHistory.get(h.horseName) ?? [])
          .filter((run) => run.date < race.date)
          .slice(0, 5)
          .map((run) => ({
            date: run.date,
            track: run.track,
            distanceM: run.distanceM,
            surface: run.surface,
            fieldSize: run.fieldSize,
            finish: run.finish,
            corners: run.corners,
            last3f: run.last3f,
          }));
        return {
          horseNumber: h.horseNumber,
          drawNumber: h.drawNumber,
          horseName: h.horseName,
          sex: h.sex,
          age: h.age,
          jockey: h.jockey,
          weightKg: h.weightKg,
          trainer: h.trainer,
          bodyWeightKg: h.bodyWeightKg,
          bodyWeightChangeKg: h.bodyWeightChangeKg,
          totalRecord: h.totalRecord,
          trackRecord: h.trackRecord,
          distanceRecord: h.distanceRecord,
          bestTime: h.bestTime,
          estimatedRunningStyle: estimateRunningStyleFromCorners(priorRuns),
          priorRuns,
          finishPosition: h.finishPosition,
          finishTime: h.finishTime,
          margin: h.margin,
          last3f: h.last3f,
          corners: race.cornerMaps
            .map((m) => m.get(h.horseNumber))
            .filter((pos): pos is number => pos !== undefined),
          popularity: h.popularity,
          winOdds: raceWinOdds?.get(h.horseNumber) ?? null,
        };
      });

    fillPopularityFromWinOdds(horses);

    const isFinalRace = isKeibaFinalRace(race.raceName, race.raceClass);
    const excludeFromTraining =
      trioPayoutPer100 != null && trioPayoutPer100 > KEIBA_TRAINING_PAYOUT_THRESHOLD_YEN;

    return {
      raceId,
      date: race.date,
      track: race.track as KeibaPracticeRaceRecord["track"],
      raceNumber: race.raceNumber,
      raceName: race.raceName,
      raceClass: race.raceClass,
      scheduledStartAt: race.scheduledStartAt,
      surface: race.surface,
      turn: race.turn,
      distanceM: race.distanceM,
      fieldSize: race.fieldSize || horses.length,
      weather: race.weather,
      going: race.going,
      isFinalRace,
      excludeFromTraining,
      trainingExclusionReason: excludeFromTraining ? "trio_payout_over_11000" : null,
      split: splitMap.get(raceId) ?? "train",
      horses,
      officialResult: {
        top3,
        trioCombination,
        trioOdds,
        trioPayoutPer100,
        winPayoutPer100,
      },
    };
  });

  records.sort((a, b) => a.date.localeCompare(b.date) || a.track.localeCompare(b.track) || a.raceNumber - b.raceNumber);

  if (values["dry-run"]) {
    const byTrack: Record<string, number> = {};
    const bySplit: Record<string, number> = {};
    const completenessLevels: Record<string, number> = {};
    const styleCounts: Record<string, number> = {};
    let withTrioPayout = 0;
    let withWinPayout = 0;
    for (const r of records) {
      byTrack[r.track] = (byTrack[r.track] ?? 0) + 1;
      bySplit[r.split] = (bySplit[r.split] ?? 0) + 1;
      if (r.officialResult.trioPayoutPer100 != null) withTrioPayout++;
      if (r.officialResult.winPayoutPer100 != null) withWinPayout++;
      const comp = assessKeibaRaceDataCompleteness(r);
      completenessLevels[comp.level] = (completenessLevels[comp.level] ?? 0) + 1;
      for (const h of r.horses) {
        styleCounts[h.estimatedRunningStyle] = (styleCounts[h.estimatedRunningStyle] ?? 0) + 1;
      }
    }
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          totalEligible: records.length,
          withTrioPayout,
          withWinPayout,
          byTrack,
          bySplit,
          completenessLevels,
          styleCounts,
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
  for (let i = 0; i < records.length; i += batchSize) {
    const chunk = records.slice(i, i + batchSize);
    const res = await fetch(`${coreOrigin}/api/keiba/practice/import`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ races: chunk }),
      redirect: "error",
      signal: AbortSignal.timeout(30000),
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
        totalEligible: records.length,
        imported: totalImported,
        skipped: totalSkipped,
        historyUpdated: totalHistoryUpdated,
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
