"""リーク検査: 日付Dの全レース結果(着順・進入・ST・決まり手)を改変して特徴量を再構築し、
D以前の pre_*/ex_* 特徴量が変わらないことを確認する（当日前走系はD当日の第1Rのみ確認）。
usage: python check_leak.py PARSED_DIR DATE
"""
import sys, shutil, tempfile, subprocess, pathlib
import numpy as np
import pandas as pd

src, D = pathlib.Path(sys.argv[1]), pd.Timestamp(sys.argv[2])
here = pathlib.Path(__file__).parent
with tempfile.TemporaryDirectory() as td:
    td = pathlib.Path(td)
    for n in ["races.parquet", "entries.parquet", "payouts.parquet"]:
        shutil.copy(src / n, td / n)
    subprocess.run([sys.executable, str(here / "build_features.py"), str(td), str(td / "a.parquet")], check=True)
    e = pd.read_parquet(td / "entries.parquet"); e["date"] = pd.to_datetime(e["date"])
    r = pd.read_parquet(td / "races.parquet"); r["date"] = pd.to_datetime(r["date"])
    rng = np.random.default_rng(0)
    m = e.date == D
    for c in ["finish", "course", "st"]:
        e.loc[m, c] = rng.permutation(e.loc[m, c].to_numpy())
    mk = m & e["finish_raw"].notna()
    e.loc[mk, "finish_raw"] = e.loc[mk, "finish"].map(lambda x: f"{int(x):02d}" if pd.notna(x) else "S0")
    r.loc[r.date == D, "kimarite"] = "まくり"
    e["date"] = e["date"].dt.strftime("%Y-%m-%d"); r["date"] = r["date"].dt.strftime("%Y-%m-%d")
    e.to_parquet(td / "entries.parquet"); r.to_parquet(td / "races.parquet")
    subprocess.run([sys.executable, str(here / "build_features.py"), str(td), str(td / "b.parquet")], check=True)
    a = pd.read_parquet(td / "a.parquet"); b = pd.read_parquet(td / "b.parquet")
key = ["date", "venue", "rno", "boat"]
fa = a[a.date > D].set_index(key).sort_index(); fb = b[b.date > D].set_index(key).sort_index().reindex(fa.index)
chg = sum(int((~((fa[c] == fb[c]) | (fa[c].isna() & fb[c].isna()))).sum()) for c in ["pre_r_fpts", "pre_rc_win", "pre_rc_st"])
print("sanity: feature cells changed AFTER D (must be > 0):", chg)
a = a[a.date <= D].set_index(key).sort_index(); b = b[b.date <= D].set_index(key).sort_index()
b = b.reindex(a.index)
cols = [c for c in a.columns if c.startswith(("pre_", "ex_"))]
today = [c for c in cols if "today_prev" in c]
bad = []
for c in cols:
    x, y = a[c].to_numpy(dtype=float), b[c].to_numpy(dtype=float)
    same = (x == y) | (np.isnan(x) & np.isnan(y))
    if c in today:
        same = same | (a.index.get_level_values("date") == D) & (a.index.get_level_values("rno") > 1)
    if not same.all():
        bad.append((c, int((~same).sum())))
print("checked", len(cols), "features on", len(a), "rows; leaks:", bad or "none")
sys.exit(1 if bad else 0)
