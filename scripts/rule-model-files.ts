import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { hash } from "../packages/shared/src/domain";
import {
  composeRulesMarkdown, normalizeRulesText, RULE_MODEL_REGISTRY, ruleModelKey, ruleModelRulesPath, ruleModelStatus,
  RULE_MODEL_STATUS_LABELS, rulesSha256, validateRuleModelRegistry, type RuleModelRef, type RuleModelRegistry,
} from "../packages/shared/src/rule-models";

/** 本文のハッシュが指定と一致したときだけ、共通ルールに個別モデルを重ねて返す。refが無ければ共通ルールのまま。 */
export async function applyRuleModel(
  commonRules: string, ref: RuleModelRef | null | undefined, repoRoot = process.cwd(), registry: RuleModelRegistry = RULE_MODEL_REGISTRY,
): Promise<string> {
  if (!ref) return commonRules;
  const manifest = registry.models.find((m) => ruleModelKey(m) === ruleModelKey(ref));
  if (!manifest) throw new Error(`RULE_MODEL_NOT_FOUND(${ruleModelKey(ref)})`);
  const rulesMarkdown = normalizeRulesText(await readFile(path.join(repoRoot, ruleModelRulesPath(ref)), "utf8"));
  if ((await rulesSha256(rulesMarkdown)) !== ref.sha256) throw new Error(`RULE_MODEL_HASH_MISMATCH(${ruleModelKey(ref)})`);
  return composeRulesMarkdown(commonRules, { manifest, rulesMarkdown });
}

/** 登録簿と本文のずれを全て返す。 */
export async function checkRuleModelFiles(repoRoot = process.cwd(), registry: RuleModelRegistry = RULE_MODEL_REGISTRY): Promise<string[]> {
  const errors = validateRuleModelRegistry(registry);
  for (const m of registry.models) {
    const key = ruleModelKey(m);
    const actual = await rulesSha256(await readFile(path.join(repoRoot, ruleModelRulesPath(m)), "utf8"));
    if (actual !== m.rules_sha256) errors.push(`${key}: rules.mdが変わっています。model.jsonのrules_sha256は ${actual} です（登録済みの版は書き換えず、新しい版を作る）`);
    const manifestHash = await hash(m);
    const registered = registry.events.find((e) => e.model_id === m.id && e.version === m.version)?.manifest_sha256;
    if (registered !== manifestHash) errors.push(`${key}: model.jsonが登録時と違います。登録イベントのmanifest_sha256は ${manifestHash} です`);
  }
  return errors;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  void checkRuleModelFiles().then((errors) => {
    for (const m of RULE_MODEL_REGISTRY.models) {
      const status = ruleModelStatus(RULE_MODEL_REGISTRY, m);
      console.log(`${ruleModelKey(m)}\t${status ? RULE_MODEL_STATUS_LABELS[status] : "未登録"}\t${m.name}`);
    }
    for (const e of errors) console.error(e);
    if (errors.length) process.exitCode = 1;
  });
}
