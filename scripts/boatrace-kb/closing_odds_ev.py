"""締切時オッズ × 展示なしモデルの確率で「起こりやすさの割に高い並び」を試算する。

usage: python closing_odds_ev.py KB_RESEARCH_DIR CLOSING_ODDS_NDJSON   （読み取り専用）
三連複k番人気の3艇は、三連単オッズから逆算した確率の合計順で決める（外れたレースでも分かる）。
締切時オッズを使うため、締切前に買う場合の成績ではなく上限に近い参考値。
"""
import sys, json, glob, pathlib
import numpy as np, pandas as pd
sys.path.insert(0, str(pathlib.Path(__file__).parent))
from ccm import PERMS
R = pathlib.Path(sys.argv[1]); C = ["-".join(map(str, q)) for q in PERMS]; ix = {c: j for j, c in enumerate(C)}
rows = {}
for line in open(sys.argv[2], encoding="utf8"):
    try: x = json.loads(line)
    except json.JSONDecodeError: continue
    if x["combos"] == 120: rows[x["date"], x["venue"], x["race"]] = [x["odds"][c] for c in C]
p = pd.read_parquet(R / "parsed/payouts.parquet"); K = ["date", "venue", "rno"]
def one(b):
    q = p[p.bet == b]; q = q[~q.duplicated(K, keep=False) & q.amount.notna()]; return q.set_index(K)
tri, tro = one("trifecta"), one("trio")
pred = {}
for f in glob.glob(str(R / "preds/pre/*.npz")):
    a = np.load(f, allow_pickle=True)
    for dt, v, r, P in zip(pd.to_datetime(a["date"]).strftime("%Y-%m-%d"), a["venue"], a["rno"], a["P"]): 
        if (dt, v, int(r)) in rows: pred[dt, v, int(r)] = P
keys = [k for k in rows if k in pred and k in tri.index and k in tro.index]
O = np.array([rows[k] for k in keys], float); P = np.array([pred[k] for k in keys], float); P /= P.sum(1, keepdims=True)
O[O <= 0] = np.nan; M = np.nan_to_num(1 / O); M /= M.sum(1, keepdims=True)
w = np.array([ix[tri.loc[k, "combo"]] for k in keys]); pay = np.array([tri.loc[k, "amount"] for k in keys], float); n = len(keys); I = np.arange(n)
T = sorted({tuple(sorted(q)) for q in PERMS}); tid = np.array([T.index(tuple(sorted(q))) for q in PERMS])
MT = np.stack([M[:, tid == t].sum(1) for t in range(20)], 1); rank = 1 + np.argsort(np.argsort(-MT, 1), 1)
wr = rank[I, tid[w]]; off = np.array([tro.loc[k, "pop"] for k in keys])
print("レース", n, "| 三連複人気の一致(勝ち組)", round((wr == off).mean(), 3), "±1以内", round((abs(wr - off) <= 1).mean(), 3), "| 払戻とオッズ×100の一致", round(np.isclose(O[I, w] * 100, pay, rtol=.02).mean(), 3))
print("LogLoss 市場", round(-np.log(M[I, w].clip(1e-6)).mean(), 3), "モデル", round(-np.log(P[I, w].clip(1e-6)).mean(), 3))
te = np.array([k[0] >= "2026-01-01" for k in keys]); hit = np.zeros((n, 120), bool); hit[I, w] = True
def roi(sel, s):
    a = sel[s]; b = a.sum(); r = (a & hit[s]).sum(1) * pay[s]; h = (r > 0).sum()
    if not b: return "買い目なし"
    g = np.random.default_rng(0).integers(0, len(a), (1000, len(a))); q = r[g].sum(1) / a.sum(1)[g].sum(1).clip(1) 
    return f"{r.sum()/b:.1f}%[{np.quantile(q,.025):.0f}-{np.quantile(q,.975):.0f}] 当{h} 点{b} 買R{(a.any(1)).sum()}"
def out(nm, sel): print(f"{nm} | 2025 {roi(sel, ~te)} | 2026 {roi(sel, te)} | 計 {roi(sel, te | ~te)}")
ax = rank[:, tid] == 2; al = np.ones_like(ax)
inner = np.stack([(np.where(ax, O, np.inf) < O[:, [j]]).sum(1) for j in range(120)], 1)  # 6通りの中のオッズ順(0=最低)
print("\n== 2番人気の3艇・オッズ順"); out("6通り", ax)
for nm, lo, hi in (("安い2", 0, 1), ("中間2", 2, 3), ("高い2", 4, 5), ("2〜4番手", 1, 3)): out(nm, ax & (inner >= lo) & (inner <= hi))
for nm, Z in (("モデル", P), ("モデル+市場 半々", (P * M) ** .5 / ((P * M) ** .5).sum(1, keepdims=True))):
    E = np.nan_to_num(Z * O); print(f"\n== 期待値（{nm}の確率×オッズ）")
    for th in (.8, 1.0, 1.2, 1.5): out(f"2番人気 EV>{th}", ax & (E > th)); out(f"全120通り EV>{th}", al & (E > th))
    out("全120通り EV>1.2 かつ30〜100倍", (E > 1.2) & (O >= 30) & (O <= 100))
