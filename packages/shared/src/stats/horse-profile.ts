// 馬図鑑: one horse's stored runs → "what kind of horse is this".
// Pure code: no network, no clock. Descriptive only: nothing here feeds the
// prediction score, and popularity / odds are never used to judge ability.
//
// A trait is stated only from TRAIT_MIN_RUNS runs up, always with its counts.
import type { Json, Row } from "../domain";
import { cornerChange, type RunningStyle } from "../run-record";
import { distanceBand, goingClass, LANE_LABEL, laneOf, styleOf, type CorpusRunner } from "./corpus";
import { addFinish, confidenceOf, emptyTally, mean, relativePosition, round, viewTally, type Tally } from "./stat-math";

export const HORSE_PROFILE_VERSION = "horse-profile-v1";
export const TRAIT_MIN_RUNS = 3;
/** Top-3 rate gap between a condition and all other runs to call it a trait. */
export const TRAIT_RATE_GAP = 0.3;

export type Trait = {
  kind: "style" | "good" | "bad" | "finish" | "form";
  text: string;
  /** The counts the statement rests on. */
  basis: string;
  n: number;
};

type Dimension = { key: string; label: string; of: (r: CorpusRunner) => string | null };
const DIMENSIONS: Dimension[] = [
  { key: "track", label: "競馬場", of: (r) => r.track },
  { key: "distance", label: "距離", of: (r) => (r.distance_m == null ? null : `${r.surface ?? ""}${distanceBand(r.distance_m)!.replace(/^〜(.*)$/u, "$1以下").replace(/^(.*)〜$/u, "$1以上")}`) },
  { key: "going", label: "馬場", of: (r) => { const g = goingClass(r.going); return g ? `${r.surface ?? ""}${g}` : null; } },
  { key: "lane", label: "枠の位置", of: (r) => { const l = laneOf(r.horse_number, r.field_size); return l ? `${LANE_LABEL[l]}枠` : null; } },
  { key: "style", label: "脚質", of: styleOf },
  { key: "jockey", label: "騎手", of: (r) => r.jockey },
];

const tallyOf = (runs: CorpusRunner[]): Tally => {
  const t = emptyTally();
  for (const r of runs) addFinish(t, r.finish);
  return t;
};
const rateOf = (t: Tally) => (t.starts ? t.top3 / t.starts : 0);

function tallyRow(t: Tally): Row {
  const v = viewTally(t);
  return {
    starts: t.starts, wins: t.wins, top3: t.top3,
    win_rate: v.win.rate, top3_rate: v.place3.rate,
    top3_ci95: v.place3.ci95 as unknown as Json, confidence: v.place3.confidence,
  };
}

function mainStyle(runs: CorpusRunner[]): { main: RunningStyle | null; k: number; n: number } {
  const count = new Map<RunningStyle, number>();
  for (const r of runs) {
    const s = styleOf(r);
    if (s) count.set(s, (count.get(s) ?? 0) + 1);
  }
  const n = [...count.values()].reduce((a, b) => a + b, 0);
  const top = [...count.entries()].sort((a, b) => b[1] - a[1])[0];
  return top && n >= TRAIT_MIN_RUNS && top[1] / n >= 0.6
    ? { main: top[0], k: top[1], n }
    : { main: null, k: top?.[1] ?? 0, n };
}

function traitsOf(runs: CorpusRunner[], finished: CorpusRunner[]): Trait[] {
  const out: Trait[] = [];
  const style = mainStyle(runs);
  if (style.main) out.push({ kind: "style", text: `${style.main}が多い`, basis: `${style.n}走中${style.k}走`, n: style.n });
  else if (style.n >= TRAIT_MIN_RUNS) out.push({ kind: "style", text: "位置取りは一定しない", basis: `脚質が分かる${style.n}走`, n: style.n });

  // A condition stands out only against the horse's own other runs.
  const good: (Trait & { gap: number })[] = [];
  const bad: (Trait & { gap: number })[] = [];
  for (const d of DIMENSIONS) {
    if (d.key === "style" || d.key === "jockey") continue;
    const known = finished.filter((r) => d.of(r) != null);
    for (const label of new Set(known.map((r) => d.of(r)!))) {
      const inside = tallyOf(known.filter((r) => d.of(r) === label));
      const outside = tallyOf(known.filter((r) => d.of(r) !== label));
      if (inside.starts < TRAIT_MIN_RUNS || outside.starts < TRAIT_MIN_RUNS) continue;
      const gap = rateOf(inside) - rateOf(outside);
      const basis = `3着内 ${inside.top3}/${inside.starts}、それ以外 ${outside.top3}/${outside.starts}`;
      if (gap >= TRAIT_RATE_GAP) good.push({ kind: "good", text: `${label}で好走が多い`, basis, n: inside.starts, gap });
      else if (gap <= -TRAIT_RATE_GAP) bad.push({ kind: "bad", text: `${label}では苦戦が多い`, basis, n: inside.starts, gap: -gap });
    }
  }
  // Two labels over the same split (one track, one going) say one thing once.
  for (const list of [good, bad])
    out.push(...list.sort((a, b) => b.gap - a.gap || b.n - a.n)
      .filter((t, i, all) => all.findIndex((x) => x.basis === t.basis) === i).slice(0, 2)
      .map(({ kind, text, basis, n }) => ({ kind, text, basis, n })));

  const stretch = finished.map((r) => cornerChange(r.corners as Json, r.finish).stretch).filter((v): v is number => v != null);
  const m = mean(stretch);
  if (m != null && stretch.length >= TRAIT_MIN_RUNS && Math.abs(m) >= 1)
    out.push({
      kind: "finish", text: m > 0 ? "最後の直線で順位を上げる" : "最後の直線で順位を下げる",
      basis: `平均${round(Math.abs(m), 1)}頭、${stretch.length}走`, n: stretch.length,
    });

  // Latest three runs against the three before, as position within the field.
  const rel = finished.map((r) => relativePosition(r.finish, r.field_size)).filter((v): v is number => v != null);
  if (rel.length >= TRAIT_MIN_RUNS * 2) {
    const diff = mean(rel.slice(3, 6))! - mean(rel.slice(0, 3))!;
    if (Math.abs(diff) >= 0.2)
      out.push({ kind: "form", text: diff > 0 ? "最近は着順が上向き" : "最近は着順が下向き", basis: "直近3走とその前3走の比較", n: 6 });
  }
  return out;
}

/** Runs may arrive in any order; the profile is always newest first. */
export function buildHorseProfile(input: CorpusRunner[]): Row {
  const runs = [...input].sort((a, b) => b.date.localeCompare(a.date) || b.race_no - a.race_no);
  // A missing finish may be a stopped horse or a value we never got, so it is
  // counted apart instead of being read as a loss.
  const finished = runs.filter((r) => r.finish != null);
  const seconds = finished.filter((r) => r.finish === 2).length;
  const record = tallyOf(finished);
  const style = mainStyle(runs);
  const best = new Map<string, CorpusRunner>();
  for (const r of runs) {
    if (r.time_s == null || r.distance_m == null) continue;
    const key = `${r.track} ${r.surface ?? ""}${r.distance_m}m`;
    const prior = best.get(key);
    if (!prior || r.time_s < prior.time_s!) best.set(key, r);
  }
  const weights = runs.filter((r) => r.body_weight_kg != null);
  return {
    version: HORSE_PROFILE_VERSION,
    record: {
      ...tallyRow(record), seconds, thirds: record.top3 - record.wins - seconds,
      others: record.starts - record.top3, unknown_finish: runs.length - finished.length,
    },
    runs_stored: runs.length,
    first_run: runs.at(-1)?.date ?? null,
    last_run: runs[0]?.date ?? null,
    finishes: finished.slice(0, 5).map((r) => r.finish),
    style: { main: style.main, k: style.k, n: style.n, confidence: confidenceOf(style.n) },
    traits: traitsOf(runs, finished) as unknown as Json,
    conditions: DIMENSIONS.map((d) => {
      const labels = [...new Set(finished.map((r) => d.of(r)).filter((v): v is string => v != null))];
      return {
        key: d.key, label: d.label,
        rows: labels.map((label): Row => ({ label, ...tallyRow(tallyOf(finished.filter((r) => d.of(r) === label))) }))
          .sort((a, b) => Number(b.starts) - Number(a.starts)),
      };
    }).filter((d) => d.rows.length) as unknown as Json,
    best_times: [...best.entries()].map(([course, r]) => ({ course, time_s: r.time_s, date: r.date, going: r.going, finish: r.finish })) as unknown as Json,
    body_weight: weights.length ? {
      latest_kg: weights[0].body_weight_kg, latest_date: weights[0].date,
      min_kg: Math.min(...weights.map((r) => r.body_weight_kg!)), max_kg: Math.max(...weights.map((r) => r.body_weight_kg!)), n: weights.length,
    } : null,
  };
}
