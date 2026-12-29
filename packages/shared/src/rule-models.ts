/**
 * 予想の「ルールモデル」（場・距離などの条件つきルール集）の登録簿と選択。
 * AIモデル（Gemini等）とは別物。I/Oも時計も使わない純粋関数だけを置く。
 *
 * - 本文は prompts/rule-models/<id>/<version>/rules.md、定義は同じ場所の model.json
 * - 状態は registry.json の追記専用イベントから導く。状態を変えるAPIは作らない（PRと本人承認だけ）
 * - オッズ・人気は適用条件に使えない
 */
import commonLessonsV01 from "../../../prompts/rule-models/common-lessons/v0.1/model.json";
import kasamatsuV01 from "../../../prompts/rule-models/kasamatsu/v0.1/model.json";
import kochiV01 from "../../../prompts/rule-models/kochi/v0.1/model.json";
import registryJson from "../../../prompts/rule-models/registry.json";
import { normalizeTrackName } from "./course-catalog";
import { canProposeModelWeightUpdate, type AppliedRuleModel, type PredictionDeskRaceInput } from "./prediction-desk";

export const RULE_MODEL_STATUSES = ["hypothesis", "testing", "adopted", "rejected"] as const;
export type RuleModelStatus = (typeof RULE_MODEL_STATUSES)[number];
export const RULE_MODEL_STATUS_LABELS: Record<RuleModelStatus, string> = {
  hypothesis: "仮説",
  testing: "検証中",
  adopted: "採用",
  rejected: "棄却",
};

/** 書かれていない条件は「問わない」。書かれた条件の値がレース側に無ければ適用しない。 */
export interface RuleModelConditions {
  tracks?: string[];
  surfaces?: string[];
  distance_m?: { min?: number; max?: number };
  goings?: string[];
  field_size?: { min?: number; max?: number };
  race_classes?: string[];
  final_race?: boolean;
  ticket_types?: string[];
}
const CONDITION_KEYS = [
  "tracks", "surfaces", "distance_m", "goings", "field_size", "race_classes", "final_race", "ticket_types",
] as const;

export interface RuleModelManifest {
  id: string;
  version: string;
  name: string;
  created_at: string;
  forecaster_id: string;
  conditions: RuleModelConditions;
  /** 共通ルールのうち、この版が明示的に置き換える項目。書かれていない項目は共通ルールのまま。 */
  overrides: string[];
  /** 原文にあるが、オッズ・人気に依存するなどの理由で適用していない条項。 */
  suspended_clauses: { clause: string; reason: string }[];
  evidence: {
    sample_size: number;
    scope: string;
    /** モデル作成に使った開催日。前向き検証の数には入れない。 */
    development_races: { track: string; dates: string[] }[];
    notes: string[];
  };
  previous_version: string | null;
  changes: string;
  /** rules.md（改行をLFにそろえたもの）の sha256。 */
  rules_sha256: string;
}

export interface RuleModelEvent {
  seq: number;
  at: string;
  model_id: string;
  version: string;
  from: RuleModelStatus | null;
  to: RuleModelStatus;
  reason: string;
  /** 登録時の model.json の sha256（hash(manifest)）。登録イベントだけに付ける。 */
  manifest_sha256?: string;
  approval?: { approved_by: string; approved_at: string; reference: string };
  forward_validation?: { unused_race_count: number; report_reference: string };
}
export interface RuleModelRegistry {
  schema_version: "rule-model-registry-v1";
  models: RuleModelManifest[];
  events: RuleModelEvent[];
}

export type RuleModelRef = AppliedRuleModel;

export const RULE_MODEL_REGISTRY: RuleModelRegistry = {
  schema_version: "rule-model-registry-v1",
  models: [kochiV01, kasamatsuV01, commonLessonsV01] as RuleModelManifest[],
  events: registryJson.events as RuleModelEvent[],
};

export const ruleModelKey = (m: { id: string; version: string }) => `${m.id}@${m.version}`;
export const ruleModelRef = (m: RuleModelManifest): RuleModelRef => ({
  id: m.id, version: m.version, name: m.name, sha256: m.rules_sha256,
});
export const ruleModelRulesPath = (m: { id: string; version: string }) =>
  `prompts/rule-models/${m.id}/${m.version}/rules.md`;

/** Windowsのチェックアウトで改行が変わっても同じ値になるよう、LFにそろえてから数える。 */
export const normalizeRulesText = (text: string) => text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
export async function rulesSha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(normalizeRulesText(text)));
  return [...new Uint8Array(digest)].map((v) => v.toString(16).padStart(2, "0")).join("");
}

const ALLOWED: Record<string, RuleModelStatus[]> = {
  none: ["hypothesis", "testing"],
  hypothesis: ["testing", "rejected"],
  testing: ["adopted", "rejected"],
  adopted: ["testing", "rejected"],
  rejected: [],
};
const MARKET_WORD = /odds|popular|ninki|オッズ|人気/i;

/** 登録簿の誤りを全て返す。空なら正しい。採用には30R以上の前向き検証と本人承認が必要。 */
export function validateRuleModelRegistry(registry: RuleModelRegistry): string[] {
  const errors: string[] = [];
  const known = new Set<string>();
  const forecasters = new Set<string>();
  for (const m of registry.models) {
    const key = ruleModelKey(m);
    if (known.has(key)) errors.push(`${key}: 同じIDと版が重複しています`);
    known.add(key);
    if (!/^[a-z][a-z0-9-]{1,30}$/.test(m.id)) errors.push(`${key}: IDは英小文字・数字・ハイフンです`);
    if (!/^v\d+\.\d+$/.test(m.version)) errors.push(`${key}: 版は v0.1 の形式です`);
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(m.forecaster_id) || forecasters.has(m.forecaster_id))
      errors.push(`${key}: forecaster_idが不正か重複しています`);
    forecasters.add(m.forecaster_id);
    if (!/^[a-f0-9]{64}$/.test(m.rules_sha256)) errors.push(`${key}: rules_sha256が不正です`);
    if (!Number.isInteger(m.evidence.sample_size) || m.evidence.sample_size < 0) errors.push(`${key}: サンプル数が不正です`);
    if (!m.evidence.scope.trim()) errors.push(`${key}: 集計範囲が必要です`);
    for (const k of Object.keys(m.conditions)) {
      if (MARKET_WORD.test(k)) errors.push(`${key}: オッズ・人気は適用条件に使えません`);
      else if (!(CONDITION_KEYS as readonly string[]).includes(k)) errors.push(`${key}: 不明な適用条件 ${k}`);
    }
    if (m.previous_version && !registry.models.some((p) => p.id === m.id && p.version === m.previous_version))
      errors.push(`${key}: 前の版 ${m.previous_version} が残っていません`);
  }
  const state = new Map<string, RuleModelStatus>();
  registry.events.forEach((e, i) => {
    const key = `${e.model_id}@${e.version}`;
    const at = `イベント${e.seq}(${key})`;
    if (e.seq !== i + 1) errors.push(`${at}: seqは1からの連番です`);
    if (i > 0 && Date.parse(e.at) < Date.parse(registry.events[i - 1].at)) errors.push(`${at}: 時刻が前後しています`);
    if (!Number.isFinite(Date.parse(e.at))) errors.push(`${at}: 時刻が不正です`);
    if (!known.has(key)) errors.push(`${at}: モデルがありません`);
    if (!e.reason?.trim()) errors.push(`${at}: 理由が必要です`);
    const current = state.get(key) ?? null;
    if (current !== e.from) errors.push(`${at}: 変更前の状態が一致しません`);
    if (!ALLOWED[current ?? "none"].includes(e.to)) errors.push(`${at}: ${current ?? "未登録"}から${e.to}へは変更できません`);
    if (current === null && !/^[a-f0-9]{64}$/.test(e.manifest_sha256 ?? "")) errors.push(`${at}: 登録時のmanifest_sha256が必要です`);
    if (e.to === "adopted") {
      const gate = canProposeModelWeightUpdate({
        unused_race_count: e.forward_validation?.unused_race_count ?? 0,
        human_approved: Boolean(e.approval?.approved_by?.trim() && e.approval.reference?.trim() && Number.isFinite(Date.parse(e.approval.approved_at))),
      });
      for (const r of gate.reasons) errors.push(`${at}: ${r}`);
      if (!e.forward_validation?.report_reference?.trim()) errors.push(`${at}: 前向き検証の集計への参照が必要です`);
    }
    state.set(key, e.to);
  });
  for (const key of known) if (!state.has(key)) errors.push(`${key}: 登録イベントがありません`);
  const adopted = registry.models.filter((m) => state.get(ruleModelKey(m)) === "adopted");
  for (const m of adopted)
    if (adopted.some((o) => o !== m && o.id === m.id)) errors.push(`${ruleModelKey(m)}: 同じIDの版が同時に採用されています`);
  return errors;
}

export function ruleModelStatus(registry: RuleModelRegistry, m: { id: string; version: string }): RuleModelStatus | null {
  return registry.events.filter((e) => e.model_id === m.id && e.version === m.version).at(-1)?.to ?? null;
}

export type RuleModelRace = Pick<
  PredictionDeskRaceInput,
  "track" | "surface" | "distance_m" | "going" | "race_class" | "is_final_race"
> & { horses: readonly unknown[]; ticket_types?: string[] };

export interface RuleModelMatch {
  matched: boolean;
  reasons: string[];
  /** レース側の値が無く、条件を確かめられない項目。推測せず不適用にする。 */
  undetermined: string[];
}

export function matchRuleModel(m: RuleModelManifest, race: RuleModelRace): RuleModelMatch {
  const reasons: string[] = [], undetermined: string[] = [];
  const c = m.conditions;
  const oneOf = (label: string, allowed: string[] | undefined, value: string | null) => {
    if (!allowed) return;
    if (value === null || value === "") undetermined.push(label);
    else if (!allowed.includes(value)) reasons.push(`${label}が対象外（${value}）`);
  };
  const within = (label: string, range: { min?: number; max?: number } | undefined, value: number | null) => {
    if (!range) return;
    if (value === null) undetermined.push(label);
    else if ((range.min !== undefined && value < range.min) || (range.max !== undefined && value > range.max))
      reasons.push(`${label}が対象外（${value}）`);
  };
  oneOf("競馬場", c.tracks?.map(normalizeTrackName), normalizeTrackName(race.track));
  oneOf("コース種別", c.surfaces, race.surface);
  within("距離", c.distance_m, race.distance_m);
  oneOf("馬場", c.goings, race.going);
  within("頭数", c.field_size, race.horses.length);
  oneOf("クラス", c.race_classes, race.race_class);
  if (c.final_race !== undefined && c.final_race !== race.is_final_race) reasons.push("ファイナルレースの条件が対象外");
  if (c.ticket_types) {
    if (!race.ticket_types?.length) undetermined.push("券種");
    else if (!race.ticket_types.every((t) => c.ticket_types!.includes(t))) reasons.push("券種が対象外");
  }
  return { matched: !reasons.length && !undetermined.length, reasons, undetermined };
}

const specificity = (m: RuleModelManifest) => CONDITION_KEYS.filter((k) => m.conditions[k] !== undefined).length;

export interface RuleModelSelection {
  /** 通常予想に適用するモデル。無ければ共通ルールだけ。 */
  adopted: RuleModelRef | null;
  /** 別枠の比較予想だけで使うモデル。通常予想には影響しない。 */
  testing: RuleModelRef[];
  not_applied: { model: RuleModelRef; status: RuleModelStatus; reason: string }[];
  conflict: string | null;
}

/**
 * 採用モデルは条件の多い（具体的な）ものを1つだけ選ぶ。同じ具体さで並んだら勝手に選ばず、共通ルールだけにする。
 */
export function selectRuleModels(race: RuleModelRace, registry: RuleModelRegistry = RULE_MODEL_REGISTRY): RuleModelSelection {
  const adopted: RuleModelManifest[] = [], testing: RuleModelRef[] = [];
  const notApplied: RuleModelSelection["not_applied"] = [];
  for (const m of registry.models) {
    const status = ruleModelStatus(registry, m);
    if (!status) continue;
    const match = matchRuleModel(m, race);
    const skip = (reason: string) => notApplied.push({ model: ruleModelRef(m), status, reason });
    if (match.reasons.length) skip(match.reasons.join("、"));
    else if (match.undetermined.length) skip(`判定材料不足: ${match.undetermined.join("、")}が未確認`);
    else if (status === "adopted") adopted.push(m);
    else if (status === "testing") testing.push(ruleModelRef(m));
    else skip(status === "hypothesis" ? "仮説のため保存だけ" : "棄却済み");
  }
  adopted.sort((a, b) => specificity(b) - specificity(a));
  const top = adopted[0];
  const tied = top ? adopted.filter((m) => specificity(m) === specificity(top)) : [];
  const conflict = tied.length > 1
    ? `採用モデルが同じ優先度で重なっています（${tied.map(ruleModelKey).join("、")}）。共通ルールだけを使います`
    : null;
  const chosen = conflict ? null : top ?? null;
  for (const m of adopted)
    if (m !== chosen) notApplied.push({ model: ruleModelRef(m), status: "adopted", reason: conflict ?? "より具体的な採用モデルを優先" });
  return { adopted: chosen ? ruleModelRef(chosen) : null, testing, not_applied: notApplied, conflict };
}

/** 優先順位: 安全・検証の制約と出力形式 > 個別モデルが明記した事項 > 共通ルール。modelが無ければ共通ルールをそのまま返す。 */
export function composeRulesMarkdown(
  commonRules: string,
  model: { manifest: RuleModelManifest; rulesMarkdown: string } | null,
): string {
  if (!model) return commonRules;
  const { manifest } = model;
  return [
    commonRules.trim(),
    "",
    `# 個別ルールモデル: ${manifest.name}（${ruleModelKey(manifest)}）`,
    "適用の優先順位:",
    "1. 仮想記録のみ・推測で埋めない・出力形式・予算などの制約（共通ルールとシステムプロンプト）は常に最優先。個別モデルでは変えられない。",
    "2. 次に、この個別モデルに書かれた事項。共通ルールと食い違うときは個別モデルに従う。",
    "3. 個別モデルに書かれていない事項は共通ルールに従う。",
    ...(manifest.overrides.length ? ["この版が置き換える共通ルールの項目:", ...manifest.overrides.map((o) => `- ${o}`)] : []),
    "",
    normalizeRulesText(model.rulesMarkdown).trim(),
  ].join("\n");
}

/** モデル作成に使った開催日か。該当レースは前向き検証の数に入れない。 */
export function isDevelopmentRace(m: RuleModelManifest, race: { track: string; date_jst: string }): boolean {
  const track = normalizeTrackName(race.track);
  return m.evidence.development_races.some((d) => normalizeTrackName(d.track) === track && d.dates.includes(race.date_jst));
}
