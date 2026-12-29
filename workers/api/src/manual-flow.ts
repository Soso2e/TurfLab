import {
  arr,
  canonical,
  hash,
  instant,
  isNameReference,
  jstDate,
  money,
  num,
  obj,
  requireCondition,
  rows,
  snapshotContents,
  str,
  ticket,
  type Row,
  type Table,
} from "../../../packages/shared/src/domain";
import {
  get,
  immutablePut,
  type Repository,
} from "../../../packages/shared/src/repository";
import {
  detectJurisdiction,
  lookupCourseSpecs,
  normalizeSurface,
  normalizeTrackName,
} from "../../../packages/shared/src/course-catalog";
import { SCORE_VERSION, scoreWeights } from "../../../packages/shared/src/scoring";
import { audit, confirmBet, saveResult, settle } from "./betting";
import { saveReview } from "./analytics";
import { StagedRepository } from "./storage";

const normalizeName = (v: unknown) =>
  typeof v === "string" ? v.normalize("NFKC").replace(/\s+/gu, " ").trim() : "";

const synthetic = async (kind: string, key: unknown) =>
  `name-only:${kind}:${await hash(key)}`;

function utcIso(v: unknown, field = "日時"): string {
  requireCondition(
    typeof v === "string" &&
      /T.*(?:Z|[+-]\d\d:\d\d)$/.test(v) &&
      Number.isFinite(Date.parse(v)),
    `${field}: 時差付きISO日時が必要です`,
  );
  return new Date(v).toISOString();
}

function parseRaceNumber(raw: unknown): number {
  const n =
    typeof raw === "string" && /^(?:[1-9]|1[0-2])R?$/.test(raw.trim())
      ? Number(raw.trim().replace(/R$/, ""))
      : Number(raw);
  requireCondition(
    Number.isInteger(n) && n >= 1 && n <= 12,
    "レース番号は1〜12の整数です",
  );
  return n;
}

export function isPostStartRecord(row: Row | null | undefined): boolean {
  if (!row) return false;
  if (row.status === "post_start") return true;
  const ev = row.evidence_json;
  if (ev && typeof ev === "object" && !Array.isArray(ev)) {
    const record = ev as Row;
    return record.is_post_start === true || record.timing_status === "post_start";
  }
  return false;
}

export async function resolveRace(repo: Repository, input: Row): Promise<Row> {
  if (typeof input.race_id === "string" && input.race_id.trim()) {
    return get(repo, "races", input.race_id.trim());
  }
  const day = str(input, "date_jst");
  const trackName = normalizeTrackName(input.track);
  requireCondition(trackName.length > 0, "競馬場名が必要です");
  const raceNumber = parseRaceNumber(input.race_number ?? input.race_no);
  const key = `${day}|${trackName}|${raceNumber}`;
  const bySynthetic = await repo.get("races", await synthetic("race", key));
  if (bySynthetic) return bySynthetic;

  const [races, courses, tracks] = await Promise.all([
    repo.list("races"),
    repo.list("course_layouts"),
    repo.list("tracks"),
  ]);
  const courseById = new Map(courses.map((c) => [c.course_id, c]));
  const trackById = new Map(tracks.map((t) => [t.track_id, t]));
  const matched = races.filter((r) => {
    if (r.race_date_jst !== day || r.race_number !== raceNumber) return false;
    const course = courseById.get(r.course_id);
    const track = course ? trackById.get(course.track_id) : undefined;
    return normalizeTrackName(track?.name) === trackName;
  });
  requireCondition(matched.length > 0, "対象レースが見つかりません", 404);
  const strict = matched.find((r) => !isNameReference(r));
  return strict ?? matched[0]!;
}

async function latestSnapshotForRace(
  repo: Repository,
  raceId: string,
): Promise<Row | null> {
  const snapshots = (await repo.list("race_snapshots"))
    .filter((s) => s.race_id === raceId)
    .sort((a, b) => instant(b.captured_at) - instant(a.captured_at));
  return snapshots[0] ?? null;
}

async function ensureSnapshotForRace(
  repo: Repository,
  race: Row,
  entries: Row[],
  capturedAt: string,
  isPostStart: boolean,
): Promise<Row> {
  const existing = await latestSnapshotForRace(repo, str(race, "race_id"));
  if (existing) return existing;
  const snapshotId = await synthetic("snapshot", [
    race.race_id,
    "manual",
    capturedAt,
    entries.map((e) => e.entry_id),
  ]);
  const snapshot: Row = {
    schema_version: "0.2",
    created_at: capturedAt,
    source: "manual_registration",
    source_url: race.source_url ?? "urn:turflab:manual:race",
    retrieved_at: capturedAt,
    available_at: capturedAt,
    valid_as_of: capturedAt,
    is_estimated: true,
    snapshot_id: snapshotId,
    race_id: race.race_id,
    captured_at: capturedAt,
    weather: null,
    going: null,
    entries_state_json: entries,
    scratch_status_json: entries
      .filter((e) => e.status !== "active")
      .map((e) => e.entry_id),
    odds_snapshot_ids_json: [],
    input_hash: "pending",
    evidence_json: {
      manual: true,
      is_post_start: isPostStart,
      timing_status: isPostStart ? "post_start" : "pre_start",
    },
  };
  snapshot.input_hash = await hash(snapshotContents(snapshot));
  await immutablePut(repo, "race_snapshots", snapshot);
  return snapshot;
}

export async function registerManualRace(
  repo: Repository,
  input: Row,
  now: string,
): Promise<Row> {
  const startRaw = input.scheduled_start_at_jst ?? input.scheduled_start_at;
  const start = utcIso(startRaw, "発走時刻");
  const day =
    typeof input.date_jst === "string" && input.date_jst.trim()
      ? input.date_jst.trim()
      : jstDate(start);
  requireCondition(/^\d{4}-\d{2}-\d{2}$/.test(day), "日付はYYYY-MM-DD形式です");
  requireCondition(jstDate(start) === day, "発走時刻と日付(JST)が一致しません");

  const trackName = normalizeTrackName(input.track);
  requireCondition(trackName.length > 0, "競馬場名が必要です");
  const raceNumber = parseRaceNumber(input.race_number ?? input.race_no);
  const key = `${day}|${trackName}|${raceNumber}`;

  const [existingRaces, courses, tracks] = await Promise.all([
    repo.list("races"),
    repo.list("course_layouts"),
    repo.list("tracks"),
  ]);
  const courseById = new Map(courses.map((c) => [c.course_id, c]));
  const trackById = new Map(tracks.map((t) => [t.track_id, t]));
  const existingSame = existingRaces.filter((r) => {
    if (r.race_date_jst !== day || r.race_number !== raceNumber) return false;
    const course = courseById.get(r.course_id);
    const track = course ? trackById.get(course.track_id) : undefined;
    return normalizeTrackName(track?.name) === trackName;
  });

  const isPostStart = instant(now) >= instant(start);
  if (existingSame.length > 0) {
    const existingRace = existingSame.find((r) => !isNameReference(r)) ?? existingSame[0]!;
    const existingEntries = (await repo.list("race_entries"))
      .filter((e) => e.race_id === existingRace.race_id)
      .sort((a, b) => num(a, "horse_number") - num(b, "horse_number"));
    const snapshot = await ensureSnapshotForRace(
      repo,
      existingRace,
      existingEntries,
      now,
      isPostStart,
    );
    return {
      status: "registered",
      already_exists: true,
      timing_status: isPostStart ? "post_start" : "pre_start",
      is_post_start: isPostStart,
      race_id: existingRace.race_id,
      snapshot_id: snapshot.snapshot_id,
      race: existingRace,
      entries: existingEntries,
    };
  }

  const horseInputs = rows(input.horses);
  requireCondition(
    horseInputs.length >= 1 && horseInputs.length <= 18,
    "出走馬は1〜18頭で指定してください",
  );
  const seenNumbers = new Set<number>();
  for (const h of horseInputs) {
    const n = h.horse_number;
    requireCondition(
      typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 18,
      "馬番は1〜18の整数です",
    );
    requireCondition(!seenNumbers.has(n), `馬番${n}が重複しています`);
    seenNumbers.add(n);
    requireCondition(normalizeName(h.horse_name).length > 0, `馬番${n}: 馬名が必要です`);
  }

  const staged = new StagedRepository(repo);
  const sourceUrl =
    typeof input.source_url === "string" && /^https?:\/\//.test(input.source_url)
      ? input.source_url
      : "urn:turflab:manual:race";
  const jurisdictionRaw =
    typeof input.jurisdiction === "string" ? input.jurisdiction.trim().toUpperCase() : "";
  const jurisdiction =
    jurisdictionRaw === "JRA" || jurisdictionRaw === "NAR"
      ? jurisdictionRaw
      : detectJurisdiction(trackName);
  const surface =
    input.surface != null && String(input.surface).trim() !== ""
      ? normalizeSurface(input.surface)
      : "unknown";
  const distanceRaw = input.distance_m;
  const distanceObserved =
    typeof distanceRaw === "number" && Number.isInteger(distanceRaw) && distanceRaw > 0;
  const distanceM = distanceObserved ? distanceRaw : 0;

  const base: Row = {
    schema_version: "0.2",
    created_at: now,
    source: "manual_registration",
    source_url: sourceUrl,
    retrieved_at: now,
    available_at: now,
    valid_as_of: now,
    is_estimated: true,
    evidence_json: {
      manual: true,
      identity_confidence: "name_only",
      official_identity_verified: false,
      race_key: key,
      is_post_start: isPostStart,
      timing_status: isPostStart ? "post_start" : "pre_start",
    },
  };

  async function ensureEntity(table: Table, kind: string, entityKey: unknown, values: Row) {
    const id = await synthetic(kind, entityKey);
    const idKey = `${kind}_id`;
    const found = await staged.get(table, id);
    if (found) return found;
    const row = { ...base, ...values, [idKey]: id };
    await immutablePut(staged, table, row);
    return row;
  }

  const track = await ensureEntity("tracks", "track", trackName, {
    name: trackName,
    jurisdiction,
    timezone: "Asia/Tokyo",
  });
  const specs = distanceObserved
    ? lookupCourseSpecs(trackName, surface === "unknown" ? "ダート" : surface, distanceM)
    : null;
  const course = await ensureEntity("course_layouts", "course", key, {
    track_id: track.track_id,
    surface,
    distance_m: distanceM,
    direction: specs?.direction ?? "unknown",
    layout: specs?.layout ?? "unknown",
    straight_length_m: specs?.straight_length_m ?? null,
    start_to_first_turn_m: specs?.start_to_first_turn_m ?? null,
    course_width_m: specs?.course_width_m ?? null,
    revision: 1,
    evidence_json: {
      ...obj(base.evidence_json),
      distance_observed: distanceObserved,
    },
  });

  const raceId = await synthetic("race", key);
  const race: Row = {
    ...base,
    race_id: raceId,
    course_id: course.course_id,
    jurisdiction,
    external_id: raceId,
    race_date_jst: day,
    race_number: raceNumber,
    name:
      typeof input.race_name === "string" && input.race_name.trim()
        ? input.race_name.trim()
        : `${trackName}${raceNumber}R`,
    scheduled_start_at: start,
    status: "scheduled",
  };
  await immutablePut(staged, "races", race);

  const createdEntries: Row[] = [];
  for (const h of horseInputs) {
    const horseName = normalizeName(h.horse_name);
    const jockeyName = normalizeName(h.jockey) || "未定";
    const horse = await ensureEntity("horses", "horse", horseName, {
      horse_name: horseName,
      sex: null,
      birth_date: null,
      pedigree_json: null,
    });
    const jockey = await ensureEntity("jockeys", "jockey", jockeyName, {
      jockey_name: jockeyName,
      affiliation: "unknown",
    });
    const entryId = await synthetic("entry", [key, h.horse_number]);
    const entry: Row = {
      ...base,
      entry_id: entryId,
      race_id: raceId,
      horse_id: horse.horse_id,
      jockey_id: jockey.jockey_id,
      horse_number: h.horse_number!,
      draw_number: h.draw_number ?? null,
      carried_weight_kg: h.weight_kg ?? null,
      status: ["scratched", "cancelled"].includes(String(h.status))
        ? h.status!
        : "active",
    };
    await immutablePut(staged, "race_entries", entry);
    createdEntries.push(entry);
  }

  createdEntries.sort((a, b) => num(a, "horse_number") - num(b, "horse_number"));
  const snapshot = await ensureSnapshotForRace(
    staged,
    race,
    createdEntries,
    now,
    isPostStart,
  );
  for (const c of staged.changes.values()) await repo.put(c.table, c.after);

  return {
    status: "registered",
    already_exists: false,
    timing_status: isPostStart ? "post_start" : "pre_start",
    is_post_start: isPostStart,
    race_id: raceId,
    snapshot_id: snapshot.snapshot_id,
    race,
    entries: createdEntries,
  };
}

export async function registerManualPrediction(
  repo: Repository,
  input: Row,
  now: string,
): Promise<Row> {
  const race = await resolveRace(repo, input);
  const raceId = str(race, "race_id");
  const entries = (await repo.list("race_entries"))
    .filter((e) => e.race_id === raceId)
    .sort((a, b) => num(a, "horse_number") - num(b, "horse_number"));
  const activeEntries = entries.filter((e) => e.status === "active");
  requireCondition(activeEntries.length > 0, "有効な出走馬がありません");

  const predictedAt = input.predicted_at ? utcIso(input.predicted_at, "予想時刻") : now;
  const isPostStart =
    race.status !== "scheduled" ||
    instant(predictedAt) >= instant(race.scheduled_start_at) ||
    instant(now) >= instant(race.scheduled_start_at);

  const op =
    typeof input.operation_id === "string" && input.operation_id.trim()
      ? input.operation_id.trim()
      : `manual-pred:${await hash([raceId, predictedAt, input.rationale ?? null, input.horse_evaluations ?? null, input.recommendations ?? null])}`;

  const existingOp = await repo.get("import_operations", op);
  if (existingOp) {
    const pid = str(obj(existingOp.expected_rows_json), "prediction_id");
    const existingPred = await repo.get("predictions", pid);
    if (existingPred) {
      return {
        status: existingPred.status,
        auto_locked: existingPred.status === "locked",
        adopted: !isPostStartRecord(existingPred),
        is_post_start: isPostStartRecord(existingPred),
        timing_status: isPostStartRecord(existingPred) ? "post_start" : "pre_start",
        prediction_id: pid,
        race_id: raceId,
        prediction: existingPred,
      };
    }
  }

  const staged = new StagedRepository(repo);
  const snapshot =
    typeof input.snapshot_id === "string" && input.snapshot_id.trim()
      ? await get(staged, "race_snapshots", input.snapshot_id.trim())
      : await ensureSnapshotForRace(staged, race, entries, now, isPostStart);
  requireCondition(snapshot.race_id === raceId, "snapshotは別レースです");

  const producer =
    typeof input.producer === "string" && input.producer.trim()
      ? input.producer.trim()
      : "manual_chat";
  const modelIdentifier =
    typeof input.model === "string" && input.model.trim()
      ? input.model.trim()
      : producer;
  const modelId = await synthetic("model_version", ["manual-v1", modelIdentifier]);
  if (!(await staged.get("model_versions", modelId))) {
    await immutablePut(staged, "model_versions", {
      schema_version: "0.2",
      created_at: now,
      source: "manual_registration",
      source_url: "urn:turflab:manual:model",
      retrieved_at: now,
      available_at: now,
      valid_as_of: now,
      is_estimated: true,
      model_version_id: modelId,
      provider: "Manual/Chat",
      model_identifier: modelIdentifier,
      prompt_version: "manual-v1",
      feature_version: SCORE_VERSION,
      weights_json: scoreWeights,
      parameters_json: { mode: "narrative", manual: true },
      status: "candidate",
    });
  }

  const predictionId = `pred:manual:${await hash([raceId, op])}`;
  const kind = ["morning", "final", "manual"].includes(String(input.kind))
    ? String(input.kind)
    : "manual";

  const prediction: Row = {
    schema_version: "0.2",
    created_at: now,
    source: "manual_registration",
    source_url: "urn:turflab:manual:prediction",
    retrieved_at: predictedAt,
    available_at: predictedAt,
    valid_as_of: predictedAt,
    is_estimated: true,
    prediction_id: predictionId,
    race_id: raceId,
    model_version_id: modelId,
    snapshot_id: snapshot.snapshot_id,
    revision: 1,
    kind,
    status: isPostStart ? "post_start" : "locked",
    predicted_at: predictedAt,
    information_cutoff_at: predictedAt,
    locked_at: isPostStart ? null : now,
    supersedes_prediction_id: null,
    input_hash: snapshot.input_hash,
    feature_ids_json: [],
    rationale:
      typeof input.rationale === "string" && input.rationale.trim()
        ? input.rationale.trim()
        : null,
    import_id: op,
    evidence_json: {
      manual: true,
      producer,
      auto_locked: !isPostStart,
      is_post_start: isPostStart,
      timing_status: isPostStart ? "post_start" : "pre_start",
      late_entry: isPostStart,
      registered_at: now,
      scheduled_start_at: race.scheduled_start_at,
    },
  };
  await immutablePut(staged, "predictions", prediction);

  // Build evaluations for all active entries (using provided evaluations or defaults).
  const providedEvals = Array.isArray(input.horse_evaluations)
    ? rows(input.horse_evaluations)
    : [];
  const providedByHorse = new Map<number, Row>();
  for (const ev of providedEvals) {
    if (typeof ev.horse_number === "number") {
      providedByHorse.set(ev.horse_number, ev);
    } else if (typeof ev.entry_id === "string") {
      const entry = activeEntries.find((e) => e.entry_id === ev.entry_id);
      if (entry) providedByHorse.set(num(entry, "horse_number"), ev);
    }
  }

  // Prioritize horses appearing in recommendations/bets if evaluations were omitted.
  const priorityHorses: number[] = [];
  for (const r of Array.isArray(input.recommendations) ? rows(input.recommendations) : []) {
    if (Array.isArray(r.selections)) {
      for (const n of r.selections) {
        if (typeof n === "number" && !priorityHorses.includes(n)) priorityHorses.push(n);
      }
    }
  }
  const rankedEntries = [...activeEntries].sort((a, b) => {
    const na = num(a, "horse_number");
    const nb = num(b, "horse_number");
    const ea = providedByHorse.get(na);
    const eb = providedByHorse.get(nb);
    if (ea?.rank != null && eb?.rank != null) return Number(ea.rank) - Number(eb.rank);
    if (ea?.rank != null) return -1;
    if (eb?.rank != null) return 1;
    const pa = priorityHorses.indexOf(na);
    const pb = priorityHorses.indexOf(nb);
    if (pa >= 0 && pb >= 0) return pa - pb;
    if (pa >= 0) return -1;
    if (pb >= 0) return 1;
    return na - nb;
  });

  const evalRows: Row[] = [];
  for (let i = 0; i < rankedEntries.length; i++) {
    const entry = rankedEntries[i]!;
    const hn = num(entry, "horse_number");
    const given = providedByHorse.get(hn);
    const evRow: Row = {
      schema_version: "0.2",
      created_at: now,
      evaluation_id: `${predictionId}:${entry.entry_id}`,
      prediction_id: predictionId,
      entry_id: entry.entry_id,
      rank: typeof given?.rank === "number" ? given.rank : i + 1,
      score: typeof given?.score === "number" ? given.score : null,
      win_probability:
        typeof given?.win_probability === "number" ? given.win_probability : null,
      top3_probability:
        typeof given?.top3_probability === "number" ? given.top3_probability : null,
      abilities_json: given?.abilities ?? {},
      course_fit: typeof given?.course_fit === "string" ? given.course_fit : null,
      jockey_fit: typeof given?.jockey_fit === "string" ? given.jockey_fit : null,
      expected_position:
        typeof given?.expected_position === "string" ? given.expected_position : null,
      evidence_json: given ?? { horse_number: hn, manual: true },
    };
    await immutablePut(staged, "horse_evaluations", evRow);
    evalRows.push(evRow);
  }

  const simulationId = `sim:manual:${await hash([predictionId])}`;
  const scenarios = Array.isArray(input.scenarios) ? input.scenarios : [];
  await immutablePut(staged, "simulation_runs", {
    schema_version: "0.2",
    created_at: now,
    simulation_id: simulationId,
    prediction_id: predictionId,
    mode: "narrative",
    status: "complete",
    scenarios_json: scenarios,
    engine_version: null,
    input_hash: snapshot.input_hash,
    seed: null,
    trial_count: null,
    outputs_json: { manual: true, is_post_start: isPostStart },
    started_at: predictedAt,
    completed_at: now,
  });

  const recInputs = Array.isArray(input.recommendations)
    ? rows(input.recommendations)
    : [];
  const activeNumbers = activeEntries.map((e) => num(e, "horse_number"));
  const recRows: Row[] = [];
  for (let i = 0; i < recInputs.length; i++) {
    const r = recInputs[i]!;
    const tType = str(r, "ticket_type");
    const sel = ticket(tType, r.selections, activeNumbers);
    const recRow: Row = {
      schema_version: "0.2",
      created_at: now,
      recommendation_id:
        typeof r.recommendation_id === "string" && r.recommendation_id.trim()
          ? r.recommendation_id.trim()
          : `rec:manual:${await hash([predictionId, i, tType, sel])}`,
      prediction_id: predictionId,
      simulation_id: simulationId,
      ticket_type: tType,
      selections_json: sel,
      estimated_probability:
        typeof r.estimated_probability === "number" ? r.estimated_probability : null,
      odds_snapshot_id: null,
      estimated_ev: null,
      suggested_amount_yen:
        typeof r.suggested_amount_yen === "number"
          ? money(r.suggested_amount_yen, true)
          : 0,
      reason: typeof r.reason === "string" ? r.reason : "手動予想",
    };
    await immutablePut(staged, "recommendations", recRow);
    recRows.push(recRow);
  }

  // Auto-adopt ONLY when pre-start. Post-start predictions are NEVER adopted
  // so they stay excluded from formal learning/evaluation metrics.
  let adoption: Row | null = null;
  if (!isPostStart) {
    adoption = {
      schema_version: "0.2",
      created_at: now,
      adoption_id: `adopt:${raceId}`,
      race_id: raceId,
      prediction_id: predictionId,
      adopted_at: now,
      selection_rule_version: "auto-lock-v1",
    };
    await staged.put("prediction_adoptions", adoption);
  }

  await staged.put("import_operations", {
    schema_version: "0.2",
    created_at: now,
    import_id: op,
    idempotency_key: op,
    payload_hash: await hash(input),
    expected_rows_json: { prediction_id: predictionId },
    stage_checkpoint_json: { [predictionId]: { status: "complete" } },
    status: "complete",
    completed_at: now,
  });

  for (const c of staged.changes.values()) await repo.put(c.table, c.after);

  return {
    status: prediction.status,
    auto_locked: !isPostStart,
    adopted: !isPostStart,
    is_post_start: isPostStart,
    timing_status: isPostStart ? "post_start" : "pre_start",
    prediction_id: predictionId,
    race_id: raceId,
    prediction,
    adoption,
    evaluations_count: evalRows.length,
    recommendations_count: recRows.length,
  };
}

export async function registerManualBet(
  repo: Repository,
  input: Row,
  now: string,
  aiCashYen: number | null = null,
): Promise<Row> {
  const race = await resolveRace(repo, input);
  const raceId = str(race, "race_id");

  let prediction: Row | undefined;
  if (typeof input.prediction_id === "string" && input.prediction_id.trim()) {
    prediction = await get(repo, "predictions", input.prediction_id.trim());
    requireCondition(prediction.race_id === raceId, "予想のレースIDが不一致です");
  } else {
    const adopted = (await repo.list("prediction_adoptions")).find(
      (a) => a.race_id === raceId,
    );
    if (adopted) {
      prediction = await repo.get("predictions", str(adopted, "prediction_id"));
    }
    if (!prediction) {
      prediction = (await repo.list("predictions"))
        .filter((p) => p.race_id === raceId)
        .sort((a, b) => instant(b.created_at) - instant(a.created_at))[0];
    }
    requireCondition(
      prediction != null,
      "先にこのレースの予想を登録してください",
    );
  }

  const betSource = input.bet_source === "user_actual" ? "user_actual" : "virtual";
  const type = str(input, "ticket_type");
  const activeNumbers = (await repo.list("race_entries"))
    .filter((e) => e.race_id === raceId && e.status === "active")
    .map((e) => num(e, "horse_number"));
  const selection = ticket(type, input.selections, activeNumbers);
  const amount = money(input.amount_yen);
  const op =
    typeof input.operation_id === "string" && input.operation_id.trim()
      ? input.operation_id.trim()
      : `manual-bet:${await hash([raceId, prediction!.prediction_id, type, selection, amount, betSource])}`;

  const isPostStart =
    race.status !== "scheduled" ||
    instant(now) >= instant(race.scheduled_start_at) ||
    prediction!.status !== "locked" ||
    isPostStartRecord(prediction);

  if (!isPostStart) {
    const confirmed = await confirmBet(
      repo,
      {
        operation_id: op,
        race_id: raceId,
        prediction_id: prediction!.prediction_id,
        recommendation_id: input.recommendation_id ?? null,
        ticket_type: type,
        selections: selection,
        amount_yen: amount,
      },
      now,
      aiCashYen,
    );
    const enriched: Row = {
      ...confirmed,
      evidence_json: {
        ...obj(confirmed.evidence_json ?? {}),
        manual: true,
        bet_source: betSource,
        is_post_start: false,
        timing_status: "pre_start",
        ...(typeof input.note === "string" && input.note.trim()
          ? { note: input.note.trim() }
          : {}),
      },
    };
    await repo.put("virtual_bets", enriched);
    return {
      ...enriched,
      is_post_start: false,
      timing_status: "pre_start",
      bet_source: betSource,
    };
  }

  // Post-start (late entry): record for audit/history, but status="post_start"
  // keeps it strictly out of confirmed bankroll, purchaseStats, and formal learning.
  const prior = (await repo.list("virtual_bets")).find((b) => b.operation_id === op);
  if (prior) {
    requireCondition(
      prior.race_id === raceId &&
        prior.ticket_type === type &&
        canonical(prior.selections_json) === canonical(selection) &&
        prior.amount_yen === amount,
      "同operation_id・異内容です",
      409,
    );
    return {
      ...prior,
      is_post_start: true,
      timing_status: "post_start",
      bet_source: betSource,
    };
  }
  const lateBet: Row = {
    schema_version: "0.2",
    created_at: now,
    bet_id: `bet:${op}`,
    race_id: raceId,
    prediction_id: prediction!.prediction_id,
    recommendation_id: input.recommendation_id ?? null,
    ticket_type: type,
    selections_json: selection,
    amount_yen: amount,
    confirmed_at: now,
    budget_date_jst: jstDate(now),
    status: "post_start",
    operation_id: op,
    evidence_json: {
      manual: true,
      bet_source: betSource,
      is_post_start: true,
      timing_status: "post_start",
      late_entry: true,
      ...(typeof input.note === "string" && input.note.trim()
        ? { note: input.note.trim() }
        : {}),
    },
  };
  await immutablePut(repo, "virtual_bets", lateBet);
  await audit(repo, op, "confirm-bet-post-start", "virtual_bets", now, null, lateBet);
  return {
    ...lateBet,
    is_post_start: true,
    timing_status: "post_start",
    bet_source: betSource,
  };
}

export async function recordManualFlow(
  repo: Repository,
  input: Row,
  now: string,
  aiCashYen: number | null = null,
): Promise<Row> {
  const raceInput = input.race && typeof input.race === "object" && !Array.isArray(input.race)
    ? obj(input.race)
    : input;
  const raceResult = await registerManualRace(repo, raceInput, now);
  const raceId = str(raceResult, "race_id");

  const rawBets = Array.isArray(input.bets)
    ? rows(input.bets)
    : input.bet && typeof input.bet === "object" && !Array.isArray(input.bet)
      ? [obj(input.bet)]
      : input.ticket_type != null
        ? [input]
        : [];

  const predInput =
    input.prediction && typeof input.prediction === "object" && !Array.isArray(input.prediction)
      ? obj(input.prediction)
      : {};
  const recommendations = Array.isArray(predInput.recommendations)
    ? predInput.recommendations
    : rawBets.map((b) => ({
        ticket_type: b.ticket_type,
        selections: b.selections,
        suggested_amount_yen: b.amount_yen ?? 0,
        reason: typeof b.note === "string" ? b.note : "手動登録",
      }));

  const predResult = await registerManualPrediction(
    repo,
    {
      ...predInput,
      race_id: raceId,
      snapshot_id: raceResult.snapshot_id,
      predicted_at: predInput.predicted_at ?? input.predicted_at,
      rationale: predInput.rationale ?? input.rationale,
      producer: predInput.producer ?? input.producer,
      model: predInput.model ?? input.model,
      kind: predInput.kind ?? input.kind,
      recommendations,
    },
    now,
  );

  const betsResult: Row[] = [];
  for (const b of rawBets) {
    betsResult.push(
      await registerManualBet(
        repo,
        {
          ...b,
          race_id: raceId,
          prediction_id: predResult.prediction_id,
        },
        now,
        aiCashYen,
      ),
    );
  }

  return {
    status: "complete",
    race: raceResult,
    prediction: predResult,
    bets: betsResult,
    is_post_start: predResult.is_post_start,
    timing_status: predResult.timing_status,
  };
}

export async function recordManualResult(
  repo: Repository,
  input: Row,
  now: string,
): Promise<Row> {
  const race = await resolveRace(repo, input);
  const raceId = str(race, "race_id");
  const entries = (await repo.list("race_entries"))
    .filter((e) => e.race_id === raceId)
    .sort((a, b) => num(a, "horse_number") - num(b, "horse_number"));
  requireCondition(entries.length > 0, "レースの出走馬が登録されていません");

  const existingResults = (await repo.list("race_results"))
    .filter((r) => r.race_id === raceId)
    .sort((a, b) => num(b, "revision") - num(a, "revision"));
  const latest = existingResults[0];
  const revision = latest ? num(latest, "revision") + 1 : 1;
  const resultId =
    typeof input.result_id === "string" && input.result_id.trim()
      ? input.result_id.trim()
      : `result:manual:${raceId}:v${revision}`;

  const rawOrder = arr(input, "finish_order");
  const finishOrder: number[][] = rawOrder.map((g) =>
    Array.isArray(g) ? g.map(Number) : [Number(g)],
  );
  const entryStatus: Record<string, string> = {};
  const givenStatuses =
    input.entry_status && typeof input.entry_status === "object" && !Array.isArray(input.entry_status)
      ? obj(input.entry_status)
      : {};
  const finishedInOrder = new Set(finishOrder.flat());
  for (const e of entries) {
    const hn = String(e.horse_number);
    if (givenStatuses[hn] != null) {
      entryStatus[hn] = String(givenStatuses[hn]);
    } else if (finishedInOrder.has(Number(e.horse_number))) {
      entryStatus[hn] = "finished";
    } else if (e.status === "scratched" || e.status === "cancelled") {
      entryStatus[hn] = String(e.status);
    } else {
      entryStatus[hn] = "dnf";
    }
  }

  const publishedAt = input.published_at
    ? utcIso(input.published_at, "公表時刻")
    : now;
  const sourceUrl =
    typeof input.source_url === "string" && input.source_url.startsWith("https://")
      ? input.source_url
      : "https://www.keiba.go.jp/";

  const payoutInputs = Array.isArray(input.payouts) ? rows(input.payouts) : [];
  const payouts = await Promise.all(
    payoutInputs.map(async (p) => {
      const tType = str(p, "ticket_type");
      const sel = p.selections_json ?? p.selections;
      return {
        payout_id:
          typeof p.payout_id === "string" && p.payout_id.trim()
            ? p.payout_id.trim()
            : `payout:manual:${await hash([resultId, tType, sel])}`,
        ticket_type: tType,
        selections_json: sel,
        payout_per_100_yen: num(p, "payout_per_100_yen"),
        ...(p.refund_rule_json != null ? { refund_rule_json: p.refund_rule_json } : {}),
      };
    }),
  );

  const savedResult = await saveResult(
    repo,
    {
      result: {
        result_id: resultId,
        race_id: raceId,
        revision,
        official_status:
          typeof input.official_status === "string" ? input.official_status : "official",
        published_at: publishedAt,
        finish_order_json: finishOrder,
        entry_status_json: entryStatus,
        supersedes_result_id: latest?.result_id ?? null,
        source_url: sourceUrl,
        retrieved_at: now,
        valid_as_of: publishedAt,
        available_at: publishedAt,
        is_estimated: false,
      },
      payouts,
      payouts_complete: input.payouts_complete ?? true,
    },
    now,
  );

  const settled = await settle(repo, str(savedResult, "result_id"), now);

  let savedReview: Row | null = null;
  if (input.review && typeof input.review === "object" && !Array.isArray(input.review)) {
    const rev = obj(input.review);
    let predictionId = typeof rev.prediction_id === "string" ? rev.prediction_id : null;
    if (!predictionId) {
      const adopted = (await repo.list("prediction_adoptions")).find(
        (a) => a.race_id === raceId,
      );
      predictionId = adopted ? str(adopted, "prediction_id") : null;
    }
    if (!predictionId) {
      const latestPred = (await repo.list("predictions"))
        .filter((p) => p.race_id === raceId)
        .sort((a, b) => instant(b.created_at) - instant(a.created_at))[0];
      predictionId = latestPred ? str(latestPred, "prediction_id") : null;
    }
    requireCondition(predictionId != null, "レビュー対象の予想が見つかりません");
    savedReview = await saveReview(
      repo,
      {
        review_id:
          typeof rev.review_id === "string" && rev.review_id.trim()
            ? rev.review_id.trim()
            : `review:manual:${await hash([raceId, savedResult.result_id, predictionId])}`,
        prediction_id: predictionId,
        result_id: savedResult.result_id,
        observations_json: rev.observations_json ?? rev.observations ?? [],
        hypotheses_json: rev.hypotheses_json ?? rev.hypotheses ?? [],
        unknowns_json: rev.unknowns_json ?? rev.unknowns ?? [],
        validation_plan_json: rev.validation_plan_json ?? rev.validation_plan ?? [],
      },
      now,
    );
  }

  return {
    status: "complete",
    race_id: raceId,
    result: savedResult,
    settlements: settled,
    review: savedReview,
  };
}
