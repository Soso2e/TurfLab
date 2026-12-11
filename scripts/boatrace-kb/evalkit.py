"""予測の読込・実績照合・仮想購入評価の共通部品。"""
import glob, pathlib
import numpy as np
import pandas as pd
from ccm import PERMS, TRIO, EXACTA, to_trio, to_exacta
from settle import Settler

KEY = ["date", "venue", "rno"]


def load_preds(pred_dir, variant, months=None):
    files = sorted(glob.glob(str(pathlib.Path(pred_dir) / variant / "*.npz")))
    ks, Ps, p1s = [], [], []
    for fn in files:
        m = pathlib.Path(fn).stem
        if months and m not in months:
            continue
        z = np.load(fn, allow_pickle=True)
        ks.append(pd.DataFrame(dict(date=pd.to_datetime(z["date"]), venue=z["venue"], rno=z["rno"])))
        Ps.append(z["P"]); p1s.append(z["p1"])
    return pd.concat(ks, ignore_index=True), np.vstack(Ps).astype(np.float64), np.vstack(p1s).astype(np.float64)


def actual_index(keys, feat):
    """keys に対応する実際の三連単 index (不成立/欠損は -1)"""
    f = feat[feat.y_finish <= 3][KEY + ["boat", "y_finish"]]
    w = f.pivot_table(index=KEY, columns="y_finish", values="boat", aggfunc="first")
    w = w.reindex(pd.MultiIndex.from_frame(keys[KEY]))
    out = np.full(len(keys), -1)
    ok = w.notna().all(1).to_numpy()
    vals = w.to_numpy()
    pi = {p: i for i, p in enumerate(PERMS)}
    for r in np.where(ok)[0]:
        out[r] = pi.get((int(vals[r, 0]), int(vals[r, 1]), int(vals[r, 2])), -1)
    return out


def bet_probs(P, bet):
    return P if bet == "trifecta" else to_trio(P) if bet == "trio" else to_exacta(P)


COMBOS = {"trifecta": ["-".join(map(str, p)) for p in PERMS],
          "trio": ["-".join(map(str, p)) for p in TRIO],
          "exacta": ["-".join(map(str, p)) for p in EXACTA]}


def settle_tickets(settler: Settler, keys, race_idx, bet, combo_idx):
    """race_idx/combo_idx: 同じ長さの配列(1行=1点100円)。→ 払戻配列"""
    names = COMBOS[bet]
    out = np.zeros(len(race_idx))
    kk = keys[KEY].to_numpy()
    for t, (r, c) in enumerate(zip(race_idx, combo_idx)):
        out[t] = settler.ret(tuple(kk[r]), bet, names[c])
    return out


def summarize(race_dates, stake, ret, hit, label="", boot=2000, seed=0):
    """レース単位の stake/ret/hit 配列から指標を計算"""
    df = pd.DataFrame(dict(date=race_dates, stake=stake, ret=ret, hit=hit)).sort_values("date", kind="stable")
    n = len(df)
    if n == 0:
        return dict(label=label, races=0)
    day = df.groupby("date").agg(stake=("stake", "sum"), ret=("ret", "sum"), n=("stake", "size"), hit=("hit", "sum"))
    roi = df.ret.sum() / df.stake.sum()
    rng = np.random.default_rng(seed)
    ds, dr = day.stake.to_numpy(), day.ret.to_numpy()
    bs = []
    for _ in range(boot):
        i = rng.integers(0, len(day), len(day))
        bs.append(dr[i].sum() / max(ds[i].sum(), 1))
    lo, hi = np.percentile(bs, [2.5, 97.5])
    cum = (df.ret - df.stake).cumsum().to_numpy()
    dd = float((np.maximum.accumulate(np.r_[0, cum]) - np.r_[0, cum]).max())
    streak = best = 0
    for h in df.hit.to_numpy():
        streak = 0 if h else streak + 1
        best = max(best, streak)
    top = df.ret.max()
    return dict(label=label, races=n, days=len(day), per_day=round(n / len(day), 2), hit=round(df.hit.mean(), 4),
                roi=round(roi, 4), roi_lo=round(lo, 4), roi_hi=round(hi, 4),
                roi_ex_max=round((df.ret.sum() - top) / df.stake.sum(), 4), profit=int(df.ret.sum() - df.stake.sum()),
                max_dd=int(dd), max_lose_streak=best, win_days=round((day.ret > day.stake).mean(), 3),
                avg_hit_pay=round(df.ret[df.hit].mean() / max(df.stake[df.hit].mean(), 1), 2) if df.hit.any() else 0)


def return_matrix(settler: Settler, keys, bet):
    """→ (ret, hit): (R, n_combo) 100円あたり払戻(的中=払戻額, 返還=100, 外れ=0, 結果なし=NaN行) と的中フラグ。"""
    names = COMBOS[bet]
    idx = {c: i for i, c in enumerate(names)}
    boats = [set(map(int, c.split("-"))) for c in names]
    kk = keys[KEY].to_numpy()
    out = np.zeros((len(kk), len(names)))
    hit = np.zeros((len(kk), len(names)), dtype=bool)
    for r, k in enumerate(kk):
        k4 = (k[0], k[1], k[2], bet)
        if k4 in settler.void:
            out[r] = 100.0
            continue
        if k4 not in settler.pay:
            out[r] = np.nan
            continue
        rb = settler.refund.get((k[0], k[1], k[2]))
        if rb:
            for i, bs in enumerate(boats):
                if bs & rb:
                    out[r, i] = 100.0
        for c, a in settler.pay[k4].items():
            if c in idx and a is not None:
                out[r, idx[c]] = a
                hit[r, idx[c]] = True
    return out, hit
