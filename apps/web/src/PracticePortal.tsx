import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  PRACTICE_TICKET_LABELS,
  PRACTICE_TICKET_TYPES,
  type PracticeCheckResult,
  type PracticePreRaceInfo,
  type PracticeStatsBucket,
  type PracticeStatsResponse,
  type PracticeTicketType,
} from "../../../packages/shared/src/boatrace-practice";
import type { Grade } from "../../../packages/shared/src/boatrace";
import { TurfLink } from "./SportNavigation";

interface PracticeMeta {
  totalOfficialRaces: number;
  minDate: string | null;
  maxDate: string | null;
  venues: { code: string; name: string; count: number }[];
}

interface BetDraft {
  id: string;
  ticketType: PracticeTicketType;
  combination: string;
  amountYen: string;
}

const WIND_LABELS: Record<number, string> = {
  1: "北", 2: "北北東", 3: "北東", 4: "東北東",
  5: "東", 6: "東南東", 7: "南東", 8: "南南東",
  9: "南", 10: "南南西", 11: "南西", 12: "西南西",
  13: "西", 14: "西北西", 15: "北西", 16: "北北西",
  17: "無風",
};

const fmtNum = (val: number | null, digits = 2) => (val === null ? "—" : val.toFixed(digits));
const fmtPct = (val: number | null) => (val === null ? "—" : `${val.toFixed(1)}%`);
const fmtYen = (val: number | null) => (val === null ? "—" : `${val.toLocaleString("ja-JP")}円`);
const fmtCutoff = (iso: string | null) => {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms + 9 * 3_600_000).toISOString().slice(11, 16) + " JST";
};

async function practiceApi<T>(path: string, token: string, method: "GET" | "POST" = "GET", body?: unknown): Promise<T> {
  const res = await fetch(`/api/boatrace/practice${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string } & T;
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

let draftSeq = 1;
const newDraft = (ticketType: PracticeTicketType = "trifecta"): BetDraft => ({
  id: `bet-${draftSeq++}`,
  ticketType,
  combination: "",
  amountYen: "100",
});

type Boat1GradeFilter = Grade | "B1以下" | "";

function StatsBucketTable({ title, buckets }: { title: string; buckets: PracticeStatsBucket[] }) {
  if (buckets.length === 0) return null;
  return (
    <div>
      <h3>{title}</h3>
      <div className="boat-md-table-wrap">
        <table className="boat-md-table">
          <thead>
            <tr>
              <th>区分</th>
              <th>n</th>
              <th>的中率</th>
              <th>回収率</th>
              <th>収支</th>
            </tr>
          </thead>
          <tbody>
            {buckets.map((b) => (
              <tr key={b.key}>
                <td>
                  {b.label}
                  {b.n > 0 && b.lowSample && <span className="practice-low-sample">参考(n&lt;10)</span>}
                </td>
                <td>{b.n}</td>
                <td>{b.hitRate === null ? "—" : `${(b.hitRate * 100).toFixed(1)}% (${b.hitCount}/${b.n})`}</td>
                <td>{b.roi === null ? "—" : `${(b.roi * 100).toFixed(1)}%`}</td>
                <td className={b.totalNetYen > 0 ? "practice-pos" : b.totalNetYen < 0 ? "practice-neg" : ""}>
                  {b.totalNetYen > 0 ? "+" : ""}{fmtYen(b.totalNetYen)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function PracticePortal({ token }: { token: string }) {
  const [meta, setMeta] = useState<PracticeMeta | null>(null);
  const [venue, setVenue] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [a1Count, setA1Count] = useState("");
  const [boat1Grade, setBoat1Grade] = useState<Boat1GradeFilter>("");
  const [singleFlying, setSingleFlying] = useState(false);
  const [nonStandardEntry, setNonStandardEntry] = useState(false);
  const [requireComplete, setRequireComplete] = useState(true);
  const [seenIds, setSeenIds] = useState<string[]>([]);

  const [predictor, setPredictor] = useState("soso");
  const [statsPredictor, setStatsPredictor] = useState("");
  const [stats, setStats] = useState<PracticeStatsResponse | null>(null);
  const [loadingStats, setLoadingStats] = useState(false);

  const [loadingRace, setLoadingRace] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const [race, setRace] = useState<PracticePreRaceInfo | null>(null);
  const [poolCount, setPoolCount] = useState<number | null>(null);
  const [bets, setBets] = useState<BetDraft[]>([newDraft("trifecta")]);
  const [checkResult, setCheckResult] = useState<PracticeCheckResult | null>(null);

  const fetchStats = useCallback(async (targetPredictor: string) => {
    setLoadingStats(true);
    try {
      const qs = targetPredictor.trim() ? `?predictor=${encodeURIComponent(targetPredictor.trim())}` : "";
      const res = await practiceApi<PracticeStatsResponse>(`/stats${qs}`, token);
      setStats(res);
    } catch {
      // ignore stats load error to keep main flow usable
    } finally {
      setLoadingStats(false);
    }
  }, [token]);

  useEffect(() => {
    let active = true;
    void practiceApi<PracticeMeta>("/meta", token)
      .then((m) => { if (active) setMeta(m); })
      .catch(() => {});
    return () => { active = false; };
  }, [token]);

  useEffect(() => {
    void fetchStats(statsPredictor);
  }, [fetchStats, statsPredictor]);

  async function fetchRandomRace() {
    setLoadingRace(true);
    setError("");
    try {
      const params = new URLSearchParams();
      if (venue) params.set("venue", venue);
      if (from) params.set("from", from);
      if (to) params.set("to", to);
      if (a1Count) params.set("a1Count", a1Count);
      if (boat1Grade) params.set("boat1Grade", boat1Grade);
      if (singleFlying) params.set("singleFlying", "true");
      if (nonStandardEntry) params.set("nonStandardEntry", "true");
      if (!requireComplete) params.set("requireComplete", "false");
      if (seenIds.length) params.set("excludeIds", seenIds.slice(-100).join(","));

      const qs = params.toString();
      const res = await practiceApi<{ race: PracticePreRaceInfo; poolCount: number }>(
        `/random${qs ? `?${qs}` : ""}`,
        token,
      );
      setRace(res.race);
      setPoolCount(res.poolCount);
      setCheckResult(null);
      setBets([newDraft("trifecta")]);
      setSeenIds((prev) => [...prev.slice(-99), res.race.raceId]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingRace(false);
    }
  }

  async function submitCheck(event: FormEvent) {
    event.preventDefault();
    if (!race) return;
    setChecking(true);
    setError("");
    try {
      const activeBets = bets
        .filter((b) => b.combination.trim() !== "")
        .map((b) => ({
          ticketType: b.ticketType,
          combination: b.combination.trim(),
          amountYen: Number(b.amountYen),
        }));
      const res = await practiceApi<PracticeCheckResult>("/check", token, "POST", {
        raceId: race.raceId,
        bets: activeBets,
        ...(predictor.trim() ? { predictor: predictor.trim() } : {}),
      });
      setCheckResult(res);
      void fetchStats(statsPredictor);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setChecking(false);
    }
  }

  const totalDraftStake = bets.reduce((sum, b) => {
    if (!b.combination.trim()) return sum;
    const amt = Number(b.amountYen);
    return Number.isFinite(amt) && amt > 0 ? sum + amt : sum;
  }, 0);

  return (
    <>
      <div className="page-heading">
        <div>
          <p className="eyebrow">PRACTICE & ANSWER CHECK</p>
          <h1>競艇 答え合わせ学習ポータル</h1>
          <p>過去レースの事前情報のみで予想し、公式結果・人気順位・展開と照合します。</p>
        </div>
        <div className="practice-head-links">
          <TurfLink to="/boatrace">競艇ホームへ戻る</TurfLink>
          <TurfLink to="/boatrace/studio">研究スタジオ</TurfLink>
        </div>
      </div>

      <section className="panel">
        <div className="section-heading">
          <h2>1. 過去レースを出題</h2>
          <span>
            {meta ? `収録確定レース: ${meta.totalOfficialRaces}R（${meta.minDate ?? "—"} 〜 ${meta.maxDate ?? "—"}）` : "読込中..."}
          </span>
        </div>
        <div className="practice-filters">
          <label>
            開催場
            <select value={venue} onChange={(e) => setVenue(e.target.value)}>
              <option value="">全場</option>
              {meta?.venues.map((v) => (
                <option key={v.code} value={v.code}>
                  {v.name} ({v.count}R)
                </option>
              ))}
            </select>
          </label>
          <label>
            開始日
            <input type="date" value={from} min={meta?.minDate ?? undefined} max={meta?.maxDate ?? undefined}
              onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label>
            終了日
            <input type="date" value={to} min={meta?.minDate ?? undefined} max={meta?.maxDate ?? undefined}
              onChange={(e) => setTo(e.target.value)} />
          </label>
          <label>
            A1艇数
            <select value={a1Count} onChange={(e) => setA1Count(e.target.value)}>
              <option value="">指定なし</option>
              {[0, 1, 2, 3, 4, 5, 6].map((n) => (
                <option key={n} value={String(n)}>{n}艇</option>
              ))}
            </select>
          </label>
          <label>
            1号艇級別
            <select value={boat1Grade} onChange={(e) => setBoat1Grade(e.target.value as Boat1GradeFilter)}>
              <option value="">指定なし</option>
              <option value="A1">A1</option>
              <option value="A2">A2</option>
              <option value="B1">B1</option>
              <option value="B2">B2</option>
              <option value="B1以下">B1以下（B1/B2）</option>
            </select>
          </label>
          <label className="boat-toggle-check">
            <input type="checkbox" checked={singleFlying} onChange={(e) => setSingleFlying(e.target.checked)} />
            <span>単独Fあり（展示）</span>
          </label>
          <label className="boat-toggle-check">
            <input type="checkbox" checked={nonStandardEntry} onChange={(e) => setNonStandardEntry(e.target.checked)} />
            <span>非枠なり進入（展示）</span>
          </label>
          <label className="boat-toggle-check">
            <input type="checkbox" checked={requireComplete} onChange={(e) => setRequireComplete(e.target.checked)} />
            <span>出走表・展示完備のみ</span>
          </label>
        </div>
        <div className="practice-actions">
          <button type="button" className="primary" disabled={loadingRace} onClick={() => { void fetchRandomRace(); }}>
            {loadingRace ? "取得中..." : race ? "別のランダムレースを取得" : "ランダムで1レース取得"}
          </button>
          {seenIds.length > 0 && (
            <button type="button" className="secondary" onClick={() => setSeenIds([])}>
              出題済み履歴をリセット（{seenIds.length}件）
            </button>
          )}
          {poolCount !== null && (
            <span className="boat-muted">条件一致プール: {poolCount}R</span>
          )}
        </div>
        {error && <p className="alert" role="alert">{error}</p>}
      </section>

      {race && (
        <>
          <section className="panel">
            <div className="section-heading">
              <h2>
                2. 事前情報：{race.date} {race.venueName} {race.raceNumber}R
              </h2>
              <span>締切 {fmtCutoff(race.cutoff)} ／ ID: {race.raceId}</span>
            </div>

            <div className="practice-meta-strip">
              <span>級別構成: A1:{race.gradeComposition.A1} / A2:{race.gradeComposition.A2} / B1:{race.gradeComposition.B1} / B2:{race.gradeComposition.B2}</span>
              {race.exhibition.weather ? (
                <span>
                  気象: {race.exhibition.weather.weather ?? "—"} / 気温 {race.exhibition.weather.temperatureC ?? "—"}℃ /
                  風 {race.exhibition.weather.windDirection ? (WIND_LABELS[race.exhibition.weather.windDirection] ?? `方向${race.exhibition.weather.windDirection}`) : "—"} {race.exhibition.weather.windSpeedM ?? "—"}m /
                  波 {race.exhibition.weather.waveCm ?? "—"}cm / 水温 {race.exhibition.weather.waterTemperatureC ?? "—"}℃
                </span>
              ) : (
                <span>気象: 未取得</span>
              )}
            </div>

            {race.dataCompleteness.missingFields.length > 0 && (
              <p className="boat-muted">
                一部未取得項目: {race.dataCompleteness.missingFields.join(", ")}（欠測値は「—」表示）
              </p>
            )}

            <div className="boat-md-table-wrap">
              <table className="boat-md-table practice-table">
                <thead>
                  <tr>
                    <th>艇</th>
                    <th>選手名 (登録)</th>
                    <th>級別</th>
                    <th>F/L</th>
                    <th>平均ST</th>
                    <th>全国勝率 (2連/3連)</th>
                    <th>当地勝率 (2連/3連)</th>
                    <th>モーター (2連/3連)</th>
                    <th>展示進入</th>
                    <th>展示ST</th>
                    <th>展示タイム</th>
                    <th>チルト</th>
                  </tr>
                </thead>
                <tbody>
                  {race.entries.map((entry) => {
                    const ex = race.exhibition.entries.find((e) => e.boat === entry.boat);
                    return (
                      <tr key={entry.boat}>
                        <td><span className={`practice-boat boat-${entry.boat}`}>{entry.boat}</span></td>
                        <td>
                          <strong>{entry.name || "—"}</strong>
                          {entry.racerId && <small className="boat-muted"> ({entry.racerId})</small>}
                        </td>
                        <td>{entry.grade ?? "—"}</td>
                        <td>F{entry.flyingCount ?? "—"} / L{entry.lateCount ?? "—"}</td>
                        <td>{fmtNum(entry.avgSt)}</td>
                        <td>{fmtNum(entry.nationalWinRate)} ({fmtPct(entry.national2Rate)} / {fmtPct(entry.national3Rate)})</td>
                        <td>{fmtNum(entry.localWinRate)} ({fmtPct(entry.local2Rate)} / {fmtPct(entry.local3Rate)})</td>
                        <td>{entry.motorNo !== null ? `${entry.motorNo}号` : "—"} ({fmtPct(entry.motor2Rate)} / {fmtPct(entry.motor3Rate)})</td>
                        <td>{ex?.course ?? "—"}</td>
                        <td className={ex?.flying ? "practice-flying" : ""}>
                          {ex?.st ?? "—"}{ex?.flying ? " (F)" : ""}
                        </td>
                        <td>{ex?.time !== null && ex?.time !== undefined ? ex.time.toFixed(2) : "—"}</td>
                        <td>{ex?.tilt !== null && ex?.tilt !== undefined ? ex.tilt.toFixed(1) : "—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          <section className="panel">
            <div className="section-heading">
              <h2>3. 予想買い目入力</h2>
              <span>合計投資: {fmtYen(totalDraftStake)}</span>
            </div>
            <div className="practice-predictor-row">
              <label>
                予想者タグ
                <input
                  type="text"
                  list="practice-predictor-list"
                  placeholder="例: poire / soso / petit"
                  maxLength={64}
                  value={predictor}
                  onChange={(e) => setPredictor(e.target.value)}
                />
              </label>
              <datalist id="practice-predictor-list">
                {Array.from(new Set(["soso", "poire", "petit", ...(stats?.availablePredictors ?? [])])).map((p) => (
                  <option key={p} value={p} />
                ))}
              </datalist>
            </div>
            <form onSubmit={(e) => { void submitCheck(e); }} className="practice-bet-form">
              {bets.map((bet, idx) => (
                <div key={bet.id} className="practice-bet-row">
                  <select
                    aria-label={`買い目${idx + 1} 券種`}
                    value={bet.ticketType}
                    onChange={(e) => {
                      const val = e.target.value as PracticeTicketType;
                      setBets((prev) => prev.map((b) => b.id === bet.id ? { ...b, ticketType: val } : b));
                    }}
                  >
                    {PRACTICE_TICKET_TYPES.map((t) => (
                      <option key={t} value={t}>{PRACTICE_TICKET_LABELS[t]}</option>
                    ))}
                  </select>
                  <input
                    type="text"
                    aria-label={`買い目${idx + 1} 組番`}
                    placeholder={bet.ticketType === "win" || bet.ticketType === "place" ? "例: 1" : bet.ticketType === "exacta" || bet.ticketType === "quinella" || bet.ticketType === "wide" ? "例: 1-2" : "例: 1-2-3"}
                    value={bet.combination}
                    onChange={(e) => {
                      const val = e.target.value;
                      setBets((prev) => prev.map((b) => b.id === bet.id ? { ...b, combination: val } : b));
                    }}
                  />
                  <input
                    type="number"
                    aria-label={`買い目${idx + 1} 金額`}
                    min={100}
                    step={100}
                    value={bet.amountYen}
                    onChange={(e) => {
                      const val = e.target.value;
                      setBets((prev) => prev.map((b) => b.id === bet.id ? { ...b, amountYen: val } : b));
                    }}
                  />
                  <button
                    type="button"
                    className="secondary"
                    disabled={bets.length <= 1}
                    onClick={() => setBets((prev) => prev.filter((b) => b.id !== bet.id))}
                  >
                    削除
                  </button>
                </div>
              ))}
              <div className="practice-actions">
                <button
                  type="button"
                  className="secondary"
                  disabled={bets.length >= 20}
                  onClick={() => setBets((prev) => [...prev, newDraft(prev.at(-1)?.ticketType ?? "trifecta")])}
                >
                  + 買い目を追加
                </button>
                <button type="submit" className="primary" disabled={checking}>
                  {checking ? "照合中..." : totalDraftStake === 0 ? "見送りとして答え合わせ" : "答え合わせを実行"}
                </button>
              </div>
            </form>
          </section>

          {checkResult && (
            <section className="panel">
              <div className="section-heading">
                <h2>4. 答え合わせ結果</h2>
                <span>
                  {checkResult.officialResult.status === "void" ? "レース不成立" : `公式確定 / 決まり手: ${checkResult.officialResult.kimarite ?? "—"}`}
                </span>
              </div>

              <dl className="studio-metrics practice-summary-metrics">
                <div>
                  <dt>判定</dt>
                  <dd className={checkResult.summary.isHit ? "practice-pos" : ""}>
                    {checkResult.summary.betCount === 0
                      ? "見送り"
                      : checkResult.summary.isHit
                        ? `的中 (${checkResult.summary.hitCount}/${checkResult.summary.betCount})`
                        : "不的中"}
                  </dd>
                </div>
                <div>
                  <dt>合計投資 / 払戻</dt>
                  <dd>{fmtYen(checkResult.summary.totalStakeYen)} / {fmtYen(checkResult.summary.totalPayoutYen)}</dd>
                </div>
                <div>
                  <dt>収支</dt>
                  <dd className={checkResult.summary.totalNetYen > 0 ? "practice-pos" : checkResult.summary.totalNetYen < 0 ? "practice-neg" : ""}>
                    {checkResult.summary.totalNetYen > 0 ? "+" : ""}{fmtYen(checkResult.summary.totalNetYen)}
                  </dd>
                </div>
                <div>
                  <dt>回収率</dt>
                  <dd>{checkResult.summary.roi === null ? "—" : `${(checkResult.summary.roi * 100).toFixed(1)}%`}</dd>
                </div>
              </dl>

              {checkResult.missReasonTags.length > 0 && (
                <div className="practice-miss-tags">
                  <span className="practice-miss-tags-label">外れ理由候補:</span>
                  <div className="practice-tag-list">
                    {checkResult.missReasonTags.map((tag) => (
                      <span key={tag.code} className="practice-tag">{tag.label}</span>
                    ))}
                  </div>
                </div>
              )}

              <div className="practice-result-grid">
                <div>
                  <h3>公式着順・払戻</h3>
                  <p>
                    3連単: <strong>{checkResult.officialResult.winningCombinations.trifecta.join(", ") || "—"}</strong>{" "}
                    {checkResult.officialResult.winningCombinations.trifecta.map((combo) => {
                      const pay = checkResult.officialResult.payouts.trifecta?.[combo];
                      const pop = checkResult.officialResult.popularity.trifecta?.[combo];
                      return pay ? `(${fmtYen(pay)}${pop ? ` / ${pop}番人気` : ""})` : "";
                    }).join(" ")}
                  </p>
                  {checkResult.officialResult.refundBoats.length > 0 && (
                    <p className="practice-neg">返還艇: {checkResult.officialResult.refundBoats.join(", ")}号艇</p>
                  )}
                  <table className="boat-md-table">
                    <thead>
                      <tr><th>着順</th><th>艇</th><th>選手名</th><th>級別</th></tr>
                    </thead>
                    <tbody>
                      {checkResult.officialResult.finishes.map((f) => (
                        <tr key={`${f.boat}-${f.position}`}>
                          <td><strong>{f.position}</strong></td>
                          <td><span className={`practice-boat boat-${f.boat}`}>{f.boat}</span></td>
                          <td>{f.name ?? "—"}</td>
                          <td>{f.grade ?? "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div>
                  <h3>展示 vs 本番 進入比較 {checkResult.raceDiff.courseChanged ? "（進入変化あり）" : "（展示通り）"}</h3>
                  <table className="boat-md-table">
                    <thead>
                      <tr><th>艇</th><th>展示進入</th><th>本番進入</th><th>展示ST</th><th>本番ST</th></tr>
                    </thead>
                    <tbody>
                      {checkResult.raceDiff.courseComparisons.map((c) => (
                        <tr key={c.boat} className={c.changed ? "practice-row-changed" : ""}>
                          <td><span className={`practice-boat boat-${c.boat}`}>{c.boat}</span></td>
                          <td>{c.exhibitionCourse ?? "—"}</td>
                          <td><strong>{c.actualCourse ?? "—"}</strong>{c.changed ? " ※" : ""}</td>
                          <td>{c.exhibitionSt ?? "—"}</td>
                          <td className={c.flying ? "practice-flying" : ""}>{c.actualSt ?? "—"}{c.flying ? " (F)" : ""}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {checkResult.betResults.length > 0 && (
                <>
                  <h3>買い目ごとの差分・結果</h3>
                  <div className="boat-md-table-wrap">
                    <table className="boat-md-table">
                      <thead>
                        <tr>
                          <th>券種</th>
                          <th>組番</th>
                          <th>投資</th>
                          <th>判定</th>
                          <th>人気</th>
                          <th>払戻</th>
                          <th>収支</th>
                          <th>予想と結果の差分</th>
                        </tr>
                      </thead>
                      <tbody>
                        {checkResult.betResults.map((b, i) => (
                          <tr key={`${b.ticketType}-${b.combination}-${i}`}>
                            <td>{b.ticketLabel}</td>
                            <td><strong>{b.combination}</strong></td>
                            <td>{fmtYen(b.amountYen)}</td>
                            <td className={b.status === "hit" ? "practice-pos" : b.status === "miss" ? "practice-neg" : ""}>
                              {b.status === "hit" ? "的中" : b.status === "refund" ? "返還" : b.status === "payout_unavailable" ? "的中(払戻未取得)" : "不的中"}
                            </td>
                            <td>{b.popularity !== null ? `${b.popularity}番人気` : "—"}</td>
                            <td>{fmtYen(b.payoutYen)}</td>
                            <td className={b.netYen > 0 ? "practice-pos" : b.netYen < 0 ? "practice-neg" : ""}>
                              {b.netYen > 0 ? "+" : ""}{fmtYen(b.netYen)}
                            </td>
                            <td>{b.diffSummary}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </section>
          )}
        </>
      )}

      <section className="panel">
        <div className="section-heading">
          <h2>5. 練習成績ダッシュボード</h2>
          <div className="practice-stats-controls">
            <label>
              予想者フィルタ
              <select value={statsPredictor} onChange={(e) => setStatsPredictor(e.target.value)}>
                <option value="">全員（合計）</option>
                {stats?.availablePredictors.map((p) => (
                  <option key={p} value={p}>{p}</option>
                ))}
              </select>
            </label>
            <button type="button" className="secondary" disabled={loadingStats} onClick={() => { void fetchStats(statsPredictor); }}>
              {loadingStats ? "更新中..." : "再集計"}
            </button>
          </div>
        </div>

        {!stats || stats.overall.totalChecks === 0 ? (
          <p className="boat-muted">まだ練習履歴がありません。答え合わせを実行すると成績が自動記録されます。</p>
        ) : (
          <>
            <dl className="studio-metrics practice-summary-metrics">
              <div>
                <dt>対象レース数 (n)</dt>
                <dd>
                  n={stats.overall.n}
                  {stats.overall.totalChecks > stats.overall.n ? `（見送り含め ${stats.overall.totalChecks}件）` : ""}
                </dd>
              </div>
              <div>
                <dt>的中率</dt>
                <dd>
                  {stats.overall.hitRate === null
                    ? "—"
                    : `${(stats.overall.hitRate * 100).toFixed(1)}% (${stats.overall.hitCount}/${stats.overall.n})`}
                </dd>
              </div>
              <div>
                <dt>回収率</dt>
                <dd>{stats.overall.roi === null ? "—" : `${(stats.overall.roi * 100).toFixed(1)}%`}</dd>
              </div>
              <div>
                <dt>収支（投資 / 払戻）</dt>
                <dd className={stats.overall.totalNetYen > 0 ? "practice-pos" : stats.overall.totalNetYen < 0 ? "practice-neg" : ""}>
                  {stats.overall.totalNetYen > 0 ? "+" : ""}{fmtYen(stats.overall.totalNetYen)}
                  {" "}({fmtYen(stats.overall.totalStakeYen)} / {fmtYen(stats.overall.totalPayoutYen)})
                </dd>
              </div>
            </dl>

            {stats.overall.lowSample && (
              <p className="boat-muted">
                ※ サンプル数（n={stats.overall.n}）が小さいため、ここでの数値は参考値です。傾向の断定は避けてください。
              </p>
            )}

            <div className="practice-stats-grid">
              <StatsBucketTable title="条件別：単独F（展示）" buckets={stats.byCondition.singleFlying} />
              <StatsBucketTable title="条件別：進入（展示）" buckets={stats.byCondition.nonStandardEntry} />
              <StatsBucketTable title="条件別：1号艇級別" buckets={stats.byCondition.boat1Grade} />
              <StatsBucketTable title="条件別：A1艇数" buckets={stats.byCondition.a1Count} />
              <StatsBucketTable title="券種別（点数ベース）" buckets={stats.byTicketType} />
              <StatsBucketTable title="開催場別" buckets={stats.byVenue} />
            </div>

            {stats.missReasonCounts.length > 0 && (
              <div className="practice-miss-summary">
                <h3>外れ理由タグ集計</h3>
                <div className="practice-tag-list">
                  {stats.missReasonCounts.map((item) => (
                    <span key={item.code} className="practice-tag">
                      {item.label}: {item.count}件
                    </span>
                  ))}
                </div>
              </div>
            )}

            {stats.recentHistory.length > 0 && (
              <div className="practice-recent-history">
                <h3>最近の答え合わせ履歴（直近{Math.min(10, stats.recentHistory.length)}件）</h3>
                <div className="boat-md-table-wrap">
                  <table className="boat-md-table">
                    <thead>
                      <tr>
                        <th>日時</th>
                        <th>レース</th>
                        <th>予想者</th>
                        <th>決まり手</th>
                        <th>投資 / 払戻</th>
                        <th>収支</th>
                        <th>外れ理由候補</th>
                      </tr>
                    </thead>
                    <tbody>
                      {stats.recentHistory.slice(0, 10).map((h, idx) => (
                        <tr key={h.id ?? `${h.raceId}-${h.checkedAt}-${idx}`}>
                          <td>{h.checkedAt.slice(0, 16).replace("T", " ")}</td>
                          <td>{h.date} {h.venueName} {h.raceNumber}R</td>
                          <td>{h.predictor ?? "—"}</td>
                          <td>{h.kimarite ?? "—"}</td>
                          <td>{fmtYen(h.totalStakeYen)} / {fmtYen(h.totalPayoutYen)}</td>
                          <td className={h.totalNetYen > 0 ? "practice-pos" : h.totalNetYen < 0 ? "practice-neg" : ""}>
                            {h.totalNetYen > 0 ? "+" : ""}{fmtYen(h.totalNetYen)}
                          </td>
                          <td>
                            {h.missReasonTags.length > 0
                              ? h.missReasonTags.map((t) => t.label).join(" / ")
                              : h.isHit ? "的中" : h.betCount === 0 ? "見送り" : "—"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </>
        )}
      </section>
    </>
  );
}
