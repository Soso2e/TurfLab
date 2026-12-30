import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PracticeCheckResult, PracticePreRaceInfo } from "../../../packages/shared/src/boatrace-practice";
import {
  BOAT_VENUES, CHALLENGE_PREDICTOR, CHALLENGE_STAKE_YEN, challengeRange, countChallengeRaces, monthsBetween, rankOdds,
  startSeconds, type ChallengeMeta, type ChallengeOdds, type ChallengePeriod, type RankedOdds,
} from "../../../packages/shared/src/boatrace-challenge";
import "./boat-challenge.css";

const BOATS = [1, 2, 3, 4, 5, 6];
const PLACES = ["1着", "2着", "3着"];
const ALL_CODES = BOAT_VENUES.map(([code]) => code as string);
const SETTINGS_KEY = "turflab-boat-challenge";
const PERIODS: [ChallengePeriod, string][] = [["1m", "直近1か月"], ["3m", "直近3か月"], ["all", "全期間"], ["custom", "月を指定"]];
const WIND = ["", "北", "北北東", "北東", "東北東", "東", "東南東", "南東", "南南東", "南", "南南西", "南西", "西南西", "西", "西北西", "北西", "北北西"];

interface Settings { venues: string[]; period: ChallengePeriod; from: string; to: string }
type Pick3 = (number | null)[];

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
const odds = (value: number) => value.toLocaleString("ja-JP", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const stat = (value: number | null, digits = 2) => value === null ? "—" : value.toFixed(digits);
const longDate = (date: string) => {
  const [y, m, d] = date.split("-").map(Number);
  return `${y}年${m}月${d}日(${"日月火水木金土"[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]})`;
};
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

function Setup({ meta, settings, onChange, onStart, starting, error }: {
  meta: ChallengeMeta;
  settings: Settings;
  onChange: (next: Settings) => void;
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
  const toggle = (code: string) => onChange({
    ...settings, venues: ALL_CODES.filter((item) => item === code ? !settings.venues.includes(item) : settings.venues.includes(item)),
  });
  return <div className="ch-setup">
    <div className="ch-title">
      <h1>舟券チャレンジ</h1>
      <p>過去のレースを1つ出題。3連単1点で当てにいこう。</p>
    </div>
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
    <button type="button" className="ch-cta ch-start" disabled={!total || !range || starting} onClick={() => { if (range) onStart(range); }}>
      <strong>{starting ? "出題中…" : "スタート"}</strong>
      <span aria-live="polite">{!meta.maxDate ? "出題できるレースがまだありません" : !settings.venues.length ? "レース場を選んでください"
        : total ? `${total.toLocaleString("ja-JP")}レースから1問` : "この条件のレースはありません"}</span>
    </button>
  </div>;
}

function RaceTitle({ race }: { race: PracticePreRaceInfo }) {
  return <div className="ch-race-title">
    <p>{longDate(race.date)}{race.cutoff && ` ・ 締切 ${cutoffTime(race.cutoff)}`}</p>
    <h1 tabIndex={-1}>{race.venueName} {race.raceNumber}R</h1>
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

function OddsPanel({ data, ranked, picked, onPick, onRetry }: {
  data: ChallengeOdds | null;
  ranked: RankedOdds[];
  picked: string;
  onPick: (combination: string) => void;
  onRetry: () => void;
}) {
  const [tab, setTab] = useState(0);
  const shown = tab === 0 ? ranked.slice(0, 20) : ranked.filter((r) => r.combination.startsWith(`${tab}-`));
  return <section className="ch-card" aria-labelledby="ch-odds">
    <div className="ch-card-head"><h2 id="ch-odds">3連単オッズ</h2>
      <span className="ch-range">{data?.phase === "closing" ? "締切時" : data?.phase === "pre-cutoff" ? "締切直前" : ""}</span></div>
    {!data ? <p className="ch-note" role="status">オッズを読み込み中…</p>
      : data.phase === "unavailable" ? <div className="ch-note" role="status">
        <p>オッズを取得できませんでした。オッズなしでも挑戦できます。</p>
        <button type="button" onClick={onRetry}>もう一度取得</button>
      </div> : <>
        <div className="ch-odds-tabs" role="group" aria-label="オッズの並び">
          <button type="button" aria-pressed={tab === 0} onClick={() => setTab(0)}>人気順</button>
          {BOATS.map((n) => <button key={n} type="button" aria-pressed={tab === n} aria-label={`1着が${n}号艇`} onClick={() => setTab(n)}>
            <Boat n={n} size="sm" /></button>)}
        </div>
        <div className="ch-odds">{shown.map((row) => (
          <button key={row.combination} type="button" aria-pressed={row.combination === picked} onClick={() => onPick(row.combination)}>
            <small>{row.rank}<span>番人気</span></small><b>{row.combination}</b><strong>{odds(row.odds)}</strong>
          </button>
        ))}</div>
      </>}
  </section>;
}

function Play({ race, token, onAnswer, onQuit, onLoaded }: {
  race: PracticePreRaceInfo;
  token: string;
  onAnswer: (result: PracticeCheckResult, picked: string) => void;
  onQuit: () => void;
  onLoaded: () => void;
}) {
  const [data, setData] = useState<ChallengeOdds | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [pick, setPick] = useState<Pick3>([null, null, null]);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const picker = useRef<HTMLElement>(null);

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
  const complete = pick.every((n) => n !== null);
  const picked = complete ? pick.join("-") : "";
  const current = ranked.find((row) => row.combination === picked);

  function choose(place: number, boat: number) {
    setPick((prev) => prev.map((n, i) => i === place ? (n === boat ? null : boat) : n === boat ? null : n));
  }
  async function answer() {
    setChecking(true); setError("");
    try {
      onAnswer(await request<PracticeCheckResult>("/check", token, { body: {
        raceId: race.raceId, predictor: CHALLENGE_PREDICTOR, savedOnly: true,
        bets: [{ ticketType: "trifecta", combination: picked, amountYen: CHALLENGE_STAKE_YEN }],
      } }), picked);
    } catch (err) { setError(errorText(err)); setChecking(false); }
  }

  return <div className="ch-play">
    <div className="ch-top"><RaceTitle race={race} /><button type="button" className="ch-quit" onClick={onQuit}>やめる</button></div>
    <div className="ch-columns">
      <div className="ch-column"><Entries race={race} /><StartExhibition race={race} /></div>
      <div className="ch-column">
        <OddsPanel data={data} ranked={ranked} picked={picked} onRetry={() => setAttempt((n) => n + 1)}
          onPick={(combination) => setPick(combination.split("-").map(Number))} />
        <section className="ch-card" aria-labelledby="ch-pick" ref={picker}>
          <div className="ch-card-head"><h2 id="ch-pick">3連単を1点選ぶ</h2>
            <button type="button" className="ch-clear" disabled={pick.every((n) => n === null)} onClick={() => setPick([null, null, null])}>クリア</button></div>
          <div className="ch-picker">{PLACES.map((label, place) => <div key={label} role="group" aria-label={label}>
            <span>{label}</span>
            {BOATS.map((n) => <button key={n} type="button" className={`practice-boat boat-${n}`} aria-label={`${label} ${n}号艇`}
              aria-pressed={pick[place] === n} data-used={pick[place] !== n && pick.includes(n) ? "" : undefined}
              onClick={() => choose(place, n)}>{n}</button>)}
          </div>)}</div>
        </section>
      </div>
    </div>
    <div className="ch-bar">
      <div className="ch-bar-inner">
        {error && <p className="ch-error" role="alert">{error}</p>}
        <button type="button" className="ch-slip" aria-label={picked ? `選択中 ${picked}。変更する` : "買い目を選ぶ"}
          onClick={() => picker.current?.scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" })}>
          <span className="ch-combo">{pick.map((n, i) => n === null ? <span key={i} className="ch-empty">{i + 1}着</span> : <Boat key={i} n={n} size="lg" />)}</span>
          {current && <span className="ch-slip-odds"><strong>{odds(current.odds)}倍</strong><small>{current.rank}番人気</small></span>}
        </button>
        <button type="button" className="ch-cta" disabled={!complete || checking} onClick={() => { void answer(); }}>
          {checking ? "確認中…" : "答え合わせ"}
        </button>
      </div>
    </div>
  </div>;
}

function Result({ race, result, picked, onHome, onNext, loading, error }: {
  race: PracticePreRaceInfo;
  result: PracticeCheckResult;
  picked: string;
  onHome: () => void;
  onNext: () => void;
  loading: boolean;
  error: string;
}) {
  const official = result.officialResult;
  const bet = result.betResults[0];
  const outcome = bet.status === "refund" ? "refund" : bet.isCombinationHit ? "hit" : "miss";
  const courses = new Map(official.courses.map((c) => [c.boat, c]));
  const finishes = [...official.finishes].sort((a, b) => (Number(a.position) || 9) - (Number(b.position) || 9));
  return <div className="ch-result">
    <div className={`ch-verdict is-${outcome}`} role="status">
      <p>{longDate(race.date)} {race.venueName} {race.raceNumber}R</p>
      <h1 tabIndex={-1}>{outcome === "hit" ? "当たり！" : outcome === "refund" ? "返還" : "ハズレ"}</h1>
      <p>{outcome === "hit" ? `100円が${yen(bet.payoutYen)}に` : outcome === "refund" ? "選んだ艇が返還の対象でした" : bet.diffSummary}</p>
    </div>
    <div className="ch-columns">
      <div className="ch-column">
      <section className="ch-card" aria-label="結果と払戻">
        {official.winningCombinations.trifecta.filter((c) => official.payouts.trifecta?.[c]).map((combination) => <div key={combination} className="ch-answer">
          <span>結果</span><Combination value={combination} size="lg" />
          <span className="ch-pay"><strong>{yen(official.payouts.trifecta![combination])}</strong>
            {official.popularity.trifecta?.[combination] && <small>{official.popularity.trifecta[combination]}番人気</small>}</span>
        </div>)}
        <div className="ch-answer"><span>予想</span><Combination value={picked} size="lg" /></div>
      </section>
        {error && <p className="ch-error" role="alert">{error}</p>}
        <div className="ch-result-actions">
          <button type="button" className="ch-cta" onClick={onHome}>最初の画面に戻る</button>
          <button type="button" className="ch-ghost" disabled={loading} onClick={onNext}>{loading ? "出題中…" : "同じ条件でもう1問"}</button>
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
  const [range, setRange] = useState<{ from: string; to: string } | null>(null);
  const [race, setRace] = useState<PracticePreRaceInfo | null>(null);
  const [answer, setAnswer] = useState<{ result: PracticeCheckResult; picked: string } | null>(null);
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
  function home() { setRace(null); setAnswer(null); setError(""); }

  return <div className="ch" ref={root}>
    {race && answer ? <Result race={race} {...answer} onHome={home} loading={loading} error={error} onNext={() => { if (range) void start(range); }} />
      : race ? <Play key={race.raceId} race={race} token={token} onQuit={home} onLoaded={() => { if (range) prepare(range); }} onAnswer={(result, picked) => setAnswer({ result, picked })} />
        : meta ? <Setup meta={meta} settings={settings} onChange={change} onStart={(target) => { void start(target); }} starting={loading} error={error} />
          : error ? <div className="ch-card"><p className="ch-error" role="alert">{error}</p><button type="button" className="ch-ghost" onClick={loadMeta}>もう一度読み込む</button></div>
            : <p className="ch-note" role="status">過去のレースを読み込み中…</p>}
  </div>;
}
