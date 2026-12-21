import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import {
  KEIBA_EXCLUDE_REASONS,
  KEIBA_HORSE_ROLE_LABELS,
  KEIBA_PRACTICE_TRACKS,
  KEIBA_TENDENCY_BIAS_LABELS,
  KEIBA_TENDENCY_BIASES,
  type KeibaExcludeReasonCode,
  type KeibaHorseRole,
  type KeibaPracticeCheckResult,
  type KeibaPracticePreRaceInfo,
  type KeibaPracticeStatsBucket,
  type KeibaPracticeStatsResponse,
  type KeibaPracticeTrack,
  type KeibaTendencyBias,
} from "../../../packages/shared/src/keiba-practice";
import {
  PRACTICE_SPLIT_LABELS,
  PRACTICE_SPLITS,
  type PracticeSplit,
} from "../../../packages/shared/src/practice-core";

interface KeibaPracticeMeta {
  totalRaces: number;
  minDate: string | null;
  maxDate: string | null;
  tracks: { name: KeibaPracticeTrack; count: number }[];
  splits: { split: PracticeSplit; count: number }[];
}

const fmtPct = (val: number | null) => (val === null ? "—" : `${(val * 100).toFixed(1)}%`);
const fmtYen = (val: number | null) => (val === null ? "—" : `${val.toLocaleString("ja-JP")}円`);

async function keibaPracticeApi<T>(
  path: string,
  token: string,
  method: "GET" | "POST" = "GET",
  body?: unknown,
): Promise<T> {
  const res = await fetch(`/api/keiba/practice${path}`, {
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

function KeibaStatsBucketTable({
  title,
  buckets,
}: {
  title: string;
  buckets: KeibaPracticeStatsBucket[];
}) {
  if (buckets.length === 0) return null;
  return (
    <div style={{ marginTop: "1rem" }}>
      <h3>{title}</h3>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>区分</th>
              <th>n</th>
              <th>軸3着内率</th>
              <th>相手2頭捕捉率(軸成功時)</th>
              <th>除外クリーン率</th>
              <th>三連複的中率</th>
              <th>回収率</th>
              <th>収支</th>
            </tr>
          </thead>
          <tbody>
            {buckets.map((b) => (
              <tr key={b.key}>
                <td>
                  {b.label}
                  {b.lowSample && <span className="pill" style={{ marginLeft: 6 }}>参考(n&lt;10)</span>}
                </td>
                <td>{b.n}</td>
                <td>
                  {b.axisTop3Rate === null ? "—" : `${fmtPct(b.axisTop3Rate)} (${b.axisTop3Count}/${b.n})`}
                </td>
                <td>
                  {b.partnerCaptureRate === null
                    ? "—"
                    : `${fmtPct(b.partnerCaptureRate)} (${b.partnerCaptureCount}/${b.partnerCaptureOpportunities})`}
                </td>
                <td>
                  {b.excludedCleanRate === null
                    ? "—"
                    : `${fmtPct(b.excludedCleanRate)} (${b.excludedCleanCount}/${b.n})`}
                </td>
                <td>
                  {b.hitRate === null ? "—" : `${fmtPct(b.hitRate)} (${b.hitCount}/${b.n})`}
                </td>
                <td>{fmtPct(b.roi)}</td>
                <td style={{ color: b.totalNetYen > 0 ? "#16a34a" : b.totalNetYen < 0 ? "#dc2626" : undefined }}>
                  {b.totalNetYen > 0 ? "+" : ""}
                  {fmtYen(b.totalNetYen)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function KeibaPracticePortal({ token }: { token: string }) {
  const [meta, setMeta] = useState<KeibaPracticeMeta | null>(null);
  const [split, setSplit] = useState<PracticeSplit | "all">("train");
  const [track, setTrack] = useState<string>("");
  const [distanceBand, setDistanceBand] = useState<string>("");
  const [fieldSizeBand, setFieldSizeBand] = useState<string>("");
  const [finalRaceMode, setFinalRaceMode] = useState<"all" | "exclude" | "only">("all");
  const [excludeTrainingExcluded, setExcludeTrainingExcluded] = useState(true);
  const [includeOdds, setIncludeOdds] = useState(false);
  const [unseenOnly, setUnseenOnly] = useState(true);
  const [predictor, setPredictor] = useState("soso");

  const [race, setRace] = useState<KeibaPracticePreRaceInfo | null>(null);
  const [poolCount, setPoolCount] = useState<number | null>(null);
  const [roles, setRoles] = useState<Record<number, KeibaHorseRole>>({});
  const [excludeReasons, setExcludeReasons] = useState<Record<number, KeibaExcludeReasonCode[]>>({});
  const [confidence, setConfidence] = useState<number>(3);
  const [tendencyRead, setTendencyRead] = useState<KeibaTendencyBias | "">("");
  const [memo, setMemo] = useState("");

  const [checkResult, setCheckResult] = useState<KeibaPracticeCheckResult | null>(null);
  const [stats, setStats] = useState<KeibaPracticeStatsResponse | null>(null);
  const [statsPredictor, setStatsPredictor] = useState<string>("");
  const [statsSplit, setStatsSplit] = useState<PracticeSplit | "all">("all");

  const [loadingRace, setLoadingRace] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");

  const loadMeta = useCallback(async () => {
    try {
      const m = await keibaPracticeApi<KeibaPracticeMeta>("/meta", token);
      setMeta(m);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [token]);

  const loadStats = useCallback(
    async (predFilter: string, spFilter: PracticeSplit | "all") => {
      try {
        const params = new URLSearchParams();
        if (predFilter.trim()) params.set("predictor", predFilter.trim());
        params.set("split", spFilter);
        const s = await keibaPracticeApi<KeibaPracticeStatsResponse>(`/stats?${params.toString()}`, token);
        setStats(s);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [token],
  );

  useEffect(() => {
    void loadMeta();
    void loadStats(statsPredictor, statsSplit);
  }, [loadMeta, loadStats, statsPredictor, statsSplit]);

  const drawRandomRace = async () => {
    setError("");
    setLoadingRace(true);
    setCheckResult(null);
    try {
      const params = new URLSearchParams();
      params.set("split", split);
      if (track) params.set("track", track);
      if (distanceBand) params.set("distanceBand", distanceBand);
      if (fieldSizeBand) params.set("fieldSizeBand", fieldSizeBand);
      if (finalRaceMode !== "all") params.set("finalRaceMode", finalRaceMode);
      params.set("excludeTrainingExcluded", String(excludeTrainingExcluded));
      params.set("predictor", predictor.trim() || "soso");
      params.set("unseenOnly", String(unseenOnly));
      params.set("includeOdds", String(includeOdds));
      const res = await keibaPracticeApi<{ race: KeibaPracticePreRaceInfo; poolCount: number }>(
        `/random?${params.toString()}`,
        token,
      );
      setRace(res.race);
      setPoolCount(res.poolCount);
      const initRoles: Record<number, KeibaHorseRole> = {};
      for (const h of res.race.horses) initRoles[h.horseNumber] = "hold";
      setRoles(initRoles);
      setExcludeReasons({});
      setConfidence(3);
      setTendencyRead("");
      setMemo("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingRace(false);
    }
  };

  const axisHorse = useMemo(() => {
    const found = Object.entries(roles).find(([, role]) => role === "axis");
    return found ? Number(found[0]) : null;
  }, [roles]);

  const partnerHorses = useMemo(
    () =>
      Object.entries(roles)
        .filter(([, role]) => role === "partner")
        .map(([num]) => Number(num))
        .sort((a, b) => a - b),
    [roles],
  );

  const setHorseRole = (horseNumber: number, nextRole: KeibaHorseRole) => {
    if (checkResult) return; // 回答確定後は変更不可
    setError("");
    setRoles((prev) => {
      const next = { ...prev };
      if (nextRole === "axis") {
        for (const [k, v] of Object.entries(next)) {
          if (v === "axis") next[Number(k)] = "hold";
        }
      } else if (nextRole === "partner") {
        const currentPartners = Object.entries(next).filter(
          ([k, v]) => v === "partner" && Number(k) !== horseNumber,
        );
        if (currentPartners.length >= 4) {
          setError("相手馬は4頭固定です。他の相手を保留または除外に変更してから選択してください。");
          return prev;
        }
      }
      next[horseNumber] = nextRole;
      return next;
    });
  };

  const toggleExcludeReason = (horseNumber: number, code: KeibaExcludeReasonCode) => {
    if (checkResult) return;
    setExcludeReasons((prev) => {
      const current = prev[horseNumber] ?? [];
      const exists = current.includes(code);
      const next = exists ? current.filter((c) => c !== code) : [...current, code];
      return { ...prev, [horseNumber]: next };
    });
  };

  const submitAnswer = async (e: FormEvent) => {
    e.preventDefault();
    if (!race || axisHorse === null || partnerHorses.length !== 4 || checkResult) return;
    setError("");
    setChecking(true);
    try {
      const res = await keibaPracticeApi<KeibaPracticeCheckResult>("/check", token, "POST", {
        raceId: race.raceId,
        predictor: predictor.trim() || "soso",
        axis: axisHorse,
        partners: partnerHorses,
        classifications: roles,
        excludeReasons,
        confidence,
        ...(tendencyRead ? { tendencyRead } : {}),
        memo: memo.trim() || undefined,
      });
      setCheckResult(res);
      await loadStats(statsPredictor, statsSplit);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setChecking(false);
    }
  };

  const canSubmit = Boolean(race && axisHorse !== null && partnerHorses.length === 4 && !checkResult && !checking);

  return (
    <section className="panel">
      <div className="panel-head">
        <div>
          <h2>競馬予想練習ポータル（地方3場: 園田・高知・大井）</h2>
          <p className="muted">
            結果・払戻・オッズを隠したレース前情報のみで「軸1頭＋相手4頭固定（三連複6点）」を練習し、軸選定・相手捕捉・除外判断を分解測定します。
          </p>
        </div>
        {meta && (
          <div className="pill-row">
            <span className="pill">登録レース: {meta.totalRaces}件</span>
            {meta.minDate && meta.maxDate && (
              <span className="pill">
                期間: {meta.minDate} 〜 {meta.maxDate}
              </span>
            )}
            {meta.splits.map((s) => (
              <span key={s.split} className="pill">
                {PRACTICE_SPLIT_LABELS[s.split]}: {s.count}
              </span>
            ))}
          </div>
        )}
      </div>

      {error && <div className="alert">{error}</div>}

      {/* 出題フィルタ */}
      <div className="card" style={{ marginTop: "1rem" }}>
        <h3>1. 出題設定</h3>
        <div className="form-grid" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: "0.75rem" }}>
          <label>
            データ区分
            <select value={split} onChange={(e) => setSplit(e.target.value as PracticeSplit | "all")}>
              {PRACTICE_SPLITS.map((sp) => (
                <option key={sp} value={sp}>
                  {PRACTICE_SPLIT_LABELS[sp]}
                </option>
              ))}
              <option value="all">全区分</option>
            </select>
          </label>
          <label>
            対象場（名古屋除外）
            <select value={track} onChange={(e) => setTrack(e.target.value)}>
              <option value="">すべて（園田・高知・大井）</option>
              {KEIBA_PRACTICE_TRACKS.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </label>
          <label>
            距離帯
            <select value={distanceBand} onChange={(e) => setDistanceBand(e.target.value)}>
              <option value="">すべて</option>
              <option value="short">短距離 (~1230m)</option>
              <option value="mile">マイル (1300-1600m)</option>
              <option value="middle">中距離 (1700m~)</option>
            </select>
          </label>
          <label>
            頭数帯
            <select value={fieldSizeBand} onChange={(e) => setFieldSizeBand(e.target.value)}>
              <option value="">すべて</option>
              <option value="small">少頭数 (~8頭)</option>
              <option value="medium">中頭数 (9-11頭)</option>
              <option value="large">多頭数 (12頭~)</option>
            </select>
          </label>
          <label>
            ファイナル枠
            <select
              value={finalRaceMode}
              onChange={(e) => setFinalRaceMode(e.target.value as "all" | "exclude" | "only")}
            >
              <option value="all">すべて</option>
              <option value="exclude">通常レースのみ</option>
              <option value="only">ファイナル別枠のみ</option>
            </select>
          </label>
          <label>
            回答者タグ
            <input
              value={predictor}
              onChange={(e) => setPredictor(e.target.value)}
              placeholder="soso"
            />
          </label>
        </div>
        <div className="toolbar" style={{ marginTop: "0.75rem", display: "flex", gap: "1rem", alignItems: "center", flexWrap: "wrap" }}>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <input
              type="checkbox"
              checked={unseenOnly}
              onChange={(e) => setUnseenOnly(e.target.checked)}
            />
            未見レースのみ出題（閲覧・回答済み除外）
          </label>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <input
              type="checkbox"
              checked={excludeTrainingExcluded}
              onChange={(e) => setExcludeTrainingExcluded(e.target.checked)}
            />
            学習除外(三連複11,000円超)を除く
          </label>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <input
              type="checkbox"
              checked={includeOdds}
              onChange={(e) => setIncludeOdds(e.target.checked)}
            />
            参考オッズを表示（標準OFF）
          </label>
          <button
            type="button"
            className="primary"
            disabled={loadingRace}
            onClick={() => void drawRandomRace()}
          >
            {loadingRace ? "出題中…" : "過去レースを出題"}
          </button>
          {poolCount !== null && <span className="muted">条件一致プール: {poolCount}件</span>}
        </div>
      </div>

      {/* 出馬表＆回答フォーム */}
      {race && (
        <form onSubmit={(e) => void submitAnswer(e)} className="card" style={{ marginTop: "1rem" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "0.5rem" }}>
            <h3>
              {race.date} {race.track} {race.raceNumber}R {race.raceName}
            </h3>
            <div className="pill-row">
              <span className="pill">{race.surface} {race.distanceM}m {race.turn ?? ""}</span>
              <span className="pill">{race.fieldSize}頭</span>
              {(race.weather || race.going) && (
                <span className="pill">
                  天候: {race.weather ?? "—"} / 馬場: {race.going ?? "—"}
                </span>
              )}
              <span className="pill">{PRACTICE_SPLIT_LABELS[race.split]}</span>
              {race.isFinalRace && <span className="pill">ファイナル別枠</span>}
              {!race.oddsIncluded && <span className="pill">オッズ非表示</span>}
            </div>
          </div>

          <div className="pill-row" style={{ marginTop: "0.5rem" }}>
            <span className="pill">想定ペース: {race.paceProfile.projectedPace}</span>
            <span className="pill">
              脚質分布: 逃げ{race.paceProfile.frontRunnerCount} / 先行{race.paceProfile.stalkerCount} / 差し追込{race.paceProfile.closerCount}
              {race.paceProfile.unknownStyleCount > 0 ? ` / 不明${race.paceProfile.unknownStyleCount}` : ""}
            </span>
            <span className="pill">
              テンの速さ指標: {race.paceProfile.earlyPaceIndex !== null ? `${race.paceProfile.earlyPaceIndex}` : "—"}
            </span>
            {race.sameDayTendency && (
              <span className="pill" title={race.sameDayTendency.summary}>
                本日の傾向: {race.sameDayTendency.label} ({race.sameDayTendency.summary})
              </span>
            )}
          </div>

          <div className="table-scroll" style={{ marginTop: "0.75rem" }}>
            <table>
              <thead>
                <tr>
                  <th>馬番</th>
                  <th>枠</th>
                  <th>馬名</th>
                  <th>性齢</th>
                  <th>騎手 (斤量)</th>
                  <th>推定脚質</th>
                  <th>馬体重</th>
                  <th>通算 / 当場 / 当距離</th>
                  {race.oddsIncluded && <th>参考単勝/人気</th>}
                  <th>分類（軸1 / 相手4 / 保留 / 除外）</th>
                </tr>
              </thead>
              <tbody>
                {race.horses.map((h) => {
                  const role = roles[h.horseNumber] ?? "hold";
                  const reasons = excludeReasons[h.horseNumber] ?? [];
                  return (
                    <tr key={h.horseNumber}>
                      <td><strong>{h.horseNumber}</strong></td>
                      <td>{h.drawNumber ?? "—"}</td>
                      <td>
                        <strong>{h.horseName}</strong>
                        {h.priorRuns.length > 0 && (
                          <div className="muted" style={{ fontSize: "0.78rem" }}>
                            近走: {h.priorRuns.slice(0, 3).map((r) => `${r.finish ?? "?"}着`).join("→")}
                          </div>
                        )}
                      </td>
                      <td>{h.sex ?? ""}{h.age ?? ""}</td>
                      <td>{h.jockey ?? "—"} ({h.weightKg ?? "—"})</td>
                      <td><span className="pill">{h.estimatedRunningStyle}</span></td>
                      <td>
                        {h.bodyWeightKg ?? "—"}
                        {h.bodyWeightChangeKg != null && (
                          <span> ({h.bodyWeightChangeKg >= 0 ? `+${h.bodyWeightChangeKg}` : h.bodyWeightChangeKg})</span>
                        )}
                      </td>
                      <td style={{ fontSize: "0.82rem" }}>
                        <div>全: {h.totalRecord ?? "—"}</div>
                        <div>場: {h.trackRecord ?? "—"} / 距: {h.distanceRecord ?? "—"}</div>
                      </td>
                      {race.oddsIncluded && (
                        <td>{h.winOdds != null ? `${h.winOdds}倍 (${h.popularity ?? "?"}人気)` : "—"}</td>
                      )}
                      <td>
                        <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                          {(["axis", "partner", "hold", "exclude"] as const).map((r) => (
                            <button
                              key={r}
                              type="button"
                              disabled={Boolean(checkResult)}
                              className={role === r ? "primary" : ""}
                              style={{ padding: "2px 8px", fontSize: "0.8rem" }}
                              onClick={() => setHorseRole(h.horseNumber, r)}
                            >
                              {KEIBA_HORSE_ROLE_LABELS[r]}
                            </button>
                          ))}
                        </div>
                        {role === "exclude" && (
                          <div style={{ display: "flex", gap: 4, flexWrap: "wrap", marginTop: 4 }}>
                            {KEIBA_EXCLUDE_REASONS.map((er) => {
                              const active = reasons.includes(er.code);
                              return (
                                <button
                                  key={er.code}
                                  type="button"
                                  disabled={Boolean(checkResult)}
                                  className={active ? "primary" : ""}
                                  style={{ padding: "1px 6px", fontSize: "0.72rem", opacity: active ? 1 : 0.7 }}
                                  onClick={() => toggleExcludeReason(h.horseNumber, er.code)}
                                >
                                  {er.label}
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div style={{ marginTop: "1rem", display: "flex", gap: "1rem", flexWrap: "wrap", alignItems: "center" }}>
            <div>
              <strong>選択状況:</strong> 軸={axisHorse ?? "未選択"} / 相手={partnerHorses.length}/4頭 (
              {partnerHorses.join(",") || "なし"})
            </div>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              自信度(1-5):
              <select
                value={confidence}
                disabled={Boolean(checkResult)}
                onChange={(e) => setConfidence(Number(e.target.value))}
              >
                {[1, 2, 3, 4, 5].map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              本日の傾向読み:
              <select
                value={tendencyRead}
                disabled={Boolean(checkResult)}
                onChange={(e) => setTendencyRead(e.target.value as KeibaTendencyBias | "")}
              >
                <option value="">自動/未指定</option>
                {KEIBA_TENDENCY_BIASES.filter((b) => b !== "unknown").map((b) => (
                  <option key={b} value={b}>
                    {KEIBA_TENDENCY_BIAS_LABELS[b]}
                  </option>
                ))}
              </select>
            </label>
            <input
              value={memo}
              disabled={Boolean(checkResult)}
              onChange={(e) => setMemo(e.target.value)}
              placeholder="展開・狙いメモ（任意）"
              style={{ minWidth: 220 }}
            />
            <button type="submit" className="primary" disabled={!canSubmit}>
              {checking ? "判定中…" : checkResult ? "回答確定済み（変更不可）" : "回答を確定して答え合わせ"}
            </button>
          </div>
        </form>
      )}

      {/* 答え合わせ結果 */}
      {checkResult && (
        <div className="card" style={{ marginTop: "1rem" }}>
          <h3>
            3. 答え合わせ結果 — {checkResult.evaluation.isHit ? "的中！" : "不的中"}
          </h3>
          <div className="pill-row" style={{ marginBottom: "0.75rem" }}>
            <span className="pill">確定3着内: {checkResult.officialResult.top3.join("-")}</span>
            {(checkResult.weather || checkResult.going) && (
              <span className="pill">
                天候: {checkResult.weather ?? "—"} / 馬場: {checkResult.going ?? "—"}
              </span>
            )}
            <span className="pill">
              三連複配当: {fmtYen(checkResult.officialResult.trioPayoutPer100)} (
              {checkResult.officialResult.trioOdds ?? "—"}倍)
            </span>
            {checkResult.isFinalRace && <span className="pill">ファイナル別枠</span>}
            {checkResult.excludeFromTraining && (
              <span className="pill">学習除外(三連複11,000円超)</span>
            )}
            <span className="pill">軸3着内: {checkResult.evaluation.axisInTop3 ? "○ 成功" : "× 軸飛び"}</span>
            <span className="pill">
              相手2頭捕捉: {checkResult.evaluation.partnersCapturedTop2 ? "○ 捕捉" : `× (${checkResult.evaluation.partnersInTop3Count}頭)`}
            </span>
            <span className="pill">
              収支: {checkResult.evaluation.netYen >= 0 ? "+" : ""}
              {fmtYen(checkResult.evaluation.netYen)} (投資 {fmtYen(checkResult.evaluation.stakeYen)} → 払戻{" "}
              {fmtYen(checkResult.evaluation.payoutYen)})
            </span>
          </div>

          {checkResult.tendencyAlignment && (
            <div className="pill-row" style={{ marginBottom: "0.75rem" }}>
              <span className="pill">
                本日の傾向整合記録: <strong>{checkResult.tendencyAlignment.alignmentLabel}</strong>
              </span>
              <span className="pill">
                当日傾向({checkResult.tendencyAlignment.priorRaceCount}R): {checkResult.tendencyAlignment.dayBiasLabel}
              </span>
              <span className="pill">
                レース決着: {checkResult.tendencyAlignment.raceOutcomeLabel}
              </span>
              {checkResult.tendencyAlignment.axisAligned !== null && (
                <span className="pill">
                  軸脚質({checkResult.tendencyAlignment.axisStyle}):{" "}
                  {checkResult.tendencyAlignment.axisAligned ? "傾向一致" : "逆張り"}
                </span>
              )}
            </div>
          )}

          {checkResult.missReasonTags.length > 0 && (
            <div style={{ marginBottom: "0.75rem" }}>
              <strong>振り返りタグ: </strong>
              {checkResult.missReasonTags.map((t) => (
                <span key={t.code} className="pill" style={{ marginRight: 6 }}>
                  {t.label}
                </span>
              ))}
            </div>
          )}

          <h4>同レース 単純戦略比較</h4>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>戦略</th>
                  <th>軸</th>
                  <th>相手4頭</th>
                  <th>軸3着内</th>
                  <th>相手2頭捕捉</th>
                  <th>的中</th>
                  <th>収支</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td><strong>あなたの回答</strong></td>
                  <td>{checkResult.answer.axis}</td>
                  <td>{checkResult.answer.partners.join("-")}</td>
                  <td>{checkResult.evaluation.axisInTop3 ? "○" : "×"}</td>
                  <td>{checkResult.evaluation.partnersCapturedTop2 ? "○" : "×"}</td>
                  <td>{checkResult.evaluation.isHit ? "的中" : "外れ"}</td>
                  <td>{fmtYen(checkResult.evaluation.netYen)}</td>
                </tr>
                {checkResult.baselines.map((b) => (
                  <tr key={b.strategyKey}>
                    <td>{b.strategyLabel}</td>
                    <td>{b.axis ?? "—"}</td>
                    <td>{b.partners.join("-") || "—"}</td>
                    <td>{b.axisInTop3 ? "○" : "×"}</td>
                    <td>{b.partnersCapturedTop2 ? "○" : "×"}</td>
                    <td>{b.isHit ? "的中" : "外れ"}</td>
                    <td>{fmtYen(b.netYen)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <h4 style={{ marginTop: "0.75rem" }}>確定着順</h4>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>着順</th>
                  <th>馬番</th>
                  <th>馬名</th>
                  <th>騎手</th>
                  <th>人気</th>
                  <th>単勝オッズ</th>
                  <th>上がり3F</th>
                  <th>通過順</th>
                  <th>あなたの分類</th>
                </tr>
              </thead>
              <tbody>
                {checkResult.officialResult.finishes.map((f) => (
                  <tr key={f.horseNumber}>
                    <td><strong>{f.finishPosition ?? "—"}</strong></td>
                    <td>{f.horseNumber}</td>
                    <td>{f.horseName}</td>
                    <td>{f.jockey ?? "—"}</td>
                    <td>{f.popularity ?? "—"}</td>
                    <td>{f.winOdds ?? "—"}</td>
                    <td>{f.last3f ?? "—"}</td>
                    <td>{f.corners && f.corners.length > 0 ? f.corners.join("-") : "—"}</td>
                    <td>{KEIBA_HORSE_ROLE_LABELS[f.role]}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 成績ダッシュボード */}
      {stats && (
        <div className="card" style={{ marginTop: "1rem" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "0.5rem" }}>
            <h3>4. 成績ダッシュボード（初回回答のみ集計）</h3>
            <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
              <select value={statsPredictor} onChange={(e) => setStatsPredictor(e.target.value)}>
                <option value="">全回答者</option>
                {stats.availablePredictors.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
              <select value={statsSplit} onChange={(e) => setStatsSplit(e.target.value as PracticeSplit | "all")}>
                <option value="all">全区分</option>
                {PRACTICE_SPLITS.map((sp) => (
                  <option key={sp} value={sp}>
                    {PRACTICE_SPLIT_LABELS[sp]}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="pill-row" style={{ marginTop: "0.5rem" }}>
            <span className="pill">初回回答数: {stats.overall.n}</span>
            <span className="pill">軸3着内率: {fmtPct(stats.overall.axisTop3Rate)}</span>
            <span className="pill">相手2頭捕捉率(軸成功時): {fmtPct(stats.overall.partnerCaptureRate)}</span>
            <span className="pill">除外クリーン率: {fmtPct(stats.overall.excludedCleanRate)}</span>
            <span className="pill">三連複的中率(補助): {fmtPct(stats.overall.hitRate)}</span>
            <span className="pill">回収率(補助): {fmtPct(stats.overall.roi)}</span>
          </div>

          {stats.overall.n > 0 && (
            <>
              <div style={{ marginTop: "1rem" }}>
                <h4>同レース群 単純戦略比較（n={stats.overall.n}）</h4>
                <div className="table-scroll">
                  <table>
                    <thead>
                      <tr>
                        <th>比較対象</th>
                        <th>n</th>
                        <th>軸3着内率</th>
                        <th>相手2頭捕捉率</th>
                        <th>三連複的中率</th>
                        <th>回収率(補助)</th>
                        <th>収支</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr>
                        <td><strong>あなた (初回回答)</strong></td>
                        <td>{stats.overall.n}</td>
                        <td>{fmtPct(stats.overall.axisTop3Rate)}</td>
                        <td>{fmtPct(stats.overall.partnerCaptureRate)}</td>
                        <td>{fmtPct(stats.overall.hitRate)}</td>
                        <td>{fmtPct(stats.overall.roi)}</td>
                        <td>{fmtYen(stats.overall.totalNetYen)}</td>
                      </tr>
                      {stats.baselines.map((b) => (
                        <tr key={b.strategyKey}>
                          <td>{b.strategyLabel}</td>
                          <td>{b.n}</td>
                          <td>{fmtPct(b.axisTop3Rate)}</td>
                          <td>{fmtPct(b.partnerCaptureRate)}</td>
                          <td>{fmtPct(b.hitRate)}</td>
                          <td>{fmtPct(b.roi)}</td>
                          <td>{fmtYen(b.totalNetYen)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <KeibaStatsBucketTable title="データ区分別" buckets={stats.bySplit} />
              <KeibaStatsBucketTable title="場別" buckets={stats.byTrack} />
              <KeibaStatsBucketTable title="距離帯別" buckets={stats.byDistanceBand} />
              <KeibaStatsBucketTable title="頭数帯別" buckets={stats.byFieldSizeBand} />
              <KeibaStatsBucketTable title="自信度別" buckets={stats.byConfidence} />
              {stats.byFinalRace && <KeibaStatsBucketTable title="ファイナル別枠" buckets={stats.byFinalRace} />}
              {stats.byTrainingExclusion && (
                <KeibaStatsBucketTable title="学習対象 / 除外(三連複11,000円超)" buckets={stats.byTrainingExclusion} />
              )}
              {stats.byTendencyAlignment && (
                <KeibaStatsBucketTable title="本日の傾向整合別" buckets={stats.byTendencyAlignment} />
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
