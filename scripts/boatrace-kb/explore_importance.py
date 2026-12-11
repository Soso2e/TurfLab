"""条件別の特徴量重要度（SHAP寄与の平均絶対値）。
1着モデル(展示タイム込み)を 2025-04〜12 で学習し、2026-01〜06 の各艇について寄与を計算、
艇番×レース条件ごとに上位特徴を出す。
usage: python explore_importance.py FEAT OUT.md
"""
import sys
import numpy as np
import pandas as pd
import lightgbm as lgb
from ccm import LGB_PARAMS
from walkforward import feature_set, valid_races

LABEL = {
    "pre_rc_win": "コース別1着率", "pre_rc_top3": "コース別3連対率", "pre_rc_top2": "コース別2連対率", "pre_rc_st": "コース別平均ST",
    "pre_nat_win": "全国勝率", "pre_nat_2": "全国2連率", "pre_loc_win": "当地勝率", "pre_grade": "級別", "pre_r_fpts": "直近1年平均着順点",
    "pre_r120_fpts": "直近120日着順点", "pre_m_res": "モーター残差", "pre_motor_2": "モーター2連率", "ex_time": "展示タイム",
    "ex_rel": "展示タイム(レース平均差)", "ex_rank": "展示タイム順位", "ex_self_diff": "展示タイム(自己平均差)",
    "pre_v_cwin": "場のコース別1着率", "pre_b1_rc_win": "1号艇の1コース1着率", "pre_rc_w_nige": "逃げ率",
    "pre_rc_l_sashi": "差され率", "pre_rc_l_makuri": "まくられ率", "pre_rc_w_sashi": "差し勝率", "pre_rc_w_makuri": "まくり勝率",
    "pre_rc_c1won": "逃がし率", "pre_r_st": "平均ST(全コース)", "pre_today_prev_fin": "当日前走着順", "pre_k_avg": "今節平均着順",
    "ex_wind_sin": "風(東西成分)", "ex_wind_cos": "風(南北成分)", "ex_wind": "風速", "ex_wave": "波高",
}


def main():
    f = pd.read_parquet(sys.argv[1])
    feats = feature_set(f.columns, "ex")
    tr = valid_races(f[(f.date >= "2025-04-01") & (f.date <= "2025-12-31")])
    te = valid_races(f[(f.date >= "2026-01-01") & (f.date <= "2026-06-30")]).reset_index(drop=True)
    m = lgb.train(LGB_PARAMS, lgb.Dataset(tr[feats].to_numpy(np.float32), (tr.y_finish == 1).astype(float)), 400)
    contrib = m.predict(te[feats].to_numpy(np.float32), pred_contrib=True)[:, :-1]
    C = pd.DataFrame(np.abs(contrib), columns=feats)
    b1 = te.groupby(["date", "venue", "rno"])["pre_rc_win"].transform(lambda s: s.iloc[0])
    conds = {
        "全体": np.ones(len(te), bool),
        "1号艇が強い(1コース1着率>=65%)": (b1 >= 0.65).to_numpy(),
        "1号艇が弱い(1コース1着率<45%)": (b1 < 0.45).to_numpy(),
        "イン強場(場イン勝率>=58%)": (te.pre_v_inwin >= 0.58).to_numpy(),
        "イン弱場(場イン勝率<50%)": (te.pre_v_inwin < 0.50).to_numpy(),
        "強風(>=5m)": (te.ex_wind >= 5).to_numpy(),
        "A1が3人以上": (te.pre_race_a1 >= 3).to_numpy(),
    }
    lines = []
    for cname, cm in conds.items():
        lines.append(f"\n### {cname}\n\n| 艇 | n | 重要特徴 上位6 (平均|SHAP|) |\n|---|---:|---|")
        for b in range(1, 7):
            mm = cm & (te.boat == b).to_numpy()
            if mm.sum() < 200:
                continue
            s = C[mm].mean().sort_values(ascending=False).head(6)
            lines.append(f"| {b} | {mm.sum()} | " + ", ".join(f"{LABEL.get(k, k)} {v:.3f}" for k, v in s.items()) + " |")
    open(sys.argv[2], "w", encoding="utf-8").write("\n".join(lines) + "\n")
    print("\n".join(lines))


if __name__ == "__main__":
    main()
