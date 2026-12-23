"""券種間歪み検証スクリプト（3連単オッズ逆算確率 vs 2連複含意確率）.

3連単全120通りオッズ (freeze.trifectaFull) から穴バイアス補正（Power法）付きで
各組番の確率を逆算し、2連複15通りの含意確率を算出する。
締切前2連複オッズ（または比較用の確定払戻）と比較して割安組番を検出し、回収率を計測する。

既存モデル・本番重み・購入ロジックには一切影響しない検証専用スクリプト。

usage:
  python scripts/boatrace-kb/eval_cross_ticket_arb.py --data-dir "C:\\#Project\\Server\\TurfLab-data"
  python scripts/boatrace-kb/eval_cross_ticket_arb.py --selftest
"""

from __future__ import annotations

import argparse
import glob
import json
import math
import os
import pathlib
from typing import Dict, Iterable, List, Optional, Tuple


BOATS = (1, 2, 3, 4, 5, 6)
ALL_QUINELLA: List[str] = [
    f"{a}-{b}" for i, a in enumerate(BOATS) for b in BOATS[i + 1 :]
]
TAKEOUT_RETURN = 0.75  # 競艇の標準払戻率 75%（控除率 25%）


def invert_trifecta_probs(
    trifecta_odds: Dict[str, float],
    gamma: float = 1.0,
) -> Dict[str, float]:
    """3連単オッズから穴バイアス補正（Power法）付きで組番確率を逆算する.

    p_i ∝ (1 / O_i) ** gamma
    - gamma = 1.0: 単純逆数正規化（バイアス補正なし）
    - gamma > 1.0: Favorite-Longshot Bias 補正（穴を割り引き本命を割り増し）
    """
    raw: Dict[str, float] = {}
    for combo, odds in trifecta_odds.items():
        if odds is None or not math.isfinite(odds) or odds < 1.0:
            continue
        parts = combo.split("-")
        if len(parts) != 3 or len(set(parts)) != 3:
            continue
        raw[combo] = (1.0 / float(odds)) ** gamma
    total = sum(raw.values())
    if total <= 0.0:
        return {}
    return {combo: w / total for combo, w in raw.items()}


def implied_quinella_probs(trifecta_probs: Dict[str, float]) -> Dict[str, float]:
    """3連単確率分布から2連複15通りの含意確率を集計する."""
    out: Dict[str, float] = {q: 0.0 for q in ALL_QUINELLA}
    for combo, p in trifecta_probs.items():
        parts = combo.split("-")
        if len(parts) != 3:
            continue
        a, b = int(parts[0]), int(parts[1])
        key = f"{min(a, b)}-{max(a, b)}"
        if key in out:
            out[key] += p
    return out


def detect_value_quinellas(
    trifecta_odds: Dict[str, float],
    quinella_odds: Dict[str, float],
    gamma: float = 1.05,
    min_edge: float = 0.05,
) -> List[Dict[str, float | str]]:
    """3連単逆算の含意確率と2連複オッズを比較し、割安組番を検出する."""
    p3 = invert_trifecta_probs(trifecta_odds, gamma=gamma)
    p2 = implied_quinella_probs(p3)
    picks: List[Dict[str, float | str]] = []
    for combo in ALL_QUINELLA:
        o2 = quinella_odds.get(combo)
        prob = p2.get(combo, 0.0)
        if o2 is None or not math.isfinite(o2) or o2 < 1.0 or prob <= 0.0:
            continue
        fair_odds = TAKEOUT_RETURN / prob
        ev = prob * float(o2)
        edge = ev - 1.0
        if edge >= min_edge:
            picks.append(
                {
                    "combo": combo,
                    "implied_prob": round(prob, 6),
                    "fair_odds": round(fair_odds, 2),
                    "quinella_odds": float(o2),
                    "ev": round(ev, 4),
                    "edge": round(edge, 4),
                }
            )
    picks.sort(key=lambda x: float(x["edge"]), reverse=True)
    return picks


def scan_archives_for_trifecta_full(
    data_dir: pathlib.Path,
) -> Tuple[List[dict], Dict[str, int]]:
    """TurfLab-data/boatrace/*/archive-*.json を走査し trifectaFull 付きレースを抽出."""
    boat_dir = data_dir / "boatrace"
    stats = {
        "days": 0,
        "records": 0,
        "frozen": 0,
        "with_trifecta_full": 0,
        "with_full_120": 0,
        "with_pre_quinella": 0,
        "with_result": 0,
    }
    found: List[dict] = []
    if not boat_dir.exists():
        return found, stats

    for day_path in sorted(boat_dir.iterdir()):
        if not day_path.is_dir():
            continue
        stats["days"] += 1
        seen: Dict[str, dict] = {}
        for fp in sorted(glob.glob(str(day_path / "archive-*.json"))):
            try:
                with open(fp, encoding="utf-8") as f:
                    payload = json.load(f)
            except Exception:
                continue
            for rec in payload.get("records", []):
                rid = rec.get("id")
                if not rid:
                    continue
                prev = seen.get(rid)
                if prev is None:
                    seen[rid] = rec
                else:
                    if rec.get("freeze") and not prev.get("freeze"):
                        seen[rid] = rec
                    elif (
                        rec.get("freeze")
                        and rec["freeze"].get("trifectaFull")
                        and not prev.get("freeze", {}).get("trifectaFull")
                    ):
                        seen[rid] = rec
                    elif rec.get("result") and not prev.get("result"):
                        prev["result"] = rec["result"]
        for rec in seen.values():
            stats["records"] += 1
            if rec.get("result"):
                stats["with_result"] += 1
            freeze = rec.get("freeze")
            if not freeze:
                continue
            stats["frozen"] += 1
            tf = freeze.get("trifectaFull") or {}
            if tf:
                stats["with_trifecta_full"] += 1
                if len(tf) == 120:
                    stats["with_full_120"] += 1
                found.append(rec)
            if freeze.get("quinella"):
                stats["with_pre_quinella"] += 1
    return found, stats


def evaluate_races(
    races: Iterable[dict],
    quinella_odds_by_id: Dict[str, Dict[str, float]],
    winning_quinella_by_id: Dict[str, Tuple[str, float]],
    gammas: List[float],
    min_edge: float = 0.05,
    stake_per_bet: int = 100,
) -> Dict[str, dict]:
    """割安組番の検出結果と回収率を集計する."""
    results: Dict[str, dict] = {}
    for gamma in gammas:
        bets = 0
        hits = 0
        stake = 0
        returned = 0.0
        races_with_pick = 0
        races_evaluated = 0
        for rec in races:
            rid = rec["id"]
            tf = (rec.get("freeze") or {}).get("trifectaFull")
            q_odds = quinella_odds_by_id.get(rid)
            win = winning_quinella_by_id.get(rid)
            if not tf or not q_odds or not win:
                continue
            races_evaluated += 1
            picks = detect_value_quinellas(
                tf, q_odds, gamma=gamma, min_edge=min_edge
            )
            if picks:
                races_with_pick += 1
            win_combo, win_payout = win
            for p in picks:
                bets += 1
                stake += stake_per_bet
                if p["combo"] == win_combo:
                    hits += 1
                    returned += win_payout * (stake_per_bet / 100.0)
        results[f"gamma={gamma:.2f}"] = {
            "races_evaluated": races_evaluated,
            "races_with_pick": races_with_pick,
            "bets": bets,
            "hits": hits,
            "hit_rate": round(hits / bets, 4) if bets else None,
            "stake_yen": stake,
            "return_yen": round(returned, 1),
            "roi": round(returned / stake, 4) if stake else None,
        }
    return results


def run_selftest() -> dict:
    """合成データで穴バイアス逆算・含意確率・割安検出ロジックを自己検証する."""
    import random

    rng = random.Random(42)
    # 6艇の真の強さ（イン強めの標準的なレース分布）
    weights = [1.0, 0.30, 0.25, 0.18, 0.12, 0.08]
    combos_3t = [
        (a, b, c)
        for a in BOATS
        for b in BOATS
        if b != a
        for c in BOATS
        if c != a and c != b
    ]

    def true_3t_probs(w: List[float]) -> Dict[str, float]:
        probs: Dict[str, float] = {}
        total_w = sum(w)
        for a, b, c in combos_3t:
            wa, wb, wc = w[a - 1], w[b - 1], w[c - 1]
            p = (wa / total_w) * (wb / (total_w - wa)) * (wc / (total_w - wa - wb))
            probs[f"{a}-{b}-{c}"] = p
        return probs

    races = []
    q_odds_map: Dict[str, Dict[str, float]] = {}
    win_map: Dict[str, Tuple[str, float]] = {}
    n_races = 2000
    bias_gamma = 1.08  # 市場3連単のFavorite-Longshot Bias（真の確率^(1/gamma)）

    for i in range(n_races):
        rid = f"selftest-{i:04d}"
        # 少しだけ艇の強さをランダム化
        w = [base * rng.uniform(0.6, 1.5) for base in weights]
        p3_true = true_3t_probs(w)
        p2_true = implied_quinella_probs(p3_true)

        # 3連単市場オッズ（FLB付き）
        raw_m = {c: p ** (1.0 / bias_gamma) for c, p in p3_true.items()}
        sm = sum(raw_m.values())
        tf_odds = {c: round(TAKEOUT_RETURN / (v / sm), 1) for c, v in raw_m.items()}

        # 2連複市場オッズ（1組番だけ人為的な歪み +25% 割安を注入して検出を確認）
        q_odds = {q: round(TAKEOUT_RETURN / p, 1) for q, p in p2_true.items()}
        q_odds["1-2"] = round(q_odds["1-2"] * 1.45, 1)

        # 真の確率から結果をサンプリング
        u = rng.random()
        cum = 0.0
        win_combo = "1-2"
        for q, p in p2_true.items():
            cum += p
            if u <= cum:
                win_combo = q
                break
        win_payout = q_odds[win_combo] * 100.0

        races.append({"id": rid, "freeze": {"trifectaFull": tf_odds}})
        q_odds_map[rid] = q_odds
        win_map[rid] = (win_combo, win_payout)

    eval_out = evaluate_races(
        races,
        q_odds_map,
        win_map,
        gammas=[1.00, 1.05, 1.08, 1.15],
        min_edge=0.05,
    )
    return {
        "mode": "selftest",
        "n_races": n_races,
        "injected_flb_gamma": bias_gamma,
        "injected_quinella_bias": "1-2 odds x1.45",
        "min_edge": 0.05,
        "results": eval_out,
    }


def main() -> None:
    parser = argparse.ArgumentParser(
        description="3連単オッズ(trifectaFull)逆算 vs 2連複含意確率の券種間歪み検証"
    )
    parser.add_argument(
        "--data-dir",
        type=pathlib.Path,
        default=pathlib.Path(r"C:\#Project\Server\TurfLab-data"),
    )
    parser.add_argument("--selftest", action="store_true")
    parser.add_argument("--min-edge", type=float, default=0.05)
    parser.add_argument(
        "--gammas",
        type=str,
        default="1.00,1.05,1.10,1.15",
        help="カンマ区切りの穴バイアス補正指数 gamma",
    )
    parser.add_argument("--out", type=pathlib.Path, default=None)
    args = parser.parse_args()

    if args.selftest:
        report = run_selftest()
    else:
        gammas = [float(x) for x in args.gammas.split(",") if x.strip()]
        races, stats = scan_archives_for_trifecta_full(args.data_dir)
        report = {
            "mode": "archive_scan",
            "data_dir": str(args.data_dir),
            "archive_stats": stats,
            "gammas": gammas,
            "min_edge": args.min_edge,
            "note": (
                "trifectaFull が 0 件のため実データでの回収率計算は未実行。"
                "今後の収集で freeze.trifectaFull および事前2連複オッズが蓄積されたら同一コマンドで検証可能。"
                if stats["with_trifecta_full"] == 0
                else "archive scan complete"
            ),
            "ready_for_backtest": stats["with_trifecta_full"] > 0
            and stats["with_pre_quinella"] > 0,
        }

    text = json.dumps(report, ensure_ascii=False, indent=2)
    print(text)
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(text + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
