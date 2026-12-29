import type { Row } from "./domain";

export const PREDICTION_RULES_DOC_PATH = "docs/prediction-rules.md";
export const PREDICTION_SYSTEM_PROMPT_DOC_PATH = "docs/prediction-system-prompt.md";

/** 三連複払戻（100円あたり）がこの金額を超えたら学習除外する。 */
export const TRIO_PAYOUT_EXCLUSION_THRESHOLD_YEN = 11_000;

/** モデル重み変更の提案に必要な未使用レース数の下限。 */
export const MODEL_WEIGHT_UPDATE_MIN_UNUSED_RACES = 30;

/** 予想AI専用窓口のデフォルトモデル優先順（ローカルAntigravity）。 */
export const DEFAULT_PREDICTION_DESK_MODELS = [
  "gemini-helium-medium",
  "gemini-4-hydrogen-medium",
] as const;

export const PREDICTION_BET_PATTERNS = [
  "axis1_6",
  "axis2",
  "dual_axis",
  "solid3_longshot3",
  "box4",
  "pukupukutan",
  "custom",
] as const;

export type PredictionBetPattern = (typeof PREDICTION_BET_PATTERNS)[number];

export type PredictionBetTicketType = "quinella" | "trio" | "trifecta";

export const PREDICTION_TICKET_LABELS: Record<PredictionBetTicketType, string> = {
  quinella: "馬連",
  trio: "三連複",
  trifecta: "三連単",
};

export type PredictionBetBucket = "solid" | "longshot" | "trifecta_bonus";

export interface PredictionDeskHorseInput {
  horse_number: number;
  horse_name: string;
  jockey: string | null;
  draw_number: number | null;
  weight_kg: number | null;
  odds: number | null;
  index_score: number | null;
  recent_runs: string | null;
  aptitude: string | null;
  running_style: string | null;
  experience_note: string | null;
  distance_record: string | null;
  /** 今回の距離が合わないと判定した理由。該当馬は軸・相手・買い目に入れない。旧データには無い。 */
  distance_risk?: string | null;
  source: string | null;
  retrieved_at: string | null;
  unconfirmed_fields: string[];
}

export interface PredictionDeskRaceInput {
  date_jst: string;
  track: string;
  race_no: number;
  race_name: string;
  scheduled_start_at_jst: string;
  surface: string | null;
  distance_m: number | null;
  race_class: string | null;
  is_final_race: boolean;
  going: string | null;
  weather: string | null;
  trends: string | null;
  pace_note: string | null;
  source: string | null;
  source_url: string | null;
  retrieved_at: string | null;
  unconfirmed_notes: string[];
  horses: PredictionDeskHorseInput[];
}

export type ChecklistItemKey =
  | "horses"
  | "odds"
  | "index"
  | "recent_runs"
  | "aptitude"
  | "running_style"
  | "going"
  | "trends"
  | "source"
  | "retrieved_at";

export interface PredictionChecklistItem {
  key: ChecklistItemKey;
  label: string;
  present: boolean;
  detail: string;
}

export interface PredictionChecklistResult {
  complete: boolean;
  is_provisional: boolean;
  items: PredictionChecklistItem[];
  missing_items: string[];
}

export interface PredictionPick {
  horse_number: number;
  horse_name: string;
  reason: string;
}

export interface PredictionDeskBet {
  ticket_type: PredictionBetTicketType;
  selections: number[];
  suggested_amount_yen: number;
  bucket: PredictionBetBucket;
  reason: string;
}

export interface PredictionPaceScenario {
  pace: "slow" | "middle" | "high";
  summary: string;
  favored: number[];
  unfavored: number[];
}

export type EvidenceLevel = "high" | "medium" | "low" | "unknown";

/** 定性診断。既存の固定6項目スコア・確率・モデル重みとは独立。 */
export interface HorseUpsideAssessment {
  horse_number: number;
  ability_ceiling: EvidenceLevel;
  consistency: EvidenceLevel;
  distance_fit: EvidenceLevel;
  condition_fit: EvidenceLevel;
  ceiling_evidence: string;
  consistency_evidence: string;
  scenario: string;
  risk: string;
}

export interface TrioCoverageExclusion {
  selections: number[];
  reason: string;
}

export interface PredictionDeskOutput {
  // 旧履歴に存在しない項目は互換性のため optional。
  horse_assessments?: HorseUpsideAssessment[];
  coverage_exclusions?: TrioCoverageExclusion[];
  bet_pattern: PredictionBetPattern;
  axis: PredictionPick[];
  partners: PredictionPick[];
  longshots: PredictionPick[];
  bets: PredictionDeskBet[];
  rationale: string;
  trend_summary: string;
  pace_scenario: PredictionPaceScenario;
  risks: string[];
  missing_data: string[];
  pattern_warnings: string[];
  is_provisional: boolean;
  odds_reviewed_last: boolean;
  real_money: false;
  auto_weight_update: false;
}

export type PredictionDeskJobKind = "predict" | "chat";

/** 予想に適用したルールモデル。AIモデル（selected_model）とは別に記録する。 */
export interface AppliedRuleModel {
  id: string;
  version: string;
  name: string;
  sha256: string;
}

export interface PredictionDeskChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  job_id: string | null;
  version: number | null;
  model: string | null;
  created_at: string;
}

export interface PredictionDeskRevision {
  version: number;
  job_id: string;
  kind: PredictionDeskJobKind;
  prompt_summary: string | null;
  reply: string;
  output: PredictionDeskOutput;
  manual_record_payload: Row;
  manual_record_result: Row | null;
  selected_model: string | null;
  /** null は共通ルールだけ。旧履歴には無い。 */
  rule_model?: AppliedRuleModel | null;
  created_at: string;
}

export interface PredictionDeskChatOutput {
  reply: string;
  revised: boolean;
  output: PredictionDeskOutput | null;
}

export function predictionDeskRaceKey(
  input: Pick<PredictionDeskRaceInput, "date_jst" | "track" | "race_no">,
): string {
  return `${input.date_jst}|${input.track}|${input.race_no}`;
}

export interface LearningExclusionResult {
  excluded: boolean;
  bucket: "normal" | "final_race" | "high_payout_outlier";
  reasons: string[];
  trio_payout_per_100_yen: number | null;
  is_final_race: boolean;
}

export interface ModelWeightUpdateGateResult {
  auto_update_allowed: false;
  can_propose_manual_update: boolean;
  unused_race_count: number;
  required_unused_races: number;
  human_approved: boolean;
  reasons: string[];
}

function asObj(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label}はオブジェクトである必要があります`);
  }
  return value as Record<string, unknown>;
}

function asOptionalText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asOptionalNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter((item) => item.length > 0);
}

function isIsoTimestampWithOffset(value: string): boolean {
  return /T.*(?:Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value));
}

export function normalizeRaceInput(raw: unknown): PredictionDeskRaceInput {
  const input = asObj(raw, "レースデータ表");
  const dateJst = asOptionalText(input.date_jst);
  if (!dateJst || !/^\d{4}-\d{2}-\d{2}$/.test(dateJst)) {
    throw new Error("date_jstはYYYY-MM-DD形式で必要です");
  }
  const track = asOptionalText(input.track);
  if (!track) {
    throw new Error("track（競馬場名）が必要です");
  }
  const raceNo = Number(input.race_no ?? input.race_number);
  if (!Number.isInteger(raceNo) || raceNo < 1 || raceNo > 12) {
    throw new Error("race_noは1〜12の整数が必要です");
  }
  const raceName = asOptionalText(input.race_name) ?? `${track}${raceNo}R`;
  const scheduledStart = asOptionalText(
    input.scheduled_start_at_jst ?? input.scheduled_start_at,
  );
  if (!scheduledStart || !isIsoTimestampWithOffset(scheduledStart)) {
    throw new Error("scheduled_start_at_jstは時差付きISO日時が必要です");
  }

  const rawHorses = input.horses;
  if (!Array.isArray(rawHorses) || rawHorses.length < 1 || rawHorses.length > 18) {
    throw new Error("horsesは1〜18頭の配列である必要があります");
  }

  const seenNumbers = new Set<number>();
  const horses: PredictionDeskHorseInput[] = rawHorses.map((item, idx) => {
    const h = asObj(item, `horses[${idx}]`);
    const horseNumber = Number(h.horse_number);
    if (!Number.isInteger(horseNumber) || horseNumber < 1 || horseNumber > 18) {
      throw new Error(`horses[${idx}].horse_numberは1〜18の整数が必要です`);
    }
    if (seenNumbers.has(horseNumber)) {
      throw new Error(`馬番${horseNumber}が重複しています`);
    }
    seenNumbers.add(horseNumber);
    const horseName = asOptionalText(h.horse_name);
    if (!horseName) {
      throw new Error(`馬番${horseNumber}のhorse_nameが必要です`);
    }
    const odds = asOptionalNumber(h.odds);
    const indexScore = asOptionalNumber(h.index_score ?? h.index);
    const drawNumber = asOptionalNumber(h.draw_number);
    const weightKg = asOptionalNumber(h.weight_kg);

    const explicitUnconfirmed = asStringArray(h.unconfirmed_fields);
    const autoUnconfirmed: string[] = [];
    if (odds === null) autoUnconfirmed.push("odds");
    if (indexScore === null) autoUnconfirmed.push("index_score");
    if (!asOptionalText(h.recent_runs)) autoUnconfirmed.push("recent_runs");
    if (!asOptionalText(h.aptitude)) autoUnconfirmed.push("aptitude");
    if (!asOptionalText(h.running_style)) autoUnconfirmed.push("running_style");
    const unconfirmedFields = Array.from(
      new Set([...explicitUnconfirmed, ...autoUnconfirmed]),
    );

    return {
      horse_number: horseNumber,
      horse_name: horseName,
      jockey: asOptionalText(h.jockey),
      draw_number: drawNumber,
      weight_kg: weightKg,
      odds,
      index_score: indexScore,
      recent_runs: asOptionalText(h.recent_runs),
      aptitude: asOptionalText(h.aptitude),
      running_style: asOptionalText(h.running_style),
      experience_note: asOptionalText(h.experience_note),
      distance_record: asOptionalText(h.distance_record),
      distance_risk: asOptionalText(h.distance_risk),
      source: asOptionalText(h.source),
      retrieved_at: asOptionalText(h.retrieved_at),
      unconfirmed_fields: unconfirmedFields,
    };
  });
  horses.sort((a, b) => a.horse_number - b.horse_number);

  const distanceRaw = asOptionalNumber(input.distance_m);
  const distanceM =
    distanceRaw !== null && Number.isInteger(distanceRaw) && distanceRaw > 0
      ? distanceRaw
      : null;

  const isFinalRace =
    typeof input.is_final_race === "boolean"
      ? input.is_final_race
      : /ファイナル|最終/.test(raceName);

  return {
    date_jst: dateJst,
    track,
    race_no: raceNo,
    race_name: raceName,
    scheduled_start_at_jst: scheduledStart,
    surface: asOptionalText(input.surface),
    distance_m: distanceM,
    race_class: asOptionalText(input.race_class),
    is_final_race: isFinalRace,
    going: asOptionalText(input.going),
    weather: asOptionalText(input.weather),
    trends: asOptionalText(input.trends),
    pace_note: asOptionalText(input.pace_note),
    source: asOptionalText(input.source),
    source_url: asOptionalText(input.source_url),
    retrieved_at: asOptionalText(input.retrieved_at),
    unconfirmed_notes: asStringArray(input.unconfirmed_notes),
    horses,
  };
}

export function evaluatePredictionChecklist(
  input: PredictionDeskRaceInput,
  options: { oddsFree?: boolean } = {},
): PredictionChecklistResult {
  const total = input.horses.length;
  const oddsCount = input.horses.filter((h) => h.odds !== null).length;
  const indexCount = input.horses.filter((h) => h.index_score !== null).length;
  const recentCount = input.horses.filter((h) => h.recent_runs !== null).length;
  const aptitudeCount = input.horses.filter((h) => h.aptitude !== null).length;
  const styleCount = input.horses.filter((h) => h.running_style !== null).length;

  const allItems: PredictionChecklistItem[] = [
    {
      key: "horses",
      label: "全頭情報",
      present: total >= 3 && input.horses.every((h) => h.horse_name.length > 0),
      detail: `${total}頭登録`,
    },
    {
      key: "odds",
      label: "オッズ（最後参照用）",
      present: total > 0 && oddsCount === total,
      detail: `${oddsCount}/${total}頭確認`,
    },
    {
      key: "index",
      label: "指数",
      present: total > 0 && indexCount === total,
      detail: `${indexCount}/${total}頭確認`,
    },
    {
      key: "recent_runs",
      label: "近走",
      present: total > 0 && recentCount === total,
      detail: `${recentCount}/${total}頭確認`,
    },
    {
      key: "aptitude",
      label: "適性",
      present: total > 0 && aptitudeCount === total,
      detail: `${aptitudeCount}/${total}頭確認`,
    },
    {
      key: "running_style",
      label: "脚質",
      present: total > 0 && styleCount === total,
      detail: `${styleCount}/${total}頭確認`,
    },
    {
      key: "going",
      label: "馬場",
      present: input.going !== null,
      detail: input.going ? input.going : "未確認",
    },
    {
      key: "trends",
      label: "傾向",
      present: input.trends !== null,
      detail: input.trends ? "入力済み" : "未確認",
    },
    {
      key: "source",
      label: "出典",
      present: Boolean(input.source || input.source_url),
      detail: input.source ?? input.source_url ?? "未確認",
    },
    {
      key: "retrieved_at",
      label: "取得時刻",
      present: input.retrieved_at !== null,
      detail: input.retrieved_at ?? "未確認",
    },
  ];

  const items = options.oddsFree ? allItems.filter((item) => item.key !== "odds") : allItems;
  const missingItems = items
    .filter((item) => !item.present)
    .map((item) => `${item.label}（${item.detail}）`);
  const complete = missingItems.length === 0;

  return {
    complete,
    is_provisional: !complete,
    items,
    missing_items: missingItems,
  };
}

export function evaluateLearningExclusion(params: {
  trio_payout_per_100_yen?: number | null;
  is_final_race?: boolean;
}): LearningExclusionResult {
  const trioPayout =
    typeof params.trio_payout_per_100_yen === "number" &&
    Number.isFinite(params.trio_payout_per_100_yen)
      ? params.trio_payout_per_100_yen
      : null;
  const isFinalRace = Boolean(params.is_final_race);
  const reasons: string[] = [];

  if (isFinalRace) {
    reasons.push("ファイナルレースは別枠のため通常学習母集団から除外");
  }
  if (trioPayout !== null && trioPayout > TRIO_PAYOUT_EXCLUSION_THRESHOLD_YEN) {
    reasons.push(
      `三連複払戻(${trioPayout}円)が${TRIO_PAYOUT_EXCLUSION_THRESHOLD_YEN}円超のため学習除外`,
    );
  }

  let bucket: LearningExclusionResult["bucket"] = "normal";
  if (isFinalRace) bucket = "final_race";
  else if (trioPayout !== null && trioPayout > TRIO_PAYOUT_EXCLUSION_THRESHOLD_YEN) {
    bucket = "high_payout_outlier";
  }

  return {
    excluded: reasons.length > 0,
    bucket,
    reasons,
    trio_payout_per_100_yen: trioPayout,
    is_final_race: isFinalRace,
  };
}

export function canProposeModelWeightUpdate(params: {
  unused_race_count: number;
  human_approved: boolean;
}): ModelWeightUpdateGateResult {
  const unused = Math.max(0, Math.floor(params.unused_race_count));
  const approved = Boolean(params.human_approved);
  const reasons: string[] = [];

  if (unused < MODEL_WEIGHT_UPDATE_MIN_UNUSED_RACES) {
    reasons.push(
      `未使用レース数(${unused})が最低基準(${MODEL_WEIGHT_UPDATE_MIN_UNUSED_RACES}レース)未満です`,
    );
  }
  if (!approved) {
    reasons.push("人間の明示的な承認がありません");
  }

  return {
    auto_update_allowed: false,
    can_propose_manual_update: reasons.length === 0,
    unused_race_count: unused,
    required_unused_races: MODEL_WEIGHT_UPDATE_MIN_UNUSED_RACES,
    human_approved: approved,
    reasons,
  };
}

/** 距離が合わない馬の一覧。該当がなければ何も足さない。 */
function distanceRiskSection(raceInput: PredictionDeskRaceInput, chat = false): string[] {
  const risky = raceInput.horses.filter((h) => h.distance_risk);
  if (!risky.length) return [];
  return [
    "# 距離が合わない馬（除外）",
    ...risky.map((h) => `- ${h.horse_number}番 ${h.horse_name}: ${h.distance_risk}`),
    "この馬は distance_fit を low とし、axis・partners・longshots・bets に入れない。長い距離に出走した経験だけを適性の根拠にしない。" +
      (chat ? "ユーザーが今回のメッセージでこの馬を入れるよう求めたときだけ、危険を説明したうえで従う。" : ""),
    "",
  ];
}

export function distanceRiskHorses(raceInput: PredictionDeskRaceInput): number[] {
  return raceInput.horses.filter((h) => h.distance_risk).map((h) => h.horse_number);
}

/** AIが除外馬を使ったか。使っていれば、呼び出し側で1回だけ選び直させる。 */
export function usesDistanceRiskHorse(raw: unknown, raceInput: PredictionDeskRaceInput): number[] {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const list = (v: unknown) => (Array.isArray(v) ? v : []) as Record<string, unknown>[];
  const used = new Set([
    ...[o.axis, o.partners, o.longshots].flatMap(list).map((p) => Number(p?.horse_number)),
    ...list(o.bets).flatMap((b) => (Array.isArray(b?.selections) ? b.selections.map(Number) : [])),
  ]);
  return distanceRiskHorses(raceInput).filter((n) => used.has(n));
}

function fmt(value: string | number | null): string {
  if (value === null || value === undefined || value === "") return "未確認";
  return String(value);
}

/**
 * ルール集 + システムプロンプト + チェックリスト状態 + レースデータ表を組み立てる。
 * 「オッズは最後に見る」原則に従い、オッズ欄はプロンプト末尾に独立配置する。
 */
export function buildPredictionDeskPrompt(params: {
  rulesMarkdown: string;
  systemPromptMarkdown: string;
  raceInput: PredictionDeskRaceInput;
  checklist?: PredictionChecklistResult;
  /** 比較予想用。オッズ欄を出さない。既定（通常予想）の出力は変わらない。 */
  oddsFree?: boolean;
  /** 出力指示の直前に足す節。 */
  extraSections?: string[];
}): string {
  const { rulesMarkdown, systemPromptMarkdown, raceInput, oddsFree = false } = params;
  const checklist = params.checklist ?? evaluatePredictionChecklist(raceInput, { oddsFree });

  const horseRowsWithoutOdds = raceInput.horses
    .map((h) => {
      const unconfirmed =
        h.unconfirmed_fields.length > 0 ? h.unconfirmed_fields.join(",") : "なし";
      return [
        h.horse_number,
        h.horse_name,
        fmt(h.jockey),
        fmt(h.draw_number),
        fmt(h.weight_kg),
        fmt(h.index_score),
        fmt(h.running_style),
        fmt(h.recent_runs),
        fmt(h.aptitude),
        fmt(h.experience_note),
        fmt(h.distance_record),
        unconfirmed,
      ].join(" | ");
    })
    .join("\n");

  const oddsRows = raceInput.horses
    .map((h) => {
      const oddsText = h.odds !== null ? `${h.odds}倍` : "未確認";
      return `| ${h.horse_number} | ${h.horse_name} | ${oddsText} | ${fmt(h.retrieved_at ?? raceInput.retrieved_at)} |`;
    })
    .join("\n");

  const checklistLines = checklist.items
    .map((item) => `- [${item.present ? "x" : " "}] ${item.label}: ${item.detail}`)
    .join("\n");

  const missingSection = checklist.is_provisional
    ? [
        "⚠️ **暫定判定（必須）**: チェックリスト不足項目があるため、必ず `is_provisional: true` とし、`missing_data` に以下を明記してください。",
        ...checklist.missing_items.map((m) => `- ${m}`),
      ].join("\n")
    : "✅ チェックリストは全項目充足しています。追加で未確認があれば `missing_data` に記載し、`is_provisional: true` にしてください。";

  return [
    "# システムプロンプト",
    systemPromptMarkdown.trim(),
    "",
    "# 予想ルール集",
    rulesMarkdown.trim(),
    "",
    "# チェックリスト状態",
    checklistLines,
    missingSection,
    "",
    "# レース基本情報（出典・取得時刻付き）",
    `- 開催日(JST): ${raceInput.date_jst}`,
    `- 競馬場 / R: ${raceInput.track} ${raceInput.race_no}R`,
    `- レース名: ${raceInput.race_name}`,
    `- 発走予定(JST): ${raceInput.scheduled_start_at_jst}`,
    `- コース / 距離: ${fmt(raceInput.surface)} ${raceInput.distance_m !== null ? `${raceInput.distance_m}m` : "未確認"}`,
    `- クラス: ${fmt(raceInput.race_class)}`,
    `- ファイナルレース（別枠）: ${raceInput.is_final_race ? "はい（学習別枠）" : "いいえ"}`,
    `- 馬場 / 天候: ${fmt(raceInput.going)} / ${fmt(raceInput.weather)}`,
    `- 当日傾向・コース傾向: ${fmt(raceInput.trends)}`,
    `- ペースメモ: ${fmt(raceInput.pace_note)}`,
    `- 出典: ${fmt(raceInput.source)} (${fmt(raceInput.source_url)})`,
    `- 取得時刻: ${fmt(raceInput.retrieved_at)}`,
    ...(raceInput.unconfirmed_notes.length > 0
      ? [`- 未確認メモ: ${raceInput.unconfirmed_notes.join(" / ")}`]
      : []),
    "",
    oddsFree
      ? "# 出走馬データ表（オッズなし）"
      : "# 出走馬データ表（オッズ除外・先にここで評価を固めること）",
    "馬番 | 馬名 | 騎手 | 枠番 | 斤量 | 指数 | 脚質 | 近走 | 適性 | 経験 | 距離実績 | 未確認項目",
    "--- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | ---",
    horseRowsWithoutOdds,
    "",
    ...distanceRiskSection(raceInput),
    ...(oddsFree
      ? []
      : [
          "# 【最後に参照】オッズ一覧",
          "※ 上記の指数・経験・距離実績・適性・馬場・傾向・展開の評価を固めた**後で**参照してください。",
          "| 馬番 | 馬名 | オッズ | 取得時刻 |",
          "| --- | --- | --- | --- |",
          oddsRows,
          "",
        ]),
    ...(params.extraSections ?? []).flatMap((section) => [section, ""]),
    "# 出力指示",
    "全頭の能力上限・安定性・距離適性・条件適性を独立評価し horse_assessments に記録。軸と相手は優先順。三連複の本線2頭＋各候補を比較し、不採用は coverage_exclusions に具体的理由を記録。点数や金額を増やさず検討してください。",
    "余計な文章を添えず、システムプロンプトの出力JSONスキーマに従った有効なJSONオブジェクトのみを返してください。",
  ].join("\n");
}

function parsePicks(
  value: unknown,
  horseMap: Map<number, PredictionDeskHorseInput>,
  label: string,
): PredictionPick[] {
  if (!Array.isArray(value)) return [];
  return value.map((item, idx) => {
    const obj = asObj(item, `${label}[${idx}]`);
    const horseNumber = Number(obj.horse_number);
    if (!Number.isInteger(horseNumber) || !horseMap.has(horseNumber)) {
      throw new Error(`${label}[${idx}].horse_number(${horseNumber})が出走馬に存在しません`);
    }
    const horse = horseMap.get(horseNumber)!;
    const reason = asOptionalText(obj.reason) ?? "";
    if (!reason) {
      throw new Error(`${label}[${idx}].reasonが必要です`);
    }
    return {
      horse_number: horseNumber,
      horse_name: asOptionalText(obj.horse_name) ?? horse.horse_name,
      reason,
    };
  });
}

function parseBets(
  value: unknown,
  horseMap: Map<number, PredictionDeskHorseInput>,
): PredictionDeskBet[] {
  if (!Array.isArray(value)) return [];
  return value.map((item, idx) => {
    const b = asObj(item, `bets[${idx}]`);
    const ticketTypeRaw = asOptionalText(b.ticket_type);
    if (ticketTypeRaw !== "quinella" && ticketTypeRaw !== "trio" && ticketTypeRaw !== "trifecta") {
      throw new Error(
        `bets[${idx}].ticket_typeはquinella・trio・trifectaのいずれかが必要です（現在: ${ticketTypeRaw ?? "未指定"}）`,
      );
    }
    const selections = Array.isArray(b.selections)
      ? b.selections.map((n) => Number(n))
      : [];
    const size = ticketTypeRaw === "quinella" ? 2 : 3;
    if (selections.length !== size || new Set(selections).size !== size) {
      throw new Error(`bets[${idx}].selectionsは重複のない${size}頭が必要です`);
    }
    for (const num of selections) {
      if (!Number.isInteger(num) || !horseMap.has(num)) {
        throw new Error(`bets[${idx}].selectionsの馬番(${num})が出走馬に存在しません`);
      }
    }
    const amountRaw = Number(b.suggested_amount_yen ?? 100);
    if (!Number.isInteger(amountRaw) || amountRaw < 100 || amountRaw % 100 !== 0) {
      throw new Error(`bets[${idx}].suggested_amount_yenは100円単位の正整数が必要です`);
    }
    const bucketRaw = asOptionalText(b.bucket);
    const bucket: PredictionBetBucket =
      bucketRaw === "solid" ||
      bucketRaw === "longshot" ||
      bucketRaw === "trifecta_bonus"
        ? bucketRaw
        : ticketTypeRaw === "trifecta"
          ? "trifecta_bonus"
          : "solid";
    const reason = asOptionalText(b.reason) ?? "ルール集準拠の仮想買い目";
    return {
      ticket_type: ticketTypeRaw,
      selections: ticketTypeRaw === "trifecta" ? selections : [...selections].sort((a, b) => a - b),
      suggested_amount_yen: amountRaw,
      bucket,
      reason,
    };
  });
}

export function validateBetPattern(
  pattern: PredictionBetPattern,
  bets: PredictionDeskBet[],
): string[] {
  const warnings: string[] = [];
  const trioCount = bets.filter((b) => b.ticket_type === "trio").length;
  const trifectaCount = bets.filter((b) => b.ticket_type === "trifecta").length;

  if (pattern === "pukupukutan") {
    if (trioCount !== 2 || trifectaCount !== 1 || bets.length !== 3) {
      warnings.push(
        `ぷくぷくたんは三連複2点+三連単1点（計3点）が基本です（現在: 三連複${trioCount}点・三連単${trifectaCount}点）`,
      );
    }
  } else if (pattern === "axis1_6" && (trioCount !== 6 || trifectaCount !== 0)) {
    warnings.push(
      `1軸6点は三連複6点が基本です（現在: 三連複${trioCount}点・三連単${trifectaCount}点）`,
    );
  } else if (pattern === "box4" && (trioCount !== 4 || trifectaCount !== 0)) {
    warnings.push(
      `4頭ボックスは三連複4点が基本です（現在: 三連複${trioCount}点・三連単${trifectaCount}点）`,
    );
  } else if (pattern === "solid3_longshot3") {
    const solidCount = bets.filter((b) => b.bucket === "solid").length;
    const longshotCount = bets.filter((b) => b.bucket === "longshot").length;
    if (solidCount !== 3 || longshotCount !== 3) {
      warnings.push(
        `硬い3+ワンチャン3はsolid 3点 + longshot 3点が基本です（現在: solid ${solidCount}点・longshot ${longshotCount}点）`,
      );
    }
  }

  return warnings;
}

function parseHorseAssessments(
  value: unknown,
  horseMap: Map<number, PredictionDeskHorseInput>,
): HorseUpsideAssessment[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error("horse_assessmentsは配列が必要です");
  const seen = new Set<number>();
  return value.map((item, idx) => {
    const a = asObj(item, `horse_assessments[${idx}]`);
    const n = Number(a.horse_number);
    if (!Number.isInteger(n) || !horseMap.has(n) || seen.has(n)) {
      throw new Error(`horse_assessments: 不明または重複する馬番${n}`);
    }
    seen.add(n);
    const level = (field: string): EvidenceLevel => {
      const v = a[field];
      if (v === "high" || v === "medium" || v === "low" || v === "unknown") return v;
      throw new Error(`horse_assessments: ${n}番の${field}が不正です`);
    };
    const evidence = (field: string): string => {
      const v = asOptionalText(a[field]);
      if (!v) throw new Error(`horse_assessments: ${n}番の${field}が必要です`);
      return v;
    };
    return {
      horse_number: n,
      ability_ceiling: level("ability_ceiling"),
      consistency: level("consistency"),
      distance_fit: level("distance_fit"),
      condition_fit: level("condition_fit"),
      ceiling_evidence: evidence("ceiling_evidence"),
      consistency_evidence: evidence("consistency_evidence"),
      scenario: evidence("scenario"),
      risk: evidence("risk"),
    };
  });
}

function trioKey(numbers: number[]): string {
  return [...numbers].sort((a, b) => a - b).join("-");
}

function parseCoverageExclusions(
  value: unknown,
  horseMap: Map<number, PredictionDeskHorseInput>,
): TrioCoverageExclusion[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error("coverage_exclusionsは配列が必要です");
  const seen = new Set<string>();
  return value.map((item, idx) => {
    const e = asObj(item, `coverage_exclusions[${idx}]`);
    const selections = Array.isArray(e.selections) ? e.selections.map(Number) : [];
    const reason = asOptionalText(e.reason);
    const key = trioKey(selections);
    if (selections.length !== 3 || new Set(selections).size !== 3 ||
        selections.some((n) => !Number.isInteger(n) || !horseMap.has(n)) ||
        !reason || seen.has(key)) {
      throw new Error(`coverage_exclusions[${idx}]が不正または重複しています`);
    }
    seen.add(key);
    return { selections: [...selections].sort((a, b) => a - b), reason };
  });
}

/**
 * 穴馬の選定と組合せの採用を別々に診断する。
 * 予算・券種・買い目・重みは変更しない。オッズも使用しない。
 */
export function auditPredictionCoverage(params: {
  axis: PredictionPick[];
  partners: PredictionPick[];
  longshots: PredictionPick[];
  bets: PredictionDeskBet[];
  assessments: HorseUpsideAssessment[];
  exclusions: TrioCoverageExclusion[];
}): string[] {
  const { axis, partners, longshots, bets, assessments, exclusions } = params;
  const warnings: string[] = [];
  if (bets.length === 0) return warnings; // 明示的な見送りを尊重
  const candidates = new Set([...axis, ...partners, ...longshots].map((p) => p.horse_number));
  const trioBets = bets.filter((b) => b.ticket_type === "trio");
  const keys = new Set(trioBets.map((b) => trioKey(b.selections)));
  if (keys.size !== trioBets.length) warnings.push("三連複に同一組合せの重複があります");
  for (const a of assessments) {
    if (a.ability_ceiling === "high" &&
        (a.distance_fit === "high" || a.distance_fit === "medium") &&
        !candidates.has(a.horse_number)) {
      warnings.push(`${a.horse_number}番: 能力上限・距離適性が高い候補を不採用。根拠とリスクを再確認してください`);
    }
  }
  if (trioBets.length === 0) return warnings;
  const first = axis[0]?.horse_number;
  const second = [...axis.slice(1), ...partners].find((p) => p.horse_number !== first)?.horse_number;
  if (first === undefined || second === undefined) return warnings;
  const excluded = new Map(exclusions.map((e) => [trioKey(e.selections), e.reason]));
  for (const n of candidates) {
    if (n === first || n === second) continue;
    const key = trioKey([first, second, n]);
    if (keys.has(key)) continue;
    const reason = excluded.get(key);
    warnings.push(reason
      ? `本線2頭＋候補 ${key}: 比較のうえ不採用（${reason}）`
      : `組合せ漏れ確認: ${key}（本線2頭＋候補）。同点数内で比較するか不採用理由を記録してください`);
  }
  return warnings;
}

export function parsePredictionDeskOutput(
  raw: unknown,
  raceInput: PredictionDeskRaceInput,
  checklist?: PredictionChecklistResult,
  /** チャットでは本人が除外馬を入れるよう頼めるため、外さずに警告だけ残す。 */
  options: { keepDistanceRisk?: boolean } = {},
): PredictionDeskOutput {
  const obj = asObj(raw, "AI予想出力");
  const evalChecklist = checklist ?? evaluatePredictionChecklist(raceInput);
  const horseMap = new Map(raceInput.horses.map((h) => [h.horse_number, h]));

  const patternRaw = asOptionalText(obj.bet_pattern) ?? "custom";
  const betPattern: PredictionBetPattern = (
    PREDICTION_BET_PATTERNS as readonly string[]
  ).includes(patternRaw)
    ? (patternRaw as PredictionBetPattern)
    : "custom";

  const violations = usesDistanceRiskHorse(obj, raceInput);
  const dropped = new Set(options.keepDistanceRisk ? [] : violations);
  const allowed = (picks: PredictionPick[]) => picks.filter((p) => !dropped.has(p.horse_number));
  const axis = allowed(parsePicks(obj.axis, horseMap, "axis"));
  if (axis.length === 0) {
    throw new Error(dropped.size > 0
      ? `軸が距離の合わない馬（${[...dropped].join(",")}番）だけでした`
      : "axis（軸馬）が1頭以上必要です");
  }
  const partners = allowed(parsePicks(obj.partners, horseMap, "partners"));
  const longshots = allowed(parsePicks(obj.longshots, horseMap, "longshots"));
  const bets = parseBets(obj.bets, horseMap).filter((b) => !b.selections.some((n) => dropped.has(n)));
  const assessments = parseHorseAssessments(obj.horse_assessments, horseMap);
  const exclusions = parseCoverageExclusions(obj.coverage_exclusions, horseMap);

  const rationale = asOptionalText(obj.rationale);
  if (!rationale) {
    throw new Error("rationale（総合根拠）が必要です");
  }
  const trendSummary = asOptionalText(obj.trend_summary);
  if (!trendSummary) {
    throw new Error("trend_summary（傾向要約）が必要です");
  }

  const paceObj = asObj(obj.pace_scenario, "pace_scenario");
  const paceRaw = asOptionalText(paceObj.pace);
  if (paceRaw !== "slow" && paceRaw !== "middle" && paceRaw !== "high") {
    throw new Error("pace_scenario.paceはslow/middle/highのいずれかが必要です");
  }
  const paceSummary = asOptionalText(paceObj.summary);
  if (!paceSummary) {
    throw new Error("pace_scenario.summaryが必要です");
  }
  const favored = Array.isArray(paceObj.favored)
    ? paceObj.favored.map(Number).filter((n) => Number.isInteger(n) && horseMap.has(n))
    : [];
  const unfavored = Array.isArray(paceObj.unfavored)
    ? paceObj.unfavored.map(Number).filter((n) => Number.isInteger(n) && horseMap.has(n))
    : [];

  const risks = asStringArray(obj.risks);
  const aiMissing = asStringArray(obj.missing_data);
  const missingData = Array.from(
    new Set([...evalChecklist.missing_items, ...aiMissing]),
  );

  // チェックリスト不足または不足データがある場合は強制的に暫定(is_provisional=true)にする。
  const isProvisional =
    evalChecklist.is_provisional || missingData.length > 0 || obj.is_provisional === true;

  const patternWarnings = [
    ...violations.map((n) => options.keepDistanceRisk
      ? `${n}番: 距離が合わない判定の馬を使っています（${horseMap.get(n)!.distance_risk}）`
      : `${n}番: 距離が合わないため、AIの選んだ軸・相手・買い目から外しました（${horseMap.get(n)!.distance_risk}）`),
    ...validateBetPattern(betPattern, bets),
    ...auditPredictionCoverage({ axis, partners, longshots, bets, assessments, exclusions }),
  ];
  const assessed = new Set(assessments.map((a) => a.horse_number));
  const missingAssessments = raceInput.horses.filter((h) => !assessed.has(h.horse_number));
  if (missingAssessments.length > 0) {
    patternWarnings.push(`能力上限・安定性の独立評価未記録: ${missingAssessments.map((h) => h.horse_number).join(",")}番（診断未完了）`);
  }

  return {
    bet_pattern: betPattern,
    horse_assessments: assessments,
    coverage_exclusions: exclusions,
    axis,
    partners,
    longshots,
    bets,
    rationale,
    trend_summary: trendSummary,
    pace_scenario: {
      pace: paceRaw,
      summary: paceSummary,
      favored,
      unfavored,
    },
    risks,
    missing_data: missingData,
    pattern_warnings: patternWarnings,
    is_provisional: isProvisional,
    odds_reviewed_last: obj.odds_reviewed_last !== false,
    real_money: false,
    auto_weight_update: false,
  };
}

/**
 * 既存の POST /api/manual/record (recordManualFlow) にそのまま渡せるペイロードへ変換する。
 */
export function toManualRecordPayload(
  raceInput: PredictionDeskRaceInput,
  output: PredictionDeskOutput,
  meta: {
    job_id?: string;
    producer?: string;
    model?: string;
    predicted_at?: string;
    operation_prefix?: string;
    rule_model?: AppliedRuleModel | null;
  } = {},
): Row {
  const producer = meta.producer?.trim() || "prediction-desk";
  const model = meta.model?.trim() || DEFAULT_PREDICTION_DESK_MODELS[0];
  const predictedAt = meta.predicted_at?.trim() || new Date().toISOString();
  const opPrefix =
    meta.operation_prefix?.trim() ||
    meta.job_id?.trim() ||
    `desk:${raceInput.date_jst}:${raceInput.track}:${raceInput.race_no}`;

  const ruleModel = meta.rule_model ?? null;
  const rationaleLines = [
    ...(ruleModel ? [`【ルールモデル】${ruleModel.name}（${ruleModel.id}@${ruleModel.version}）`] : []),
    `【パターン】${output.bet_pattern}${output.is_provisional ? "（暫定）" : ""}`,
    `【軸】${output.axis.map((a) => `${a.horse_number}番${a.horse_name}（${a.reason}）`).join(" / ")}`,
    ...(output.partners.length > 0
      ? [`【相手】${output.partners.map((p) => `${p.horse_number}番${p.horse_name}`).join(" / ")}`]
      : []),
    ...(output.longshots.length > 0
      ? [`【ワンチャン】${output.longshots.map((l) => `${l.horse_number}番${l.horse_name}`).join(" / ")}`]
      : []),
    `【傾向】${output.trend_summary}`,
    `【展開(${output.pace_scenario.pace})】${output.pace_scenario.summary}`,
    `【根拠】${output.rationale}`,
    ...(output.risks.length > 0 ? [`【リスク】${output.risks.join(" / ")}`] : []),
    ...(output.missing_data.length > 0
      ? [`【不足データ（暫定理由）】${output.missing_data.join(" / ")}`]
      : []),
    ...(output.pattern_warnings.length > 0
      ? [`【パターン警告】${output.pattern_warnings.join(" / ")}`]
      : []),
  ];

  const recommendations = output.bets.map((b) => ({
    ticket_type: b.ticket_type,
    selections: b.selections,
    suggested_amount_yen: b.suggested_amount_yen,
    reason: `[${output.bet_pattern}/${b.bucket}] ${b.reason}`,
  }));

  const bets = output.bets.map((b, idx) => ({
    operation_id: `${opPrefix}:bet:${idx + 1}`,
    ticket_type: b.ticket_type,
    selections: b.selections,
    amount_yen: b.suggested_amount_yen,
    bet_source: "ai",
    note: `[${output.bet_pattern}/${b.bucket}] ${b.reason}`,
  }));

  // 登録後の順位は、軸、相手、ワンチャン、残り（指数順）の順にする。点数は付けない。
  const picked = [...new Set([...output.axis, ...output.partners, ...output.longshots].map((p) => p.horse_number))];
  const others = raceInput.horses.filter((h) => !picked.includes(h.horse_number))
    .sort((a, b) => (b.index_score ?? -1) - (a.index_score ?? -1) || a.horse_number - b.horse_number)
    .map((h) => h.horse_number);
  const reasonOf = new Map([...output.axis, ...output.partners, ...output.longshots].map((p) => [p.horse_number, p.reason]));

  return {
    race: {
      date_jst: raceInput.date_jst,
      track: raceInput.track,
      race_no: raceInput.race_no,
      race_name: raceInput.race_name,
      scheduled_start_at_jst: raceInput.scheduled_start_at_jst,
      surface: raceInput.surface ?? "unknown",
      distance_m: raceInput.distance_m,
      source_url: raceInput.source_url ?? "urn:turflab:prediction-desk",
      horses: raceInput.horses.map((h) => ({
        horse_number: h.horse_number,
        horse_name: h.horse_name,
        jockey: h.jockey,
        draw_number: h.draw_number,
        weight_kg: h.weight_kg,
      })),
    },
    prediction: {
      producer,
      model,
      kind: output.is_provisional ? "prediction_desk_provisional" : "prediction_desk",
      predicted_at: predictedAt,
      rationale: rationaleLines.join("\n"),
      horse_evaluations: [...picked, ...others].map((horse_number, i) => ({
        horse_number, rank: i + 1, rationale: reasonOf.get(horse_number) ?? null,
      })),
      recommendations,
    },
    bets,
    prediction_desk_meta: {
      job_id: meta.job_id ?? null,
      bet_pattern: output.bet_pattern,
      is_provisional: output.is_provisional,
      is_final_race: raceInput.is_final_race,
      real_money: false,
      auto_weight_update: false,
      odds_reviewed_last: output.odds_reviewed_last,
      missing_data: output.missing_data,
      pattern_warnings: output.pattern_warnings,
      horse_assessments: (output.horse_assessments ?? []).map((a) => ({ ...a })),
      coverage_exclusions: (output.coverage_exclusions ?? []).map((c) => ({ ...c })),
      source: raceInput.source,
      source_url: raceInput.source_url,
      retrieved_at: raceInput.retrieved_at,
      ...(ruleModel ? { rule_model: { ...ruleModel } } : {}),
    },
  };
}

export function toManualResultReviewMetadata(
  raceInput: Pick<PredictionDeskRaceInput, "is_final_race">,
  params: { trio_payout_per_100_yen?: number | null } = {},
): LearningExclusionResult {
  return evaluateLearningExclusion({
    trio_payout_per_100_yen: params.trio_payout_per_100_yen ?? null,
    is_final_race: raceInput.is_final_race,
  });
}

/**
 * 語り合えるチャット／買い目改訂用のプロンプトを組み立てる。
 * ルール集 + システムプロンプト + レースデータ表 + 最新予想 + 会話履歴を文脈に含める。
 */
export function buildPredictionDeskChatPrompt(params: {
  rulesMarkdown: string;
  systemPromptMarkdown: string;
  raceInput: PredictionDeskRaceInput;
  checklist?: PredictionChecklistResult;
  currentVersion: number | null;
  currentOutput: PredictionDeskOutput | null;
  history: PredictionDeskChatMessage[];
  userMessage: string;
}): string {
  const {
    rulesMarkdown,
    systemPromptMarkdown,
    raceInput,
    currentVersion,
    currentOutput,
    history,
    userMessage,
  } = params;
  const checklist = params.checklist ?? evaluatePredictionChecklist(raceInput);

  const horseRowsWithoutOdds = raceInput.horses
    .map((h) => {
      const unconfirmed =
        h.unconfirmed_fields.length > 0 ? h.unconfirmed_fields.join(",") : "なし";
      return [
        h.horse_number,
        h.horse_name,
        fmt(h.jockey),
        fmt(h.draw_number),
        fmt(h.weight_kg),
        fmt(h.index_score),
        fmt(h.running_style),
        fmt(h.recent_runs),
        fmt(h.aptitude),
        fmt(h.experience_note),
        fmt(h.distance_record),
        unconfirmed,
      ].join(" | ");
    })
    .join("\n");

  const oddsRows = raceInput.horses
    .map((h) => {
      const oddsText = h.odds !== null ? `${h.odds}倍` : "未確認";
      return `| ${h.horse_number} | ${h.horse_name} | ${oddsText} | ${fmt(h.retrieved_at ?? raceInput.retrieved_at)} |`;
    })
    .join("\n");

  const historyLines =
    history.length > 0
      ? history
          .slice(-20)
          .map((m) => {
            const label = m.role === "user" ? "ユーザー" : "予想AI";
            const ver = m.version ? ` (v${m.version}改訂)` : "";
            return `[${label}${ver}] ${m.content}`;
          })
          .join("\n\n")
      : "（まだ会話履歴はありません）";

  const currentOutputSection = currentOutput
    ? JSON.stringify(currentOutput, null, 2)
    : "（まだ初回予想がありません）";

  return [
    "# システムプロンプト",
    systemPromptMarkdown.trim(),
    "",
    "# 予想ルール集",
    rulesMarkdown.trim(),
    "",
    "# チェックリスト状態",
    ...checklist.items.map(
      (item) => `- [${item.present ? "x" : " "}] ${item.label}: ${item.detail}`,
    ),
    checklist.is_provisional
      ? `⚠️ 暫定判定: 不足項目 ${checklist.missing_items.join(" / ")}`
      : "✅ チェックリスト充足",
    "",
    "# レース基本情報（出典・取得時刻付き）",
    `- 開催日(JST): ${raceInput.date_jst}`,
    `- 競馬場 / R: ${raceInput.track} ${raceInput.race_no}R`,
    `- レース名: ${raceInput.race_name}`,
    `- 発走予定(JST): ${raceInput.scheduled_start_at_jst}`,
    `- コース / 距離: ${fmt(raceInput.surface)} ${raceInput.distance_m !== null ? `${raceInput.distance_m}m` : "未確認"}`,
    `- クラス: ${fmt(raceInput.race_class)}`,
    `- ファイナルレース（別枠）: ${raceInput.is_final_race ? "はい（学習別枠）" : "いいえ"}`,
    `- 馬場 / 天候: ${fmt(raceInput.going)} / ${fmt(raceInput.weather)}`,
    `- 当日傾向・コース傾向: ${fmt(raceInput.trends)}`,
    `- ペースメモ: ${fmt(raceInput.pace_note)}`,
    `- 出典: ${fmt(raceInput.source)} (${fmt(raceInput.source_url)})`,
    `- 取得時刻: ${fmt(raceInput.retrieved_at)}`,
    "",
    "# 出走馬データ表（オッズ除外）",
    "馬番 | 馬名 | 騎手 | 枠番 | 斤量 | 指数 | 脚質 | 近走 | 適性 | 経験 | 距離実績 | 未確認項目",
    "--- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | ---",
    horseRowsWithoutOdds,
    "",
    ...distanceRiskSection(raceInput, true),
    "# 【最後に参照】オッズ一覧",
    "| 馬番 | 馬名 | オッズ | 取得時刻 |",
    "| --- | --- | --- | --- |",
    oddsRows,
    "",
    `# 現在の予想結果（v${currentVersion ?? 0}）`,
    "```json",
    currentOutputSection,
    "```",
    "",
    "# これまでの会話履歴",
    historyLines,
    "",
    "# 今回のユーザーメッセージ（質問・反論・条件変更）",
    userMessage.trim(),
    "",
    "# チャット応答・買い目改訂の出力指示",
    "全頭の能力上限・安定性・距離適性・条件適性を独立評価し horse_assessments に記録。軸と相手は優先順。三連複の本線2頭＋各候補を比較し、不採用は coverage_exclusions に具体的理由を記録。点数や金額を増やさず検討してください。",
    "ルール集を厳守し（real_money: false 固定、モデル重みの自動変更禁止、推測で埋めない、不足があれば is_provisional: true）、",
    "余計な前置きを添えず、次のJSONオブジェクトのみを返してください。",
    "買い目・軸・相手・根拠のいずれかを変更する場合は revised: true にして output に完全な予想JSONを入れてください。",
    "質問・解説のみで予想を変更しない場合は revised: false, output: null にしてください。",
    "```json",
    "{",
    '  "reply": "ユーザーへの丁寧な日本語回答（根拠・反論への見解・変更点とリスクを含む）",',
    '  "revised": true,',
    '  "output": { ... 変更がある場合のみ、システムプロンプトの出力JSONスキーマに完全準拠 ... }',
    "}",
    "```",
  ].join("\n");
}

export function parsePredictionDeskChatOutput(
  raw: unknown,
  raceInput: PredictionDeskRaceInput,
  checklist?: PredictionChecklistResult,
): PredictionDeskChatOutput {
  const obj = asObj(raw, "AIチャット応答");
  const reply = asOptionalText(obj.reply);
  if (!reply) {
    throw new Error("reply（回答本文）が必要です");
  }
  const hasOutput = obj.output !== null && obj.output !== undefined;
  const revised = obj.revised === true || (obj.revised !== false && hasOutput);
  if (revised && hasOutput) {
    const output = parsePredictionDeskOutput(obj.output, raceInput, checklist, { keepDistanceRisk: true });
    return { reply, revised: true, output };
  }
  return { reply, revised: false, output: null };
}

export function summarizePredictionOutput(
  output: PredictionDeskOutput,
  version: number | null = null,
): string {
  const prefix = version ? `【予想 v${version}${output.is_provisional ? "（暫定）" : ""}】` : `【予想${output.is_provisional ? "（暫定）" : ""}】`;
  const axisText = output.axis.map((a) => `${a.horse_number}番${a.horse_name}`).join("・");
  const partnerText = output.partners.map((p) => `${p.horse_number}番${p.horse_name}`).join("・") || "なし";
  const longshotText = output.longshots.map((l) => `${l.horse_number}番${l.horse_name}`).join("・") || "なし";
  const betLines = output.bets.map(
    (b) => `${PREDICTION_TICKET_LABELS[b.ticket_type]} ${b.selections.join("-")} (${b.suggested_amount_yen}円)`,
  );
  return [
    `${prefix} パターン: ${output.bet_pattern}`,
    `軸: ${axisText} / 相手: ${partnerText} / ワンチャン: ${longshotText}`,
    `買い目: ${betLines.length > 0 ? betLines.join(", ") : "なし"}`,
    output.rationale,
  ].join("\n");
}

export type PredictionDeskSourceStatus = "ok" | "partial" | "missing";

export interface PredictionDeskSourceSummary {
  key: "entries" | "odds" | "index" | "going" | "trends";
  label: string;
  status: PredictionDeskSourceStatus;
  source: string | null;
  retrieved_at: string | null;
  detail: string;
}

export interface PredictionDeskFetchResult {
  race_input: PredictionDeskRaceInput;
  checklist: PredictionChecklistResult;
  fetched_at: string;
  sources: PredictionDeskSourceSummary[];
  unconfirmed_summary: string[];
  race_id: string | null;
  snapshot_id: string | null;
  real_money: false;
  auto_weight_update: false;
}

export interface PredictionDeskComparisonJobInput {
  job_id: string;
  kind?: PredictionDeskJobKind;
  batch_id?: string | null;
  requested_model: string | null;
  selected_model: string | null;
  status: "queued" | "running" | "completed" | "failed";
  revision_version?: number | null;
  output?: PredictionDeskOutput | null;
  error?: string | null;
  completed_at?: string | null;
  updated_at: string;
  created_at: string;
}

export interface PredictionDeskComparisonItem {
  job_id: string;
  batch_id: string | null;
  model_label: string;
  requested_model: string | null;
  selected_model: string | null;
  status: "queued" | "running" | "completed" | "failed";
  revision_version: number | null;
  bet_pattern: PredictionBetPattern | null;
  axis: PredictionPick[];
  partners: PredictionPick[];
  longshots: PredictionPick[];
  bets: PredictionDeskBet[];
  total_amount_yen: number;
  is_provisional: boolean | null;
  rationale: string | null;
  error: string | null;
  completed_at: string | null;
  updated_at: string;
}

export interface PredictionDeskHorseConsensus {
  horse_number: number;
  horse_name: string;
  axis_models: string[];
  partner_models: string[];
  longshot_models: string[];
  total_models: number;
  agreement: "unanimous_axis" | "majority_axis" | "split" | "support";
}

export interface PredictionDeskComparisonSummary {
  items: PredictionDeskComparisonItem[];
  completed_count: number;
  active_count: number;
  failed_count: number;
  unanimous_axis: number[];
  split_horses: number[];
  common_bet_keys: string[];
  horse_consensus: PredictionDeskHorseConsensus[];
}

/**
 * 同一レースのモデル別最新ジョブを比較サマリーにまとめる。
 * 推測や重み変更は行わず、出力された軸・相手・ワンチャン・買い目の一致/不一致だけを可視化する。
 */
export function buildPredictionComparison(
  jobs: PredictionDeskComparisonJobInput[],
): PredictionDeskComparisonSummary {
  const predictJobs = jobs.filter((j) => (j.kind ?? "predict") === "predict");
  const sorted = [...predictJobs].sort((a, b) =>
    Date.parse(b.created_at) - Date.parse(a.created_at),
  );

  // モデルラベルごとに最新のジョブを採用する
  const byModel = new Map<string, PredictionDeskComparisonJobInput>();
  for (const job of sorted) {
    const label = (job.selected_model || job.requested_model || "default").trim();
    if (!byModel.has(label)) {
      byModel.set(label, job);
    }
  }

  const items: PredictionDeskComparisonItem[] = [...byModel.entries()].map(
    ([modelLabel, job]) => {
      const out = job.output ?? null;
      const bets = out?.bets ?? [];
      const totalAmountYen = bets.reduce(
        (sum, b) => sum + (Number.isFinite(b.suggested_amount_yen) ? b.suggested_amount_yen : 0),
        0,
      );
      return {
        job_id: job.job_id,
        batch_id: job.batch_id ?? null,
        model_label: modelLabel,
        requested_model: job.requested_model,
        selected_model: job.selected_model,
        status: job.status,
        revision_version: job.revision_version ?? null,
        bet_pattern: out?.bet_pattern ?? null,
        axis: out?.axis ?? [],
        partners: out?.partners ?? [],
        longshots: out?.longshots ?? [],
        bets,
        total_amount_yen: totalAmountYen,
        is_provisional: out ? out.is_provisional : null,
        rationale: out?.rationale ?? null,
        error: job.error ?? null,
        completed_at: job.completed_at ?? null,
        updated_at: job.updated_at,
      };
    },
  );

  const completed = items.filter((item) => item.status === "completed");
  const activeCount = items.filter(
    (item) => item.status === "queued" || item.status === "running",
  ).length;
  const failedCount = items.filter((item) => item.status === "failed").length;

  const horseMap = new Map<
    number,
    {
      horse_number: number;
      horse_name: string;
      axis: Set<string>;
      partner: Set<string>;
      longshot: Set<string>;
    }
  >();

  const ensureHorse = (horseNumber: number, horseName: string) => {
    let entry = horseMap.get(horseNumber);
    if (!entry) {
      entry = {
        horse_number: horseNumber,
        horse_name: horseName,
        axis: new Set<string>(),
        partner: new Set<string>(),
        longshot: new Set<string>(),
      };
      horseMap.set(horseNumber, entry);
    }
    return entry;
  };

  for (const item of completed) {
    for (const p of item.axis) ensureHorse(p.horse_number, p.horse_name).axis.add(item.model_label);
    for (const p of item.partners) ensureHorse(p.horse_number, p.horse_name).partner.add(item.model_label);
    for (const p of item.longshots) ensureHorse(p.horse_number, p.horse_name).longshot.add(item.model_label);
  }

  const horseConsensus: PredictionDeskHorseConsensus[] = [...horseMap.values()]
    .map((entry) => {
      const axisModels = [...entry.axis];
      const partnerModels = [...entry.partner];
      const longshotModels = [...entry.longshot];
      const total = completed.length;
      const mentionedCount = new Set([...axisModels, ...partnerModels, ...longshotModels]).size;
      let agreement: PredictionDeskHorseConsensus["agreement"] = "support";
      if (total >= 2 && axisModels.length === total) {
        agreement = "unanimous_axis";
      } else if (total >= 2 && axisModels.length > total / 2) {
        agreement = "majority_axis";
      } else if (total >= 2 && mentionedCount < total) {
        agreement = "split";
      }
      return {
        horse_number: entry.horse_number,
        horse_name: entry.horse_name,
        axis_models: axisModels,
        partner_models: partnerModels,
        longshot_models: longshotModels,
        total_models: total,
        agreement,
      };
    })
    .sort((a, b) => {
      if (b.axis_models.length !== a.axis_models.length) {
        return b.axis_models.length - a.axis_models.length;
      }
      const bAll = b.axis_models.length + b.partner_models.length + b.longshot_models.length;
      const aAll = a.axis_models.length + a.partner_models.length + a.longshot_models.length;
      if (bAll !== aAll) return bAll - aAll;
      return a.horse_number - b.horse_number;
    });

  const unanimousAxis = horseConsensus
    .filter((h) => h.agreement === "unanimous_axis")
    .map((h) => h.horse_number);
  const splitHorses = horseConsensus
    .filter((h) => h.agreement === "split")
    .map((h) => h.horse_number);

  let commonBetKeys: string[] = [];
  if (completed.length >= 2) {
    const betSets = completed.map(
      (item) =>
        new Set(
          item.bets.map((b) => {
            const nums =
              b.ticket_type === "trio"
                ? [...b.selections].sort((x, y) => x - y)
                : b.selections;
            return `${b.ticket_type}:${nums.join("-")}`;
          }),
        ),
    );
    commonBetKeys = [...betSets[0]].filter((key) =>
      betSets.every((s) => s.has(key)),
    );
  }

  return {
    items,
    completed_count: completed.length,
    active_count: activeCount,
    failed_count: failedCount,
    unanimous_axis: unanimousAxis,
    split_horses: splitHorses,
    common_bet_keys: commonBetKeys,
    horse_consensus: horseConsensus,
  };
}
