"""開発期間(DEV)だけで、EV/直接回収/確率/1号艇外し の選定ルールを比較する。テスト期間は読まない。
入力: ev_walk の出力 EV_DIR/{variant}/{bet}/YYYY-MM.parquet
usage: python research_select.py EV_DIR VARIANT OUT_CSV DEV_FROM DEV_TO
"""
import sys, glob, pathlib
import numpy as np
import pandas as pd
from evalkit import summarize

BETS = ["trifecta", "trio", "exacta"]
PER_DAY = [3, 5, 10, 15, 20, 1000]


def load(ev_dir, variant, bet, d0, d1):
    fs = sorted(glob.glob(str(pathlib.Path(ev_dir) / variant / bet / "*.parquet")))
    df = pd.concat([pd.read_parquet(f) for f in fs], ignore_index=True)
    df = df[(df.date >= d0) & (df.date <= d1)]
    df["head"] = df.combo.str[0].astype(int)
    return df


def race_eval(df, sel_tickets, label):
    """sel_tickets: 購入する行(=1点100円)の DataFrame → レース単位集計"""
    if len(sel_tickets) == 0:
        return dict(label=label, races=0)
    g = sel_tickets.groupby("race_i").agg(date=("date", "first"), n=("ret", "size"), ret=("ret", "sum"), hit=("hit", "any"))
    s = summarize(g.date.to_numpy(), 100.0 * g.n.to_numpy(), g.ret.to_numpy(), g.hit.to_numpy(), label)
    s["tickets_per_race"] = round(g.n.mean(), 2)
    return s


def pick_races(score, ndays, per_day):
    k = int(per_day * ndays)
    return score.sort_values(ascending=False).index[:k]


def main():
    ev_dir, variant, out, d0, d1 = sys.argv[1:6]
    rows = []
    for bet in BETS:
        df = load(ev_dir, variant, bet, d0, d1)
        ndays = df.date.nunique()
        by = df.groupby("race_i")
        p1 = df[df["rank"] == 0].set_index("race_i")
        # (1) 上位n点固定 × レース選定スコア(確率合計 / EV合計 / 直接回収合計)
        for n in ([1, 2, 3, 4, 6, 8, 10] if bet == "trifecta" else [1, 2, 3, 4, 5]):
            top = df[df["rank"] < n]
            g = top.groupby("race_i")
            scores = {"mass": g.p.sum(), "ev": g.ev.mean(), "ret_hat": g.ret_hat.mean()}
            # 1号艇が負けると予測するレース(最有力組番の頭が1以外)
            non1 = p1["head"] != 1
            for sname, sc in scores.items():
                for flt in ["all", "non1"]:
                    s2 = sc[non1.reindex(sc.index).fillna(False)] if flt == "non1" else sc
                    for pdt in PER_DAY:
                        r = pick_races(s2, ndays, pdt)
                        t = top[top.race_i.isin(r)]
                        lab = f"{variant}|{bet}|top{n}|{sname}|{flt}|{pdt}/day"
                        s = race_eval(df, t, lab)
                        s.update(bet=bet, rule="topn", n=n, score=sname, flt=flt, per_day_target=pdt,
                                 threshold=float(s2.loc[r].min()) if len(r) else np.nan)
                        rows.append(s)
        # (2) 組番単位: EV/ret_hat が閾値以上の組番だけ買う(レース内点数は可変)
        for col in ["ev", "ret_hat"]:
            for q in [0.5, 0.8, 0.9, 0.95, 0.98, 0.99, 0.995, 0.999]:
                thr = df[col].quantile(q)
                t = df[df[col] >= thr]
                lab = f"{variant}|{bet}|ticket|{col}>=q{q}"
                s = race_eval(df, t, lab)
                s.update(bet=bet, rule="ticket", n=np.nan, score=col, flt=f"q{q}", per_day_target=np.nan, threshold=thr)
                rows.append(s)
    r = pd.DataFrame(rows)
    r.to_csv(out, index=False)
    pd.set_option("display.width", 250); pd.set_option("display.max_rows", 1000)
    cols = ["label", "races", "per_day", "tickets_per_race", "hit", "roi", "roi_lo", "roi_hi", "roi_ex_max", "max_lose_streak", "win_days"]
    print(r.sort_values("roi", ascending=False)[cols].head(40).to_string())
    print("--- per_day 10-20, hit>=0.5 ---")
    m = r[(r.per_day >= 8) & (r.hit >= 0.5)]
    print(m.sort_values("roi", ascending=False)[cols].head(20).to_string())


if __name__ == "__main__":
    main()
