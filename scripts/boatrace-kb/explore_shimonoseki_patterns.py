"""下関（venue=19）自由探索研究スクリプト（条件分岐・交互作用・非線形・決まり手・展示F×枠）.

目的:
  決まったモデル評価型に当てはめるのではなく、Train期間（2024-12-02〜2025-12-31）で
  条件分岐・交互作用・非線形・場特有のパターン（風向き×コース、波高U字、決まり手マッチング、
  前半レースからの展示変化×今節成績、企画レース/時間帯、浅い決定木ルール等）を自由に探索し、
  仮説として明記した上で Test期間（2026-01-01〜2026-12-10）で検証する。

  ※展示ST・F（exl_st / exl_fly）は下関では 2026-10-20〜12-08 の270Rのみ収録のため、
    前半/後半分割 + 能力交絡調整（級別・平均ST・枠） + 全24場比較を別枠で実施する。
  ※部品交換データは未収録のため検証不可と明記する。

usage:
  python scripts/boatrace-kb/explore_shimonoseki_patterns.py [KB_RESEARCH_DIR]
"""
import json
import pathlib
import sys
import numpy as np
import pandas as pd
from scipy.stats import chi2_contingency, norm
from sklearn.linear_model import LogisticRegression
from sklearn.tree import DecisionTreeClassifier, export_text

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from settle import Settler  # noqa: E402

DEFAULT_DATA_DIR = pathlib.Path(r"C:\#Project\Server\TurfLab-data\boatrace-research\kb-research")
SHIMO_VENUE = "19"
SPLIT_DATE = pd.Timestamp("2026-01-01")

COLS = [
    "date", "venue", "rno", "boat", "y_finish", "y_course", "y_st", "y_dq",
    "kimarite", "win_course",
    "wind", "wave", "wind_dir", "weather", "distance", "meet_day", "cutoff",
    "ex_wind", "ex_wave", "ex_wind_sin", "ex_wind_cos",
    "pre_grade", "pre_b1_grade", "pre_nat_win", "pre_b1_nat_win",
    "pre_loc_win", "pre_motor_2", "pre_m_res", "pre_m_exrel",
    "pre_race_a1", "pre_race_natwin_std", "pre_race_maefuke", "pre_max_other_natwin",
    "pre_r_maefuke", "pre_r_pushed", "pre_r_st", "pre_r_ststd", "pre_r_fly",
    "pre_rc_win", "pre_rc_top3", "pre_rc_st",
    "pre_rc_w_nige", "pre_rc_w_sashi", "pre_rc_w_makuri", "pre_rc_w_msashi",
    "pre_b1_rc_win", "pre_b1_rc_st", "pre_b1_rc_l_sashi", "pre_b1_rc_l_makuri",
    "pre_k_n", "pre_k_avg", "pre_k_win", "pre_k_bad",
    "pre_today_prev_fin", "pre_today_prev_st",
    "ex_time", "ex_rel", "ex_rank", "ex_din", "ex_dout", "ex_spread", "ex_std",
    "ex_self_diff", "ex_today_prev_ex",
    "pre_age", "pre_weight",
    "pre_rt_final", "pre_rt_semi", "pre_rt_special", "pre_rt_yosen",
    "exl_course", "exl_st", "exl_fly", "exl_tilt", "exl_weight", "exl_course_diff",
]


def two_prop_test(k1, n1, k2, n2):
    """2群の比率差のz検定（両側）と差(pt)を返す."""
    if n1 == 0 or n2 == 0:
        return None, None, None
    p1 = k1 / n1
    p2 = k2 / n2
    diff = p1 - p2
    pool = (k1 + k2) / (n1 + n2)
    se = np.sqrt(pool * (1 - pool) * (1 / n1 + 1 / n2))
    if se == 0:
        return float(p1), float(p2), 1.0
    z = diff / se
    pval = float(2 * (1 - norm.cdf(abs(z))))
    return float(p1), float(p2), pval


def eval_hypothesis(name, category, df_tr, df_te, mask_fn, target_col,
                    expect_dir="low", baseline_fn=None, note=""):
    """仮説を Train / Test で同じマスク・同じ比較対象で評価する."""
    out = {"id": name, "category": category, "target": target_col,
           "expect_dir": expect_dir, "note": note}
    for split, d in [("train", df_tr), ("test", df_te)]:
        m = mask_fn(d).fillna(False).to_numpy(dtype=bool)
        if baseline_fn is not None:
            b = baseline_fn(d).fillna(False).to_numpy(dtype=bool)
        else:
            b = ~m
        y = d[target_col].to_numpy(dtype=float)
        ok = np.isfinite(y)
        m_ok = m & ok
        b_ok = b & ok
        n1, k1 = int(m_ok.sum()), float(y[m_ok].sum())
        n2, k2 = int(b_ok.sum()), float(y[b_ok].sum())
        p1, p2, pval = two_prop_test(k1, n1, k2, n2)
        out[split] = {
            "n_group": n1,
            "rate_group": round(p1, 4) if p1 is not None else None,
            "n_base": n2,
            "rate_base": round(p2, 4) if p2 is not None else None,
            "diff_pt": round((p1 - p2) * 100, 2) if (p1 is not None and p2 is not None) else None,
            "p_value": round(pval, 5) if pval is not None else None,
        }

    # 判定ロジック（Test期間での方向一致・統計的有意性・効果量）
    te = out["test"]
    tr = out["train"]
    if te["n_group"] < 30 or te["diff_pt"] is None or tr["diff_pt"] is None:
        verdict = "データ不足"
    else:
        same_dir = (te["diff_pt"] > 0 and expect_dir == "high") or (te["diff_pt"] < 0 and expect_dir == "low")
        if same_dir and te["p_value"] < 0.05 and abs(te["diff_pt"]) >= 3.0:
            verdict = "残った"
        elif same_dir and te["p_value"] < 0.15 and abs(te["diff_pt"]) >= 2.0:
            verdict = "弱まった（方向一致）"
        else:
            verdict = "消えた"
    out["verdict"] = verdict
    return out


def build_race_table(s_df: pd.DataFrame, settler: Settler) -> pd.DataFrame:
    """下関の艇単位テーブルからレース単位テーブル（1〜4号艇の特徴・払戻・荒れフラグ付き）を作成."""
    s = s_df.sort_values(["date", "rno", "boat"]).copy()
    s["date_str"] = s["date"].dt.strftime("%Y-%m-%d")

    # 1..6号艇のテーブル
    b1 = s[s["boat"] == 1].set_index(["date", "rno"]).copy()
    b2 = s[s["boat"] == 2].set_index(["date", "rno"])
    b3 = s[s["boat"] == 3].set_index(["date", "rno"])
    b4 = s[s["boat"] == 4].set_index(["date", "rno"])
    b5 = s[s["boat"] == 5].set_index(["date", "rno"])
    b6 = s[s["boat"] == 6].set_index(["date", "rno"])

    r = b1.copy()
    r["b1_win"] = (b1["y_finish"] == 1).astype(float)
    r["b2_win"] = (b2["y_finish"] == 1).astype(float)
    r["b3_win"] = (b3["y_finish"] == 1).astype(float)
    r["b4_win"] = (b4["y_finish"] == 1).astype(float)
    r["b5_win"] = (b5["y_finish"] == 1).astype(float)
    r["b6_win"] = (b6["y_finish"] == 1).astype(float)
    r["b1_top3"] = (b1["y_finish"] <= 3).astype(float)
    r["nige"] = (b1["kimarite"] == "逃げ").astype(float)
    r["sashi"] = (b1["kimarite"] == "差し").astype(float)
    r["makuri"] = (b1["kimarite"] == "まくり").astype(float)
    r["msashi"] = (b1["kimarite"] == "まくり差し").astype(float)
    r["valid_finish"] = b1["kimarite"].notna()

    # 2〜6号艇のキー特徴
    for idx_b, bdf in [(2, b2), (3, b3), (4, b4), (5, b5), (6, b6)]:
        r[f"b{idx_b}_grade"] = bdf["pre_grade"]
        r[f"b{idx_b}_nat_win"] = bdf["pre_nat_win"]
        r[f"b{idx_b}_rc_st"] = bdf["pre_rc_st"]
        r[f"b{idx_b}_r_st"] = bdf["pre_r_st"]
        r[f"b{idx_b}_rc_win"] = bdf["pre_rc_win"]
        r[f"b{idx_b}_rc_w_sashi"] = bdf["pre_rc_w_sashi"]
        r[f"b{idx_b}_rc_w_makuri"] = bdf["pre_rc_w_makuri"]
        r[f"b{idx_b}_rc_w_msashi"] = bdf["pre_rc_w_msashi"]
        r[f"b{idx_b}_ex_rel"] = bdf["ex_rel"]
        r[f"b{idx_b}_ex_rank"] = bdf["ex_rank"]

    # 派生特徴
    r["b1_ex_delta_today"] = r["ex_time"] - r["ex_today_prev_ex"]  # 負=前半より展示良化
    r["cutoff_h"] = pd.to_numeric(r["cutoff"].astype(str).str.slice(0, 2), errors="coerce")
    r["month"] = r.index.get_level_values("date").month
    r["rno"] = r.index.get_level_values("rno")
    r["date"] = r.index.get_level_values("date")

    # 進入変化フラグ（結果ベース、記述用）
    mv = s.groupby(["date", "rno"])["y_course"].apply(
        lambda ser: bool((ser.notna() & (ser.to_numpy() != np.arange(1, len(ser) + 1))).any())
        if len(ser) == 6 else False
    )
    r["has_course_move"] = mv
    r["ex_rank_max_234"] = np.nanmin(
        np.vstack([r["b2_ex_rank"], r["b3_ex_rank"], r["b4_ex_rank"]]), axis=0
    )

    # 1号艇vs2/3号艇のST差（正=1号艇が遅い）
    r["b1_st_slower_b2"] = r["pre_rc_st"] - r["b2_rc_st"]
    r["b1_st_slower_b3"] = r["pre_rc_st"] - r["b3_rc_st"]
    r["b1_st_slower_b4"] = r["pre_rc_st"] - r["b4_rc_st"]
    r["b1_r_st_slower_b3"] = r["pre_r_st"] - r["b3_r_st"]
    r["outer_min_ex_rel"] = np.nanmin(
        np.vstack([r["b2_ex_rel"], r["b3_ex_rel"], r["b4_ex_rel"], r["b5_ex_rel"], r["b6_ex_rel"]]), axis=0
    )
    r["b1_ex_gap_best_outer"] = r["ex_rel"] - r["outer_min_ex_rel"]

    # 3連単払戻・荒れフラグ（公式払戻）
    tri_pay = []
    qui_pay = []
    for (dt, rno), row in r.iterrows():
        t_dict = settler.pay.get((dt, SHIMO_VENUE, int(rno), "trifecta"), {})
        q_dict = settler.pay.get((dt, SHIMO_VENUE, int(rno), "quinella"), {})
        tri_val = max(t_dict.values()) if t_dict else np.nan
        qui_val = max(q_dict.values()) if q_dict else np.nan
        tri_pay.append(float(tri_val) if np.isfinite(tri_val) else np.nan)
        qui_pay.append(float(qui_val) if np.isfinite(qui_val) else np.nan)
    r["tri_payout"] = tri_pay
    r["qui_payout"] = qui_pay
    r["upset_7k"] = np.where(np.isfinite(r["tri_payout"]), (r["tri_payout"] >= 7000).astype(float), np.nan)
    r["upset_3k"] = np.where(np.isfinite(r["tri_payout"]), (r["tri_payout"] >= 3000).astype(float), np.nan)

    # 展示・能力の標準化外ギャップ
    r["b1_ex_vs_b2"] = r["ex_rel"] - r["b2_ex_rel"]
    r["b1_win_vs_b2"] = r["pre_nat_win"] - r["b2_nat_win"]
    r["b1_win_vs_b3"] = r["pre_nat_win"] - r["b3_nat_win"]
    r["b1_win_vs_b4"] = r["pre_nat_win"] - r["b4_nat_win"]

    return r.reset_index(drop=True)


def run_exl_analysis(full_df: pd.DataFrame) -> dict:
    """展示F(exl_fly) × 枠番 の分析（下関 前半/後半 + 全24場 + 能力交絡調整）."""
    exl = full_df[full_df["exl_st"].notna()].copy()
    exl["fly"] = exl["exl_fly"].fillna(False).astype(bool)
    exl["win"] = (exl["y_finish"] == 1).astype(int)
    exl["top3"] = (exl["y_finish"] <= 3).astype(int)
    exl["is_shimo"] = exl["venue"].astype(str) == SHIMO_VENUE

    out = {"shimo_total_rows": int(exl["is_shimo"].sum()),
           "all_venues_rows": int(len(exl))}

    # 下関 前半/後半分割
    sh = exl[exl["is_shimo"]].copy()
    dates = sorted(sh["date"].unique())
    mid = dates[len(dates) // 2]
    sh_h1 = sh[sh["date"] < mid]
    sh_h2 = sh[sh["date"] >= mid]
    out["shimo_split_date"] = pd.Timestamp(mid).strftime("%Y-%m-%d")

    sh_by_boat = {}
    for b in range(1, 7):
        row = {}
        for lbl, sub in [("all", sh), ("h1", sh_h1), ("h2", sh_h2)]:
            sb = sub[sub["boat"] == b]
            f1 = sb[sb["fly"]]
            f0 = sb[~sb["fly"]]
            row[lbl] = {
                "n_fly": int(len(f1)), "win_fly": round(float(f1["win"].mean()), 3) if len(f1) else None,
                "top3_fly": round(float(f1["top3"].mean()), 3) if len(f1) else None,
                "n_nofly": int(len(f0)), "win_nofly": round(float(f0["win"].mean()), 3) if len(f0) else None,
                "top3_nofly": round(float(f0["top3"].mean()), 3) if len(f0) else None,
            }
        sh_by_boat[str(b)] = row
    out["shimo_by_boat"] = sh_by_boat

    # 全24場のexl_fly x 枠（十分な母数）
    all_by_boat = {}
    for b in range(1, 7):
        sb = exl[exl["boat"] == b]
        f1 = sb[sb["fly"]]
        f0 = sb[~sb["fly"]]
        p1, p2, pval = two_prop_test(f1["top3"].sum(), len(f1), f0["top3"].sum(), len(f0))
        w1, w2, wpval = two_prop_test(f1["win"].sum(), len(f1), f0["win"].sum(), len(f0))
        all_by_boat[str(b)] = {
            "n_fly": int(len(f1)), "n_nofly": int(len(f0)),
            "win_fly": round(w1, 4), "win_nofly": round(w2, 4),
            "win_diff_pt": round((w1 - w2) * 100, 2), "win_p": round(wpval, 5),
            "top3_fly": round(p1, 4), "top3_nofly": round(p2, 4),
            "top3_diff_pt": round((p1 - p2) * 100, 2), "top3_p": round(pval, 5),
            "avg_nat_win_fly": round(float(f1["pre_nat_win"].mean()), 3),
            "avg_nat_win_nofly": round(float(f0["pre_nat_win"].mean()), 3),
            "avg_st_fly": round(float(f1["pre_r_st"].mean()), 4),
            "avg_st_nofly": round(float(f0["pre_r_st"].mean()), 4),
        }
    out["all_venues_by_boat"] = all_by_boat

    # 能力交絡調整（全24場 & 下関）：win / top3 を fly + nat_win + grade + r_st + ex_rel + boat で回帰
    adj = {}
    for label, sub in [("all_venues", exl), ("shimonoseki", sh)]:
        df_m = sub[["win", "top3", "fly", "pre_nat_win", "pre_grade", "pre_r_st", "ex_rel", "boat"]].dropna().copy()
        df_m["fly"] = df_m["fly"].astype(float)
        # 標準化（fly以外）
        num_cols = ["pre_nat_win", "pre_grade", "pre_r_st", "ex_rel"]
        X_parts = [df_m[["fly"]].to_numpy()]
        for c in num_cols:
            v = df_m[c].to_numpy()
            X_parts.append(((v - v.mean()) / (v.std() + 1e-9)).reshape(-1, 1))
        for b in range(2, 7):
            X_parts.append((df_m["boat"].to_numpy() == b).astype(float).reshape(-1, 1))
        X = np.hstack(X_parts)
        res = {}
        for tgt in ["win", "top3"]:
            y = df_m[tgt].to_numpy()
            clf = LogisticRegression(C=10.0, max_iter=500).fit(X, y)
            res[tgt] = {
                "n": int(len(df_m)),
                "coef_fly_adjusted": round(float(clf.coef_[0][0]), 4),
                "odds_ratio_fly": round(float(np.exp(clf.coef_[0][0])), 4),
            }
        adj[label] = res
    out["confound_adjusted_logit"] = adj
    return out


def main():
    data_dir = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_DATA_DIR
    print(f"Loading features from {data_dir} ...")
    df = pd.read_parquet(data_dir / "features.parquet", columns=COLS)
    df["date"] = pd.to_datetime(df["date"])
    df["venue"] = df["venue"].astype(str)

    # Settler は下関の払戻取得のみに使用
    print("Loading official payouts via Settler ...")
    settler = Settler(data_dir / "parsed")
    # 決まり手分布: 下関 vs 他23場（Train期間のみ）
    tr_all_v = df[(df["date"] < SPLIT_DATE) & (df["boat"] == 1) & (df["kimarite"].notna())].copy()
    kim_shimo = (tr_all_v[tr_all_v["venue"] == SHIMO_VENUE]["kimarite"].value_counts(normalize=True) * 100).round(2).to_dict()
    kim_other = (tr_all_v[tr_all_v["venue"] != SHIMO_VENUE]["kimarite"].value_counts(normalize=True) * 100).round(2).to_dict()

    sh_df = df[df["venue"] == SHIMO_VENUE].copy()
    r = build_race_table(sh_df, settler)
    r_valid = r[r["valid_finish"]].copy()

    tr = r_valid[r_valid["date"] < SPLIT_DATE].copy()
    te = r_valid[r_valid["date"] >= SPLIT_DATE].copy()
    print(f"Shimonoseki valid races: Train={len(tr)}, Test={len(te)}")

    # Train期間で固定する中央値（リーク防止）
    med = {
        "b1_ls": float(tr["pre_b1_rc_l_sashi"].median()),
        "b2_ws": float(tr["b2_rc_w_sashi"].median()),
        "b1_lm": float(tr["pre_b1_rc_l_makuri"].median()),
        "b3_wm": float(tr["b3_rc_w_makuri"].median()),
        "b4_wms": float(tr["b4_rc_w_msashi"].median()),
        "b1_nat": float(tr["pre_nat_win"].median()),
        "b1_st": float(tr["pre_rc_st"].median()),
    }

    # --- 1. 探索テーブル（Train期間のみ） ---
    # 決まり手 x 風向き
    wind_dir_tbl = {}
    for wd, g in tr.groupby("wind_dir", dropna=True):
        wind_dir_tbl[str(wd)] = {
            "n": int(len(g)),
            "b1_win": round(float(g["b1_win"].mean()), 4),
            "nige": round(float(g["nige"].mean()), 4),
            "sashi": round(float(g["sashi"].mean()), 4),
            "makuri": round(float(g["makuri"].mean()), 4),
            "msashi": round(float(g["msashi"].mean()), 4),
            "upset_7k": round(float(g["upset_7k"].mean()), 4) if g["upset_7k"].notna().any() else None,
            "avg_ex_wind": round(float(g["ex_wind"].mean()), 2),
        }

    # 波高U字（Train）
    wave_tbl = {}
    for wv, g in tr.groupby("wave", dropna=True):
        wave_tbl[str(int(wv))] = {
            "n": int(len(g)),
            "b1_win": round(float(g["b1_win"].mean()), 4),
            "upset_7k": round(float(g["upset_7k"].mean()), 4) if g["upset_7k"].notna().any() else None,
            "avg_wind": round(float(g["ex_wind"].mean()), 2),
            "pct_1200m": round(float((g["distance"] == 1200).mean()), 3),
        }

    # 同日展示変化（ex_time - ex_today_prev_ex）Train
    tr_exd = tr[tr["b1_ex_delta_today"].notna()].copy()
    tr_exd["exd_bin"] = pd.cut(tr_exd["b1_ex_delta_today"], [-1, -0.05, -0.01, 0.01, 0.05, 1])
    exd_tbl = {
        str(k): {"n": int(len(g)), "b1_win": round(float(g["b1_win"].mean()), 4)}
        for k, g in tr_exd.groupby("exd_bin", observed=False)
    }

    # --- 2. 浅い決定木（Train のみ）で条件分岐ルールを発掘 ---
    tree_feats = [
        "pre_b1_nat_win", "pre_b1_grade", "pre_b1_rc_win", "pre_b1_rc_st",
        "ex_wind", "ex_wave", "ex_wind_sin", "ex_wind_cos",
        "ex_rel", "ex_rank", "ex_dout", "ex_self_diff",
        "pre_race_a1", "pre_race_natwin_std", "pre_k_avg", "meet_day", "rno",
        "b1_ex_gap_best_outer", "b1_st_slower_b2", "b1_st_slower_b3",
        "pre_b1_rc_l_sashi", "pre_b1_rc_l_makuri",
    ]
    trees_txt = {}
    for tgt in ["b1_win", "upset_7k"]:
        sub = tr[tree_feats + [tgt]].dropna(subset=[tgt]).copy()
        X_tr = sub[tree_feats].fillna(sub[tree_feats].median())
        y_tr = sub[tgt].astype(int)
        clf = DecisionTreeClassifier(max_depth=3, min_samples_leaf=80, random_state=42)
        clf.fit(X_tr, y_tr)
        trees_txt[tgt] = export_text(clf, feature_names=tree_feats)

    # --- 3. 仮説リストの構築 & Test期間検証 ---
    hypotheses = [
        # 風向き × 風速（非線形・場固有）
        eval_hypothesis(
            "H01_wind_NE_E_strong", "風向き×風速", tr, te,
            lambda d: d["wind_dir"].isin(["北東", "東"]) & (d["ex_wind"].between(4, 5)),
            "b1_win", "low",
            note="北東・東の風4-5mで1号艇1着率が急落する"
        ),
        eval_hypothesis(
            "H02_wind_N_calm_or_mod", "風向き×風速", tr, te,
            lambda d: (d["wind_dir"] == "北") & (d["ex_wind"] <= 5),
            "b1_win", "high",
            note="北風（<=5m）は下関でイン逃げが強い"
        ),
        eval_hypothesis(
            "H03_wind_W_makurizashi", "風向き×決まり手", tr, te,
            lambda d: (d["wind_dir"] == "西"),
            "msashi", "high",
            note="西風時はまくり差し比率が高い"
        ),
        eval_hypothesis(
            "H04_wind_S_weak_in", "風向き×コース", tr, te,
            lambda d: (d["wind_dir"] == "南"),
            "b1_win", "low",
            note="南風時は1号艇1着率が低い"
        ),
        eval_hypothesis(
            "H05_wind_NE_sashi", "風向き×決まり手", tr, te,
            lambda d: (d["wind_dir"] == "北東"),
            "sashi", "high",
            note="北東風時は差し決着比率が高い"
        ),
        # 波高U字（非線形）
        eval_hypothesis(
            "H06_wave_mid_dip", "非線形(波高)", tr, te,
            lambda d: d["wave"].between(3, 5),
            "b1_win", "low",
            baseline_fn=lambda d: d["wave"] <= 2,
            note="波高3-5cmは穏やか水面(1-2cm)より1号艇1着率が大幅に下がる"
        ),
        eval_hypothesis(
            "H07_wave_high_rebound", "非線形(波高)", tr, te,
            lambda d: d["wave"] >= 6,
            "b1_win", "high",
            baseline_fn=lambda d: d["wave"].between(3, 5),
            note="波高6cm以上の荒水面では波3-5cmより逆に1号艇1着率が跳ね返る（U字）"
        ),
        # 距離（2周戦 1200m）
        eval_hypothesis(
            "H08_dist_1200m", "特殊条件(2周戦)", tr, te,
            lambda d: d["distance"] == 1200,
            "b1_win", "low",
            note="1200m(2周戦)は1800mより1号艇1着率が低い"
        ),
        # 決まり手マッチング交互作用
        eval_hypothesis(
            "H09_b1_lsashi_x_b2_wsashi", "交互作用(決まり手)", tr, te,
            lambda d: (d["pre_b1_rc_l_sashi"] > med["b1_ls"]) & (d["b2_rc_w_sashi"] > med["b2_ws"]),
            "b2_win", "high",
            baseline_fn=lambda d: (d["pre_b1_rc_l_sashi"] > med["b1_ls"]) & (d["b2_rc_w_sashi"] <= med["b2_ws"]),
            note="差し負け多い1号 × 差し勝ち多い2号 → 2号艇1着率が跳ね上がる"
        ),
        eval_hypothesis(
            "H10_b1_lmakuri_x_b3_wmakuri", "交互作用(決まり手)", tr, te,
            lambda d: (d["pre_b1_rc_l_makuri"] > med["b1_lm"]) & (d["b3_rc_w_makuri"] > med["b3_wm"]),
            "b3_win", "high",
            baseline_fn=lambda d: (d["pre_b1_rc_l_makuri"] > med["b1_lm"]) & (d["b3_rc_w_makuri"] <= med["b3_wm"]),
            note="まくり負け多い1号 × まくり勝ち多い3号 → 3号艇1着率が跳ね上がる"
        ),
        eval_hypothesis(
            "H11_b1_lmakuri_x_b4_wmsashi", "交互作用(決まり手)", tr, te,
            lambda d: (d["pre_b1_rc_l_makuri"] > med["b1_lm"]) & (d["b4_rc_w_msashi"] > med["b4_wms"]),
            "b4_win", "high",
            baseline_fn=lambda d: (d["pre_b1_rc_l_makuri"] > med["b1_lm"]) & (d["b4_rc_w_msashi"] <= med["b4_wms"]),
            note="まくり負け多い1号 × まくり差し巧者4号 → 4号艇1着率が上がる"
        ),
        # 前半着順×今節成績 / 展示変化
        eval_hypothesis(
            "H12_kbad_x_prev_bad", "交互作用(今節×前半)", tr, te,
            lambda d: (d["pre_today_prev_fin"].notna()) & (d["pre_k_avg"] > 3.0) & (d["pre_today_prev_fin"] >= 4),
            "b1_win", "low",
            baseline_fn=lambda d: (d["pre_today_prev_fin"].notna()) & (d["pre_k_avg"] > 3.0) & (d["pre_today_prev_fin"] <= 3),
            note="今節平均着>3.0かつ前半4-6着の1号艇は前半1-3着よりさらに崩れる"
        ),
        eval_hypothesis(
            "H13_ex_self_diff_bad", "非線形(展示)", tr, te,
            lambda d: d["ex_self_diff"] > 0.035,
            "b1_win", "low",
            note="1号艇の展示が自己平均より+0.035秒以上遅いと1着率が急落する"
        ),
        eval_hypothesis(
            "H14_ex_today_improved", "交互作用(前半展示変化)", tr, te,
            lambda d: d["b1_ex_delta_today"].notna() & (d["b1_ex_delta_today"] < -0.04),
            "b1_win", "high",
            baseline_fn=lambda d: d["b1_ex_delta_today"].notna() & (d["b1_ex_delta_today"] > 0.04),
            note="前半より展示タイムが0.04秒以上良化した1号艇は悪化より1着率が高い"
        ),
        # 企画レース・時間帯・開催日
        eval_hypothesis(
            "H15_rno6_trap", "番組構造(下関)", tr, te,
            lambda d: d["rno"] == 6,
            "b1_win", "low",
            baseline_fn=lambda d: d["rno"].isin([5, 7, 8]),
            note="下関6Rは前後の5R/7R/8Rより1号艇1着率が極端に低い"
        ),
        eval_hypothesis(
            "H16_rno8_strong_in", "番組構造(下関)", tr, te,
            lambda d: d["rno"] == 8,
            "b1_win", "high",
            baseline_fn=lambda d: d["rno"].isin([6, 7, 9, 10]),
            note="下関8Rは周辺の6/7/9/10Rより1号艇1着率が高い"
        ),
        eval_hypothesis(
            "H17_meet_day_late", "開催日", tr, te,
            lambda d: (d["meet_day"] >= 4) & (d["pre_rt_semi"] == 0) & (d["pre_rt_final"] == 0),
            "b1_win", "high",
            baseline_fn=lambda d: (d["meet_day"] <= 3) & (d["pre_rt_semi"] == 0) & (d["pre_rt_final"] == 0),
            note="準優・優勝戦を除いても開催4日目以降は1-3日目よりイン1着率が高い"
        ),
        # 選手年齢（逆U字）
        eval_hypothesis(
            "H18_b1_age_mid_vs_young_old", "非線形(選手年齢)", tr, te,
            lambda d: d["pre_age"].between(34, 42),
            "b1_win", "high",
            baseline_fn=lambda d: (d["pre_age"] <= 27) | (d["pre_age"] > 50),
            note="34-42歳の中堅1号艇は若手(<=27)やベテラン(>50)よりイン1着率が高い"
        ),
        # 高配当（upset_7k）の条件
        eval_hypothesis(
            "H19_upset_low_nat_std_x_weak_b1", "荒れ条件", tr, te,
            lambda d: (d["pre_b1_grade"] <= 2) & (d["pre_race_a1"] >= 1),
            "upset_7k", "high",
            note="1号B級以下×外にA1がいる番組は3連単7,000円以上が出やすい"
        ),
        eval_hypothesis(
            "H20_upset_b1_ex_bad_x_b1_st_slow", "荒れ条件(交互作用)", tr, te,
            lambda d: (d["ex_rank"] >= 5) & (d["pre_rc_st"] > med["b1_st"]),
            "upset_7k", "high",
            note="1号艇が展示5-6位かつコースST遅めだと高配当(>=7,000円)になりやすい"
        ),
        # 進入変化（参考：結果ベースの記述）
        eval_hypothesis(
            "H21_course_move_desc", "進入変化(結果記述)", tr, te,
            lambda d: d["has_course_move"],
            "b1_win", "low",
            note="※結果ベースの進入変化あり/なし比較（予測時は前づけ指標が必要）"
        ),
        # 展示ST遅め・展示負けの1号（事前ST差）
        eval_hypothesis(
            "H22_b1_st_slower_than_b3", "交互作用(ST差)", tr, te,
            lambda d: d["b1_st_slower_b3"] >= 0.03,
            "b1_win", "low",
            note="1号艇のコース平均STが3号艇より0.03秒以上遅いと1着率が下がる"
        ),
        eval_hypothesis(
            "H23_night_cutoff_late_r7_9", "時間帯(交絡調整)", tr, te,
            lambda d: d["rno"].between(7, 9) & (d["cutoff_h"] >= 19),
            "b1_win", "high",
            baseline_fn=lambda d: d["rno"].between(7, 9) & (d["cutoff_h"] <= 18),
            note="同じ7-9Rでも締切19時以降（ナイター本番）の方が18時以前よりイン有利か"
        ),
        # 1号艇A1 × 展示1-2位 vs 外枠展示優勢
        eval_hypothesis(
            "H24_b1_ex_gap_best_outer", "非線形(展示差)", tr, te,
            lambda d: d["b1_ex_gap_best_outer"] > 0.07,
            "b1_win", "low",
            note="1号艇展示が外枠最速より0.07秒以上遅れると1着率が大きく下がる"
        ),
    ]

    # --- 4. 展示F (exl_fly) × 枠番分析 ---
    exl_out = run_exl_analysis(df)

    # --- 5. サマリー集計 ---
    summary = {"残った": 0, "弱まった（方向一致）": 0, "消えた": 0, "データ不足": 0}
    for h in hypotheses:
        summary[h["verdict"]] = summary.get(h["verdict"], 0) + 1

    result = {
        "meta": {
            "venue": SHIMO_VENUE,
            "train_range": f"{tr['date'].min().strftime('%Y-%m-%d')} ~ {tr['date'].max().strftime('%Y-%m-%d')}",
            "test_range": f"{te['date'].min().strftime('%Y-%m-%d')} ~ {te['date'].max().strftime('%Y-%m-%d')}",
            "n_train": int(len(tr)),
            "n_test": int(len(te)),
            "train_b1_win": round(float(tr["b1_win"].mean()), 4),
            "test_b1_win": round(float(te["b1_win"].mean()), 4),
            "train_upset_7k": round(float(tr["upset_7k"].mean()), 4),
            "test_upset_7k": round(float(te["upset_7k"].mean()), 4),
            "parts_exchange_available": False,
            "parts_exchange_note": "features.parquet / local_exhibition.parquet / official-kb(B,K) のいずれにも部品交換データは未収録",
        },
        "kimarite_train_pct": {"shimonoseki": kim_shimo, "other_23_venues": kim_other},
        "train_exploration": {
            "wind_dir": wind_dir_tbl,
            "wave": wave_tbl,
            "b1_ex_delta_today": exd_tbl,
            "medians_fixed_on_train": {k: round(v, 5) for k, v in med.items()},
            "decision_trees_train_only": trees_txt,
        },
        "hypotheses_validation": hypotheses,
        "verdict_summary": summary,
        "exl_fly_analysis": exl_out,
    }

    out_path = data_dir / "reports" / "shimonoseki_exploratory_study.json"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")

    # コンソール表示
    print("\n=== VERDICT SUMMARY ===")
    print(summary)
    print("\n=== HYPOTHESES RESULTS ===")
    for h in hypotheses:
        tr_r, te_r = h["train"], h["test"]
        print(
            f"[{h['verdict']:^10s}] {h['id']:30s} | "
            f"Tr: {tr_r['diff_pt']:+6.2f}pt (p={tr_r['p_value']:.4f}, n={tr_r['n_group']:4d}) | "
            f"Te: {te_r['diff_pt']:+6.2f}pt (p={te_r['p_value']:.4f}, n={te_r['n_group']:4d})"
        )
    print("\n=== KIMARITE TRAIN (%) ===")
    print("Shimonoseki:", kim_shimo)
    print("Other 23   :", kim_other)
    print("\n=== EXL FLY CONFOUND-ADJUSTED LOGIT ===")
    print(json.dumps(exl_out["confound_adjusted_logit"], ensure_ascii=False, indent=2))
    print(f"\nSaved to {out_path}")


if __name__ == "__main__":
    main()
