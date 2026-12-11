"""1行=1レースの横持ち表（b{艇}_{特徴}）と結果・払戻列。分析用。"""
import numpy as np
import pandas as pd

KEY = ["date", "venue", "rno"]


def race_wide(feat: pd.DataFrame, parsed_dir: str, cols):
    f = feat.sort_values(KEY + ["boat"])
    w = f.pivot_table(index=KEY, columns="boat", values=cols, aggfunc="first")
    w.columns = [f"b{b}_{c[4:] if c.startswith('pre_') else c}" for c, b in w.columns]
    w = w.reset_index()
    fin = f[f.y_finish <= 3].pivot_table(index=KEY, columns="y_finish", values="boat", aggfunc="first")
    fin.columns = ["first", "second", "third"]
    w = w.merge(fin.reset_index(), on=KEY, how="left")
    rr = f.groupby(KEY).agg(kimarite=("kimarite", "first"), wind=("ex_wind", "first"), wave=("ex_wave", "first"),
                            race_title=("race_title", "first"), cutoff=("cutoff", "first"),
                            venue_in=("pre_v_inwin", "first"), race_a1=("pre_race_a1", "first"),
                            natwin_std=("pre_race_natwin_std", "first"), maefuke=("pre_race_maefuke", "first"),
                            ex_spread=("ex_spread", "first"),
                            wakunari=("y_course", lambda s: float((s.to_numpy() == np.arange(1, 7)).all())))
    w = w.merge(rr.reset_index(), on=KEY, how="left")
    pays = pd.read_parquet(f"{parsed_dir}/payouts.parquet")
    pays["date"] = pd.to_datetime(pays["date"])
    for bet in ["trifecta", "trio", "exacta"]:
        p = pays[(pays.bet == bet) & (pays.combo != "SPECIAL")].groupby(KEY)["amount"].first().rename(f"pay_{bet}")
        w = w.merge(p.reset_index(), on=KEY, how="left")
    return w
