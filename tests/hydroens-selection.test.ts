import { describe, expect, it } from "vitest";
import { B13V3EX_VERSION } from "../packages/shared/src/boatrace-b13-v2";
import { HYDRO_ENS_VERSION, HYDRO_VERSION } from "../packages/shared/src/boatrace-hydro";
import { selectHydroEnsRace } from "../packages/shared/src/hydroens-selection";

const pick = (version: string, combinations: string[], tickets = combinations.slice(0, 2)) => ({
  version, tickets, top5: combinations.map(combination => ({ combination })),
});
const predictions = {
  HydroEns: pick(HYDRO_ENS_VERSION, ["1-2-3", "1-3-2"]),
  Hydro: pick(HYDRO_VERSION, ["1-3-2", "1-2-3"], ["2-1-3", "2-3-1"]),
  B13v3Ex: pick(B13V3EX_VERSION, ["1-2-3", "1-3-2"]),
};

describe("HydroEns selection", () => {
  it("compares the unfiltered probability ranks without requiring the same order", () => {
    expect(selectHydroEnsRace({ hasPreCutoffExhibition: true, predictions }))
      .toMatchObject({ selected: true, reason: "agreement" });
    expect(selectHydroEnsRace({
      hasPreCutoffExhibition: true,
      predictions: { ...predictions, Hydro: pick(HYDRO_VERSION, ["1-2-3", "2-1-3", "1-3-2"]) },
    })).toMatchObject({ selected: false, reason: "disagreement" });
  });

  it("skips without pre-cutoff exhibition and rejects incompatible predictions", () => {
    expect(selectHydroEnsRace({ hasPreCutoffExhibition: false, predictions }))
      .toMatchObject({ selected: false, reason: "missing-exhibition" });
    expect(selectHydroEnsRace({
      hasPreCutoffExhibition: true, predictions: { ...predictions, Hydro: pick("future", ["1-2-3", "1-3-2"]) },
    })).toBeUndefined();
  });
});
