"""メタ傾向 × 市場の反応: 各仮説条件下で「1着=b艇」の2連単流し(5点)・3連単流し(20点)の回収率（モデル不使用）。
市場が傾向を織り込み不足なら、該当艇の流し回収率が基準より高くなる。
usage: python explore_meta_roi.py RACEWIDE.parquet OUT.md
"""
import sys
import numpy as np
import pandas as pd
from explore_meta import hyps, DISC, CONF

w = pd.read_parquet(sys.argv[1])
w = w[w["first"].notna() & w["pay_exacta"].notna() & w["pay_trifecta"].notna()]
H = {"ベースライン(全レース)": pd.Series(True, index=w.index)}
H.update(hyps(w))
L = ["| 条件 | 期間 | n | " + " | ".join(f"{b}頭 2連単/3連単" for b in range(1, 7)) + " |", "|---|---|---:|" + "---|" * 6]
for name, cond in H.items():
    cond = cond.fillna(False)
    for per, (a, b_) in [("DISC", DISC), ("CONF", CONF)]:
        s = w[cond & (w.date >= a) & (w.date <= b_)]
        if len(s) < 100:
            continue
        cells = []
        for b in range(1, 7):
            won = s["first"] == b
            ex = s.loc[won, "pay_exacta"].sum() / (500 * len(s))
            tr = s.loc[won, "pay_trifecta"].sum() / (2000 * len(s))
            cells.append(f"{ex:.2f}/{tr:.2f}")
        L.append(f"| {name} | {per} | {len(s)} | " + " | ".join(cells) + " |")
open(sys.argv[2], "w", encoding="utf-8").write("\n".join(L) + "\n")
print("\n".join(L))
