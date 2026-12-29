// 馬図鑑: every horse in Core with what its stored runs say, plus the owner's
// own notes. Notes are append-only (a mistake is withdrawn, not erased) and are
// never put into prediction packs, so the AI does not see the owner's view.
import { hash, jstDate, obj, requireCondition, str, type Json, type Row } from "../../../packages/shared/src/domain";
import { normalizeTrackName } from "../../../packages/shared/src/course-catalog";
import { get, type Repository } from "../../../packages/shared/src/repository";
import { fromPerformance, normName, type CorpusRunner } from "../../../packages/shared/src/stats/corpus";
import { buildHorseProfile } from "../../../packages/shared/src/stats/horse-profile";
import { horseRunView } from "./run-records";

export const NOTE_MAX = 500;
export const TAGS_MAX = 5;
export const TAG_LENGTH_MAX = 12;

type RaceInfo = Row & { track: string | null; surface: Json; distance_m: Json };
type Group = { ids: string[]; horse: Row; runs: CorpusRunner[]; unplaced: number };

async function raceInfos(repo: Repository): Promise<Map<string, RaceInfo>> {
  const tracks = new Map((await repo.list("tracks")).map((t) => [String(t.track_id), t]));
  const courses = new Map((await repo.list("course_layouts")).map((c) => [String(c.course_id), c]));
  return new Map((await repo.list("races")).map((r) => {
    const course = courses.get(String(r.course_id));
    const track = tracks.get(String(course?.track_id));
    return [String(r.race_id), {
      ...r, track: track?.name ? normalizeTrackName(track.name) : null,
      surface: course?.surface ?? null, distance_m: course?.distance_m ?? null,
    }];
  }));
}

/** Horses by name: intake paths can register one horse under two ids. Two
 * different birth dates mean two horses, so those stay apart. */
async function groupHorses(repo: Repository, races: Map<string, RaceInfo>): Promise<Group[]> {
  const byName = new Map<string, Row[]>();
  for (const h of await repo.list("horses")) {
    const key = normName(h.horse_name);
    byName.set(key, [...(byName.get(key) ?? []), h]);
  }
  const runs = new Map<string, Row[]>();
  for (const p of await repo.list("performances"))
    runs.set(String(p.horse_id), [...(runs.get(String(p.horse_id)) ?? []), p]);
  const groups: Group[] = [];
  for (const list of byName.values()) {
    const births = new Set(list.map((h) => h.birth_date).filter((b) => b != null && b !== ""));
    for (const members of births.size > 1 ? list.map((h) => [h]) : [list]) {
      const sorted = [...members].sort((a, b) =>
        (runs.get(String(b.horse_id))?.length ?? 0) - (runs.get(String(a.horse_id))?.length ?? 0) ||
        String(a.horse_id).localeCompare(String(b.horse_id)));
      // A horse starts once a day: the same day under two ids is one run.
      const days = new Map<string, CorpusRunner>();
      let unplaced = 0;
      for (const h of sorted)
        for (const p of runs.get(String(h.horse_id)) ?? []) {
          const r = fromPerformance(p, races.get(String(p.race_id)));
          if (!r) unplaced++;
          else if (!days.has(r.date)) days.set(r.date, r);
        }
      const known = (key: string) => sorted.map((h) => h[key]).find((v) => v != null && v !== "" && v !== "unknown") ?? null;
      groups.push({
        ids: sorted.map((h) => String(h.horse_id)),
        horse: {
          horse_id: sorted[0].horse_id, horse_name: sorted[0].horse_name,
          sex: known("sex"), birth_date: known("birth_date"), pedigree: known("pedigree_json"),
        },
        runs: [...days.values()], unplaced,
      });
    }
  }
  return groups;
}

const noteView = (n: Row): Row => ({ note_id: n.note_id, body: n.body, tags: n.tags_json ?? [], noted_at: n.noted_at });

async function activeNotes(repo: Repository): Promise<Map<string, Row[]>> {
  const out = new Map<string, Row[]>();
  const list = (await repo.list("horse_notes")).filter((n) => n.status === "active")
    .sort((a, b) => String(b.noted_at).localeCompare(String(a.noted_at)));
  for (const n of list) out.set(String(n.horse_id), [...(out.get(String(n.horse_id)) ?? []), n]);
  return out;
}
const notesOf = (g: Group, notes: Map<string, Row[]>) =>
  g.ids.flatMap((id) => notes.get(id) ?? []).sort((a, b) => String(b.noted_at).localeCompare(String(a.noted_at)));
const tagsOf = (notes: Row[]) => [...new Set(notes.flatMap((n) => (Array.isArray(n.tags_json) ? n.tags_json.map(String) : [])))];

/** Races that a horse is entered in and that have not started, soonest first. */
async function upcoming(repo: Repository, races: Map<string, RaceInfo>, now: string): Promise<Map<string, Row[]>> {
  const today = jstDate(now);
  const settled = new Set((await repo.list("race_results")).filter((r) => r.official_status === "official").map((r) => String(r.race_id)));
  // Without a readable start time only the date can tell.
  const started = (r: RaceInfo) => Date.parse(String(r.scheduled_start_at ?? "")) <= Date.parse(now) || settled.has(String(r.race_id));
  const out = new Map<string, Row[]>();
  for (const e of await repo.list("race_entries")) {
    const r = races.get(String(e.race_id));
    if (!r || e.status !== "active" || r.status === "cancelled" || String(r.race_date_jst ?? "") < today || started(r)) continue;
    out.set(String(e.horse_id), [...(out.get(String(e.horse_id)) ?? []), {
      race_id: r.race_id, date: r.race_date_jst, track: r.track, race_no: r.race_number, name: r.name ?? null,
      surface: r.surface, distance_m: r.distance_m, horse_number: e.horse_number,
    }]);
  }
  return out;
}
const nextOf = (g: Group, entries: Map<string, Row[]>) => {
  const seen = new Map(g.ids.flatMap((id) => entries.get(id) ?? []).map((r) => [String(r.race_id), r]));
  return [...seen.values()].sort((a, b) => String(a.date).localeCompare(String(b.date)) || Number(a.race_no) - Number(b.race_no));
};

/** GET /horse-book */
export async function horseBook(repo: Repository, now: string): Promise<Row> {
  const races = await raceInfos(repo);
  const notes = await activeNotes(repo);
  const entries = await upcoming(repo, races, now);
  const horses = (await groupHorses(repo, races)).map((g) => {
    const p = buildHorseProfile(g.runs);
    const mine = notesOf(g, notes);
    return {
      horse_id: g.horse.horse_id, horse_name: g.horse.horse_name, sex: g.horse.sex,
      record: p.record, runs_stored: p.runs_stored, last_run: p.last_run, last_track: g.runs.find((r) => r.date === p.last_run)?.track ?? null,
      finishes: p.finishes, style: obj(p.style).main, traits: p.traits,
      next: nextOf(g, entries)[0] ?? null,
      tags: tagsOf(mine), note_count: mine.length, latest_note: mine[0]?.body ?? null,
    };
  });
  return { today: jstDate(now), horses: horses as unknown as Json };
}

/** GET /horse-book/:id — any id the horse is registered under. */
export async function horseBookEntry(repo: Repository, horseId: string, now: string): Promise<Row> {
  await get(repo, "horses", horseId);
  const races = await raceInfos(repo);
  const g = (await groupHorses(repo, races)).find((x) => x.ids.includes(horseId))!;
  const mine = notesOf(g, await activeNotes(repo));
  const views = await Promise.all(g.ids.map((id) => horseRunView(repo, id, null)));
  const days = new Map<string, Row>();
  for (const v of views)
    for (const r of v.runs as Row[]) if (!days.has(String(r.date_jst))) days.set(String(r.date_jst), r);
  const analyses = (await repo.list("horse_result_analyses")).filter((x) => g.ids.includes(String(x.horse_id)))
    .sort((a, b) => String(b.analysis_at).localeCompare(String(a.analysis_at)));
  return {
    horse: g.horse, horse_ids: g.ids,
    profile: buildHorseProfile(g.runs), unplaced_runs: g.unplaced,
    runs: [...days.values()].sort((a, b) => String(b.date_jst).localeCompare(String(a.date_jst))).map((r, i) => ({ ...r, runs_ago: i + 1 })) as unknown as Json,
    next: nextOf(g, await upcoming(repo, races, now)) as unknown as Json,
    tags: tagsOf(mine), notes: mine.map(noteView) as unknown as Json,
    analyses: analyses.map((x) => {
      const r = races.get(String(x.race_id));
      return { date: r?.race_date_jst ?? null, track: r?.track ?? null, race_no: r?.race_number ?? null, summary: x.analysis_summary ?? null };
    }).filter((x) => x.summary) as unknown as Json,
  };
}

/** POST /horse-book/:id/notes */
export async function addHorseNote(repo: Repository, horseId: string, input: Row, now: string): Promise<Row> {
  await get(repo, "horses", horseId);
  const body = typeof input.body === "string" ? input.body.trim() : "";
  requireCondition(body.length <= NOTE_MAX, `メモは${NOTE_MAX}文字以内です`);
  const raw = input.tags ?? [];
  requireCondition(Array.isArray(raw) && raw.every((t) => typeof t === "string"), "タグが不正です");
  const tags = [...new Set((raw as string[]).map((t) => t.normalize("NFKC").trim()).filter(Boolean))];
  requireCondition(tags.length <= TAGS_MAX && tags.every((t) => t.length <= TAG_LENGTH_MAX), `タグは${TAGS_MAX}個まで、1個${TAG_LENGTH_MAX}文字以内です`);
  requireCondition(body || tags.length, "メモかタグを入力してください");
  const row: Row = {
    schema_version: "0.2", created_at: now, source: "owner_note", source_url: null,
    note_id: `horse-note:${await hash([horseId, body, tags, now])}`,
    horse_id: horseId, body, tags_json: tags, noted_at: now, status: "active", withdrawn_at: null,
  };
  await repo.put("horse_notes", row);
  return { status: "saved", note: noteView(row) };
}

/** POST /horse-book/:id/notes/withdraw — hides a note; the row is kept. */
export async function withdrawHorseNote(repo: Repository, horseId: string, input: Row, now: string): Promise<Row> {
  const note = await get(repo, "horse_notes", str(input, "note_id"));
  requireCondition(note.horse_id === horseId || (await sameHorse(repo, horseId, String(note.horse_id))), "別の馬のメモです", 409);
  if (note.status === "active") await repo.put("horse_notes", { ...note, status: "withdrawn", withdrawn_at: now });
  return { status: "withdrawn" };
}
async function sameHorse(repo: Repository, a: string, b: string): Promise<boolean> {
  return (await groupHorses(repo, new Map())).some((g) => g.ids.includes(a) && g.ids.includes(b));
}
