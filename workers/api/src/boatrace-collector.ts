import { hash } from "../../../packages/shared/src/domain";
import {
  BOAT_STAKE, BoatDataMissing, freezeBoatRace, hasWeatherData, mergeWeather, settleBoatRace, summarizeBoatRaces,
  type BoatExhibition, type BoatRecord, type BoatResult,
} from "../../../packages/shared/src/boatrace";
import {
  freezeB11, reconstructB11, summarizeB11, evaluateCourseGate, type B11ResearchItem, type B11ResearchRecord,
} from "../../../packages/shared/src/boatrace-b11";
import { topThree } from "../../../packages/shared/src/boatrace-b13";
import {
  analyzeExhibitionTendency, B13V2_CONFIG, B13V2_VERSION, B13V3EX_VERSION, evaluateB13V2,
  extractB13V2Features, fitB13V2NoEx, fitB13V3Ex, predictB13V2,
  VIRTUAL_BANKROLL_INITIAL_YEN, type B13V2FittedModel, type B13V2RaceFeatures,
} from "../../../packages/shared/src/boatrace-b13-v2";
import {
  computeRacePredictability, ensembleDistributions, pickHeadFixedTop2,
  type RacePredictabilityAssessment,
} from "../../../packages/shared/src/boatrace-b13-v4";
import {
  fitHydro, HYDRO_ENS_VERSION, HYDRO_VERSION, predictHydro, type HydroFittedModel,
} from "../../../packages/shared/src/boatrace-hydro";
import { selectHydroEnsRace, type HydroEnsSelection } from "../../../packages/shared/src/hydroens-selection";
import { evaluateResearch, parseResearchRequest, researchDates, researchRaces, type ResearchDay } from "../../../packages/shared/src/boatrace-research-explorer";
import {
  buildPracticePreRaceInfo, evaluatePracticeBets, hasPreRaceNonStandardEntry, hasPreRaceSingleFlying,
  matchesPracticeFilter, parsePracticeBoat1Grades, parsePracticeCheckRequest, summarizePracticeHistory,
  type PracticeBeforeInfoInput, type PracticeBetEvaluation, type PracticeFilterOptions,
  type PracticeHistoryEntry, type PracticeMissReasonTag, type PracticeRacelistInput, type PracticeTicketType,
} from "../../../packages/shared/src/boatrace-practice";
import { isChallengeReady, type ChallengeMeta, type ChallengeOdds } from "../../../packages/shared/src/boatrace-challenge";
import { extractBuilderDay } from "../../../packages/shared/src/boatrace-model-builder";
import {
  BoatOfficialSource, japanDate, officialUrl, parseAllResultPayouts, parseBeforeInfoDetails, parseOdds,
  parseMeetingGrades, parseOddsStatus, parseProgram, parseRacelist, parseResult, parseTrifectaFull, parseVenues, type RacelistEntry,
} from "./boatrace-official";
import {
  BoatOfficialCollection, exhibitionSize, OFFICIAL_BATCH, toBoatExhibition, type Observation,
} from "./boatrace-official-collection";
import {
  BoatAiService, buildBoatRacePredictionPrompt, DEFAULT_BOAT_AI_MODEL,
} from "./boatrace-ai";

const MINUTE = 60_000;
const CYCLE = 30 * MINUTE;
const DAY = 1440 * MINUTE;
const FIRST_CAPTURE = 145_000;
const RESULT_DELAY = 15 * MINUTE;
const INITIAL_BANKROLL = 100_000;
const BET_COST = 2 * BOAT_STAKE;
const cycleStart = (time: number) => time - time % CYCLE;
// 公式サイトの応答は8〜10秒かかることがある
const ODDS_WAIT = 25_000;
const TRIFECTA_COMBINATIONS = 120;
/** チャレンジに出題できる行: 結果確定・払戻あり・スタート展示6艇。 */
const CHALLENGE_WHERE = `json_extract(r.body, '$.result.status') = 'official'
  AND json_extract(r.body, '$.result.special') IS NULL
  AND json_extract(r.body, '$.result.payouts') <> '{}'
  AND (json_array_length(r.body, '$.exhibition.entries') = 6 OR EXISTS (
    SELECT 1 FROM boat_official_observations o
    WHERE o.id = r.id AND o.kind = 'beforeinfo' AND json_array_length(o.body, '$.entries') = 6))`;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ID_PATTERN = /^\d{4}-\d{2}-\d{2}-(?:0[1-9]|1\d|2[0-4])-(?:[1-9]|1[0-2])$/;
const message = (err: unknown) => err instanceof Error ? err.message : String(err);
const json = (body: unknown, status = 200) => Response.json(body, {
  status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
});

interface CollectorStatus {
  enabled: boolean;
  shadowExhibition?: boolean;
  lastRun: string | null;
  issue: string | null;
}

export interface ShadowPredictionRecord {
  schemaVersion: typeof B13V2_VERSION;
  raceId: string;
  date: string;
  cutoff: string;
  frozenAt: string;
  mainModel: "HydroEns" | "B13v3Ex" | "B13v2Pre";
  virtualBudgetYen: typeof VIRTUAL_BANKROLL_INITIAL_YEN;
  hasPreCutoffExhibition: boolean;
  preUsedNoEx: boolean;
  inputs: B13V2RaceFeatures;
  trainingCount: number;
  selection?: RacePredictabilityAssessment;
  hydroEnsSelection?: HydroEnsSelection;
  predictions: {
    HydroEns?: { version: string; tickets: string[]; top5: { combination: string; probability: number }[] };
    Hydro?: { version: string; tickets: string[]; top5: { combination: string; probability: number }[] };
    B13v3Ex?: { version: string; tickets: string[]; top5: { combination: string; probability: number }[] };
    B13v2Pre?: { version: string; tickets: string[]; top5: { combination: string; probability: number }[] };
    B13v4?: { version: string; tickets: string[]; top5: { combination: string; probability: number }[] };
    B13Ens?: { version: string; tickets: string[]; top5: { combination: string; probability: number }[] };
    B13v2?: { version: string; tickets: string[]; top5: { combination: string; probability: number }[] };
    B13v2NoEx?: { version: string; tickets: string[]; top5: { combination: string; probability: number }[] };
    B13?: { version: string; tickets: string[]; top5: { combination: string; probability: number }[] };
    B01?: { version: string; tickets: string[] };
    B02?: { version: string; tickets: string[] };
    FIXED123?: { version: string; tickets: string[] };
  };
}

interface CachedDayModels {
  date: string;
  trainingCount: number;
  modelV3Ex: B13V2FittedModel | null;
  modelHydro: HydroFittedModel | null;
  modelNoEx: B13V2FittedModel | null;
}

interface ProgramSync {
  date: string;
  next: number;
  pending: { code: string; name: string }[];
  errors: string[];
}

type Row = {
  id: string;
  body: string;
  cutoff: number;
  capture_next: number;
  result_next: number;
};

export class BoatCollector {
  constructor(
    private readonly state: DurableObjectState,
    private readonly source: Pick<BoatOfficialSource, "page"> = new BoatOfficialSource(),
  ) {
    this.collection = new BoatOfficialCollection(state.storage.sql, source);
    this.ai = new BoatAiService(state.storage.sql);
  }

  private readonly collection: BoatOfficialCollection;
  private readonly ai: BoatAiService;
  private readonly researchGrades = new Map<string, { expires: number; grades: ResearchDay["grades"] }>();
  private historicalSeedDate?: string;

  private get sql() {
    return this.state.storage.sql;
  }

  private async status(): Promise<CollectorStatus> {
    return await this.state.storage.get<CollectorStatus>("boat-status") ??
      { enabled: false, lastRun: null, issue: null };
  }

  private initialize() {
    this.sql.exec("CREATE TABLE IF NOT EXISTS boat_purchase_pause (id INTEGER PRIMARY KEY)");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS boat_races (
      id TEXT PRIMARY KEY, date TEXT NOT NULL, body TEXT NOT NULL, cutoff INTEGER NOT NULL,
      capture_next INTEGER NOT NULL, result_next INTEGER NOT NULL
    )`);
    this.sql.exec("CREATE INDEX IF NOT EXISTS boat_day ON boat_races(date, cutoff, id)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS boat_capture ON boat_races(capture_next, cutoff)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS boat_result ON boat_races(result_next)");
    this.collection.initialize();
    this.sql.exec(`CREATE TABLE IF NOT EXISTS boat_archive_imports (
      date TEXT PRIMARY KEY, hash TEXT NOT NULL
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS boat_result_revisions (
      id TEXT NOT NULL, fetched_at TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (id, fetched_at)
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS boat_auto_bets (
      race_id TEXT PRIMARY KEY, hour INTEGER NOT NULL UNIQUE, stake INTEGER NOT NULL,
      payout INTEGER, refund INTEGER
    )`);
    // 研究用（B11×級別σ）。実購入台帳とは別表。発走前に凍結した行は追記のみ。
    this.sql.exec(`CREATE TABLE IF NOT EXISTS boat_research (
      race_id TEXT PRIMARY KEY, date TEXT NOT NULL, frozen_at TEXT NOT NULL, body TEXT NOT NULL
    )`);
    this.sql.exec("CREATE INDEX IF NOT EXISTS boat_research_day ON boat_research(date)");
    // 仮想運用モデル群（HydroEns メイン＋Hydro・B13v3Ex）の予測凍結テーブル。データリーク防止用。
    this.sql.exec(`CREATE TABLE IF NOT EXISTS boat_shadow_predictions (
      race_id TEXT PRIMARY KEY, date TEXT NOT NULL, frozen_at TEXT NOT NULL, body TEXT NOT NULL
    )`);
    this.sql.exec("CREATE INDEX IF NOT EXISTS boat_shadow_day ON boat_shadow_predictions(date)");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS boat_shadow_models (
      date TEXT PRIMARY KEY, body TEXT NOT NULL
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS boat_research_grades (
      date TEXT PRIMARY KEY, grades TEXT NOT NULL, fetched_at INTEGER NOT NULL
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS boat_practice_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      race_id TEXT NOT NULL,
      date TEXT NOT NULL,
      venue TEXT NOT NULL,
      venue_name TEXT NOT NULL,
      race_number INTEGER NOT NULL,
      predictor TEXT,
      checked_at TEXT NOT NULL,
      bet_count INTEGER NOT NULL,
      hit_count INTEGER NOT NULL,
      refund_count INTEGER NOT NULL,
      is_hit INTEGER NOT NULL,
      total_stake_yen INTEGER NOT NULL,
      total_payout_yen INTEGER NOT NULL,
      total_net_yen INTEGER NOT NULL,
      kimarite TEXT,
      top3_popularity INTEGER,
      has_single_flying INTEGER NOT NULL,
      non_standard_entry INTEGER NOT NULL,
      boat1_grade TEXT,
      a1_count INTEGER NOT NULL,
      miss_reasons TEXT NOT NULL,
      bets_json TEXT NOT NULL,
      body TEXT NOT NULL
    )`);
    this.sql.exec("CREATE INDEX IF NOT EXISTS boat_practice_history_predictor ON boat_practice_history(predictor, checked_at)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS boat_practice_history_race ON boat_practice_history(race_id)");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS boat_practice_odds (
      race_id TEXT PRIMARY KEY, fetched_at TEXT NOT NULL, body TEXT NOT NULL
    )`);
    this.ai.initialize();
  }

  private getOrFitDayModels(date: string): CachedDayModels {
    const cached = this.sql.exec<{ body: string }>("SELECT body FROM boat_shadow_models WHERE date = ?", date).toArray()[0];
    if (cached) {
      const parsed = JSON.parse(cached.body) as CachedDayModels;
      if (parsed.modelV3Ex !== undefined && parsed.modelHydro?.version === HYDRO_VERSION && parsed.modelNoEx !== undefined) return parsed;
    }
    const asOfMs = Date.parse(`${date}T00:00:00+09:00`);
    const rows = this.sql.exec<{ body: string }>(
      "SELECT body FROM boat_races WHERE date < ? ORDER BY date, id",
      date,
    ).toArray();
    const trainingRaw: { race: BoatRecord; order: number[] }[] = [];
    for (const row of rows) {
      const r = JSON.parse(row.body) as BoatRecord;
      const pMs = Date.parse(r.program?.fetchedAt ?? "");
      const cMs = Date.parse(r.freeze?.cutoff ?? r.cutoff ?? "");
      const resMs = Date.parse(r.result?.evidence?.fetchedAt ?? "");
      if (!Number.isFinite(pMs) || !Number.isFinite(cMs) || pMs >= cMs) continue;
      if (!Number.isFinite(resMs) || resMs >= asOfMs) continue;
      const order = topThree(r);
      if (order) trainingRaw.push({ race: r, order });
    }
    const trainingFeatures = trainingRaw.map(({ race, order }) => ({
      race,
      features: extractB13V2Features(race, { preCutoffExhibitionOnly: true }),
      order,
    }));
    const modelV3Ex = fitB13V3Ex(trainingFeatures);
    const modelNoEx = fitB13V2NoEx(trainingFeatures);
    const modelHydro = fitHydro(trainingFeatures, modelNoEx);
    const built: CachedDayModels = { date, trainingCount: trainingRaw.length, modelV3Ex, modelHydro, modelNoEx };
    this.sql.exec("INSERT OR REPLACE INTO boat_shadow_models (date, body) VALUES (?, ?)", date, JSON.stringify(built));
    return built;
  }

  /** 発走前（now < cutoff）に HydroEns メインおよび並行比較モデルの入力・出力・バージョンを凍結する。 */
  private freezeShadowPredictions(race: BoatRecord, now: Date) {
    const cutoffIso = race.freeze?.cutoff ?? race.cutoff;
    if (!cutoffIso) return;
    const cutoffMs = Date.parse(cutoffIso);
    if (!Number.isFinite(cutoffMs) || now.getTime() >= cutoffMs) return;

    const fPre = extractB13V2Features(race, { preCutoffExhibitionOnly: true });
    const prev = this.sql.exec<{ body: string }>(
      "SELECT body FROM boat_shadow_predictions WHERE race_id = ?",
      race.id,
    ).toArray()[0];
    if (prev) {
      const old = JSON.parse(prev.body) as ShadowPredictionRecord;
      if (old.hasPreCutoffExhibition || !fPre.hasCompleteExhibition) return;
    }

    const models = this.getOrFitDayModels(race.date);
    if (!models.modelNoEx) return;

    const predNoEx = predictB13V2(models.modelNoEx, fPre);
    const preUsedNoEx = !fPre.hasCompleteExhibition;
    const predV3Ex = fPre.hasCompleteExhibition && models.modelV3Ex ? predictB13V2(models.modelV3Ex, fPre) : predNoEx;
    const predHydro = models.modelHydro ? predictHydro(models.modelHydro, race, fPre) : predNoEx;
    const predHydroEnsDist = ensembleDistributions(predV3Ex.distribution, predHydro.distribution, 0.5);
    const selection = computeRacePredictability(
      race,
      fPre,
      predHydro.distribution,
      models.modelHydro?.venueStats.venueB1Diff[race.venue] ?? 0,
    );

    const pick = (dist: readonly { combination: string; probability: number }[]) => ({
      tickets: dist.slice(0, B13V2_CONFIG.ticketCount).map((d) => d.combination),
      top5: dist.slice(0, 5),
    });

    const record: ShadowPredictionRecord = {
      schemaVersion: B13V2_VERSION,
      raceId: race.id,
      date: race.date,
      cutoff: cutoffIso,
      frozenAt: now.toISOString(),
      mainModel: "HydroEns",
      virtualBudgetYen: VIRTUAL_BANKROLL_INITIAL_YEN,
      hasPreCutoffExhibition: fPre.hasCompleteExhibition,
      preUsedNoEx,
      inputs: fPre,
      trainingCount: models.trainingCount,
      selection,
      predictions: {
        HydroEns: { version: HYDRO_ENS_VERSION, ...pick(predHydroEnsDist) },
        Hydro: {
          version: HYDRO_VERSION,
          tickets: pickHeadFixedTop2(predHydro.distribution),
          top5: predHydro.distribution.slice(0, 5),
        },
        B13v3Ex: { version: B13V3EX_VERSION, ...pick(predV3Ex.distribution) },
      },
    };
    record.hydroEnsSelection = selectHydroEnsRace(record);

    if (prev) {
      this.sql.exec(
        "UPDATE boat_shadow_predictions SET frozen_at = ?, body = ? WHERE race_id = ?",
        record.frozenAt,
        JSON.stringify(record),
        race.id,
      );
    } else {
      this.sql.exec(
        "INSERT INTO boat_shadow_predictions (race_id, date, frozen_at, body) VALUES (?, ?, ?, ?)",
        race.id,
        race.date,
        record.frozenAt,
        JSON.stringify(record),
      );
    }
  }

  /** 発走前の番組・展示から事前特徴量・B11出力・各閾値判定を凍結する。級別欠損または展示進入未凍結の行のみ、締切前なら更新可。 */
  private freezeResearch(race: BoatRecord, now: Date) {
    const record = freezeB11(race, now);
    if (!record) return;
    const prev = this.sql.exec<{ body: string }>("SELECT body FROM boat_research WHERE race_id = ?", race.id).toArray()[0];
    if (prev) {
      const old = JSON.parse(prev.body) as B11ResearchRecord;
      const gradeUpgraded = old.evaluation.b11.status === "unjudged" && record.evaluation.b11.status !== "unjudged";
      const gateUpgraded = (!old.evaluation.courseGate || old.evaluation.courseGate.status === "pending") &&
        record.evaluation.courseGate?.status !== "pending" && record.evaluation.courseGate?.timing === "pre-cutoff";
      if (!gradeUpgraded && !gateUpgraded) return;
      this.sql.exec("UPDATE boat_research SET frozen_at = ?, body = ? WHERE race_id = ?",
        record.frozenAt, JSON.stringify(record), race.id);
      return;
    }
    this.sql.exec("INSERT INTO boat_research (race_id, date, frozen_at, body) VALUES (?, ?, ?, ?)",
      race.id, race.date, record.frozenAt, JSON.stringify(record));
  }

  private bankroll() {
    const totals = this.sql.exec<{ stake: number; payout: number; refund: number; pending: number }>(`
      SELECT COALESCE(SUM(stake), 0) AS stake, COALESCE(SUM(payout), 0) AS payout,
        COALESCE(SUM(refund), 0) AS refund,
        COALESCE(SUM(CASE WHEN payout IS NULL THEN stake ELSE 0 END), 0) AS pending
      FROM boat_auto_bets`).one();
    const balance = INITIAL_BANKROLL - totals.stake + totals.payout + totals.refund;
    return { initial: INITIAL_BANKROLL, balance, ...totals };
  }

  private purchasesPaused() {
    return this.sql.exec("SELECT id FROM boat_purchase_pause WHERE id = 1").toArray().length > 0;
  }

  private boughtIn(cycle: number) {
    // Existing hourly purchases keep their original ledger key. Use their
    // cutoff to also count purchases made in the second half of that hour.
    return this.sql.exec(`SELECT 1 FROM boat_auto_bets AS b
      JOIN boat_races AS r ON r.id = b.race_id
      WHERE b.hour IN (?, ?) AND r.cutoff >= ? AND r.cutoff < ? LIMIT 1`,
    cycle, cycle - CYCLE, cycle, cycle + CYCLE).toArray().length > 0;
  }

  private row(id: string) {
    return this.sql.exec<Row>("SELECT * FROM boat_races WHERE id = ?", id).toArray()[0];
  }

  private save(race: BoatRecord, captureNext: number, resultNext: number) {
    const time = race.freeze?.cutoff ?? race.cutoff;
    const cutoff = time ? Date.parse(time) : 0;
    this.sql.exec(`INSERT INTO boat_races (id, date, body, cutoff, capture_next, result_next)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET body = excluded.body, cutoff = excluded.cutoff,
        capture_next = excluded.capture_next, result_next = excluded.result_next`,
    race.id, race.date, JSON.stringify(race), cutoff, captureNext, resultNext);
  }

  private async syncVenueProgram(date: string, code: string, name: string): Promise<{ races: number; error: string | null }> {
    try {
      const page = await this.source.page(officialUrl("raceindex", date, code));
      let count = 0;
      for (const race of parseProgram(page, name)) {
        count++;
        const prev = this.row(race.id);
        const existing = prev ? JSON.parse(prev.body) as BoatRecord : null;
        const observedAt = new Date();
        try { this.freezeResearch(race, observedAt); } catch { /* 研究凍結の失敗で収集を止めない */ }
        try { this.freezeShadowPredictions(race, observedAt); } catch { /* 予測凍結の失敗で収集を止めない */ }
        if (existing?.freeze || existing?.result) continue;
        const cutoff = race.cutoff ? Date.parse(race.cutoff) : 0;
        const issue = cutoff ? (cutoff === prev?.cutoff ? existing?.issue : undefined) : "公式の締切予定時刻が未取得";
        const captureNext = cutoff === prev?.cutoff ? prev.capture_next : cutoff ? cutoff - FIRST_CAPTURE : 0;
        const resultNext = existing?.result ? 0
          : cutoff === prev?.cutoff && prev.result_next > 0 ? prev.result_next
          : cutoff ? cutoff + RESULT_DELAY : 0;
        const unchanged = prev?.cutoff === cutoff && JSON.stringify(existing?.entries) === JSON.stringify(race.entries);
        this.save({
          ...existing, ...race,
          program: unchanged && existing ? existing.program : race.program,
          issue,
        }, captureNext, resultNext);
        if (prev && prev.cutoff !== cutoff) this.collection.scheduleChanged(race.id, cutoff, Date.now());
      }
      return { races: count, error: null };
    } catch (err) {
      return { races: 0, error: `${name}：${message(err)}` };
    }
  }

  async syncProgramsForDate(date: string): Promise<{ date: string; venues: string[]; races: number; errors: string[] }> {
    const indexPage = await this.source.page(officialUrl("index", date));
    const venues = parseVenues(indexPage);
    await this.state.storage.put("boat-official-venues-" + date, venues.map(({ code }) => code));
    const errors: string[] = [];
    let races = 0;
    for (let i = 0; i < venues.length; i += 6) {
      const batch = venues.slice(i, i + 6);
      const results = await Promise.all(batch.map(({ code, name }) => this.syncVenueProgram(date, code, name)));
      for (const item of results) {
        races += item.races;
        if (item.error) errors.push(item.error);
      }
    }
    this.collection.seed(date, Date.now());
    return { date, venues: venues.map(({ name }) => name), races, errors };
  }

  private async loadRacelistForPrompt(race: BoatRecord): Promise<RacelistEntry[] | null> {
    const row = this.sql.exec<{ body: string }>(
      `SELECT body FROM boat_official_observations
       WHERE id = ? AND kind = 'racelist'
       ORDER BY CASE WHEN phase = 'pre-cutoff' THEN 0 ELSE 1 END
       LIMIT 1`,
      race.id,
    ).toArray()[0];
    if (row) {
      try {
        const parsed = JSON.parse(row.body) as { entries?: RacelistEntry[] };
        if (Array.isArray(parsed.entries) && parsed.entries.length > 0) return parsed.entries;
      } catch { /* フォールバックへ */ }
    }
    try {
      const page = await this.source.page(officialUrl("racelist", race.date, race.venue, race.number));
      const entries = parseRacelist(page);
      return entries.length > 0 ? entries : null;
    } catch {
      return null;
    }
  }

  async refreshRaceBeforeInfo(id: string): Promise<boolean> {
    const row = this.row(id);
    if (!row) return false;
    const race = JSON.parse(row.body) as BoatRecord;
    if (race.result) return false;
    try {
      const beforePage = await this.source.page(officialUrl("beforeinfo", race.date, race.venue, race.number));
      const details = parseBeforeInfoDetails(beforePage);
      const exhibition = toBoatExhibition(beforePage.evidence, details);
      const now = new Date();
      this.save({ ...race, exhibition }, row.capture_next, row.result_next);
      try { this.freezeResearch({ ...race, exhibition }, now); } catch { /* 研究凍結は任意 */ }
      try { this.freezeShadowPredictions({ ...race, exhibition }, now); } catch { /* 予測凍結は任意 */ }
      return true;
    } catch {
      return false;
    }
  }

  private async program(now: number, sync: ProgramSync) {
    if (!sync.pending.length) {
      const page = await this.source.page(officialUrl("index", sync.date));
      sync.pending = parseVenues(page);
      await this.state.storage.put("boat-official-venues-" + sync.date, sync.pending.map(({ code }) => code));
      sync.errors = [];
    }
    const venues = sync.pending.splice(0, 6);
    const failed = await Promise.all(venues.map(async ({ code, name }) => {
      const res = await this.syncVenueProgram(sync.date, code, name);
      return res.error;
    }));
    sync.errors.push(...failed.filter((error) => error !== null));
    sync.next = sync.pending.length ? now + 5000 : sync.errors.length ? now + 5 * MINUTE : cycleStart(now) + CYCLE;
  }

  private async freeze(row: Row, cycle: number) {
    const race = JSON.parse(row.body) as BoatRecord;
    const url = (name: "odds2tf" | "odds3t" | "beforeinfo") => officialUrl(name, race.date, race.venue, race.number);
    try {
      const [exacta, trifecta, before] = await Promise.allSettled([
        this.source.page(url("odds2tf")), this.source.page(url("odds3t")), this.source.page(url("beforeinfo")),
      ]);
      if (exacta.status === "rejected") throw exacta.reason;
      if (trifecta.status === "rejected") throw trifecta.reason;
      const exhibition: BoatExhibition = before.status === "fulfilled"
        ? toBoatExhibition(before.value.evidence, parseBeforeInfoDetails(before.value))
        : { evidence: null, entries: [] };
      const now = new Date();
      if (!exhibition.entries.length && now.getTime() < row.cutoff - 50_000)
        throw new BoatDataMissing("スタート展示の掲載待ち");
      const trifectaFull = parseTrifectaFull(trifecta.value);
      const freeze = freezeBoatRace(race, {
        exacta: parseOdds(exacta.value, "exacta"),
        trifecta: parseOdds(trifecta.value, "trifecta"),
        exhibition,
      }, now);
      const freezeWithFull = Object.keys(trifectaFull).length > 0
        ? { ...freeze, trifectaFull } : freeze;
      const nextExhibition = exhibition.evidence
        ? {
            ...(race.exhibition ?? exhibition),
            weather: mergeWeather(race.exhibition?.weather, exhibition.weather),
          }
        : race.exhibition;
      const savedRace: BoatRecord = {
        ...race,
        ...(nextExhibition ? { exhibition: nextExhibition } : {}),
        freeze: freezeWithFull,
      };
      if (cycleStart(now.getTime()) !== cycle || !(await this.status()).enabled) return;
      delete race.issue;
      this.state.storage.transactionSync(() => {
        if (this.purchasesPaused() || Date.now() >= Date.parse(freeze.cutoff) || this.boughtIn(cycle) ||
          this.bankroll().balance < BET_COST || this.row(row.id)?.body !== row.body) return;
        this.sql.exec("INSERT INTO boat_auto_bets (race_id, hour, stake) VALUES (?, ?, ?)", race.id, cycle, BET_COST);
        this.save(savedRace, 0, cycle + CYCLE);
      });
      try { this.freezeResearch(savedRace, now); } catch { /* 研究凍結の失敗で収集を止めない */ }
      try { this.freezeShadowPredictions(savedRace, now); } catch { /* 予測凍結の失敗で収集を止めない */ }
    } catch (err) {
      if (this.row(row.id)?.body !== row.body) return;
      this.save({ ...race, issue: message(err) }, Date.now() + 18_000, row.result_next);
    }
  }

  private saveRacelist = (id: string, entries: RacelistEntry[]) => {
    const row = this.row(id);
    if (!row) return;
    const race = JSON.parse(row.body) as BoatRecord;
    const { race: updated, changed } = this.applyRacelistStats(race, entries);
    if (changed) this.save(updated, row.capture_next, row.result_next);
  };

  private applyRacelistStats(
    race: BoatRecord,
    entries: readonly Pick<RacelistEntry, "boat" | "nationalWinRate" | "localWinRate" | "motor2Rate">[],
  ): { race: BoatRecord; changed: boolean } {
    if (!race.entries.length || !entries.length) return { race, changed: false };
    const byBoat = new Map(entries.map((e) => [e.boat, e]));
    let changed = false;
    const nextEntries = race.entries.map((entry) => {
      const rl = byBoat.get(entry.boat);
      if (!rl) return entry;
      const nationalWinRate = entry.nationalWinRate ?? rl.nationalWinRate ?? null;
      const localWinRate = entry.localWinRate ?? rl.localWinRate ?? null;
      const motor2Rate = entry.motor2Rate ?? rl.motor2Rate ?? null;
      if (
        entry.nationalWinRate === nationalWinRate &&
        entry.localWinRate === localWinRate &&
        entry.motor2Rate === motor2Rate
      ) return entry;
      changed = true;
      return { ...entry, nationalWinRate, localWinRate, motor2Rate };
    });
    return changed ? { race: { ...race, entries: nextEntries }, changed: true } : { race, changed: false };
  }

  private saveExhibition = (id: string, cutoff: number, exhibition: BoatExhibition) => {
    const row = this.row(id);
    if (!row) return;
    const race = JSON.parse(row.body) as BoatRecord;
    const previous = race.exhibition;
    let nextExhibition = exhibition;
    if (previous?.evidence && Date.parse(previous.evidence.fetchedAt) < cutoff && exhibitionSize(previous) === 6) {
      const mergedWeather = mergeWeather(previous.weather, exhibition.weather);
      const weatherChanged = JSON.stringify(previous.weather ?? null) !== JSON.stringify(mergedWeather ?? null);
      if (!weatherChanged) return;
      nextExhibition = { ...previous, ...(mergedWeather ? { weather: mergedWeather } : {}) };
    } else if (previous?.weather) {
      const mergedWeather = mergeWeather(exhibition.weather, previous.weather);
      if (mergedWeather) nextExhibition = { ...exhibition, weather: mergedWeather };
    }
    const now = new Date();
    this.save({ ...race, exhibition: nextExhibition }, row.capture_next, row.result_next);
    try { this.freezeResearch({ ...race, exhibition: nextExhibition }, now); } catch { /* Existing research is optional. */ }
    try { this.freezeShadowPredictions({ ...race, exhibition: nextExhibition }, now); } catch { /* Existing shadow is optional. */ }
  };

  private async result(row: Row) {
    const race = JSON.parse(row.body) as BoatRecord;
    try {
      const [resultPage, beforePage] = await Promise.allSettled([
        this.source.page(officialUrl("raceresult", race.date, race.venue, race.number)),
        !race.freeze && !race.exhibition?.evidence
          ? this.source.page(officialUrl("beforeinfo", race.date, race.venue, race.number))
          : Promise.resolve(null),
      ]);
      if (resultPage.status === "rejected") throw resultPage.reason;
      if (beforePage.status === "fulfilled" && beforePage.value) {
        race.exhibition = toBoatExhibition(beforePage.value.evidence, parseBeforeInfoDetails(beforePage.value));
      }
      const parsedResult = parseResult(resultPage.value);
      if (!parsedResult) throw new BoatDataMissing("公式3連単払戻・返還情報の確定待ち");
      // parseAllResultPayouts で trio/exacta 払戻を補完する（parseResult が厳格検証で落とした場合の代替）
      const allPayouts = parseAllResultPayouts(resultPage.value);
      const rp = this.mergeResearchPayouts(parsedResult.researchPayouts, allPayouts.payouts);
      const kimarite = allPayouts.kimarite;
      const result = {
        ...parsedResult,
        ...(kimarite ? { kimarite } : {}),
        ...(Object.keys(rp).length ? { researchPayouts: rp } : {}),
      };
      const { status, payouts, special, refundBoats, courses, finishes, popularity, weather } = result;
      const current = JSON.stringify({ status, payouts, special, refundBoats, courses, finishes, popularity, kimarite: result.kimarite ?? null, weather: weather ?? null });
      const previous = race.result;
      const baseChanged = !previous || JSON.stringify({
        status: previous.status, payouts: previous.payouts, special: previous.special, refundBoats: previous.refundBoats,
        courses: previous.courses, finishes: previous.finishes, popularity: previous.popularity, kimarite: previous.kimarite ?? null, weather: previous.weather ?? null,
      }) !== current;
      // researchPayouts が新たに補完された場合も保存対象とする
      const rpChanged = JSON.stringify(previous?.researchPayouts ?? null) !== JSON.stringify(result.researchPayouts ?? null);
      const changed = baseChanged || rpChanged;
      if (changed) race.result = result;
      delete race.issue;
      // Recheck on the next cycle after first publication, and once after the race day.
      const now = Date.now();
      const next = !previous ? cycleStart(now) + CYCLE
        : japanDate(now) === race.date ? Date.parse(`${race.date}T00:00:00+09:00`) + DAY : 0;
      const settlement = race.freeze ? settleBoatRace(race, "adjusted") : null;
      if (race.freeze && !settlement) throw new BoatDataMissing("公式結果の精算待ち");
      this.state.storage.transactionSync(() => {
        if (changed) this.sql.exec("INSERT OR IGNORE INTO boat_result_revisions VALUES (?, ?, ?)",
          race.id, result.evidence.fetchedAt, JSON.stringify(result));
        if (settlement) {
          this.sql.exec("UPDATE boat_auto_bets SET payout = ?, refund = ? WHERE race_id = ?",
            settlement.payout, settlement.refund, race.id);
        }
        this.save(race, 0, next);
      });
    } catch (err) {
      const stored = JSON.parse(row.body) as BoatRecord;
      if (!stored.result || stored.freeze) stored.issue = message(err);
      const now = Date.now();
      this.save(stored, 0, row.cutoff > 0 && now < row.cutoff + 3 * DAY ? cycleStart(now) + CYCLE : 0);
    }
  }

  async alarm() {
    const status = await this.status();
    if (!status.enabled) return;
    this.initialize();
    const now = Date.now();
    const cycle = cycleStart(now);
    // Set a fallback first so transient failures cannot permanently stop collection.
    await this.state.storage.setAlarm(now + 2 * MINUTE);
    let sync = await this.state.storage.get<ProgramSync>("boat-program");
    if (sync?.date !== japanDate(now)) sync = { date: japanDate(now), pending: [], next: now, errors: [] };
    sync.next = Math.min(sync.next, cycle + CYCLE);
    let issue: string | null = null;
    try {
      this.collection.seed(sync.date, now);
      await this.collection.collect(now, true, this.saveExhibition, this.saveRacelist);
      if (sync.next <= now) {
        await this.program(now, sync);
        this.collection.seed(sync.date, Date.now());
      }
      if (!this.purchasesPaused() && !this.boughtIn(cycle) && this.bankroll().balance >= BET_COST) {
        const at = Date.now();
        const capture = this.sql.exec<Row>(`SELECT * FROM boat_races WHERE capture_next > 0
          AND capture_next <= ? AND cutoff > ? AND cutoff < ? ORDER BY cutoff, id LIMIT 1`,
        at, at, cycle + CYCLE).toArray()[0];
        if (capture && (await this.status()).enabled) await this.freeze(capture, cycle);
      }
      if (this.collection.hasUrgentExhibition(Date.now())) {
        await this.collection.collect(Date.now(), true, this.saveExhibition, this.saveRacelist);
      }
      // Recheck after slow official requests. Defer retrospective network work
      // when a live batch still needs this deadline window.
      const urgent = this.collection.hasUrgentExhibition(Date.now());
      const results = this.sql.exec<Row>(`SELECT * FROM boat_races WHERE result_next > 0
        AND result_next <= ?
        ORDER BY (json_type(body, '$.freeze') IS NOT NULL) DESC, result_next, id LIMIT ?`,
      Date.now(), OFFICIAL_BATCH / 2).toArray();
      if (!urgent) await Promise.all(results.map((row) => this.result(row)));
      if (this.historicalSeedDate !== sync.date) {
        const previousDates = this.sql.exec<{ date: string }>(
          "SELECT DISTINCT date FROM boat_races WHERE date < ? AND date NOT IN (SELECT date FROM boat_archive_imports) ORDER BY date DESC", sync.date,
        ).toArray();
        for (const { date } of previousDates) this.collection.seed(date, now);
        this.historicalSeedDate = sync.date;
      }
      if (!urgent) await this.collection.collect(Date.now(), false, this.saveExhibition, this.saveRacelist);
      issue = sync.errors.length ? sync.errors.join(" / ") : null;
    } catch (err) {
      issue = message(err);
      sync.next = now + 5 * MINUTE;
    }
    const at = Date.now();
    const activeCycle = cycleStart(at);
    const earliestCutoff = this.boughtIn(activeCycle) ? activeCycle + CYCLE : at + 1;
    const wake = this.sql.exec<{ due: number | null }>(`
      SELECT MIN(due) AS due FROM (
        SELECT MIN(MAX(capture_next, cutoff - cutoff % ?)) AS due
          FROM boat_races WHERE capture_next > 0 AND cutoff >= ? AND ?
        UNION ALL SELECT MIN(result_next) FROM boat_races
          WHERE result_next > 0
      )`, CYCLE, earliestCutoff, !this.purchasesPaused() && this.bankroll().balance >= BET_COST ? 1 : 0).one().due;
    const nextWake = Math.min(wake ?? Infinity, this.collection.next() ?? Infinity);
    if (!(await this.status()).enabled) return;
    await this.state.storage.put({
      "boat-status": { enabled: true, shadowExhibition: true, lastRun: new Date().toISOString(), issue },
      "boat-program": sync,
    });
    const midnight = Date.parse(`${japanDate()}T00:00:00+09:00`) + DAY;
    await this.state.storage.setAlarm(Math.max(Date.now() + 2000, Math.min(nextWake, sync.next, midnight)));
  }

  /**
   * Import one day's boatrace-archive-v1 document (the exact shape the
   * archive endpoint exports and the GitHub sync worker stores in
   * TurfLab-data) into an empty date of this collector. This is the
   * migration path for moving the collector to a new Core: archives are
   * the durable record, and imported rows are written with their live
   * purchase scheduling disabled. Only already-frozen, pending purchases
   * may resume result collection; settled history is never re-settled.
   * The whole import is
   * one storage transaction; any invalid row rolls everything back.
   *
   * Guards: collection must be disabled, the date must be in the past,
   * and the date must still be empty in this collector.
   */
  async importArchive(input: unknown): Promise<{ status: number; body: unknown }> {
    const fail = (status: number, error: string) => ({ status, body: { error } });
    const archive = input as {
      version?: unknown; date?: unknown; records?: unknown; autoBets?: unknown;
      research?: unknown; shadowPredictions?: unknown; officialObservations?: unknown;
      revisions?: unknown;
    };
    if (!archive || typeof archive !== "object" || archive.version !== "boatrace-archive-v1")
      return fail(400, "boatrace-archive-v1 の文書が必要です");
    const date = archive.date;
    if (typeof date !== "string" || !DATE_PATTERN.test(date) || !Number.isFinite(Date.parse(date)))
      return fail(400, "開催日が不正です");
    if (date >= japanDate()) return fail(400, "過去の開催日だけ取り込めます");
    if ((await this.status()).enabled)
      return fail(409, "収集を停止してから取り込んでください");
    const digest = await hash(archive);
    const receipt = this.sql.exec<{ hash: string }>(
      "SELECT hash FROM boat_archive_imports WHERE date = ?", date).toArray()[0];
    if (receipt) {
      if (receipt.hash !== digest) return fail(409, "取り込み済みの日付ですがアーカイブのハッシュが異なります");
      return { status: 200, body: { status: "already_imported", date, hash: digest } };
    }
    const records = archive.records as BoatRecord[] | undefined;
    if (!Array.isArray(records) || !records.length)
      return fail(400, "アーカイブにレースがありません");
    const ids = new Set<string>();
    for (const record of records) {
      if (!record || typeof record.id !== "string" || !ID_PATTERN.test(record.id) ||
          record.date !== date || !record.id.startsWith(date + "-") || ids.has(record.id))
        return fail(400, "レースIDまたは日付が不正です");
      ids.add(record.id);
    }
    const existing = this.sql.exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM boat_races WHERE date = ?", date).one();
    if (existing.n > 0) return fail(409, "その日付には既にデータがあります");
    const bets = (archive.autoBets ?? []) as {
      race_id: string; hour: number; stake: number; payout: number | null; refund: number | null;
    }[];
    if (!Array.isArray(bets) || bets.some((b) => !ids.has(b?.race_id) ||
        !Number.isSafeInteger(b?.hour) || !Number.isSafeInteger(b?.stake) || b.stake <= 0 ||
        !(b?.payout == null || (Number.isSafeInteger(b.payout) && b.payout >= 0)) ||
        !(b?.refund == null || (Number.isSafeInteger(b.refund) && b.refund >= 0))))
      return fail(400, "自動購入の形式が不正です");
    const pending = new Set(bets.filter((b) => b.payout == null).map((b) => b.race_id));
    for (const record of records) {
      if (!pending.has(record.id)) continue;
      const freeze = record.freeze;
      if (!freeze || !Number.isFinite(Date.parse(freeze.cutoff)) ||
          !Array.isArray(freeze.plans?.adjusted?.tickets) || freeze.plans.adjusted.tickets.length !== 2 ||
          freeze.plans.adjusted.tickets.some((ticket) => !Number.isFinite(ticket.odds) || ticket.odds < 1))
        return fail(400, "未精算の自動購入に有効な凍結予想がありません");
    }
    const research = (archive.research ?? []) as B11ResearchRecord[];
    if (!Array.isArray(research) || research.some((r) => !ids.has(r?.raceId) ||
        r?.date !== date || typeof r?.frozenAt !== "string" || !r.frozenAt))
      return fail(400, "研究データの形式が不正です");
    const shadow = (archive.shadowPredictions ?? []) as ShadowPredictionRecord[];
    if (!Array.isArray(shadow) || shadow.some((r) => !ids.has(r?.raceId) ||
        r?.date !== date || typeof r?.frozenAt !== "string" || !r.frozenAt))
      return fail(400, "シャドウ予想の形式が不正です");
    const revisions = (archive.revisions ?? []) as {
      raceId: string; result: NonNullable<BoatRecord["result"]>;
    }[];
    if (!Array.isArray(revisions) || revisions.some((r) => !ids.has(r?.raceId) ||
        typeof r?.result?.evidence?.fetchedAt !== "string" || !r.result.evidence.fetchedAt))
      return fail(400, "結果改訂の形式が不正です");
    const observations = (archive.officialObservations ?? []) as Observation[];
    if (!Array.isArray(observations) || observations.some((o) => !ids.has(o?.raceId) ||
        !["racelist", "beforeinfo"].includes(o?.kind) ||
        !["pre-cutoff", "post-cutoff"].includes(o?.phase) || !Array.isArray(o?.entries)))
      return fail(400, "公式観測の形式が不正です");
    let observationCount = 0;
    this.state.storage.transactionSync(() => {
      for (const record of records) {
        const cutoff = Date.parse(record.freeze?.cutoff ?? record.cutoff ?? "") || 0;
        this.sql.exec(
          "INSERT INTO boat_races (id, date, body, cutoff, capture_next, result_next) VALUES (?, ?, ?, ?, 0, ?)",
          record.id, date, JSON.stringify(record), cutoff, pending.has(record.id) ? Date.now() : 0);
      }
      for (const revision of revisions)
        this.sql.exec("INSERT INTO boat_result_revisions VALUES (?, ?, ?)",
          revision.raceId, revision.result.evidence.fetchedAt, JSON.stringify(revision.result));
      for (const bet of bets)
        this.sql.exec("INSERT INTO boat_auto_bets VALUES (?, ?, ?, ?, ?)",
          bet.race_id, bet.hour, bet.stake, bet.payout ?? null, bet.refund ?? null);
      for (const record of research)
        this.sql.exec("INSERT INTO boat_research (race_id, date, frozen_at, body) VALUES (?, ?, ?, ?)",
          record.raceId, date, record.frozenAt, JSON.stringify(record));
      for (const record of shadow)
        this.sql.exec("INSERT INTO boat_shadow_predictions (race_id, date, frozen_at, body) VALUES (?, ?, ?, ?)",
          record.raceId, date, record.frozenAt, JSON.stringify(record));
      observationCount = this.collection.importArchive(observations);
      this.sql.exec("INSERT INTO boat_archive_imports (date, hash) VALUES (?, ?)", date, digest);
    });
    return {
      status: 200,
      body: {
        status: "imported", date, hash: digest, pending: pending.size, races: records.length, revisions: revisions.length,
        autoBets: bets.length, research: research.length,
        shadowPredictions: shadow.length, officialObservations: observationCount,
      },
    };
  }

  private toResearchObservation(row: ReturnType<BoatOfficialCollection["observations"]>[number]) {
    if (row.kind !== "beforeinfo" || row.phase !== "pre-cutoff") return null;
    if (!row.weather && !row.entries.length && !Object.keys(row.times).length) return null;
    return {
      raceId: row.raceId,
      at: row.evidence.fetchedAt,
      ...(row.weather ? { weather: row.weather } : {}),
      ...(row.entries.length ? { entries: row.entries } : {}),
      ...(Object.keys(row.times).length ? { times: row.times } : {}),
    };
  }

  private enrichRecordsWithObservations(
    records: BoatRecord[],
    observations: readonly Observation[],
    preCutoffWeatherOnly: boolean,
  ): BoatRecord[] {
    if (!records.length || !observations.length) return records;
    const racelistByRace = new Map<string, Extract<Observation, { kind: "racelist" }>>();
    const beforeinfoByRace = new Map<string, Extract<Observation, { kind: "beforeinfo" }>>();
    for (const obs of observations) {
      if (obs.kind === "racelist" && obs.entries.length) {
        const prev = racelistByRace.get(obs.raceId);
        if (!prev || (prev.phase !== "pre-cutoff" && obs.phase === "pre-cutoff")) {
          racelistByRace.set(obs.raceId, obs);
        }
      } else if (obs.kind === "beforeinfo") {
        if (preCutoffWeatherOnly && obs.phase !== "pre-cutoff") continue;
        const prev = beforeinfoByRace.get(obs.raceId);
        if (!prev || (prev.phase !== "pre-cutoff" && obs.phase === "pre-cutoff")) {
          beforeinfoByRace.set(obs.raceId, obs);
        }
      }
    }
    return records.map((record) => {
      const rl = racelistByRace.get(record.id);
      let next = rl ? this.applyRacelistStats(record, rl.entries).race : record;
      const bi = beforeinfoByRace.get(record.id);
      if (bi) {
        if (next.exhibition) {
          const mergedWeather = mergeWeather(next.exhibition.weather, bi.weather);
          if (mergedWeather && JSON.stringify(next.exhibition.weather ?? null) !== JSON.stringify(mergedWeather)) {
            next = { ...next, exhibition: { ...next.exhibition, weather: mergedWeather } };
          }
        } else if (bi.entries.length || Object.keys(bi.times).length || hasWeatherData(bi.weather)) {
          next = {
            ...next,
            exhibition: {
              evidence: bi.evidence,
              entries: bi.entries,
              times: bi.times,
              ...(bi.tilts ? { tilts: bi.tilts } : {}),
              ...(bi.weights ? { weights: bi.weights } : {}),
              ...(bi.adjustedWeights ? { adjustedWeights: bi.adjustedWeights } : {}),
              ...(hasWeatherData(bi.weather) ? { weather: bi.weather } : {}),
            },
          };
        }
      }
      return next;
    });
  }

  private researchDay(date: string): ResearchDay {
    const rawRecords = Array.from(this.sql.exec<{ body: string }>(
      "SELECT body FROM boat_races WHERE date = ? ORDER BY cutoff, id", date,
    ), row => JSON.parse(row.body) as BoatRecord);
    const shadowPredictions = Array.from(this.sql.exec<{ body: string }>(
      "SELECT body FROM boat_shadow_predictions WHERE date = ? ORDER BY race_id", date,
    ), row => JSON.parse(row.body) as ShadowPredictionRecord);
    const rawObs = this.collection.observations(date);
    const records = this.enrichRecordsWithObservations(rawRecords, rawObs, true);
    const observations = rawObs.flatMap(row => {
      const obs = this.toResearchObservation(row);
      return obs ? [obs] : [];
    });
    return { date, records, shadowPredictions, observations, grades: {} };
  }

  private researchDays(from: string, to: string): ResearchDay[] {
    const dates = researchDates(from, to);
    const days = new Map<string, ResearchDay>(dates.map(date => [date, {
      date, records: [], shadowPredictions: [], observations: [], grades: {},
    }]));
    const rawObsByDate = new Map<string, Observation[]>();
    for (const row of this.sql.exec<{ date: string; body: string }>(
      "SELECT date, body FROM boat_races WHERE date >= ? AND date <= ? ORDER BY date, cutoff, id", from, to,
    )) {
      days.get(row.date)?.records.push(JSON.parse(row.body) as BoatRecord);
    }
    for (const row of this.sql.exec<{ date: string; body: string }>(
      "SELECT date, body FROM boat_shadow_predictions WHERE date >= ? AND date <= ? ORDER BY date, race_id", from, to,
    )) {
      days.get(row.date)?.shadowPredictions.push(JSON.parse(row.body) as ShadowPredictionRecord);
    }
    for (const row of this.sql.exec<{ date: string; body: string }>(
      `SELECT r.date, o.body FROM boat_official_observations o
       JOIN boat_races r ON r.id = o.id
       WHERE r.date >= ? AND r.date <= ? AND o.kind IN ('racelist', 'beforeinfo')
       ORDER BY o.id, o.kind, CASE WHEN o.phase = 'pre-cutoff' THEN 0 ELSE 1 END, o.quality DESC`,
      from, to,
    )) {
      const parsed = JSON.parse(row.body) as Observation;
      const list = rawObsByDate.get(row.date) ?? [];
      list.push(parsed);
      rawObsByDate.set(row.date, list);
      const obs = this.toResearchObservation(parsed);
      if (obs) days.get(row.date)?.observations.push(obs);
    }
    for (const [date, day] of days) {
      const rawObs = rawObsByDate.get(date);
      if (rawObs?.length) day.records = this.enrichRecordsWithObservations(day.records, rawObs, true);
    }
    return dates.map(date => days.get(date)!);
  }

  private async loadResearchGradesBatch(days: ResearchDay[], signal?: AbortSignal) {
    const now = Date.now();
    const today = japanDate(now);
    const missing: ResearchDay[] = [];
    for (const day of days) {
      const cached = this.researchGrades.get(day.date);
      if (cached && cached.expires > now) {
        day.grades = cached.grades;
      } else if (day.records.length) {
        missing.push(day);
      }
    }
    if (!missing.length) return;
    const from = missing[0].date;
    const to = missing[missing.length - 1].date;
    const dbRows = new Map(this.sql.exec<{ date: string; grades: string; fetched_at: number }>(
      "SELECT date, grades, fetched_at FROM boat_research_grades WHERE date >= ? AND date <= ?",
      from, to,
    ).toArray().map(row => [row.date, row]));
    const toFetch: ResearchDay[] = [];
    for (const day of missing) {
      const stored = dbRows.get(day.date);
      if (stored) {
        const grades = JSON.parse(stored.grades) as ResearchDay["grades"];
        const isPast = day.date < today && Object.keys(grades).length > 0;
        if (isPast || stored.fetched_at + 60 * MINUTE > now) {
          day.grades = grades;
          this.cacheResearchGrades(day.date, grades, now);
          continue;
        }
      }
      toFetch.push(day);
    }
    const CONCURRENCY = 6;
    for (let i = 0; i < toFetch.length; i += CONCURRENCY) {
      if (signal?.aborted) return;
      await Promise.all(toFetch.slice(i, i + CONCURRENCY).map(async day => {
        try {
          const grades = await Promise.race([
            this.source.page(officialUrl("index", day.date)).then(page => parseMeetingGrades(page)),
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 5_000)),
          ]);
          day.grades = grades;
          if (Object.keys(grades).length) {
            const fetchedAt = Date.now();
            this.cacheResearchGrades(day.date, grades, fetchedAt);
            this.sql.exec(
              "INSERT OR REPLACE INTO boat_research_grades (date, grades, fetched_at) VALUES (?, ?, ?)",
              day.date, JSON.stringify(grades), fetchedAt,
            );
          }
        } catch { /* 開催グレードは欠損として表示する。 */ }
      }));
    }
  }

  private cacheResearchGrades(date: string, grades: ResearchDay["grades"], now: number) {
    this.researchGrades.delete(date);
    this.researchGrades.set(date, { grades, expires: now + 60 * MINUTE });
    if (this.researchGrades.size > 62) this.researchGrades.delete(this.researchGrades.keys().next().value!);
  }

  private async loadResearchGrades(day: ResearchDay) {
    await this.loadResearchGradesBatch([day]);
  }

  private mergeResearchPayouts(
    base: BoatResult["researchPayouts"],
    fallback: ReturnType<typeof parseAllResultPayouts>["payouts"],
  ): NonNullable<BoatResult["researchPayouts"]> {
    const merged: NonNullable<BoatResult["researchPayouts"]> = { ...base };
    if (!merged.exacta && fallback.exacta) merged.exacta = fallback.exacta;
    if (!merged.trio && fallback.trio) merged.trio = fallback.trio;
    return merged;
  }

  private async verifyResearchPayout(race: BoatRecord | null): Promise<
    { status: 200; payouts: NonNullable<BoatResult["researchPayouts"]>; evidence: BoatResult["evidence"] } |
    { status: 404 | 409 | 502; error: string }
  > {
    if (!race?.result || race.result.status !== "official" || race.result.special) {
      return { status: 404, error: "対象の通常結果が保存されていません" };
    }
    try {
      const page = await this.source.page(officialUrl("raceresult", race.date, race.venue, race.number));
      const current = parseResult(page);
      const saved = race.result;
      const entries = (payouts: Record<string, number>) => JSON.stringify(Object.entries(payouts).sort());
      if (!current || current.status !== "official" || current.special ||
        entries(current.payouts) !== entries(saved.payouts) ||
        [...current.refundBoats].sort().join(",") !== [...saved.refundBoats].sort().join(",")) {
        return { status: 409, error: "公式結果が保存済み結果と一致しません" };
      }
      const payouts = this.mergeResearchPayouts(current.researchPayouts, parseAllResultPayouts(page).payouts);
      return { status: 200, payouts, evidence: current.evidence };
    } catch {
      return { status: 502, error: "公式払戻を取得できません。時間をおいて再試行してください" };
    }
  }

  private loadPracticeObservations(from?: string, to?: string, raceId?: string) {
    const conditions = ["json_extract(r.body, '$.result.status') = 'official'"];
    const params: string[] = [];
    if (raceId) {
      conditions.push("o.id = ?");
      params.push(raceId);
    } else {
      if (from) { conditions.push("r.date >= ?"); params.push(from); }
      if (to) { conditions.push("r.date <= ?"); params.push(to); }
    }
    const rows = this.sql.exec<{ id: string; kind: string; phase: string; body: string }>(
      `SELECT o.id, o.kind, o.phase, o.body
       FROM boat_official_observations o
       JOIN boat_races r ON r.id = o.id
       WHERE ${conditions.join(" AND ")}
       ORDER BY o.id, CASE WHEN o.phase = 'pre-cutoff' THEN 0 ELSE 1 END, o.quality DESC`,
      ...params,
    ).toArray();
    const map = new Map<string, { racelist?: PracticeRacelistInput[]; beforeinfo?: PracticeBeforeInfoInput }>();
    for (const row of rows) {
      const parsed = JSON.parse(row.body) as Observation;
      const entry = map.get(row.id) ?? {};
      if (parsed.kind === "racelist" && !entry.racelist) {
        entry.racelist = parsed.entries;
      } else if (parsed.kind === "beforeinfo" && !entry.beforeinfo) {
        entry.beforeinfo = {
          phase: parsed.phase,
          fetchedAt: parsed.evidence.fetchedAt,
          entries: parsed.entries,
          times: parsed.times,
          tilts: parsed.tilts,
          weights: parsed.weights,
          adjustedWeights: parsed.adjustedWeights,
          weather: parsed.weather,
        };
      }
      map.set(row.id, entry);
    }
    return map;
  }

  private practiceMeta() {
    const rows = this.sql.exec<{ date: string; venue: string; venueName: string }>(
      `SELECT date, json_extract(body, '$.venue') AS venue, json_extract(body, '$.venueName') AS venueName
       FROM boat_races
       WHERE json_extract(body, '$.result.status') = 'official'
       ORDER BY date, venue`,
    ).toArray();
    const venueCounts = new Map<string, { code: string; name: string; count: number }>();
    for (const row of rows) {
      const existing = venueCounts.get(row.venue);
      if (existing) existing.count++;
      else venueCounts.set(row.venue, { code: row.venue, name: row.venueName, count: 1 });
    }
    return {
      totalOfficialRaces: rows.length,
      minDate: rows[0]?.date ?? null,
      maxDate: rows.at(-1)?.date ?? null,
      venues: [...venueCounts.values()].sort((a, b) => a.code.localeCompare(b.code)),
    };
  }

  private practiceRandom(url: URL) {
    const from = url.searchParams.get("from") ?? undefined;
    const to = url.searchParams.get("to") ?? undefined;
    if (from && !DATE_PATTERN.test(from)) return json({ error: "開始日が不正です" }, 400);
    if (to && !DATE_PATTERN.test(to)) return json({ error: "終了日が不正です" }, 400);

    const venueParam = url.searchParams.get("venue")?.trim();
    const venues = venueParam ? venueParam.split(",").map((v) => v.trim()).filter(Boolean) : undefined;

    const a1Param = url.searchParams.get("a1Count")?.trim();
    const a1Counts = a1Param
      ? a1Param.split(",").map((v) => Number(v.trim())).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6)
      : undefined;

    const boat1Grades = parsePracticeBoat1Grades(url.searchParams.get("boat1Grade"));
    const singleFlying = url.searchParams.get("singleFlying") === "true";
    const nonStandardEntry = url.searchParams.get("nonStandardEntry") === "true";

    const excludeParam = url.searchParams.get("excludeIds")?.trim();
    const excludeIds = excludeParam ? excludeParam.split(",").map((v) => v.trim()).filter(Boolean).slice(0, 200) : undefined;
    const requireComplete = url.searchParams.get("requireComplete") !== "false";

    const filter: PracticeFilterOptions = {
      venues,
      from,
      to,
      a1Counts,
      boat1Grades,
      excludeIds,
      requireComplete,
      singleFlying,
      nonStandardEntry,
    };
    const sqlConditions = ["json_extract(body, '$.result.status') = 'official'"];
    const sqlParams: string[] = [];
    if (from) { sqlConditions.push("date >= ?"); sqlParams.push(from); }
    if (to) { sqlConditions.push("date <= ?"); sqlParams.push(to); }

    const raceRows = this.sql.exec<{ body: string }>(
      `SELECT body FROM boat_races WHERE ${sqlConditions.join(" AND ")}`,
      ...sqlParams,
    ).toArray();
    if (!raceRows.length) return json({ error: "条件に一致する結果確定済みの過去レースが見つかりません" }, 404);

    const obsMap = this.loadPracticeObservations(from, to);
    const candidates = [];
    for (const row of raceRows) {
      const record = JSON.parse(row.body) as BoatRecord;
      const preRace = buildPracticePreRaceInfo(record, obsMap.get(record.id));
      if (matchesPracticeFilter(preRace, filter)) candidates.push(preRace);
    }
    if (!candidates.length) {
      return json({ error: "条件に一致する結果確定済みの過去レースが見つかりません" }, 404);
    }
    const picked = candidates[Math.floor(Math.random() * candidates.length)];
    return json({ race: picked, poolCount: candidates.length });
  }

  private challengeMeta(): ChallengeMeta {
    const rows = this.sql.exec<{ date: string; venue: string; count: number }>(
      `SELECT r.date AS date, json_extract(r.body, '$.venue') AS venue, COUNT(*) AS count
       FROM boat_races r WHERE ${CHALLENGE_WHERE} GROUP BY 1, 2 ORDER BY 1, 2`,
    ).toArray();
    const days: ChallengeMeta["days"] = {};
    for (const { date, venue, count } of rows) (days[date] ??= {})[venue] = count;
    return { minDate: rows[0]?.date ?? null, maxDate: rows.at(-1)?.date ?? null, days };
  }

  /** 条件に合う過去レースを1件出題する。結果・払戻・オッズは含めない。 */
  private challengeRace(url: URL) {
    const from = url.searchParams.get("from") ?? "";
    const to = url.searchParams.get("to") ?? "";
    const list = (name: string) => (url.searchParams.get(name) ?? "").split(",").filter(Boolean);
    const venues = list("venues");
    const exclude = list("exclude").slice(-50);
    if (!DATE_PATTERN.test(from) || !DATE_PATTERN.test(to)) return json({ error: "対象期間が不正です" }, 400);
    if (!venues.length || venues.length > 24 || venues.some((v) => !/^(0[1-9]|1\d|2[0-4])$/.test(v)))
      return json({ error: "レース場を1つ以上選んでください" }, 400);
    if (exclude.some((id) => !ID_PATTERN.test(id))) return json({ error: "出題済みレースの指定が不正です" }, 400);

    const marks = (values: string[]) => values.map(() => "?").join(",");
    const pick = (skip: string[]) => {
      const rows = this.sql.exec<{ id: string }>(
        `SELECT r.id AS id FROM boat_races r
         WHERE r.date >= ? AND r.date <= ? AND json_extract(r.body, '$.venue') IN (${marks(venues)})
           ${skip.length ? `AND r.id NOT IN (${marks(skip)})` : ""} AND ${CHALLENGE_WHERE}
         ORDER BY RANDOM() LIMIT 20`,
        from, to, ...venues, ...skip,
      ).toArray();
      for (const { id } of rows) {
        const race = buildPracticePreRaceInfo(
          JSON.parse(this.row(id)!.body) as BoatRecord,
          this.loadPracticeObservations(undefined, undefined, id).get(id),
        );
        if (isChallengeReady(race)) return race;
      }
      return null;
    };
    // 条件が狭く全部出題済みなら、もう一度同じ範囲から選ぶ
    const race = pick(exclude) ?? (exclude.length ? pick([]) : null);
    return race ? json({ race }) : json({ error: "この条件で出題できるレースがありません" }, 404);
  }

  /** 取得中の締切時オッズ。先読みと表示が重なっても公式サイトへは1回だけ読みに行く。 */
  private readonly pendingOdds = new Map<string, Promise<ChallengeOdds["prices"]>>();

  private closingOdds(record: BoatRecord) {
    const pending = this.pendingOdds.get(record.id);
    if (pending) return pending;
    const fetched = (async () => {
      try {
        const page = await this.source.page(officialUrl("odds3t", record.date, record.venue, record.number), ODDS_WAIT);
        const prices = parseTrifectaFull(page);
        if (parseOddsStatus(page).phase !== "closed" || !Object.keys(prices).length)
          throw new BoatDataMissing("締切時オッズが未掲載です");
        this.sql.exec("INSERT OR REPLACE INTO boat_practice_odds (race_id, fetched_at, body) VALUES (?, ?, ?)",
          record.id, page.evidence.fetchedAt, JSON.stringify(prices));
        return prices;
      } finally { this.pendingOdds.delete(record.id); }
    })();
    this.pendingOdds.set(record.id, fetched);
    return fetched;
  }

  /** 3連単オッズ。締切前の記録 → 保存済みの締切時オッズ → 公式サイト（1ページ）の順に使う。 */
  private async challengeOdds(url: URL) {
    const id = url.searchParams.get("raceId") ?? "";
    const row = ID_PATTERN.test(id) ? this.row(id) : undefined;
    if (!row) return json({ error: "レース記録が見つかりません" }, 404);
    const record = JSON.parse(row.body) as BoatRecord;
    if (!record.result) return json({ error: "このレースの結果はまだ確定していません" }, 409);
    const frozen = record.freeze?.trifectaFull;
    if (frozen && Object.keys(frozen).length === TRIFECTA_COMBINATIONS)
      return json({ phase: "pre-cutoff", prices: frozen } satisfies ChallengeOdds);
    const saved = this.sql.exec<{ body: string }>("SELECT body FROM boat_practice_odds WHERE race_id = ?", id).toArray()[0];
    if (saved) return json({ phase: "closing", prices: JSON.parse(saved.body) } satisfies ChallengeOdds);

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const prices = await Promise.race([this.closingOdds(record), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), ODDS_WAIT);
      })]);
      return json({ phase: "closing", prices } satisfies ChallengeOdds);
    } catch {
      return json({ phase: "unavailable", prices: {} } satisfies ChallengeOdds);
    } finally {
      clearTimeout(timer);
    }
  }

  private async practiceCheck(request: Request) {
    let parsed: ReturnType<typeof parsePracticeCheckRequest>;
    try {
      parsed = parsePracticeCheckRequest(await request.json());
    } catch (error) {
      return json({ error: message(error) }, 400);
    }
    const row = this.row(parsed.raceId);
    if (!row) return json({ error: "レース記録が見つかりません" }, 404);
    const record = JSON.parse(row.body) as BoatRecord;
    if (!record.result) return json({ error: "このレースの結果はまだ確定していません" }, 409);

    const obsMap = this.loadPracticeObservations(undefined, undefined, record.id);
    const obs = obsMap.get(record.id);
    const preRace = buildPracticePreRaceInfo(record, obs);

    let extraPayouts: Partial<Record<PracticeTicketType, Record<string, number>>> | undefined;
    let kimarite = record.result.kimarite ?? null;

    const needsExtraPayout = record.result.status === "official" && !record.result.special && parsed.bets.some((bet) => {
      if (bet.ticketType === "trifecta") return false;
      if (bet.ticketType === "exacta" && record.result?.researchPayouts?.exacta) return false;
      if (bet.ticketType === "trio" && record.result?.researchPayouts?.trio) return false;
      return true;
    });
    const needsKimarite = record.result.status === "official" && !kimarite;

    if (!parsed.savedOnly && (needsExtraPayout || needsKimarite)) {
      try {
        const page = await Promise.race([
          this.source.page(officialUrl("raceresult", record.date, record.venue, record.number)),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 5_000)),
        ]);
        const scraped = parseAllResultPayouts(page);
        extraPayouts = scraped.payouts;
        if (!kimarite && scraped.kimarite) kimarite = scraped.kimarite;
      } catch {
        // Fallback silently to stored archive data when offline or official page is unavailable.
      }
    }

    const result = evaluatePracticeBets(record, parsed.bets, {
      extraPayouts,
      preExhibition: preRace.exhibition.entries,
      kimarite,
    });
    const checkedAt = new Date().toISOString();
    const winningCombo = result.officialResult.winningCombinations.trifecta[0];
    const top3Popularity = winningCombo
      ? (result.officialResult.popularity.trifecta?.[winningCombo] ?? null)
      : null;
    const hasSingleFlying = hasPreRaceSingleFlying(preRace) ? 1 : 0;
    const nonStandardEntry = hasPreRaceNonStandardEntry(preRace) ? 1 : 0;
    const boat1Grade = preRace.entries.find((e) => e.boat === 1)?.grade ?? null;
    const a1Count = preRace.gradeComposition.A1;

    this.sql.exec(
      `INSERT INTO boat_practice_history (
        race_id, date, venue, venue_name, race_number, predictor, checked_at,
        bet_count, hit_count, refund_count, is_hit,
        total_stake_yen, total_payout_yen, total_net_yen,
        kimarite, top3_popularity,
        has_single_flying, non_standard_entry, boat1_grade, a1_count,
        miss_reasons, bets_json, body
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      record.id,
      record.date,
      record.venue,
      record.venueName,
      record.number,
      parsed.predictor,
      checkedAt,
      result.summary.betCount,
      result.summary.hitCount,
      result.summary.refundCount,
      result.summary.isHit ? 1 : 0,
      result.summary.totalStakeYen,
      result.summary.totalPayoutYen,
      result.summary.totalNetYen,
      result.officialResult.kimarite,
      top3Popularity,
      hasSingleFlying,
      nonStandardEntry,
      boat1Grade,
      a1Count,
      JSON.stringify(result.missReasonTags),
      JSON.stringify(result.betResults),
      JSON.stringify(result),
    );
    const idRow = this.sql.exec<{ id: number }>("SELECT last_insert_rowid() AS id").toArray()[0];
    const historyId = idRow ? Number(idRow.id) : null;

    return json({
      ...result,
      predictor: parsed.predictor,
      historyId,
      checkedAt,
    });
  }

  private practiceStats(url: URL) {
    const rawPredictor = url.searchParams.get("predictor")?.trim();
    const predictor = rawPredictor || null;

    const predictorRows = this.sql.exec<{ predictor: string }>(
      "SELECT DISTINCT predictor FROM boat_practice_history WHERE predictor IS NOT NULL ORDER BY predictor",
    ).toArray();
    const availablePredictors = predictorRows.map((r) => r.predictor);

    type PracticeHistoryRow = {
      id: number;
      race_id: string;
      date: string;
      venue: string;
      venue_name: string;
      race_number: number;
      predictor: string | null;
      checked_at: string;
      bet_count: number;
      hit_count: number;
      refund_count: number;
      is_hit: number;
      total_stake_yen: number;
      total_payout_yen: number;
      total_net_yen: number;
      kimarite: string | null;
      top3_popularity: number | null;
      has_single_flying: number;
      non_standard_entry: number;
      boat1_grade: string | null;
      a1_count: number;
      miss_reasons: string;
      bets_json: string;
    };

    const whereClause = predictor ? "WHERE predictor = ?" : "";
    const params = predictor ? [predictor] : [];
    const rows = this.sql.exec<PracticeHistoryRow>(
      `SELECT id, race_id, date, venue, venue_name, race_number, predictor, checked_at,
              bet_count, hit_count, refund_count, is_hit,
              total_stake_yen, total_payout_yen, total_net_yen,
              kimarite, top3_popularity,
              has_single_flying, non_standard_entry, boat1_grade, a1_count,
              miss_reasons, bets_json
       FROM boat_practice_history
       ${whereClause}
       ORDER BY checked_at DESC, id DESC`,
      ...params,
    ).toArray();

    const entries: PracticeHistoryEntry[] = rows.map((r) => ({
      id: r.id,
      raceId: r.race_id,
      date: r.date,
      venue: r.venue,
      venueName: r.venue_name,
      raceNumber: r.race_number,
      predictor: r.predictor,
      checkedAt: r.checked_at,
      betCount: r.bet_count,
      hitCount: r.hit_count,
      refundCount: r.refund_count,
      isHit: r.is_hit === 1,
      totalStakeYen: r.total_stake_yen,
      totalPayoutYen: r.total_payout_yen,
      totalNetYen: r.total_net_yen,
      kimarite: r.kimarite,
      top3Popularity: r.top3_popularity,
      hasSingleFlying: r.has_single_flying === 1,
      nonStandardEntry: r.non_standard_entry === 1,
      boat1Grade: (r.boat1_grade as PracticeHistoryEntry["boat1Grade"]) ?? null,
      a1Count: r.a1_count,
      missReasonTags: JSON.parse(r.miss_reasons) as PracticeMissReasonTag[],
      bets: JSON.parse(r.bets_json) as PracticeBetEvaluation[],
    }));

    return json(summarizePracticeHistory(entries, { predictor, availablePredictors }));
  }

  async route(request: Request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/api\/boatrace\/?/, "");
    this.initialize();
    if (path === "programs/sync" && request.method === "POST") {
      const date = url.searchParams.get("date") ?? japanDate();
      if (!DATE_PATTERN.test(date)) return json({ error: "開催日が不正です" }, 400);
      const summary = await this.syncProgramsForDate(date);
      return json(summary);
    }
    if (path === "ai-jobs/claim" && request.method === "POST") {
      const claimed = this.ai.claimNextJob();
      return json(claimed ? { job: claimed.job, conversationId: claimed.conversationId } : { job: null });
    }
    const completeMatch = path.match(/^ai-jobs\/([0-9a-f-]+)\/complete$/i);
    if (completeMatch && request.method === "POST") {
      let body: { status?: string; response?: string; conversationId?: string | null; model?: string; error?: string };
      try {
        body = await request.json() as typeof body;
      } catch {
        return json({ error: "リクエストJSONが不正です" }, 400);
      }
      if (body.status !== "completed" && body.status !== "failed") {
        return json({ error: "status は completed または failed を指定してください" }, 400);
      }
      const updated = this.ai.completeJob(completeMatch[1], {
        status: body.status,
        response: body.response,
        conversationId: body.conversationId ?? null,
        model: body.model,
        error: body.error,
      });
      if (!updated) return json({ error: "ジョブが見つかりません" }, 404);
      return json({ job: updated });
    }
    const aiChatMatch = path.match(/^races\/([^/]+)\/ai-chat$/);
    if (aiChatMatch && ID_PATTERN.test(aiChatMatch[1])) {
      const raceId = aiChatMatch[1];
      const row = this.row(raceId);
      if (!row) return json({ error: "レース記録が見つかりません" }, 404);
      if (request.method === "GET") {
        return json(this.ai.getChat(raceId));
      }
      if (request.method === "DELETE") {
        this.ai.resetChat(raceId);
        return json({ ok: true });
      }
      if (request.method === "POST") {
        let body: { mode?: string; message?: string; model?: string; refreshBeforePredict?: boolean };
        try {
          body = await request.json() as typeof body;
        } catch {
          return json({ error: "リクエストJSONが不正です" }, 400);
        }
        const mode = body.mode === "chat" ? "chat" : "predict";
        const model = typeof body.model === "string" && body.model.trim() ? body.model.trim() : DEFAULT_BOAT_AI_MODEL;
        if (mode === "predict") {
          if (body.refreshBeforePredict !== false) {
            await this.refreshRaceBeforeInfo(raceId);
          }
          const latestRow = this.row(raceId);
          if (!latestRow) return json({ error: "レース記録が見つかりません" }, 404);
          const race = JSON.parse(latestRow.body) as BoatRecord;
          const storedResearch = this.sql.exec<{ body: string }>(
            "SELECT body FROM boat_research WHERE race_id = ?", raceId,
          ).toArray()[0];
          const research = storedResearch ? JSON.parse(storedResearch.body) as B11ResearchRecord : reconstructB11(race);
          const storedShadow = this.sql.exec<{ body: string }>(
            "SELECT body FROM boat_shadow_predictions WHERE race_id = ?", raceId,
          ).toArray()[0];
          const shadowPrediction = storedShadow ? JSON.parse(storedShadow.body) as ShadowPredictionRecord : null;
          const exhibitionTendency = analyzeExhibitionTendency(extractB13V2Features(race, { preCutoffExhibitionOnly: false }));
          const racelist = await this.loadRacelistForPrompt(race);
          const prompt = buildBoatRacePredictionPrompt({
            race,
            research,
            exhibitionTendency,
            shadowPrediction,
            racelist,
          });
          const enqueued = this.ai.enqueueJob({
            raceId,
            kind: "predict",
            prompt,
            displayUserMessage: `Hydrogen (${model}) でAI予想を実行`,
            model,
          });
          return json(enqueued, enqueued.duplicate ? 200 : 202);
        }
        const messageText = typeof body.message === "string" ? body.message.trim() : "";
        if (!messageText) return json({ error: "質問内容を入力してください" }, 400);
        if (messageText.length > 4000) return json({ error: "質問内容は4000文字以内で入力してください" }, 400);
        const currentChat = this.ai.getChat(raceId);
        let prompt = messageText;
        if (!currentChat.session?.conversationId) {
          const race = JSON.parse(row.body) as BoatRecord;
          const storedShadow = this.sql.exec<{ body: string }>(
            "SELECT body FROM boat_shadow_predictions WHERE race_id = ?", raceId,
          ).toArray()[0];
          const shadowPrediction = storedShadow ? JSON.parse(storedShadow.body) as ShadowPredictionRecord : null;
          const exhibitionTendency = analyzeExhibitionTendency(extractB13V2Features(race, { preCutoffExhibitionOnly: false }));
          const racelist = await this.loadRacelistForPrompt(race);
          prompt = `${buildBoatRacePredictionPrompt({ race, exhibitionTendency, shadowPrediction, racelist })}\n\n## ユーザーからの追加質問\n${messageText}`;
        }
        const enqueued = this.ai.enqueueJob({
          raceId,
          kind: "chat",
          prompt,
          displayUserMessage: messageText,
          model,
        });
        return json(enqueued, enqueued.duplicate ? 200 : 202);
      }
      return json({ error: "許可されていないメソッドです" }, 405);
    }
    if (path === "collect" && ["POST", "DELETE"].includes(request.method)) {
      const status = await this.status();
      const enabled = request.method === "POST";
      await this.state.storage.put("boat-status", { ...status, enabled, shadowExhibition: true });
      if (enabled) {
        const sync = await this.state.storage.get<ProgramSync>("boat-program");
        if (sync && !status.enabled) await this.state.storage.put("boat-program", { ...sync, next: Date.now() });
        await this.state.storage.setAlarm(Date.now() + 1000);
      } else await this.state.storage.deleteAlarm();
      return json({ enabled, shadowExhibition: true });
    }
    if (path === "collection/backfill" && request.method === "POST") {
      const date = url.searchParams.get("date") ?? "";
      const now = Date.now();
      if (!DATE_PATTERN.test(date) || !Number.isFinite(Date.parse(date)) || date >= japanDate(now))
        return json({ error: "Specify a past race date" }, 400);
      if (!(await this.status()).enabled) return json({ error: "Enable collection first" }, 409);
      const races = this.collection.seed(date, now, true);
      if (!races) return json({ error: "No program rows for that date" }, 404);
      await this.state.storage.setAlarm(now + 1000);
      return json({ date, races });
    }
    if (path === "archive/import" && request.method === "POST") {
      const text = await request.text();
      if (new TextEncoder().encode(text).byteLength > 16 * 1024 * 1024)
        return json({ error: "アーカイブは16MiB以内です" }, 413);
      let archive: unknown;
      try {
        archive = JSON.parse(text);
      } catch {
        return json({ error: "アーカイブJSONが不正です" }, 400);
      }
      const result = await this.importArchive(archive);
      return json(result.body, result.status);
    }
    if (path === "purchase-pause" && ["POST", "DELETE"].includes(request.method)) {
      const paused = request.method === "POST";
      if (paused) {
        this.sql.exec("INSERT OR IGNORE INTO boat_purchase_pause (id) VALUES (1)");
      } else {
        this.sql.exec("DELETE FROM boat_purchase_pause WHERE id = 1");
        if ((await this.status()).enabled) await this.state.storage.setAlarm(Date.now() + 1000);
      }
      return json({ purchasesPaused: this.purchasesPaused() });
    }
    if (path === "research-query" && request.method === "POST") {
      let query: ReturnType<typeof parseResearchRequest>;
      try { query = parseResearchRequest(await request.json()); }
      catch (error) { return json({ error: message(error) }, 400); }
      const days = this.researchDays(query.from, query.to);
      await this.loadResearchGradesBatch(days, request.signal);
      if (request.signal.aborted) return json({ error: "研究データの取得が中止されました" }, 408);
      let evaluation = evaluateResearch(researchRaces(days), query);
      const eligible = new Set(evaluation.payoutRaceIds);
      const records = new Map(days.flatMap(day => day.records.map(race => [race.id, race] as const)));
      const payoutChecks = [];
      for (const id of query.verifyPayouts) {
        if (request.signal.aborted) return json({ error: "研究データの取得が中止されました" }, 408);
        const race = records.get(id);
        if (!eligible.has(id) || !race?.result) {
          payoutChecks.push({ id, status: 400, error: "今回の照合対象に含まれません" });
          continue;
        }
        const check = await this.verifyResearchPayout(race);
        payoutChecks.push({ id, ...check });
        if (check.status === 200) race.result.researchPayouts = { ...race.result.researchPayouts, ...check.payouts };
      }
      if (payoutChecks.some(check => check.status === 200)) evaluation = evaluateResearch(researchRaces(days), query);
      return json({ query, emptyDates: days.filter(day => !day.records.length).map(day => day.date),
        payoutChecks, ...evaluation });
    }
    if (path === "practice/check" && request.method === "POST") {
      return this.practiceCheck(request);
    }
    if (request.method !== "GET") return json({ error: "許可されていないメソッドです" }, 405);
    if (path === "practice/challenge/meta") return json(this.challengeMeta());
    if (path === "practice/challenge") return this.challengeRace(url);
    if (path === "practice/challenge/odds") return this.challengeOdds(url);
    if (path === "practice/meta") return json(this.practiceMeta());
    if (path === "practice/random") return this.practiceRandom(url);
    if (path === "practice/stats" && request.method === "GET") return this.practiceStats(url);
    if (path === "status") return json({
      ...await this.status(), shadowExhibition: true,
      purchasesPaused: this.purchasesPaused(), bankroll: this.bankroll(),
    });
    if (path === "collection/dates") return json({ dates: this.collection.dates() });
    if (path === "collection") {
      const date = url.searchParams.get("date") ?? japanDate();
      if (!DATE_PATTERN.test(date)) return json({ error: "Invalid race date" }, 400);
      const venues = await this.state.storage.get<string[]>("boat-official-venues-" + date);
      return json({ date, ...this.collection.coverage(date, Date.now(), venues) });
    }
    if (path === "shadow") {
      const from = url.searchParams.get("from") ?? japanDate(Date.now() - 90 * DAY);
      if (!DATE_PATTERN.test(from)) return json({ error: "開始日が不正です" }, 400);
      const records = this.sql.exec<{ body: string }>(
        "SELECT body FROM boat_races WHERE date >= ? ORDER BY date, cutoff, id",
        from,
      ).toArray().map((r) => JSON.parse(r.body) as BoatRecord);
      const frozen = this.sql.exec<{ race_id: string; body: string }>(
        "SELECT race_id, body FROM boat_shadow_predictions WHERE date >= ? ORDER BY date, race_id",
        from,
      ).toArray().map((r) => JSON.parse(r.body) as ShadowPredictionRecord);
      const evaluation = evaluateB13V2(records);
      return json({
        from,
        mainModel: evaluation.mainModel,
        virtualBankrollInitialYen: evaluation.virtualBankrollInitialYen,
        missingness: evaluation.missingness,
        models: evaluation.models,
        frozenCount: frozen.length,
        frozenPreExhibitionCount: frozen.filter((f) => f.hasPreCutoffExhibition).length,
      });
    }
    if (path === "stats") {
      const date = japanDate(Date.now() - 90 * DAY);
      const rows = this.sql.exec<{ body: string }>("SELECT body FROM boat_races WHERE date >= ? ORDER BY cutoff, id", date);
      function* records() {
        for (const row of rows) yield JSON.parse(row.body) as BoatRecord;
      }
      return json({ from: date, ...summarizeBoatRaces(records()) });
    }
    if (path === "research") {
      const date = url.searchParams.get("date") ?? japanDate();
      if (!DATE_PATTERN.test(date)) return json({ error: "開催日が不正です" }, 400);
      const from = japanDate(Date.now() - 90 * DAY);
      const frozen = new Map(this.sql.exec<{ race_id: string; body: string }>(
        "SELECT race_id, body FROM boat_research WHERE date >= ?", from)
        .toArray().map((r) => [r.race_id, JSON.parse(r.body) as B11ResearchRecord]));
      const forward: B11ResearchItem[] = [], rebuilt: B11ResearchItem[] = [];
      const day: unknown[] = [];
      for (const row of this.sql.exec<{ body: string }>("SELECT body FROM boat_races WHERE date >= ? ORDER BY cutoff, id", from)) {
        const race = JSON.parse(row.body) as BoatRecord;
        const base = { cutoff: race.freeze?.cutoff ?? race.cutoff, venueName: race.venueName, result: race.result };
        rebuilt.push({ ...base, record: reconstructB11(race) });
        const record = frozen.get(race.id);
        if (record) forward.push({ ...base, record });
        if (race.date === date) {
          const rebuiltItem = reconstructB11(race);
          const actualGate = evaluateCourseGate(race, { includeResult: true });
          day.push({
            id: race.id, venueName: race.venueName, number: race.number, cutoff: base.cutoff,
            evaluation: (record ?? rebuiltItem).evaluation, kind: record ? "forward" : "reconstructed",
            actualOrder: actualGate.actualOrder, actualChanged: actualGate.actualChanged,
            resulted: Boolean(race.result),
          });
        }
      }
      return json({ date, from, forward: summarizeB11(forward, "forward"),
        reconstructed: summarizeB11(rebuilt, "reconstructed"), races: day });
    }
    if (path === "history") {
      return json({ days: this.sql.exec(`SELECT date, COUNT(*) AS races,
        SUM(json_type(body, '$.freeze') IS NOT NULL) AS purchased,
        SUM(json_type(body, '$.result') IS NOT NULL AND json_type(body, '$.freeze') IS NOT NULL) AS settled,
        SUM(json_type(body, '$.result') IS NOT NULL) AS results
        FROM boat_races GROUP BY date ORDER BY date DESC LIMIT 90`).toArray() });
    }
    const payoutMatch = path.match(/^research-payouts\/([^/]+)$/);
    if (payoutMatch && request.method === "GET" && ID_PATTERN.test(payoutMatch[1])) {
      const row = this.row(payoutMatch[1]);
      const { status, ...body } = await this.verifyResearchPayout(row ? JSON.parse(row.body) as BoatRecord : null);
      return json(body, status);
    }
    if (path === "research-day") {
      const date = url.searchParams.get("date") ?? japanDate();
      try { researchDates(date, date); }
      catch (error) { return json({ error: message(error) }, 400); }
      const day = this.researchDay(date);
      if (url.searchParams.get("view") === "builder") return json(extractBuilderDay(day));
      await this.loadResearchGrades(day);
      if (url.searchParams.get("view") === "studio") return json({ date, races: researchRaces([day]) });
      return json(day);
    }
    if (path === "races" || path === "archive") {
      const date = url.searchParams.get("date") ?? japanDate();
      if (!DATE_PATTERN.test(date)) return json({ error: "開催日が不正です" }, 400);
      const rows = this.sql.exec<{ body: string }>("SELECT body FROM boat_races WHERE date = ? ORDER BY cutoff, id", date);
      if (path === "archive") {
        const rawRecords = Array.from(rows, (row) => JSON.parse(row.body) as BoatRecord);
        const revisions = this.sql.exec<{ id: string; body: string }>(`SELECT r.id, r.body
          FROM boat_result_revisions AS r JOIN boat_races AS d ON d.id = r.id
          WHERE d.date = ? ORDER BY r.id, r.fetched_at`, date);
        const autoBets = this.sql.exec(`SELECT b.* FROM boat_auto_bets AS b
          JOIN boat_races AS r ON r.id = b.race_id WHERE r.date = ? ORDER BY b.hour`, date).toArray();
        const research = this.sql.exec<{ body: string }>(
          "SELECT body FROM boat_research WHERE date = ? ORDER BY race_id", date);
        const shadowPredictions = this.sql.exec<{ body: string }>(
          "SELECT body FROM boat_shadow_predictions WHERE date = ? ORDER BY race_id", date);
        const officialObservations = this.collection.observations(date);
        const records = this.enrichRecordsWithObservations(rawRecords, officialObservations, false);
        return json({ version: "boatrace-archive-v1", date, records, autoBets,
          research: Array.from(research, (r) => JSON.parse(r.body)),
          shadowPredictions: Array.from(shadowPredictions, (r) => JSON.parse(r.body)),
          ...(officialObservations.length ? { officialObservations } : {}),
          revisions: Array.from(revisions, (r) => ({ raceId: r.id, result: JSON.parse(r.body) })) });
      }
      const now = Date.now();
      return json({ date, races: Array.from(rows, (row) => {
        const race = JSON.parse(row.body) as BoatRecord;
        const top3 = race.result?.finishes
          .filter((item) => /^[123]$/.test(item.position))
          .sort((a, b) => Number(a.position) - Number(b.position))
          .slice(0, 3)
          .map((item) => item.boat);
        const exhibitionFlying = race.freeze
          ? race.freeze.entries.filter((entry) => entry.exhibitionF === true).map((entry) => entry.boat)
          : race.exhibition?.entries.filter((entry) => entry.flying === true).map((entry) => entry.boat);
        const research = reconstructB11(race).evaluation;
        const exhibitionTendency = analyzeExhibitionTendency(extractB13V2Features(race, { preCutoffExhibitionOnly: false }));
        return {
          research: {
            sigma: research.features.sigma, mean: research.features.mean, sigmaClass: research.sigmaClass,
            missingBoats: research.features.missingBoats, b11: research.b11.status === "bet" ? research.b11.tickets : research.b11.status,
            courseGate: research.courseGate,
          },
          exhibitionTendency,
          id: race.id, venue: race.venue, venueName: race.venueName, number: race.number,
          cutoff: race.freeze?.cutoff ?? race.cutoff, issue: race.issue ?? null,
          state: race.result?.status === "void" ? "void" : race.freeze ?
            (settleBoatRace(race, "adjusted") ? "settled" : "pending") :
            race.result ? "result_only" :
            (!race.cutoff || Date.parse(race.cutoff) <= now ? "missing" : "scheduled"),
          tickets: race.freeze?.plans.adjusted.tickets ?? [], net: settleBoatRace(race, "adjusted")?.net ?? null,
          ...(top3?.length ? { top3 } : {}),
          ...(exhibitionFlying?.length ? { exhibitionFlying } : {}),
        };
      }) });
    }
    const id = path.replace(/^races\//, "");
    if (path.startsWith("races/") && ID_PATTERN.test(id)) {
      const row = this.row(id);
      if (!row) return json({ error: "レース記録が見つかりません" }, 404);
      const race = JSON.parse(row.body) as BoatRecord;
      const stored = this.sql.exec<{ body: string }>("SELECT body FROM boat_research WHERE race_id = ?", id).toArray()[0];
      const frozenResearch = stored ? JSON.parse(stored.body) as B11ResearchRecord : null;
      const storedShadow = this.sql.exec<{ body: string }>("SELECT body FROM boat_shadow_predictions WHERE race_id = ?", id).toArray()[0];
      const shadowPrediction = storedShadow ? JSON.parse(storedShadow.body) as ShadowPredictionRecord : null;
      const exhibitionTendency = analyzeExhibitionTendency(extractB13V2Features(race, { preCutoffExhibitionOnly: false }));
      const revisions = this.sql.exec<{ body: string }>("SELECT body FROM boat_result_revisions WHERE id = ? ORDER BY fetched_at", id);
      return json({
        race, funded: this.sql.exec("SELECT 1 FROM boat_auto_bets WHERE race_id = ?", id).toArray().length > 0,
        settlements: { adjusted: settleBoatRace(race, "adjusted"), control: settleBoatRace(race, "control") },
        research: (frozenResearch ?? reconstructB11(race)),
        exhibitionTendency,
        ...(shadowPrediction ? { shadowPrediction } : {}),
        revisions: Array.from(revisions, (item) => JSON.parse(item.body)),
      });
    }
    return json({ error: "競艇ページが見つかりません" }, 404);
  }
}
