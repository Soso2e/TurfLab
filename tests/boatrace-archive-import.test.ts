import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { BoatCollector } from "../workers/api/src/boatrace-collector";
import { japanDate } from "../workers/api/src/boatrace-official";

const DATE = "2026-11-20";
const RACE1 = `${DATE}-12-1`;
const RACE2 = `${DATE}-12-2`;

/** Minimal in-memory Durable Object state, mirroring tests/boatrace.test.ts. */
function fakeState() {
  const database = new DatabaseSync(":memory:");
  const kv = new Map<string, unknown>();
  const state = {
    storage: {
      sql: {
        exec: (sql: string, ...bind: (string | number | null)[]) => {
          const statement = database.prepare(sql);
          const read = sql.trimStart().startsWith("SELECT");
          if (!read) statement.run(...bind);
          const rows = read ? statement.all(...bind) : [];
          return {
            toArray: () => rows,
            one: () => rows[0],
            [Symbol.iterator]: () => rows[Symbol.iterator](),
          };
        },
      },
      transactionSync: (fn: () => void) => {
        database.exec("BEGIN");
        try {
          fn();
          database.exec("COMMIT");
        } catch (error) {
          database.exec("ROLLBACK");
          throw error;
        }
      },
      get: async (key: string) => structuredClone(kv.get(key)),
      put: async (key: string | Record<string, unknown>, value?: unknown) => {
        for (const [k, v] of Object.entries(
          typeof key === "string" ? { [key]: value } : key,
        ))
          kv.set(k, structuredClone(v));
      },
      setAlarm: async () => {},
      deleteAlarm: async () => {},
    },
  } as unknown as DurableObjectState;
  return { state, database };
}

const source = {
  page: async () => {
    throw new Error("not used by import tests");
  },
};

function archiveFixture() {
  const record = (id: string) => ({
    id,
    date: DATE,
    cutoff: `${DATE}T15:27:00+09:00`,
    entries: [],
    ...(id === RACE2 ? { freeze: {
      cutoff: `${DATE}T15:27:00+09:00`,
      plans: { adjusted: { tickets: [{ combination: "1-2-3", odds: 5 }, { combination: "1-2-4", odds: 6 }] } },
    } } : {}),
  });
  return {
    version: "boatrace-archive-v1",
    date: DATE,
    records: [record(RACE1), record(RACE2)],
    autoBets: [
      { race_id: RACE1, hour: 492_000, stake: 200, payout: 540, refund: 0 },
      { race_id: RACE2, hour: 492_030, stake: 200, payout: null, refund: null },
    ],
    research: [
      {
        raceId: RACE1, date: DATE, kind: "forward",
        frozenAt: `${DATE}T06:00:00.000Z`, cutoff: null, source: null,
        evaluation: {},
      },
    ],
    shadowPredictions: [
      { raceId: RACE1, date: DATE, frozenAt: `${DATE}T06:00:00.000Z` },
    ],
    officialObservations: [
      {
        raceId: RACE1, kind: "racelist", phase: "pre-cutoff", cutoff: null,
        evidence: { fetchedAt: `${DATE}T06:00:00.000Z` }, complete: false,
        entries: [{ boat: 1 }, { boat: 2 }],
      },
    ],
    revisions: [
      {
        raceId: RACE1,
        result: { evidence: { fetchedAt: `${DATE}T07:00:00.000Z` } },
      },
    ],
  };
}

const post = (collector: BoatCollector, body: unknown) =>
  collector.route(
    new Request("https://example.test/api/boatrace/archive/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
const get = (collector: BoatCollector, path: string) =>
  collector.route(new Request("https://example.test/api/boatrace/" + path));

describe("boatrace archive import", () => {
  it("imports a full day and reads it back through the archive endpoint", async () => {
    const { state } = fakeState();
    const collector = new BoatCollector(state, source);
    const response = await post(collector, archiveFixture());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: "imported",
      date: DATE,
      races: 2,
      autoBets: 2,
      research: 1,
      shadowPredictions: 1,
      officialObservations: 1,
      revisions: 1,
    });
    const back = await (await get(collector, `archive?date=${DATE}`)).json() as {
      records: unknown[]; autoBets: unknown[]; research: unknown[];
      shadowPredictions: unknown[]; revisions: unknown[];
      officialObservations?: unknown[];
    };
    expect(back.records).toHaveLength(2);
    expect(back.autoBets).toHaveLength(2);
    expect(back.research).toHaveLength(1);
    expect(back.shadowPredictions).toHaveLength(1);
    expect(back.revisions).toHaveLength(1);
    expect(back.officialObservations).toHaveLength(1);
    // Imported bets flow into the bankroll exactly like collected ones.
    const status = await (await get(collector, "status")).json() as {
      bankroll: { stake: number; payout: number; pending: number };
    };
    expect(status.bankroll).toMatchObject({ stake: 400, payout: 540, pending: 200 });
  });

  it("accepts an identical retry but rejects a different snapshot", async () => {
    const { state } = fakeState();
    const collector = new BoatCollector(state, source);
    expect((await post(collector, archiveFixture())).status).toBe(200);
    const retry = await post(collector, archiveFixture());
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ status: "already_imported" });
    const changed = archiveFixture();
    changed.autoBets[0].payout = 999;
    expect((await post(collector, changed)).status).toBe(409);
  });

  it("schedules only pending purchases for result retrieval, never purchase capture", async () => {
    const { state, database } = fakeState();
    const collector = new BoatCollector(state, source);
    expect((await post(collector, archiveFixture())).status).toBe(200);
    const rows = database.prepare("SELECT id, capture_next, result_next FROM boat_races ORDER BY id").all() as
      { id: string; capture_next: number; result_next: number }[];
    expect(rows[0]).toMatchObject({ id: RACE1, capture_next: 0, result_next: 0 });
    expect(rows[1].id).toBe(RACE2);
    expect(rows[1].capture_next).toBe(0);
    expect(rows[1].result_next).toBeGreaterThan(0);
  });

  it("rejects a pending purchase without a frozen prediction", async () => {
    const { state, database } = fakeState();
    const collector = new BoatCollector(state, source);
    const fixture = archiveFixture();
    fixture.records = fixture.records.map((row) => ({ ...row, freeze: undefined }));
    expect((await post(collector, fixture)).status).toBe(400);
    expect(database.prepare("SELECT COUNT(*) AS n FROM boat_races").get()).toMatchObject({ n: 0 });
  });

  it("refuses to import while collection is enabled", async () => {
    const { state } = fakeState();
    const collector = new BoatCollector(state, source);
    await collector.route(
      new Request("https://example.test/api/boatrace/collect", { method: "POST" }),
    );
    expect((await post(collector, archiveFixture())).status).toBe(409);
  });

  it("refuses today or a future date", async () => {
    const { state } = fakeState();
    const collector = new BoatCollector(state, source);
    const today = japanDate();
    const fixture = {
      ...archiveFixture(),
      date: today,
      records: [{ id: `${today}-12-1`, date: today, entries: [] }],
    };
    expect((await post(collector, fixture)).status).toBe(400);
  });

  it("rolls back everything when one row is invalid", async () => {
    const { state, database } = fakeState();
    const collector = new BoatCollector(state, source);
    const fixture = archiveFixture();
    fixture.research = [
      {
        raceId: "2026-11-20-12-9", date: DATE, kind: "forward",
        frozenAt: `${DATE}T06:00:00.000Z`, cutoff: null, source: null,
        evaluation: {},
      },
    ];
    expect((await post(collector, fixture)).status).toBe(400);
    const rows = database
      .prepare("SELECT COUNT(*) AS n FROM boat_races WHERE date = ?")
      .get(DATE) as { n: number };
    expect(rows.n).toBe(0);
  });
});
