"""市場構造の研究（モデル非依存の偏り + モデル確率帯ごとの回収率）。
(1) 全レースで各組番を100円ずつ均等買いしたときの回収率（組番別・1着艇別・券種別）
(2) モデル確率帯×順位帯ごとの回収率（モデルが市場より情報を持つ領域の探索）
usage: python explore_market.py FEAT PARSED PRED_DIR VARIANT OUT.md FROM TO
"""
import sys
import numpy as np
import pandas as pd
from evalkit import load_preds, return_matrix, bet_probs, COMBOS
from settle import Settler


def main():
    feat_p, parsed, pred_dir, variant, out, d0, d1 = sys.argv[1:8]
    keys, P, p1 = load_preds(pred_dir, variant)
    m = ((keys.date >= d0) & (keys.date <= d1)).to_numpy()
    keys, P, p1 = keys[m].reset_index(drop=True), P[m], p1[m]
    st = Settler(parsed)
    L = [f"# 市場構造（{d0}〜{d1}、{variant}）\n"]
    for bet in ["trifecta", "trio", "exacta"]:
        ret, hit = return_matrix(st, keys, bet)
        ok = ~np.isnan(ret).any(1)
        ret, hit, Q = ret[ok], hit[ok], bet_probs(P[ok], bet)
        n = ok.sum()
        roi_c = ret.mean(0) / 100
        hr_c = hit.mean(0)
        names = COMBOS[bet]
        df = pd.DataFrame(dict(combo=names, roi=roi_c, hit=hr_c, model_p=Q.mean(0)))
        L.append(f"\n## {bet}: 全組番均等買い n={n}R 回収率 {ret.sum() / (100 * ret.size):.3f}\n")
        df["head"] = df.combo.str[0]
        g = df.groupby("head").apply(lambda x: pd.Series(dict(roi=(x.roi * 1).mean(), hit=x.hit.sum())))
        L.append("| 先頭艇 | 均等買い回収率 | 的中率合計 |\n|---|---:|---:|")
        for h, r in g.iterrows():
            L.append(f"| {h} | {r.roi:.3f} | {r.hit:.3f} |")
        top = df.sort_values("hit", ascending=False).head(15)
        L.append("\n頻出組番上位15（的中率・均等買い回収率・モデル平均確率）\n\n| 組番 | 的中率 | 回収率 | モデル平均p |\n|---|---:|---:|---:|")
        for r in top.itertuples():
            L.append(f"| {r.combo} | {r.hit:.4f} | {r.roi:.3f} | {r.model_p:.4f} |")
        # (2) モデル確率帯 × 順位
        order = np.argsort(-Q, 1)
        rank = np.empty_like(order); np.put_along_axis(rank, order, np.arange(Q.shape[1])[None].repeat(len(Q), 0), 1)
        bins = [0, 0.005, 0.01, 0.02, 0.04, 0.08, 0.15, 0.3, 1.01]
        b = np.digitize(Q, bins) - 1
        L.append(f"\nモデル確率帯ごとの回収率（{bet}、全組番）\n\n| モデルp帯 | 組番数 | 的中率 | 平均p | 回収率 | p×平均払戻/100 |\n|---|---:|---:|---:|---:|---:|")
        for i in range(len(bins) - 1):
            mm = b == i
            if mm.sum() < 100:
                continue
            L.append(f"| {bins[i]}–{bins[i + 1]} | {mm.sum()} | {hit[mm].mean():.4f} | {Q[mm].mean():.4f} | {ret[mm].mean() / 100:.3f} | {(Q[mm].mean() * ret[mm][hit[mm]].mean() / 100) if hit[mm].any() else 0:.3f} |")
        L.append(f"\nモデル順位ごとの回収率（{bet}）\n\n| 順位 | 的中率 | 平均p | 回収率 |\n|---|---:|---:|---:|")
        for rk in range(min(12, Q.shape[1])):
            mm = rank == rk
            L.append(f"| {rk + 1} | {hit[mm].mean():.4f} | {Q[mm].mean():.4f} | {ret[mm].mean() / 100:.3f} |")
    open(out, "w", encoding="utf-8").write("\n".join(L) + "\n")
    print("\n".join(L))


if __name__ == "__main__":
    main()
