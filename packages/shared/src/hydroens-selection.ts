import { B13V3EX_VERSION } from "./boatrace-b13-v2";
import { HYDRO_ENS_VERSION, HYDRO_VERSION } from "./boatrace-hydro";

export const HYDROENS_SELECTION_VERSION = "hydroens-agreement-v1";

type Prediction = {
  version: string;
  tickets: readonly string[];
  top5: readonly { combination: string }[];
};

export const HYDROENS_SELECTION_REASONS = {
  agreement: "両モデルの上位2点が一致",
  disagreement: "両モデルの上位2点が一致せず",
  "missing-exhibition": "締切前の完全展示なし",
};

export interface HydroEnsSelection {
  version: typeof HYDROENS_SELECTION_VERSION;
  selected: boolean;
  reason: keyof typeof HYDROENS_SELECTION_REASONS;
}

/** 比較用の購入判定。Hydroの固定頭買い目ではなく、各モデルの確率順位を使う。 */
export function selectHydroEnsRace(input: {
  hasPreCutoffExhibition: boolean;
  predictions: { HydroEns?: Prediction; Hydro?: Prediction; B13v3Ex?: Prediction };
}): HydroEnsSelection | undefined {
  const { HydroEns, Hydro, B13v3Ex } = input.predictions;
  if (HydroEns?.version !== HYDRO_ENS_VERSION || Hydro?.version !== HYDRO_VERSION ||
      B13v3Ex?.version !== B13V3EX_VERSION) return;
  const tickets = new Set(HydroEns.tickets);
  const topTwo = [Hydro, B13v3Ex].map(model => new Set(model.top5.slice(0, 2).map(pick => pick.combination)));
  if (HydroEns.tickets.length !== 2 || tickets.size !== 2 || topTwo.some(top => top.size !== 2)) return;
  const agreement = topTwo.every(top => [...tickets].every(ticket => top.has(ticket)));
  const reason = !input.hasPreCutoffExhibition ? "missing-exhibition" : agreement ? "agreement" : "disagreement";
  return { version: HYDROENS_SELECTION_VERSION, selected: reason === "agreement", reason };
}
