import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RuleTrialPanel } from "./RuleTrialPanel";
import type { Row } from "../../../packages/shared/src/domain";
import {
  PREDICTION_TICKET_LABELS,
  DEFAULT_PREDICTION_DESK_MODELS,
  evaluatePredictionChecklist,
  predictionDeskRaceKey,
  type PredictionDeskChatMessage,
  type PredictionDeskComparisonSummary,
  type PredictionDeskFetchResult,
  type PredictionDeskHorseInput,
  type PredictionDeskOutput,
  type PredictionDeskRaceInput,
  type PredictionDeskRevision,
} from "../../../packages/shared/src/prediction-desk";
import { PredictionDeskOptimizerSummary } from "./HorseTicketOptimizerPanel";

interface RunnerStatus {
  online: boolean;
  last_seen_at: string | null;
  worker_id: string | null;
  stale_after_ms: number;
  requeued_stale_count?: number;
  last_requeued_at?: string | null;
}

interface DeskJobSummary {
  job_id: string;
  kind?: "predict" | "chat";
  batch_id?: string | null;
  status: "queued" | "running" | "completed" | "failed";
  requested_model: string | null;
  selected_model: string | null;
  model_selection_log?: string[];
  error: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  revision_version?: number | null;
  revised?: boolean;
}

interface DeskSessionResponse {
  race_key: string;
  messages: PredictionDeskChatMessage[];
  revisions: PredictionDeskRevision[];
  active_job: DeskJobSummary | null;
  latest_job: DeskJobSummary | null;
  jobs?: DeskJobSummary[];
  comparison?: PredictionDeskComparisonSummary;
  runner?: RunnerStatus;
  real_money?: false;
  auto_weight_update?: false;
}

const QUICK_PROMPTS = [
  "馬場が稍重残りなら？",
  "相手を絞るなら？",
  "ハイペースになったら？",
  "ぷくぷくたんで組むなら？",
];

const JOB_STATUS_LABELS: Record<DeskJobSummary["status"], string> = {
  queued: "待機中 (queued)",
  running: "実行中 (running)",
  completed: "完了 (completed)",
  failed: "失敗 (failed)",
};

const PATTERN_LABELS: Record<string, string> = {
  axis1_6: "1軸6点",
  axis2: "2軸",
  dual_axis: "軸2",
  solid3_longshot3: "硬い3+ワンチャン3",
  box4: "4頭ボックス",
  pukupukutan: "ぷくぷくたん",
  custom: "カスタム",
};

const BUCKET_LABELS: Record<string, string> = {
  solid: "本線",
  longshot: "ワンチャン",
  trifecta_bonus: "三連単",
};

function asObj(v: unknown): Row {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Row) : {};
}

function asRows(v: unknown): Row[] {
  return Array.isArray(v) ? v.filter((x): x is Row => !!x && typeof x === "object" && !Array.isArray(x)) : [];
}

function asStr(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asNum(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function formatJstTime(iso: string | null | undefined): string {
  if (!iso) return "未確認";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toLocaleString("ja-JP", {
    timeZone: "Asia/Tokyo",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

/** Stored past runs, newest first. Runs on or after the race date are results the AI must not see;
 * popularity and odds of past runs stay out because odds are only looked at last. */
export function describeStoredRuns(past: Row[], raceDate: string): string | null {
  const runs = past
    .map((r) => ({ r, date: asStr(r.run_date_jst) }))
    .filter((x): x is { r: Row; date: string } => x.date !== null && x.date < raceDate)
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 3)
    .map(({ r, date }) => {
      const surface = r.surface === "dirt" ? "ダ" : r.surface === "turf" ? "芝" : "";
      const course = `${asStr(r.track) ?? ""}${surface}${asNum(r.distance_m) ? `${asNum(r.distance_m)}m` : ""}`;
      const finish = asNum(r.finish_position);
      const field = asNum(r.field_size);
      const time = asNum(r.finish_time_s);
      const last3f = asNum(r.last_3f_s);
      const corners = Array.isArray(r.corner_positions_json) ? r.corner_positions_json.join("-") : "";
      return [
        date,
        course,
        asStr(r.race_class),
        asStr(r.going),
        finish !== null ? `${finish}着${field ? `/${field}頭` : ""}` : "着順未確認",
        time ? `${time.toFixed(1)}秒` : null,
        last3f ? `上がり${last3f.toFixed(1)}` : null,
        corners ? `通過${corners}` : null,
      ].filter(Boolean).join(" ");
    });
  return runs.length > 0 ? runs.join(" / ") : null;
}

export function buildRaceInputFromDetail(
  detail: Row,
  evaluations: Row[] = [],
  research: Row | null = null,
): PredictionDeskRaceInput {
  const race = asObj(detail.race);
  // APIの詳細では、競馬場名とコースはraceではなくtrack・courseに入っている。
  const course = asObj(detail.course);
  const track = asStr(race.track) ?? asStr(asObj(detail.track).name) ?? "未確認競馬場";
  const raceNoRaw = Number(race.race_no ?? race.race_number ?? 1);
  const raceNo = Number.isInteger(raceNoRaw) && raceNoRaw >= 1 && raceNoRaw <= 12 ? raceNoRaw : 1;
  const raceName = asStr(race.race_name ?? race.name) ?? `${track}${raceNo}R`;
  const dateJst =
    asStr(race.race_date_jst) ??
    asStr(race.date_jst) ??
    new Date().toISOString().slice(0, 10);
  const rawStart = asStr(race.scheduled_start_at) ?? asStr(race.scheduled_start_at_jst);
  const scheduledStartAtJst =
    rawStart && /T.*(?:Z|[+-]\d\d:\d\d)$/.test(rawStart)
      ? rawStart
      : `${dateJst}T16:00:00+09:00`;

  const entries = asRows(detail.entries).sort(
    (a, b) => Number(a.horse_number ?? 0) - Number(b.horse_number ?? 0),
  );
  const researchHorses = asRows(research?.horses);
  const evalByHorse = new Map<number, Row>();
  for (const ev of evaluations) {
    const num = asNum(ev.horse_number);
    if (num !== null) evalByHorse.set(num, ev);
  }

  const oddsSnapshots = asRows(detail.odds_snapshots ?? detail.odds);
  const latestOddsMap = new Map<number, { odds: number; retrieved_at: string | null }>();
  for (const snap of oddsSnapshots) {
    const num = asNum(snap.horse_number);
    const oddsVal = asNum(snap.win_odds ?? snap.odds);
    if (num !== null && oddsVal !== null) {
      latestOddsMap.set(num, {
        odds: oddsVal,
        retrieved_at: asStr(snap.retrieved_at ?? snap.captured_at ?? snap.recorded_at),
      });
    }
  }

  const source = asStr(race.source ?? race.source_name);
  const sourceUrl = asStr(race.source_url);
  const retrievedAt = asStr(race.retrieved_at ?? race.captured_at ?? race.updated_at);

  const horses: PredictionDeskHorseInput[] = entries.map((e, idx) => {
    const horseNumber = Number(e.horse_number ?? idx + 1);
    const horseName =
      asStr(e.horse_name) ?? asStr(asObj(e.horse).horse_name) ?? `馬${horseNumber}`;
    const jockey =
      asStr(e.jockey_name) ?? asStr(asObj(e.jockey).jockey_name) ?? null;
    const drawNumber = asNum(e.draw_number ?? e.gate_number ?? e.post_position);
    const weightKg = asNum(e.weight_kg ?? e.carried_weight_kg);

    const rh = researchHorses.find((h) => Number(h.horse_number) === horseNumber);
    const recentRunsList = asRows(rh?.recent_runs).slice(0, 3);
    const recentRuns =
      asStr(e.recent_runs) ??
      (recentRunsList.length > 0
        ? recentRunsList
            .map((r) => {
              const finish = r.finish_position ?? r.rank ?? "?";
              const dist = r.distance_m ? `${r.distance_m}m` : "";
              const trackName = asStr(r.track) ?? "";
              return `${trackName}${dist} ${finish}着`.trim();
            })
            .join(" / ")
        : describeStoredRuns(asRows(e.past3), dateJst));

    const ev = evalByHorse.get(horseNumber);
    const indexScore =
      asNum(e.index_score ?? e.index ?? ev?.total_score ?? ev?.score) ?? null;
    const runningStyle =
      asStr(e.running_style ?? ev?.expected_position ?? rh?.running_style) ?? null;
    const aptitude = asStr(e.aptitude ?? rh?.aptitude) ?? null;
    const experienceNote = asStr(e.experience_note ?? rh?.experience_note) ?? null;
    const distanceRecord = asStr(e.distance_record ?? rh?.distance_record) ?? null;

    const oddsInfo = latestOddsMap.get(horseNumber);
    const odds = asNum(e.odds ?? e.win_odds) ?? oddsInfo?.odds ?? null;
    const horseRetrievedAt = oddsInfo?.retrieved_at ?? asStr(e.retrieved_at) ?? retrievedAt;

    const unconfirmedFields: string[] = [];
    if (odds === null) unconfirmedFields.push("odds");
    if (indexScore === null) unconfirmedFields.push("index_score");
    if (!recentRuns) unconfirmedFields.push("recent_runs");
    if (!aptitude) unconfirmedFields.push("aptitude");
    if (!runningStyle) unconfirmedFields.push("running_style");

    return {
      horse_number: horseNumber,
      horse_name: horseName,
      jockey,
      draw_number: drawNumber,
      weight_kg: weightKg,
      odds,
      index_score: indexScore,
      recent_runs: recentRuns,
      aptitude,
      running_style: runningStyle,
      experience_note: experienceNote,
      distance_record: distanceRecord,
      source: asStr(e.source) ?? source,
      retrieved_at: horseRetrievedAt,
      unconfirmed_fields: unconfirmedFields,
    };
  });

  // 馬場・天候は発走前のスナップショットにある。新しい順に、値のあるものを使う。
  const observed = asRows(detail.snapshots)
    .filter((s) => Date.parse(asStr(s.captured_at) ?? "") <= Date.parse(scheduledStartAtJst))
    .sort((a, b) => Date.parse(String(b.captured_at)) - Date.parse(String(a.captured_at)));
  const going = asStr(race.going ?? race.track_condition) ?? asStr(observed.find((s) => asStr(s.going))?.going);
  const weather = asStr(race.weather) ?? asStr(observed.find((s) => asStr(s.weather))?.weather);
  const trends = asStr(race.trends ?? race.track_bias);
  const paceNote = asStr(race.pace_note);
  const isFinalRace =
    race.is_final_race === true || /ファイナル|最終/.test(raceName);

  return {
    date_jst: dateJst,
    track,
    race_no: raceNo,
    race_name: raceName,
    scheduled_start_at_jst: scheduledStartAtJst,
    surface: asStr(race.surface ?? course.surface),
    distance_m: asNum(race.distance_m ?? course.distance_m),
    race_class: asStr(race.race_class ?? race.grade),
    is_final_race: isFinalRace,
    going,
    weather,
    trends,
    pace_note: paceNote,
    source,
    source_url: sourceUrl,
    retrieved_at: retrievedAt,
    unconfirmed_notes: [],
    horses,
  };
}

export function PredictionDeskPanel({
  detail,
  evaluations = [],
  research = null,
  api,
  active,
  onManualRegistered,
}: {
  detail: Row;
  evaluations?: Row[];
  research?: Row | null;
  api: (path: string, body?: unknown) => Promise<Row>;
  active: boolean;
  onManualRegistered?: () => void;
}) {
  const initialRaceInput = useMemo(
    () => buildRaceInputFromDetail(detail, evaluations, research),
    [detail, evaluations, research],
  );
  const [raceInput, setRaceInput] = useState<PredictionDeskRaceInput>(initialRaceInput);
  const [fetchResult, setFetchResult] = useState<PredictionDeskFetchResult | null>(null);
  const [fetchingRaceData, setFetchingRaceData] = useState(false);
  const [selectedModels, setSelectedModels] = useState<string[]>([
    ...DEFAULT_PREDICTION_DESK_MODELS,
  ]);
  const [customModelInput, setCustomModelInput] = useState("");
  const [session, setSession] = useState<DeskSessionResponse | null>(null);
  const [runner, setRunner] = useState<RunnerStatus | null>(null);
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);
  const [previewPrompt, setPreviewPrompt] = useState<string | null>(null);
  const [showPrompt, setShowPrompt] = useState(false);
  const [showEditor, setShowEditor] = useState(false);
  const [chatInput, setChatInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [registering, setRegistering] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const prevActiveStatusRef = useRef<string | null>(null);

  const raceKey = useMemo(() => predictionDeskRaceKey(raceInput), [raceInput]);
  const checklist = useMemo(() => evaluatePredictionChecklist(raceInput), [raceInput]);

  useEffect(() => {
    setRaceInput(initialRaceInput);
    setFetchResult(null);
    setPreviewPrompt(null);
    setSelectedVersion(null);
    setError("");
    setNotice("");
  }, [initialRaceInput]);

  const loadSession = useCallback(async () => {
    const [sessionRes, statusRes] = await Promise.all([
      api(`/prediction-desk/sessions?race_key=${encodeURIComponent(raceKey)}`),
      api("/prediction-desk/status").catch(() => null),
    ]);
    const typed = sessionRes as unknown as DeskSessionResponse;
    setSession(typed);
    if (typed.runner) {
      setRunner(typed.runner);
    } else if (statusRes && statusRes.runner) {
      setRunner(statusRes.runner as unknown as RunnerStatus);
    }
    const revs = Array.isArray(typed.revisions) ? typed.revisions : [];
    if (revs.length > 0) {
      setSelectedVersion((prev) => {
        if (prev !== null && revs.some((r) => r.version === prev)) return prev;
        return revs[revs.length - 1].version;
      });
    }
    return typed;
  }, [api, raceKey]);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    void loadSession()
      .then((data) => {
        if (cancelled) return;
        prevActiveStatusRef.current = data.active_job?.status ?? null;
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "予想AI窓口の状態を取得できませんでした");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [active, loadSession]);

  const activeJob = session?.active_job ?? null;
  const comparison = session?.comparison ?? null;
  const isJobActive =
    activeJob?.status === "queued" ||
    activeJob?.status === "running" ||
    (comparison?.active_count ?? 0) > 0;

  useEffect(() => {
    if (!active || !isJobActive) return;
    const timer = window.setInterval(() => {
      void loadSession()
        .then((data) => {
          const prev = prevActiveStatusRef.current;
          const next = data.active_job?.status ?? null;
          prevActiveStatusRef.current = next;
          if ((prev === "queued" || prev === "running") && !next) {
            const latest = data.revisions?.[data.revisions.length - 1];
            if (latest) setSelectedVersion(latest.version);
            if (data.latest_job?.status === "completed") {
              setNotice("予想AIジョブが完了しました。");
            } else if (data.latest_job?.status === "failed") {
              setError(`予想AIジョブが失敗しました: ${data.latest_job.error ?? "不明なエラー"}`);
            }
          }
        })
        .catch(() => {});
    }, 2000);
    return () => window.clearInterval(timer);
  }, [active, isJobActive, loadSession]);

  const revisions = useMemo(() => session?.revisions ?? [], [session]);
  const currentRevision = useMemo(() => {
    if (revisions.length === 0) return null;
    if (selectedVersion !== null) {
      return revisions.find((r) => r.version === selectedVersion) ?? revisions[revisions.length - 1];
    }
    return revisions[revisions.length - 1];
  }, [revisions, selectedVersion]);

  const messages = session?.messages ?? [];

  async function handleFetchRaceData() {
    setFetchingRaceData(true);
    setError("");
    setNotice("");
    try {
      const raceObj = asObj(detail.race);
      const raceId = asStr(raceObj.race_id);
      const snapshotId = asStr(detail.snapshot_id ?? asObj(detail.snapshot).snapshot_id);
      const res = (await api("/prediction-desk/fetch-race-data", {
        race_id: raceId,
        snapshot_id: snapshotId,
        date_jst: raceInput.date_jst,
        track: raceInput.track,
        race_no: raceInput.race_no,
      })) as unknown as PredictionDeskFetchResult;
      if (res && res.race_input) {
        setRaceInput(res.race_input);
        setFetchResult(res);
        setPreviewPrompt(null);
        const missingCount = res.unconfirmed_summary?.length ?? 0;
        setNotice(
          missingCount > 0
            ? `レースデータを取得しました（未確認項目 ${missingCount}件を明示）。`
            : "レースデータ（出走表・オッズ・指数・馬場・傾向）を取得しました。",
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "レースデータ自動取得に失敗しました");
    } finally {
      setFetchingRaceData(false);
    }
  }

  function handleToggleModel(model: string) {
    setSelectedModels((prev) =>
      prev.includes(model) ? prev.filter((m) => m !== model) : [...prev, model],
    );
  }

  function handleAddCustomModel() {
    const trimmed = customModelInput.trim();
    if (!trimmed) return;
    setSelectedModels((prev) => (prev.includes(trimmed) ? prev : [...prev, trimmed]));
    setCustomModelInput("");
  }

  async function handleRunBatch() {
    if (selectedModels.length === 0) {
      setError("同時実行するモデルを1つ以上選択してください。");
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await api("/prediction-desk/batch", {
        race_input: raceInput,
        models: selectedModels,
        producer: "prediction-desk",
        register_manual_record: false,
      });
      const count = Array.isArray(res.jobs) ? res.jobs.length : selectedModels.length;
      setNotice(
        `複数AI同時実行バッチを投入しました (${count}モデル / batch_id=${String(res.batch_id ?? "-")})。`,
      );
      prevActiveStatusRef.current = "queued";
      await loadSession();
    } catch (err) {
      setError(err instanceof Error ? err.message : "複数AI同時実行の投入に失敗しました");
    } finally {
      setBusy(false);
    }
  }

  async function handleRequeueJob(jobId: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await api(`/prediction-desk/jobs/${encodeURIComponent(jobId)}/requeue`, {});
      setNotice(`ジョブを再投入しました (${jobId})。`);
      prevActiveStatusRef.current = "queued";
      await loadSession();
    } catch (err) {
      setError(err instanceof Error ? err.message : "ジョブ再投入に失敗しました");
    } finally {
      setBusy(false);
    }
  }

  async function handlePreviewPrompt() {
    setBusy(true);
    setError("");
    try {
      const res = await api("/prediction-desk/preview", { race_input: raceInput });
      setPreviewPrompt(String(res.prompt ?? ""));
      setShowPrompt(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "プレビュー取得に失敗しました");
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateJob() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const job = await api("/prediction-desk/jobs", {
        race_input: raceInput,
        producer: "prediction-desk",
        register_manual_record: true,
      });
      setNotice(`予想ジョブを作成しました (${String(job.job_id)})。ローカルランナーの応答を待機中です。`);
      prevActiveStatusRef.current = "queued";
      await loadSession();
    } catch (err) {
      setError(err instanceof Error ? err.message : "予想ジョブの作成に失敗しました");
    } finally {
      setBusy(false);
    }
  }

  async function handleSendChat(textOverride?: string) {
    const message = (textOverride ?? chatInput).trim();
    if (!message || isJobActive) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await api("/prediction-desk/chat", {
        race_key: raceKey,
        race_input: raceInput,
        message,
        register_manual_record: false,
      });
      setChatInput("");
      prevActiveStatusRef.current = "queued";
      setNotice("チャット質問を送信しました。ローカルランナーの応答を待機中です。");
      await loadSession();
    } catch (err) {
      setError(err instanceof Error ? err.message : "チャット送信に失敗しました");
    } finally {
      setBusy(false);
    }
  }

  async function handleRegisterRevision(rev: PredictionDeskRevision) {
    setRegistering(true);
    setError("");
    setNotice("");
    try {
      await api("/prediction-desk/revisions/register", {
        race_key: raceKey,
        version: rev.version,
      });
      setNotice(`v${rev.version} を manual record に登録しました。精算・レビューは既存フローから利用できます。`);
      await loadSession();
      onManualRegistered?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "manual record登録に失敗しました");
    } finally {
      setRegistering(false);
    }
  }

  const displayedOutput: PredictionDeskOutput | null = currentRevision?.output ?? null;

  return (
    <div className="prediction-desk-root" style={{ display: "grid", gap: 14 }}>
      {/* ヘッダー・安全制約・ランナー稼働状態 */}
      <section className="panel">
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
          }}
        >
          <div>
            <h2 style={{ margin: 0 }}>予想AI窓口（TurfLab）</h2>
            <p className="muted" style={{ margin: "4px 0 0", fontSize: 12 }}>
              三連複基本・指数×経験・オッズ最後参照 ／ 仮想記録専用（<code>real_money: false</code>）・自動重み変更なし
            </p>
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
            <span
              className="badge"
              style={{
                background: runner?.online ? "#123f2b" : "#4a3310",
                color: runner?.online ? "#7ce8b0" : "#ffd27d",
                padding: "4px 10px",
                borderRadius: 999,
                fontSize: 12,
                fontWeight: 600,
              }}
            >
              {runner?.online ? "ランナー稼働中" : "ランナー未起動（待機中）"}
            </span>
            <span
              className="badge"
              style={{
                background: checklist.is_provisional ? "#4a3310" : "#123f2b",
                color: checklist.is_provisional ? "#ffd27d" : "#7ce8b0",
                padding: "4px 10px",
                borderRadius: 999,
                fontSize: 12,
                fontWeight: 600,
              }}
            >
              {checklist.is_provisional ? "暫定（不足データあり）" : "データ充足"}
            </span>
            {raceInput.is_final_race && (
              <span
                className="badge"
                style={{
                  background: "#3b1f47",
                  color: "#e6b8ff",
                  padding: "4px 10px",
                  borderRadius: 999,
                  fontSize: 12,
                }}
              >
                ファイナル別枠（学習除外）
              </span>
            )}
          </div>
        </div>

        {!runner?.online && (
          <div
            style={{
              marginTop: 10,
              padding: "10px 12px",
              borderRadius: 8,
              border: "1px solid rgba(255, 210, 125, 0.4)",
              background: "rgba(255, 210, 125, 0.08)",
              fontSize: 12,
            }}
          >
            <strong>ローカルランナーが動いていません。</strong>{" "}
            {runner?.last_seen_at
              ? `最終確認: ${formatJstTime(runner.last_seen_at)} (${runner.worker_id ?? "unknown"})`
              : "まだハートビートを受信していません。"}
            <div style={{ marginTop: 4 }}>
              起動コマンド:{" "}
              <code style={{ userSelect: "all" }}>
                npx tsx scripts/prediction-desk-runner.ts --worker --loop
              </code>
            </div>
          </div>
        )}

        {checklist.is_provisional && (
          <div
            role="alert"
            style={{
              marginTop: 10,
              padding: "10px 12px",
              borderRadius: 8,
              border: "1px solid rgba(255, 190, 92, 0.5)",
              background: "rgba(255, 190, 92, 0.1)",
              fontSize: 12,
            }}
          >
            <strong>暫定判定: チェックリストに不足があります（推測で埋めずに実行します）</strong>
            <div style={{ marginTop: 4 }}>{checklist.missing_items.join(" / ")}</div>
          </div>
        )}

        {error && (
          <div
            role="alert"
            style={{
              marginTop: 10,
              padding: "8px 12px",
              borderRadius: 8,
              border: "1px solid rgba(255, 107, 107, 0.5)",
              background: "rgba(255, 107, 107, 0.1)",
              color: "#ff9b9b",
              fontSize: 12,
            }}
          >
            {error}
          </div>
        )}
        {notice && (
          <div
            style={{
              marginTop: 10,
              padding: "8px 12px",
              borderRadius: 8,
              border: "1px solid rgba(124, 232, 176, 0.4)",
              background: "rgba(124, 232, 176, 0.08)",
              color: "#9ef0c5",
              fontSize: 12,
            }}
          >
            {notice}
          </div>
        )}

        {/* アクションボタン */}
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 12 }}>
          <button
            type="button"
            disabled={busy || fetchingRaceData}
            onClick={() => void handleFetchRaceData()}
          >
            {fetchingRaceData ? "データ取得中..." : "レースデータ自動取得"}
          </button>
          <button
            type="button"
            className="primary"
            disabled={busy || isJobActive || raceInput.horses.length === 0}
            onClick={() => void handleCreateJob()}
          >
            {isJobActive ? "ジョブ実行中..." : "予想を実行"}
          </button>
          <button
            type="button"
            disabled={busy || isJobActive || raceInput.horses.length === 0 || selectedModels.length === 0}
            onClick={() => void handleRunBatch()}
          >
            複数AIで同時実行 ({selectedModels.length})
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handlePreviewPrompt()}
          >
            プロンプトをプレビュー
          </button>
          <button
            type="button"
            onClick={() => setShowEditor((v) => !v)}
          >
            {showEditor ? "条件入力を閉じる" : "馬場・傾向・出典を補完"}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void loadSession()}
          >
            状態を更新
          </button>
        </div>

        {/* 複数AIモデル選択 */}
        <div
          style={{
            marginTop: 10,
            padding: "8px 10px",
            borderRadius: 8,
            border: "1px solid rgba(255,255,255,0.1)",
            display: "flex",
            flexWrap: "wrap",
            gap: 8,
            alignItems: "center",
            fontSize: 12,
          }}
        >
          <strong>比較モデル:</strong>
          {Array.from(
            new Set([...DEFAULT_PREDICTION_DESK_MODELS, ...selectedModels]),
          ).map((model) => (
            <label
              key={model}
              style={{ display: "inline-flex", alignItems: "center", gap: 4, cursor: "pointer" }}
            >
              <input
                type="checkbox"
                checked={selectedModels.includes(model)}
                onChange={() => handleToggleModel(model)}
              />
              <code>{model}</code>
            </label>
          ))}
          <input
            type="text"
            placeholder="モデル追加（例: gpt-5.4）"
            value={customModelInput}
            onChange={(e) => setCustomModelInput(e.target.value)}
            style={{ width: 170, fontSize: 12 }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                handleAddCustomModel();
              }
            }}
          />
          <button type="button" onClick={handleAddCustomModel} style={{ fontSize: 11 }}>
            追加
          </button>
        </div>

        {/* ジョブ状態表示 */}
        {(activeJob || session?.latest_job) && (
          <div
            style={{
              marginTop: 10,
              padding: "8px 12px",
              borderRadius: 8,
              border: "1px solid rgba(255,255,255,0.12)",
              fontSize: 12,
            }}
          >
            {(() => {
              const j = activeJob ?? session!.latest_job!;
              return (
                <>
                  <strong>最新ジョブ:</strong> <code>{j.job_id}</code> ·{" "}
                  <span>種別: {j.kind === "chat" ? "チャット/改訂" : "初回予想"}</span> ·{" "}
                  <strong>{JOB_STATUS_LABELS[j.status]}</strong>
                  {j.selected_model && <> · モデル: <code>{j.selected_model}</code></>}
                  {j.error && <span style={{ color: "#ff9b9b" }}> · エラー: {j.error}</span>}
                  {j.model_selection_log && j.model_selection_log.length > 0 && (
                    <div className="muted" style={{ marginTop: 4 }}>
                      モデル選択ログ: {j.model_selection_log.join(" → ")}
                    </div>
                  )}
                </>
              );
            })()}
          </div>
        )}
      </section>

      {/* チェックリスト + 条件補完フォーム */}
      <section className="panel">
        <h3>データ表プレビュー・チェックリスト</h3>
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: 6,
            marginBottom: 10,
            fontSize: 12,
          }}
        >
          {checklist.items.map((item) => (
            <span
              key={item.key}
              style={{
                padding: "3px 8px",
                borderRadius: 6,
                border: item.present
                  ? "1px solid rgba(124,232,176,0.4)"
                  : "1px solid rgba(255,190,92,0.5)",
                background: item.present
                  ? "rgba(124,232,176,0.08)"
                  : "rgba(255,190,92,0.08)",
              }}
            >
              {item.present ? "✓" : "!"} {item.label}: {item.detail}
            </span>
          ))}
        </div>

        <div className="muted" style={{ fontSize: 12, marginBottom: 8 }}>
          馬場: <strong>{raceInput.going ?? "未確認"}</strong> / 天候:{" "}
          <strong>{raceInput.weather ?? "未確認"}</strong> / 傾向:{" "}
          <strong>{raceInput.trends ?? "未確認"}</strong> / 出典:{" "}
          <strong>{raceInput.source ?? raceInput.source_url ?? "未確認"}</strong> / 取得時刻:{" "}
          <strong>{formatJstTime(raceInput.retrieved_at)}</strong>
        </div>

        {fetchResult && (
          <div
            style={{
              marginBottom: 10,
              padding: "8px 10px",
              borderRadius: 8,
              border: "1px solid rgba(255,255,255,0.14)",
              fontSize: 12,
              display: "grid",
              gap: 6,
            }}
          >
            <div>
              <strong>自動取得元サマリー</strong>（取得時刻: {formatJstTime(fetchResult.fetched_at)}）
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {fetchResult.sources.map((s) => {
                const bg =
                  s.status === "ok"
                    ? "rgba(124,232,176,0.12)"
                    : s.status === "partial"
                      ? "rgba(255,210,125,0.12)"
                      : "rgba(255,107,107,0.12)";
                const border =
                  s.status === "ok"
                    ? "rgba(124,232,176,0.45)"
                    : s.status === "partial"
                      ? "rgba(255,210,125,0.45)"
                      : "rgba(255,107,107,0.45)";
                return (
                  <span
                    key={s.key}
                    style={{
                      padding: "3px 8px",
                      borderRadius: 6,
                      background: bg,
                      border: `1px solid ${border}`,
                    }}
                  >
                    {s.label}: {s.detail}
                    {s.source ? ` [${s.source}]` : ""}
                    {s.retrieved_at ? ` @${formatJstTime(s.retrieved_at)}` : " [取得時刻:未確認]"}
                  </span>
                );
              })}
            </div>
            {fetchResult.unconfirmed_summary.length > 0 && (
              <div style={{ color: "#ffd27d" }}>
                未確認項目（推測で埋めていません）: {fetchResult.unconfirmed_summary.join(" / ")}
              </div>
            )}
          </div>
        )}

        {showEditor && (
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
              gap: 8,
              padding: 10,
              marginBottom: 12,
              borderRadius: 8,
              border: "1px solid rgba(255,255,255,0.12)",
            }}
          >
            <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
              馬場状態
              <input
                type="text"
                placeholder="例: 稍重 / 良"
                value={raceInput.going ?? ""}
                onChange={(e) =>
                  setRaceInput((prev) => ({
                    ...prev,
                    going: e.target.value.trim() || null,
                  }))
                }
              />
            </label>
            <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
              天候
              <input
                type="text"
                placeholder="例: 晴 / 曇"
                value={raceInput.weather ?? ""}
                onChange={(e) =>
                  setRaceInput((prev) => ({
                    ...prev,
                    weather: e.target.value.trim() || null,
                  }))
                }
              />
            </label>
            <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
              当日傾向・トラックバイアス
              <input
                type="text"
                placeholder="例: 内前有利・持続戦"
                value={raceInput.trends ?? ""}
                onChange={(e) =>
                  setRaceInput((prev) => ({
                    ...prev,
                    trends: e.target.value.trim() || null,
                  }))
                }
              />
            </label>
            <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
              ペースメモ
              <input
                type="text"
                placeholder="例: 逃げ1頭でややスロー想定"
                value={raceInput.pace_note ?? ""}
                onChange={(e) =>
                  setRaceInput((prev) => ({
                    ...prev,
                    pace_note: e.target.value.trim() || null,
                  }))
                }
              />
            </label>
            <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
              出典
              <input
                type="text"
                placeholder="例: NAR公式出馬表"
                value={raceInput.source ?? ""}
                onChange={(e) =>
                  setRaceInput((prev) => ({
                    ...prev,
                    source: e.target.value.trim() || null,
                  }))
                }
              />
            </label>
            <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
              取得時刻 (ISO)
              <input
                type="text"
                placeholder="例: 2026-12-26T14:30:00+09:00"
                value={raceInput.retrieved_at ?? ""}
                onChange={(e) =>
                  setRaceInput((prev) => ({
                    ...prev,
                    retrieved_at: e.target.value.trim() || null,
                  }))
                }
              />
            </label>
          </div>
        )}

        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>馬番</th>
                <th>馬名</th>
                <th>騎手</th>
                <th>枠/斤量</th>
                <th>指数</th>
                <th>脚質</th>
                <th>近走</th>
                <th>適性</th>
                <th>未確認</th>
                <th>オッズ（最後参照）</th>
              </tr>
            </thead>
            <tbody>
              {raceInput.horses.map((h) => (
                <tr key={h.horse_number}>
                  <td>{h.horse_number}</td>
                  <td>{h.horse_name}</td>
                  <td>{h.jockey ?? "未確認"}</td>
                  <td>
                    {h.draw_number ?? "未確認"} / {h.weight_kg ?? "未確認"}
                  </td>
                  <td>{h.index_score ?? "未確認"}</td>
                  <td>{h.running_style ?? "未確認"}</td>
                  <td>{h.recent_runs ?? "未確認"}</td>
                  <td>{h.aptitude ?? "未確認"}</td>
                  <td style={{ fontSize: 11 }}>
                    {h.unconfirmed_fields.length > 0
                      ? h.unconfirmed_fields.join(", ")
                      : "なし"}
                  </td>
                  <td>{h.odds !== null ? `${h.odds}倍` : "未確認"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {showPrompt && previewPrompt && (
          <div style={{ marginTop: 12 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong>組み立てプロンプト（オッズは末尾に分離）</strong>
              <button type="button" onClick={() => setShowPrompt(false)}>
                閉じる
              </button>
            </div>
            <pre
              style={{
                maxHeight: 320,
                overflow: "auto",
                padding: 10,
                marginTop: 6,
                borderRadius: 8,
                fontSize: 11,
                background: "rgba(0,0,0,0.28)",
                whiteSpace: "pre-wrap",
              }}
            >
              {previewPrompt}
            </pre>
          </div>
        )}
      </section>

      {/* 複数AI比較表示 */}
      {comparison && comparison.items.length > 0 && (
        <section className="panel">
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 8,
              marginBottom: 8,
            }}
          >
            <h3 style={{ margin: 0 }}>複数AI比較表示（{comparison.items.length}モデル）</h3>
            <span className="muted" style={{ fontSize: 12 }}>
              完了 {comparison.completed_count} / 実行・待機 {comparison.active_count} / 失敗{" "}
              {comparison.failed_count}
            </span>
          </div>

          {comparison.completed_count >= 2 && (
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: 6,
                marginBottom: 10,
                fontSize: 12,
              }}
            >
              <span
                style={{
                  padding: "3px 8px",
                  borderRadius: 6,
                  background: "rgba(124,232,176,0.12)",
                  border: "1px solid rgba(124,232,176,0.4)",
                }}
              >
                一致した軸:{" "}
                {comparison.unanimous_axis.length > 0
                  ? comparison.unanimous_axis.map((n) => `${n}番`).join("・")
                  : "なし"}
              </span>
              <span
                style={{
                  padding: "3px 8px",
                  borderRadius: 6,
                  background: "rgba(255,210,125,0.12)",
                  border: "1px solid rgba(255,210,125,0.4)",
                }}
              >
                評価が割れた馬:{" "}
                {comparison.split_horses.length > 0
                  ? comparison.split_horses.map((n) => `${n}番`).join("・")
                  : "なし"}
              </span>
              <span
                style={{
                  padding: "3px 8px",
                  borderRadius: 6,
                  background: "rgba(96,165,250,0.12)",
                  border: "1px solid rgba(96,165,250,0.4)",
                }}
              >
                共通買い目:{" "}
                {comparison.common_bet_keys.length > 0
                  ? comparison.common_bet_keys
                      .map((k) => k.replace("trio:", "三連複 ").replace("trifecta:", "三連単 "))
                      .join(", ")
                  : "なし"}
              </span>
            </div>
          )}

          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>モデル</th>
                  <th>状態</th>
                  <th>パターン</th>
                  <th>軸</th>
                  <th>相手</th>
                  <th>ワンチャン</th>
                  <th>点数 / 仮想額</th>
                  <th>暫定</th>
                  <th>操作 / 根拠</th>
                </tr>
              </thead>
              <tbody>
                {comparison.items.map((item) => (
                  <tr key={item.job_id}>
                    <td>
                      <code>{item.model_label}</code>
                    </td>
                    <td>{JOB_STATUS_LABELS[item.status]}</td>
                    <td>
                      {item.bet_pattern
                        ? (PATTERN_LABELS[item.bet_pattern] ?? item.bet_pattern)
                        : "-"}
                    </td>
                    <td>
                      {item.axis.length > 0
                        ? item.axis.map((p) => `${p.horse_number}番${p.horse_name}`).join("・")
                        : "-"}
                    </td>
                    <td>
                      {item.partners.length > 0
                        ? item.partners.map((p) => `${p.horse_number}番`).join("・")
                        : "-"}
                    </td>
                    <td>
                      {item.longshots.length > 0
                        ? item.longshots.map((p) => `${p.horse_number}番`).join("・")
                        : "-"}
                    </td>
                    <td>
                      {item.status === "completed"
                        ? `${item.bets.length}点 / ${item.total_amount_yen}円`
                        : "-"}
                    </td>
                    <td>
                      {item.is_provisional === null
                        ? "-"
                        : item.is_provisional
                          ? "暫定"
                          : "確定"}
                    </td>
                    <td style={{ fontSize: 12 }}>
                      {item.status === "failed" ? (
                        <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                          <span style={{ color: "#ff9b9b" }}>{item.error ?? "失敗"}</span>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleRequeueJob(item.job_id)}
                            style={{ fontSize: 11 }}
                          >
                            再投入
                          </button>
                        </div>
                      ) : item.revision_version ? (
                        <button
                          type="button"
                          onClick={() => setSelectedVersion(item.revision_version)}
                          style={{ fontSize: 11 }}
                        >
                          v{item.revision_version}を表示
                        </button>
                      ) : (
                        <span className="muted">
                          {item.rationale ? item.rationale.slice(0, 48) : "待機中"}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* 予想結果表示（版切替 & manual record接続） */}
      {displayedOutput && currentRevision && (
        <section className="panel">
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 8,
              marginBottom: 10,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <h3 style={{ margin: 0 }}>
                予想結果 v{currentRevision.version}
                {displayedOutput.is_provisional ? "（暫定）" : ""}
              </h3>
              <span className="muted" style={{ fontSize: 12 }}>
                {PATTERN_LABELS[displayedOutput.bet_pattern] ?? displayedOutput.bet_pattern} ·{" "}
                {currentRevision.kind === "chat" ? "チャット改訂" : "初回予想"}
                {currentRevision.selected_model && ` · ${currentRevision.selected_model}`}
              </span>
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              {revisions.length > 1 && (
                <select
                  aria-label="予想版を選択"
                  value={currentRevision.version}
                  onChange={(e) => setSelectedVersion(Number(e.target.value))}
                >
                  {revisions.map((r) => (
                    <option key={r.version} value={r.version}>
                      v{r.version}（{r.kind === "chat" ? "改訂" : "初回"}）
                    </option>
                  ))}
                </select>
              )}
              {currentRevision.manual_record_result ? (
                <span
                  style={{
                    fontSize: 12,
                    padding: "4px 8px",
                    borderRadius: 6,
                    border: "1px solid rgba(124,232,176,0.4)",
                    color: "#7ce8b0",
                  }}
                >
                  manual record 登録済み
                </span>
              ) : (
                <button
                  type="button"
                  disabled={registering}
                  onClick={() => void handleRegisterRevision(currentRevision)}
                >
                  {registering ? "登録中..." : `v${currentRevision.version}をmanual recordに登録`}
                </button>
              )}
            </div>
          </div>

          <div style={{ display: "grid", gap: 10, fontSize: 13 }}>
            <div>
              <strong>軸:</strong>{" "}
              {displayedOutput.axis
                .map((p) => `${p.horse_number}番 ${p.horse_name}（${p.reason}）`)
                .join(" / ")}
            </div>
            <div>
              <strong>相手:</strong>{" "}
              {displayedOutput.partners.length > 0
                ? displayedOutput.partners
                    .map((p) => `${p.horse_number}番 ${p.horse_name}（${p.reason}）`)
                    .join(" / ")
                : "なし"}
            </div>
            <div>
              <strong>ワンチャン:</strong>{" "}
              {displayedOutput.longshots.length > 0
                ? displayedOutput.longshots
                    .map((p) => `${p.horse_number}番 ${p.horse_name}（${p.reason}）`)
                    .join(" / ")
                : "なし"}
            </div>

            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>券種</th>
                    <th>区分</th>
                    <th>組合せ</th>
                    <th>仮想金額</th>
                    <th>根拠</th>
                  </tr>
                </thead>
                <tbody>
                  {displayedOutput.bets.map((b, idx) => (
                    <tr key={`${b.ticket_type}-${b.selections.join("-")}-${idx}`}>
                      <td>{PREDICTION_TICKET_LABELS[b.ticket_type] ?? b.ticket_type}</td>
                      <td>{BUCKET_LABELS[b.bucket] ?? b.bucket}</td>
                      <td>{b.selections.join("-")}</td>
                      <td>{b.suggested_amount_yen}円</td>
                      <td>{b.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div>
              <strong>傾向:</strong> {displayedOutput.trend_summary}
            </div>
            <div>
              <strong>展開 ({displayedOutput.pace_scenario.pace}):</strong>{" "}
              {displayedOutput.pace_scenario.summary}
            </div>
            <div>
              <strong>根拠:</strong> {displayedOutput.rationale}
            </div>
            {displayedOutput.risks.length > 0 && (
              <div>
                <strong>リスク:</strong> {displayedOutput.risks.join(" / ")}
              </div>
            )}
            {displayedOutput.missing_data.length > 0 && (
              <div style={{ color: "#ffd27d" }}>
                <strong>不足データ（暫定理由）:</strong> {displayedOutput.missing_data.join(" / ")}
              </div>
            )}
            {!!displayedOutput.horse_assessments?.length && (
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>馬番</th><th>能力上限</th><th>安定性</th><th>距離適性</th><th>条件適性</th><th>根拠・シナリオ</th>
                    </tr>
                  </thead>
                  <tbody>
                    {displayedOutput.horse_assessments.map((a) => (
                      <tr key={a.horse_number}>
                        <td>{a.horse_number}</td><td>{a.ability_ceiling}</td><td>{a.consistency}</td>
                        <td>{a.distance_fit}</td><td>{a.condition_fit}</td>
                        <td>{a.ceiling_evidence} / {a.consistency_evidence} / 好走: {a.scenario} / リスク: {a.risk}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {displayedOutput.pattern_warnings.length > 0 && (
              <div style={{ color: "#ffd27d" }}>
                <strong>パターン警告:</strong> {displayedOutput.pattern_warnings.join(" / ")}
              </div>
            )}
            <div className="muted" style={{ fontSize: 12 }}>
              学習除外ルール: 三連複払戻11,000円超は除外 ／ ファイナルレースは別枠 ／ モデル重み自動変更なし
            </div>
          </div>
          <PredictionDeskOptimizerSummary
            horses={raceInput.horses
              .filter((h) => h.index_score !== null)
              .map((h) => ({
                horse_number: h.horse_number,
                score: h.index_score ?? 50,
                running_style: "unknown" as const,
              }))}
          />
        </section>
      )}

      <RuleTrialPanel
        raceInput={raceInput}
        raceKey={raceKey}
        api={api}
        active={active}
        refreshKey={session?.latest_job ? `${session.latest_job.job_id}:${session.latest_job.status}` : ""}
      />

      {/* 語り合えるチャット UI */}
      <section className="panel">
        <h3>予想AIチャット（質問・反論・条件変更・買い目改訂）</h3>
        <p className="muted" style={{ fontSize: 12, marginTop: 0 }}>
          ルール集 + システムプロンプト + レースデータ表 + 会話履歴を文脈に再回答／買い目改訂を行います。改訂版は版（v2, v3...）として保存されます。
        </p>

        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 10 }}>
          {QUICK_PROMPTS.map((q) => (
            <button
              key={q}
              type="button"
              disabled={busy || isJobActive}
              onClick={() => void handleSendChat(q)}
              style={{ fontSize: 12 }}
            >
              {q}
            </button>
          ))}
        </div>

        <div
          style={{
            display: "grid",
            gap: 8,
            maxHeight: 340,
            overflowY: "auto",
            padding: 8,
            borderRadius: 8,
            border: "1px solid rgba(255,255,255,0.1)",
            marginBottom: 10,
          }}
        >
          {messages.length === 0 ? (
            <p className="muted" style={{ margin: 0, fontSize: 12 }}>
              まだ会話はありません。まずは「予想を実行」するか、下の入力欄から条件変更や質問を送ってください。
            </p>
          ) : (
            messages.map((m) => (
              <article
                key={m.id}
                style={{
                  padding: "8px 10px",
                  borderRadius: 8,
                  background:
                    m.role === "user"
                      ? "rgba(96, 165, 250, 0.14)"
                      : "rgba(255, 255, 255, 0.05)",
                  justifySelf: m.role === "user" ? "end" : "stretch",
                  maxWidth: m.role === "user" ? "85%" : "100%",
                  fontSize: 13,
                  whiteSpace: "pre-wrap",
                }}
              >
                <div
                  className="muted"
                  style={{
                    display: "flex",
                    gap: 8,
                    fontSize: 11,
                    marginBottom: 4,
                    alignItems: "center",
                  }}
                >
                  <strong>{m.role === "user" ? "あなた" : "予想AI"}</strong>
                  {m.version && (
                    <button
                      type="button"
                      onClick={() => setSelectedVersion(m.version)}
                      style={{ fontSize: 11, padding: "1px 6px" }}
                    >
                      v{m.version} を表示
                    </button>
                  )}
                  {m.model && <span>{m.model}</span>}
                  <span>{formatJstTime(m.created_at)}</span>
                </div>
                <div>{m.content}</div>
              </article>
            ))
          )}
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void handleSendChat();
          }}
          style={{ display: "grid", gap: 8 }}
        >
          <textarea
            rows={2}
            placeholder="例: 馬場が稍重残りなら？ / 相手を3頭に絞るなら？ / 2番が競られたらどう変わる？"
            value={chatInput}
            onChange={(e) => setChatInput(e.target.value)}
            disabled={busy || isJobActive}
          />
          <div style={{ display: "flex", justifyContent: "flex-end" }}>
            <button
              type="submit"
              className="primary"
              disabled={busy || isJobActive || !chatInput.trim()}
            >
              {isJobActive ? "応答待ち..." : "送信して相談・改訂"}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
