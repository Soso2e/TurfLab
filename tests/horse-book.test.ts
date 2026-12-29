import { describe, expect, it } from "vitest";
import type { Row } from "../packages/shared/src/domain";
import { backup, MemoryRepository, restoreEmpty } from "../packages/shared/src/repository";
import { hash } from "../packages/shared/src/domain";
import { fromPerformance, type CorpusRunner } from "../packages/shared/src/stats/corpus";
import { buildHorseProfile } from "../packages/shared/src/stats/horse-profile";
import { route } from "../workers/api/src/index";

const NOW = "2026-11-22T06:00:00Z";
const meta = { schema_version: "0.2", created_at: "2026-11-01T00:00:00Z", retrieved_at: "2026-11-01T00:00:00Z", valid_as_of: "2026-11-01T00:00:00Z", available_at: "2026-11-01T00:00:00Z", source: "TEST_FIXTURE_NOT_REAL_DATA" };
const req = (path: string, body?: unknown) =>
  new Request(`https://x/api${path}`, body
    ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
    : { method: "GET" });
const perf = (id: string, horse: string, date: string, over: Row = {}): Row => ({
  ...meta, performance_id: id, horse_id: horse, run_date_jst: date, track: "大井", race_number: 3, surface: "ダート",
  distance_m: 1200, going: "良", field_size: 10, horse_number: 2, finish_position: 5, corner_positions_json: [3, 3],
  run_version: "run-record-v1", ...over,
});
const runs = (list: Row[]) => list.map((p) => fromPerformance(p)).filter((r): r is CorpusRunner => r != null);
const day = (i: number) => `2026-10-${String(i).padStart(2, "0")}`;

async function seed() {
  const repo = new MemoryRepository();
  await repo.put("tracks", { ...meta, track_id: "t", name: "大井", jurisdiction: "NAR" });
  await repo.put("course_layouts", { ...meta, course_id: "c", track_id: "t", surface: "ダート", distance_m: 1200, revision: 1 });
  await repo.put("jockeys", { ...meta, jockey_id: "j", jockey_name: "架空騎手" });
  for (const [id, name] of [["a1", "カクウイチ"], ["a2", "カクウイチ"], ["b", "カクウニ"]])
    await repo.put("horses", { ...meta, horse_id: id, horse_name: name });
  for (const [id, date] of [["past", "2026-11-20"], ["next", "2026-11-23"]]) {
    await repo.put("races", { ...meta, race_id: id, course_id: "c", jurisdiction: "NAR", external_id: id, race_date_jst: date, race_number: 7, name: id, scheduled_start_at: `${date}T07:00:00Z`, status: "scheduled" });
    await repo.put("race_entries", { ...meta, entry_id: `${id}-1`, race_id: id, horse_id: "a2", jockey_id: "j", horse_number: 4, status: "active" });
  }
  await repo.put("performances", perf("p1", "a1", day(1), { finish_position: 1 }));
  await repo.put("performances", perf("p2", "a1", day(10), { finish_position: 2 }));
  await repo.put("performances", perf("p2-dup", "a2", day(10), { finish_position: 2 }));
  await repo.put("performances", perf("p3", "a2", day(20), { finish_position: 4 }));
  return repo;
}

describe("horse profile", () => {
  it("states a trait only against the horse's other runs, with counts", () => {
    const list = [1, 2, 3, 4].map((i) => perf(`w${i}`, "h", day(i), { going: "不良", finish_position: 2 }))
      .concat([5, 6, 7].map((i) => perf(`d${i}`, "h", day(i), { finish_position: 8 })));
    const p = buildHorseProfile(runs(list));
    const traits = p.traits as Row[];
    expect(traits.find((t) => t.kind === "style")).toMatchObject({ text: "先行が多い", basis: "7走中7走" });
    expect(traits.find((t) => t.kind === "good")).toMatchObject({ text: "ダート道悪で好走が多い", basis: "3着内 4/4、それ以外 0/3" });
    expect(traits.find((t) => t.kind === "bad")).toMatchObject({ text: "ダート良では苦戦が多い" });
    // Every run was at one track and distance, so neither is called a strength.
    expect(traits.some((t) => String(t.text).includes("大井") || String(t.text).includes("距離"))).toBe(false);
    expect(p.finishes).toEqual([8, 8, 8, 2, 2]);
  });
  it("says nothing from too few runs and never counts a missing finish as a loss", () => {
    const p = buildHorseProfile(runs([
      perf("1", "h", day(1), { finish_position: 1 }), perf("2", "h", day(2), { finish_position: null }),
    ]));
    expect(p.traits).toEqual([]);
    expect(p.record).toMatchObject({ starts: 1, wins: 1, seconds: 0, thirds: 0, others: 0, unknown_finish: 1 });
    expect(buildHorseProfile([])).toMatchObject({ runs_stored: 0, last_run: null, traits: [], body_weight: null });
  });
});

describe("horse book API", () => {
  it("shows one horse once, counts a day once and finds the next race", async () => {
    const repo = await seed();
    const book = (await route(repo, req("/horse-book"), NOW)) as Row;
    const horses = book.horses as Row[];
    expect(horses).toHaveLength(2);
    expect(horses.find((h) => h.horse_name === "カクウイチ")).toMatchObject({
      runs_stored: 3, last_run: day(20), finishes: [4, 2, 1], next: { race_id: "next", date: "2026-11-23", track: "大井", horse_number: 4 },
    });
    expect(horses.find((h) => h.horse_name === "カクウニ")).toMatchObject({ runs_stored: 0, next: null });
    for (const id of ["a1", "a2"]) {
      const entry = (await route(repo, req(`/horse-book/${id}`), NOW)) as Row;
      expect((entry.runs as Row[]).map((r) => r.date_jst)).toEqual([day(20), day(10), day(1)]);
      expect(entry.next).toHaveLength(1);
    }
    await expect(route(repo, req("/horse-book/none"), NOW)).rejects.toThrow("参照がありません");
  });
  it("drops a race from the next races once it has started or has a result", async () => {
    const repo = await seed();
    const next = async (now: string) => [
      ((await route(repo, req("/horse-book"), now)) as { horses: Row[] }).horses.find((h) => h.horse_name === "カクウイチ")!.next,
      ((await route(repo, req("/horse-book/a1"), now)) as Row).next,
    ];
    expect(await next("2026-11-23T06:59:00Z")).toMatchObject([{ race_id: "next" }, [{ race_id: "next" }]]);
    expect(await next("2026-11-23T07:00:00Z")).toEqual([null, []]);
    await repo.put("race_results", { ...meta, result_id: "r", race_id: "next", revision: 1, official_status: "official", finish_order_json: [4] });
    expect(await next("2026-11-23T06:59:00Z")).toEqual([null, []]);
  });
  it("keeps same-named horses with different birth dates apart", async () => {
    const repo = await seed();
    await repo.put("horses", { ...meta, horse_id: "a1", horse_name: "カクウイチ", birth_date: "2020-03-01" });
    await repo.put("horses", { ...meta, horse_id: "a2", horse_name: "カクウイチ", birth_date: "2022-04-01" });
    expect(((await route(repo, req("/horse-book"), NOW)) as Row).horses).toHaveLength(3);
  });
  it("saves notes and tags, shares them across ids, and withdraws without erasing", async () => {
    const repo = await seed();
    const saved = (await route(repo, req("/horse-book/a1/notes", { body: " 出遅れ ", tags: ["注目", "注目"] }), NOW)) as Row;
    const note = saved.note as Row;
    expect(note).toMatchObject({ body: "出遅れ", tags: ["注目"] });
    const entry = (await route(repo, req("/horse-book/a2"), NOW)) as Row;
    expect(entry.notes).toHaveLength(1);
    expect(entry.tags).toEqual(["注目"]);
    await expect(route(repo, req("/horse-book/b/notes/withdraw", { note_id: note.note_id }), NOW)).rejects.toThrow("別の馬");
    await route(repo, req("/horse-book/a2/notes/withdraw", { note_id: note.note_id }), NOW);
    expect(((await route(repo, req("/horse-book/a1"), NOW)) as Row).notes).toEqual([]);
    expect((await repo.list("horse_notes"))[0]).toMatchObject({ status: "withdrawn", body: "出遅れ" });
    for (const bad of [{ body: "" }, { body: "x".repeat(501) }, { tags: ["長".repeat(13)] }, { tags: "注目" }])
      await expect(route(repo, req("/horse-book/a1/notes", bad), NOW)).rejects.toThrow();
  });
  it("restores a backup taken before notes existed", async () => {
    const b = await backup(await seed());
    const tables = { ...b.tables } as Partial<typeof b.tables>;
    const counts = { ...b.counts } as Partial<typeof b.counts>;
    delete tables.horse_notes;
    delete counts.horse_notes;
    const target = new MemoryRepository();
    await restoreEmpty(target, { version: "0.2", tables: tables as typeof b.tables, counts: counts as typeof b.counts, hash: await hash(tables) });
    expect(await target.list("horses")).toHaveLength(3);
    expect(await target.list("horse_notes")).toEqual([]);
  });
});
