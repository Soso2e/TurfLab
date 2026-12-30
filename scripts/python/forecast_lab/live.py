"""Daily use of M1 by the Worker: weights are fitted once and frozen, only the history moves forward.

- The model file is written once, from races before FINAL_CHECK_START. Later runs load it and never refit, so
  weights cannot drift with new results (changing them needs a new version and the owner's approval).
- History features do use every completed day before the race. Horses whose latest runs are newer than the
  archive get them from the race pack's own past-run list.
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
from typing import Any

from analyze_history import norm_surface, norm_text, norm_track

from .data import FINAL_CHECK_START, HistoryIndex
from .evaluate import VERSION
from .predict import canonical, fit_model, forecast_race
from .source import load_runs


def frozen_model(path: Path, runs: list[dict]) -> dict[str, Any]:
    if path.exists():
        saved = json.loads(path.read_text(encoding="utf-8"))
        if hashlib.sha256(canonical(saved["model"]).encode()).hexdigest() != saved["sha256"]:
            raise ValueError("the frozen model file was altered")
        return saved
    model = fit_model(runs, FINAL_CHECK_START)
    saved = {"sha256": hashlib.sha256(canonical(model).encode()).hexdigest(), "model": model}
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(saved, ensure_ascii=False, indent=1), encoding="utf-8")
    try:
        os.link(tmp, path)  # fails if another process froze one first
    except FileExistsError:
        return json.loads(path.read_text(encoding="utf-8"))
    finally:
        tmp.unlink(missing_ok=True)
    return saved


def pack_runs(horses: list[dict], names: dict[int, str], race_date: str) -> list[dict]:
    """Past runs of the pack in the archive's row shape. Rows without a finish or field size say too little."""
    out = []
    for h in horses:
        name = names.get(h.get("horse_number"))
        for r in h.get("recent_runs") or []:
            date, finish, size = r.get("date_jst"), r.get("finish"), r.get("field_size")
            if not name or not date or date >= race_date or not isinstance(finish, int) or not isinstance(size, int) \
                    or not 1 <= finish <= size:
                continue
            track = norm_track(r.get("track"))
            out.append({"track": track, "date": date, "race_no": f"pack:{name}", "surface": norm_surface(r.get("surface")),
                        "distance_m": r.get("distance_m"), "horse_name": name, "finish": finish, "field_size": size,
                        "corners": [c for c in r.get("corners") or [] if isinstance(c, int) and 1 <= c <= size],
                        "last_3f_s": None})
    return out


def run_live(request: dict[str, Any], csv_dir: Path, model_path: Path) -> dict[str, Any]:
    pack = {**request["race"], "track": norm_track(request["race"]["track"]),
            "surface": norm_surface(request["race"].get("surface")),
            "entries": [{**e, "horse_name": norm_text(e.get("horse_name")), "jockey_name": norm_text(e.get("jockey_name"))}
                        for e in request["race"]["entries"]]}
    runs, _ = load_runs(csv_dir)
    saved = frozen_model(model_path, runs)
    date = pack["race_date_jst"]
    before = [r for r in runs if r["date"] < date]
    if not before:  # without history every horse looks alike; that is not a forecast
        raise ValueError("no archive rows before the race day")
    idx = HistoryIndex(before)
    names = {e["horse_number"]: e["horse_name"] for e in pack["entries"]}
    added = idx.add_horse_runs(pack_runs(request.get("horses") or [], names, date))
    history = {"archive_through": max(r["date"] for r in before), "pack_runs_added": added}
    return forecast_race(saved["model"], idx, pack, request["cutoff_at"], request.get("generated_at"),
                         f"{VERSION}/M1-frozen-{saved['sha256'][:8]}", history)
