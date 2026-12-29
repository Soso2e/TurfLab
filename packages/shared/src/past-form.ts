/**
 * 近走の読み取りと評価。予想AIへ渡す文面、総合窓口の点数、距離が合わない馬の判定で同じものを使う。
 * 調査で読んだ近走（finish / corners）と保存済みの成績（finish_position / corner_positions_json）は
 * 列名が違うので、必ず toPastRun を通す。オッズと人気は読まない。
 * 重みと判定の根拠は docs/past-form.md。
 */
import { detectJurisdiction, normalizeSurface, normalizeTrackName } from "./course-catalog";
import { runningStyle, type RunningStyle } from "./run-record";

export const PAST_FORM_VERSION = "past-form-v1";
export const PAST_FORM_RUNS = 5;

export interface PastRun {
  date: string;
  track: string | null;
  surface: "ダート" | "芝" | "障害" | null;
  distance_m: number | null;
  going: string | null;
  race_class: string | null;
  finish: number | null;
  field_size: number | null;
  corners: number[];
  time_s: number | null;
  last_3f_s: number | null;
}

const count = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null);
const amount = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
const text = (v: unknown): string | null =>
  typeof v === "string" && v.trim() && !["不明", "未確認", "unknown"].includes(v.trim()) ? v.trim() : null;

export function toPastRun(raw: unknown): PastRun | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const date = text(r.date_jst ?? r.run_date_jst ?? r.race_date_jst);
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const field_size = count(r.field_size);
  const finish = count(r.finish ?? r.finish_position ?? r.rank);
  const corners = r.corners ?? r.corner_positions_json;
  const surface = text(r.surface);
  const track = text(r.track ?? r.track_name);
  return {
    date,
    track: track ? normalizeTrackName(track) : null,
    surface: surface ? normalizeSurface(surface) : null,
    distance_m: count(r.distance_m),
    going: text(r.going),
    race_class: text(r.race_class),
    // 頭数より大きい着順は読み違いなので使わない。
    finish: finish !== null && field_size !== null && finish > field_size ? null : finish,
    field_size,
    corners: Array.isArray(corners) && corners.every((c) => count(c) !== null) ? (corners as number[]) : [],
    time_s: amount(r.finish_time_s),
    last_3f_s: amount(r.last_3f_s),
  };
}

/** 同じ日の走は1つにまとめ、先に渡した側の値を優先して欠けだけを埋める。対象日以降の成績は捨てる。 */
export function collectPastRuns(before: string, ...lists: unknown[][]): PastRun[] {
  const byDate = new Map<string, PastRun>();
  for (const raw of lists.flat()) {
    const run = toPastRun(raw);
    if (!run || run.date >= before) continue;
    const old = byDate.get(run.date);
    byDate.set(run.date, old ? {
      date: old.date,
      track: old.track ?? run.track,
      surface: old.surface ?? run.surface,
      distance_m: old.distance_m ?? run.distance_m,
      going: old.going ?? run.going,
      race_class: old.race_class ?? run.race_class,
      finish: old.finish ?? run.finish,
      field_size: old.field_size ?? run.field_size,
      corners: old.corners.length ? old.corners : run.corners,
      time_s: old.time_s ?? run.time_s,
      last_3f_s: old.last_3f_s ?? run.last_3f_s,
    } : run);
  }
  return [...byDate.values()].sort((a, b) => b.date.localeCompare(a.date)).slice(0, PAST_FORM_RUNS);
}

/** 相対着順。0が1着、1が最下位。 */
const relative = (r: PastRun): number | null =>
  r.finish !== null && r.field_size !== null && r.field_size > 1 ? Math.min(1, (r.finish - 1) / (r.field_size - 1)) : null;
/** 最初に記録されたコーナーでの相対位置。0が先頭。 */
const earlyPosition = (r: PastRun): number | null =>
  r.corners.length && r.field_size !== null && r.field_size >= 5 ? Math.min(1, (r.corners[0]! - 1) / (r.field_size - 1)) : null;

/** 前につけたのに、着順が後ろ4割まで下がった走。 */
export function isFade(r: PastRun): boolean {
  const early = earlyPosition(r), rel = relative(r);
  return early !== null && rel !== null && early <= 1 / 3 && rel >= 0.6;
}

const course = (r: PastRun) =>
  `${r.track ?? ""}${r.surface === "ダート" ? "ダ" : r.surface === "芝" ? "芝" : ""}${r.distance_m ? `${r.distance_m}m` : ""}`;
const placing = (r: PastRun) =>
  r.finish !== null ? `${r.finish}着${r.field_size ? `/${r.field_size}頭` : ""}` : "着順未確認";

export function describePastRuns(runs: PastRun[]): string | null {
  return runs.length ? runs.map((r) => [
    r.date, course(r), r.race_class, r.going, placing(r),
    r.time_s ? `${r.time_s.toFixed(1)}秒` : null,
    r.last_3f_s ? `上がり${r.last_3f_s.toFixed(1)}` : null,
    r.corners.length ? `通過${r.corners.join("-")}` : null,
    isFade(r) ? "先行して失速" : null,
  ].filter(Boolean).join(" ")).join(" / ") : null;
}

/** 通過順が読めた近走の脚質。直近を優先し、同数なら新しい走の脚質。 */
export function usualStyle(runs: PastRun[]): string | null {
  const styles = runs.map((r) => runningStyle(r.corners, r.field_size)).filter((s): s is RunningStyle => s !== null);
  if (!styles.length) return null;
  const tally = new Map<RunningStyle, number>();
  for (const s of styles) tally.set(s, (tally.get(s) ?? 0) + 1);
  const [best, n] = [...tally].sort((a, b) => b[1] - a[1] || styles.indexOf(a[0]) - styles.indexOf(b[0]))[0]!;
  return `${best}（通過順の分かる${styles.length}走中${n}走）`;
}

/** 近い距離とみなす幅。今回より200m短い距離から上。 */
const NEAR_M = 200;
const GOOD = 0.35;
const POOR = 0.6;

/**
 * 距離が合わない馬の判定。前走から200m以上の延長で、近い距離以上では一度も好走も善戦もなく、
 * 短い距離でだけ上位に来ている馬。該当馬は過去データで1着3%・3着内17%（docs/past-form.md）。
 * 近い距離の経験が無いだけの馬は「未経験」であり、ここには含めない。
 */
export function distanceRisk(runs: PastRun[], distance: number | null): string | null {
  const last = runs.find((r) => r.distance_m !== null);
  if (!distance || !last || distance - last.distance_m! < NEAR_M) return null;
  const known = runs.filter((r) => r.distance_m !== null && relative(r) !== null);
  const near = known.filter((r) => r.distance_m! >= distance - NEAR_M);
  const shorter = known.filter((r) => r.distance_m! < distance - NEAR_M && relative(r)! <= GOOD);
  if (!near.length || !shorter.length || near.some((r) => relative(r)! < POOR)) return null;
  const evidence = near.map((r) => `${r.date} ${course(r)}で${placing(r)}${isFade(r) ? `（通過${r.corners.join("-")}から失速）` : ""}`).join("、");
  return `前走${last.distance_m}mから${distance - last.distance_m!}m延長。近い距離では${evidence}。好走は${Math.max(...shorter.map((r) => r.distance_m!))}m以下だけ`;
}

function distanceRecord(runs: PastRun[], distance: number | null): string | null {
  const known = runs.filter((r) => r.distance_m !== null);
  if (!distance || !known.length) return null;
  const change = distance - known[0]!.distance_m!;
  const list = (label: string, group: PastRun[]) =>
    `${label}: ${group.length ? group.map((r) => `${r.distance_m}m ${placing(r)}`).join("、") : "近走に経験なし"}`;
  return [
    change === 0 ? "前走と同じ距離" : `前走から${Math.abs(change)}m${change > 0 ? "延長" : "短縮"}`,
    list(`近い距離（±${NEAR_M}m）`, known.filter((r) => Math.abs(r.distance_m! - distance) <= NEAR_M)),
    ...(known.some((r) => r.distance_m! > distance + NEAR_M) ? [list("より長い距離", known.filter((r) => r.distance_m! > distance + NEAR_M))] : []),
  ].join("。");
}

export interface PastFormFields {
  recent_runs: string | null;
  running_style: string | null;
  aptitude: string | null;
  distance_record: string | null;
  distance_risk: string | null;
}

/** 予想AIの出走馬データ表に入れる文。読めていない項目は null のままにする。 */
export function pastFormFields(
  runs: PastRun[],
  race: { track: string; distance_m: number | null; going: string | null },
): PastFormFields {
  const track = normalizeTrackName(race.track);
  const placed = runs.filter((r) => r.finish !== null);
  const record = (label: string, group: PastRun[]) =>
    `${label}: ${group.length ? group.map(placing).join("、") : "近走に経験なし"}`;
  const wet = (g: string | null) => g === "重" || g === "不良";
  return {
    recent_runs: describePastRuns(runs),
    running_style: usualStyle(runs),
    aptitude: placed.length ? [
      record(`${track}`, placed.filter((r) => r.track === track)),
      ...(race.going ? [record(wet(race.going) ? "重・不良" : "良・稍重", placed.filter((r) => r.going !== null && wet(r.going) === wet(race.going)))] : []),
    ].join("。") : null,
    distance_record: distanceRecord(runs, race.distance_m),
    distance_risk: distanceRisk(runs, race.distance_m),
  };
}

/* ---------------- 点数 ---------------- */

/** 地方競馬の全出走馬の走破時計の中央値（秒）。2026年6月〜9月9日、60走以上あるコースだけ。 */
const STANDARD_TIMES: Record<string, Record<number, number>> = {
  佐賀: { 900: 56.8, 1300: 87.1, 1400: 93.0, 1750: 118.2 },
  名古屋: { 920: 57.2, 1400: 91.1, 1500: 98.7, 1700: 111.8, 2000: 133.8 },
  園田: { 820: 51.8, 1230: 81.9, 1400: 93.9, 1700: 115.0, 1870: 127.6 },
  大井: { 1200: 75.3, 1400: 89.3, 1600: 104.4, 1800: 116.3, 2000: 129.7, 2400: 161.8 },
  川崎: { 900: 56.3, 1400: 94.0, 1500: 98.9, 1600: 105.9, 2000: 136.9 },
  水沢: { 850: 51.9, 1300: 84.6, 1400: 90.2, 1600: 103.7 },
  浦和: { 800: 48.5, 1300: 85.4, 1400: 90.6, 1500: 97.5, 2000: 133.0 },
  盛岡: { 1000: 61.2, 1200: 74.6, 1400: 87.5, 1600: 99.8 },
  笠松: { 800: 51.6, 1400: 93.1, 1580: 106.9 },
  船橋: { 1000: 63.0, 1200: 77.4, 1500: 100.3, 1600: 105.6, 1800: 119.5, 2200: 149.9 },
  金沢: { 900: 57.8, 1400: 94.6, 1500: 101.5, 1700: 114.0 },
  門別: { 1000: 63.5, 1100: 70.3, 1200: 76.2, 1500: 99.7, 1600: 106.7, 1700: 113.4, 1800: 119.8 },
  高知: { 800: 50.2, 1300: 86.1, 1400: 92.9, 1600: 108.7 },
};

/** 標準より1000mあたり何秒速いか。標準の無いコースと芝は null。 */
function timeAdvantage(r: PastRun): number | null {
  // 芝もある盛岡は、ダートと確認できた走だけを比べる。
  if (r.surface === null ? r.track === "盛岡" : r.surface !== "ダート") return null;
  const standard = r.track && r.distance_m ? STANDARD_TIMES[r.track]?.[r.distance_m] : undefined;
  if (!standard || !r.time_s) return null;
  return Math.max(-3, Math.min(3, ((standard - r.time_s) / r.distance_m!) * 1000));
}

/** 2026-07-15〜09-09の2,253Rで決め、09-10〜10-12の1,400Rで確かめた重み。結果を見て書き換えない。 */
const WEIGHTS = {
  timed: { form: 1.784, early: -1.339, rested: 0.152, time: 0.816, stretch400: -0.287, frontStretch: -0.676 },
  untimed: { form: 2.8, early: -1.435, rested: 0.279, time: 0, stretch400: -0.139, frontStretch: -0.494 },
};
const POINTS = 15;
export const FORM_MIN_KNOWN = 0.7;

export interface ConditionScores {
  /** 着順の読めた馬の点数。読めない馬は平均の50点とし、known を false にする。 */
  scores: { score: number; known: boolean }[];
  known: number;
  /** 時計も使えたか。使えないときは時計なしの重みで計算する。 */
  timed: boolean;
}

/**
 * 今回の距離に近い走と新しい走を重く見た着順、位置取り、時計、距離延長から、出走馬どうしを比べる点数。
 * 50点がそのレースの平均。5頭に満たない比較や確率としては使わない。
 */
export function conditionScores(horses: PastRun[][], race: { date: string; distance_m: number | null }): ConditionScores {
  const usable = horses.map((runs) => runs.filter((r) => relative(r) !== null));
  const known = usable.filter((runs) => runs.length).length;
  const withTime = usable.filter((runs) => runs.some((r) => timeAdvantage(r) !== null)).length;
  const timed = known > 0 && withTime / horses.length >= FORM_MIN_KNOWN;
  const w = timed ? WEIGHTS.timed : WEIGHTS.untimed;
  const distance = race.distance_m;
  const values = usable.map((runs) => {
    if (!runs.length) return null;
    const closeness = (r: PastRun) => (distance && r.distance_m ? Math.exp(-Math.abs(r.distance_m - distance) / 800) : 0.5);
    const formWeights = runs.map((r, i) => 0.7 ** i * closeness(r));
    const form = 1 - (2 * (sum(runs.map((r, i) => relative(r)! * formWeights[i]!)) + 0.5)) / (sum(formWeights) + 1);
    const early = runs.slice(0, 3).map(earlyPosition).filter((v): v is number => v !== null);
    const position = (0.5 + sum(early)) / (early.length + 1) - 0.5;
    let time = 0, timeWeight = 0;
    runs.forEach((r, i) => {
      const advantage = timeAdvantage(r);
      if (advantage === null) return;
      const weight = 0.8 ** i * closeness(r);
      time += advantage * weight;
      timeWeight += weight;
    });
    const stretch = distance && runs[0]!.distance_m ? distance - runs[0]!.distance_m : 0;
    const days = (Date.parse(race.date) - Date.parse(runs[0]!.date)) / 86_400_000;
    return w.form * form + w.early * position + (days > 90 ? w.rested : 0) + w.time * (time / (timeWeight + 0.5)) +
      (stretch >= 400 ? w.stretch400 : 0) + w.frontStretch * (Math.min(Math.max(stretch, 0), 600) / 600) * -position;
  });
  const present = values.filter((v): v is number => v !== null);
  const average = present.length ? sum(present) / present.length : 0;
  return {
    scores: values.map((v) => ({
      score: v === null ? 50 : Math.round(Math.max(0, Math.min(100, 50 + POINTS * (v - average))) * 10) / 10,
      known: v !== null,
    })),
    known,
    timed,
  };
}
const sum = (v: number[]) => v.reduce((a, b) => a + b, 0);

/** 重みは地方競馬だけで決めたため、中央競馬とばんえいの指数には使わない。 */
export const supportsIndex = (track: string) => detectJurisdiction(track) === "NAR" && normalizeTrackName(track) !== "帯広";

export const INDEX_NOTE = "指数は近走の着順・時計・位置取り・距離から計算した点数（50がこのレースの平均、確率ではない）";
