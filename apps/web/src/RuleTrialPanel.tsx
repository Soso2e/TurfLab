import { useEffect, useMemo, useState } from "react";
import type { Row } from "../../../packages/shared/src/domain";
import type { PredictionDeskRaceInput } from "../../../packages/shared/src/prediction-desk";
import { selectRuleModels } from "../../../packages/shared/src/rule-models";
import { MISS_CATEGORY_LABELS, type RuleTrial, type RuleTrialRow } from "../../../packages/shared/src/rule-trials";

interface TrialView { trial: RuleTrial; settlement: string; rows: RuleTrialRow[] }

const STATUS: Record<string, string> = {
  queued: "待機中", running: "予想中", completed: "予想済み", failed: "失敗", late: "発走に間に合わず", insufficient: "判定材料不足",
};

function resultText(row: RuleTrialRow | undefined): string {
  if (!row || row.arm_status !== "completed") return "-";
  if (row.settlement === "cancelled") return "中止";
  if (row.settlement === "pending") return "結果待ち";
  const axis = row.axis_top3 === null ? "軸取消" : row.axis_top3 ? "軸3着内" : "軸が圏外";
  if (!row.bought) return `${axis}・見送り`;
  return `${axis}・${row.hit ? `的中 ${row.payout_yen}円` : "外れ"}${row.miss_category ? `（${MISS_CATEGORY_LABELS[row.miss_category]}）` : ""}`;
}

/** 通常予想に使うルールと、検証中モデルの比較予想（別枠）の状況。 */
export function RuleTrialPanel({ raceInput, raceKey, api, active, refreshKey }: {
  raceInput: PredictionDeskRaceInput;
  raceKey: string;
  api: (path: string, body?: unknown) => Promise<Row>;
  active: boolean;
  refreshKey: string;
}) {
  const [loaded, setLoaded] = useState<{ key: string; view: TrialView | null; failed: boolean } | null>(null);
  const selection = useMemo(() => selectRuleModels(raceInput), [raceInput]);
  const view = loaded?.key === raceKey ? loaded.view : null;
  const waiting = view?.trial.arms.some((a) => a.status === "queued" || a.status === "running") ?? false;

  useEffect(() => {
    if (!active) return;
    let stopped = false;
    const load = () => void api(`/prediction-desk/rule-trials?race_key=${encodeURIComponent(raceKey)}`)
      .then((r) => { if (!stopped) setLoaded({ key: raceKey, view: ((r.trials as unknown as TrialView[] | undefined) ?? [])[0] ?? null, failed: false }); })
      .catch(() => { if (!stopped) setLoaded((prev) => ({ key: raceKey, view: prev?.key === raceKey ? prev.view : null, failed: true })); });
    load();
    const timer = waiting ? window.setInterval(load, 15_000) : null;
    return () => { stopped = true; if (timer !== null) window.clearInterval(timer); };
  }, [active, api, raceKey, refreshKey, waiting]);

  return (
    <section className="panel" aria-label="適用ルールと比較予想">
      <h3>適用ルールと比較予想</h3>
      <p style={{ margin: "0 0 6px" }}>
        <strong>通常予想:</strong> {selection.adopted ? `共通ルール＋${selection.adopted.name}` : "共通ルールだけ"}
        {selection.testing.length > 0 && <> ／ <strong>検証中:</strong> {selection.testing.map((m) => m.name).join("、")}（通常予想には使いません）</>}
      </p>
      {selection.conflict && <p role="alert">{selection.conflict}</p>}
      {loaded?.key === raceKey && loaded.failed && <p role="alert">比較予想の状況を取得できませんでした。</p>}
      {selection.testing.length > 0 && !view && <p className="muted">発走前に「予想を実行」すると、比較予想も登録されます。</p>}
      {view && (
        <>
          <div className="table-scroll">
            <table>
              <thead><tr><th>比較</th><th>状態</th><th>軸</th><th>相手</th><th>三連複（計600円）</th><th>結果</th></tr></thead>
              <tbody>
                {view.trial.arms.map((arm) => (
                  <tr key={arm.arm_id}>
                    <td>{arm.label}</td>
                    <td>{STATUS[arm.status]}{arm.error && <div className="muted">{arm.error}</div>}</td>
                    <td>{arm.axis.join("・") || "-"}</td>
                    <td>{arm.partners.join("・") || "-"}</td>
                    <td>{arm.bets.length ? arm.bets.map((b) => `${b.selections.join("-")} ${b.amount_yen}円`).join("、") : arm.status === "completed" ? "見送り" : "-"}</td>
                    <td>{resultText(view.rows.find((r) => r.arm_id === arm.arm_id))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted">全て仮想です。比較予想にはオッズと人気を渡していません。AIモデルは {view.trial.ai_model} に固定しています。</p>
        </>
      )}
    </section>
  );
}
