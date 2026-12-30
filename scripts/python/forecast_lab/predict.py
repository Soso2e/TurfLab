"""Live M forecast for one upcoming race, emitted as a forecast-v1 record (odds-free)."""
from __future__ import annotations

import hashlib
import json
import sys
import time
from pathlib import Path
from typing import Any

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from . import pace as P  # noqa: E402
from .data import HistoryIndex, group_races  # noqa: E402
from .evaluate import ALL_COLS, VERSION  # noqa: E402
from .features import FEATURES, build_race_features  # noqa: E402
from .source import load_runs  # noqa: E402
from .models import ConditionalLogit, top3_probabilities  # noqa: E402

MIN_TRAIN = 150


def canonical(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def fit_model(runs: list[dict], before: str) -> dict[str, Any]:
    """Every fitted number of M1 and its corner/pace companions, as plain JSON. Uses rows before ``before`` only."""
    runs = [r for r in runs if r["date"] < before]
    races = group_races(runs)
    if len(races) < MIN_TRAIN:
        raise ValueError(f"only {len(races)} completed races before {before}; need {MIN_TRAIN} to fit M")
    idx = HistoryIndex(runs)
    X = [build_race_features(r, r["entries"], idx) for r in races]
    m1 = ConditionalLogit(ALL_COLS).fit(X, [r["winner_index"] for r in races])
    ridges: dict[str, Any] = {}
    for which in ("first", "last"):
        xs, ys = [], []
        for i, r in enumerate(races):
            n = len(r["entries"])
            for j, e in enumerate(r["entries"]):
                t = P.corner_rel(e, n, which)
                if t is not None:
                    xs.append(X[i][j, P.CORNER_FEATURES]); ys.append(t)
        if len(xs) >= 200:
            ridges[which] = _ridge_json(P.Ridge().fit(np.array(xs), np.array(ys)))
    targets = P.pace_targets(races)
    pt = [i for i, t in enumerate(targets) if t["z"] is not None]
    if len(pt) >= 40:
        ridges["pace"] = _ridge_json(P.Ridge().fit(np.array([P.race_pace_features(X[i]) for i in pt]),
                                                   np.array([targets[i]["z"] for i in pt])))
    return {"version": VERSION, "features": [FEATURES[c] for c in ALL_COLS], "fit_before": before, "races": len(races),
            "data_through": max(r["date"] for r in runs), "ridge": m1.ridge, "beta": m1.beta.tolist(),
            "mean": m1.std.mean.tolist(), "sd": m1.std.sd.tolist(), "ridges": ridges}


def _ridge_json(r: P.Ridge) -> dict[str, Any]:
    return {"mu": r.mu.tolist(), "sd": r.sd.tolist(), "w": r.w.tolist(), "b0": r.b0}


def _apply_ridge(r: dict[str, Any], x: np.ndarray) -> np.ndarray:
    return ((x - np.array(r["mu"])) / np.array(r["sd"])) @ np.array(r["w"]) + r["b0"]


def forecast_race(model: dict[str, Any], idx: HistoryIndex, pack: dict, cutoff_at: str, generated_at: str | None = None,
                  model_version: str | None = None, history: dict[str, Any] | None = None) -> dict[str, Any]:
    """forecast-v1 record of one race from an already fitted model. ``idx`` may hold later rows; only earlier days are read."""
    if model["version"] != VERSION or model["features"] != [FEATURES[c] for c in ALL_COLS]:
        raise ValueError("the saved model was fitted with other features; it cannot be used with this code")
    date = pack["race_date_jst"]
    entries = [e for e in pack["entries"] if e.get("status", "active") != "scratched"]
    race = {"track": pack["track"], "date": date, "race_no": pack.get("race_no"), "surface": pack.get("surface"),
            "distance_m": pack.get("distance_m")}
    pre = [{"track": race["track"], "date": date, "race_no": race["race_no"], "surface": race["surface"],
            "distance_m": race["distance_m"], "draw": e.get("draw_number"), "horse_number": e["horse_number"],
            "jockey": e.get("jockey_name"), "horse_name": e.get("horse_name"), "carried_weight_kg": e.get("weight_kg")}
           for e in entries]
    x = build_race_features(race, pre, idx)
    z = ((x[:, ALL_COLS] - np.array(model["mean"])) / np.array(model["sd"])) @ np.array(model["beta"])
    p = np.exp(z - z.max())
    p = p / p.sum()
    t3 = top3_probabilities(p)
    ranks = {w: (np.argsort(np.argsort(_apply_ridge(model["ridges"][w], x[:, P.CORNER_FEATURES]))) + 1).tolist()
             for w in ("first", "last") if w in model["ridges"]}
    pace_z = float(_apply_ridge(model["ridges"]["pace"], P.race_pace_features(x)[None, :])[0]) if "pace" in model["ridges"] else None
    hist_col = FEATURES.index("has_hist")
    horses = [{
        "horse_number": e["horse_number"], "win_probability": round(float(p[j]), 6),
        "top3_probability": round(float(min(1.0, t3[j])), 6),
        "corner_ranks": {w: int(ranks[w][j]) for w in ranks} or None,
        "missing": {"history": bool(x[j, hist_col] == 0.0)},
    } for j, e in enumerate(entries)]
    version = model_version or f"{VERSION}/M1"
    digest = hashlib.sha256(canonical({"pre": pre, "features": np.round(x, 6).tolist(), "model": version,
                                       "beta": model["beta"]}).encode()).hexdigest()
    return {
        "schema_version": "forecast-v1", "report_type": "race_forecast",
        "forecaster": {"id": "math-m1", "kind": "math", "model_version": version, "model_knowledge_cutoff": None},
        "race": {"race_key_human": f"{date}|{race['track']}|{race['race_no']}R", "date_jst": date, "track": race["track"],
                 "race_no": race["race_no"], "distance_m": race["distance_m"], "surface": race["surface"],
                 **({"scheduled_start_at_jst": pack["scheduled_start_at"]} if pack.get("scheduled_start_at") else {})},
        "cutoff_at": cutoff_at,
        "generated_at": generated_at or time.strftime("%Y-%m-%dT%H:%M:%S+09:00", time.gmtime(time.time() + 9 * 3600)),
        "input_hash": digest,
        "inputs_attestation": {"odds_used": False, "popularity_used": False, "external_forecasts_used": False},
        "horses": horses,
        "pace": {"class": P.classify(pace_z), "z": round(pace_z, 4)} if pace_z is not None else None,
        "reason_categories": [],
        "training": {"races": model["races"], "data_through": model["data_through"], "ridge": model["ridge"],
                     **({"history": history} if history else {})},
    }


def predict_race(runs: list[dict], pack: dict, cutoff_at: str, generated_at: str | None = None) -> dict[str, Any]:
    """Fit on everything before the race day, then forecast (manual command and demo)."""
    runs = [r for r in runs if r["date"] < pack["race_date_jst"]]  # defence in depth on top of the loader's before_date
    return forecast_race(fit_model(runs, pack["race_date_jst"]), HistoryIndex(runs), pack, cutoff_at, generated_at)


def run(csv_dir: Path, pack_path: Path, out_path: Path, cutoff_at: str, generated_at: str | None) -> dict:
    pack = json.loads(pack_path.read_text(encoding="utf-8"))
    runs, _ = load_runs(csv_dir)  # read-only; ZIPs included, duplicates removed
    rec = predict_race([r for r in runs if r["date"] < pack["race_date_jst"]], pack, cutoff_at, generated_at)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(rec, ensure_ascii=False, indent=1), encoding="utf-8")
    return rec
