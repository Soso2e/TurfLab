import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RESEARCH_DAY_MS, researchDates } from "../../../packages/shared/src/boatrace-research-explorer";
import {
  BUILDER_FEATURES, BUILTIN_BUILDER_PRESETS, DEFAULT_BUILDER_WEIGHTS, evaluateBuilderBacktest,
  type BuilderDay, type BuilderFeatureKey, type BuilderHeadMode, type BuilderPreset,
  type BuilderTicketCount, type BuilderWeights,
} from "../../../packages/shared/src/boatrace-model-builder";

const PRESETS_STORAGE_KEY = "turflab.boatrace.studio.builder.presets.v1";
const dateLabel = (time: number) => new Date(time).toISOString().slice(0, 10);
const todayJstMs = () => Date.now() + 9 * 3_600_000;
const pct = (value: number | null) => (value === null ? "—" : `${(value * 100).toFixed(1)}%`);
const yen = (value: number) => `${value.toLocaleString("ja-JP")}円`;

interface BuilderSession {
  token: string;
  cache: Map<string, { day: BuilderDay; expires: number }>;
  days: BuilderDay[];
}

let lastBuilderSession: BuilderSession | undefined;

function loadSavedPresets(): BuilderPreset[] {
  try {
    const raw = window.localStorage.getItem(PRESETS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is BuilderPreset =>
      Boolean(item && typeof item === "object" && typeof item.id === "string" && typeof item.name === "string" && item.weights),
    );
  } catch {
    return [];
  }
}

function saveUserPresets(presets: BuilderPreset[]) {
  try {
    window.localStorage.setItem(PRESETS_STORAGE_KEY, JSON.stringify(presets.filter((p) => !p.builtIn)));
  } catch {
    // localStorage が使えない環境は無視
  }
}

function clampWeight(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(-100, Math.min(100, Math.round(value)));
}

export function StudioModelBuilder({ token }: { token: string }) {
  const [session] = useState<BuilderSession>(() =>
    lastBuilderSession?.token === token ? lastBuilderSession : { token, cache: new Map(), days: [] },
  );
  const [initialRange] = useState(() => ({
    from: session.days[0]?.date ?? dateLabel(todayJstMs() - 6 * RESEARCH_DAY_MS),
    to: session.days.at(-1)?.date ?? dateLabel(todayJstMs()),
  }));
  const [from, setFrom] = useState(initialRange.from);
  const [to, setTo] = useState(initialRange.to);
  const [days, setDays] = useState<BuilderDay[]>(session.days);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const requestRef = useRef<AbortController | null>(null);

  const [weights, setWeights] = useState<BuilderWeights>({ ...DEFAULT_BUILDER_WEIGHTS });
  const [ticketCount, setTicketCount] = useState<BuilderTicketCount>(2);
  const [headMode, setHeadMode] = useState<BuilderHeadMode>("fixed");
  const [requirePreCutoffEx, setRequirePreCutoffEx] = useState(false);

  const [userPresets, setUserPresets] = useState<BuilderPreset[]>(() => loadSavedPresets());
  const [selectedPresetId, setSelectedPresetId] = useState<string>(BUILTIN_BUILDER_PRESETS[0].id);
  const [presetName, setPresetName] = useState("");
  const [presetMessage, setPresetMessage] = useState("");
  const [venueOrder, setVenueOrder] = useState<"roi" | "n" | "venue">("roi");

  useEffect(() => {
    lastBuilderSession = session;
    return () => {
      requestRef.current?.abort();
      requestRef.current = null;
    };
  }, [session]);

  const load = useCallback(async (start: string, end: string, refresh = false) => {
    let dates: string[];
    try {
      dates = researchDates(start, end);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setError("");
    try {
      const loadedDays: BuilderDay[] = [];
      async function loadDay(date: string) {
        const cached = session.cache.get(date);
        if (!refresh && cached && cached.expires > Date.now()) return cached.day;
        const response = await fetch(`/api/boatrace/research-day?date=${date}&view=builder`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`${date} のビルダー用データを取得できません（HTTP ${response.status}）`);
        const day = (await response.json()) as BuilderDay;
        if (day.date !== date || !Array.isArray(day.races)) throw new Error(`${date} のデータ形式が不正です`);
        return day;
      }
      for (let i = 0; i < dates.length; i += 4) {
        setStatus(`バックテスト用データを取得中（${loadedDays.length} / ${dates.length}日）`);
        loadedDays.push(...(await Promise.all(dates.slice(i, i + 4).map(loadDay))));
      }
      if (controller.signal.aborted) return;
      const todayStr = dateLabel(todayJstMs());
      for (const day of loadedDays) {
        const settled = day.date < todayStr && day.races.length > 0 && day.races.every((r) => Boolean(r.result));
        session.cache.delete(day.date);
        session.cache.set(day.date, { day, expires: Date.now() + (settled ? 60 : 5) * 60_000 });
      }
      while (session.cache.size > 62) {
        const oldest = session.cache.keys().next().value;
        if (oldest) session.cache.delete(oldest);
      }
      session.days = loadedDays;
      setDays(loadedDays);
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (requestRef.current === controller) setStatus("");
    }
  }, [session, token]);

  useEffect(() => {
    void load(initialRange.from, initialRange.to);
  }, [initialRange, load]);

  const races = useMemo(() => days.flatMap((d) => d.races), [days]);

  const result = useMemo(
    () =>
      evaluateBuilderBacktest(races, {
        weights,
        ticketCount,
        headMode,
        requirePreCutoffExhibition: requirePreCutoffEx,
      }),
    [races, weights, ticketCount, headMode, requirePreCutoffEx],
  );

  const sortedVenues = useMemo(() => {
    const list = [...result.venues];
    if (venueOrder === "n") return list.sort((a, b) => b.n - a.n || a.venue.localeCompare(b.venue));
    if (venueOrder === "venue") return list.sort((a, b) => a.venue.localeCompare(b.venue));
    return list;
  }, [result.venues, venueOrder]);

  const allPresets = useMemo(() => [...BUILTIN_BUILDER_PRESETS, ...userPresets], [userPresets]);
  const selectedPreset = allPresets.find((p) => p.id === selectedPresetId);

  function applyPreset(presetId: string) {
    setSelectedPresetId(presetId);
    const target = allPresets.find((p) => p.id === presetId);
    if (!target) return;
    setWeights({ ...DEFAULT_BUILDER_WEIGHTS, ...target.weights });
    setTicketCount(target.ticketCount);
    setHeadMode(target.headMode);
    if (!target.builtIn) setPresetName(target.name);
    setPresetMessage(`「${target.name}」を読み込みました`);
  }

  function savePreset() {
    const trimmed = presetName.trim();
    if (!trimmed) {
      setPresetMessage("プリセット名を入力してください");
      return;
    }
    const existing = userPresets.find((p) => p.name === trimmed);
    const entry: BuilderPreset = {
      id: existing?.id ?? `user-${Date.now()}`,
      name: trimmed,
      weights: { ...weights },
      ticketCount,
      headMode,
      updatedAt: new Date().toISOString(),
    };
    const next = existing ? userPresets.map((p) => (p.id === existing.id ? entry : p)) : [...userPresets, entry];
    setUserPresets(next);
    saveUserPresets(next);
    setSelectedPresetId(entry.id);
    setPresetMessage(existing ? `「${trimmed}」を上書き保存しました` : `「${trimmed}」を保存しました`);
  }

  function deletePreset() {
    if (!selectedPreset || selectedPreset.builtIn) return;
    const next = userPresets.filter((p) => p.id !== selectedPreset.id);
    setUserPresets(next);
    saveUserPresets(next);
    setSelectedPresetId(BUILTIN_BUILDER_PRESETS[0].id);
    setPresetMessage(`「${selectedPreset.name}」を削除しました`);
  }

  function setWeight(key: BuilderFeatureKey, value: number) {
    const clamped = clampWeight(value);
    setWeights((prev) => ({ ...prev, [key]: clamped }));
  }

  const roiDelta =
    result.firstHalf.roi !== null && result.secondHalf.roi !== null
      ? result.secondHalf.roi - result.firstHalf.roi
      : null;

  const rangeApplied = from === days[0]?.date && to === days.at(-1)?.date;

  return (
    <section className="panel studio-builder">
      <h2>自作モデル・スライダーバックテスト</h2>
      <p className="boat-muted">
        アーカイブ特徴量の重みを調整して3連単買い目を生成し、即座に仮想バックテストします（仮想評価のみ・既存モデルや実購入には影響しません）。
      </p>

      <form
        className="studio-fields"
        onSubmit={(e) => {
          e.preventDefault();
          void load(from, to, rangeApplied);
        }}
      >
        <label>
          開始日
          <input type="date" required value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label>
          終了日
          <input type="date" required value={to} onChange={(e) => setTo(e.target.value)} />
        </label>
        <button type="submit" className="primary" disabled={!!status}>
          {rangeApplied ? "最新データに更新" : "期間を読み込む（最大31日）"}
        </button>
      </form>

      {status && (
        <div className="toolbar">
          <p role="status">{status}</p>
          <button type="button" onClick={() => requestRef.current?.abort()}>
            中止
          </button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}

      <div className="studio-builder-grid">
        <div className="studio-builder-controls">
          <div className="studio-builder-section-head">
            <h3>特徴量ウェイト（-100 〜 +100）</h3>
            <button
              type="button"
              className="secondary"
              onClick={() => setWeights({ ...DEFAULT_BUILDER_WEIGHTS })}
            >
              標準に戻す
            </button>
          </div>

          <div className="studio-sliders">
            {BUILDER_FEATURES.map(({ key, label, hint }) => (
              <div key={key} className="studio-slider-row">
                <div className="studio-slider-label">
                  <strong>{label}</strong>
                  <span className="boat-muted">{hint}</span>
                </div>
                <input
                  type="range"
                  aria-label={`${label}の重み`}
                  min={-100}
                  max={100}
                  step={1}
                  value={weights[key]}
                  onChange={(e) => setWeight(key, Number(e.target.value))}
                />
                <input
                  type="number"
                  aria-label={`${label}の重み数値`}
                  min={-100}
                  max={100}
                  step={1}
                  value={weights[key]}
                  onChange={(e) => setWeight(key, Number(e.target.value))}
                />
                <button type="button" className="secondary" onClick={() => setWeight(key, 0)}>
                  0
                </button>
              </div>
            ))}
          </div>

          <div className="studio-fields">
            <fieldset>
              <legend>買い目点数</legend>
              <div className="studio-checks">
                <label>
                  <input
                    type="radio"
                    name="builder-ticket-count"
                    checked={ticketCount === 1}
                    onChange={() => setTicketCount(1)}
                  />
                  1点（1-2-3）
                </label>
                <label>
                  <input
                    type="radio"
                    name="builder-ticket-count"
                    checked={ticketCount === 2}
                    onChange={() => setTicketCount(2)}
                  />
                  2点
                </label>
              </div>
            </fieldset>

            <fieldset disabled={ticketCount === 1}>
              <legend>2点目の組み方</legend>
              <div className="studio-checks">
                <label>
                  <input
                    type="radio"
                    name="builder-head-mode"
                    checked={headMode === "fixed"}
                    disabled={ticketCount === 1}
                    onChange={() => setHeadMode("fixed")}
                  />
                  頭固定（1-2-3, 1-3-2）
                </label>
                <label>
                  <input
                    type="radio"
                    name="builder-head-mode"
                    checked={headMode === "split"}
                    disabled={ticketCount === 1}
                    onChange={() => setHeadMode("split")}
                  />
                  頭違い（1-2-3, 2-1-3）
                </label>
              </div>
            </fieldset>
          </div>

          <div className="studio-checks">
            <label>
              <input
                type="checkbox"
                checked={requirePreCutoffEx}
                onChange={(e) => setRequirePreCutoffEx(e.target.checked)}
              />
              締切前展示ありレースのみ対象
            </label>
          </div>

          <div className="studio-presets">
            <h3>プリセット管理</h3>
            <div className="studio-fields">
              <label>
                プリセットを呼び出す
                <select value={selectedPresetId} onChange={(e) => applyPreset(e.target.value)}>
                  <optgroup label="組み込みプリセット">
                    {BUILTIN_BUILDER_PRESETS.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </optgroup>
                  {userPresets.length > 0 && (
                    <optgroup label="保存済みプリセット">
                      {userPresets.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </label>
              <button
                type="button"
                className="secondary"
                disabled={!selectedPreset || selectedPreset.builtIn}
                onClick={deletePreset}
              >
                選択中を削除
              </button>
            </div>
            <div className="studio-fields">
              <label>
                新しい名前 / 上書き保存名
                <input
                  type="text"
                  maxLength={60}
                  placeholder="例: 展示タイム重視v1"
                  value={presetName}
                  onChange={(e) => setPresetName(e.target.value)}
                />
              </label>
              <button type="button" className="primary" onClick={savePreset}>
                現在の設定を保存
              </button>
            </div>
            {presetMessage && <p className="boat-muted" role="status">{presetMessage}</p>}
          </div>
        </div>

        <div className="studio-builder-results">
          <h3>バックテスト結果（{days[0]?.date ?? "—"} 〜 {days.at(-1)?.date ?? "—"}）</h3>
          {races.length === 0 ? (
            <p className="boat-muted">期間を読み込むとここに即時計算結果が表示されます。</p>
          ) : (
            <>
              <div className="studio-cards">
                <article className="studio-card">
                  <h4>全体成績</h4>
                  <dl className="studio-metrics">
                    <div>
                      <dt>的中率</dt>
                      <dd>{pct(result.total.hitRate)}</dd>
                    </div>
                    <div>
                      <dt>回収率</dt>
                      <dd>{pct(result.total.roi)}</dd>
                    </div>
                  </dl>
                  <p>
                    n={result.total.n}R（的中 {result.total.hits}R）
                  </p>
                  <dl className="studio-detail">
                    <dt>投入額 / 受取額</dt>
                    <dd>
                      {yen(result.total.stake)} / {yen(result.total.returned)}
                    </dd>
                    <dt>仮想損益</dt>
                    <dd>{yen(result.total.net)}</dd>
                    <dt>未確定 / 除外 / 全返還</dt>
                    <dd>
                      {result.total.pending} / {result.total.excluded} / {result.total.refunded}R
                    </dd>
                  </dl>
                </article>

                <article className="studio-card">
                  <h4>前半 / 後半（過学習チェック）</h4>
                  <dl className="studio-detail">
                    <dt>前半（{result.firstHalf.from ?? "—"}〜{result.firstHalf.to ?? "—"}）</dt>
                    <dd>
                      n={result.firstHalf.n} · 的中 {pct(result.firstHalf.hitRate)} · 回収{" "}
                      <strong>{pct(result.firstHalf.roi)}</strong>
                    </dd>
                    <dt>後半（{result.secondHalf.from ?? "—"}〜{result.secondHalf.to ?? "—"}）</dt>
                    <dd>
                      n={result.secondHalf.n} · 的中 {pct(result.secondHalf.hitRate)} · 回収{" "}
                      <strong>{pct(result.secondHalf.roi)}</strong>
                    </dd>
                    <dt>後半 − 前半 回収率差</dt>
                    <dd>
                      {roiDelta === null
                        ? "—"
                        : `${roiDelta > 0 ? "+" : ""}${(roiDelta * 100).toFixed(1)} pt`}
                    </dd>
                  </dl>
                </article>
              </div>

              {result.agreements.length > 0 && (
                <details open>
                  <summary>既存モデルとの買い目一致率（逆探知用）</summary>
                  <div style={{ overflowX: "auto" }}>
                    <table>
                      <thead>
                        <tr>
                          <th>モデル</th>
                          <th>比較R</th>
                          <th>1点目一致率</th>
                          <th>買い目重複率</th>
                          <th>完全一致率</th>
                        </tr>
                      </thead>
                      <tbody>
                        {result.agreements.map((a) => (
                          <tr key={a.model}>
                            <td>{a.model}</td>
                            <td>{a.comparable}</td>
                            <td>{pct(a.exactFirstRate)}</td>
                            <td>{pct(a.anyOverlapRate)}</td>
                            <td>{pct(a.fullSetRate)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </details>
              )}

              <details open>
                <summary>場別内訳（{sortedVenues.length}場）</summary>
                <div className="studio-fields">
                  <label>
                    並び順
                    <select
                      value={venueOrder}
                      onChange={(e) => setVenueOrder(e.target.value as "roi" | "n" | "venue")}
                    >
                      <option value="roi">回収率順</option>
                      <option value="n">レース数(n)順</option>
                      <option value="venue">場コード順</option>
                    </select>
                  </label>
                </div>
                <div style={{ overflowX: "auto" }}>
                  <table>
                    <thead>
                      <tr>
                        <th>場名</th>
                        <th>n</th>
                        <th>的中</th>
                        <th>的中率</th>
                        <th>回収率</th>
                        <th>仮想損益</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sortedVenues.map((v) => (
                        <tr key={v.venue}>
                          <td>{v.venueName}</td>
                          <td>{v.n}</td>
                          <td>{v.hits}</td>
                          <td>{pct(v.hitRate)}</td>
                          <td>{pct(v.roi)}</td>
                          <td>{yen(v.net)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </details>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
