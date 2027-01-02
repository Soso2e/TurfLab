import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PracticeCheckResult, PracticePreRaceInfo } from "../../../packages/shared/src/boatrace-practice";
import {
  BOAT_VENUES,
  CHALLENGE_PREDICTOR,
  CHALLENGE_STAKE_YEN,
  DEFAULT_CHALLENGE_BALANCE_YEN,
  addChallengeBet,
  applyChallengeBetSettlement,
  buildChallengeChartPoints,
  challengeRange,
  countChallengeRaces,
  createInitialBankroll,
  estimateChallengePayout,
  loadChallengeBankroll,
  monthsBetween,
  parseChallengeBalanceInput,
  rankOdds,
  removeChallengeBet,
  resetBankroll,
  setBankrollBalance,
  startSeconds,
  summarizeChallengeBets,
  toggleChallengeBet,
  updateBankrollInitial,
  updateChallengeBetAmount,
  type ChallengeBankrollState,
  type ChallengeBetItem,
  type ChallengeLedgerEntry,
  type ChallengeMeta,
  type ChallengeOdds,
  type ChallengePeriod,
  type RankedOdds,
} from "../../../packages/shared/src/boatrace-challenge";
import "./boat-challenge.css";

const BOATS = [1, 2, 3, 4, 5, 6];
const PLACES = ["1着", "2着", "3着"];
const ALL_CODES = BOAT_VENUES.map(([code]) => code as string);
const SETTINGS_KEY = "turflab-boat-challenge";
const BANKROLL_KEY = "turflab-boat-challenge-bankroll";
const PERIODS: [ChallengePeriod, string][] = [["1m", "直近1か月"], ["3m", "直近3か月"], ["all", "全期間"], ["custom", "月を指定"]];
const PRESET_BALANCES = [10_000, 50_000, 100_000];
const WIND = ["", "北", "北北東", "北東", "東北東", "東", "東南東", "南東", "南南東", "南", "南南西", "南西", "西南西", "西", "西北西", "北西", "北北西"];

interface Settings { venues: string[]; period: ChallengePeriod; from: string; to: string }
type Pick3 = (number | null)[];

interface AnswerSnapshot {
  result: PracticeCheckResult;
  bets: ChallengeBetItem[];
  oddsMap: Partial<Record<string, number>>;
  balanceBefore: number;
  balanceAfterPurchase: number;
  balanceAfter: number;
}

function loadSettings(): Settings {
  const fallback: Settings = { venues: ALL_CODES, period: "1m", from: "", to: "" };
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "null") as Partial<Settings> | null;
    if (!saved) return fallback;
    const month = (value: unknown) => typeof value === "string" && /^\d{4}-\d{2}$/.test(value) ? value : "";
    return {
      venues: Array.isArray(saved.venues) ? ALL_CODES.filter((code) => saved.venues!.includes(code)) : ALL_CODES,
      period: PERIODS.some(([key]) => key === saved.period) ? saved.period! : "1m",
      from: month(saved.from), to: month(saved.to),
    };
  } catch { return fallback; }
}

function loadBankrollFromStorage(): ChallengeBankrollState {
  try {
    const raw = JSON.parse(localStorage.getItem(BANKROLL_KEY) ?? "null");
    return raw ? loadChallengeBankroll(raw) : createInitialBankroll(DEFAULT_CHALLENGE_BALANCE_YEN);
  } catch {
    return createInitialBankroll(DEFAULT_CHALLENGE_BALANCE_YEN);
  }
}

function saveBankrollToStorage(state: ChallengeBankrollState) {
  try {
    localStorage.setItem(BANKROLL_KEY, JSON.stringify(state));
  } catch {
    /* 保存できなくても遊べる */
  }
}

async function request<T>(path: string, token: string, init: { body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const response = await fetch(`/api/boatrace/practice${path}`, {
    method: init.body === undefined ? "GET" : "POST",
    signal: init.signal,
    headers: { Authorization: `Bearer ${token}`, ...(init.body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const data = await response.json().catch(() => ({})) as T & { error?: string };
  if (!response.ok) throw new Error(data.error ?? "通信できませんでした。もう一度お試しください");
  return data;
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const yen = (amount: number) => `${amount.toLocaleString("ja-JP")}円`;
const signedYen = (amount: number) => `${amount > 0 ? "+" : ""}${amount.toLocaleString("ja-JP")}円`;
const odds = (value: number) => value.toLocaleString("ja-JP", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const stat = (value: number | null, digits = 2) => value === null ? "—" : value.toFixed(digits);
const longDate = (date: string) => {
  const [y, m, d] = date.split("-").map(Number);
  return `${y}年${m}月${d}日(${"日月火水木金土"[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]})`;
};
const shortTime = (iso: string) => new Date(iso).toLocaleString("ja-JP", {
  timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
});
const monthLabel = (month: string) => `${Number(month.slice(0, 4))}年${Number(month.slice(5))}月`;
const cutoffTime = (iso: string) => new Date(iso).toLocaleTimeString("ja-JP", { timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit" });

function Boat({ n, size = "" }: { n: number; size?: "" | "lg" | "sm" }) {
  return <span className={`practice-boat boat-${n} ch-boat ${size}`}>{n}</span>;
}
function Combination({ value, size }: { value: string; size?: "lg" | "sm" }) {
  return <span className="ch-combo" aria-label={value}>
    {value.split("-").map((n, i) => <span key={i} aria-hidden="true"><Boat n={Number(n)} size={size} /></span>)}
  </span>;
}

function BalanceChart({ history, initialBalanceYen }: { history: ChallengeLedgerEntry[]; initialBalanceYen: number }) {
  const points = useMemo(() => buildChallengeChartPoints(history, initialBalanceYen), [history, initialBalanceYen]);
  const width = 420;
  const height = 110;
  const padX = 12;
  const padY = 12;
  const values = [...points.map((p) => p.balance), initialBalanceYen];
  const minVal = Math.min(...values);
  const maxVal = Math.max(...values);
  const span = Math.max(100, maxVal - minVal);
  const toX = (i: number) => points.length <= 1 ? width / 2 : padX + (i / (points.length - 1)) * (width - padX * 2);
  const toY = (val: number) => padY + (1 - (val - minVal) / span) * (height - padY * 2);
  const polyline = points.map((p, i) => `${toX(i).toFixed(1)},${toY(p.balance).toFixed(1)}`).join(" ");
  const baselineY = toY(initialBalanceYen);

  return <div className="ch-chart">
    <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label="仮想残金の推移グラフ" preserveAspectRatio="none">
      <line x1={padX} x2={width - padX} y1={baselineY} y2={baselineY} className="ch-chart-base" />
      {points.length > 1 && <polyline points={polyline} className="ch-chart-line" />}
      {points.map((p, i) => (
        <circle key={`${p.index}-${p.label}`} cx={toX(i)} cy={toY(p.balance)} r={points.length > 40 ? 2 : 3.2}
          className={p.kind === "bet" ? "ch-chart-dot is-bet" : "ch-chart-dot"} />
      ))}
    </svg>
    <div className="ch-chart-legend">
      <span>最小 {yen(minVal)}</span>
      <span>初期 {yen(initialBalanceYen)}</span>
      <span>最大 {yen(maxVal)}</span>
    </div>
  </div>;
}

function LedgerList({ history, limit = 10 }: { history: ChallengeLedgerEntry[]; limit?: number }) {
  const recent = [...history].reverse().slice(0, limit);
  if (!recent.length) return <p className="ch-note">まだ履歴がありません。</p>;
  return <ol className="ch-ledger">
    {recent.map((row) => <li key={row.id} className={`is-${row.kind}`}>
      <div className="ch-ledger-main">
        <strong>{row.label}</strong>
        <small>{shortTime(row.at)}{row.kind === "bet" ? ` ・ ${row.betCount ?? 0}点 投資${yen(row.stakeYen)} / 払戻${yen(row.payoutYen)}` : ""}</small>
      </div>
      <div className="ch-ledger-vals">
        <span className={row.netYen > 0 ? "is-plus" : row.netYen < 0 ? "is-minus" : ""}>
          {row.kind === "init" || row.kind === "reset" ? "基準" : signedYen(row.netYen)}
        </span>
        <small>残 {yen(row.balanceAfter)}</small>
      </div>
    </li>)}
  </ol>;
}

function BankrollCard({ bankroll, onUpdateBankroll }: {
  bankroll: ChallengeBankrollState;
  onUpdateBankroll: (next: ChallengeBankrollState) => void;
}) {
  const [openConfig, setOpenConfig] = useState(false);
  const [openHistory, setOpenHistory] = useState(false);
  const [initialInput, setInitialInput] = useState(String(bankroll.initialBalanceYen));
  const [balanceInput, setBalanceInput] = useState(String(bankroll.balanceYen));
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");

  useEffect(() => {
    setInitialInput(String(bankroll.initialBalanceYen));
    setBalanceInput(String(bankroll.balanceYen));
  }, [bankroll.initialBalanceYen, bankroll.balanceYen]);

  const betEntries = bankroll.history.filter((h) => h.kind === "bet");
  const diffFromInitial = bankroll.balanceYen - bankroll.initialBalanceYen;

  function applyInitial(value: number) {
    setErr("");
    try {
      const next = updateBankrollInitial(bankroll, value);
      onUpdateBankroll(next);
      setMsg(`初期残金を${yen(next.initialBalanceYen)}に設定しました`);
    } catch (e) { setErr(errorText(e)); setMsg(""); }
  }

  function submitInitial() {
    const parsed = parseChallengeBalanceInput(initialInput);
    if (parsed === null) { setErr("初期残金は0円以上の100円単位で入力してください"); setMsg(""); return; }
    applyInitial(parsed);
  }

  function submitBalance() {
    const parsed = parseChallengeBalanceInput(balanceInput);
    if (parsed === null) { setErr("現在残金は0円以上の100円単位で入力してください"); setMsg(""); return; }
    setErr("");
    try {
      const next = setBankrollBalance(bankroll, parsed);
      onUpdateBankroll(next);
      setMsg(`現在残金を${yen(next.balanceYen)}に変更しました`);
    } catch (e) { setErr(errorText(e)); setMsg(""); }
  }

  function handleReset() {
    const targetInitial = parseChallengeBalanceInput(initialInput) ?? bankroll.initialBalanceYen;
    setErr("");
    const next = resetBankroll(bankroll, targetInitial);
    onUpdateBankroll(next);
    setMsg(`初期残金${yen(next.balanceYen)}でリセットしました`);
  }

  return <section className="ch-card ch-bankroll" aria-labelledby="ch-bankroll-title">
    <div className="ch-card-head">
      <h2 id="ch-bankroll-title">仮想残金 <small className="ch-virtual-badge">練習・実購入なし</small></h2>
      <div className="ch-bulk">
        <button type="button" aria-expanded={openHistory} onClick={() => setOpenHistory((v) => !v)}>
          {openHistory ? "推移を閉じる" : "推移"}
        </button>
        <button type="button" aria-expanded={openConfig} onClick={() => setOpenConfig((v) => !v)}>
          {openConfig ? "設定を閉じる" : "残金設定"}
        </button>
      </div>
    </div>
    <div className="ch-bankroll-summary">
      <div className="ch-bankroll-main">
        <span className="ch-label">現在の残金</span>
        <strong>{yen(bankroll.balanceYen)}</strong>
      </div>
      <div className="ch-bankroll-meta">
        <span>初期 {yen(bankroll.initialBalanceYen)}</span>
        <span className={diffFromInitial > 0 ? "is-plus" : diffFromInitial < 0 ? "is-minus" : ""}>
          初期比 {signedYen(diffFromInitial)}
        </span>
        <span>挑戦 {betEntries.length}R</span>
      </div>
    </div>
    <BalanceChart history={bankroll.history} initialBalanceYen={bankroll.initialBalanceYen} />
    {openConfig && <div className="ch-bankroll-config">
      <div className="ch-bankroll-row">
        <label htmlFor="ch-initial-input">初期残金（100円単位）</label>
        <div className="ch-bankroll-controls">
          <input id="ch-initial-input" type="number" inputMode="numeric" min={0} step={100}
            value={initialInput} onChange={(e) => setInitialInput(e.target.value)} />
          <button type="button" className="ch-mini-btn" onClick={submitInitial}>保存</button>
        </div>
        <div className="ch-presets">
          {PRESET_BALANCES.map((amt) => (
            <button key={amt} type="button" onClick={() => { setInitialInput(String(amt)); applyInitial(amt); }}>
              {amt.toLocaleString("ja-JP")}円
            </button>
          ))}
        </div>
      </div>
      <div className="ch-bankroll-row">
        <label htmlFor="ch-balance-input">現在残金を変更</label>
        <div className="ch-bankroll-controls">
          <input id="ch-balance-input" type="number" inputMode="numeric" min={0} step={100}
            value={balanceInput} onChange={(e) => setBalanceInput(e.target.value)} />
          <button type="button" className="ch-mini-btn" onClick={submitBalance}>変更</button>
        </div>
      </div>
      <div className="ch-bankroll-actions">
        <button type="button" className="ch-reset-btn" onClick={handleReset}>初期残金でリセット（推移も初期化）</button>
      </div>
      {err && <p className="ch-error" role="alert">{err}</p>}
      {msg && <p className="ch-ok" role="status">{msg}</p>}
    </div>}
    {openHistory && <div className="ch-ledger-wrap">
      <h3>直近の残金推移</h3>
      <LedgerList history={bankroll.history} limit={20} />
    </div>}
  </section>;
}

function Setup({ meta, settings, bankroll, onChange, onUpdateBankroll, onStart, starting, error }: {
  meta: ChallengeMeta;
  settings: Settings;
  bankroll: ChallengeBankrollState;
  onChange: (next: Settings) => void;
  onUpdateBankroll: (next: ChallengeBankrollState) => void;
  onStart: (range: { from: string; to: string }) => void;
  starting: boolean;
  error: string;
}) {
  const months = meta.minDate && meta.maxDate ? monthsBetween(meta.minDate, meta.maxDate) : [];
  const from = months.includes(settings.from) ? settings.from : months[0] ?? "";
  const to = months.includes(settings.to) ? settings.to : months.at(-1) ?? "";
  const range = challengeRange(settings.period, meta, { from, to });
  const counts = countChallengeRaces(meta, range);
  const total = settings.venues.reduce((sum, code) => sum + (counts[code] ?? 0), 0);
  const noBalance = bankroll.balanceYen < CHALLENGE_STAKE_YEN;
  const toggle = (code: string) => onChange({
    ...settings, venues: ALL_CODES.filter((item) => item === code ? !settings.venues.includes(item) : settings.venues.includes(item)),
  });
  return <div className="ch-setup">
    <div className="ch-title">
      <h1>舟券チャレンジ</h1>
      <p>過去のレースに仮想残金で挑戦。三連単のみ・点数上限なし・残金内で自由配分（実購入なし）。</p>
    </div>
    <BankrollCard bankroll={bankroll} onUpdateBankroll={onUpdateBankroll} />
    <section className="ch-card" aria-labelledby="ch-venues">
      <div className="ch-card-head">
        <h2 id="ch-venues">レース場 <small>{settings.venues.length === ALL_CODES.length ? "すべて" : `${settings.venues.length}場`}</small></h2>
        <div className="ch-bulk">
          <button type="button" disabled={settings.venues.length === ALL_CODES.length} onClick={() => onChange({ ...settings, venues: ALL_CODES })}>全選択</button>
          <button type="button" disabled={!settings.venues.length} onClick={() => onChange({ ...settings, venues: [] })}>全解除</button>
        </div>
      </div>
      <div className="ch-venues">{BOAT_VENUES.map(([code, name]) => {
        const count = counts[code] ?? 0;
        return <button key={code} type="button" className="ch-venue" aria-pressed={settings.venues.includes(code)}
          onClick={() => toggle(code)}>
          <strong>{name}</strong><small>{count ? `${count}R` : "なし"}</small>
        </button>;
      })}</div>
    </section>
    <section className="ch-card" aria-labelledby="ch-period">
      <div className="ch-card-head">
        <h2 id="ch-period">対象期間</h2>
        {range && settings.period !== "custom" && <span className="ch-range">{range.from.replaceAll("-", "/")}〜{range.to.replaceAll("-", "/")}</span>}
      </div>
      <div className="ch-segment" role="group" aria-label="対象期間">{PERIODS.map(([key, label]) => (
        <button key={key} type="button" aria-pressed={settings.period === key} onClick={() => onChange({ ...settings, period: key, from, to })}>{label}</button>
      ))}</div>
      {settings.period === "custom" && <div className="ch-months">
        <select aria-label="開始月" value={from} onChange={(e) => onChange({ ...settings, from: e.target.value, to })}>
          {months.map((m) => <option key={m} value={m}>{monthLabel(m)}</option>)}
        </select>
        <span>から</span>
        <select aria-label="終了月" value={to} onChange={(e) => onChange({ ...settings, from, to: e.target.value })}>
          {months.map((m) => <option key={m} value={m}>{monthLabel(m)}</option>)}
        </select>
        <span>まで</span>
      </div>}
    </section>
    {error && <p className="ch-error" role="alert">{error}</p>}
    <button type="button" className="ch-cta ch-start" disabled={!total || !range || starting || noBalance} onClick={() => { if (range) onStart(range); }}>
      <strong>{starting ? "出題中…" : "スタート"}</strong>
      <span aria-live="polite">{noBalance ? "残金が100円未満です。残金設定で増やすかリセットしてください"
        : !meta.maxDate ? "出題できるレースがまだありません" : !settings.venues.length ? "レース場を選んでください"
          : total ? `${total.toLocaleString("ja-JP")}レースから1問（残金 ${yen(bankroll.balanceYen)}）` : "この条件のレースはありません"}</span>
    </button>
  </div>;
}

function RaceTitle({ race, balanceYen }: { race: PracticePreRaceInfo; balanceYen?: number }) {
  return <div className="ch-race-title">
    <p>{longDate(race.date)}{race.cutoff && ` ・ 締切 ${cutoffTime(race.cutoff)}`}</p>
    <div className="ch-race-heading">
      <h1 tabIndex={-1}>{race.venueName} {race.raceNumber}R</h1>
      {typeof balanceYen === "number" && <span className="ch-balance-pill">仮想残金 <b>{yen(balanceYen)}</b></span>}
    </div>
  </div>;
}

function Entries({ race }: { race: PracticePreRaceInfo }) {
  return <section className="ch-card" aria-labelledby="ch-entries">
    <div className="ch-card-head"><h2 id="ch-entries">出走表</h2></div>
    <table className="ch-entries">
      <thead><tr><th scope="col" colSpan={2}>選手</th><th scope="col">全国<br />勝率</th><th scope="col">当地<br />勝率</th>
        <th scope="col">モーター<br />2連率</th><th scope="col">平均<br />ST</th></tr></thead>
      <tbody>{race.entries.map((entry) => <tr key={entry.boat}>
        <td><Boat n={entry.boat} /></td>
        <th scope="row">
          <span className="ch-name">{entry.name}</span>
          <span className="ch-sub"><b className={`ch-grade ${entry.grade}`}>{entry.grade}</b>
            {!!entry.flyingCount && <b className="ch-f">F{entry.flyingCount}</b>}</span>
        </th>
        <td>{stat(entry.nationalWinRate)}</td>
        <td>{stat(entry.localWinRate)}</td>
        <td>{entry.motor2Rate === null ? "—" : `${entry.motor2Rate.toFixed(1)}%`}</td>
        <td>{stat(entry.avgSt)}</td>
      </tr>)}</tbody>
    </table>
  </section>;
}

/** 右端のスタート線に対する展示STの位置。線を越えた艇がフライング。 */
const slitLeft = (seconds: number) => 82 - Math.max(-0.12, Math.min(0.4, seconds)) * 150;

function StartExhibition({ race }: { race: PracticePreRaceInfo }) {
  const entries = [...race.exhibition.entries].sort((a, b) => a.course! - b.course!);
  const w = race.exhibition.weather;
  const best = Math.min(...entries.map((e) => e.time ?? Infinity));
  const weather = w ? [
    w.weather, w.windSpeedM === null ? null : w.windSpeedM === 0 ? "無風" : `${WIND[w.windDirection ?? 0] ?? ""}風 ${w.windSpeedM}m`,
    w.waveCm === null ? null : `波 ${w.waveCm}cm`,
  ].filter(Boolean) : [];
  return <section className="ch-card" aria-labelledby="ch-start-ex">
    <div className="ch-card-head"><h2 id="ch-start-ex">スタート展示</h2><span className="ch-range">{weather.join(" ・ ")}</span></div>
    <div className="ch-slit-head" aria-hidden="true"><span>コース</span><span>スタート線</span><span>ST</span><span>タイム</span></div>
    <ol className="ch-slit">{entries.map((entry) => {
      const seconds = startSeconds(entry.st);
      return <li key={entry.boat} className={entry.flying ? "is-flying" : ""}>
        <span className="ch-course"><span className="ch-sr">{entry.boat}号艇 </span>{entry.course}<span className="ch-sr">コース</span></span>
        <span className="ch-lane" aria-hidden="true">
          <span className="ch-mark" style={{ left: `${slitLeft(seconds ?? 0.4)}%` }}><Boat n={entry.boat} size="sm" /></span>
        </span>
        <span className="ch-st">{entry.st}</span>
        <span className={entry.time !== null && entry.time === best ? "ch-time is-best" : "ch-time"}>{stat(entry.time)}</span>
      </li>;
    })}</ol>
  </section>;
}

function OddsPanel({ data, ranked, selectedCombos, onToggle, onRetry }: {
  data: ChallengeOdds | null;
  ranked: RankedOdds[];
  selectedCombos: Set<string>;
  onToggle: (combination: string) => void;
  onRetry: () => void;
}) {
  const [tab, setTab] = useState(0);
  const shown = tab === 0 ? ranked.slice(0, 20) : ranked.filter((r) => r.combination.startsWith(`${tab}-`));
  return <section className="ch-card" aria-labelledby="ch-odds">
    <div className="ch-card-head">
      <h2 id="ch-odds">3連単オッズ <small>タップで追加・解除</small></h2>
      <span className="ch-range">{data?.phase === "closing" ? "締切時" : data?.phase === "pre-cutoff" ? "締切直前" : ""}</span>
    </div>
    {!data ? <p className="ch-note" role="status">オッズを読み込み中…</p>
      : data.phase === "unavailable" ? <div className="ch-note" role="status">
        <p>オッズを取得できませんでした。オッズなしでも下の選択から追加できます。</p>
        <button type="button" onClick={onRetry}>もう一度取得</button>
      </div> : <>
        <div className="ch-odds-tabs" role="group" aria-label="オッズの並び">
          <button type="button" aria-pressed={tab === 0} onClick={() => setTab(0)}>人気順</button>
          {BOATS.map((n) => <button key={n} type="button" aria-pressed={tab === n} aria-label={`1着が${n}号艇`} onClick={() => setTab(n)}>
            <Boat n={n} size="sm" /></button>)}
        </div>
        <div className="ch-odds">{shown.map((row) => (
          <button key={row.combination} type="button" aria-pressed={selectedCombos.has(row.combination)} onClick={() => onToggle(row.combination)}>
            <small>{row.rank}<span>番人気</span></small><b>{row.combination}</b><strong>{odds(row.odds)}</strong>
          </button>
        ))}</div>
      </>}
  </section>;
}

function Play({ race, token, bankroll, onAnswer, onQuit, onLoaded }: {
  race: PracticePreRaceInfo;
  token: string;
  bankroll: ChallengeBankrollState;
  onAnswer: (snapshot: AnswerSnapshot) => void;
  onQuit: () => void;
  onLoaded: () => void;
}) {
  const [data, setData] = useState<ChallengeOdds | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [pick, setPick] = useState<Pick3>([null, null, null]);
  const [bets, setBets] = useState<ChallengeBetItem[]>([]);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const slipRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    setData(null);
    request<ChallengeOdds>(`/challenge/odds?raceId=${race.raceId}`, token, { signal: controller.signal })
      .then(setData)
      .catch(() => { if (!controller.signal.aborted) setData({ phase: "unavailable", prices: {} }); });
    return () => controller.abort();
  }, [race.raceId, token, attempt]);
  // この問題のオッズを待ち終えてから、次の問題の先読みを始める
  const loaded = useRef(onLoaded);
  loaded.current = onLoaded;
  useEffect(() => { if (data) loaded.current(); }, [data]);

  const ranked = useMemo(() => rankOdds(data?.prices ?? {}), [data]);
  const rankedByCombo = useMemo(() => {
    const map = new Map<string, RankedOdds>();
    for (const row of ranked) map.set(row.combination, row);
    return map;
  }, [ranked]);
  const selectedCombos = useMemo(() => new Set(bets.map((b) => b.combination)), [bets]);
  const summary = useMemo(() => summarizeChallengeBets(bets, bankroll.balanceYen), [bets, bankroll.balanceYen]);

  const complete = pick.every((n) => n !== null);
  const picked = complete ? pick.join("-") : "";
  const currentPickOdds = picked ? rankedByCombo.get(picked) : undefined;
  const pickAlreadyAdded = picked ? selectedCombos.has(picked) : false;

  function choose(place: number, boat: number) {
    setPick((prev) => prev.map((n, i) => i === place ? (n === boat ? null : boat) : n === boat ? null : n));
  }
  function addPicked() {
    if (!picked) return;
    setBets((prev) => addChallengeBet(prev, picked, CHALLENGE_STAKE_YEN));
    setError("");
  }
  function toggleFromOdds(combination: string) {
    setBets((prev) => toggleChallengeBet(prev, combination, CHALLENGE_STAKE_YEN));
    setError("");
  }
  function setAmount(combination: string, nextAmount: number) {
    setBets((prev) => updateChallengeBetAmount(prev, combination, nextAmount));
    setError("");
  }
  async function answer() {
    if (!summary.canSubmit) return;
    setChecking(true); setError("");
    const balanceBefore = bankroll.balanceYen;
    try {
      const result = await request<PracticeCheckResult>("/check", token, {
        body: {
          raceId: race.raceId,
          predictor: CHALLENGE_PREDICTOR,
          savedOnly: true,
          bets: bets.map((b) => ({ ticketType: "trifecta", combination: b.combination, amountYen: b.amountYen })),
        },
      });
      const balanceAfterPurchase = balanceBefore - result.summary.totalStakeYen;
      const balanceAfter = balanceAfterPurchase + result.summary.totalPayoutYen;
      onAnswer({
        result,
        bets,
        oddsMap: data?.prices ?? {},
        balanceBefore,
        balanceAfterPurchase,
        balanceAfter,
      });
    } catch (err) {
      setError(errorText(err));
      setChecking(false);
    }
  }

  return <div className="ch-play">
    <div className="ch-top"><RaceTitle race={race} balanceYen={bankroll.balanceYen} /><button type="button" className="ch-quit" onClick={onQuit}>やめる</button></div>
    <div className="ch-columns">
      <div className="ch-column"><Entries race={race} /><StartExhibition race={race} /></div>
      <div className="ch-column">
        <OddsPanel data={data} ranked={ranked} selectedCombos={selectedCombos} onRetry={() => setAttempt((n) => n + 1)}
          onToggle={toggleFromOdds} />
        <section className="ch-card" aria-labelledby="ch-pick">
          <div className="ch-card-head"><h2 id="ch-pick">3連単を組番で追加</h2>
            <button type="button" className="ch-clear" disabled={pick.every((n) => n === null)} onClick={() => setPick([null, null, null])}>クリア</button></div>
          <div className="ch-picker">{PLACES.map((label, place) => <div key={label} role="group" aria-label={label}>
            <span>{label}</span>
            {BOATS.map((n) => <button key={n} type="button" className={`practice-boat boat-${n}`} aria-label={`${label} ${n}号艇`}
              aria-pressed={pick[place] === n} data-used={pick[place] !== n && pick.includes(n) ? "" : undefined}
              onClick={() => choose(place, n)}>{n}</button>)}
          </div>)}</div>
          <div className="ch-pick-add">
            <span className="ch-pick-preview">
              {picked ? <><Combination value={picked} size="sm" />
                {currentPickOdds ? <small>{odds(currentPickOdds.odds)}倍（{currentPickOdds.rank}番人気）</small> : <small>オッズ—</small>}</>
                : <small>1着〜3着を選ぶと買い目に追加できます</small>}
            </span>
            <button type="button" className="ch-add-btn" disabled={!complete || pickAlreadyAdded} onClick={addPicked}>
              {pickAlreadyAdded ? "追加済み" : "買い目に追加"}
            </button>
          </div>
        </section>
        <section className="ch-card ch-slip-card" aria-labelledby="ch-slip-title" ref={slipRef}>
          <div className="ch-card-head">
            <h2 id="ch-slip-title">買い目 <small>{summary.betCount}点（三連単・上限なし）</small></h2>
            <button type="button" className="ch-clear" disabled={!bets.length} onClick={() => setBets([])}>全削除</button>
          </div>
          {!bets.length ? <p className="ch-note">上のオッズ一覧または組番選択から買い目を追加してください。</p>
            : <ul className="ch-bet-list">
              {bets.map((bet) => {
                const rowOdds = rankedByCombo.get(bet.combination);
                const est = estimateChallengePayout(bet.amountYen, rowOdds?.odds);
                const invalidAmt = !Number.isSafeInteger(bet.amountYen) || bet.amountYen < 100 || bet.amountYen > 1_000_000 || bet.amountYen % 100 !== 0;
                return <li key={bet.combination} className={invalidAmt ? "is-invalid" : ""}>
                  <div className="ch-bet-head">
                    <Combination value={bet.combination} size="sm" />
                    <span className="ch-bet-odds">
                      {rowOdds ? <><strong>{odds(rowOdds.odds)}倍</strong><small>{rowOdds.rank}人気</small></> : <small>オッズ—</small>}
                    </span>
                    <button type="button" className="ch-remove-btn" aria-label={`${bet.combination}を削除`}
                      onClick={() => setBets((prev) => removeChallengeBet(prev, bet.combination))}>削除</button>
                  </div>
                  <div className="ch-bet-amt">
                    <button type="button" className="ch-step-btn" aria-label={`${bet.combination}を100円減らす`}
                      disabled={bet.amountYen <= 100} onClick={() => setAmount(bet.combination, Math.max(100, bet.amountYen - 100))}>-100</button>
                    <input type="number" inputMode="numeric" min={100} max={1_000_000} step={100}
                      aria-label={`${bet.combination}の金額（円）`}
                      value={Number.isFinite(bet.amountYen) ? bet.amountYen : ""}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        setAmount(bet.combination, Number.isFinite(val) ? Math.trunc(val) : 0);
                      }} />
                    <button type="button" className="ch-step-btn" aria-label={`${bet.combination}を100円増やす`}
                      onClick={() => setAmount(bet.combination, bet.amountYen + 100)}>+100</button>
                    <button type="button" className="ch-step-btn" onClick={() => setAmount(bet.combination, bet.amountYen + 500)}>+500</button>
                    <span className="ch-bet-est">{est !== null ? `払戻目安 ${yen(est)}` : "目安 —"}</span>
                  </div>
                </li>;
              })}
            </ul>}
          <div className="ch-slip-totals">
            <span>合計投資 <b>{yen(summary.totalStakeYen)}</b></span>
            <span className={summary.remainingAfterStakeYen < 0 ? "is-minus" : ""}>
              購入後残金 <b>{yen(summary.remainingAfterStakeYen)}</b>
            </span>
          </div>
          {summary.error && <p className="ch-error" role="alert">{summary.error}</p>}
        </section>
      </div>
    </div>
    <div className="ch-bar">
      <div className="ch-bar-inner">
        {(error || summary.error) && <p className="ch-error" role="alert">{error || summary.error}</p>}
        <button type="button" className="ch-slip" aria-label={`買い目${summary.betCount}点 合計${yen(summary.totalStakeYen)}。一覧へ移動`}
          onClick={() => slipRef.current?.scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" })}>
          <span className="ch-slip-summary">
            <strong>{summary.betCount}点 ・ {yen(summary.totalStakeYen)}</strong>
            <small className={summary.remainingAfterStakeYen < 0 ? "is-minus" : ""}>
              購入後 {yen(summary.remainingAfterStakeYen)}（残 {yen(bankroll.balanceYen)}）
            </small>
          </span>
        </button>
        <button type="button" className="ch-cta" disabled={!summary.canSubmit || checking} onClick={() => { void answer(); }}>
          {checking ? "確認中…" : "購入して答え合わせ"}
        </button>
      </div>
    </div>
  </div>;
}

function Result({ race, snapshot, bankroll, onHome, onNext, loading, error }: {
  race: PracticePreRaceInfo;
  snapshot: AnswerSnapshot;
  bankroll: ChallengeBankrollState;
  onHome: () => void;
  onNext: () => void;
  loading: boolean;
  error: string;
}) {
  const { result, oddsMap, balanceBefore, balanceAfterPurchase, balanceAfter } = snapshot;
  const official = result.officialResult;
  const outcome = result.summary.hitCount > 0 ? "hit"
    : result.summary.refundCount === result.summary.betCount && result.summary.betCount > 0 ? "refund" : "miss";
  const courses = new Map(official.courses.map((c) => [c.boat, c]));
  const finishes = [...official.finishes].sort((a, b) => (Number(a.position) || 9) - (Number(b.position) || 9));
  const net = result.summary.totalNetYen;
  const noBalance = bankroll.balanceYen < CHALLENGE_STAKE_YEN;

  return <div className="ch-result">
    <div className={`ch-verdict is-${outcome}`} role="status">
      <p>{longDate(race.date)} {race.venueName} {race.raceNumber}R</p>
      <h1 tabIndex={-1}>{outcome === "hit" ? "当たり！" : outcome === "refund" ? "返還" : "ハズレ"}</h1>
      <p>投資 {yen(result.summary.totalStakeYen)} → 払戻 {yen(result.summary.totalPayoutYen)}（{signedYen(net)}）</p>
    </div>
    <div className="ch-columns">
      <div className="ch-column">
        <section className="ch-card" aria-label="仮想残金の変動">
          <div className="ch-card-head"><h2>仮想残金の変動</h2><span className="ch-range">練習・実購入なし</span></div>
          <div className="ch-flow">
            <div><small>購入前</small><strong>{yen(balanceBefore)}</strong></div>
            <span aria-hidden="true">→</span>
            <div><small>購入後 (-{yen(result.summary.totalStakeYen)})</small><strong>{yen(balanceAfterPurchase)}</strong></div>
            <span aria-hidden="true">→</span>
            <div className={net > 0 ? "is-plus" : net < 0 ? "is-minus" : ""}>
              <small>払戻後 (+{yen(result.summary.totalPayoutYen)})</small><strong>{yen(balanceAfter)}</strong>
            </div>
          </div>
          <BalanceChart history={bankroll.history} initialBalanceYen={bankroll.initialBalanceYen} />
        </section>
        <section className="ch-card" aria-label="結果と払戻">
          {official.winningCombinations.trifecta.filter((c) => official.payouts.trifecta?.[c]).map((combination) => <div key={combination} className="ch-answer">
            <span>結果</span><Combination value={combination} size="lg" />
            <span className="ch-pay"><strong>{yen(official.payouts.trifecta![combination])}</strong>
              {official.popularity.trifecta?.[combination] && <small>{official.popularity.trifecta[combination]}番人気</small>}</span>
          </div>)}
          <div className="ch-result-bets">
            <table className="ch-entries ch-bets-table">
              <thead><tr><th scope="col">買い目</th><th scope="col">オッズ</th><th scope="col">金額</th><th scope="col">結果</th><th scope="col">払戻</th></tr></thead>
              <tbody>{result.betResults.map((b) => {
                const o = oddsMap[b.combination];
                const statusLabel = b.status === "hit" ? "的中" : b.status === "refund" ? "返還" : b.status === "payout_unavailable" ? "的中(額不明)" : "ハズレ";
                return <tr key={b.combination} className={`is-${b.status}`}>
                  <th scope="row"><Combination value={b.combination} size="sm" /></th>
                  <td>{typeof o === "number" ? `${odds(o)}倍` : "—"}</td>
                  <td>{yen(b.amountYen)}</td>
                  <td>{statusLabel}</td>
                  <td>{yen(b.payoutYen)}</td>
                </tr>;
              })}</tbody>
            </table>
          </div>
        </section>
        {error && <p className="ch-error" role="alert">{error}</p>}
        <div className="ch-result-actions">
          <button type="button" className="ch-cta" onClick={onHome}>最初の画面に戻る</button>
          <button type="button" className="ch-ghost" disabled={loading || noBalance} onClick={onNext}>
            {noBalance ? "残金不足（最初の画面で設定）" : loading ? "出題中…" : "同じ条件でもう1問"}
          </button>
        </div>
      </div>
      <section className="ch-card" aria-labelledby="ch-finish">
        <div className="ch-card-head"><h2 id="ch-finish">着順</h2>{official.kimarite && <span className="ch-range">決まり手 {official.kimarite}</span>}</div>
        <table className="ch-entries ch-finish">
          <thead><tr><th scope="col">着</th><th scope="col" colSpan={2}>選手</th><th scope="col">進入</th><th scope="col">ST</th></tr></thead>
          <tbody>{finishes.map((f) => <tr key={f.boat}>
            <td><b>{f.position}</b></td><td><Boat n={f.boat} /></td>
            <th scope="row"><span className="ch-name">{race.entries[f.boat - 1].name}</span></th>
            <td>{courses.get(f.boat)?.course ?? "—"}</td>
            <td className={courses.get(f.boat)?.flying ? "practice-flying" : ""}>{courses.get(f.boat)?.st || "—"}</td>
          </tr>)}</tbody>
        </table>
      </section>
    </div>
  </div>;
}

export function BoatChallenge({ token }: { token: string }) {
  const [meta, setMeta] = useState<ChallengeMeta | null>(null);
  const [settings, setSettings] = useState(loadSettings);
  const [bankroll, setBankroll] = useState<ChallengeBankrollState>(loadBankrollFromStorage);
  const [range, setRange] = useState<{ from: string; to: string } | null>(null);
  const [race, setRace] = useState<PracticePreRaceInfo | null>(null);
  const [answer, setAnswer] = useState<AnswerSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const seen = useRef<string[]>([]);
  const upcoming = useRef<{ key: string; race: Promise<PracticePreRaceInfo | null> } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const screen = answer ? "result" : race ? "play" : "setup";

  const loadMeta = useCallback(() => {
    setError("");
    request<ChallengeMeta>("/challenge/meta", token).then(setMeta).catch((err) => setError(errorText(err)));
  }, [token]);
  useEffect(loadMeta, [loadMeta]);
  // 画面が切り替わったら先頭から読めるようにする
  const mounted = useRef(false);
  useEffect(() => {
    if (!mounted.current) { mounted.current = true; return; }
    window.scrollTo(0, 0);
    root.current?.querySelector<HTMLElement>("h1[tabindex]")?.focus({ preventScroll: true });
  }, [screen, race?.raceId]);

  function change(next: Settings) {
    setSettings(next); setError("");
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(next)); } catch { /* 保存できなくても遊べる */ }
  }
  function updateBankroll(next: ChallengeBankrollState) {
    setBankroll(next);
    saveBankrollToStorage(next);
  }
  const conditions = (target: { from: string; to: string }) => ({ ...target, venues: settings.venues.join(",") });
  async function draw(target: { from: string; to: string }) {
    const query = new URLSearchParams({ ...conditions(target), exclude: seen.current.join(",") });
    return (await request<{ race: PracticePreRaceInfo }>(`/challenge?${query}`, token)).race;
  }
  /** 公式サイトの応答は約9秒かかるため、次の1問とそのオッズだけ先に用意する。 */
  function prepare(target: { from: string; to: string }) {
    const key = JSON.stringify(conditions(target));
    if (upcoming.current?.key === key) return;
    const next = draw(target).catch(() => null);
    upcoming.current = { key, race: next };
    void next.then((found) => found && request(`/challenge/odds?raceId=${found.raceId}`, token)).catch(() => { /* 表示時に取り直す */ });
  }
  async function start(target: { from: string; to: string }) {
    setLoading(true); setError("");
    const ready = upcoming.current;
    upcoming.current = null;
    try {
      const next = (ready?.key === JSON.stringify(conditions(target)) ? await ready.race : null) ?? await draw(target);
      seen.current = [...seen.current.filter((id) => id !== next.raceId), next.raceId].slice(-50);
      setRange(target); setAnswer(null); setRace(next);
    } catch (err) { setError(errorText(err)); }
    finally { setLoading(false); }
  }
  function handleAnswer(snapshot: AnswerSnapshot) {
    if (!race) return;
    const { nextState, balanceAfterPurchase } = applyChallengeBetSettlement(bankroll, {
      raceId: race.raceId,
      date: race.date,
      label: `${race.venueName} ${race.raceNumber}R`,
      betCount: snapshot.result.summary.betCount,
      hitCount: snapshot.result.summary.hitCount,
      refundCount: snapshot.result.summary.refundCount,
      stakeYen: snapshot.result.summary.totalStakeYen,
      payoutYen: snapshot.result.summary.totalPayoutYen,
      at: snapshot.result.checkedAt,
    });
    updateBankroll(nextState);
    setAnswer({
      ...snapshot,
      balanceBefore: bankroll.balanceYen,
      balanceAfterPurchase,
      balanceAfter: nextState.balanceYen,
    });
  }
  function home() { setRace(null); setAnswer(null); setError(""); }

  return <div className="ch" ref={root}>
    {race && answer ? <Result race={race} snapshot={answer} bankroll={bankroll} onHome={home} loading={loading} error={error} onNext={() => { if (range) void start(range); }} />
      : race ? <Play key={race.raceId} race={race} token={token} bankroll={bankroll} onQuit={home} onLoaded={() => { if (range) prepare(range); }} onAnswer={handleAnswer} />
        : meta ? <Setup meta={meta} settings={settings} bankroll={bankroll} onChange={change} onUpdateBankroll={updateBankroll} onStart={(target) => { void start(target); }} starting={loading} error={error} />
          : error ? <div className="ch-card"><p className="ch-error" role="alert">{error}</p><button type="button" className="ch-ghost" onClick={loadMeta}>もう一度読み込む</button></div>
            : <p className="ch-note" role="status">過去のレースを読み込み中…</p>}
  </div>;
}
