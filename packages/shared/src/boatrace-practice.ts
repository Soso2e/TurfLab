import {
  BOATS,
  GRADES,
  type BoatExhibition,
  type BoatRecord,
  type BoatWeather,
  type Exhibition,
  type Grade,
} from "./boatrace";

export const PRACTICE_TICKET_TYPES = [
  "trifecta",
  "trio",
  "exacta",
  "quinella",
  "wide",
  "win",
  "place",
] as const;

export type PracticeTicketType = (typeof PRACTICE_TICKET_TYPES)[number];

export const PRACTICE_TICKET_LABELS: Record<PracticeTicketType, string> = {
  trifecta: "3連単",
  trio: "3連複",
  exacta: "2連単",
  quinella: "2連複",
  wide: "拡連複",
  win: "単勝",
  place: "複勝",
};

const TICKET_ALIASES: Record<string, PracticeTicketType> = {
  trifecta: "trifecta",
  "3連単": "trifecta",
  "三連単": "trifecta",
  trio: "trio",
  "3連複": "trio",
  "三連複": "trio",
  exacta: "exacta",
  "2連単": "exacta",
  "二連単": "exacta",
  quinella: "quinella",
  "2連複": "quinella",
  "二連複": "quinella",
  wide: "wide",
  "拡連複": "wide",
  "ワイド": "wide",
  win: "win",
  "単勝": "win",
  place: "place",
  "複勝": "place",
};

export interface PracticeRacelistInput {
  boat: number;
  racerId: string | null;
  name: string;
  grade: Grade | null;
  flyingCount: number | null;
  lateCount: number | null;
  avgSt: number | null;
  nationalWinRate: number | null;
  national2Rate: number | null;
  national3Rate: number | null;
  localWinRate: number | null;
  local2Rate: number | null;
  local3Rate: number | null;
  motorNo: number | null;
  motor2Rate: number | null;
  motor3Rate: number | null;
  boatNo: number | null;
  boat2Rate: number | null;
  boat3Rate: number | null;
}

export interface PracticeBeforeInfoInput {
  phase: "pre-cutoff" | "post-cutoff";
  fetchedAt: string;
  entries: BoatExhibition["entries"];
  times?: BoatExhibition["times"];
  tilts?: BoatExhibition["tilts"];
  weights?: BoatExhibition["weights"];
  adjustedWeights?: BoatExhibition["adjustedWeights"];
  weather?: BoatWeather;
}

export interface PracticePreRaceEntry {
  boat: number;
  racerId: string | null;
  name: string;
  grade: Grade | null;
  flyingCount: number | null;
  lateCount: number | null;
  avgSt: number | null;
  nationalWinRate: number | null;
  national2Rate: number | null;
  national3Rate: number | null;
  localWinRate: number | null;
  local2Rate: number | null;
  local3Rate: number | null;
  motorNo: number | null;
  motor2Rate: number | null;
  motor3Rate: number | null;
  boatNo: number | null;
  boat2Rate: number | null;
  boat3Rate: number | null;
}

export interface PracticeExhibitionEntry {
  boat: number;
  course: number | null;
  st: string | null;
  flying: boolean | null;
  time: number | null;
  tilt: number | null;
  weight: number | null;
  adjustedWeight: number | null;
}

export type PracticeExhibitionSource =
  | "beforeinfo-pre-cutoff"
  | "beforeinfo-post-cutoff"
  | "record-exhibition"
  | "freeze"
  | "none";

export interface PracticePreRaceInfo {
  raceId: string;
  date: string;
  venue: string;
  venueName: string;
  raceNumber: number;
  cutoff: string | null;
  gradeComposition: Record<Grade, number>;
  entries: PracticePreRaceEntry[];
  exhibition: {
    entries: PracticeExhibitionEntry[];
    weather: BoatWeather | null;
    fetchedAt: string | null;
    source: PracticeExhibitionSource;
  };
  dataCompleteness: {
    hasRacelist: boolean;
    hasExhibition: boolean;
    hasWeather: boolean;
    missingFields: string[];
  };
}

export interface PracticeFilterOptions {
  venues?: string[];
  from?: string;
  to?: string;
  a1Counts?: number[];
  boat1Grades?: Grade[];
  excludeIds?: string[];
  requireComplete?: boolean;
}

export interface PracticeBetInput {
  ticketType: PracticeTicketType;
  combination: string;
  amountYen: number;
}

export interface PracticeBetEvaluation {
  ticketType: PracticeTicketType;
  ticketLabel: string;
  combination: string;
  amountYen: number;
  status: "hit" | "miss" | "refund" | "payout_unavailable";
  isCombinationHit: boolean;
  payoutPer100: number | null;
  payoutYen: number;
  netYen: number;
  popularity: number | null;
  boatPositions: Record<number, string | null>;
  matchedCount: number;
  diffSummary: string;
}

export interface PracticeCourseComparison {
  boat: number;
  exhibitionCourse: number | null;
  actualCourse: number | null;
  changed: boolean;
  exhibitionSt: string | null;
  actualSt: string | null;
  flying: boolean | null;
}

export interface PracticeCheckResult {
  raceId: string;
  date: string;
  venue: string;
  venueName: string;
  raceNumber: number;
  cutoff: string | null;
  officialResult: {
    status: "official" | "void";
    finishes: { boat: number; position: string; name: string | null; grade: Grade | null }[];
    top3: number[];
    winningCombinations: Record<PracticeTicketType, string[]>;
    payouts: Partial<Record<PracticeTicketType, Record<string, number>>>;
    popularity: { trifecta?: Record<string, number> };
    refundBoats: number[];
    kimarite: string | null;
    courses: Exhibition[];
  };
  raceDiff: {
    courseChanged: boolean;
    courseComparisons: PracticeCourseComparison[];
  };
  betResults: PracticeBetEvaluation[];
  summary: {
    betCount: number;
    hitCount: number;
    refundCount: number;
    isHit: boolean;
    totalStakeYen: number;
    totalPayoutYen: number;
    totalNetYen: number;
    roi: number | null;
  };
}

const RACE_ID_PATTERN = /^\d{4}-\d{2}-\d{2}-(?:0[1-9]|1\d|2[0-4])-(?:0?[1-9]|1[0-2])$/;

/**
 * Builds pre-race information strictly excluding results, odds, and model plans
 * so that external agents cannot leak post-cutoff data before making predictions.
 */
export function buildPracticePreRaceInfo(
  record: BoatRecord,
  observations?: {
    racelist?: PracticeRacelistInput[] | null;
    beforeinfo?: PracticeBeforeInfoInput | null;
  },
): PracticePreRaceInfo {
  const racelistByBoat = new Map<number, PracticeRacelistInput>();
  for (const item of observations?.racelist ?? []) {
    racelistByBoat.set(item.boat, item);
  }
  const recordEntryByBoat = new Map(record.entries.map((entry) => [entry.boat, entry]));

  const entries: PracticePreRaceEntry[] = BOATS.map((boat) => {
    const rl = racelistByBoat.get(boat);
    const rec = recordEntryByBoat.get(boat);
    return {
      boat,
      racerId: rl?.racerId ?? null,
      name: rl?.name ?? rec?.name ?? "",
      grade: rl?.grade ?? rec?.grade_original ?? null,
      flyingCount: rl?.flyingCount ?? null,
      lateCount: rl?.lateCount ?? null,
      avgSt: rl?.avgSt ?? null,
      nationalWinRate: rl?.nationalWinRate ?? null,
      national2Rate: rl?.national2Rate ?? null,
      national3Rate: rl?.national3Rate ?? null,
      localWinRate: rl?.localWinRate ?? null,
      local2Rate: rl?.local2Rate ?? null,
      local3Rate: rl?.local3Rate ?? null,
      motorNo: rl?.motorNo ?? null,
      motor2Rate: rl?.motor2Rate ?? null,
      motor3Rate: rl?.motor3Rate ?? null,
      boatNo: rl?.boatNo ?? null,
      boat2Rate: rl?.boat2Rate ?? null,
      boat3Rate: rl?.boat3Rate ?? null,
    };
  });

  const gradeComposition: Record<Grade, number> = { A1: 0, A2: 0, B1: 0, B2: 0 };
  for (const entry of entries) {
    if (entry.grade && GRADES.includes(entry.grade)) {
      gradeComposition[entry.grade]++;
    }
  }

  let source: PracticeExhibitionSource = "none";
  let fetchedAt: string | null = null;
  let weather: BoatWeather | null = null;
  const before = observations?.beforeinfo ?? null;
  const recEx = record.exhibition ?? null;
  const freeze = record.freeze ?? null;

  const exhibitionEntries: PracticeExhibitionEntry[] = BOATS.map((boat) => ({
    boat,
    course: null,
    st: null,
    flying: null,
    time: null,
    tilt: null,
    weight: null,
    adjustedWeight: null,
  }));

  if (before && before.phase === "pre-cutoff") {
    source = "beforeinfo-pre-cutoff";
    fetchedAt = before.fetchedAt;
    weather = before.weather ?? recEx?.weather ?? null;
    fillFromBeforeInfo(exhibitionEntries, before);
  } else if (recEx && recEx.entries.length > 0) {
    source = "record-exhibition";
    fetchedAt = recEx.evidence?.fetchedAt ?? null;
    weather = recEx.weather ?? before?.weather ?? null;
    fillFromBoatExhibition(exhibitionEntries, recEx);
  } else if (freeze && freeze.entries.length > 0) {
    source = "freeze";
    fetchedAt = freeze.evidence.exhibition?.fetchedAt ?? null;
    weather = before?.weather ?? null;
    for (const item of exhibitionEntries) {
      const fEntry = freeze.entries.find((e) => e.boat === item.boat);
      if (!fEntry) continue;
      item.course = fEntry.exhibitionCourse ?? null;
      item.st = fEntry.exhibitionST ?? null;
      item.flying = fEntry.exhibitionF ?? null;
      item.time = fEntry.exhibitionSeconds ?? null;
      item.tilt = fEntry.exhibitionTilt ?? null;
    }
  } else if (before) {
    source = "beforeinfo-post-cutoff";
    fetchedAt = before.fetchedAt;
    weather = before.weather ?? null;
    fillFromBeforeInfo(exhibitionEntries, before);
  }

  const missingFields: string[] = [];
  const hasRacelist = entries.every(
    (e) =>
      e.grade !== null &&
      e.nationalWinRate !== null &&
      e.localWinRate !== null &&
      e.motor2Rate !== null,
  );
  if (!hasRacelist) missingFields.push("racelist");

  const hasExhibition = exhibitionEntries.every(
    (e) => e.course !== null && e.st !== null && e.time !== null && e.flying !== null,
  );
  if (!hasExhibition) missingFields.push("exhibition");

  const hasWeather = weather !== null && weather.windSpeedM !== null && weather.waveCm !== null;
  if (!hasWeather) missingFields.push("weather");

  return {
    raceId: record.id,
    date: record.date,
    venue: record.venue,
    venueName: record.venueName,
    raceNumber: record.number,
    cutoff: record.freeze?.cutoff ?? record.cutoff ?? null,
    gradeComposition,
    entries,
    exhibition: {
      entries: exhibitionEntries,
      weather,
      fetchedAt,
      source,
    },
    dataCompleteness: {
      hasRacelist,
      hasExhibition,
      hasWeather,
      missingFields,
    },
  };
}

function fillFromBeforeInfo(
  target: PracticeExhibitionEntry[],
  before: PracticeBeforeInfoInput,
) {
  for (const item of target) {
    const entry = before.entries.find((e) => e.boat === item.boat);
    item.course = entry?.course ?? null;
    item.st = entry?.st ?? null;
    item.flying = entry?.flying ?? null;
    item.time = before.times?.[item.boat] ?? null;
    item.tilt = before.tilts?.[item.boat] ?? null;
    item.weight = before.weights?.[item.boat] ?? null;
    item.adjustedWeight = before.adjustedWeights?.[item.boat] ?? null;
  }
}

function fillFromBoatExhibition(
  target: PracticeExhibitionEntry[],
  exhibition: BoatExhibition,
) {
  for (const item of target) {
    const entry = exhibition.entries.find((e) => e.boat === item.boat);
    item.course = entry?.course ?? null;
    item.st = entry?.st ?? null;
    item.flying = entry?.flying ?? null;
    item.time = exhibition.times?.[item.boat] ?? null;
    item.tilt = exhibition.tilts?.[item.boat] ?? null;
    item.weight = exhibition.weights?.[item.boat] ?? null;
    item.adjustedWeight = exhibition.adjustedWeights?.[item.boat] ?? null;
  }
}

export function matchesPracticeFilter(
  preRace: PracticePreRaceInfo,
  filter: PracticeFilterOptions,
): boolean {
  if (filter.excludeIds?.includes(preRace.raceId)) return false;
  if (filter.from && preRace.date < filter.from) return false;
  if (filter.to && preRace.date > filter.to) return false;
  if (filter.venues?.length) {
    const matched = filter.venues.some(
      (v) => v === preRace.venue || v === preRace.venueName,
    );
    if (!matched) return false;
  }
  if (filter.a1Counts?.length && !filter.a1Counts.includes(preRace.gradeComposition.A1)) {
    return false;
  }
  if (filter.boat1Grades?.length) {
    const boat1Grade = preRace.entries.find((e) => e.boat === 1)?.grade ?? null;
    if (!boat1Grade || !filter.boat1Grades.includes(boat1Grade)) return false;
  }
  if (filter.requireComplete !== false) {
    if (!preRace.dataCompleteness.hasRacelist || !preRace.dataCompleteness.hasExhibition) {
      return false;
    }
  }
  return true;
}

export function normalizePracticeCombination(
  ticketType: PracticeTicketType,
  rawCombination: string,
): string {
  const cleaned = rawCombination.normalize("NFKC").trim().replace(/\s+/g, "");
  const parts = cleaned.split(/[-=]/).filter(Boolean);
  const expectedLen =
    ticketType === "trifecta" || ticketType === "trio"
      ? 3
      : ticketType === "win" || ticketType === "place"
        ? 1
        : 2;

  if (parts.length !== expectedLen) {
    throw new Error(`${PRACTICE_TICKET_LABELS[ticketType]}の組番形式が不正です: ${rawCombination}`);
  }
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 1 || n > 6)) {
    throw new Error(`艇番は1〜6の整数で指定してください: ${rawCombination}`);
  }
  if (new Set(nums).size !== nums.length) {
    throw new Error(`組番に重複した艇番があります: ${rawCombination}`);
  }
  if (ticketType === "trio" || ticketType === "quinella" || ticketType === "wide") {
    nums.sort((a, b) => a - b);
  }
  return nums.join("-");
}

export function parsePracticeCheckRequest(body: unknown): {
  raceId: string;
  bets: PracticeBetInput[];
} {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("リクエストボディがJSONオブジェクトではありません");
  }
  const raw = body as Record<string, unknown>;
  if (typeof raw.raceId !== "string" || !RACE_ID_PATTERN.test(raw.raceId)) {
    throw new Error("raceIdが不正です");
  }
  if (!Array.isArray(raw.bets) || raw.bets.length > 50) {
    throw new Error("betsは0〜50件の配列で指定してください");
  }
  const bets: PracticeBetInput[] = raw.bets.map((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`bets[${idx}]がオブジェクトではありません`);
    }
    const row = item as Record<string, unknown>;
    const rawType = typeof row.ticketType === "string" ? row.ticketType.trim() : "";
    const ticketType = TICKET_ALIASES[rawType] ?? TICKET_ALIASES[rawType.toLowerCase()];
    if (!ticketType) {
      throw new Error(`bets[${idx}]の券種が不正です: ${String(row.ticketType)}`);
    }
    if (typeof row.combination !== "string") {
      throw new Error(`bets[${idx}]の組番が文字列ではありません`);
    }
    const combination = normalizePracticeCombination(ticketType, row.combination);
    const amountYen = Number(row.amountYen);
    if (
      !Number.isSafeInteger(amountYen) ||
      amountYen < 100 ||
      amountYen > 1_000_000 ||
      amountYen % 100 !== 0
    ) {
      throw new Error(`bets[${idx}]の金額は100円単位（100〜1,000,000円）で指定してください`);
    }
    return { ticketType, combination, amountYen };
  });
  return { raceId: raw.raceId, bets };
}

function buildWinningCombinations(finishes: { boat: number; position: string }[]) {
  const first = finishes.filter((f) => f.position === "1").map((f) => f.boat);
  const second = finishes.filter((f) => f.position === "2").map((f) => f.boat);
  const third = finishes.filter((f) => f.position === "3").map((f) => f.boat);
  const top3Entries = finishes.filter((f) => /^[123]$/.test(f.position));

  const trifecta = new Set<string>();
  const trio = new Set<string>();
  const exacta = new Set<string>();
  const quinella = new Set<string>();
  const wide = new Set<string>();
  const win = new Set<string>(first.map(String));
  const place = new Set<string>([...first, ...second].map(String));

  for (const a of top3Entries) {
    for (const b of top3Entries) {
      if (a.boat === b.boat) continue;
      if (Number(a.position) <= Number(b.position)) {
        if (
          (a.position === "1" && b.position === "2") ||
          (first.length >= 2 && a.position === "1" && b.position === "1")
        ) {
          exacta.add(`${a.boat}-${b.boat}`);
          quinella.add([a.boat, b.boat].sort((x, y) => x - y).join("-"));
        }
      }
      for (const c of top3Entries) {
        if (a.boat === c.boat || b.boat === c.boat) continue;
        const remaining = [...top3Entries];
        let valid = true;
        for (const entry of [a, b, c]) {
          if (remaining.some((item) => Number(item.position) < Number(entry.position))) {
            valid = false;
            break;
          }
          remaining.splice(remaining.indexOf(entry), 1);
        }
        if (valid) {
          trifecta.add(`${a.boat}-${b.boat}-${c.boat}`);
          trio.add([a.boat, b.boat, c.boat].sort((x, y) => x - y).join("-"));
        }
      }
    }
  }

  for (let i = 0; i < top3Entries.length; i++) {
    for (let j = i + 1; j < top3Entries.length; j++) {
      const pair = [top3Entries[i].boat, top3Entries[j].boat].sort((x, y) => x - y).join("-");
      wide.add(pair);
    }
  }

  const orderedTop3 = [...top3Entries]
    .sort((a, b) => Number(a.position) - Number(b.position) || a.boat - b.boat)
    .map((f) => f.boat);

  return {
    top3: orderedTop3,
    winningCombinations: {
      trifecta: [...trifecta],
      trio: [...trio],
      exacta: [...exacta],
      quinella: [...quinella],
      wide: [...wide],
      win: [...win],
      place: [...place],
    },
    thirdBoats: third,
  };
}

function buildDiffSummary(
  bet: PracticeBetInput,
  isHit: boolean,
  isRefund: boolean,
  boatPositions: Record<number, string | null>,
  top3: number[],
): { matchedCount: number; diffSummary: string } {
  const boats = bet.combination.split("-").map(Number);
  const top3Set = new Set(top3);
  const matchedCount = boats.filter((b) => top3Set.has(b)).length;

  if (isRefund) {
    return { matchedCount, diffSummary: "返還艇またはレース不成立のため返還" };
  }
  if (isHit) {
    return { matchedCount, diffSummary: "的中" };
  }

  if (bet.ticketType === "trifecta" && top3.length >= 3) {
    const [b1, b2, b3] = boats;
    const [r1, r2, r3] = top3;
    if (b1 === r1 && b2 === r3 && b3 === r2) {
      return { matchedCount, diffSummary: "1着的中・2着と3着が逆（惜敗）" };
    }
    if (b1 === r1 && matchedCount === 3) {
      return { matchedCount, diffSummary: "3艇とも3着内・着順違い" };
    }
    if (b1 === r1) {
      return { matchedCount, diffSummary: "1着的中・相手違い" };
    }
    if (matchedCount === 3) {
      return { matchedCount, diffSummary: `3連複は的中圏（実際の着順: ${r1}-${r2}-${r3}）` };
    }
  }

  if (bet.ticketType === "exacta" && top3.length >= 2) {
    const [b1, b2] = boats;
    const [r1, r2] = top3;
    if (b1 === r2 && b2 === r1) {
      return { matchedCount, diffSummary: "1着と2着が裏（2連複は的中圏）" };
    }
    if (b1 === r1) {
      return { matchedCount, diffSummary: "1着的中・2着違い" };
    }
  }

  const posDetails = boats
    .map((b) => `${b}号艇=${boatPositions[b] ? `${boatPositions[b]}着` : "不明"}`)
    .join(" / ");
  if (matchedCount === 0) {
    return { matchedCount, diffSummary: `全艇3着外（${posDetails}）` };
  }
  return { matchedCount, diffSummary: `${matchedCount}艇が3着内（${posDetails}）` };
}

export function evaluatePracticeBets(
  record: BoatRecord,
  bets: PracticeBetInput[],
  options?: {
    extraPayouts?: Partial<Record<PracticeTicketType, Record<string, number>>>;
    preExhibition?: PracticeExhibitionEntry[] | null;
    kimarite?: string | null;
  },
): PracticeCheckResult {
  const result = record.result;
  if (!result) {
    throw new Error("このレースの結果はまだ確定していません");
  }

  const entryMap = new Map(record.entries.map((e) => [e.boat, e]));
  const finishes = result.finishes.map((f) => {
    const entry = entryMap.get(f.boat);
    return {
      boat: f.boat,
      position: f.position,
      name: entry?.name ?? null,
      grade: entry?.grade_original ?? null,
    };
  });

  const positionByBoat = new Map<number, string>();
  for (const f of result.finishes) {
    positionByBoat.set(f.boat, f.position);
  }

  const { top3, winningCombinations } = buildWinningCombinations(result.finishes);
  const payouts: Partial<Record<PracticeTicketType, Record<string, number>>> = {
    trifecta: { ...result.payouts, ...options?.extraPayouts?.trifecta },
    ...(result.researchPayouts?.exacta || options?.extraPayouts?.exacta
      ? { exacta: { ...result.researchPayouts?.exacta, ...options?.extraPayouts?.exacta } }
      : {}),
    ...(result.researchPayouts?.trio || options?.extraPayouts?.trio
      ? { trio: { ...result.researchPayouts?.trio, ...options?.extraPayouts?.trio } }
      : {}),
    ...(options?.extraPayouts?.quinella ? { quinella: options.extraPayouts.quinella } : {}),
    ...(options?.extraPayouts?.wide ? { wide: options.extraPayouts.wide } : {}),
    ...(options?.extraPayouts?.win ? { win: options.extraPayouts.win } : {}),
    ...(options?.extraPayouts?.place ? { place: options.extraPayouts.place } : {}),
  };

  const refundSet = new Set(result.refundBoats);
  const betResults: PracticeBetEvaluation[] = bets.map((bet) => {
    const boats = bet.combination.split("-").map(Number);
    const boatPositions: Record<number, string | null> = {};
    for (const b of boats) {
      boatPositions[b] = positionByBoat.get(b) ?? null;
    }

    const isRefund =
      result.status === "void" || boats.some((b) => refundSet.has(b));
    const isCombinationHit =
      !isRefund && winningCombinations[bet.ticketType].includes(bet.combination);

    const payoutMap = payouts[bet.ticketType];
    const payoutPer100 = isRefund
      ? null
      : result.special && bet.ticketType === "trifecta" && result.special.winning.includes(bet.combination)
        ? result.special.per100
        : payoutMap?.[bet.combination] ?? null;

    let status: PracticeBetEvaluation["status"];
    let payoutYen = 0;
    if (isRefund) {
      status = "refund";
      payoutYen = bet.amountYen;
    } else if (isCombinationHit) {
      if (payoutPer100 !== null) {
        status = "hit";
        payoutYen = Math.floor((bet.amountYen / 100) * payoutPer100);
      } else {
        status = "payout_unavailable";
        payoutYen = 0;
      }
    } else {
      status = "miss";
      payoutYen = 0;
    }

    const popularity =
      bet.ticketType === "trifecta" && result.popularity
        ? result.popularity[bet.combination] ?? null
        : null;

    const { matchedCount, diffSummary } = buildDiffSummary(
      bet,
      isCombinationHit,
      isRefund,
      boatPositions,
      top3,
    );

    return {
      ticketType: bet.ticketType,
      ticketLabel: PRACTICE_TICKET_LABELS[bet.ticketType],
      combination: bet.combination,
      amountYen: bet.amountYen,
      status,
      isCombinationHit,
      payoutPer100,
      payoutYen,
      netYen: payoutYen - bet.amountYen,
      popularity,
      boatPositions,
      matchedCount,
      diffSummary,
    };
  });

  const preMap = new Map((options?.preExhibition ?? []).map((e) => [e.boat, e]));
  const recExMap = new Map((record.exhibition?.entries ?? []).map((e) => [e.boat, e]));
  const actualMap = new Map(result.courses.map((c) => [c.boat, c]));

  const courseComparisons: PracticeCourseComparison[] = BOATS.map((boat) => {
    const pre = preMap.get(boat) ?? recExMap.get(boat);
    const actual = actualMap.get(boat);
    const exhibitionCourse = pre?.course ?? null;
    const actualCourse = actual?.course ?? null;
    return {
      boat,
      exhibitionCourse,
      actualCourse,
      changed:
        exhibitionCourse !== null &&
        actualCourse !== null &&
        exhibitionCourse !== actualCourse,
      exhibitionSt: pre?.st ?? null,
      actualSt: actual?.st ?? null,
      flying: actual?.flying ?? null,
    };
  });

  const totalStakeYen = betResults.reduce((sum, b) => sum + b.amountYen, 0);
  const totalPayoutYen = betResults.reduce((sum, b) => sum + b.payoutYen, 0);
  const hitCount = betResults.filter(
    (b) => b.status === "hit" || b.status === "payout_unavailable",
  ).length;
  const refundCount = betResults.filter((b) => b.status === "refund").length;

  return {
    raceId: record.id,
    date: record.date,
    venue: record.venue,
    venueName: record.venueName,
    raceNumber: record.number,
    cutoff: record.freeze?.cutoff ?? record.cutoff ?? null,
    officialResult: {
      status: result.status,
      finishes,
      top3,
      winningCombinations,
      payouts,
      popularity: result.popularity ? { trifecta: result.popularity } : {},
      refundBoats: result.refundBoats,
      kimarite: options?.kimarite ?? result.kimarite ?? null,
      courses: result.courses,
    },
    raceDiff: {
      courseChanged: courseComparisons.some((c) => c.changed),
      courseComparisons,
    },
    betResults,
    summary: {
      betCount: betResults.length,
      hitCount,
      refundCount,
      isHit: hitCount > 0,
      totalStakeYen,
      totalPayoutYen,
      totalNetYen: totalPayoutYen - totalStakeYen,
      roi: totalStakeYen > 0 ? totalPayoutYen / totalStakeYen : null,
    },
  };
}
