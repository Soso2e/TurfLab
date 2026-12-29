/**
 * 比較予想の集計を表示する。差の判定は forecast-eval と同じ、開催日単位のブートストラップと基準
 * （30R未満は判定不可、300R未満は優位と断定しない）。
 * npx tsx scripts/rule-trial-report.ts [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--track 高知] [--json]
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { BASELINE_ARM_ID, MECHANICAL_ARM_ID, pairRows, type RuleTrialReport, type RuleTrialRow, type RuleTrialSummary } from "../packages/shared/src/rule-trials";
import { assertCoreOrigin, remoteCoreEnabled } from "./core-origin";
import { dayBlockDifference, verdict } from "./forecast-eval";

/** 軸が3着内を外した率の差。負ならモデル側の外れが少ない。軸が取消のレースは除く。 */
export function axisMissDifference(rows: RuleTrialRow[], model: string, versus: string) {
  const pairs = pairRows(rows.filter((r) => !r.is_development), model, versus).filter(([a, b]) => a.axis_top3 !== null && b.axis_top3 !== null);
  const d = dayBlockDifference(pairs.map(([a]) => (a.axis_top3 ? 0 : 1)), pairs.map(([, b]) => (b.axis_top3 ? 0 : 1)), pairs.map(([a]) => a.date_jst));
  return { ...d, verdict: verdict(d) };
}

const pct = (r: { rate: number | null }) => (r.rate === null ? "-" : `${(r.rate * 100).toFixed(1)}%`);
export function formatSummary(s: RuleTrialSummary): string {
  return `${s.arm_id}: 登録${s.races_registered}R 確定n=${s.n}（失敗${s.failed}・発走後${s.late}・材料不足${s.insufficient}・予想待ち${s.waiting}・結果待ち${s.result_pending}・中止${s.cancelled}）` +
    ` 軸3着内${pct(s.axis_top3)}(${s.axis_top3.hits}/${s.axis_top3.n}) 相手${pct(s.partner)}(${s.partner.found}/${s.partner.total})` +
    ` 的中${pct(s.hit_per_race)}(${s.hit_per_race.hits}/${s.hit_per_race.n}) 見送り${pct(s.skipped)}(${s.skipped.count}/${s.skipped.n})` +
    ` 回収率${s.roi === null ? "-" : `${(s.roi * 100).toFixed(1)}%`}(${s.payout_yen}円/${s.stake_yen - s.refund_yen}円)`;
}

async function main() {
  const { values } = parseArgs({ options: {
    from: { type: "string" }, to: { type: "string" }, track: { type: "string" }, json: { type: "boolean" },
    origin: { type: "string", default: "http://127.0.0.1:8787" }, "data-home": { type: "string" }, "remote-core": { type: "boolean" },
  } });
  const origin = assertCoreOrigin(values.origin!, remoteCoreEnabled(values["remote-core"]));
  const home = path.resolve(values["data-home"] ?? path.join(process.env.LOCALAPPDATA ?? ".", "TurfLab"));
  const token = (await readFile(path.join(home, ".dev.vars"), "utf8")).match(/^API_TOKEN="([0-9]{8}|[A-Za-z0-9_-]{24,})"\r?$/m)?.[1];
  if (!token) throw new Error("API_TOKEN_MISSING");
  const query = new URLSearchParams();
  for (const k of ["from", "to", "track"] as const) if (values[k]) query.set(k, values[k]!);
  const response = await fetch(`${origin}/api/prediction-desk/rule-trials/report?${query}`, { headers: { Authorization: `Bearer ${token}` }, redirect: "error" });
  if (!response.ok) throw new Error(`CORE_HTTP_${response.status}`);
  const body = (await response.json()) as { report: RuleTrialReport; rows: RuleTrialRow[]; reference_popularity3: RuleTrialSummary };
  const comparisons = body.report.adoption_gate.flatMap((g) => [BASELINE_ARM_ID, MECHANICAL_ARM_ID].map((versus) => ({
    model: g.model_arm_id, versus, axis_miss_difference: axisMissDifference(body.rows, g.model_arm_id, versus),
  })));
  if (values.json) { console.log(JSON.stringify({ ...body, comparisons }, null, 2)); return; }
  const { report } = body;
  console.log(`範囲: ${report.scope.from ?? "-"}〜${report.scope.to ?? "-"} ${report.scope.races}R（モデル作成に使った${report.scope.development_races_excluded}Rは除外）`);
  const section = (title: string, list: RuleTrialSummary[]) => { if (list.length) console.log([`\n${title}`, ...list.map((s) => `  ${formatSummary(s)}`)].join("\n")); };
  section("全レース", report.overall);
  section("学習域（三連複11,000円以下、ファイナル除く）", report.learning_domain);
  section("ファイナル（別枠）", report.final_races);
  section("三連複11,000円超（別枠）", report.high_payout_races);
  section("参考: 人気上位3頭の三連複1点（結果後だけ計算）", [body.reference_popularity3]);
  for (const c of report.by_condition) section(`${c.condition}: ${c.value}`, c.summaries);
  console.log("\n軸の外れ率の差（負ならモデル側が良い）");
  for (const c of comparisons) console.log(`  ${c.model} − ${c.versus}: n=${c.axis_miss_difference.races} 差=${c.axis_miss_difference.mean ?? "-"} 95%区間=${c.axis_miss_difference.ci95?.join("〜") ?? "-"} 判定=${c.axis_miss_difference.verdict}`);
  for (const g of report.adoption_gate) console.log(`採用の相談条件 ${g.model_arm_id}: 前向き${g.forward_races}/${g.required}R、${g.reasons.join("、")}`);
  console.log(report.note);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  main().catch((e) => { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; });
