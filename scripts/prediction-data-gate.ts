import { obj, rows, type Row } from "../packages/shared/src/domain";

export const GATE_VERSION = "prediction-data-gate-v1";
export const MIN_RECENT_RUNS = 3;
export const MIN_CORNER_RUNS = 3;
export const MIN_SAME_DAY_RACES = 3;
export const MIN_SAME_DAY_RUNNERS = 18;
export const DEFAULT_MIN_MINUTES_FOR_FILL = 10;

export type GateStatus = "ready" | "fill_required" | "provisional" | "skip";

export interface MissingItem {
  scope: "race" | "horse";
  horse_number: number | null;
  horse_name: string | null;
  item:
    | "race_condition"
    | "going"
    | "entry_basic"
    | "recent_runs"
    | "corner_positions"
    | "same_day_bias"
    | "new_distance"
    | "new_track";
  required: boolean;
  current: number | string | null;
  needed: number | string | null;
  reason: string;
  query_hint: string;
}

export interface HorseDataAudit {
  horse_number: number;
  horse_name: string;
  runs_with_finish: number;
  runs_with_corners: number;
  runs_at_track: number;
  runs_at_distance: number;
  is_new_track: boolean;
  is_new_distance: boolean;
  missing_required: boolean;
}

export interface SameDayBiasStatus {
  status: "observed" | "insufficient" | "missing";
  races: number;
  runners: number;
  eligible: boolean;
}

export interface PredictionDataGateResult {
  version: typeof GATE_VERSION;
  status: GateStatus;
  ready: boolean;
  minutes_to_start: number | null;
  missing: MissingItem[];
  horses: HorseDataAudit[];
  same_day_bias: SameDayBiasStatus;
  summary_markdown: string;
}

export interface GateOptions {
  now?: string | Date;
  trends?: Row | null;
  minMinutesForFill?: number;
  allowProvisional?: boolean;
}

const normTrack = (value: unknown) =>
  String(value ?? "")
    .normalize("NFKC")
    .replace(/\s+/gu, "")
    .replace(/競馬場$/u, "");

const hasCorners = (run: Row) =>
  Array.isArray(run.corners) && run.corners.length > 0;

function readSameDayBias(trends: Row | null | undefined): SameDayBiasStatus {
  if (!trends) {
    return { status: "missing", races: 0, runners: 0, eligible: false };
  }
  const bias = obj(trends.track_bias ?? trends);
  const races = Number(bias.races ?? bias.sample_races ?? 0);
  const runners = Number(bias.runners ?? bias.sample_runners ?? 0);
  const eligible =
    bias.eligible === true ||
    (races >= MIN_SAME_DAY_RACES && runners >= MIN_SAME_DAY_RUNNERS);
  if (eligible) {
    return { status: "observed", races, runners, eligible: true };
  }
  if (races > 0 || runners > 0) {
    return { status: "insufficient", races, runners, eligible: false };
  }
  return { status: "missing", races: 0, runners: 0, eligible: false };
}

function statusIcon(ok: boolean, warn = false): string {
  if (ok) return "✅";
  return warn ? "⚠️" : "❌";
}

export function formatGateMarkdown(result: PredictionDataGateResult): string {
  const raceMissing = result.missing.filter((m) => m.scope === "race");
  const goingMissing = raceMissing.some((m) => m.item === "going");
  const condMissing = raceMissing.some((m) => m.item === "race_condition");
  const entryMissing = result.missing.some((m) => m.item === "entry_basic");
  const runsShort = result.horses.filter((h) => h.runs_with_finish < MIN_RECENT_RUNS);
  const cornersShort = result.horses.filter((h) => h.runs_with_corners < MIN_CORNER_RUNS);
  const newDist = result.horses.filter((h) => h.is_new_distance);

  const runMemo =
    !runsShort.length && !cornersShort.length
      ? `全${result.horses.length}頭で3走以上・通過順付き`
      : `不足: 成績${runsShort.length}頭 / 通過順${cornersShort.length}頭（馬番: ${[
          ...new Set([...runsShort, ...cornersShort].map((h) => h.horse_number)),
        ]
          .sort((a, b) => a - b)
          .join(",")}）`;

  const biasMemo =
    result.same_day_bias.status === "observed"
      ? `${result.same_day_bias.races}R / ${result.same_day_bias.runners}頭`
      : result.same_day_bias.status === "insufficient"
        ? `標本不足（${result.same_day_bias.races}R / ${result.same_day_bias.runners}頭）— 一般論補正禁止`
        : "未取得（通過順なし）— 一般論補正禁止";

  const newDistMemo = newDist.length
    ? `初距離あり（馬番: ${newDist.map((h) => h.horse_number).join(",")}）— 軸固定注意`
    : "確認済み（全頭経験あり）";

  const rowsMd = [
    `| レース条件・馬場 | ${statusIcon(!condMissing && !goingMissing, !condMissing && goingMissing)} | ${
      condMissing
        ? "基本条件に欠損あり"
        : goingMissing
          ? "馬場状態の公式表示なし"
          : "確認済み"
    } |`,
    `| 全出走馬の基本情報 | ${statusIcon(!entryMissing)} | ${
      entryMissing
        ? "一部出走馬に基本情報欠損"
        : `有効${result.horses.length}頭確認済み`
    } |`,
    `| 全頭の近走3走（通過順付き） | ${statusIcon(!runsShort.length && !cornersShort.length, runsShort.length > 0 || cornersShort.length > 0)} | ${runMemo} |`,
    `| 当日同場の既確定R（通過順） | ${statusIcon(result.same_day_bias.status === "observed", result.same_day_bias.status === "insufficient")} | ${biasMemo} |`,
    `| 未経験条件の確認 | ${statusIcon(!newDist.length, newDist.length > 0)} | ${newDistMemo} |`,
  ];

  return [
    `### データ充足ステータス（gate: \`${result.status}\`）`,
    "| 項目 | 状態 | 根拠・メモ |",
    "| --- | :---: | --- |",
    ...rowsMd,
  ].join("\n");
}

/**
 * Checks whether a race pack meets the pre-prediction data requirements from
 * docs/prediction-data-acquisition-flow.md. Pure function: never mutates the
 * pack or infers missing values.
 */
export function evaluatePredictionDataGate(
  pack: Row,
  options: GateOptions = {},
): PredictionDataGateResult {
  const race = obj(pack.race ?? {});
  const course = obj(pack.course ?? {});
  const trackObj = obj(pack.track ?? {});
  const research = obj(pack.research ?? {});
  const trackNameRaw = String(trackObj.name ?? "").trim();
  const trackNorm = normTrack(trackNameRaw);
  const raceDate = String(race.race_date_jst ?? "").trim();
  const raceNo = race.race_number;
  const distance = typeof course.distance_m === "number" ? course.distance_m : null;
  const surface = typeof course.surface === "string" ? course.surface : null;
  const startRaw = typeof race.scheduled_start_at === "string" ? race.scheduled_start_at : null;
  const startMs = startRaw ? Date.parse(startRaw) : Number.NaN;
  const nowMs = options.now
    ? options.now instanceof Date
      ? options.now.getTime()
      : Date.parse(options.now)
    : Number.NaN;
  const minutesToStart =
    Number.isFinite(startMs) && Number.isFinite(nowMs)
      ? Math.round((startMs - nowMs) / 60_000)
      : null;

  const missing: MissingItem[] = [];

  if (!raceDate || !trackNameRaw || raceNo == null || distance == null || !surface || !startRaw) {
    missing.push({
      scope: "race",
      horse_number: null,
      horse_name: null,
      item: "race_condition",
      required: true,
      current: `${raceDate || "?"}|${trackNameRaw || "?"}|${raceNo ?? "?"}R`,
      needed: "date/track/race_no/distance/surface/start",
      reason: "レース基本条件に欠損があります",
      query_hint: `${raceDate} ${trackNameRaw} ${raceNo ?? ""}R 出走表`,
    });
  }

  if (research.going == null || String(research.going).trim() === "") {
    missing.push({
      scope: "race",
      horse_number: null,
      horse_name: null,
      item: "going",
      required: true,
      current: null,
      needed: "公式馬場状態（良/稍重/重/不良）",
      reason: "当日の公式馬場状態が未取得です",
      query_hint: `${raceDate} ${trackNameRaw} ${raceNo ?? ""}R 馬場状態`,
    });
  }

  const activeEntries = rows(pack.entries ?? []).filter((e) => e.status === "active");
  const researchHorses = rows(research.horses ?? []);
  const horses: HorseDataAudit[] = [];

  for (const entry of activeEntries) {
    const horseNumber = Number(entry.horse_number);
    const horseName = String(entry.horse_name ?? "").trim();
    const jockeyName = String(entry.jockey_name ?? "").trim();
    const entryOk =
      Number.isInteger(horseNumber) &&
      horseNumber > 0 &&
      horseName.length > 0 &&
      jockeyName.length > 0;
    if (!entryOk) {
      missing.push({
        scope: "horse",
        horse_number: Number.isInteger(horseNumber) ? horseNumber : null,
        horse_name: horseName || null,
        item: "entry_basic",
        required: true,
        current: `${horseName || "?"}/${jockeyName || "?"}`,
        needed: "馬番・馬名・騎手名",
        reason: "出走馬の基本情報が不足しています",
        query_hint: `${raceDate} ${trackNameRaw} ${raceNo ?? ""}R 出馬表 ${horseNumber}番`,
      });
    }

    const rHorse = researchHorses.find((h) => Number(h.horse_number) === horseNumber);
    const runs = rows(rHorse?.recent_runs ?? []);
    const runsWithFinish = runs.filter((r) => r.finish != null).length;
    const runsWithCorners = runs.filter(hasCorners).length;
    const atTrack = runs.filter((r) => normTrack(r.track) === trackNorm);
    const atDistance =
      distance != null ? atTrack.filter((r) => Number(r.distance_m) === distance) : [];
    const isNewTrack = runs.length > 0 && atTrack.length === 0;
    const isNewDistance = runs.length > 0 && distance != null && atDistance.length === 0;

    let missingRequired = !entryOk;

    if (runsWithFinish < MIN_RECENT_RUNS) {
      missingRequired = true;
      missing.push({
        scope: "horse",
        horse_number: horseNumber,
        horse_name: horseName || null,
        item: "recent_runs",
        required: true,
        current: runsWithFinish,
        needed: MIN_RECENT_RUNS,
        reason: `着順付きの近走が${runsWithFinish}走のみ（基準${MIN_RECENT_RUNS}走）`,
        query_hint: `${horseName} ${trackNameRaw} 近走 成績`,
      });
    }

    if (runsWithCorners < MIN_CORNER_RUNS) {
      missingRequired = true;
      missing.push({
        scope: "horse",
        horse_number: horseNumber,
        horse_name: horseName || null,
        item: "corner_positions",
        required: true,
        current: runsWithCorners,
        needed: MIN_CORNER_RUNS,
        reason: `コーナー通過順付きの近走が${runsWithCorners}走のみ（1走だけでの脚質断定を禁止）`,
        query_hint: `${horseName} ${trackNameRaw} 通過順 成績`,
      });
    }

    if (isNewTrack) {
      missing.push({
        scope: "horse",
        horse_number: horseNumber,
        horse_name: horseName || null,
        item: "new_track",
        required: false,
        current: 0,
        needed: 1,
        reason: `取得済み近走に${trackNameRaw}競馬場の出走歴なし（未経験扱い）`,
        query_hint: `${horseName} ${trackNameRaw} 出走歴`,
      });
    }

    if (isNewDistance) {
      missing.push({
        scope: "horse",
        horse_number: horseNumber,
        horse_name: horseName || null,
        item: "new_distance",
        required: false,
        current: 0,
        needed: 1,
        reason: `取得済み近走に${trackNameRaw}${distance}mの出走歴なし（軸固定時は確信度に注意）`,
        query_hint: `${horseName} ${distance}m 成績`,
      });
    }

    horses.push({
      horse_number: horseNumber,
      horse_name: horseName,
      runs_with_finish: runsWithFinish,
      runs_with_corners: runsWithCorners,
      runs_at_track: atTrack.length,
      runs_at_distance: atDistance.length,
      is_new_track: isNewTrack,
      is_new_distance: isNewDistance,
      missing_required: missingRequired,
    });
  }

  const sameDayBias = readSameDayBias(options.trends);
  if (sameDayBias.status !== "observed") {
    missing.push({
      scope: "race",
      horse_number: null,
      horse_name: null,
      item: "same_day_bias",
      required: false,
      current: `${sameDayBias.races}R/${sameDayBias.runners}頭`,
      needed: `${MIN_SAME_DAY_RACES}R/${MIN_SAME_DAY_RUNNERS}頭`,
      reason:
        sameDayBias.status === "insufficient"
          ? "当日同場の通過順データが標本不足のため傾向判断不可（一般論補正禁止）"
          : "当日同場の既確定Rの通過順が未取得（一般論補正禁止）",
      query_hint: `${raceDate} ${trackNameRaw} 結果 通過順`,
    });
  }

  const hasRequiredMissing = missing.some((m) => m.required);
  const minMinutes = options.minMinutesForFill ?? DEFAULT_MIN_MINUTES_FOR_FILL;
  const allowProvisional = options.allowProvisional ?? true;

  let status: GateStatus;
  if (!activeEntries.length) {
    status = "skip";
  } else if (!hasRequiredMissing) {
    status = "ready";
  } else if (minutesToStart != null && minutesToStart <= 0) {
    status = "skip";
  } else if (minutesToStart != null && minutesToStart < minMinutes) {
    status = allowProvisional ? "provisional" : "skip";
  } else {
    status = "fill_required";
  }

  const partial: PredictionDataGateResult = {
    version: GATE_VERSION,
    status,
    ready: status === "ready",
    minutes_to_start: minutesToStart,
    missing,
    horses,
    same_day_bias: sameDayBias,
    summary_markdown: "",
  };
  partial.summary_markdown = formatGateMarkdown(partial);
  return partial;
}
