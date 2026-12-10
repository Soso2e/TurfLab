"""凍結戦略(freeze.py の JSON)を未使用期間に1回だけ適用する。スコアは ev_walk の月次ウォークフォワード出力を使う。
usage: python final_select.py EV_DIR FROZEN.json OUT_PREFIX FROM TO
期間別(Test A: 2026-05〜08 / Test B: 2026-09〜)・月別・日別に集計する。
"""
import sys, json, glob, pathlib
import numpy as np
import pandas as pd
from evalkit import summarize


def load(ev_dir, variant, bet, d0, d1):
    fs = sorted(glob.glob(str(pathlib.Path(ev_dir) / variant / bet / "*.parquet")))
    df = pd.concat([pd.read_parquet(f) for f in fs], ignore_index=True)
    df = df[(df.date >= d0) & (df.date <= d1)].copy()
    df["head"] = df.combo.str[0].astype(int)
    return df


def tickets(spec, df):
    if spec["rule"] == "ticket":
        return df[df[spec["score"]] >= spec["threshold"]]
    top = df[df["rank"] < spec["n"]]
    g = top.groupby("race_i")
    sc = {"mass": g.p.sum(), "ev": g.ev.mean(), "ret_hat": g.ret_hat.mean()}[spec["score"]]
    if spec["flt"] == "non1":
        fav_head = df[df["rank"] == 0].set_index("race_i")["head"]
        sc = sc[(fav_head.reindex(sc.index) != 1).to_numpy()]
    races = sc[sc >= spec["threshold"]].index
    return top[top.race_i.isin(races)]


def summarize_t(t, label):
    if len(t) == 0:
        return dict(label=label, races=0)
    g = t.groupby("race_i").agg(date=("date", "first"), n=("ret", "size"), ret=("ret", "sum"), hit=("hit", "any"))
    s = summarize(g.date.to_numpy(), 100.0 * g.n.to_numpy(), g.ret.to_numpy(), g.hit.to_numpy(), label)
    s["tickets_per_race"] = round(g.n.mean(), 2)
    return s, g


def main():
    ev_dir, frozen, outp, d0, d1 = sys.argv[1:6]
    F = json.load(open(frozen, encoding="utf-8"))
    periods = {"TestA_2026-05..08": ("2026-05-01", "2026-08-31"), "TestB_2026-09..12-10": ("2026-09-01", d1), "Test全体": (d0, d1)}
    rows, monthly = [], []
    for spec in F["strategies"]:
        df = load(ev_dir, spec["variant"], spec["bet"], d0, d1)
        t = tickets(spec, df)
        for pname, (a, b) in periods.items():
            tt = t[(t.date >= a) & (t.date <= b)]
            ndays = df[(df.date >= a) & (df.date <= b)].date.nunique()
            res = summarize_t(tt, spec["name"])
            s, g = res if isinstance(res, tuple) else (res, None)
            s.update(period=pname, cal_days=ndays, per_cal_day=round(s.get("races", 0) / max(ndays, 1), 2),
                     dev_roi=spec["dev"]["roi"], dev_hit=spec["dev"]["hit"], dev_per_day=spec["dev"]["per_day"])
            rows.append(s)
            if pname == "Test全体" and g is not None:
                g.assign(stake=100.0 * g.n).groupby("date")[["stake", "ret", "hit"]].sum().to_csv(f"{outp}-{spec['name']}-daily.csv")
                mm = g.assign(m=pd.to_datetime(g.date).dt.to_period("M").astype(str), stake=100.0 * g.n).groupby("m").agg(
                    races=("ret", "size"), stake=("stake", "sum"), ret=("ret", "sum"), hit=("hit", "mean"))
                mm["roi"] = (mm.ret / mm.stake).round(3)
                mm["name"] = spec["name"]
                monthly.append(mm.reset_index())
    r = pd.DataFrame(rows)
    r.to_csv(outp + "-summary.csv", index=False)
    pd.concat(monthly).to_csv(outp + "-monthly.csv", index=False)
    pd.set_option("display.width", 300); pd.set_option("display.max_rows", 200)
    cols = ["label", "period", "races", "per_cal_day", "tickets_per_race", "hit", "roi", "roi_lo", "roi_hi", "roi_ex_max",
            "max_dd", "max_lose_streak", "win_days", "dev_roi", "dev_hit", "dev_per_day"]
    print(r[[c for c in cols if c in r]].to_string())
    print(pd.concat(monthly).pivot_table(index="name", columns="m", values="roi").round(2).to_string())


if __name__ == "__main__":
    main()
