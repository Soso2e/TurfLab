"""Horse Ticket Optimizer — 大規模NAR過去アーカイブでの時系列ウォークフォワード検証.

厳守事項:
- nar-csv 原本は読み取り専用（一切書き込まない）。
- オッズ・人気は一切使用しない。
- 各レースの予測は、そのレース日より前の過去走のみから構築する（未来情報リーク禁止）。
- NAR CSV には三連複払戻列が存在しないため、架空払戻は作らず、
  「的中率・3頭同時確率校正（対数損失・Brier）・連敗数・展開相関の効果」を大標本で検証する。
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
from forecast_lab.source import load_runs  # noqa: E402


def normalize_trio(nums: list[int]) -> tuple[int, int, int]:
    a, b, c = sorted(nums)
    return (a, b, c)


def softmax(scores: dict[int, float], temperature: float = 1.0) -> dict[int, float]:
    mx = max(scores.values())
    exps = {k: math.exp((v - mx) / temperature) for k, v in scores.items()}
    s = sum(exps.values()) or 1.0
    return {k: v / s for k, v in exps.items()}


def trio_probabilities(
    win_p: dict[int, float],
    discount: tuple[float, float] = (1.0, 1.0),
    styles: dict[int, str] | None = None,
    pace_corr: float = 0.0,
) -> tuple[dict[tuple[int, int, int], float], dict[int, float]]:
    nums = list(win_p.keys())
    if len(nums) < 3:
        return {}, {}
    d2, d3 = discount
    w2 = {n: win_p[n] ** d2 for n in nums}
    w3 = {n: win_p[n] ** d3 for n in nums}
    s2 = sum(w2.values())
    s3 = sum(w3.values())
    trios: dict[tuple[int, int, int], float] = defaultdict(float)
    for a in nums:
        pa = win_p[a]
        r2 = s2 - w2[a]
        if r2 <= 0:
            continue
        for b in nums:
            if b == a:
                continue
            pab = pa * w2[b] / r2
            r3 = s3 - w3[a] - w3[b]
            if r3 <= 0:
                continue
            for c in nums:
                if c == a or c == b:
                    continue
                prob = pab * w3[c] / r3
                if pace_corr != 0.0 and styles:
                    ga, gb, gc = styles.get(a, "unknown"), styles.get(b, "unknown"), styles.get(c, "unknown")
                    if "unknown" not in (ga, gb, gc):
                        if ga == gb == gc:
                            prob *= max(0.2, 1.0 + pace_corr)
                        else:
                            prob *= max(0.2, 1.0 - pace_corr * 0.35)
                trios[normalize_trio([a, b, c])] += prob
    total = sum(trios.values()) or 1.0
    norm_trios = {k: v / total for k, v in trios.items()}
    top3: dict[int, float] = defaultdict(float)
    for (a, b, c), p in norm_trios.items():
        top3[a] += p
        top3[b] += p
        top3[c] += p
    return norm_trios, dict(top3)


def infer_style(corner_pos: float | None, field_size: int) -> str:
    if corner_pos is None or field_size <= 0:
        return "unknown"
    ratio = corner_pos / max(1, field_size)
    if ratio <= 0.35:
        return "early"
    return "late"


def select_tickets(
    order: list[int],
    trio_p: dict[tuple[int, int, int], float],
    strategy: str,
    k: int,
) -> list[tuple[int, int, int]]:
    if len(order) < 3:
        return []
    ranked_trios = sorted(trio_p.items(), key=lambda x: (-x[1], x[0]))
    if strategy == "combo_prob":
        return [t for t, _ in ranked_trios[:k]]
    if strategy == "axis1":
        axis = order[0]
        cands = [(t, p) for t, p in ranked_trios if axis in t]
        return [t for t, _ in cands[:k]]
    if strategy == "axis2":
        a1, a2 = order[0], order[1]
        return [normalize_trio([a1, a2, order[i]]) for i in range(2, min(len(order), 2 + k))]
    if strategy == "box":
        box_n = 3 if k == 1 else (4 if k < 10 else 5)
        top = order[: min(box_n, len(order))]
        combos = []
        for i in range(len(top)):
            for j in range(i + 1, len(top)):
                for m in range(j + 1, len(top)):
                    t = normalize_trio([top[i], top[j], top[m]])
                    combos.append((t, trio_p.get(t, 0.0)))
        combos.sort(key=lambda x: (-x[1], x[0]))
        return [t for t, _ in combos[:k]]
    if strategy == "core_focus":
        out: list[tuple[int, int, int]] = []
        seen: set[tuple[int, int, int]] = set()
        def push(a: int, b: int, c: int) -> None:
            if len(out) >= k:
                return
            t = normalize_trio([a, b, c])
            if t not in seen:
                seen.add(t)
                out.append(t)
        push(order[0], order[1], order[2])
        for i in range(3, len(order)):
            push(order[0], order[1], order[i])
        for i in range(3, len(order)):
            push(order[0], order[2], order[i])
        for i in range(3, len(order)):
            push(order[1], order[2], order[i])
        return out
    if strategy == "formation":
        col1 = order[:2]
        col2 = order[:3]
        col3 = order[1 : min(7, len(order))]
        fset = set()
        for a in col1:
            for b in col2:
                if b == a:
                    continue
                for c in col3:
                    if c == a or c == b:
                        continue
                    fset.add(normalize_trio([a, b, c]))
        flist = sorted(((t, trio_p.get(t, 0.0)) for t in fset), key=lambda x: (-x[1], x[0]))
        return [t for t, _ in flist[:k]]
    return [t for t, _ in ranked_trios[:k]]


def main() -> None:
    parser = argparse.ArgumentParser()
    default_csv = os.path.join(os.environ.get("LOCALAPPDATA", ""), "TurfLab", "local-predictions", "nar-csv")
    parser.add_argument("--csv-dir", default=default_csv)
    parser.add_argument("--out-json", default="docs/experiments/horse-ticket-optimizer-nar-walkforward.json")
    args = parser.parse_args()

    runs, prov = load_runs(Path(args.csv_dir))
    # Group by race_id
    by_race: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in runs:
        if r.get("track") == "帯広ば":
            continue
        rid = str(r.get("race_id") or f"{r.get('date')}|{r.get('track')}|{r.get('race_no')}")
        by_race[rid].append(r)

    # Sort races strictly chronologically by date, track, race_no
    races = sorted(
        by_race.items(),
        key=lambda kv: (str(kv[1][0].get("date") or ""), str(kv[1][0].get("track") or ""), int(kv[1][0].get("race_no") or 0)),
    )

    # Strictly causal horse history (updated AFTER each race date!)
    horse_hist: dict[str, list[float]] = defaultdict(list)
    horse_style_hist: dict[str, list[str]] = defaultdict(list)
    pending_updates: list[tuple[str, float, str]] = []
    current_date: str | None = None

    # Evaluation window: walk-forward after 2026-07-15 (warm-up on earlier dates)
    warmup_cutoff = "2026-07-15"

    model_stats = {
        "harville": {"ll": 0.0, "brier": 0.0, "brier_n": 0, "n": 0, "top1_top3": 0},
        "henery_discount": {"ll": 0.0, "brier": 0.0, "brier_n": 0, "n": 0, "top1_top3": 0},
        "pace_correlated": {"ll": 0.0, "brier": 0.0, "brier_n": 0, "n": 0, "top1_top3": 0},
    }
    strategies = ["axis1", "axis2", "box", "formation", "core_focus", "combo_prob"]
    ks = [1, 3, 4, 6, 10, 12]
    strat_stats: dict[tuple[str, int], dict[str, int]] = {
        (s, k): {"hits": 0, "played": 0, "tickets": 0, "cur_lose": 0, "max_lose": 0, "axis_fail_hits": 0, "axis_fail_n": 0}
        for s in strategies
        for k in ks
    }

    eval_races = 0
    for rid, entries in races:
        date = str(entries[0].get("date") or "")
        if current_date is not None and date != current_date:
            # Flush previous day's results into causal history
            for hname, perf, st in pending_updates:
                horse_hist[hname].append(perf)
                if st != "unknown":
                    horse_style_hist[hname].append(st)
            pending_updates.clear()
        current_date = date

        # Build actual top3
        valid_entries = [e for e in entries if e.get("finish") is not None and e.get("horse_number") is not None]
        if len(valid_entries) < 4:
            continue
        sorted_fin = sorted(valid_entries, key=lambda e: int(e["finish"]))
        if len(sorted_fin) < 3 or sorted_fin[0]["finish"] != 1 or sorted_fin[1]["finish"] != 2 or sorted_fin[2]["finish"] != 3:
            # Still queue history updates below
            pass
        else:
            actual_top3 = [int(sorted_fin[0]["horse_number"]), int(sorted_fin[1]["horse_number"]), int(sorted_fin[2]["horse_number"])]
            if len(set(actual_top3)) == 3 and date >= warmup_cutoff:
                # Score only from causal history prior to `date`
                field_size = len(valid_entries)
                scores: dict[int, float] = {}
                styles: dict[int, str] = {}
                known_horses = 0
                for e in valid_entries:
                    hn = int(e["horse_number"])
                    hname = str(e.get("horse_name") or f"unknown:{hn}")
                    hist = horse_hist.get(hname, [])
                    if hist:
                        known_horses += 1
                        # Recency-weighted causal finish score (prior mean shrinkage)
                        recent = hist[-4:]
                        w = [0.4 ** (len(recent) - 1 - i) for i in range(len(recent))]
                        avg = sum(x * wi for x, wi in zip(recent, w)) / sum(w)
                        shrink = len(hist) / (len(hist) + 2.0)
                        scores[hn] = 0.0 + shrink * avg
                    else:
                        scores[hn] = 0.0
                    sh = horse_style_hist.get(hname, [])
                    if sh:
                        early_cnt = sum(1 for x in sh[-4:] if x == "early")
                        styles[hn] = "early" if early_cnt >= len(sh[-4:]) / 2 else "late"
                    else:
                        styles[hn] = "unknown"

                if known_horses >= 3:
                    eval_races += 1
                    win_p = softmax(scores, temperature=1.0)
                    actual_key = normalize_trio(actual_top3)
                    actual_set = set(actual_top3)
                    order = sorted(scores.keys(), key=lambda hn: (-scores[hn], hn))
                    axis_in_top3 = order[0] in actual_set

                    # Evaluate 3 joint models
                    for mid, cfg in [
                        ("harville", ((1.0, 1.0), 0.0)),
                        ("henery_discount", ((0.81, 0.69), 0.0)),
                        ("pace_correlated", ((0.85, 0.72), 0.14)),
                    ]:
                        trios, top3_p = trio_probabilities(win_p, discount=cfg[0], styles=styles, pace_corr=cfg[1])
                        ap = max(1e-6, trios.get(actual_key, 1e-6))
                        ms = model_stats[mid]
                        ms["ll"] += -math.log(ap)
                        for hn in order:
                            p = top3_p.get(hn, 0.0)
                            y = 1.0 if hn in actual_set else 0.0
                            ms["brier"] += (p - y) ** 2
                            ms["brier_n"] += 1
                        ms["n"] += 1
                        if axis_in_top3:
                            ms["top1_top3"] += 1

                        if mid == "harville":
                            for s in strategies:
                                for k in ks:
                                    picks = select_tickets(order, trios, s, k)
                                    st = strat_stats[(s, k)]
                                    st["played"] += 1
                                    st["tickets"] += len(picks)
                                    if not axis_in_top3:
                                        st["axis_fail_n"] += 1
                                    if actual_key in picks:
                                        st["hits"] += 1
                                        st["cur_lose"] = 0
                                        if not axis_in_top3:
                                            st["axis_fail_hits"] += 1
                                    else:
                                        st["cur_lose"] += 1
                                        if st["cur_lose"] > st["max_lose"]:
                                            st["max_lose"] = st["cur_lose"]

        # Queue causal history updates for this race (visible only on LATER dates)
        field_size = len(valid_entries)
        for e in valid_entries:
            hname = str(e.get("horse_name") or "")
            if not hname:
                continue
            fin = int(e["finish"])
            # Normalized finish percentile in [-1.5, +1.5]
            pct = 1.0 - (fin - 1) / max(1, field_size - 1)
            perf = (pct - 0.5) * 3.0
            cpos = e.get("corner4") or e.get("corner3")
            try:
                cpos_f = float(cpos) if cpos is not None else None
            except (TypeError, ValueError):
                cpos_f = None
            pending_updates.append((hname, perf, infer_style(cpos_f, field_size)))

    out = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "source_date_range": prov.get("date_range"),
        "warmup_cutoff": warmup_cutoff,
        "eval_races": eval_races,
        "has_trio_payouts": False,
        "uses_odds": False,
        "note": "NAR CSVには三連複払戻列が存在しないため、的中率・確率校正・連敗数のみを大標本で評価。",
        "calibration": {
            mid: {
                "races": s["n"],
                "trio_log_loss": round(s["ll"] / max(1, s["n"]), 4),
                "top3_brier": round(s["brier"] / max(1, s["brier_n"]), 4),
                "axis_top3_rate": round(s["top1_top3"] / max(1, s["n"]), 4),
            }
            for mid, s in model_stats.items()
        },
        "strategies": [
            {
                "strategy": s,
                "tickets": k,
                "played_races": st["played"],
                "avg_tickets": round(st["tickets"] / max(1, st["played"]), 2),
                "hit_count": st["hits"],
                "hit_rate": round(st["hits"] / max(1, st["played"]), 4),
                "max_losing_streak": st["max_lose"],
                "axis_fail_hit_rate": round(st["axis_fail_hits"] / max(1, st["axis_fail_n"]), 4),
            }
            for (s, k), st in strat_stats.items()
        ],
    }
    Path(args.out_json).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out_json).write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"ok": True, "eval_races": eval_races, "calibration": out["calibration"]}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
