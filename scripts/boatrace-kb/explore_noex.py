"""展示情報なしでも予測できるレースはどれか: 展示なし(pre)と展示あり(exnw, 気象なし)の差をレース条件別に測る。
指標: 3連単LogLoss差(pre-exnw, 正=展示で改善)、3連複1点的中率・2連単本命的中率(pre/exnw)。
usage: python explore_noex.py FEAT PRED_DIR OUT.md FROM TO
"""
import sys
import numpy as np
import pandas as pd
from evalkit import load_preds, actual_index, KEY
from ccm import to_trio, to_exacta, PERMS, TRIO, EXACTA

feat_p, pred_dir, out, d0, d1 = sys.argv[1:6]
feat = pd.read_parquet(feat_p)
kp, Pp, p1p = load_preds(pred_dir, "pre")
kx, Px, p1x = load_preds(pred_dir, "exnw")
m = ((kp.date >= d0) & (kp.date <= d1)).to_numpy()
kp, Pp, p1p, Px = kp[m].reset_index(drop=True), Pp[m], p1p[m], Px[m]
ai = actual_index(kp, feat)
ok = ai >= 0
kp, Pp, p1p, Px, ai = kp[ok].reset_index(drop=True), Pp[ok], p1p[ok], Px[ok], ai[ok]
r = np.arange(len(ai))
dll = np.log(Px[r, ai]) - np.log(Pp[r, ai])
act = np.array(PERMS)[ai]
tri = {tuple(sorted(t)): i for i, t in enumerate(TRIO)}
ati = np.array([tri[tuple(sorted(a))] for a in act])
exa = {t: i for i, t in enumerate(EXACTA)}
aex = np.array([exa[(a[0], a[1])] for a in act])
hit_tri_p = to_trio(Pp).argmax(1) == ati; hit_tri_x = to_trio(Px).argmax(1) == ati
hit_ex_p = to_exacta(Pp).argmax(1) == aex; hit_ex_x = to_exacta(Px).argmax(1) == aex
f1 = feat[feat.boat == 1].set_index(KEY).reindex(pd.MultiIndex.from_frame(kp[KEY]))
d = pd.DataFrame(dict(dll=dll, tp=hit_tri_p, tx=hit_tri_x, ep=hit_ex_p, ex=hit_ex_x, p1=p1p[:, 0],
                      grade=f1["pre_grade"].to_numpy(), vin=f1["pre_v_inwin"].to_numpy(), nstd=f1["pre_race_natwin_std"].to_numpy(),
                      final=f1["pre_rt_final"].to_numpy(), a1=f1["pre_race_a1"].to_numpy(), venue=kp.venue.to_numpy()))
d["p1_band"] = pd.cut(d.p1, [0, .3, .45, .6, .7, .8, 1])
d["nstd_band"] = pd.qcut(d.nstd, 4)
d["vin_band"] = pd.qcut(d.vin, 4)
L = [f"# 展示なしで予測できるレース（{d0}〜{d1}, n={len(d)}）", "",
     "dLL = 展示ありの3連単対数尤度 − 展示なし（大きいほど展示が効く）。的中率は 3連複本命1点 / 2連単本命1点。", ""]
for col, name in [("p1_band", "展示なしモデルの P(1号艇1着)"), ("nstd_band", "全国勝率の標準偏差(実力差)"), ("vin_band", "場のイン勝率"), ("final", "優勝戦")]:
    L += [f"## {name}", "", "| 区分 | n | dLL | 3連複1点 展示なし | 展示あり | 2連単1点 展示なし | 展示あり |", "|---|---:|---:|---:|---:|---:|---:|"]
    for k, g in d.groupby(col, observed=True):
        L.append(f"| {k} | {len(g)} | {g.dll.mean():+.4f} | {g.tp.mean():.3f} | {g.tx.mean():.3f} | {g.ep.mean():.3f} | {g.ex.mean():.3f} |")
    L.append("")
L += ["## 場別（dLL の大きい順）", "", "| 場 | n | dLL | 3連複1点 展示なし | 展示あり |", "|---|---:|---:|---:|---:|"]
for k, g in sorted(d.groupby("venue"), key=lambda x: -x[1].dll.mean()):
    L.append(f"| {k} | {len(g)} | {g.dll.mean():+.4f} | {g.tp.mean():.3f} | {g.tx.mean():.3f} |")
open(out, "w", encoding="utf-8").write("\n".join(L) + "\n")
print("\n".join(L))
