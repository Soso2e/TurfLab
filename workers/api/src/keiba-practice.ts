import {
  assessKeibaRaceDataCompleteness,
  buildKeibaPreRaceInfo,
  computeKeibaSameDayTendency,
  evaluateKeibaPractice,
  isKeibaFinalRace,
  isKeibaPracticeTrack,
  isKeibaTrainingExcluded,
  KEIBA_PRACTICE_TRACKS,
  matchesKeibaPracticeFilter,
  parseKeibaPracticeCheckRequest,
  summarizeKeibaPracticeHistory,
  type KeibaBaselineEval,
  type KeibaPracticeCheckRequest,
  type KeibaPracticeCheckResult,
  type KeibaPracticeFilterOptions,
  type KeibaPracticeHistoryEntry,
  type KeibaPracticeRaceRecord,
  type KeibaPracticeTrack,
  type KeibaSameDayTendency,
} from "../../../packages/shared/src/keiba-practice";
import {
  PRACTICE_SPLITS,
  type PracticeSplit,
  type PracticeTag,
} from "../../../packages/shared/src/practice-core";

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

export class KeibaPracticeStore {
  private initialized = false;

  constructor(private state: DurableObjectState) {}

  private get sql() {
    return this.state.storage.sql;
  }

  initialize() {
    if (this.initialized) return;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS keiba_practice_races (
      race_id TEXT PRIMARY KEY NOT NULL,
      date TEXT NOT NULL,
      track TEXT NOT NULL,
      race_number INTEGER NOT NULL,
      distance_m INTEGER NOT NULL,
      field_size INTEGER NOT NULL,
      split TEXT NOT NULL,
      body TEXT NOT NULL
    )`);
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS keiba_practice_races_split ON keiba_practice_races(split, track, date)",
    );
    this.sql.exec(`CREATE TABLE IF NOT EXISTS keiba_practice_seen (
      race_id TEXT NOT NULL,
      predictor TEXT NOT NULL,
      seen_at TEXT NOT NULL,
      answered INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (race_id, predictor)
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS keiba_practice_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      race_id TEXT NOT NULL,
      date TEXT NOT NULL,
      track TEXT NOT NULL,
      race_number INTEGER NOT NULL,
      race_name TEXT NOT NULL,
      distance_m INTEGER NOT NULL,
      field_size INTEGER NOT NULL,
      split TEXT NOT NULL,
      predictor TEXT NOT NULL,
      confidence INTEGER NOT NULL,
      is_first_attempt INTEGER NOT NULL DEFAULT 1,
      checked_at TEXT NOT NULL,
      axis INTEGER NOT NULL,
      partners_json TEXT NOT NULL,
      axis_in_top3 INTEGER NOT NULL,
      partners_in_top3_count INTEGER NOT NULL,
      partners_captured_top2 INTEGER NOT NULL,
      excluded_in_top3_count INTEGER NOT NULL,
      is_hit INTEGER NOT NULL,
      stake_yen INTEGER NOT NULL,
      payout_yen INTEGER NOT NULL,
      net_yen INTEGER NOT NULL,
      miss_reasons TEXT NOT NULL,
      baselines_json TEXT NOT NULL,
      body TEXT NOT NULL,
      UNIQUE (race_id, predictor)
    )`);
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS keiba_practice_history_predictor ON keiba_practice_history(predictor, checked_at)",
    );
    this.initialized = true;
  }

  private computeSameDayTendencyForRace(record: KeibaPracticeRaceRecord): KeibaSameDayTendency {
    const priorRows = this.sql
      .exec<{ body: string }>(
        `SELECT body FROM keiba_practice_races
         WHERE date = ? AND track = ? AND race_number < ?
         ORDER BY race_number ASC`,
        record.date,
        record.track,
        record.raceNumber,
      )
      .toArray();
    const priorRaces = priorRows.map((row) => JSON.parse(row.body) as KeibaPracticeRaceRecord);
    return computeKeibaSameDayTendency(priorRaces);
  }

  private recalculateHistoryForRace(record: KeibaPracticeRaceRecord): number {
    const sameDayTendency = this.computeSameDayTendencyForRace(record);
    const historyRows = this.sql
      .exec<{
        id: number;
        predictor: string;
        confidence: number;
        is_first_attempt: number;
        checked_at: string;
        axis: number;
        partners_json: string;
        body: string;
      }>(
        `SELECT id, predictor, confidence, is_first_attempt, checked_at, axis, partners_json, body
         FROM keiba_practice_history
         WHERE race_id = ?`,
        record.raceId,
      )
      .toArray();
    let updated = 0;
    for (const row of historyRows) {
      let prevBody: Partial<KeibaPracticeCheckResult> | null = null;
      try {
        prevBody = JSON.parse(row.body) as Partial<KeibaPracticeCheckResult>;
      } catch {
        prevBody = null;
      }
      const req: KeibaPracticeCheckRequest = {
        raceId: record.raceId,
        predictor: row.predictor,
        axis: row.axis,
        partners: JSON.parse(row.partners_json) as number[],
        classifications: prevBody?.answer?.classifications ?? {},
        excludeReasons: prevBody?.answer?.excludeReasons ?? {},
        confidence: row.confidence,
        ...(prevBody?.tendencyAlignment?.userTendencyRead
          ? { tendencyRead: prevBody.tendencyAlignment.userTendencyRead }
          : {}),
        memo: prevBody?.answer?.memo ?? undefined,
      };
      let nextResult: KeibaPracticeCheckResult;
      try {
        nextResult = evaluateKeibaPractice(record, req, {
          isFirstAttempt: row.is_first_attempt === 1,
          checkedAt: row.checked_at,
          sameDayTendency,
        });
      } catch {
        continue;
      }
      this.sql.exec(
        `UPDATE keiba_practice_history SET
          date = ?,
          track = ?,
          race_number = ?,
          race_name = ?,
          distance_m = ?,
          field_size = ?,
          split = ?,
          axis_in_top3 = ?,
          partners_in_top3_count = ?,
          partners_captured_top2 = ?,
          excluded_in_top3_count = ?,
          is_hit = ?,
          stake_yen = ?,
          payout_yen = ?,
          net_yen = ?,
          miss_reasons = ?,
          baselines_json = ?,
          body = ?
         WHERE id = ?`,
        nextResult.date,
        nextResult.track,
        nextResult.raceNumber,
        nextResult.raceName,
        nextResult.distanceM,
        nextResult.fieldSize,
        nextResult.split,
        nextResult.evaluation.axisInTop3 ? 1 : 0,
        nextResult.evaluation.partnersInTop3Count,
        nextResult.evaluation.partnersCapturedTop2 ? 1 : 0,
        nextResult.evaluation.excludedInTop3.length,
        nextResult.evaluation.isHit ? 1 : 0,
        nextResult.evaluation.stakeYen,
        nextResult.evaluation.payoutYen,
        nextResult.evaluation.netYen,
        JSON.stringify(nextResult.missReasonTags),
        JSON.stringify(nextResult.baselines),
        JSON.stringify(nextResult),
        row.id,
      );
      updated++;
    }
    return updated;
  }

  recalculateAllHistory(): { updated: number } {
    this.initialize();
    const raceRows = this.sql
      .exec<{ body: string }>(
        "SELECT body FROM keiba_practice_races WHERE race_id IN (SELECT DISTINCT race_id FROM keiba_practice_history)",
      )
      .toArray();
    let updated = 0;
    for (const row of raceRows) {
      const record = JSON.parse(row.body) as KeibaPracticeRaceRecord;
      updated += this.recalculateHistoryForRace(record);
    }
    return { updated };
  }

  importRaces(races: readonly KeibaPracticeRaceRecord[]): {
    imported: number;
    skipped: number;
    historyUpdated: number;
  } {
    this.initialize();
    let imported = 0;
    let skipped = 0;
    let historyUpdated = 0;
    for (const r of races) {
      if (
        !r ||
        !r.raceId ||
        !DATE_PATTERN.test(r.date) ||
        !isKeibaPracticeTrack(r.track) ||
        !(PRACTICE_SPLITS as readonly string[]).includes(r.split) ||
        !Array.isArray(r.horses) ||
        r.horses.length < 5 ||
        !r.officialResult?.top3 ||
        r.officialResult.top3.length !== 3
      ) {
        skipped++;
        continue;
      }
      this.sql.exec(
        `INSERT INTO keiba_practice_races (
          race_id, date, track, race_number, distance_m, field_size, split, body
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(race_id) DO UPDATE SET
          date = excluded.date,
          track = excluded.track,
          race_number = excluded.race_number,
          distance_m = excluded.distance_m,
          field_size = excluded.field_size,
          split = excluded.split,
          body = excluded.body`,
        r.raceId,
        r.date,
        r.track,
        r.raceNumber,
        r.distanceM,
        r.fieldSize,
        r.split,
        JSON.stringify(r),
      );
      imported++;
      historyUpdated += this.recalculateHistoryForRace(r);
    }
    return { imported, skipped, historyUpdated };
  }

  private meta() {
    const rows = this.sql
      .exec<{ date: string; track: string; split: string }>(
        "SELECT date, track, split FROM keiba_practice_races ORDER BY date, track",
      )
      .toArray();
    const trackCounts = new Map<string, number>();
    const splitCounts = new Map<string, number>();
    for (const row of rows) {
      trackCounts.set(row.track, (trackCounts.get(row.track) ?? 0) + 1);
      splitCounts.set(row.split, (splitCounts.get(row.split) ?? 0) + 1);
    }
    return {
      totalRaces: rows.length,
      minDate: rows[0]?.date ?? null,
      maxDate: rows.at(-1)?.date ?? null,
      tracks: KEIBA_PRACTICE_TRACKS.map((name) => ({
        name,
        count: trackCounts.get(name) ?? 0,
      })),
      splits: PRACTICE_SPLITS.map((split) => ({
        split,
        count: splitCounts.get(split) ?? 0,
      })),
    };
  }

  private random(url: URL) {
    const from = url.searchParams.get("from") ?? undefined;
    const to = url.searchParams.get("to") ?? undefined;
    if (from && !DATE_PATTERN.test(from)) return json({ error: "開始日が不正です" }, 400);
    if (to && !DATE_PATTERN.test(to)) return json({ error: "終了日が不正です" }, 400);

    const trackParam = url.searchParams.get("track")?.trim();
    const tracks = trackParam
      ? trackParam
          .split(",")
          .map((t) => t.trim())
          .filter((t): t is KeibaPracticeTrack => isKeibaPracticeTrack(t))
      : undefined;
    if (trackParam && (!tracks || tracks.length === 0)) {
      return json({ error: "対象外の競馬場が指定されました（園田・高知・大井のみ）" }, 400);
    }

    const splitParam = (url.searchParams.get("split")?.trim() || "train") as PracticeSplit | "all";
    if (splitParam !== "all" && !(PRACTICE_SPLITS as readonly string[]).includes(splitParam)) {
      return json({ error: "split は train / val / test / all のいずれかを指定してください" }, 400);
    }

    const distanceBand = url.searchParams.get("distanceBand")?.trim() as
      | "short"
      | "mile"
      | "middle"
      | undefined;
    const fieldSizeBand = url.searchParams.get("fieldSizeBand")?.trim() as
      | "small"
      | "medium"
      | "large"
      | undefined;
    const excludeParam = url.searchParams.get("excludeIds")?.trim();
    const excludeIds = excludeParam
      ? excludeParam
          .split(",")
          .map((v) => v.trim())
          .filter(Boolean)
          .slice(0, 200)
      : undefined;

    const predictor = url.searchParams.get("predictor")?.trim() || "soso";
    const unseenOnly = url.searchParams.get("unseenOnly") !== "false";
    const includeOdds = url.searchParams.get("includeOdds") === "true";
    const includeIncomplete = url.searchParams.get("includeIncomplete") === "true";
    const rawFinalMode = url.searchParams.get("finalRaceMode")?.trim();
    const finalRaceMode: "all" | "exclude" | "only" =
      rawFinalMode === "exclude" || rawFinalMode === "only" ? rawFinalMode : "all";
    const excludeTrainingExcluded = url.searchParams.get("excludeTrainingExcluded") !== "false";

    const sqlConditions: string[] = [];
    const sqlParams: (string | number)[] = [];
    if (splitParam !== "all") {
      sqlConditions.push("split = ?");
      sqlParams.push(splitParam);
    }
    if (from) {
      sqlConditions.push("date >= ?");
      sqlParams.push(from);
    }
    if (to) {
      sqlConditions.push("date <= ?");
      sqlParams.push(to);
    }
    const whereClause = sqlConditions.length > 0 ? `WHERE ${sqlConditions.join(" AND ")}` : "";

    const rows = this.sql
      .exec<{ race_id: string; body: string }>(
        `SELECT race_id, body FROM keiba_practice_races ${whereClause}`,
        ...sqlParams,
      )
      .toArray();
    if (rows.length === 0) {
      return json({ error: "条件に一致する練習レースが見つかりません" }, 404);
    }

    const seenIds = new Set<string>();
    if (unseenOnly) {
      const seenRows = this.sql
        .exec<{ race_id: string }>(
          "SELECT race_id FROM keiba_practice_seen WHERE predictor = ?",
          predictor,
        )
        .toArray();
      for (const s of seenRows) seenIds.add(s.race_id);
    }

    const filter: KeibaPracticeFilterOptions = {
      tracks,
      from,
      to,
      split: splitParam,
      distanceBand: distanceBand || undefined,
      fieldSizeBand: fieldSizeBand || undefined,
      finalRaceMode,
      excludeTrainingExcluded,
      excludeIds,
    };

    const candidates: KeibaPracticeRaceRecord[] = [];
    let excludedByCompleteness = 0;
    for (const row of rows) {
      if (unseenOnly && seenIds.has(row.race_id)) continue;
      const record = JSON.parse(row.body) as KeibaPracticeRaceRecord;
      if (!matchesKeibaPracticeFilter(record, filter)) continue;
      if (!includeIncomplete && !assessKeibaRaceDataCompleteness(record).sufficient) {
        excludedByCompleteness++;
        continue;
      }
      candidates.push(record);
    }

    if (candidates.length === 0) {
      const msg =
        excludedByCompleteness > 0
          ? "条件に一致する練習可能な未見レースが見つかりません（過去走不足・新馬戦は除外されています）"
          : "条件に一致する未見レースが見つかりません";
      return json({ error: msg }, 404);
    }
    const picked = candidates[Math.floor(Math.random() * candidates.length)];
    const sameDayTendency = this.computeSameDayTendencyForRace(picked);
    return json({
      race: buildKeibaPreRaceInfo(picked, { includeOdds, sameDayTendency }),
      poolCount: candidates.length,
    });
  }

  private async check(request: Request) {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json({ error: "JSONの解析に失敗しました" }, 400);
    }

    let parsed: ReturnType<typeof parseKeibaPracticeCheckRequest>;
    try {
      parsed = parseKeibaPracticeCheckRequest(body);
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }

    const raceRow = this.sql
      .exec<{ body: string }>(
        "SELECT body FROM keiba_practice_races WHERE race_id = ?",
        parsed.raceId,
      )
      .toArray()[0];
    if (!raceRow) {
      return json({ error: "指定されたレースが見つかりません" }, 404);
    }

    // 回答確定後は変更不可
    const existing = this.sql
      .exec<{ body: string }>(
        "SELECT body FROM keiba_practice_history WHERE race_id = ? AND predictor = ?",
        parsed.raceId,
        parsed.predictor,
      )
      .toArray()[0];
    if (existing) {
      return json(
        {
          error: "このレースは既に回答確定済みのため変更できません",
          lockedResult: JSON.parse(existing.body),
        },
        409,
      );
    }

    const record = JSON.parse(raceRow.body) as KeibaPracticeRaceRecord;
    const sameDayTendency = this.computeSameDayTendencyForRace(record);
    let result: ReturnType<typeof evaluateKeibaPractice>;
    try {
      result = evaluateKeibaPractice(record, parsed, { isFirstAttempt: true, sameDayTendency });
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }

    this.sql.exec(
      `INSERT INTO keiba_practice_seen (race_id, predictor, seen_at, answered)
       VALUES (?, ?, ?, 1)
       ON CONFLICT(race_id, predictor) DO UPDATE SET answered = 1`,
      record.raceId,
      parsed.predictor,
      result.checkedAt,
    );

    this.sql.exec(
      `INSERT INTO keiba_practice_history (
        race_id, date, track, race_number, race_name, distance_m, field_size, split,
        predictor, confidence, is_first_attempt, checked_at,
        axis, partners_json, axis_in_top3, partners_in_top3_count,
        partners_captured_top2, excluded_in_top3_count, is_hit,
        stake_yen, payout_yen, net_yen, miss_reasons, baselines_json, body
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      result.raceId,
      result.date,
      result.track,
      result.raceNumber,
      result.raceName,
      result.distanceM,
      result.fieldSize,
      result.split,
      result.predictor,
      result.confidence,
      1,
      result.checkedAt,
      result.answer.axis,
      JSON.stringify(result.answer.partners),
      result.evaluation.axisInTop3 ? 1 : 0,
      result.evaluation.partnersInTop3Count,
      result.evaluation.partnersCapturedTop2 ? 1 : 0,
      result.evaluation.excludedInTop3.length,
      result.evaluation.isHit ? 1 : 0,
      result.evaluation.stakeYen,
      result.evaluation.payoutYen,
      result.evaluation.netYen,
      JSON.stringify(result.missReasonTags),
      JSON.stringify(result.baselines),
      JSON.stringify(result),
    );

    const idRow = this.sql
      .exec<{ id: number }>("SELECT last_insert_rowid() AS id")
      .toArray()[0];

    return json({
      ...result,
      historyId: idRow ? Number(idRow.id) : null,
    });
  }

  private stats(url: URL) {
    const rawPredictor = url.searchParams.get("predictor")?.trim();
    const predictor = rawPredictor || null;
    const rawSplit = (url.searchParams.get("split")?.trim() || "all") as PracticeSplit | "all";
    const split: PracticeSplit | "all" =
      rawSplit === "all" || (PRACTICE_SPLITS as readonly string[]).includes(rawSplit)
        ? rawSplit
        : "all";

    const predictorRows = this.sql
      .exec<{ predictor: string }>(
        "SELECT DISTINCT predictor FROM keiba_practice_history ORDER BY predictor",
      )
      .toArray();
    const availablePredictors = predictorRows.map((r) => r.predictor);

    type HistoryRow = {
      id: number;
      race_id: string;
      date: string;
      track: string;
      race_number: number;
      race_name: string;
      distance_m: number;
      field_size: number;
      split: string;
      predictor: string;
      confidence: number;
      is_first_attempt: number;
      checked_at: string;
      axis: number;
      partners_json: string;
      axis_in_top3: number;
      partners_in_top3_count: number;
      partners_captured_top2: number;
      excluded_in_top3_count: number;
      is_hit: number;
      stake_yen: number;
      payout_yen: number;
      net_yen: number;
      miss_reasons: string;
      baselines_json: string;
      body: string;
    };

    const whereClause = predictor ? "WHERE predictor = ?" : "";
    const params = predictor ? [predictor] : [];
    const rows = this.sql
      .exec<HistoryRow>(
        `SELECT id, race_id, date, track, race_number, race_name, distance_m, field_size, split,
                predictor, confidence, is_first_attempt, checked_at,
                axis, partners_json, axis_in_top3, partners_in_top3_count,
                partners_captured_top2, excluded_in_top3_count, is_hit,
                stake_yen, payout_yen, net_yen, miss_reasons, baselines_json, body
         FROM keiba_practice_history
         ${whereClause}
         ORDER BY checked_at DESC, id DESC`,
        ...params,
      )
      .toArray();

    const entries: KeibaPracticeHistoryEntry[] = rows.map((r) => {
      let parsedBody: Partial<KeibaPracticeCheckResult> | null = null;
      try {
        parsedBody = JSON.parse(r.body) as Partial<KeibaPracticeCheckResult>;
      } catch {
        parsedBody = null;
      }
      return {
        id: r.id,
        raceId: r.race_id,
        date: r.date,
        track: r.track as KeibaPracticeTrack,
        raceNumber: r.race_number,
        raceName: r.race_name,
        distanceM: r.distance_m,
        fieldSize: r.field_size,
        weather: parsedBody?.weather ?? null,
        going: parsedBody?.going ?? null,
        isFinalRace: parsedBody?.isFinalRace ?? isKeibaFinalRace(r.race_name),
        excludeFromTraining:
          parsedBody?.excludeFromTraining ??
          (parsedBody?.officialResult
            ? isKeibaTrainingExcluded({ officialResult: parsedBody.officialResult })
            : false),
        split: r.split as PracticeSplit,
        predictor: r.predictor,
        confidence: r.confidence,
        isFirstAttempt: r.is_first_attempt === 1,
        checkedAt: r.checked_at,
        axis: r.axis,
        partners: JSON.parse(r.partners_json) as number[],
        axisInTop3: r.axis_in_top3 === 1,
        partnersInTop3Count: r.partners_in_top3_count,
        partnersCapturedTop2: r.partners_captured_top2 === 1,
        excludedInTop3Count: r.excluded_in_top3_count,
        isHit: r.is_hit === 1,
        stakeYen: r.stake_yen,
        payoutYen: r.payout_yen,
        netYen: r.net_yen,
        missReasonTags: JSON.parse(r.miss_reasons) as PracticeTag[],
        baselines: JSON.parse(r.baselines_json) as KeibaBaselineEval[],
        tendencyAlignment: parsedBody?.tendencyAlignment ?? null,
      };
    });

    return json(summarizeKeibaPracticeHistory(entries, { predictor, split, availablePredictors }));
  }

  private async importEndpoint(request: Request) {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json({ error: "JSONの解析に失敗しました" }, 400);
    }
    if (!body || typeof body !== "object" || !Array.isArray((body as { races?: unknown }).races)) {
      return json({ error: "races 配列が必要です" }, 400);
    }
    const res = this.importRaces((body as { races: KeibaPracticeRaceRecord[] }).races);
    return json(res);
  }

  async route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/api\/keiba\/practice\/?/, "");
    this.initialize();

    if (path === "meta" && request.method === "GET") return json(this.meta());
    if (path === "random" && request.method === "GET") return this.random(url);
    if (path === "check" && request.method === "POST") return this.check(request);
    if (path === "stats" && request.method === "GET") return this.stats(url);
    if (path === "import" && request.method === "POST") return this.importEndpoint(request);
    if (path === "recalculate" && request.method === "POST") return json(this.recalculateAllHistory());
    return json({ error: "Not found" }, 404);
  }
}
