"""展示配置 → 展開・結果の傾向（展示なしモデルの期待値に対する上振れ=展示が追加する情報）。
ローカル直前情報(展示ST・展示進入・チルト)がある 2026-10-20〜12-08 を前半(発見)/後半(確認)に分ける。
usage: python explore_exhibition.py FEAT PRED_DIR OUT.md
"""
import sys
import numpy as np
import pandas as pd
from evalkit import load_preds, KEY
from ccm import PERMS

DISC = ("2026-10-20", "2026-11-20")
CONF = ("2026-11-21", "2026-12-10")


def main():
    feat = pd.read_parquet(sys.argv[1])
    keys, P, p1 = load_preds(sys.argv[2], "pre", None)
    m = (keys.date >= DISC[0]).to_numpy()
    keys, P, p1 = keys[m].reset_index(drop=True), P[m], p1[m]
    in3 = np.zeros((len(P), 6))
    for i, p in enumerate(PERMS):
        for b in p:
            in3[:, b - 1] += P[:, i]
    f = feat.sort_values(KEY + ["boat"])
    cols = ["exl_st", "exl_course", "exl_tilt", "ex_rank", "ex_time", "y_finish", "y_course", "kimarite"]
    W = f.pivot_table(index=KEY, columns="boat", values=cols[:6], aggfunc="first")
    kim = f.groupby(KEY)["kimarite"].first()
    W = W.reindex(pd.MultiIndex.from_frame(keys[KEY]))
    st = W["exl_st"].to_numpy(dtype=float)
    st = np.where(st < 0, 0.0, st)  # 展示F は 0 扱い
    ok = ~np.isnan(st).any(1) & ~np.isnan(W["y_finish"].to_numpy(dtype=float)).any(1)
    fin = W["y_finish"].to_numpy(dtype=float)
    crs = W["exl_course"].to_numpy(dtype=float)
    tilt = W["exl_tilt"].to_numpy(dtype=float)
    exr = W["ex_rank"].to_numpy(dtype=float)
    kk = kim.reindex(pd.MultiIndex.from_frame(keys[KEY])).to_numpy()
    d = keys.date.to_numpy()

    pats = {
        "横並び(展示ST 最大-最小<=0.05)": st.max(1) - st.min(1) <= 0.05,
        "内へこみ(1号艇が2・3号艇の速い方より0.05以上遅い)": st[:, 0] - np.minimum(st[:, 1], st[:, 2]) >= 0.05,
        "中へこみ(2or3号艇が両隣平均より0.05以上遅い)": ((st[:, 1] - (st[:, 0] + st[:, 2]) / 2) >= 0.05) | ((st[:, 2] - (st[:, 1] + st[:, 3]) / 2) >= 0.05),
        "外へこみ(5・6号艇平均が1-4号艇平均より0.05以上遅い)": st[:, 4:6].mean(1) - st[:, 0:4].mean(1) >= 0.05,
        "1号艇の展示STが最遅": st[:, 0] >= st.max(1),
        "1号艇の展示STが最速かつ<=0.10": (st[:, 0] <= st.min(1)) & (st[:, 0] <= 0.10),
        "2号艇が1号艇より0.05以上遅い(壁不在)": st[:, 1] - st[:, 0] >= 0.05,
        "3号艇が2号艇より0.06以上速い": st[:, 1] - st[:, 2] >= 0.06,
        "4号艇が3号艇より0.06以上速い(カド)": st[:, 2] - st[:, 3] >= 0.06,
        "4号艇が3号艇より0.06以上速い かつ 展示タイム上位2": (st[:, 2] - st[:, 3] >= 0.06) & (exr[:, 3] <= 2),
        "3号艇が2号艇より速く 展示タイム1位": (st[:, 2] < st[:, 1]) & (exr[:, 2] == 1),
        "展示進入が枠なりでない": (crs != np.arange(1, 7)).any(1),
        "外枠(5・6)にチルト+0.5以上": (tilt[:, 4:6] >= 0.5).any(1),
        "1号艇の展示タイム最下位": exr[:, 0] >= 6,
        "1号艇の展示タイム1位": exr[:, 0] == 1,
    }
    lines = ["| 展示パターン | 期間 | n | 1号艇1着 実/期待 | 1号艇3着内 実/期待 | 2号艇1着 実/期待 | 3号艇1着 実/期待 | 4号艇1着 実/期待 | 5-6号艇1着 実/期待 | 逃げ | 差し | まくり | まくり差し |",
             "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|"]
    for name, cond in pats.items():
        for per, (a, b) in [("発見", DISC), ("確認", CONF)]:
            mm = cond & ok & (d >= np.datetime64(a)) & (d <= np.datetime64(b))
            n = int(mm.sum())
            if n < 15:
                lines.append(f"| {name} | {per} | {n} | (n<15) |||||||||| ")
                continue
            win = lambda b: ((fin[mm, b - 1] == 1).mean(), p1[mm, b - 1].mean())
            w56a = ((fin[mm, 4] == 1) | (fin[mm, 5] == 1)).mean(); w56e = (p1[mm, 4] + p1[mm, 5]).mean()
            i3a = (fin[mm, 0] <= 3).mean(); i3e = in3[mm, 0].mean()
            ks = pd.Series(kk[mm]).value_counts(normalize=True)
            cell = lambda t: f"{t[0]:.3f}/{t[1]:.3f}"
            lines.append(f"| {name} | {per} | {n} | {cell(win(1))} | {i3a:.3f}/{i3e:.3f} | {cell(win(2))} | {cell(win(3))} | {cell(win(4))} | {w56a:.3f}/{w56e:.3f} | {ks.get('逃げ', 0):.2f} | {ks.get('差し', 0):.2f} | {ks.get('まくり', 0):.2f} | {ks.get('まくり差し', 0):.2f} |")
    open(sys.argv[3], "w", encoding="utf-8").write("\n".join(lines) + "\n")
    print("\n".join(lines))


if __name__ == "__main__":
    main()
