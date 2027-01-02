"""競艇・三連単の「荒れ構造」総合調査スクリプト (2027-01-02)

対象4テーマ（特に②と③を優先）:
1. オッズ分布と荒れ方の関係（オッズ比・絶対オッズ・全120通り分散/エントロピー）
2. 何着が予測しづらいのか（1着 / 2着|1着 / 3着|12 のチェーンルール分解、4構造タイプ）
3. 荒れる理由の特定（選手能力差・モーター・展示・ST・前付け/進入・風波・コース特性）
   - 「市場が織り込んでいる荒れ」と「市場が織り込みきれていない予想外の荒れ」の両方を検証
4. 既存モデル（pre / ex / exnw / pl / ens / ensnw）との相性（構造別 ΔLL = model LL - market LL）

全指標で 前半(2025-07〜2026-03) と 後半(2026-04〜2026-12) の時間分割再現性を検証する。
"""
import json
import math
import pathlib
import sys
import warnings
from collections import defaultdict

import numpy as np
import pandas as pd

warnings.filterwarnings("ignore")

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))
from ccm import PERMS  # noqa: E402
from evalkit import load_preds  # noqa: E402

DATA_ROOT = pathlib.Path(r"C:\#Project\Server\TurfLab-data\boatrace-research")
ODDS_PATH = DATA_ROOT / "closing-odds" / "hot5-trifecta.ndjson"
PAYOUTS_PATH = DATA_ROOT / "kb-research" / "parsed" / "payouts.parquet"
FEAT_PATH = DATA_ROOT / "kb-research" / "features.parquet"
PRED_DIR = DATA_ROOT / "kb-research" / "preds"
OUT_JSON = pathlib.Path(r"C:\Users\So2e\.gemini\antigravity-cli\brain\017ff087-9314-4f53-83f7-13589c3601f6\scratch\upset_structure_results.json")

VENUES = {"01": "桐生", "02": "戸田", "03": "江戸川", "04": "平和島", "14": "鳴門"}
PERM_TO_IDX = {p: i for i, p in enumerate(PERMS)}
COMBO_TO_IDX = {f"{a}-{b}-{c}": i for i, (a, b, c) in enumerate(PERMS)}
P_B1 = np.array([p[0] - 1 for p in PERMS])
P_B2 = np.array([p[1] - 1 for p in PERMS])
P_B3 = np.array([p[2] - 1 for p in PERMS])

EPS = 1e-12


def probs_to_marginals(P: np.ndarray):
    """P: (N, 120) -> 1着/2着/3着の周辺分布と条件付き確率分解用エントロピー。"""
    P = np.clip(P, EPS, 1.0)
    P = P / P.sum(axis=1, keepdims=True)
    N = P.shape[0]
    p1 = np.zeros((N, 6), dtype=np.float64)
    p12 = np.zeros((N, 6, 6), dtype=np.float64)
    for b in range(6):
        p1[:, b] = P[:, P_B1 == b].sum(axis=1)
    for i in range(120):
        p12[:, P_B1[i], P_B2[i]] += P[:, i]

    p1c = np.clip(p1, EPS, 1.0)
    p12c = np.clip(p12, EPS, 1.0)
    H_all = -np.sum(P * np.log(P), axis=1)
    H_1 = -np.sum(p1c * np.log(p1c), axis=1)
    # 期待値ベース（レース前の不確実性）
    # H(1,2) = H(1) + H(2|1), H(1,2,3) = H(1) + H(2|1) + H(3|1,2)
    H_12 = -np.sum(p12c * np.log(p12c), axis=(1, 2))
    H_2_g1 = np.maximum(H_12 - H_1, 0.0)
    H_3_g12 = np.maximum(H_all - H_12, 0.0)
    p1_max = p1.max(axis=1)
    p1_b1 = p1[:, 0]  # 1号艇の1着支持率
    return {
        "p1": p1,
        "p12": p12,
        "H_all": H_all,
        "H_1": H_1,
        "H_2_g1": H_2_g1,
        "H_3_g12": H_3_g12,
        "p1_max": p1_max,
        "p1_b1": p1_b1,
    }


def chain_logloss(P: np.ndarray, actual_idx: np.ndarray):
    """実際の3着結果 (actual_idx: 0..119) に対するチェーンルール LogLoss 分解。"""
    P = np.clip(P, EPS, 1.0)
    P = P / P.sum(axis=1, keepdims=True)
    N = P.shape[0]
    p1 = np.zeros((N, 6), dtype=np.float64)
    p12 = np.zeros((N, 6, 6), dtype=np.float64)
    for b in range(6):
        p1[:, b] = P[:, P_B1 == b].sum(axis=1)
    for i in range(120):
        p12[:, P_B1[i], P_B2[i]] += P[:, i]

    rows = np.arange(N)
    b1 = P_B1[actual_idx]
    b2 = P_B2[actual_idx]
    p_full = np.clip(P[rows, actual_idx], EPS, 1.0)
    p_a1 = np.clip(p1[rows, b1], EPS, 1.0)
    p_a12 = np.clip(p12[rows, b1, b2], EPS, 1.0)
    p_a2_g1 = np.clip(p_a12 / p_a1, EPS, 1.0)
    p_a3_g12 = np.clip(p_full / p_a12, EPS, 1.0)

    return {
        "ll_all": -np.log(p_full),
        "ll_1": -np.log(p_a1),
        "ll_2_g1": -np.log(p_a2_g1),
        "ll_3_g12": -np.log(p_a3_g12),
        "p_a1": p_a1,
        "p_a2_g1": p_a2_g1,
        "p_a3_g12": p_a3_g12,
    }


def load_race_features():
    """features.parquet (686,088行) からレース単位の特徴量テーブルを作成。"""
    cols = [
        "date", "venue", "rno", "boat", "y_finish", "y_course", "y_st", "kimarite", "win_course",
        "ex_time", "pre_grade", "pre_nat_win", "pre_nat_2", "pre_loc_win", "pre_motor_2", "pre_boat_2",
        "pre_age", "pre_weight", "pre_r_st", "pre_r_ststd", "pre_r_fly", "pre_r_fly_cnt",
        "pre_r_maefuke", "pre_rc_win", "pre_rc_top3", "pre_rc_st", "pre_m_res", "pre_m_exrel",
        "pre_b1_rc_win", "pre_b1_rc_l_sashi", "pre_b1_rc_l_makuri", "pre_b1_rc_st", "pre_b1_nat_win",
        "pre_b1_grade", "pre_race_a1", "pre_race_natwin_std", "pre_race_maefuke", "pre_max_other_natwin",
        "ex_spread", "ex_std", "ex_din", "ex_dout", "ex_self_diff",
        "wind", "wave", "wind_dir", "weather", "meet_day",
        "ex_wind", "ex_wave", "pre_rt_final", "pre_rt_semi", "pre_rt_special", "pre_rt_yosen",
        "exl_course", "exl_st", "exl_fly", "exl_tilt", "exl_course_diff", "exl_wakunari",
        "pre_v_inwin", "pre_v_k_nige", "pre_v_k_sashi", "pre_v_k_makuri", "pre_v_k_msashi",
    ]
    df = pd.read_parquet(FEAT_PATH, columns=cols)
    df["venue"] = df["venue"].astype(str).str.zfill(2)
    df = df[df["venue"].isin(VENUES.keys())].copy()
    df["date"] = df["date"].astype(str).str[:10]
    df["rno"] = df["rno"].astype(int)
    df["boat"] = df["boat"].astype(int)

    # レース内集計（6艇の分散・レンジ・1号艇vs他艇）
    grp = df.groupby(["date", "venue", "rno"], sort=False)
    agg = grp.agg(
        nat_win_mean=("pre_nat_win", "mean"),
        nat_win_min=("pre_nat_win", "min"),
        nat_win_max=("pre_nat_win", "max"),
        motor_2_std=("pre_motor_2", "std"),
        motor_2_spread=("pre_motor_2", lambda s: s.max() - s.min()),
        motor_res_std=("pre_m_res", "std"),
        ex_time_std_calc=("ex_time", "std"),
        exl_st_std=("exl_st", "std"),
        exl_st_mean=("exl_st", "mean"),
        exl_st_min=("exl_st", "min"),
        exl_st_max=("exl_st", "max"),
        n_exl_fly=("exl_fly", lambda s: (s > 0).sum()),
        n_pre_fly=("pre_r_fly_cnt", lambda s: (s > 0).sum()),
        n_course_diff=("exl_course_diff", lambda s: (s.abs() > 0).sum()),
        max_tilt=("exl_tilt", "max"),
        tilt_std=("exl_tilt", "std"),
        age_std=("pre_age", "std"),
        r_ststd_mean=("pre_r_ststd", "mean"),
        r_st_std=("pre_r_st", "std"),
        kimarite=("kimarite", "first"),
        win_course=("win_course", "first"),
        # 1号艇情報 & レース共通列（firstで取得）
        pre_b1_nat_win=("pre_b1_nat_win", "first"),
        pre_b1_grade=("pre_b1_grade", "first"),
        pre_b1_rc_win=("pre_b1_rc_win", "first"),
        pre_b1_rc_l_sashi=("pre_b1_rc_l_sashi", "first"),
        pre_b1_rc_l_makuri=("pre_b1_rc_l_makuri", "first"),
        pre_b1_rc_st=("pre_b1_rc_st", "first"),
        pre_race_a1=("pre_race_a1", "first"),
        pre_race_natwin_std=("pre_race_natwin_std", "first"),
        pre_race_maefuke=("pre_race_maefuke", "first"),
        pre_max_other_natwin=("pre_max_other_natwin", "first"),
        ex_spread=("ex_spread", "first"),
        ex_std=("ex_std", "first"),
        wind=("wind", "first"),
        wave=("wave", "first"),
        ex_wind=("ex_wind", "first"),
        ex_wave=("ex_wave", "first"),
        meet_day=("meet_day", "first"),
        pre_rt_final=("pre_rt_final", "first"),
        pre_rt_semi=("pre_rt_semi", "first"),
        pre_rt_special=("pre_rt_special", "first"),
        pre_rt_yosen=("pre_rt_yosen", "first"),
        exl_wakunari=("exl_wakunari", "first"),
        pre_v_inwin=("pre_v_inwin", "first"),
    ).reset_index()

    # 1号艇固有の追加指標
    b1 = df[df["boat"] == 1][
        ["date", "venue", "rno", "pre_motor_2", "pre_m_res", "pre_m_exrel",
         "ex_time", "ex_din", "exl_st", "exl_course", "exl_course_diff", "pre_r_fly_cnt",
         "pre_nat_win", "pre_loc_win", "pre_r_st", "pre_r_ststd"]
    ].rename(columns={
        "pre_motor_2": "b1_motor_2",
        "pre_m_res": "b1_motor_res",
        "pre_m_exrel": "b1_motor_exrel",
        "ex_time": "b1_ex_time",
        "ex_din": "b1_ex_din",
        "exl_st": "b1_exl_st",
        "exl_course": "b1_exl_course",
        "exl_course_diff": "b1_exl_course_diff",
        "pre_r_fly_cnt": "b1_fly_cnt",
        "pre_nat_win": "b1_nat_win_row",
        "pre_loc_win": "b1_loc_win",
        "pre_r_st": "b1_r_st",
        "pre_r_ststd": "b1_r_ststd",
    })
    agg = agg.merge(b1, on=["date", "venue", "rno"], how="left")

    # 2〜6号艇の能力差（2・3着が荒れる要因の直接指標！）
    out_boats = df[df["boat"] >= 2]
    ogrp = out_boats.groupby(["date", "venue", "rno"], sort=False)
    oagg = ogrp.agg(
        other_natwin_std=("pre_nat_win", "std"),
        other_natwin_mean=("pre_nat_win", "mean"),
        other_natwin_spread=("pre_nat_win", lambda s: s.max() - s.min()),
        other_motor_std=("pre_motor_2", "std"),
        other_ex_std=("ex_time", "std"),
        other_exl_st_std=("exl_st", "std"),
        other_a1=("pre_grade", lambda s: (s == "A1").sum() if s.dtype == object else (s == 1).sum()),
        b2_3_nat_max=("pre_nat_win", lambda s: s.nlargest(2).mean()),
    ).reset_index()
    agg = agg.merge(oagg, on=["date", "venue", "rno"], how="left")

    # 派生特徴量
    agg["b1_nat_gap"] = agg["pre_b1_nat_win"] - agg["pre_max_other_natwin"]
    agg["b1_vs_mean_nat"] = agg["pre_b1_nat_win"] - agg["other_natwin_mean"]
    agg["ex_wind_eff"] = agg["ex_wind"].fillna(agg["wind"])
    agg["ex_wave_eff"] = agg["ex_wave"].fillna(agg["wave"])
    agg["is_wakunari"] = (agg["n_course_diff"] == 0).astype(int)
    agg["exl_st_spread"] = agg["exl_st_max"] - agg["exl_st_min"]
    agg["nat_win_spread"] = agg["nat_win_max"] - agg["nat_win_min"]
    # 番組種別（優先順: 優勝戦 > 準優 > 特選/選抜/ドリーム > 予選 > 一般）
    agg["is_high_grade_race"] = ((agg["pre_rt_final"] > 0) | (agg["pre_rt_semi"] > 0)).astype(int)
    # 後半レース(8-12R)
    agg["is_late_rno"] = (agg["rno"] >= 8).astype(int)
    return agg


def main():
    print("1. Loading payouts...")
    p = pd.read_parquet(PAYOUTS_PATH)
    tf = p[(p["bet"] == "trifecta") & p["pop"].notna() & p["amount"].notna()].copy()
    tf["venue"] = tf["venue"].astype(str).str.zfill(2)
    tf["date"] = tf["date"].astype(str).str[:10]
    tf["rno"] = tf["rno"].astype(int)
    tf["pop"] = tf["pop"].astype(int)
    tf["amount"] = tf["amount"].astype(float)
    # 同着除外
    cnt = tf.groupby(["date", "venue", "rno"]).size()
    clean_idx = cnt[cnt == 1].index
    tf = tf.set_index(["date", "venue", "rno"]).loc[clean_idx].reset_index()
    res_map = {
        (r.date, r.venue, r.rno): (r.combo, r.amount, r.pop)
        for r in tf.itertuples(index=False)
    }

    print("2. Loading closing odds (full 120 combos)...")
    keys_list = []
    P_mkt_list = []
    meta_list = []
    with open(ODDS_PATH, encoding="utf-8") as f:
        for line in f:
            d = json.loads(line)
            v = str(d["venue"]).zfill(2)
            key = (d["date"], v, int(d["race"]))
            if key not in res_map:
                continue
            win_combo, win_amt, win_pop = res_map[key]
            odds = d.get("odds") or {}
            if len(odds) < 120 or win_combo not in COMBO_TO_IDX:
                continue
            arr = np.zeros(120, dtype=np.float64)
            ok = True
            for i, (a, b, c) in enumerate(PERMS):
                val = odds.get(f"{a}-{b}-{c}")
                if val is None or val <= 0:
                    ok = False
                    break
                arr[i] = float(val)
            if not ok:
                continue
            inv = 1.0 / arr
            pm = inv / inv.sum()
            s_odds = np.sort(arr)
            o1, o2, o3, o5, o10, o20, o30 = s_odds[0], s_odds[1], s_odds[2], s_odds[4], s_odds[9], s_odds[19], s_odds[29]
            s_pm = np.sort(pm)[::-1]

            win_idx = COMBO_TO_IDX[win_combo]
            win_b1, win_b2, win_b3 = PERMS[win_idx]
            # 市場の1〜3着順位
            win_rank = int(np.sum(arr < arr[win_idx]) + 1)

            keys_list.append(key)
            P_mkt_list.append(pm)
            meta_list.append({
                "date": d["date"],
                "venue": v,
                "venue_name": VENUES.get(v, v),
                "rno": int(d["race"]),
                "win_combo": win_combo,
                "win_idx": win_idx,
                "win_b1": win_b1,
                "win_b2": win_b2,
                "win_b3": win_b3,
                "win_amt": win_amt,
                "win_pop": win_pop,
                "win_rank": win_rank,
                "o1_yen": o1 * 100,
                "o3_yen": o3 * 100,
                "o10_yen": o10 * 100,
                "o20_yen": o20 * 100,
                "ratio_10_1": o10 / o1,
                "ratio_20_10": o20 / o10,
                "ratio_20_1": o20 / o1,
                "p_top1": s_pm[0],
                "p_top3": s_pm[:3].sum(),
                "p_top10": s_pm[:10].sum(),
                "p_top20": s_pm[:20].sum(),
                "half": "H1(25-07~26-03)" if d["date"] <= "2026-03-31" else "H2(26-04~26-12)",
            })

    df = pd.DataFrame(meta_list)
    P_mkt = np.vstack(P_mkt_list)
    print(f"   Matched clean 120-combo races: {len(df):,}")
    print("   Half split:", df["half"].value_counts().to_dict())

    # 市場周辺分布 & 条件付きエントロピー
    m_marg = probs_to_marginals(P_mkt)
    m_cll = chain_logloss(P_mkt, df["win_idx"].to_numpy())
    df["H_all"] = m_marg["H_all"]
    df["H_1"] = m_marg["H_1"]
    df["H_2_g1"] = m_marg["H_2_g1"]
    df["H_3_g12"] = m_marg["H_3_g12"]
    df["H_23_g1"] = df["H_2_g1"] + df["H_3_g12"]
    df["mkt_p1_max"] = m_marg["p1_max"]
    df["mkt_p1_b1"] = m_marg["p1_b1"]
    df["mkt_ll_all"] = m_cll["ll_all"]
    df["mkt_ll_1"] = m_cll["ll_1"]
    df["mkt_ll_2_g1"] = m_cll["ll_2_g1"]
    df["mkt_ll_3_g12"] = m_cll["ll_3_g12"]
    df["mkt_p_a1"] = m_cll["p_a1"]
    df["mkt_p_a2_g1"] = m_cll["p_a2_g1"]
    df["mkt_p_a3_g12"] = m_cll["p_a3_g12"]

    # 市場の1着予想Top1・2着予想Top2（1着所与）・3着予想Top2（1-2着所与）が的中したか
    p1_arg = m_marg["p1"].argmax(axis=1) + 1
    df["mkt_top1_win_hit"] = (df["win_b1"].to_numpy() == p1_arg).astype(int)
    df["b1_won"] = (df["win_b1"] == 1).astype(int)
    # 実際の2着・3着が条件付き市場確率で上位2頭以内か
    rows = np.arange(len(df))
    b1_0 = df["win_b1"].to_numpy() - 1
    b2_0 = df["win_b2"].to_numpy() - 1
    b3_0 = df["win_b3"].to_numpy() - 1
    p2_cond = m_marg["p12"][rows, b1_0, :]  # (N, 6)
    p2_rank = np.sum(p2_cond > p2_cond[rows, b2_0][:, None], axis=1) + 1
    df["act_b2_cond_rank"] = p2_rank
    df["act_b2_top2"] = (p2_rank <= 2).astype(int)
    # 3着|1,2着の条件付き順位
    p3_cond = np.zeros((len(df), 6), dtype=np.float64)
    for b3 in range(6):
        mask = (P_B3 == b3)
        # actual b1, b2 に一致するインデックスを直接参照
        pass
    p3_ranks = np.zeros(len(df), dtype=int)
    for i in range(len(df)):
        a, b = b1_0[i] + 1, b2_0[i] + 1
        c_probs = []
        for c in range(1, 7):
            if c == a or c == b:
                continue
            c_probs.append((c, P_mkt[i, PERM_TO_IDX[(a, b, c)]]))
        c_probs.sort(key=lambda x: -x[1])
        act_c = b3_0[i] + 1
        p3_ranks[i] = next(rk + 1 for rk, (cc, _) in enumerate(c_probs) if cc == act_c)
    df["act_b3_cond_rank"] = p3_ranks
    df["act_b3_top1"] = (p3_ranks == 1).astype(int)
    df["act_b3_top2"] = (p3_ranks <= 2).astype(int)
    df["act_b3_upset"] = (p3_ranks >= 3).astype(int)  # 4艇中下位2艇が3着

    print("3. Loading & merging features.parquet...")
    feat_df = load_race_features()
    df = df.merge(feat_df, on=["date", "venue", "rno"], how="left")
    print(f"   Features matched: {df['pre_b1_nat_win'].notna().sum():,} / {len(df):,}")

    # ============================================================
    # テーマ1: オッズ分布（オッズ比 × 絶対オッズ × 全120通りエントロピー）
    # ============================================================
    print("\n" + "=" * 78)
    print("THEME 1: ODDS DISTRIBUTION (Ratio x Absolute x Entropy)")
    print("=" * 78)
    df["ratio_grp"] = pd.cut(df["ratio_10_1"], [0, 2.2, 3.5, 999], labels=["低比(<2.2:満遍ない)", "中比(2.2-3.5)", "高比(>=3.5:上位集中)"])
    df["o10_grp"] = pd.cut(df["o10_yen"], [0, 2600, 3100, 99999], labels=["o10安(<2600)", "o10中(2600-3100)", "o10高(>=3100)"])

    t1 = df.groupby(["ratio_grp", "o10_grp"], observed=True).agg(
        n=("win_amt", "size"),
        avg_o1=("o1_yen", "mean"),
        H_all=("H_all", "mean"),
        H_1=("H_1", "mean"),
        H_23_g1=("H_23_g1", "mean"),
        p1_max=("mkt_p1_max", lambda s: s.mean() * 100),
        hit1=("win_rank", lambda s: (s == 1).mean() * 100),
        hit1_10=("win_rank", lambda s: (s <= 10).mean() * 100),
        hit21p=("win_rank", lambda s: (s >= 21).mean() * 100),
        manfune=("win_amt", lambda s: (s >= 10000).mean() * 100),
        med_yen=("win_amt", "median"),
    )
    print("\n--- 1A. ratio_10_1 x o10_yen (9 cells) ---")
    print(t1.round(2).to_string())

    # 全120通りエントロピー5分位
    df["H_all_q"] = pd.qcut(df["H_all"], 5, labels=["Q1(超集中)", "Q2", "Q3", "Q4", "Q5(超分散)"])
    t1b = df.groupby("H_all_q", observed=True).agg(
        n=("win_amt", "size"),
        H_all=("H_all", "mean"),
        ratio=("ratio_10_1", "mean"),
        o1_yen=("o1_yen", "mean"),
        o10_yen=("o10_yen", "mean"),
        hit1_10=("win_rank", lambda s: (s <= 10).mean() * 100),
        hit21p=("win_rank", lambda s: (s >= 21).mean() * 100),
        manfune=("win_amt", lambda s: (s >= 10000).mean() * 100),
        ll_1=("mkt_ll_1", "mean"),
        ll_2=("mkt_ll_2_g1", "mean"),
        ll_3=("mkt_ll_3_g12", "mean"),
    )
    print("\n--- 1B. Full 120-combo Entropy Quintiles (Decomposition of LL!) ---")
    print(t1b.round(3).to_string())

    # ============================================================
    # テーマ2: 【最優先】何着が予測しづらいのか（4構造タイプ）
    # ============================================================
    print("\n" + "=" * 78)
    print("THEME 2: WHICH PLACE (1st vs 2nd/3rd) IS HARD TO PREDICT?")
    print("=" * 78)
    h1_med = df["H_1"].median()
    h23_med = df["H_23_g1"].median()
    print(f"Median H_1={h1_med:.3f} (max ln6={math.log(6):.3f}), Median H_23|1={h23_med:.3f} (max ln20={math.log(20):.3f})")
    print(f"Corr(H_1, H_23|1) = {df['H_1'].corr(df['H_23_g1']):.3f}")
    print(f"Corr(H_1, H_3|12) = {df['H_1'].corr(df['H_3_g12']):.3f}")
    print(f"Corr(H_2|1, H_3|12) = {df['H_2_g1'].corr(df['H_3_g12']):.3f}")

    def assign_type(row):
        h1_hi = row["H_1"] >= h1_med
        h23_hi = row["H_23_g1"] >= h23_med
        if not h1_hi and not h23_hi:
            return "A.全体堅実(1着堅×ヒモ絞)"
        elif not h1_hi and h23_hi:
            return "B.1着堅×ヒモ荒れ"
        elif h1_hi and not h23_hi:
            return "C.1着混戦×ヒモ絞"
        else:
            return "D.全体混戦(1着荒×ヒモ荒)"

    df["struct4"] = [assign_type(r) for r in df[["H_1", "H_23_g1"]].to_dict("records")]

    t2 = df.groupby("struct4").agg(
        n=("win_amt", "size"),
        share=("win_amt", lambda s: len(s) / len(df) * 100),
        b1_win=("b1_won", lambda s: s.mean() * 100),
        mkt_top1_hit=("mkt_top1_win_hit", lambda s: s.mean() * 100),
        b2_top2=("act_b2_top2", lambda s: s.mean() * 100),
        b3_top2=("act_b3_top2", lambda s: s.mean() * 100),
        b3_upset=("act_b3_upset", lambda s: s.mean() * 100),
        hit1_10=("win_rank", lambda s: (s <= 10).mean() * 100),
        hit21p=("win_rank", lambda s: (s >= 21).mean() * 100),
        manfune=("win_amt", lambda s: (s >= 10000).mean() * 100),
        med_yen=("win_amt", "median"),
        ll_all=("mkt_ll_all", "mean"),
        ll_1=("mkt_ll_1", "mean"),
        ll_2=("mkt_ll_2_g1", "mean"),
        ll_3=("mkt_ll_3_g12", "mean"),
        ratio_10_1=("ratio_10_1", "mean"),
    )
    print("\n--- 2A. 4 Market Structure Types ---")
    print(t2.round(3).to_string())

    # 前半/後半での再現性
    print("\n--- 2B. Temporal Stability (H1 vs H2) of 4 Types ---")
    t2_h = df.groupby(["struct4", "half"]).agg(
        n=("win_amt", "size"),
        b1_win=("b1_won", lambda s: s.mean() * 100),
        b3_upset=("act_b3_upset", lambda s: s.mean() * 100),
        manfune=("win_amt", lambda s: (s >= 10000).mean() * 100),
        ll_1=("mkt_ll_1", "mean"),
        ll_3=("mkt_ll_3_g12", "mean"),
    )
    print(t2_h.round(3).to_string())

    # 市場1着最有力勝率別の2・3着決着（実際に1着が来たとき vs 崩れたとき）
    print("\n--- 2C. Conditioned on 1st-place outcome (1号艇勝ち vs 1号艇飛び) ---")
    c1 = df.groupby("b1_won").agg(
        n=("win_amt", "size"),
        share=("win_amt", lambda s: len(s) / len(df) * 100),
        b2_top2=("act_b2_top2", lambda s: s.mean() * 100),
        b3_top2=("act_b3_top2", lambda s: s.mean() * 100),
        b3_upset=("act_b3_upset", lambda s: s.mean() * 100),
        ll_2=("mkt_ll_2_g1", "mean"),
        ll_3=("mkt_ll_3_g12", "mean"),
        manfune=("win_amt", lambda s: (s >= 10000).mean() * 100),
        med_yen=("win_amt", "median"),
    )
    print(c1.round(3).to_string())

    # 決まり手別の「何着が荒れるか」
    print("\n--- 2D. By Winning Technique (決まり手) ---")
    dk = df.groupby("kimarite").agg(
        n=("win_amt", "size"),
        share=("win_amt", lambda s: len(s) / len(df) * 100),
        b2_top2=("act_b2_top2", lambda s: s.mean() * 100),
        b3_upset=("act_b3_upset", lambda s: s.mean() * 100),
        ll_1=("mkt_ll_1", "mean"),
        ll_2=("mkt_ll_2_g1", "mean"),
        ll_3=("mkt_ll_3_g12", "mean"),
        manfune=("win_amt", lambda s: (s >= 10000).mean() * 100),
        med_yen=("win_amt", "median"),
    ).sort_values("n", ascending=False).head(6)
    print(dk.round(3).to_string())

    # 場別の4タイプ構成比
    print("\n--- 2E. 4 Structure Types Distribution by Venue (%) ---")
    tv = pd.crosstab(df["venue_name"], df["struct4"], normalize="index") * 100
    print(tv.round(1).to_string())

    # ============================================================
    # テーマ3: 【最優先】荒れる理由の特定（特徴量相関 & 時間分割再現性）
    # ============================================================
    print("\n" + "=" * 78)
    print("THEME 3: WHY DO RACES UPSET? (1st vs 3rd, Market-Priced vs Surprise!)")
    print("=" * 78)
    feat_cols = [
        ("pre_b1_nat_win", "1号艇 全国勝率"),
        ("b1_nat_gap", "1号艇-他最高 勝率差"),
        ("b1_vs_mean_nat", "1号艇-他平均 勝率差"),
        ("pre_b1_rc_win", "1号艇 1コース勝率"),
        ("pre_b1_rc_l_sashi", "1号艇 差され率"),
        ("pre_b1_rc_l_makuri", "1号艇 まくられ率"),
        ("pre_b1_rc_st", "1号艇 1コース平均ST"),
        ("pre_race_natwin_std", "6艇 勝率バラつき(std)"),
        ("other_natwin_std", "2-6号艇 勝率バラつき(std)"),
        ("other_natwin_spread", "2-6号艇 勝率レンジ"),
        ("pre_race_a1", "A1選手数"),
        ("other_a1", "2-6号艇 A1数"),
        ("pre_max_other_natwin", "外枠 最高勝率"),
        ("motor_2_std", "6艇 モーター2連率std"),
        ("other_motor_std", "2-6号艇 モーター2連率std"),
        ("b1_motor_2", "1号艇 モーター2連率"),
        ("b1_motor_res", "1号艇 モーター実績"),
        ("ex_spread", "展示タイム レンジ"),
        ("ex_std", "展示タイム std"),
        ("other_ex_std", "2-6号艇 展示タイムstd"),
        ("b1_ex_din", "1号艇 展示タイム差(vs内外)"),
        ("exl_st_std", "展示ST std"),
        ("exl_st_spread", "展示ST レンジ"),
        ("b1_exl_st", "1号艇 展示ST"),
        ("n_exl_fly", "展示F艇数"),
        ("n_pre_fly", "F持ち艇数"),
        ("pre_race_maefuke", "前付け候補あり"),
        ("n_course_diff", "展示進入変化 艇数"),
        ("b1_exl_course_diff", "1号艇 進入変化"),
        ("ex_wind_eff", "風速(展示優先)"),
        ("ex_wave_eff", "波高(展示優先)"),
        ("max_tilt", "最大チルト"),
        ("age_std", "年齢std"),
        ("r_ststd_mean", "6艇 ST安定度平均(std)"),
        ("rno", "レース番号"),
        ("meet_day", "開催日目"),
        ("is_high_grade_race", "準優・優勝戦フラグ"),
    ]
    # 予想外（市場織り込み後）の荒れ残差: 実際のLL - 期待エントロピー
    df["surp_1"] = df["mkt_ll_1"] - df["H_1"]
    df["surp_2"] = df["mkt_ll_2_g1"] - df["H_2_g1"]
    df["surp_3"] = df["mkt_ll_3_g12"] - df["H_3_g12"]
    df["surp_all"] = df["mkt_ll_all"] - df["H_all"]

    h1_mask = df["half"] == "H1(25-07~26-03)"
    h2_mask = df["half"] == "H2(26-04~26-12)"

    corr_rows = []
    for col, jp in feat_cols:
        if col not in df.columns:
            continue
        s = pd.to_numeric(df[col], errors="coerce")
        if s.notna().sum() < 1000 or s.std() == 0:
            continue
        r_H1 = s.corr(df["H_1"])
        r_H3 = s.corr(df["H_3_g12"])
        r_H23 = s.corr(df["H_23_g1"])
        r_surp1 = s.corr(df["surp_1"])
        r_surp3 = s.corr(df["surp_3"])
        r_surp1_h1 = s[h1_mask].corr(df.loc[h1_mask, "surp_1"])
        r_surp1_h2 = s[h2_mask].corr(df.loc[h2_mask, "surp_1"])
        r_surp3_h1 = s[h1_mask].corr(df.loc[h1_mask, "surp_3"])
        r_surp3_h2 = s[h2_mask].corr(df.loc[h2_mask, "surp_3"])
        # 1着が堅いレース内での3着荒れ
        corr_rows.append({
            "col": col,
            "name": jp,
            "r_H1(市場1着難)": r_H1,
            "r_H3(市場3着難)": r_H3,
            "r_H23(市場ヒモ難)": r_H23,
            "r_surp1(1着予想外)": r_surp1,
            "r_surp1_H1": r_surp1_h1,
            "r_surp1_H2": r_surp1_h2,
            "r_surp3(3着予想外)": r_surp3,
            "r_surp3_H1": r_surp3_h1,
            "r_surp3_H2": r_surp3_h2,
        })
    cdf = pd.DataFrame(corr_rows)
    print("\n--- 3A. Top Drivers of Market-Priced 1st-Place Uncertainty (|r_H1|) ---")
    print(cdf.reindex(cdf["r_H1(市場1着難)"].abs().sort_values(ascending=False).index).head(15)[
        ["name", "r_H1(市場1着難)", "r_H3(市場3着難)", "r_H23(市場ヒモ難)"]
    ].round(4).to_string(index=False))

    print("\n--- 3B. Top Drivers of Market-Priced 3rd-Place Uncertainty (|r_H3|) ---")
    print(cdf.reindex(cdf["r_H3(市場3着難)"].abs().sort_values(ascending=False).index).head(15)[
        ["name", "r_H3(市場3着難)", "r_H23(市場ヒモ難)", "r_H1(市場1着難)"]
    ].round(4).to_string(index=False))

    print("\n--- 3C. SURPRISE UPSETS (Beyond Market Odds!) - 1st Place (surp_1 = LL1 - H1) ---")
    print(cdf.reindex(cdf["r_surp1(1着予想外)"].abs().sort_values(ascending=False).index).head(15)[
        ["name", "r_surp1(1着予想外)", "r_surp1_H1", "r_surp1_H2"]
    ].round(4).to_string(index=False))

    print("\n--- 3D. SURPRISE UPSETS (Beyond Market Odds!) - 3rd Place (surp_3 = LL3|12 - H3|12) ---")
    print(cdf.reindex(cdf["r_surp3(3着予想外)"].abs().sort_values(ascending=False).index).head(15)[
        ["name", "r_surp3(3着予想外)", "r_surp3_H1", "r_surp3_H2"]
    ].round(4).to_string(index=False))

    # B型(1着堅×ヒモ荒れ) vs A型(全体堅実) の特徴量差！
    print("\n--- 3E. What Separates B(1着堅×ヒモ荒れ) from A(全体堅実)? ---")
    dfA = df[df["struct4"] == "A.全体堅実(1着堅×ヒモ絞)"]
    dfB = df[df["struct4"] == "B.1着堅×ヒモ荒れ"]
    dfC = df[df["struct4"] == "C.1着混戦×ヒモ絞"]
    dfD = df[df["struct4"] == "D.全体混戦(1着荒×ヒモ荒)"]
    diff_rows = []
    for col, jp in feat_cols:
        if col not in df.columns:
            continue
        sa = pd.to_numeric(dfA[col], errors="coerce").dropna()
        sb = pd.to_numeric(dfB[col], errors="coerce").dropna()
        sc = pd.to_numeric(dfC[col], errors="coerce").dropna()
        sd = pd.to_numeric(dfD[col], errors="coerce").dropna()
        if len(sa) < 100 or len(sb) < 100:
            continue
        pooled_std = math.sqrt(0.5 * (sa.var() + sb.var()))
        d_ba = (sb.mean() - sa.mean()) / pooled_std if pooled_std > 0 else 0.0
        pooled_cd = math.sqrt(0.5 * (sc.var() + sd.var()))
        d_dc = (sd.mean() - sc.mean()) / pooled_cd if pooled_cd > 0 else 0.0
        diff_rows.append({
            "name": jp,
            "A_mean": sa.mean(),
            "B_mean": sb.mean(),
            "d(B-A)": d_ba,
            "C_mean": sc.mean(),
            "D_mean": sd.mean(),
            "d(D-C)": d_dc,
        })
    ddf = pd.DataFrame(diff_rows)
    print(ddf.reindex(ddf["d(B-A)"].abs().sort_values(ascending=False).index).head(18).round(3).to_string(index=False))

    # 強い風・波・進入変化の具体数値（再現性のある実測ルール化用）
    print("\n--- 3F. Concrete Conditions Effect (Wind, Wave, Course Diff, Fly, B1 Win Rate) ---")
    def show_bin(col, bins, labels, title):
        tmp = df.copy()
        tmp["bin"] = pd.cut(pd.to_numeric(tmp[col], errors="coerce"), bins=bins, labels=labels, right=False)
        res = tmp.groupby("bin", observed=True).agg(
            n=("win_amt", "size"),
            b1_win=("b1_won", lambda s: s.mean() * 100),
            H_1=("H_1", "mean"),
            surp_1=("surp_1", "mean"),
            b3_upset=("act_b3_upset", lambda s: s.mean() * 100),
            H_3=("H_3_g12", "mean"),
            surp_3=("surp_3", "mean"),
            manfune=("win_amt", lambda s: (s >= 10000).mean() * 100),
        )
        print(f"\n[{title}]")
        print(res.round(3).to_string())

    show_bin("ex_wind_eff", [-1, 2, 4, 6, 99], ["0-1m", "2-3m", "4-5m", "6m+"], "風速 (ex_wind優先)")
    show_bin("ex_wave_eff", [-1, 2, 5, 10, 999], ["0-1cm", "2-4cm", "5-9cm", "10cm+"], "波高 (ex_wave優先)")
    show_bin("n_course_diff", [0, 1, 2, 99], ["枠なり(0)", "1艇変化", "2艇以上変化"], "展示進入変化 艇数")
    show_bin("n_exl_fly", [0, 1, 2, 99], ["なし(0)", "1艇F", "2艇以上F"], "展示F艇数")
    show_bin("pre_race_a1", [0, 1, 2, 3, 99], ["A1=0", "A1=1", "A1=2", "A1=3+"], "A1選手数")
    show_bin("other_natwin_std", [0, 0.5, 0.9, 1.3, 99], ["<0.5(外拮抗)", "0.5-0.9", "0.9-1.3", "1.3+(外差大)"], "2-6号艇 勝率バラつき")

    # ============================================================
    # テーマ4: 既存モデルとの相性（6モデル × 4構造タイプ & オッズ比帯）
    # ============================================================
    print("\n" + "=" * 78)
    print("THEME 4: EXISTING MODELS COMPATIBILITY (Model LL - Market LL)")
    print("=" * 78)
    models = ["pre", "ex", "exnw", "pl", "ens", "ensnw"]
    key_df = df[["date", "venue", "rno"]].copy()
    key_df["date"] = pd.to_datetime(key_df["date"])
    key_idx = pd.MultiIndex.from_frame(key_df[["date", "venue", "rno"]])
    win_idx_arr = df["win_idx"].to_numpy()

    model_summary = []
    model_by_struct = defaultdict(dict)
    model_by_ratio = defaultdict(dict)
    model_by_place = []

    for mname in models:
        mdir = PRED_DIR / mname
        if not mdir.is_dir():
            continue
        km, Pm, _ = load_preds(str(PRED_DIR), mname)
        km["venue"] = km["venue"].astype(str).str.zfill(2)
        km["rno"] = km["rno"].astype(int)
        km_idx = pd.MultiIndex.from_frame(km[["date", "venue", "rno"]])
        pos = km_idx.get_indexer(key_idx)
        ok = pos >= 0
        matched = int(ok.sum())
        if matched < 1000:
            continue
        P_sub = Pm[pos[ok]]
        ai_sub = win_idx_arr[ok]
        cll = chain_logloss(P_sub, ai_sub)

        mkt_sub = df.loc[ok]
        d_all = (cll["ll_all"] - mkt_sub["mkt_ll_all"].to_numpy()).mean()
        d_1 = (cll["ll_1"] - mkt_sub["mkt_ll_1"].to_numpy()).mean()
        d_2 = (cll["ll_2_g1"] - mkt_sub["mkt_ll_2_g1"].to_numpy()).mean()
        d_3 = (cll["ll_3_g12"] - mkt_sub["mkt_ll_3_g12"].to_numpy()).mean()
        # 前半/後半
        h1_ok = (mkt_sub["half"] == "H1(25-07~26-03)").to_numpy()
        h2_ok = ~h1_ok
        d_all_h1 = (cll["ll_all"][h1_ok] - mkt_sub["mkt_ll_all"].to_numpy()[h1_ok]).mean()
        d_all_h2 = (cll["ll_all"][h2_ok] - mkt_sub["mkt_ll_all"].to_numpy()[h2_ok]).mean()

        model_by_place.append({
            "model": mname,
            "n": matched,
            "LL_all": cll["ll_all"].mean(),
            "dLL_all": d_all,
            "dLL_H1": d_all_h1,
            "dLL_H2": d_all_h2,
            "dLL_1st": d_1,
            "dLL_2nd|1": d_2,
            "dLL_3rd|12": d_3,
        })

        # 4構造タイプ別 ΔLL (全体 & 1着 & 3着)
        tmp = mkt_sub[["struct4", "ratio_grp", "mkt_ll_all", "mkt_ll_1", "mkt_ll_3_g12"]].copy()
        tmp["d_all"] = cll["ll_all"] - tmp["mkt_ll_all"].to_numpy()
        tmp["d_1"] = cll["ll_1"] - tmp["mkt_ll_1"].to_numpy()
        tmp["d_3"] = cll["ll_3_g12"] - tmp["mkt_ll_3_g12"].to_numpy()
        for st, g in tmp.groupby("struct4"):
            model_by_struct[st][f"{mname}_all"] = g["d_all"].mean()
            model_by_struct[st][f"{mname}_1st"] = g["d_1"].mean()
            model_by_struct[st][f"{mname}_3rd"] = g["d_3"].mean()
        for rg, g in tmp.groupby("ratio_grp", observed=True):
            model_by_ratio[str(rg)][f"{mname}_all"] = g["d_all"].mean()

    print("\n--- 4A. Overall Model vs Market ΔLL (Negative = Beats Market!) ---")
    mp_df = pd.DataFrame(model_by_place)
    print(f"   (Market baseline: LL_all={df['mkt_ll_all'].mean():.4f}, LL_1={df['mkt_ll_1'].mean():.4f}, LL_2|1={df['mkt_ll_2_g1'].mean():.4f}, LL_3|12={df['mkt_ll_3_g12'].mean():.4f})")
    print(mp_df.round(4).to_string(index=False))

    print("\n--- 4B. ΔLL_all (Model - Market) by 4 Structure Types ---")
    st_all = pd.DataFrame({st: {m: v for m, v in d.items() if m.endswith("_all")} for st, d in model_by_struct.items()}).T
    st_all.columns = [c.replace("_all", "") for c in st_all.columns]
    print(st_all.sort_index().round(4).to_string())

    print("\n--- 4C. ΔLL_1st (1着) by 4 Structure Types ---")
    st_1 = pd.DataFrame({st: {m: v for m, v in d.items() if m.endswith("_1st")} for st, d in model_by_struct.items()}).T
    st_1.columns = [c.replace("_1st", "") for c in st_1.columns]
    print(st_1.sort_index().round(4).to_string())

    print("\n--- 4D. ΔLL_3rd|12 (3着) by 4 Structure Types ---")
    st_3 = pd.DataFrame({st: {m: v for m, v in d.items() if m.endswith("_3rd")} for st, d in model_by_struct.items()}).T
    st_3.columns = [c.replace("_3rd", "") for c in st_3.columns]
    print(st_3.sort_index().round(4).to_string())

    print("\n--- 4E. ΔLL_all (Model - Market) by Odds Ratio Band ---")
    rt_all = pd.DataFrame(model_by_ratio).T
    rt_all.columns = [c.replace("_all", "") for c in rt_all.columns]
    print(rt_all.round(4).to_string())

    # Save structured summary JSON for reference
    out = {
        "n_races": len(df),
        "venues": sorted(df["venue_name"].unique().tolist()),
        "date_min": df["date"].min(),
        "date_max": df["date"].max(),
        "mkt_baseline": {
            "ll_all": float(df["mkt_ll_all"].mean()),
            "ll_1": float(df["mkt_ll_1"].mean()),
            "ll_2_g1": float(df["mkt_ll_2_g1"].mean()),
            "ll_3_g12": float(df["mkt_ll_3_g12"].mean()),
        },
        "models_overall": mp_df.to_dict(orient="records"),
    }
    OUT_JSON.parent.mkdir(parents=True, exist_ok=True)
    OUT_JSON.write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\nDONE. Saved summary JSON to {OUT_JSON}")


if __name__ == "__main__":
    main()
