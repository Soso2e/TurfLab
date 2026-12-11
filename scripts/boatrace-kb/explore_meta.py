"""メタ傾向の仮説検証（展示なし情報だけで定義できる条件）。
発見期間(DISC)と確認期間(CONF)で同じ条件の結果分布を比較し、再現する傾向だけを採る。
usage: python explore_meta.py FEAT.parquet PARSED_DIR OUT.md
"""
import sys
import numpy as np
import pandas as pd
from racewide import race_wide

DISC = ("2025-04-01", "2025-12-31")
CONF = ("2026-01-01", "2026-06-30")

COLS = ["pre_grade", "pre_nat_win", "pre_rc_win", "pre_rc_top3", "pre_rc_st", "pre_rc_ststd", "pre_rc_l_sashi",
        "pre_rc_l_makuri", "pre_rc_w_sashi", "pre_rc_w_makuri", "pre_rc_w_msashi", "pre_rc_c1won", "pre_r_st",
        "pre_m_res", "pre_motor_2", "pre_age", "pre_r_fly_cnt", "pre_today_prev_fin", "pre_r_maefuke", "pre_rc_n",
        "pre_weight", "pre_k_avg", "pre_rt_final", "pre_rt_semi", "pre_rno", "pre_r_fpts", "ex_rank", "ex_time"]


def hyps(w):
    g = lambda b, c: w[f"b{b}_{c}"]
    others_max_grade = pd.concat([g(b, "grade") for b in range(2, 7)], axis=1).max(1)
    st = {b: g(b, "rc_st") for b in range(1, 7)}
    H = {
        "H01 1号艇の1コース勝率>=70%(n>=10)": (g(1, "rc_win") >= 0.7) & (g(1, "rc_n") >= 10),
        "H02 1号艇の1コース勝率<40%(n>=10)": (g(1, "rc_win") < 0.4) & (g(1, "rc_n") >= 10),
        "H03 1号艇A1かつ他にA1なし": (g(1, "grade") == 4) & (others_max_grade < 4),
        "H04 1号艇B級かつ2-4号艇にA1": (g(1, "grade") <= 2) & (pd.concat([g(b, "grade") for b in (2, 3, 4)], axis=1).max(1) == 4),
        "H05 1号艇差され率>=20%かつ2号艇差し勝率>=10%": (g(1, "rc_l_sashi") >= 0.2) & (g(2, "rc_w_sashi") >= 0.1),
        "H06 3号艇STが2号艇より0.03以上速い(コース別平均)": (st[2] - st[3]) >= 0.03,
        "H07 4号艇STが3号艇・2号艇より0.02以上速い(カド)": ((st[3] - st[4]) >= 0.02) & ((st[2] - st[4]) >= 0.02),
        "H08 1号艇ST遅い(>=0.17)かつ2or3号艇速い(<=0.14)": (st[1] >= 0.17) & ((st[2] <= 0.14) | (st[3] <= 0.14)),
        "H09 場のイン勝率>=60%": w["venue_in"] >= 0.6,
        "H10 場のイン勝率<50%": w["venue_in"] < 0.5,
        "H11 1号艇モーター残差>=+0.8": g(1, "m_res") >= 0.8,
        "H12 1号艇モーター残差<=-0.8": g(1, "m_res") <= -0.8,
        "H13 優勝戦": g(1, "rt_final") == 1,
        "H14 準優勝戦": g(1, "rt_semi") == 1,
        "H15 前付け傾向の選手がいる(>=20%)": w["maefuke"] >= 0.2,
        "H16 1号艇が若手B2(25歳以下)": (g(1, "grade") == 1) & (g(1, "age") <= 25),
        "H17 1号艇のコース別ST標準偏差>=0.06": g(1, "rc_ststd") >= 0.06,
        "H18 1号艇F持ち(1年内F>=1)": g(1, "r_fly_cnt") >= 1,
        "H19 5or6号艇がA1": (g(5, "grade") == 4) | (g(6, "grade") == 4),
        "H20 実力拮抗(全国勝率の標準偏差<0.6)": w["natwin_std"] < 0.6,
        "H21 実力差大(全国勝率の標準偏差>=1.6)": w["natwin_std"] >= 1.6,
        "H22 1号艇が当日前走1着": g(1, "today_prev_fin") == 1,
        "H23 1号艇が当日前走4着以下": g(1, "today_prev_fin") >= 4,
        "H24 1号艇の全国勝率が出走中最上位で+1.0以上差": (g(1, "nat_win") - pd.concat([g(b, "nat_win") for b in range(2, 7)], axis=1).max(1)) >= 1.0,
        "H25 2号艇の逃がし率>=70%(2コース時に1コースが勝つ)": g(2, "rc_c1won") >= 0.7,
        "H26 2号艇の逃がし率<45%": g(2, "rc_c1won") < 0.45,
        "H27 3号艇まくり勝率>=10%かつ2号艇ST>=0.16": (g(3, "rc_w_makuri") >= 0.10) & (st[2] >= 0.16),
        "H28 第1R": g(1, "rno") == 1,
        "H29 第12R": g(1, "rno") == 12,
        "H30 1号艇体重<=50kg": g(1, "weight") <= 50,
        "H31 1号艇 今節平均着順<=2.5": g(1, "k_avg") <= 2.5,
        "H32 1号艇 今節平均着順>=4.0": g(1, "k_avg") >= 4.0,
        # 以下は展示タイム(締切前情報)
        "X01 1号艇の展示タイムが最速": g(1, "ex_rank") == 1,
        "X02 1号艇の展示タイムが5-6位": g(1, "ex_rank") >= 5,
        "X03 展示タイム差が小さい(最大-最小<=0.08)": w["ex_spread"] <= 0.08,
        "X04 展示タイム差が大きい(>=0.25)": w["ex_spread"] >= 0.25,
        "X05 4号艇の展示タイム最速": g(4, "ex_rank") == 1,
        "X06 風速>=5m": w["wind"] >= 5,
        "X07 波高>=5cm": w["wave"] >= 5,
    }
    return H


def outcome(w, mask):
    s = w[mask & w["first"].notna() & w["second"].notna() & w["third"].notna()]
    n = len(s)
    if n == 0:
        return None
    win = s["first"].value_counts(normalize=True).reindex(range(1, 7), fill_value=0)
    k = s["kimarite"].value_counts(normalize=True)
    in3 = ((s["first"] == 1) | (s["second"] == 1) | (s["third"] == 1)).mean()
    tri = s[["first", "second", "third"]].astype(int).astype(str).agg("-".join, axis=1).value_counts(normalize=True)
    return dict(n=n, w1=win[1], w2=win[2], w3=win[3], w4=win[4], w56=win[5] + win[6], b1_in3=in3,
                nige=k.get("逃げ", 0), sashi=k.get("差し", 0), makuri=k.get("まくり", 0), msashi=k.get("まくり差し", 0),
                top_tri=tri.index[0], top_tri_p=tri.iloc[0],
                pay_tri_med=s["pay_trifecta"].median(), pay_tri_mean=s["pay_trifecta"].mean(),
                pay_trio_med=s["pay_trio"].median(), pay_ex_med=s["pay_exacta"].median())


def main():
    feat = pd.read_parquet(sys.argv[1])
    w = race_wide(feat, sys.argv[2], COLS)
    w.to_parquet(sys.argv[3].replace(".md", "-racewide.parquet"))
    lines = ["| 仮説(条件) | 期間 | n | 1着:1号艇 | 2 | 3 | 4 | 5-6 | 1号艇3着内 | 逃げ | 差し | まくり | まくり差し | 最頻3連単 | 3連単中央値 | 3連複中央値 | 2連単中央値 |",
             "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|"]
    for per, (a, b) in [("全体DISC", DISC), ("全体CONF", CONF)]:
        m = (w.date >= a) & (w.date <= b)
        o = outcome(w, m)
        lines.append(f"| ベースライン | {per} | {o['n']} | {o['w1']:.3f} | {o['w2']:.3f} | {o['w3']:.3f} | {o['w4']:.3f} | {o['w56']:.3f} | {o['b1_in3']:.3f} | {o['nige']:.3f} | {o['sashi']:.3f} | {o['makuri']:.3f} | {o['msashi']:.3f} | {o['top_tri']} ({o['top_tri_p']:.3f}) | {o['pay_tri_med']:.0f} | {o['pay_trio_med']:.0f} | {o['pay_ex_med']:.0f} |")
    for name, cond in hyps(w).items():
        cond = cond.fillna(False)
        for per, (a, b) in [("DISC", DISC), ("CONF", CONF)]:
            m = cond & (w.date >= a) & (w.date <= b)
            o = outcome(w, m)
            if not o:
                continue
            lines.append(f"| {name} | {per} | {o['n']} | {o['w1']:.3f} | {o['w2']:.3f} | {o['w3']:.3f} | {o['w4']:.3f} | {o['w56']:.3f} | {o['b1_in3']:.3f} | {o['nige']:.3f} | {o['sashi']:.3f} | {o['makuri']:.3f} | {o['msashi']:.3f} | {o['top_tri']} ({o['top_tri_p']:.3f}) | {o['pay_tri_med']:.0f} | {o['pay_trio_med']:.0f} | {o['pay_ex_med']:.0f} |")
    open(sys.argv[3], "w", encoding="utf-8").write("\n".join(lines) + "\n")
    print("\n".join(lines))


if __name__ == "__main__":
    main()
