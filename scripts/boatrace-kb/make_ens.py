"""アンサンブル予測 ens = w*ex + (1-w)*pl を作る。w は開発月(DEV_FROM〜DEV_TO)の3連単LogLossだけで選び、全月に固定適用。
usage: python make_ens.py FEAT PRED_DIR DEV_FROM DEV_TO [A=ex B=pl OUT=ens]
"""
import sys, glob, pathlib
import numpy as np
import pandas as pd
from evalkit import load_preds, actual_index

feat_p, pred_dir, d0, d1 = sys.argv[1:5]
A, B, OUT = (sys.argv[5:8] + ["ex", "pl", "ens"][len(sys.argv[5:8]):])
feat = pd.read_parquet(feat_p)
ke, Pe, p1e = load_preds(pred_dir, A)
kl, Pl, p1l = load_preds(pred_dir, B)
assert (ke.values == kl.values).all()
m = ((ke.date >= d0) & (ke.date <= d1)).to_numpy()
ai = actual_index(ke[m].reset_index(drop=True), feat)
ok = ai >= 0
best = None
for w in np.arange(0, 1.01, 0.1):
    P = w * Pe[m] + (1 - w) * Pl[m]
    ll = -np.log(P[ok, ai[ok]]).mean()
    print(f"w_ex={w:.1f} dev trifecta LL={ll:.4f}")
    if best is None or ll < best[1]:
        best = (w, ll)
w = best[0]
print("chosen w_ex", w)
od = pathlib.Path(pred_dir) / OUT
od.mkdir(exist_ok=True)
for fe in sorted(glob.glob(str(pathlib.Path(pred_dir) / A / "*.npz"))):
    name = pathlib.Path(fe).name
    a, b = np.load(fe, allow_pickle=True), np.load(pathlib.Path(pred_dir) / B / name, allow_pickle=True)
    np.savez_compressed(od / name, date=a["date"], venue=a["venue"], rno=a["rno"],
                        P=(w * a["P"] + (1 - w) * b["P"]).astype(np.float32), p1=(w * a["p1"] + (1 - w) * b["p1"]).astype(np.float32))
open(od / "WEIGHT.txt", "w").write(f"{OUT} = w*{A} + (1-w)*{B}, w={w} chosen on {d0}..{d1}\n")
