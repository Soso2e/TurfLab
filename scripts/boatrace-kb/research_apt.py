"""開発期間だけで、得意レース・メタモデル(aptitude)の hit_hat / ret_hat による選定を評価する。
usage: python research_apt.py APT_DIR VARIANT OUT_CSV DEV_FROM DEV_TO
"""
import sys, glob, pathlib, re
import numpy as np
import pandas as pd
from evalkit import summarize

apt, variant, out, d0, d1 = sys.argv[1:6]
rows = []
for fn in sorted(glob.glob(str(pathlib.Path(apt) / f"{variant}-*-top*.parquet"))):
    bet, n = re.search(r"-(\w+)-top(\d+)\.parquet$", fn).groups()
    n = int(n)
    d = pd.read_parquet(fn)
    d = d[(d.date >= d0) & (d.date <= d1)]
    ndays = d.date.nunique()
    for score in ["hit_hat", "ret_hat", "mass"]:
        for flt in ["all", "non1"]:
            dd = d if flt == "all" else d[d.fav != 1]
            for pdt in [3, 5, 10, 15, 20]:
                s_ = dd.sort_values(score, ascending=False).head(int(pdt * ndays))
                s = summarize(s_.date.to_numpy(), np.full(len(s_), 100.0 * n), s_.ret.to_numpy() * 100 * n, s_.hit.to_numpy() > 0,
                              f"{variant}|{bet}|top{n}|{score}|{flt}|{pdt}/day")
                s.update(bet=bet, n=n, score=score, flt=flt, per_day_target=pdt, threshold=float(s_[score].min()) if len(s_) else np.nan)
                rows.append(s)
r = pd.DataFrame(rows)
r.to_csv(out, index=False)
pd.set_option("display.width", 250); pd.set_option("display.max_rows", 500)
cols = ["label", "races", "per_day", "hit", "roi", "roi_lo", "roi_hi", "roi_ex_max", "max_lose_streak", "win_days"]
print(r.sort_values("roi", ascending=False)[cols].head(25).to_string())
print("--- hit-priority (10-20/day) ---")
m = r[r.per_day >= 9]
print(m.sort_values("hit", ascending=False)[cols].head(15).to_string())
