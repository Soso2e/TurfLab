"""月別のモデル品質: 3連単LogLoss（各モデル・市場近似）、1着LogLoss、本命的中率。
市場近似 = 確定払戻から逆算した的中組番の確率 0.75*100/払戻（評価専用。予測には不使用）。
usage: python model_report.py FEAT PARSED PRED_DIR OUT.md VARIANT...
"""
import sys
import numpy as np
import pandas as pd
from evalkit import load_preds, actual_index, return_matrix
from settle import Settler

feat_p, parsed, pred_dir, out, *variants = sys.argv[1:]
feat = pd.read_parquet(feat_p)
st = Settler(parsed)
base_k = None
res = {}
for v in variants:
    k, P, p1 = load_preds(pred_dir, v)
    if base_k is None:
        base_k = k
        ai = actual_index(k, feat)
        ret, hit = return_matrix(st, k, "trifecta")
        single = hit.sum(1) == 1
        pay = np.where(single, np.nan_to_num(ret)[np.arange(len(k)), np.maximum(ai, 0)], np.nan)
        mkt = -np.log(np.clip(75.0 / pay, 1e-6, 1))
        fin = feat.set_index(["date", "venue", "rno", "boat"])["y_finish"]
    ok = ai >= 0
    ll = np.where(ok, -np.log(np.clip(P[np.arange(len(P)), np.maximum(ai, 0)], 1e-12, 1)), np.nan)
    top1 = np.where(ok, P.argmax(1) == ai, np.nan)
    res[v] = (ll, top1)
k = base_k
month = k.date.dt.to_period("M").astype(str).to_numpy()
L = ["| 月 | レース | " + " | ".join(f"{v} LL" for v in variants) + " | 市場LL(近似) | " + " | ".join(f"{v} 本命的中" for v in variants) + " |",
     "|---|---:|" + "---:|" * (2 * len(variants) + 1)]
for mth in sorted(set(month)):
    mm = (month == mth) & (ai >= 0) & ~np.isnan(mkt)
    L.append(f"| {mth} | {mm.sum()} | " + " | ".join(f"{np.nanmean(res[v][0][mm]):.4f}" for v in variants) +
             f" | {np.nanmean(mkt[mm]):.4f} | " + " | ".join(f"{np.nanmean(res[v][1][mm]):.3f}" for v in variants) + " |")
mm = (ai >= 0) & ~np.isnan(mkt)
L.append(f"| 全期間 | {mm.sum()} | " + " | ".join(f"{np.nanmean(res[v][0][mm]):.4f}" for v in variants) +
         f" | {np.nanmean(mkt[mm]):.4f} | " + " | ".join(f"{np.nanmean(res[v][1][mm]):.3f}" for v in variants) + " |")
open(out, "w", encoding="utf-8").write("\n".join(L) + "\n")
print("\n".join(L))
