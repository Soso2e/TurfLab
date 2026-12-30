import { useEffect, useRef, useState } from "react";
import { obj, rows, type Row } from "../../../packages/shared/src/domain";

export function LocalPredictionStatus({
  api,
}: {
  api: (path: string, body?: unknown) => Promise<Row>;
}) {
  const [state, setState] = useState<Row>();
  const [savingControl, setSavingControl] = useState(false);
  const [controlError, setControlError] = useState<string>();
  const latest = useRef(api);
  latest.current = api;
  const load = async () => {
    try {
      const value = await latest.current("/local-predictions/status");
      setState(value);
    } catch {
      setState({ status: "unavailable" });
    }
  };
  useEffect(() => {
    let active = true;
    const poll = async () => {
      try {
        const value = await latest.current("/local-predictions/status");
        if (active) setState(value);
      } catch {
        if (active) setState({ status: "unavailable" });
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 30_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);
  const isPaused = Boolean(state?.paused);
  const togglePaused = async () => {
    setSavingControl(true);
    setControlError(undefined);
    try {
      await latest.current("/local-predictions/control", {
        paused: !isPaused,
        updated_by: "ui",
      });
      await load();
    } catch (error) {
      setControlError(error instanceof Error ? error.message : "操作に失敗しました");
    } finally {
      setSavingControl(false);
    }
  };
  const stale =
    state?.checked_at &&
    Date.now() - Date.parse(String(state.checked_at)) > 20 * 60_000;
  const checkedAt = typeof state?.checked_at === "string"
    ? new Date(state.checked_at).toLocaleString("ja-JP", {
        timeZone: "Asia/Tokyo", month: "numeric", day: "numeric",
        hour: "2-digit", minute: "2-digit",
      })
    : "未確認";
  const reference = obj(state?.last_reference ?? {});
  const saved = rows(reference.races ?? []).filter((r) => r.status === "pack_ready").length;
  return (
    <section className="sync-status">
      <h3>ローカル自動予想</h3>
      <p>
        {isPaused
          ? "一時停止中（Codex / Antigravity 自動収集・予想を停止中）"
          : stale
            ? "稼働確認待ち"
            : state?.status === "healthy"
              ? "処理サイクル正常"
              : state?.status === "running"
                ? "実行中 · " + String(state.stage)
                : state?.status === "paused"
                  ? "一時停止中（Codex / Antigravity 停止）"
                  : state?.status === "failed"
                    ? "処理を確認してください"
                    : "未接続"}
      </p>
      <div className="actions">
        <button
          type="button"
          className={isPaused ? "primary" : "secondary"}
          disabled={savingControl || state == null}
          onClick={() => void togglePaused()}
        >
          {savingControl
            ? "切替中..."
            : isPaused
              ? "自動収集・予想を再開"
              : "自動収集・予想を停止"}
        </button>
      </div>
      {controlError && <p className="error">{controlError}</p>}
      {isPaused && (stale || state?.status === "disabled") && (
        <p>※ ワーカープロセス自体が停止中の場合は、PC側で npm run predictions:start が必要です。</p>
      )}
      <p>
        最終確認 {checkedAt}
        {state?.success != null && <> ／ 正式予想保存 {String(state.success)}件</>}
      </p>
      {reference.path && <p>直近の調査 · 固定入力 {saved}レース</p>}
      {rows(state?.race_stages ?? []).length > 0 && (
        <details open>
          <summary>レースの段階 {rows(state?.race_stages ?? []).length}R</summary>
          {rows(state?.race_stages ?? []).map((item, i) => (
            <p key={i}>
              {item.race_number != null && <>{String(item.race_number)}R </>}
              {item.name != null && <>{String(item.name)} · </>}
              段階{String(item.stage)} {String(item.label)} — {String(item.detail)}
            </p>
          ))}
        </details>
      )}
      {state?.error && (
        <p>
          {String(state.error)}
          {state.detail != null && <> · {String(state.detail)}</>}
        </p>
      )}
      {state?.learning != null && (
        <details>
          <summary>
            学習の記録 {String(obj(state.learning).races ?? 0)}R ／ 1番手単勝の回収率{" "}
            {obj(obj(state.learning).top1_flat_win).return_rate == null
              ? "未算出"
              : `${Math.round(Number(obj(obj(state.learning).top1_flat_win).return_rate) * 100)}%`}
          </summary>
          <p>判定: {String(obj(obj(state.learning).top1_flat_win).verdict ?? "標本不足")}</p>
          <p>的中狙い600円 {String(obj(obj(state.learning).hit_plans).fixed ?? 0)}件 · 的中 {String(obj(obj(state.learning).hit_plans).hit_races ?? 0)}R · 判定: {String(obj(obj(state.learning).hit_plans).verdict ?? "標本不足")}</p>
          <p>期待値買い400円 {String(obj(obj(state.learning).ev_plans).fixed ?? 0)}件 · 判定: {String(obj(obj(state.learning).ev_plans).verdict ?? "標本不足")}</p>
          {obj(obj(obj(state.learning).ev_plans).pick_profile).median_odds != null && (
            <p>
              期待値買いの買い目 {String(obj(obj(obj(state.learning).ev_plans).pick_profile).picks)}点 · オッズ中央値{" "}
              {String(obj(obj(obj(state.learning).ev_plans).pick_profile).median_odds)}倍 · 20倍以上{" "}
              {Math.round(Number(obj(obj(obj(state.learning).ev_plans).pick_profile).share_odds_20_plus) * 100)}%
            </p>
          )}
          {obj(state.learning).market_anchored_plans != null && (
            <p>
              市場基準の期待値（記録のみ） {String(obj(obj(state.learning).market_anchored_plans).fixed ?? 0)}件 · 見送り{" "}
              {String(obj(obj(state.learning).market_anchored_plans).skipped ?? 0)}件
            </p>
          )}
          {obj(state.learning).market_blend != null && (
            <p>市場との比較: {String(obj(obj(state.learning).market_blend).verdict ?? "未算出")}</p>
          )}
          {Number(obj(obj(obj(state.learning).recorded_probabilities).versus_market).races ?? 0) > 0 && (
            <p>
              記録した勝率のlog loss（低いほど良い） {String(obj(obj(obj(state.learning).recorded_probabilities).versus_market).stated_log_loss)} ／ 市場{" "}
              {String(obj(obj(obj(state.learning).recorded_probabilities).versus_market).market_log_loss)}（
              {String(obj(obj(obj(state.learning).recorded_probabilities).versus_market).races)}R）
            </p>
          )}
          {obj(state.learning).forecast_comparison != null && (() => {
            const comparison = obj(obj(state.learning).forecast_comparison);
            const loss = comparison.log_loss == null ? null : obj(comparison.log_loss);
            const n = Number(comparison.races_compared ?? 0);
            return (
              <p>
                数式とAIの勝率くらべ {n}R
                {loss && <> · 数式 {String(loss.math)} ／ AI {String(loss.ai)} ／ 半々 {String(loss.equal_mix)}（log loss、低いほど良い）</>}
                {n < 30 && <> · 30Rまでは判定しない</>}
              </p>
            );
          })()}
          <p>時系列検証 {String(obj(state.learning).holdout_races ?? 0)}R · 重み候補 {obj(state.learning).candidate_ready ? "あり（本人承認待ち）" : "なし"}</p>
          {state.learning && obj(state.learning).track_bias_evaluation != null && (() => {
            const bias = obj(obj(state.learning).track_bias_evaluation);
            const baseline = obj(bias.baseline);
            const adjusted = obj(bias.adjusted);
            return (
              <p>
                当日バイアス補正: 観測 {String(bias.observed_races ?? 0)}R ／ 補正可能 {String(bias.eligible_races ?? 0)}R ／
                公式結果との比較 {String(bias.paired_races ?? 0)}R
                {Number(bias.paired_races ?? 0) > 0
                  ? ` · 1番手勝利 補正なし ${String(baseline.top1_wins)}/${String(bias.paired_races)}、補正あり ${String(adjusted.top1_wins)}/${String(bias.paired_races)}`
                  : " · 比較標本なし"}
                {" · "}{bias.verdict === "insufficient_sample" ? "30R未満のため優劣未判定" : "参考集計（効果未検証）"}
              </p>
            );
          })()}
        </details>
      )}
      {rows(state?.provisional_predictions ?? []).length > 0 && (
        <details>
          <summary>暫定予想 {rows(state?.provisional_predictions ?? []).length}件（正式予想ではありません）</summary>
          {rows(state?.provisional_predictions ?? []).map((item, i) => (
            <p key={i}>
              {item.confidence != null && <>信頼度 {Math.round(Number(item.confidence) * 100)}% · </>}
              欠測・弱い根拠: {((item.missing_factors ?? []) as string[]).join("、")}
            </p>
          ))}
        </details>
      )}
      {Number(state?.blocked_jobs ?? 0) > 0 && (
        <details>
          <summary>保留 {Number(state?.blocked_jobs)}件 · 理由を見る</summary>
          {rows(state?.job_issues ?? []).map((issue, i) => (
            <p key={i}>
              {String(issue.reason)}
              {issue.file != null && <> · {String(issue.file)}</>}
            </p>
          ))}
        </details>
      )}
    </section>
  );
}
