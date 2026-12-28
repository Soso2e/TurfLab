"""Which way of buying quinella / trio / trifecta would have paid, on the dev window only.

Walk-forward throughout: the win model, its calibration, the blend with the market and the
2nd/3rd-place discounts are all fitted on earlier days. Odds never enter the ability model; they are
used for payouts, for the market benchmark and for the expected-value rules.

The archive holds FINAL odds, which nobody can see before betting closes. Rules that select on odds are
therefore an optimistic bound, not something that could have been executed.
"""
from __future__ import annotations

import csv
import io
import math
import unicodedata
import zipfile
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any, Iterator

import numpy as np

from analyze_history import norm_date, norm_track, parse_int

from .data import HistoryIndex, group_races
from .evaluate import ALL_COLS, CAL_BINS, DEFAULT_CONFIG, _days
from .features import FEATURES, build_race_features
from .models import ConditionalLogit
from .stats import paired_difference, verdict

TICKETS_VERSION = "ticket-lab-v1"
KINDS = {"単勝": "win", "馬連": "quinella", "馬複": "quinella", "馬番連勝複式": "quinella", "馬連複": "quinella",
         "3連複": "trio", "三連複": "trio", "3連単": "trifecta", "三連単": "trifecta"}
SIZE = {"win": 1, "quinella": 2, "trio": 3, "trifecta": 3}
BET_KINDS = ("quinella", "trio", "trifecta")
TOP_K = (1, 3, 6, 10)
EV_MIN = (1.0, 1.2, 1.5)
EV_MAX_TICKETS = 6
MIN_CALIBRATION_RACES = 500
MAX_NUMBER = 18

Key = tuple[str, str, int]


# --------------------------------------------------------------------------- odds archive

def _text(raw: bytes) -> str:
    return "cp932" if _is_cp932(raw) else "utf-8-sig"


def _is_cp932(raw: bytes) -> bool:
    try:
        raw.decode("utf-8")
        return False
    except UnicodeDecodeError as e:
        return e.start < len(raw) - 4  # a cut multi-byte character at the very end is not evidence


def _odds_streams(src: Path) -> Iterator[io.TextIOBase]:
    for f in sorted(src.iterdir()):
        low = f.name.lower()
        if low.endswith("_odds.zip"):
            with zipfile.ZipFile(f) as z:
                for m in z.infolist():
                    if m.is_dir() or not m.filename.lower().endswith(".csv"):
                        continue
                    with z.open(m) as probe:
                        enc = _text(probe.read(65536))
                    with z.open(m) as h:
                        yield io.TextIOWrapper(h, encoding=enc, errors="replace", newline="")
        elif low.endswith("_odds.csv"):
            with open(f, "rb") as probe:
                enc = _text(probe.read(65536))
            with open(f, encoding=enc, errors="replace", newline="") as h:
                yield h


def load_odds(src: Path, wanted: set[Key]) -> tuple[dict[Key, dict[str, np.ndarray]], dict[str, Any]]:
    """Final odds of the wanted races only. Columns as in the official archive:
    track, date, race number, ticket kind, horse 1..3, odds."""
    out: dict[Key, dict[str, np.ndarray]] = {}
    kinds: Counter = Counter()
    bad = files = 0
    cache: dict[tuple[str, str, str], Key] = {}
    for stream in _odds_streams(src):
        files += 1
        for n, row in enumerate(csv.reader(stream)):
            if n == 0 or len(row) < 8:
                continue
            raw = (row[0], row[1], row[2])
            key = cache.get(raw)
            if key is None:
                key = cache[raw] = (norm_track(row[0]), norm_date(row[1]) or "", parse_int(row[2]) or 0)
            if key not in wanted:
                continue
            label = unicodedata.normalize("NFKC", row[3]).strip()
            kinds[label] += 1
            kind = KINDS.get(label)
            if kind is None:
                continue
            try:
                nums = [int(v) for v in row[4:4 + SIZE[kind]]]
                odds = float(row[7])
            except ValueError:
                bad += 1
                continue
            if not all(1 <= v <= MAX_NUMBER for v in nums) or len(set(nums)) != len(nums) or not odds >= 1:
                bad += 1
                continue
            table = out.setdefault(key, {})
            if kind not in table:
                table[kind] = np.zeros((MAX_NUMBER + 1,) * SIZE[kind], dtype=np.float32)
            table[kind][tuple(nums if kind == "trifecta" else sorted(nums))] = odds
    return out, {"files": files, "races": len(out), "rows_by_kind": dict(kinds), "unusable_rows": bad}


# --------------------------------------------------------------------------- probabilities

def order_probs(p: np.ndarray, discount: tuple[float, float] = (1.0, 1.0)) -> np.ndarray:
    """P(first=a, second=b, third=c). Same formula as scripts/order-probabilities.ts."""
    s, t = p ** discount[0], p ** discount[1]
    n = len(p)
    second = s[None, :] / np.clip(s.sum() - s[:, None], 1e-12, None)
    third = t[None, None, :] / np.clip(t.sum() - t[:, None, None] - t[None, :, None], 1e-12, None)
    cube = p[:, None, None] * second[:, :, None] * third
    i = np.arange(n)
    cube[i, i, :] = 0
    cube[:, i, i] = 0
    cube[i, :, i] = 0
    return cube


def ticket_probs(cube: np.ndarray) -> dict[str, np.ndarray]:
    """Unordered tickets are stored at ascending indices only."""
    n = len(cube)
    pair = cube.sum(axis=2)
    pair = np.triu(pair + pair.T, 1)
    trio = sum(np.transpose(cube, ax) for ax in ((0, 1, 2), (0, 2, 1), (1, 0, 2), (1, 2, 0), (2, 0, 1), (2, 1, 0)))
    i = np.arange(n)
    trio = trio * ((i[:, None, None] < i[None, :, None]) & (i[None, :, None] < i[None, None, :]))
    return {"quinella": pair, "trio": trio, "trifecta": cube}


def _softmax(z: np.ndarray) -> np.ndarray:
    e = np.exp(z - z.max())
    return e / e.sum()


def fit_powers(cols: list[np.ndarray], winners: list[int], ridge: float = 1.0) -> np.ndarray:
    """Conditional logit on log-probability columns: p_i proportional to exp(sum_k w_k x_ik). Newton."""
    from .models import fit_clogit
    return fit_clogit(cols, winners, ridge)


def fit_discount(ps: list[np.ndarray], tops: list[tuple[int, int, int]]) -> tuple[float, float]:
    """Second and third place exponents by likelihood; the two terms separate."""
    grid = np.arange(0.4, 1.2001, 0.05)
    n = max(len(p) for p in ps)
    logp = np.full((len(ps), n), -np.inf)
    for k, p in enumerate(ps):
        logp[k, :len(p)] = np.log(np.clip(p, 1e-9, None))
    top = np.array(tops)
    rows = np.arange(len(ps))
    best = []
    for place in (1, 2):
        left = logp.copy()
        for earlier in range(place):
            left[rows, top[:, earlier]] = -np.inf
        chosen = left[rows, top[:, place]]
        scores = []
        for g in grid:
            z = np.where(np.isfinite(left), g * left, -np.inf)
            m = z.max(axis=1)
            scores.append(float((g * chosen - m - np.log(np.exp(z - m[:, None]).sum(axis=1))).sum()))
        best.append(round(float(grid[int(np.argmax(scores))]), 2))
    return best[0], best[1]


# --------------------------------------------------------------------------- walk-forward

def _top3(race: dict[str, Any]) -> tuple[int, int, int] | None:
    """Row indices of places 1, 2, 3; None when a dead heat makes the ticket result ambiguous."""
    where = [[i for i, e in enumerate(race["entries"]) if e.get("finish") == k] for k in (1, 2, 3)]
    return tuple(w[0] for w in where) if all(len(w) == 1 for w in where) else None  # type: ignore[return-value]


def _calibration(rows: list[tuple[float, int]]) -> list[dict[str, Any]]:
    out = []
    for lo, hi in zip(CAL_BINS[:-1], CAL_BINS[1:]):
        sel = [(p, y) for p, y in rows if lo <= p < hi]
        if sel:
            out.append({"bin": [lo, round(min(hi, 1.0), 3)], "n": len(sel),
                        "mean_p": round(float(np.mean([p for p, _ in sel])), 4),
                        "win_rate": round(float(np.mean([y for _, y in sel])), 4)})
    return out


class Ledger:
    """Flat 100-yen bets of one rule, one entry per race with at least one ticket."""

    def __init__(self) -> None:
        self.days: list[str] = []
        self.stake: list[float] = []
        self.back: list[float] = []

    def add(self, day: str, tickets: int, payout: float) -> None:
        if tickets:
            self.days.append(day); self.stake.append(100.0 * tickets); self.back.append(payout)

    def report(self, split_day: str, boot: int = 1000) -> dict[str, Any]:
        n = len(self.stake)
        if not n:
            return {"races": 0}
        stake, back = np.array(self.stake), np.array(self.back)
        by: dict[str, list[float]] = defaultdict(lambda: [0.0, 0.0])
        for d, s, b in zip(self.days, stake, back):
            by[d][0] += s; by[d][1] += b
        arr = np.array(list(by.values()))
        idx = np.random.default_rng(20261227).integers(0, len(arr), size=(boot, len(arr)))
        rois = arr[idx, 1].sum(axis=1) / arr[idx, 0].sum(axis=1)
        streak = worst = 0
        for b in back:
            streak = 0 if b > 0 else streak + 1
            worst = max(worst, streak)
        first = np.array([d < split_day for d in self.days])

        def roi(mask: np.ndarray) -> float | None:
            return round(float(back[mask].sum() / stake[mask].sum()), 4) if mask.any() else None

        return {"races": n, "tickets_per_race": round(float(stake.mean() / 100), 2),
                "hit_rate": round(float((back > 0).mean()), 4), "roi": roi(np.ones(n, bool)),
                "roi_ci95": [round(float(v), 4) for v in np.percentile(rois, [2.5, 97.5])],
                "roi_without_best_payout": round(float((back.sum() - back.max()) / stake.sum()), 4),
                "roi_first_half": roi(first), "roi_second_half": roi(~first),
                "median_payout_when_hit": round(float(np.median(back[back > 0])), 0) if (back > 0).any() else None,
                "longest_losing_streak": worst}


def run_ticket_study(runs: list[dict], odds_dir: Path, cfg: dict | None = None) -> dict[str, Any]:
    cfg = {**DEFAULT_CONFIG, **(cfg or {})}
    races = group_races(runs)
    dates = sorted({r["date"] for r in races})
    holdout_start = dates[int(len(dates) * (1 - cfg["holdout_frac"]))]
    races = [r for r in races if r["date"] < holdout_start]  # the reserved days are never read here
    idx = HistoryIndex([r for r in runs if r["date"] < holdout_start])
    odds, odds_info = load_odds(odds_dir, {r["key"] for r in races})
    X = [build_race_features(r, r["entries"], idx) for r in races]
    winners = [r["winner_index"] for r in races]
    has_hist = FEATURES.index("has_hist")

    skipped: Counter = Counter()
    past: list[dict[str, Any]] = []      # out-of-sample predictions already settled
    today: list[dict[str, Any]] = []
    scored: list[dict[str, Any]] = []
    model = None
    params: dict[str, Any] | None = None
    history: list[dict[str, Any]] = []
    last_fit = current = None
    for i, r in enumerate(races):
        d = r["date"]
        if d != current:
            past += today
            today, current = [], d
            train = [k for k in range(i) if races[k]["date"] < d]
            if len(train) >= cfg["min_train_races"] and (last_fit is None or _days(d, last_fit) >= cfg["refit_days"]):
                model = ConditionalLogit(ALL_COLS).fit([X[k] for k in train], [winners[k] for k in train])
                last_fit = d
                if len(past) >= MIN_CALIBRATION_RACES:
                    params = _fit_layers(past)
                    history.append({"from": d, "races": len(past), **{k: np.round(v, 3).tolist() for k, v in params.items()}})
        if model is None:
            continue
        top = _top3(r)
        table = odds.get(r["key"])
        if top is None or table is None:
            skipped["dead_heat_or_fewer_than_three_finishers" if top is None else "no_odds"] += 1
            continue
        nums = [e.get("horse_number") or 0 for e in r["entries"]]
        win_odds = table["win"][nums] if "win" in table else np.zeros(len(nums))
        if not (win_odds > 0).all() or any(k not in table for k in BET_KINDS):
            skipped["incomplete_odds"] += 1
            continue
        market = 1 / win_odds.astype(float)
        row = {"day": d, "track": r["track"], "nums": np.array(nums), "top": top, "winner": r["winner_index"],
               "raw": np.clip(model.predict(X[i]), 1e-6, None), "market": market / market.sum(),
               "miss": float(1 - X[i][:, has_hist].mean()), "key": r["key"]}
        today.append(row)
        if params is not None:
            scored.append({**row, **_apply_layers(row, params)})
    if not scored:
        return {"version": TICKETS_VERSION, "status": "no_scored_races", "odds": odds_info, "skipped": dict(skipped)}
    return _report(scored, odds, {"version": TICKETS_VERSION, "status": "ok", "mode": "dev",
                                  "holdout_start": holdout_start, "odds": odds_info, "skipped": dict(skipped),
                                  "layer_fits": history[:1] + history[-1:]})


def _cal_columns(row: dict[str, Any]) -> np.ndarray:
    lp = np.log(row["raw"])
    return np.stack([lp, lp * row["miss"]], axis=1)  # trust shrinks (or not) with the share of unraced horses


def _blend_columns(cal: np.ndarray, market: np.ndarray) -> np.ndarray:
    return np.stack([np.log(np.clip(cal, 1e-9, None)), np.log(market)], axis=1)


def _fit_layers(past: list[dict[str, Any]]) -> dict[str, np.ndarray]:
    w = [r["winner"] for r in past]
    tops = [r["top"] for r in past]
    cal_w = fit_powers([_cal_columns(r) for r in past], w)
    cal = [_softmax(_cal_columns(r) @ cal_w) for r in past]
    blend_w = fit_powers([_blend_columns(c, r["market"]) for c, r in zip(cal, past)], w)
    blend = [_softmax(_blend_columns(c, r["market"]) @ blend_w) for c, r in zip(cal, past)]
    return {"calibration": cal_w, "blend": blend_w,
            "discount_calibrated": np.array(fit_discount(cal, tops)),
            "discount_market": np.array(fit_discount([r["market"] for r in past], tops)),
            "discount_blend": np.array(fit_discount(blend, tops))}


def _apply_layers(row: dict[str, Any], params: dict[str, np.ndarray]) -> dict[str, Any]:
    cal = _softmax(_cal_columns(row) @ params["calibration"])
    blend = _softmax(_blend_columns(cal, row["market"]) @ params["blend"])
    return {"calibrated": cal, "blend": blend, "discounts": {
        "raw": (1.0, 1.0), "calibrated": tuple(params["discount_calibrated"]),
        "market": tuple(params["discount_market"]), "blend": tuple(params["discount_blend"])}}


def _report(scored: list[dict[str, Any]], odds: dict, head: dict[str, Any]) -> dict[str, Any]:
    sources = ("raw", "calibrated", "market", "blend")
    days = [r["day"] for r in scored]
    split = sorted(set(days))[len(set(days)) // 2]
    win_ll = {s: [-math.log(r[s][r["winner"]]) for r in scored] for s in sources}
    order_ll: dict[str, list[float]] = {s: [] for s in (*sources, "calibrated_no_discount")}
    rules: dict[str, Ledger] = defaultdict(Ledger)
    strata: dict[str, Ledger] = defaultdict(Ledger)
    everything = {k: [0.0, 0.0] for k in BET_KINDS}
    big_trio = [0, 0.0]               # the rule book drops trio payouts above 11,000 yen from learning
    ev_bins: dict[str, list[float]] = defaultdict(lambda: [0.0, 0.0, 0.0])
    for r in scored:
        table, ix = odds[r["key"]], r["nums"]
        order = np.argsort(ix)            # tickets are looked up at ascending horse numbers
        numbers = ix[order]
        place = {int(old): new for new, old in enumerate(order)}
        a, b, c = (place[t] for t in r["top"])
        hit = {"quinella": tuple(sorted((a, b))), "trio": tuple(sorted((a, b, c))), "trifecta": (a, b, c)}
        prices = {"quinella": table["quinella"][np.ix_(numbers, numbers)],
                  "trio": table["trio"][np.ix_(numbers, numbers, numbers)],
                  "trifecta": table["trifecta"][np.ix_(numbers, numbers, numbers)]}
        for k in BET_KINDS:
            on_sale = prices[k] > 0
            everything[k][0] += float(on_sale.sum()); everything[k][1] += float(prices[k][hit[k]])
        if prices["trio"][hit["trio"]] > 110:
            big_trio[0] += 1; big_trio[1] += float(prices["trio"][hit["trio"]])
        order_ll["calibrated_no_discount"].append(-math.log(max(order_probs(r["calibrated"][order])[a, b, c], 1e-12)))
        for s in sources:
            cube = order_probs(r[s][order], r["discounts"][s])
            order_ll[s].append(-math.log(max(float(cube[a, b, c]), 1e-12)))
            probs = ticket_probs(cube)
            for k in BET_KINDS:
                price = prices[k].ravel()
                p = np.where(price > 0, probs[k].ravel(), 0.0)
                target = int(np.ravel_multi_index(hit[k], prices[k].shape))
                pay = 100.0 * float(price[target])
                ranked = np.argsort(-p, kind="stable")[:max(TOP_K)]
                for top in TOP_K:
                    chosen = ranked[:top][p[ranked[:top]] > 0]
                    won = pay if target in chosen else 0.0
                    rules[f"{k}|{s}|top{top}"].add(r["day"], len(chosen), won)
                    if s == "calibrated" and top == 6:
                        group = "banei" if r["track"].startswith("帯広") else "flat"
                        strata[f"{k}|{group}"].add(r["day"], len(chosen), won)
                        if group == "flat":
                            strata[f"{k}|field{'<=9' if len(ix) <= 9 else '>=10'}"].add(r["day"], len(chosen), won)
                            strata[f"{k}|unraced{'<10%' if r['miss'] < 0.1 else '>=10%'}"].add(r["day"], len(chosen), won)
                            strata[f"{k}|favourite{'>=40%' if r[s].max() >= 0.4 else '<40%'}"].add(r["day"], len(chosen), won)
                if s in ("calibrated", "blend"):
                    ev = p * price
                    for low in EV_MIN:
                        ok = np.flatnonzero(ev >= low)
                        chosen = ok[np.argsort(-p[ok], kind="stable")][:EV_MAX_TICKETS]  # likeliest first
                        rules[f"{k}|{s}|ev>={low}"].add(r["day"], len(chosen), pay if target in chosen else 0.0)
                    for lo, hi in ((0, .6), (.6, .8), (.8, 1.0), (1.0, 1.2), (1.2, 1.5), (1.5, 2.0), (2.0, 1e9)):
                        inside = (ev >= lo) & (ev < hi) & (p > 0)
                        cell = ev_bins[f"{k}|{s}|{lo}-{'' if hi > 1e8 else hi}"]
                        cell[0] += float(inside.sum()); cell[1] += float(ev[inside].sum())
                        cell[2] += pay / 100 if inside[target] else 0.0

    def pair(x: list[float], y: list[float]) -> dict[str, Any]:
        d = paired_difference(x, y, days)
        return {**d, "verdict": verdict(d)}

    return {**head, "window": {"races": len(scored), "days": len(set(days)), "first": min(days), "last": max(days), "second_half_from": split},
            "win_log_loss": {s: round(float(np.mean(v)), 5) for s, v in win_ll.items()},
            "win_log_loss_pairs": {"calibrated_vs_raw": pair(win_ll["calibrated"], win_ll["raw"]),
                                   "calibrated_vs_market": pair(win_ll["calibrated"], win_ll["market"]),
                                   "blend_vs_market": pair(win_ll["blend"], win_ll["market"])},
            "win_calibration": {s: _calibration([(float(p), int(j == r["winner"])) for r in scored for j, p in enumerate(r[s])]) for s in sources},
            "order_log_loss": {s: round(float(np.mean(v)), 5) for s, v in order_ll.items()},
            "order_log_loss_pairs": {"discount_vs_none": pair(order_ll["calibrated"], order_ll["calibrated_no_discount"]),
                                     "calibrated_vs_raw": pair(order_ll["calibrated"], order_ll["raw"]),
                                     "blend_vs_market": pair(order_ll["blend"], order_ll["market"])},
            "buy_every_ticket_roi": {k: round(v[1] / v[0], 4) for k, v in everything.items()},
            "trio_payouts_over_11000_yen": {"race_share": round(big_trio[0] / len(scored), 4),
                                            "share_of_all_trio_returns": round(big_trio[1] / max(everything["trio"][1], 1e-9), 4)},
            "rules_tested": len(rules), "rules": {k: v.report(split) for k, v in sorted(rules.items())},
            "strata_calibrated_top6": {k: v.report(split) for k, v in sorted(strata.items())},
            "expected_vs_actual_roi": {k: {"tickets": int(n), "expected": round(e / n, 3), "actual": round(g / n, 3)}
                                       for k, (n, e, g) in ev_bins.items() if n},
            "notes": ["Final odds: rules marked ev>= and the market/blend sources use prices unknown before betting closes.",
                      "Flat 100 yen per ticket. Races with a dead heat in the first three are excluded.",
                      "Horses that started but did not finish are missing from the loaded runs, so tickets on them are not counted as losses.",
                      "Many rules are compared on one window; the best one is flattered by selection."]}
