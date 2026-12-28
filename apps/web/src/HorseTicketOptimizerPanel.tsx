import { useMemo, useState } from "react";
import {
  DEFAULT_JOINT_MODELS,
  JOINT_MODEL_LABELS,
  STRATEGY_LABELS,
  diagnoseRaceSelection,
  estimateTrioProbabilities,
  selectTrioTickets,
  type JointModelId,
  type OptimizerHorse,
  type OptimizerSnapshot,
  type TicketStrategyId,
} from "../../../packages/shared/src/horse-ticket-optimizer";
import snapshotData from "./data/horse-ticket-optimizer-snapshot.json";

const DEFAULT_SNAPSHOT = snapshotData as unknown as OptimizerSnapshot;

function fmtPct(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return `${(v * 100).toFixed(1)}%`;
}

function fmtRoi(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return `${v.toFixed(1)}%`;
}

/**
 * TurfLab上で戦略別の仮想成績・3頭同時確率校正・見送りルールを可視化するパネル。
 * 実資金購入・自動重み変更・オッズ依存を一切持たない研究ビュー。
 */
export function HorseTicketOptimizerPanel({
  snapshot = DEFAULT_SNAPSHOT,
}: {
  snapshot?: OptimizerSnapshot;
}) {
  const [selectedTickets, setSelectedTickets] = useState<number>(6);
  const [sortBy, setSortBy] = useState<"hit_rate" | "roi" | "max_drawdown_yen">("hit_rate");

  const filteredRows = useMemo(() => {
    const rows = snapshot.strategies.filter((r) => r.tickets === selectedTickets);
    return [...rows].sort((a, b) => {
      if (sortBy === "roi") return (b.roi ?? -1) - (a.roi ?? -1);
      if (sortBy === "max_drawdown_yen") {
        return (a.max_drawdown_yen ?? Infinity) - (b.max_drawdown_yen ?? Infinity);
      }
      return b.hit_rate - a.hit_rate || (b.roi ?? -1) - (a.roi ?? -1);
    });
  }, [snapshot.strategies, selectedTickets, sortBy]);

  const maxHitRate = useMemo(
    () => Math.max(0.01, ...filteredRows.map((r) => r.hit_rate)),
    [filteredRows],
  );

  const ticketChoices = [1, 2, 3, 4, 6, 8, 10, 12];

  return (
    <section className="panel" aria-label="Horse Ticket Optimizer">
      <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", gap: 8, alignItems: "center" }}>
        <div>
          <h3 style={{ margin: 0 }}>Horse Ticket Optimizer（買い目最適化・研究）</h3>
          <p className="muted" style={{ fontSize: 12, margin: "4px 0 0" }}>
            対象: 通常 {snapshot.datasets.exchange_actual.races_normal}R（全体 {snapshot.datasets.exchange_actual.races_total}R ／
            ファイナル別枠 {snapshot.exclusions.final_races_separated}R ／
            11,000円超外れ値 {snapshot.exclusions.high_payout_outliers_separated}R） ／
            期間: {snapshot.datasets.exchange_actual.date_range?.join("〜") ?? "不明"}
          </p>
        </div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          <span
            style={{
              fontSize: 11,
              padding: "3px 8px",
              borderRadius: 6,
              border: "1px solid rgba(124,232,176,0.35)",
              color: "#7ce8b0",
            }}
          >
            オッズ不使用・仮想のみ
          </span>
          <span
            style={{
              fontSize: 11,
              padding: "3px 8px",
              borderRadius: 6,
              border: "1px solid rgba(255,210,125,0.4)",
              color: "#ffd27d",
            }}
          >
            有馬記念・佐賀6R除外済み
          </span>
        </div>
      </div>

      {/* 所見 */}
      <ul style={{ fontSize: 12, margin: "10px 0", paddingLeft: 18, lineHeight: 1.6 }}>
        {snapshot.findings.map((f, idx) => (
          <li key={idx}>{f}</li>
        ))}
      </ul>

      {/* 戦略×点数比較 */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", marginBottom: 8 }}>
        <strong style={{ fontSize: 12 }}>点数:</strong>
        {ticketChoices.map((k) => (
          <button
            key={k}
            type="button"
            onClick={() => setSelectedTickets(k)}
            className={selectedTickets === k ? "primary" : undefined}
            style={{ fontSize: 11, padding: "2px 8px" }}
          >
            {k}点
          </button>
        ))}
        <span style={{ flex: 1 }} />
        <label style={{ fontSize: 11, display: "flex", alignItems: "center", gap: 4 }}>
          並び替え:
          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as "hit_rate" | "roi" | "max_drawdown_yen")}
            style={{ fontSize: 11 }}
          >
            <option value="hit_rate">的中率</option>
            <option value="roi">回収率</option>
            <option value="max_drawdown_yen">最大DD(低)</option>
          </select>
        </label>
      </div>

      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>戦略</th>
              <th>点数</th>
              <th>的中率</th>
              <th>基準6点差</th>
              <th>回収率</th>
              <th>最高配当除外ROI</th>
              <th>最大DD</th>
              <th>最大連敗</th>
            </tr>
          </thead>
          <tbody>
            {filteredRows.map((row) => (
              <tr
                key={`${row.strategy}-${row.tickets}`}
                style={
                  row.strategy === snapshot.baseline.strategy && row.tickets === snapshot.baseline.tickets
                    ? { background: "rgba(96,165,250,0.08)" }
                    : undefined
                }
              >
                <td>
                  {row.label}
                  {row.strategy === snapshot.baseline.strategy && row.tickets === snapshot.baseline.tickets
                    ? "（基準）"
                    : ""}
                </td>
                <td>{row.tickets}</td>
                <td>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <span style={{ minWidth: 44 }}>{fmtPct(row.hit_rate)}</span>
                    <span
                      style={{
                        display: "inline-block",
                        height: 6,
                        width: Math.max(4, Math.round((row.hit_rate / maxHitRate) * 60)),
                        borderRadius: 3,
                        background: "rgba(96,165,250,0.75)",
                      }}
                    />
                  </div>
                </td>
                <td>
                  {(row.delta_hit_rate_vs_baseline >= 0 ? "+" : "")}
                  {(row.delta_hit_rate_vs_baseline * 100).toFixed(1)}pt
                </td>
                <td>{fmtRoi(row.roi)}</td>
                <td>{fmtRoi(row.roi_excl_top1)}</td>
                <td>¥{(row.max_drawdown_yen ?? 0).toLocaleString()}</td>
                <td>{row.max_losing_streak}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* 3頭同時確率モデル比較 */}
      <h4 style={{ fontSize: 13, margin: "14px 0 6px" }}>3頭同時確率モデルの校正比較</h4>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>モデル</th>
              <th>Trio対数損失 ↓</th>
              <th>Top3 Brier ↓</th>
              <th>軸馬3着内(実測)</th>
              <th>軸馬3着内(推定平均)</th>
            </tr>
          </thead>
          <tbody>
            {snapshot.calibration.map((c) => (
              <tr key={c.model_id}>
                <td>{c.label}</td>
                <td>{c.trio_log_loss.toFixed(4)}</td>
                <td>{c.top3_brier.toFixed(4)}</td>
                <td>{fmtPct(c.top1_hit_rate)}</td>
                <td>{fmtPct(c.mean_top1_prob)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* 見送り・適応点数ルール */}
      <h4 style={{ fontSize: 13, margin: "14px 0 6px" }}>必要点数・見送り条件（オッズ不使用）</h4>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>ルール</th>
              <th>購入R/全R</th>
              <th>購入対象率</th>
              <th>平均点数</th>
              <th>的中率</th>
              <th>回収率</th>
            </tr>
          </thead>
          <tbody>
            {snapshot.skip_rules.map((s) => (
              <tr key={s.rule_id}>
                <td>{s.label}</td>
                <td>{s.played_races}/{s.total_races}</td>
                <td>{fmtPct(s.coverage_rate)}</td>
                <td>{s.avg_tickets.toFixed(2)}</td>
                <td>{fmtPct(s.hit_rate)}</td>
                <td>{fmtRoi(s.roi)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/**
 * 予想AI窓口から現在の予測に対して参照するコンパクトなサマリー。
 * オッズ・人気は渡さず、事前スコアのみから診断・戦略参考値を計算する。
 */
export function PredictionDeskOptimizerSummary({
  horses,
  snapshot = DEFAULT_SNAPSHOT,
}: {
  horses: OptimizerHorse[];
  snapshot?: OptimizerSnapshot;
}) {
  const [strategy, setStrategy] = useState<TicketStrategyId>("combo_prob");
  const [modelId, setModelId] = useState<JointModelId>("henery_discount");
  const [expanded, setExpanded] = useState(false);

  const validHorses = useMemo(
    () => horses.filter((h) => Number.isFinite(h.score) && h.horse_number >= 1),
    [horses],
  );
  const diag = useMemo(
    () => (validHorses.length >= 3 ? diagnoseRaceSelection(validHorses) : null),
    [validHorses],
  );
  const modelCfg = DEFAULT_JOINT_MODELS[modelId];
  const est = useMemo(
    () => (validHorses.length >= 3 ? estimateTrioProbabilities(validHorses, modelCfg) : null),
    [validHorses, modelCfg],
  );
  const selection = useMemo(() => {
    if (!validHorses.length || !diag) return null;
    const count = diag.skip_recommended ? 3 : diag.recommended_max_tickets;
    return selectTrioTickets(validHorses, strategy, count, modelCfg);
  }, [validHorses, diag, strategy, modelCfg]);

  return (
    <section className="panel" style={{ marginTop: 10 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <div style={{ fontSize: 13 }}>
          <strong>Horse Ticket Optimizer 参照（研究用・仮想のみ）</strong>
          {diag && (
            <span className="muted" style={{ marginLeft: 8, fontSize: 12 }}>
              推奨区分: {diag.recommended_band === "skip" ? "見送り候補" : `${diag.recommended_max_tickets}点帯`}
              （首位差 {diag.gap_1_2} / 軸3着内推定 {fmtPct(diag.axis_top3_prob)} / 一致度 {diag.model_agreement}）
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          style={{ fontSize: 11, padding: "2px 8px" }}
        >
          {expanded ? "閉じる" : "研究成績・買い目比較を表示"}
        </button>
      </div>

      {diag && diag.reasons.length > 0 && (
        <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
          診断メモ: {diag.reasons.join(" ／ ")}
        </div>
      )}

      {selection && est && (
        <div style={{ marginTop: 8, fontSize: 12, display: "grid", gap: 6 }}>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
            <label>
              戦略:{" "}
              <select
                value={strategy}
                onChange={(e) => setStrategy(e.target.value as TicketStrategyId)}
                style={{ fontSize: 11 }}
              >
                {(Object.keys(STRATEGY_LABELS) as TicketStrategyId[]).map((id) => (
                  <option key={id} value={id}>
                    {STRATEGY_LABELS[id]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              確率モデル:{" "}
              <select
                value={modelId}
                onChange={(e) => setModelId(e.target.value as JointModelId)}
                style={{ fontSize: 11 }}
              >
                {(Object.keys(JOINT_MODEL_LABELS) as JointModelId[]).map((id) => (
                  <option key={id} value={id}>
                    {JOINT_MODEL_LABELS[id]}
                  </option>
                ))}
              </select>
            </label>
            <span className="muted">
              推定カバー率: {fmtPct(selection.covered_probability)}（{selection.tickets.length}点）
            </span>
          </div>
          <div>
            参考組合せ:{" "}
            {selection.tickets.map((t) => `${t.key} (${(t.probability * 100).toFixed(1)}%)`).join(" / ")}
          </div>
        </div>
      )}

      {expanded && (
        <div style={{ marginTop: 10 }}>
          <HorseTicketOptimizerPanel snapshot={snapshot} />
        </div>
      )}
    </section>
  );
}
