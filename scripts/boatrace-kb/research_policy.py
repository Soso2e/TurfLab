"""開発期間(DEV)だけで、券種×点数×選定強度のグリッドを評価する。テスト期間は読まない。
usage: python research_policy.py FEAT PARSED PRED_DIR VARIANT OUT_CSV [DEV_FROM DEV_TO]
"""
import sys
import numpy as np
import pandas as pd
from evalkit import load_preds, bet_probs, return_matrix, summarize, KEY
from settle import Settler

BETS = ["trifecta", "trio", "exacta"]
NS = {"trifecta": [1, 2, 3, 4, 6, 8, 10, 12], "trio": [1, 2, 3, 4, 5, 6], "exacta": [1, 2, 3, 4, 5, 6]}
PER_DAY = [3, 5, 10, 15, 20, 30, 60, 1000]


def build(pred_dir, variant, parsed, d0, d1):
    keys, P, p1 = load_preds(pred_dir, variant)
    m = ((keys.date >= d0) & (keys.date <= d1)).to_numpy()
    keys, P, p1 = keys[m].reset_index(drop=True), P[m], p1[m]
    st = Settler(parsed)
    R = {b: return_matrix(st, keys, b) for b in BETS}
    ok = ~np.isnan(R["trifecta"][0]).any(1)
    keys, P, p1 = keys[ok].reset_index(drop=True), P[ok], p1[ok]
    R = {b: (R[b][0][ok], R[b][1][ok]) for b in BETS}
    return keys, P, p1, R


def tickets(Q, n):
    return np.argsort(-Q, 1)[:, :n]


def evaluate(keys, Q, ret, hit, n, score, per_day_target, label):
    ndays = keys.date.nunique()
    k = int(per_day_target * ndays)
    order = np.argsort(-score)
    sel = order[:min(k, len(order))]
    t = tickets(Q[sel], n)
    rr = np.take_along_axis(ret[sel], t, 1)
    hh = np.take_along_axis(hit[sel], t, 1).any(1)
    thr = score[sel].min() if len(sel) else np.nan
    s = summarize(keys.date.to_numpy()[sel], np.full(len(sel), 100.0 * n), rr.sum(1), hh, label)
    s["threshold"] = round(float(thr), 5)
    return s


def main():
    feat, parsed, pred_dir, variant, out = sys.argv[1:6]
    d0, d1 = (sys.argv[6], sys.argv[7]) if len(sys.argv) > 7 else ("2025-10-01", "2026-06-30")
    keys, P, p1, R = build(pred_dir, variant, parsed, d0, d1)
    rows = []
    for bet in BETS:
        Q = bet_probs(P, bet)
        Qs = -np.sort(-Q, 1)
        ret, hit = R[bet]
        for n in NS[bet]:
            mass = Qs[:, :n].sum(1)
            for pdt in PER_DAY:
                s = evaluate(keys, Q, ret, hit, n, mass, pdt, f"{variant}|{bet}|top{n}|mass|{pdt}/day")
                s.update(bet=bet, n=n, score="mass", per_day_target=pdt)
                rows.append(s)
    df = pd.DataFrame(rows)
    df.to_csv(out, index=False)
    pd.set_option("display.width", 250); pd.set_option("display.max_rows", 500)
    print(df[["label", "races", "per_day", "hit", "roi", "roi_lo", "roi_hi", "roi_ex_max", "max_lose_streak", "win_days", "threshold"]].to_string())


if __name__ == "__main__":
    main()
