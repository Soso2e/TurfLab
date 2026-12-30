"""三連単3,000〜10,000円帯と三連複人気の関係、および三連複を人気別に全レースで買った場合の回収率。

usage: python upset_trio_roi.py KB_RESEARCH_DIR [OUT_JSON]
読み取り専用。確定人気を使うため、回収率は「締切時の人気どおりに買えた場合」の参考値。
場の選定期間 2024-12〜2025-12 / 確認期間 2026-01〜2026-12-10。
"""
import sys, json, glob, pathlib
import numpy as np, pandas as pd
R = pathlib.Path(sys.argv[1]); K = ["date", "venue", "rno"]
N = dict(zip([f"{i:02}" for i in range(1, 25)], "桐生 戸田 江戸川 平和島 多摩川 浜名湖 蒲郡 常滑 津 三国 びわこ 住之江 尼崎 鳴門 丸亀 児島 宮島 徳山 下関 若松 芦屋 福岡 唐津 大村".split()))
p = pd.read_parquet(R / "parsed/payouts.parquet"); e = pd.read_parquet(R / "parsed/entries.parquet")
def one(b):
    q = p[(p.bet == b)]; q = q[~q.duplicated(K, keep=False) & q.amount.notna()]
    return q.set_index(K)[["amount", "pop", "combo"]].add_prefix(b + "_")
d = one("trifecta").join(one("trio"), how="inner").dropna().reset_index()
d = d.merge(e[e.boat == 1][K + ["finish", "grade", "nat_win"]].rename(columns={"finish": "b1fin", "grade": "b1g", "nat_win": "b1nw"}), on=K, how="left")
bad = e[e.finish_raw.notna()].assign(x=lambda t: t.st_flying.fillna(False).astype(bool) | t.st_late.fillna(False).astype(bool) | t.finish_raw.astype(str).str.startswith("K"))
d = d.merge(bad.groupby(K).x.any().rename("refund").reset_index(), on=K, how="left")
# 展示なし月次ウォークフォワード予測の1号艇1着確率（2025-07〜）
z = [np.load(f, allow_pickle=True) for f in sorted(glob.glob(str(R / "preds/pre/*.npz")))]
m = pd.concat([pd.DataFrame(dict(date=pd.to_datetime(a["date"]).strftime("%Y-%m-%d"), venue=a["venue"], rno=a["rno"], p1=a["p1"][:, 0])) for a in z])
d = d.merge(m, on=K, how="left")
d["band"] = d.trifecta_amount.between(3000, 10000); d["big"] = d.trifecta_amount > 10000
d["b1"] = d.b1fin == 1; d["te"] = d.date >= "2026-01-01"
T, V = d[~d.te], d[d.te]; out = {}
print("レース", len(d), "選定", len(T), "確認", len(V), "返還を含む", d.refund.mean(), "予測あり", d.p1.notna().sum())
def vt(x): return x.groupby("venue").agg(n=("b1", "size"), b1=("b1", "mean"), band=("band", "mean"), big=("big", "mean"), med=("trifecta_amount", "median"))
v = vt(T).add_suffix("_T").join(vt(V).add_suffix("_V")); v.insert(0, "name", [N[i] for i in v.index])
v["rank_T"] = v.band_T.rank(ascending=False).astype(int); v["rank_V"] = v.band_V.rank(ascending=False).astype(int)
v = v.sort_values("band_T", ascending=False); print(v.round(3).to_string())
print("順位相関 band", v.band_T.corr(v.band_V, method="spearman"), "1号艇", v.b1_T.corr(v.b1_V, method="spearman"))
HOT = list(v.index[:5]); ASK = ["02", "03", "01", "20"]
print("選定上位5", [N[i] for i in HOT])
print("\n== 帯の中の三連複（場グループ別・全期間）")
G = {"全24場": list(N), "選定上位5": HOT, "候補4場": ASK, **{N[i]: [i] for i in ASK + ["04", "14"]}}
bins = [0, 3, 6, 9, 20]; lab = ["1-3", "4-6", "7-9", "10-20"]
for g, vs in G.items():
    x = d[d.venue.isin(vs) & d.band]; c = pd.cut(x.trio_pop, bins, labels=lab).value_counts(normalize=True)
    print(g, len(x), "払戻 中央", x.trio_amount.median(), "IQR", x.trio_amount.quantile([.25, .75]).tolist(), "人気中央", x.trio_pop.median(), c.reindex(lab).round(3).to_dict())
print("\n== 三連複k番人気が来たとき三連単が帯に入る割合 / 全レースでの出現率")
g = d.groupby("trio_pop"); print(pd.DataFrame(dict(n=g.size(), share=g.size() / len(d), band=g.band.mean(), big=g.big.mean(), trio_med=g.trio_amount.median(), tri_med=g.trifecta_amount.median())).round(3).to_string())
print("人気の順位相関 三連単払戻×三連複人気", d.trifecta_amount.corr(d.trio_pop, method="spearman"), "帯内", d[d.band].trifecta_amount.corr(d[d.band].trio_pop, method="spearman"))
def roi(x, lo, hi, boot=1000, b="trio"):
    r = x[b + "_amount"].where(x[b + "_pop"].between(lo, hi), 0); k = hi - lo + 1
    a = pd.DataFrame(dict(d=x.date, r=r, s=100 * k)).groupby("d").sum().to_numpy(); rng = np.random.default_rng(0)
    i = rng.integers(0, len(a), (boot, len(a))); b = a[i].sum(1); b = b[:, 0] / b[:, 1]
    return dict(n=len(x), hit=float((r > 0).mean()), roi=float(r.sum() / (100 * k * len(x))), lo=float(np.quantile(b, .025)), hi=float(np.quantile(b, .975)))
f = lambda q: f"{q['roi']*100:5.1f}%[{q['lo']*100:.0f}-{q['hi']*100:.0f}] 的中{q['hit']*100:.1f}% n={q['n']}"
print("\n== 三連複を人気別に全レースで買った回収率")
for g, vs in [("全24場", list(N)), ("選定上位5", HOT), ("候補4場", ASK)]:
    for lo, hi in [(1, 1), (2, 2), (3, 3), (4, 4), (5, 5), (6, 6), (7, 7), (8, 8), (9, 9), (10, 10), (1, 3), (4, 6), (4, 9), (7, 9), (11, 20), (1, 20)]:
        a, b = roi(T[T.venue.isin(vs)], lo, hi), roi(V[V.venue.isin(vs)], lo, hi); out[f"{g}|{lo}-{hi}"] = [a, b]
        print(f"{g} {lo}-{hi}人気 | 選定 {f(a)} | 確認 {f(b)}")
print("\n== 参考: 帯に入ったレースだけで買えた場合（事後条件・実行不可）")
for lo, hi in [(1, 3), (4, 6), (4, 9), (7, 9)]: print(lo, hi, f(roi(d[d.band], lo, hi)))
print("\n== 場別 4-9人気 / 1-3人気 確認期間"); 
for i in v.index: print(N[i], "4-9 選定", f(roi(T[T.venue == i], 4, 9)), "| 確認", f(roi(V[V.venue == i], 4, 9)))
print("\n== 事前に荒れそうなレース（展示なしモデルの1号艇1着確率で区分）")
for g, vs in [("全24場", list(N)), ("選定上位5", HOT)]:
    for nm, a0, b0 in [("<30%", 0, .3), ("30-45%", .3, .45), ("45-60%", .45, .6), ("60%+", .6, 1.01)]:
        for per, X in [("選定25/7-12", T), ("確認", V)]:
            x = X[X.venue.isin(vs) & (X.p1 >= a0) & (X.p1 < b0)]
            print(g, nm, per, "n", len(x), f"1号艇1着{x.b1.mean():.3f} 帯{x.band.mean():.3f} 万舟{x.big.mean():.3f}", *[f"| {lo}-{hi} {f(roi(x, lo, hi))}" for lo, hi in [(1, 3), (4, 6), (7, 9), (10, 20)]])
print("\n== 三連単を人気別に全レースで買った回収率")
for g, vs in [("全24場", list(N)), ("選定上位5", HOT)]:
    for lo, hi in [(1, 9), (10, 20), (21, 35), (10, 35), (36, 120)]:
        print(g, lo, hi, "選定", f(roi(T[T.venue.isin(vs)], lo, hi, b="trifecta")), "| 確認", f(roi(V[V.venue.isin(vs)], lo, hi, b="trifecta")))
print("帯の三連単人気 四分位・10/90%点", d[d.band].trifecta_pop.quantile([.1, .25, .5, .75, .9]).tolist())
print("\n== 返還艇なしレース限定 4-9人気", f(roi(d[~d.refund.fillna(False).astype(bool)], 4, 9)), "全", f(roi(d, 4, 9)))
if len(sys.argv) > 2: json.dump(dict(venues=v.reset_index().to_dict("records"), roi=out), open(sys.argv[2], "w", encoding="utf8"), ensure_ascii=False, indent=1)
