"""1号艇が1着にならないレースの予測力。
(1) P(1号艇1着) の帯別の実測（校正）
(2) モデル本命が1号艇以外のとき、本命の的中率・3連単上位N点の的中率と回収率
usage: python explore_non1.py FEAT PARSED PRED_DIR VARIANT OUT.md FROM TO
"""
import sys
import numpy as np
import pandas as pd
from evalkit import load_preds, return_matrix, bet_probs, actual_index
from settle import Settler
from ccm import PERMS


def main():
    feat_p, parsed, pred_dir, variant, out, d0, d1 = sys.argv[1:8]
    feat = pd.read_parquet(feat_p)
    keys, P, p1 = load_preds(pred_dir, variant)
    m = ((keys.date >= d0) & (keys.date <= d1)).to_numpy()
    keys, P, p1 = keys[m].reset_index(drop=True), P[m], p1[m]
    ai = actual_index(keys, feat)
    ok = ai >= 0
    keys, P, p1, ai = keys[ok].reset_index(drop=True), P[ok], p1[ok], ai[ok]
    win = np.array([PERMS[i][0] for i in ai])
    st = Settler(parsed)
    ret, hit = return_matrix(st, keys, "trifecta")
    L = [f"# 1号艇以外の勝利の予測（{variant}, {d0}〜{d1}, n={len(keys)}）\n",
         "## P(1号艇1着) 帯別の実測\n\n| 予測帯 | n | 予測平均 | 実測 |\n|---|---:|---:|---:|"]
    bins = [0, .2, .3, .4, .5, .6, .7, .8, 1.01]
    b = np.digitize(p1[:, 0], bins) - 1
    for i in range(len(bins) - 1):
        mm = b == i
        if mm.sum():
            L.append(f"| {bins[i]:.1f}–{bins[i+1]:.1f} | {mm.sum()} | {p1[mm, 0].mean():.3f} | {(win[mm] == 1).mean():.3f} |")
    fav = p1.argmax(1) + 1
    L.append("\n## 本命(1着確率最大)の艇番別\n\n| 本命 | n | 本命の予測1着率 | 本命の実1着率 | 3連単1点 的中/回収 | 3点 的中/回収 | 6点 的中/回収 |\n|---|---:|---:|---:|---|---|---|")
    order = np.argsort(-P, 1)
    for f_ in range(1, 7):
        mm = fav == f_
        if mm.sum() < 30:
            continue
        cells = []
        for n in (1, 3, 6):
            t = order[mm, :n]
            h = np.take_along_axis(hit[mm], t, 1).any(1).mean()
            r = np.take_along_axis(ret[mm], t, 1).sum() / (100 * n * mm.sum())
            cells.append(f"{h:.3f}/{r:.3f}")
        L.append(f"| {f_} | {mm.sum()} | {p1[mm, f_ - 1].mean():.3f} | {(win[mm] == f_).mean():.3f} | " + " | ".join(cells) + " |")
    # 1号艇以外が本命かつ確信度が高い
    L.append("\n## 本命が1号艇以外 × 本命の1着確率帯\n\n| 本命確率帯 | n | 実1着率 | 3連単3点 的中/回収 | 本命1着固定の2連単 上位2点 的中/回収 |\n|---|---:|---:|---|---|")
    ex_ret, ex_hit = return_matrix(st, keys, "exacta")
    Qe = bet_probs(P, "exacta"); oe = np.argsort(-Qe, 1)
    pf = p1.max(1)
    for lo, hi in [(.3, .4), (.4, .5), (.5, .6), (.6, 1.01)]:
        mm = (fav != 1) & (pf >= lo) & (pf < hi)
        if mm.sum() < 20:
            continue
        t = order[mm, :3]
        h3 = np.take_along_axis(hit[mm], t, 1).any(1).mean(); r3 = np.take_along_axis(ret[mm], t, 1).sum() / (300 * mm.sum())
        te = oe[mm, :2]
        he = np.take_along_axis(ex_hit[mm], te, 1).any(1).mean(); re_ = np.take_along_axis(ex_ret[mm], te, 1).sum() / (200 * mm.sum())
        L.append(f"| {lo:.1f}–{hi:.1f} | {mm.sum()} | {(win[mm] == fav[mm]).mean():.3f} | {h3:.3f}/{r3:.3f} | {he:.3f}/{re_:.3f} |")
    open(out, "w", encoding="utf-8").write("\n".join(L) + "\n")
    print("\n".join(L))


if __name__ == "__main__":
    main()
