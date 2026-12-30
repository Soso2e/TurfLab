"""三連複k番人気の3艇を軸にした三連単・三連複の買い方を総当たりし、選定期間で選んで確認期間で確かめる。

usage: python upset_order_grid.py KB_RESEARCH_DIR   （読み取り専用）
選定 2025-07〜12 / 確認 2026-01〜12-10。人気は確定値なので回収率は参考値。
並びの順位は、展示なしモデル（月次ウォークフォワード）が付けた6通りの中の起こりやすさ（1=最も起こりやすい）。
外れたレースのk番人気の3艇は記録がないため、3艇の顔ぶれを条件にする買い方は対象外。
"""
import sys, glob, pathlib, itertools
import numpy as np, pandas as pd
sys.path.insert(0, str(pathlib.Path(__file__).parent))
from ccm import PERMS
R = pathlib.Path(sys.argv[1]); K = ["date", "venue", "rno"]
p = pd.read_parquet(R / "parsed/payouts.parquet")
def one(b):
    q = p[p.bet == b]; q = q[~q.duplicated(K, keep=False) & q.amount.notna()]
    return q.set_index(K)[["amount", "pop", "combo"]].add_prefix(b + "_")
d = one("trifecta").join(one("trio"), how="inner").dropna().reset_index()
z = [np.load(f, allow_pickle=True) for f in sorted(glob.glob(str(R / "preds/pre/*.npz")))]
m = pd.concat([pd.DataFrame(dict(date=pd.to_datetime(a["date"]).strftime("%Y-%m-%d"), venue=a["venue"], rno=a["rno"], p1=a["p1"][:, 0])) for a in z], ignore_index=True)
P = np.vstack([a["P"] for a in z]); m["i"] = range(len(m)); d = d.merge(m, on=K)
ix = {"-".join(map(str, q)): j for j, q in enumerate(PERMS)}
six = np.array([[t for t, u in enumerate(PERMS) if set(u) == set(q)] for q in PERMS])
w = d.trifecta_combo.map(ix).to_numpy(); Q = P[d.i.to_numpy()]
rk = 1 + (np.take_along_axis(Q, six[w], 1) > Q[np.arange(len(d)), w][:, None]).sum(1)
pop = d.trio_pop.to_numpy().astype(int); tri = d.trifecta_amount.to_numpy(float); trio = d.trio_amount.to_numpy(float)
days, di = np.unique(d.date, return_inverse=True); te = (d.date >= "2026-01-01").to_numpy()
HOT = ["02", "04", "03", "14", "01"]; NM = dict(zip(HOT, "戸田 平和島 江戸川 鳴門 桐生".split()))
V = {"全24場": np.ones(len(d), bool), "荒れる5場": d.venue.isin(HOT).to_numpy(), **{NM[v]: (d.venue == v).to_numpy() for v in HOT}}
F = {"全レース": np.ones(len(d), bool), "1号艇<30%": d.p1.to_numpy() < .3, "1号艇<45%": d.p1.to_numpy() < .45, "1号艇30-60%": d.p1.between(.3, .6).to_numpy(), "1号艇60%+": d.p1.to_numpy() >= .6,
     "1-4R": (d.rno <= 4).to_numpy(), "5-8R": d.rno.between(5, 8).to_numpy(), "9-12R": (d.rno >= 9).to_numpy()}
O = {"6通り": range(1, 7), "1番手のみ": [1], "上位2": [1, 2], "上位3": [1, 2, 3], "上位4": [1, 2, 3, 4], "2番手のみ": [2], "2・3番手": [2, 3], "中間2(3・4)": [3, 4], "2〜4番手": [2, 3, 4], "3〜6番手": [3, 4, 5, 6], "1番手を除く5": [2, 3, 4, 5, 6], "下位2(高め)": [5, 6], "下位3": [4, 5, 6]}
A = {**{f"{k}番人気": [k] for k in range(1, 11)}, "2・3番人気": [2, 3], "2〜4番人気": [2, 3, 4], "4〜6番人気": [4, 5, 6], "6〜9番人気": [6, 7, 8, 9]}
rows = []
def add(ax, od, vn, fn, ret, cost):
    x = V[vn] & F[fn]; r = dict(axis=ax, order=od, venue=vn, filt=fn, cost=cost)
    for t, s in (("sel", ~te), ("val", te)):
        y = x & s; n = y.sum(); r |= {f"n_{t}": n, f"hits_{t}": (ret[y] > 0).sum(), f"roi_{t}": ret[y].sum() / (cost * n) * 100, f"avg_{t}": ret[y].sum() / max(1, (ret[y] > 0).sum())}
    rows.append(r)
rets = {}
for (an, ks) in A.items():
    ha = np.isin(pop, ks)
    for on, rs in O.items(): rets[an, on] = (np.where(ha & np.isin(rk, list(rs)), tri, 0), 100 * len(ks) * len(list(rs)))
    rets[an, "三連複"] = (np.where(ha, trio, 0), 100 * len(ks))
for (an, on), (ret, cost) in rets.items():
    for vn, fn in itertools.product(V, F): add(an, on, vn, fn, ret, cost)
g = pd.DataFrame(rows); g["ok"] = g.hits_sel >= 30
def ci(r, s):
    ret, cost = rets[r.axis, r.order]; x = V[r.venue] & F[r.filt] & s
    a = np.bincount(di[x], ret[x], len(days)); b = np.bincount(di[x], minlength=len(days)) * cost; k = np.flatnonzero(b)
    i = np.random.default_rng(0).choice(k, (1000, len(k))); q = a[i].sum(1) / b[i].sum(1) * 100
    top = (ret[x].sum() - ret[x].max()) / (cost * x.sum()) * 100
    return f"[{np.quantile(q,.025):.0f}-{np.quantile(q,.975):.0f}] 最高1本除く{top:.0f}"
def show(t, n):
    for _, r in t.head(n).iterrows():
        print(f"{r.axis} {r.order} {r.venue} {r.filt} | 選定 {r.roi_sel:.1f} 当{r.hits_sel}/{r.n_sel} | 確認 {r.roi_val:.1f} {ci(r, te)} 当{r.hits_val}/{r.n_val} 平均{r.avg_val:.0f}円")
if __name__ == "__main__":
    print("期間別レース", (~te).sum(), te.sum()); u = g[g.ok]
    for nm, t in (("全体", u), ("2番人気軸", u[u.axis == "2番人気"])):
        a = t[t.roi_sel >= 100]
        print(f"\n== {nm}: {len(t)}通り 選定100%以上 {len(a)} → そのうち確認100%以上 {(a.roi_val >= 100).sum()}、確認の中央値 {a.roi_val.median():.1f} / 全部の確認中央値 {t.roi_val.median():.1f} / 選定×確認の順位相関 {t.roi_sel.corr(t.roi_val, method='spearman'):.2f} / 確認100%以上は全部で {(t.roi_val >= 100).sum()}")
        show(t.sort_values("roi_sel", ascending=False), 10)
    print("\n== 2番人気軸・全レース（荒れる5場 / 全24場）")
    for vn in ("荒れる5場", "全24場"): print(vn); show(g[(g.axis == "2番人気") & (g.venue == vn) & (g.filt == "全レース")].sort_values("roi_sel", ascending=False), 14)
    print("\n== 確認期間だけの上位（後知恵・参考）"); show(u.sort_values("roi_val", ascending=False), 5)
