/**
 * 比較予想の1枠をローカルAIで実行する。AIモデルは登録時に固定したものだけを使い、別のAIへは切り替えない。
 * 同じ指示文で2回まで試し、だめなら失敗として記録する。
 */
import path from "node:path";
import type { Row } from "../packages/shared/src/domain";
import type { Forecast } from "../packages/shared/src/forecast-contract";
import type { PredictionDeskRaceInput } from "../packages/shared/src/prediction-desk";
import type { RuleModelRef } from "../packages/shared/src/rule-models";
import { rulesSha256 } from "../packages/shared/src/rule-models";
import { buildRuleTrialPrompt, parseRuleTrialOutput } from "../packages/shared/src/rule-trials";
import { lockForecast } from "./forecast-eval";
import { aiForecastFromAnswer, FORECAST_BLOCK_PROMPT } from "./independent-ai-assessment";
import { applyRuleModel } from "./rule-model-files";

const ATTEMPTS = 2;

export interface RuleTrialJob {
  trial_id: string;
  arm_id: string;
  ai_model: string;
  rule_model: RuleModelRef | null;
  forecaster_id: string;
  race_input: PredictionDeskRaceInput;
  facts: string[];
  input_sha256: string;
  created_at: string;
  scheduled_start_at: string;
}

export async function runRuleTrialArm(params: {
  job: RuleTrialJob;
  docs: { rulesMarkdown: string; systemPromptMarkdown: string };
  workDir: string;
  ledgerRoot: string;
  invoke: (directory: string, prompt: string, model: string, webSearch?: boolean) => Promise<Row>;
  repoRoot?: string;
  clock?: () => string;
}): Promise<{ route: "complete" | "fail"; body: Record<string, unknown> }> {
  const { job, docs } = params;
  const clock = params.clock ?? (() => new Date().toISOString());
  const base = { trial_id: job.trial_id, arm_id: job.arm_id };
  let prompt = "";
  const errors: string[] = [];
  try {
    prompt = buildRuleTrialPrompt({
      rulesMarkdown: await applyRuleModel(docs.rulesMarkdown, job.rule_model, params.repoRoot),
      systemPromptMarkdown: docs.systemPromptMarkdown,
      raceInput: job.race_input, facts: job.facts, forecastInstruction: FORECAST_BLOCK_PROMPT,
    });
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      if (clock() >= job.scheduled_start_at) { errors.push("発走時刻を過ぎました"); break; }
      try {
        const raw = await params.invoke(path.join(params.workDir, `attempt-${attempt}`), prompt, job.ai_model, false);
        const { output } = parseRuleTrialOutput(raw, job.race_input);
        const { forecast, errors: forecastErrors } = await freezeForecast(raw, job, params.ledgerRoot, clock());
        return {
          route: "complete",
          body: {
            ...base, output, prompt, selected_model: job.ai_model, attempts: attempt,
            common_rules_sha256: await rulesSha256(docs.rulesMarkdown),
            system_prompt_sha256: await rulesSha256(docs.systemPromptMarkdown),
            rule_model_sha256: job.rule_model?.sha256 ?? null,
            forecast, forecast_errors: forecastErrors,
          },
        };
      } catch (error) {
        errors.push(`${attempt}回目: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`);
      }
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  return { route: "fail", body: { ...base, prompt, error: errors.join(" / ") } };
}

/** 数値予測が不正でも買い目の比較は残す。凍結先は既存の予測台帳と分ける。 */
async function freezeForecast(raw: Row, job: RuleTrialJob, root: string, now: string): Promise<{ forecast: Forecast | null; errors: string[] }> {
  const race = job.race_input;
  const built = aiForecastFromAnswer(raw, {
    race: { race_number: race.race_no, race_date_jst: race.date_jst, scheduled_start_at: job.scheduled_start_at },
    track: { name: race.track }, course: { distance_m: race.distance_m, surface: race.surface },
    entries: race.horses.map((h) => ({ horse_number: h.horse_number, status: "active" })),
  }, {
    forecasterId: job.forecaster_id, modelVersion: job.ai_model, modelKnowledgeCutoff: null,
    generatedAt: now, cutoffAt: job.created_at, inputHash: job.input_sha256,
  });
  if (built.status !== "valid") return { forecast: null, errors: built.status === "invalid" ? built.errors : ["数値予測なし"] };
  const locked = await lockForecast(root, built.forecast);
  if (locked.status === "conflict") return { forecast: null, errors: ["同じレースの凍結済み予測と内容が違います"] };
  return { forecast: built.forecast, errors: [] };
}
