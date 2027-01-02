import type { PracticePreRaceInfo } from "./boatrace-practice";

/** チャレンジの成績を、手入力の練習履歴と区別するための予想者名。 */
export const CHALLENGE_PREDICTOR = "チャレンジ";
export const CHALLENGE_STAKE_YEN = 100;

export const BOAT_VENUES = [
  ["01", "桐生"], ["02", "戸田"], ["03", "江戸川"], ["04", "平和島"], ["05", "多摩川"], ["06", "浜名湖"],
  ["07", "蒲郡"], ["08", "常滑"], ["09", "津"], ["10", "三国"], ["11", "びわこ"], ["12", "住之江"],
  ["13", "尼崎"], ["14", "鳴門"], ["15", "丸亀"], ["16", "児島"], ["17", "宮島"], ["18", "徳山"],
  ["19", "下関"], ["20", "若松"], ["21", "芦屋"], ["22", "福岡"], ["23", "唐津"], ["24", "大村"],
] as const satisfies readonly (readonly [string, string])[];

/** 出題できるレース数。日付 → 場コード → 件数。 */
export interface ChallengeMeta {
  minDate: string | null;
  maxDate: string | null;
  days: Record<string, Record<string, number>>;
}

export interface ChallengeOdds {
  /** pre-cutoff=締切前に記録、closing=締切時オッズ、unavailable=取得できず */
  phase: "pre-cutoff" | "closing" | "unavailable";
  prices: Partial<Record<string, number>>;
}

export type ChallengePeriod = "1m" | "3m" | "all" | "custom";

/** 日付を月単位で戻す。月末は繰り越さず、その月の末日に丸める。 */
export function monthsBefore(date: string, months: number): string {
  const [year, month, day] = date.split("-").map(Number);
  const first = new Date(Date.UTC(year, month - 1 - months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(day, last));
  return first.toISOString().slice(0, 10);
}

/** 収録範囲に含まれる月（YYYY-MM）。 */
export function monthsBetween(minDate: string, maxDate: string): string[] {
  const months: string[] = [];
  for (let month = minDate.slice(0, 7); month <= maxDate.slice(0, 7);) {
    months.push(month);
    const [y, m] = month.split("-").map(Number);
    month = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
  }
  return months;
}

/** 出題期間。「直近」は収録済みの最終日から数える。月の指定は順序が逆でも受け付ける。 */
export function challengeRange(
  period: ChallengePeriod,
  meta: Pick<ChallengeMeta, "minDate" | "maxDate">,
  custom: { from: string; to: string },
): { from: string; to: string } | null {
  if (!meta.minDate || !meta.maxDate) return null;
  if (period === "custom") {
    const [from, to] = [custom.from, custom.to].sort();
    return { from: `${from}-01`, to: `${to}-31` };
  }
  if (period === "all") return { from: meta.minDate, to: meta.maxDate };
  const from = monthsBefore(meta.maxDate, period === "1m" ? 1 : 3);
  return { from: from < meta.minDate ? meta.minDate : from, to: meta.maxDate };
}

export function countChallengeRaces(meta: ChallengeMeta, range: { from: string; to: string } | null) {
  const byVenue: Record<string, number> = {};
  if (!range) return byVenue;
  for (const [date, venues] of Object.entries(meta.days)) {
    if (date < range.from || date > range.to) continue;
    for (const [venue, count] of Object.entries(venues)) byVenue[venue] = (byVenue[venue] ?? 0) + count;
  }
  return byVenue;
}

/** 選手名・級別とスタート展示が6艇そろっているか。勝率などの欠けは「—」で出題する。 */
export function isChallengeReady(race: PracticePreRaceInfo): boolean {
  return race.entries.every((e) => e.name !== "" && e.grade !== null) &&
    race.exhibition.entries.every((e) => e.course !== null && e.st !== null && e.st !== "");
}

export interface RankedOdds { combination: string; odds: number; rank: number }

/** オッズの低い順。同じオッズは同じ人気にする。 */
export function rankOdds(prices: ChallengeOdds["prices"]): RankedOdds[] {
  const sorted = Object.entries(prices)
    .filter((e): e is [string, number] => typeof e[1] === "number" && e[1] > 0)
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
  let rank = 0;
  return sorted.map(([combination, odds], i) => {
    if (i === 0 || odds !== sorted[i - 1][1]) rank = i + 1;
    return { combination, odds, rank };
  });
}

/** スタート展示の表示位置（秒）。正はスタート線の手前、負はフライング。 */
export function startSeconds(st: string | null): number | null {
  const match = /^([FL]?)0?\.(\d+)$/i.exec(st?.trim() ?? "");
  if (!match) return null;
  const seconds = Number(`0.${match[2]}`);
  return match[1].toUpperCase() === "F" ? -seconds : seconds;
}

/** 仮想残金の初期値（円）。実購入は行わない練習専用。 */
export const DEFAULT_CHALLENGE_BALANCE_YEN = 10_000;
export const MAX_CHALLENGE_BALANCE_YEN = 100_000_000;
export const MAX_CHALLENGE_HISTORY_ITEMS = 200;

export interface ChallengeBetItem {
  combination: string;
  amountYen: number;
}

export type ChallengeLedgerKind = "init" | "set" | "reset" | "bet";

export interface ChallengeLedgerEntry {
  id: string;
  at: string;
  kind: ChallengeLedgerKind;
  label: string;
  raceId?: string;
  date?: string;
  betCount?: number;
  hitCount?: number;
  refundCount?: number;
  stakeYen: number;
  payoutYen: number;
  netYen: number;
  balanceBefore: number;
  balanceAfter: number;
}

export interface ChallengeBankrollState {
  initialBalanceYen: number;
  balanceYen: number;
  history: ChallengeLedgerEntry[];
}

export function parseChallengeBalanceInput(raw: string | number): number | null {
  const text = typeof raw === "number" ? String(raw) : raw.normalize("NFKC").replaceAll(",", "").trim();
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_CHALLENGE_BALANCE_YEN) return null;
  if (value % CHALLENGE_STAKE_YEN !== 0) return null;
  return value;
}

function makeLedgerId(kind: ChallengeLedgerKind, at: string, salt = ""): string {
  return `${kind}-${at}-${salt || Math.random().toString(36).slice(2, 8)}`;
}

export function createInitialBankroll(
  initialBalanceYen = DEFAULT_CHALLENGE_BALANCE_YEN,
  at = new Date().toISOString(),
): ChallengeBankrollState {
  const safeInitial = parseChallengeBalanceInput(initialBalanceYen) ?? DEFAULT_CHALLENGE_BALANCE_YEN;
  return {
    initialBalanceYen: safeInitial,
    balanceYen: safeInitial,
    history: [
      {
        id: makeLedgerId("init", at, "0"),
        at,
        kind: "init",
        label: "初期残金",
        stakeYen: 0,
        payoutYen: 0,
        netYen: 0,
        balanceBefore: safeInitial,
        balanceAfter: safeInitial,
      },
    ],
  };
}

export function loadChallengeBankroll(raw: unknown): ChallengeBankrollState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return createInitialBankroll();
  }
  const obj = raw as Partial<ChallengeBankrollState>;
  const initialBalanceYen = parseChallengeBalanceInput(obj.initialBalanceYen ?? DEFAULT_CHALLENGE_BALANCE_YEN)
    ?? DEFAULT_CHALLENGE_BALANCE_YEN;
  const balanceYen = parseChallengeBalanceInput(obj.balanceYen ?? initialBalanceYen) ?? initialBalanceYen;
  const history = Array.isArray(obj.history)
    ? obj.history
        .filter((item): item is ChallengeLedgerEntry => {
          if (!item || typeof item !== "object" || Array.isArray(item)) return false;
          const row = item as Partial<ChallengeLedgerEntry>;
          return (
            typeof row.id === "string" &&
            typeof row.at === "string" &&
            (row.kind === "init" || row.kind === "set" || row.kind === "reset" || row.kind === "bet") &&
            typeof row.label === "string" &&
            typeof row.stakeYen === "number" &&
            typeof row.payoutYen === "number" &&
            typeof row.netYen === "number" &&
            typeof row.balanceBefore === "number" &&
            typeof row.balanceAfter === "number"
          );
        })
        .slice(-MAX_CHALLENGE_HISTORY_ITEMS)
    : [];
  if (history.length === 0) {
    return {
      initialBalanceYen,
      balanceYen,
      history: [
        {
          id: makeLedgerId("init", new Date().toISOString(), "0"),
          at: new Date().toISOString(),
          kind: "init",
          label: "開始残金",
          stakeYen: 0,
          payoutYen: 0,
          netYen: 0,
          balanceBefore: balanceYen,
          balanceAfter: balanceYen,
        },
      ],
    };
  }
  return { initialBalanceYen, balanceYen, history };
}

export function updateBankrollInitial(
  state: ChallengeBankrollState,
  initialBalanceYen: number,
): ChallengeBankrollState {
  const parsed = parseChallengeBalanceInput(initialBalanceYen);
  if (parsed === null) {
    throw new Error("初期残金は0円以上の100円単位で入力してください");
  }
  return { ...state, initialBalanceYen: parsed };
}

export function setBankrollBalance(
  state: ChallengeBankrollState,
  balanceYen: number,
  at = new Date().toISOString(),
): ChallengeBankrollState {
  const parsed = parseChallengeBalanceInput(balanceYen);
  if (parsed === null) {
    throw new Error("残金は0円以上の100円単位で入力してください");
  }
  const entry: ChallengeLedgerEntry = {
    id: makeLedgerId("set", at),
    at,
    kind: "set",
    label: "残金を変更",
    stakeYen: 0,
    payoutYen: 0,
    netYen: parsed - state.balanceYen,
    balanceBefore: state.balanceYen,
    balanceAfter: parsed,
  };
  return {
    ...state,
    balanceYen: parsed,
    history: [...state.history, entry].slice(-MAX_CHALLENGE_HISTORY_ITEMS),
  };
}

export function resetBankroll(
  state: ChallengeBankrollState,
  initialBalanceYen = state.initialBalanceYen,
  at = new Date().toISOString(),
): ChallengeBankrollState {
  const parsed = parseChallengeBalanceInput(initialBalanceYen);
  if (parsed === null) {
    throw new Error("初期残金は0円以上の100円単位で入力してください");
  }
  return {
    initialBalanceYen: parsed,
    balanceYen: parsed,
    history: [
      {
        id: makeLedgerId("reset", at, "0"),
        at,
        kind: "reset",
        label: "リセット",
        stakeYen: 0,
        payoutYen: 0,
        netYen: 0,
        balanceBefore: parsed,
        balanceAfter: parsed,
      },
    ],
  };
}

export function applyChallengeBetSettlement(
  state: ChallengeBankrollState,
  params: {
    raceId: string;
    date: string;
    label: string;
    betCount: number;
    hitCount: number;
    refundCount: number;
    stakeYen: number;
    payoutYen: number;
    at?: string;
  },
): { nextState: ChallengeBankrollState; entry: ChallengeLedgerEntry; balanceAfterPurchase: number } {
  const { stakeYen, payoutYen } = params;
  if (!Number.isSafeInteger(stakeYen) || stakeYen < 0) {
    throw new Error("購入金額が不正です");
  }
  if (!Number.isSafeInteger(payoutYen) || payoutYen < 0) {
    throw new Error("払戻金額が不正です");
  }
  if (stakeYen > state.balanceYen) {
    throw new Error("仮想残金が不足しています");
  }
  const at = params.at ?? new Date().toISOString();
  const balanceBefore = state.balanceYen;
  const balanceAfterPurchase = balanceBefore - stakeYen;
  const balanceAfter = balanceAfterPurchase + payoutYen;
  const entry: ChallengeLedgerEntry = {
    id: makeLedgerId("bet", at, params.raceId),
    at,
    kind: "bet",
    label: params.label,
    raceId: params.raceId,
    date: params.date,
    betCount: params.betCount,
    hitCount: params.hitCount,
    refundCount: params.refundCount,
    stakeYen,
    payoutYen,
    netYen: payoutYen - stakeYen,
    balanceBefore,
    balanceAfter,
  };
  return {
    nextState: {
      ...state,
      balanceYen: balanceAfter,
      history: [...state.history, entry].slice(-MAX_CHALLENGE_HISTORY_ITEMS),
    },
    entry,
    balanceAfterPurchase,
  };
}

export function addChallengeBet(
  bets: ChallengeBetItem[],
  combination: string,
  defaultAmountYen = CHALLENGE_STAKE_YEN,
): ChallengeBetItem[] {
  if (bets.some((b) => b.combination === combination)) return bets;
  return [...bets, { combination, amountYen: defaultAmountYen }];
}

export function toggleChallengeBet(
  bets: ChallengeBetItem[],
  combination: string,
  defaultAmountYen = CHALLENGE_STAKE_YEN,
): ChallengeBetItem[] {
  if (bets.some((b) => b.combination === combination)) {
    return bets.filter((b) => b.combination !== combination);
  }
  return [...bets, { combination, amountYen: defaultAmountYen }];
}

export function updateChallengeBetAmount(
  bets: ChallengeBetItem[],
  combination: string,
  amountYen: number,
): ChallengeBetItem[] {
  return bets.map((b) => (b.combination === combination ? { ...b, amountYen } : b));
}

export function removeChallengeBet(bets: ChallengeBetItem[], combination: string): ChallengeBetItem[] {
  return bets.filter((b) => b.combination !== combination);
}

export interface ChallengeBetSummary {
  betCount: number;
  totalStakeYen: number;
  remainingAfterStakeYen: number;
  canAfford: boolean;
  hasInvalidAmount: boolean;
  canSubmit: boolean;
  error: string | null;
}

export function summarizeChallengeBets(
  bets: ChallengeBetItem[],
  balanceYen: number,
): ChallengeBetSummary {
  const betCount = bets.length;
  const hasInvalidAmount = bets.some(
    (b) => !Number.isSafeInteger(b.amountYen) || b.amountYen < 100 || b.amountYen > 1_000_000 || b.amountYen % 100 !== 0,
  );
  const totalStakeYen = bets.reduce((sum, b) => sum + (Number.isFinite(b.amountYen) ? Math.max(0, b.amountYen) : 0), 0);
  const remainingAfterStakeYen = balanceYen - totalStakeYen;
  const canAfford = totalStakeYen <= balanceYen;

  let error: string | null = null;
  if (betCount === 0) error = null;
  else if (hasInvalidAmount) error = "金額は100円単位（100〜1,000,000円）で指定してください";
  else if (!canAfford) error = `残金が${(totalStakeYen - balanceYen).toLocaleString("ja-JP")}円不足しています`;

  return {
    betCount,
    totalStakeYen,
    remainingAfterStakeYen,
    canAfford,
    hasInvalidAmount,
    canSubmit: betCount > 0 && !hasInvalidAmount && canAfford,
    error,
  };
}

export function estimateChallengePayout(
  amountYen: number,
  oddsValue: number | null | undefined,
): number | null {
  if (typeof oddsValue !== "number" || !Number.isFinite(oddsValue) || oddsValue <= 0) return null;
  if (!Number.isFinite(amountYen) || amountYen <= 0) return null;
  return Math.floor(amountYen * oddsValue);
}

export interface ChallengeChartPoint {
  index: number;
  balance: number;
  label: string;
  kind: ChallengeLedgerKind;
}

export function buildChallengeChartPoints(
  history: ChallengeLedgerEntry[],
  fallbackBalance: number,
): ChallengeChartPoint[] {
  if (history.length === 0) {
    return [{ index: 0, balance: fallbackBalance, label: "開始", kind: "init" }];
  }
  const first = history[0];
  const points: ChallengeChartPoint[] = [];
  if (first.kind === "bet" || first.kind === "set") {
    points.push({ index: 0, balance: first.balanceBefore, label: "開始前", kind: "init" });
  }
  for (const row of history) {
    points.push({
      index: points.length,
      balance: row.balanceAfter,
      label: row.label,
      kind: row.kind,
    });
  }
  return points;
}
