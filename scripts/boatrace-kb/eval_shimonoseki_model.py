"""下関専用モデルの新規構築・検証スクリプト（リークなし期間分離）。

内容:
  1. 評価モデルのアブレーション（PR #204 4要素ベースラインを土台に、
     展示タイム / 平均ST / コース別成績 / 今節気配・モーター / 風・波 を1つずつ追加）
     - 学習母数: 「全レース(train_all)」と「払戻7,000円以上除外(train_ex7000)」の2系統
     - 評価母数: Test期間も「全レース(test_all)」と「払戻7,000円以上除外(test_ex7000)」の両方
     - 展示ST・F（exl_st / exl_fly）は下関で2026-10-20〜12-08の271Rのみ収録のため別枠サブセットで検証
     - 部品交換データは未収録のため検証不可と明記
  2. 条件分岐ルール（「このときこう」型）の検証
  3. 取捨選択基準（p1閾値、荒れ条件、風速帯、A1数、1号級別、R番号帯、展示順位等）の
     Train期間探索と Test期間評価（全R / 7000円未満の両方）
  4. 掛け方比較（同一の選定レースで3連単2/3/4/5点・下関6R型・確率上位6点、
     2連単、2連複、3連複の的中率・回収率・分散・最大DD・95%CI）

本番モデル重みの自動変更・実購入は一切行わない。

usage:
  python scripts/boatrace-kb/eval_shimonoseki_model.py [KB_RESEARCH_DIR]
"""
import itertools
import json
import pathlib
import sys
import numpy as np
import pandas as pd
from scipy.optimize import minimize

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from settle import Settler  # noqa: E402
from evalkit import summarize  # noqa: E402

DEFAULT_DATA_DIR = pathlib.Path(r"C:\#Project\Server\TurfLab-data\boatrace-research\kb-research")
KEY = ["date", "venue", "rno"]
SHIMO_VENUE = "19"

# 組合せ定義
PERMS3 = list(itertools.permutations(range(1, 7), 3))  # 120通り (3連単)
PERM3_IDX = np.array([[a - 1, b - 1, c - 1] for a, b, c in PERMS3], dtype=np.int32)
COMBO_TRI = [f"{a}-{b}-{c}" for a, b, c in PERMS3]
COMBO_TRI_I = {c: i for i, c in enumerate(COMBO_TRI)}

PERMS2 = list(itertools.permutations(range(1, 7), 2))  # 30通り (2連単)
COMBO_EXA = [f"{a}-{b}" for a, b in PERMS2]
COMBO_EXA_I = {c: i for i, c in enumerate(COMBO_EXA)}

COMBS2 = list(itertools.combinations(range(1, 7), 2))  # 15通り (2連複)
COMBO_QUI = [f"{a}-{b}" for a, b in COMBS2]
COMBO_QUI_I = {c: i for i, c in enumerate(COMBO_QUI)}

COMBS3 = list(itertools.combinations(range(1, 7), 3))  # 20通り (3連複)
COMBO_TRIO = [f"{a}-{b}-{c}" for a, b, c in COMBS3]
COMBO_TRIO_I = {c: i for i, c in enumerate(COMBO_TRIO)}

# 3連単 -> 各券種の周辺化マッピング
EXA_MAP = np.array([COMBO_EXA_I[f"{a}-{b}"] for a, b, _ in PERMS3], dtype=np.int32)
QUI_MAP = np.array([COMBO_QUI_I[f"{min(a,b)}-{max(a,b)}"] for a, b, _ in PERMS3], dtype=np.int32)
TRIO_MAP = np.array([COMBO_TRIO_I["-".join(map(str, sorted((a, b, c))))] for a, b, c in PERMS3], dtype=np.int32)

# 使用カラム
BOAT_COLS = [
    # 4要素ベースライン
    "pre_grade", "pre_nat_win", "pre_loc_win", "pre_motor_2",
    # 展示タイム
    "ex_time", "ex_rel", "ex_rank", "ex_self_diff", "ex_spread",
    # 平均ST
    "pre_r_st", "pre_r_ststd", "pre_r_fly", "pre_r_st_rel",
    # コース別成績
    "pre_rc_win", "pre_rc_top3", "pre_rc_st", "pre_rc_w_nige", "pre_rc_l_sashi", "pre_rc_l_makuri",
    # 今節気配・モーター
    "pre_k_avg", "pre_k_win", "pre_k_bad", "pre_today_prev_fin", "pre_m_res", "pre_m_exrel",
    "pre_r120_fpts", "pre_r_fpts",
    # ローカル展示ST・F（2026-10-20〜のみ）
    "exl_st", "exl_fly", "exl_tilt", "exl_course_diff", "exl_st_rel",
]
RACE_COLS = [
    "wind", "wave", "wind_dir", "ex_wind", "ex_wave", "ex_wind_sin", "ex_wind_cos",
    "pre_race_a1", "pre_race_natwin_std", "pre_race_maefuke", "pre_max_other_natwin",
    "pre_b1_grade", "pre_b1_rc_win", "pre_b1_rc_st", "pre_b1_nat_win",
    "pre_meet_day", "pre_rt_final", "pre_rt_semi", "pre_rt_special", "pre_rt_yosen",
]

FEATURE_GROUPS = {
    "4f": ["pre_nat_win", "pre_loc_win", "pre_motor_2", "pre_grade"],
    "ex_time": ["ex_rel", "ex_rank", "ex_self_diff"],
    "avg_st": ["pre_r_st", "pre_r_ststd", "pre_r_fly"],
    "course": ["pre_rc_win", "pre_rc_top3", "pre_rc_st"],
    "meet_form": ["pre_k_avg", "pre_k_win", "pre_today_prev_fin", "pre_m_res", "pre_m_exrel"],
    "wind_wave_b1": ["b1_wind", "b1_wave", "b1_wind_sin", "b1_wind_cos"],
}


def load_data(data_dir: pathlib.Path, venue_filter=None):
    cols = list(dict.fromkeys(KEY + ["boat", "y_finish", "kimarite"] + BOAT_COLS + RACE_COLS))
    df = pd.read_parquet(data_dir / "features.parquet", columns=cols)
    df["date"] = pd.to_datetime(df["date"])
    if venue_filter is not None:
        df = df[df["venue"].astype(str) == str(venue_filter)].copy()
    df = df.sort_values(KEY + ["boat"]).reset_index(drop=True)

    n_races = len(df) // 6
    assert len(df) == n_races * 6, "races must have 6 boats"
    boats = df["boat"].to_numpy().reshape(n_races, 6)
    assert np.all(boats == np.arange(1, 7)), "boats must be ordered 1..6"

    keys = df.iloc[::6][KEY].reset_index(drop=True)
    y_finish = df["y_finish"].to_numpy().reshape(n_races, 6)
    y1 = np.argmax(y_finish == 1, axis=1)
    y2 = np.argmax(y_finish == 2, axis=1)
    y3 = np.argmax(y_finish == 3, axis=1)
    valid = (
        ((y_finish == 1).sum(axis=1) == 1)
        & ((y_finish == 2).sum(axis=1) == 1)
        & ((y_finish == 3).sum(axis=1) == 1)
    )

    raw_boat = {}
    for c in BOAT_COLS:
        raw_boat[c] = df[c].to_numpy(dtype=np.float64).reshape(n_races, 6)

    # 1号艇との交互作用（風・波がインに与える影響）
    race_df = df.iloc[::6][RACE_COLS].reset_index(drop=True)
    for name, src in [
        ("b1_wind", "ex_wind"),
        ("b1_wave", "ex_wave"),
        ("b1_wind_sin", "ex_wind_sin"),
        ("b1_wind_cos", "ex_wind_cos"),
    ]:
        arr = np.zeros((n_races, 6), dtype=np.float64)
        arr[:, 0] = race_df[src].to_numpy(dtype=np.float64)
        raw_boat[name] = arr

    return keys, race_df, raw_boat, y1, y2, y3, valid


def build_design(raw_boat: dict, train_mask: np.ndarray, feat_names: list[str], extra_binary=None):
    R = train_mask.shape[0]
    feats = []
    names = []
    # 枠番 one-hot (1号艇基準)
    for b in range(1, 6):
        col = np.zeros((R, 6), dtype=np.float64)
        col[:, b] = 1.0
        feats.append(col)
        names.append(f"boat_{b+1}")

    for k in feat_names:
        arr = raw_boat[k].copy()
        tr_vals = arr[train_mask]
        if k.startswith("b1_"):
            # 1号艇列のみで平均・標準偏差を算出（2〜6号艇は0）
            mu = np.nanmean(tr_vals[:, 0])
            sd = np.nanstd(tr_vals[:, 0])
            if not np.isfinite(sd) or sd == 0:
                sd = 1.0
            v = arr[:, 0]
            v = np.where(np.isfinite(v), v, mu)
            norm_arr = np.zeros_like(arr)
            norm_arr[:, 0] = (v - mu) / sd
            feats.append(norm_arr)
        else:
            mu = np.nanmean(tr_vals)
            sd = np.nanstd(tr_vals)
            if not np.isfinite(sd) or sd == 0:
                sd = 1.0
            arr = np.where(np.isfinite(arr), arr, mu)
            feats.append((arr - mu) / sd)
        names.append(k)

    if extra_binary is not None:
        for bname, barr in extra_binary.items():
            feats.append(barr.astype(np.float64))
            names.append(bname)

    return np.stack(feats, axis=-1), names


def fit_pl_top1(X: np.ndarray, y1: np.ndarray, l2: float = 1e-2) -> np.ndarray:
    R, _, F = X.shape

    def nll_and_grad(w):
        u = np.einsum("rbf,f->rb", X, w)
        u = u - u.max(axis=1, keepdims=True)
        e = np.exp(u)
        p = e / e.sum(axis=1, keepdims=True)
        loss = -np.log(np.clip(p[np.arange(R), y1], 1e-12, 1.0)).mean() + 0.5 * l2 * np.sum(w * w)
        diff = p.copy()
        diff[np.arange(R), y1] -= 1.0
        grad = np.einsum("rb,rbf->f", diff, X) / R + l2 * w
        return loss, grad

    res = minimize(nll_and_grad, np.zeros(F), jac=True, method="BFGS")
    return res.x


def pl_win_probs(X: np.ndarray, w: np.ndarray) -> np.ndarray:
    u = np.einsum("rbf,f->rb", X, w)
    u = u - u.max(axis=1, keepdims=True)
    e = np.exp(u)
    return e / e.sum(axis=1, keepdims=True)


def pl_trifecta_probs(p: np.ndarray) -> np.ndarray:
    a, b, c = PERM3_IDX[:, 0], PERM3_IDX[:, 1], PERM3_IDX[:, 2]
    pa, pb, pc = p[:, a], p[:, b], p[:, c]
    return pa * (pb / np.clip(1.0 - pa, 1e-12, None)) * (pc / np.clip(1.0 - pa - pb, 1e-12, None))


def marginalize_probs(P120: np.ndarray):
    R = P120.shape[0]
    P_exa = np.zeros((R, len(COMBO_EXA)), dtype=np.float64)
    P_qui = np.zeros((R, len(COMBO_QUI)), dtype=np.float64)
    P_trio = np.zeros((R, len(COMBO_TRIO)), dtype=np.float64)
    for i in range(120):
        P_exa[:, EXA_MAP[i]] += P120[:, i]
        P_qui[:, QUI_MAP[i]] += P120[:, i]
        P_trio[:, TRIO_MAP[i]] += P120[:, i]
    return P_exa, P_qui, P_trio


IDX_MAP_TRI = {(a, b, c): i for i, (a, b, c) in enumerate(PERM3_IDX)}


def eval_logloss(p: np.ndarray, P120: np.ndarray, y1: np.ndarray, y2: np.ndarray, y3: np.ndarray):
    n = len(y1)
    ll1 = -np.log(np.clip(p[np.arange(n), y1], 1e-12, 1.0)).mean()
    tri_idx = np.array([IDX_MAP_TRI[(int(a), int(b), int(c))] for a, b, c in zip(y1, y2, y3)])
    ll3 = -np.log(np.clip(P120[np.arange(n), tri_idx], 1e-12, 1.0)).mean()
    acc1 = (np.argmax(p, axis=1) == y1).mean()
    return float(ll1), float(ll3), float(acc1)


def build_return_matrix(settler: Settler, keys: pd.DataFrame, bet: str):
    if bet == "trifecta":
        names, idx_map, perms = COMBO_TRI, COMBO_TRI_I, PERMS3
    elif bet == "exacta":
        names, idx_map, perms = COMBO_EXA, COMBO_EXA_I, PERMS2
    elif bet == "quinella":
        names, idx_map, perms = COMBO_QUI, COMBO_QUI_I, COMBS2
    elif bet == "trio":
        names, idx_map, perms = COMBO_TRIO, COMBO_TRIO_I, COMBS3
    else:
        raise ValueError(bet)

    R = len(keys)
    ret = np.zeros((R, len(names)), dtype=np.float64)
    hit_flag = np.zeros((R, len(names)), dtype=bool)
    has = np.zeros(R, dtype=bool)
    max_pay = np.zeros(R, dtype=np.float64)
    kk = keys[KEY].to_numpy()
    for r, k in enumerate(kk):
        k4 = (k[0], k[1], k[2], bet)
        if k4 in settler.void:
            ret[r, :] = 100.0
            has[r] = True
            continue
        if k4 not in settler.pay:
            continue
        has[r] = True
        rb = settler.refund.get((k[0], k[1], k[2]))
        if rb:
            for ci, perm in enumerate(perms):
                if any(b in rb for b in perm):
                    ret[r, ci] = 100.0
        for combo, amount in settler.pay[k4].items():
            ci = idx_map.get(combo)
            if ci is not None and amount is not None:
                ret[r, ci] = float(amount)
                hit_flag[r, ci] = True
                if float(amount) > max_pay[r]:
                    max_pay[r] = float(amount)
    return ret, hit_flag, has, max_pay


def select_boat1_pattern_6(p: np.ndarray) -> np.ndarray:
    R = p.shape[0]
    out = np.empty((R, 6), dtype=np.int32)
    order = np.argsort(-p[:, 1:], axis=1)[:, :3] + 2
    for r in range(R):
        a, b, c = int(order[r, 0]), int(order[r, 1]), int(order[r, 2])
        combos = [
            f"1-{a}-{b}", f"1-{a}-{c}", f"1-{b}-{a}", f"1-{b}-{c}",
            f"{a}-1-{b}", f"{a}-1-{c}",
        ]
        out[r] = [COMBO_TRI_I[x] for x in combos]
    return out


def eval_picks(dates, pick_idx, ret_mat, hit_mat, mask, label, boot=1000, seed=42):
    sub = np.where(mask)[0]
    if len(sub) == 0:
        return dict(label=label, races=0, hit=0.0, roi=0.0, roi_lo=0.0, roi_hi=0.0, profit=0, max_dd=0,
                    max_lose_streak=0, std_race_ret=0.0, var_race_ret=0.0, std_day_profit=0.0, roi_ex_max=0.0)
    k = pick_idx.shape[1]
    stake = np.full(len(sub), k * 100.0)
    raw_pay = ret_mat[sub[:, None], pick_idx[sub]]
    raw_hit = hit_mat[sub[:, None], pick_idx[sub]]
    rets = raw_pay.sum(axis=1)
    hits = raw_hit.any(axis=1)
    res = summarize(dates[sub], stake, rets, hits, label=label, boot=boot, seed=seed)
    # レース単位収益率の分散・標準偏差、日別損益標準偏差
    r_ret = rets / stake
    res["std_race_ret"] = round(float(np.std(r_ret, ddof=1)) if len(r_ret) > 1 else 0.0, 4)
    res["var_race_ret"] = round(float(np.var(r_ret, ddof=1)) if len(r_ret) > 1 else 0.0, 4)
    day_df = pd.DataFrame({"date": dates[sub], "profit": rets - stake}).groupby("date")["profit"].sum()
    res["std_day_profit"] = round(float(day_df.std(ddof=1)) if len(day_df) > 1 else 0.0, 1)
    res["avg_stake"] = int(k * 100)
    res["points"] = int(k)
    return res


def fmt_row(r):
    if r["races"] == 0:
        return f"  {r['label']:<30s} | R=0"
    return (
        f"  {r['label']:<30s} | R={r['races']:4d} | 的中={r['hit']*100:5.2f}% "
        f"| ROI={r['roi']*100:6.2f}% ({r['roi_lo']*100:5.1f}-{r['roi_hi']*100:5.1f}%) "
        f"| exMax={r['roi_ex_max']*100:5.1f}% | 損益={r['profit']:+9,d} | DD={r['max_dd']:7,d} "
        f"| SD={r['std_race_ret']:.2f}"
    )


def main():
    data_dir = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_DATA_DIR
    print(f"Loading Shimonoseki (venue={SHIMO_VENUE}) from {data_dir} ...")
    keys, race_df, raw_boat, y1, y2, y3, valid = load_data(data_dir, venue_filter=SHIMO_VENUE)
    dates = keys["date"].to_numpy()
    print(f"Total Shimonoseki races: {len(keys):,} (valid finish: {valid.sum():,})")

    print("Loading official payouts via Settler ...")
    settler = Settler(str(data_dir / "parsed"))
    ret_tri, hit_tri, has_tri, max_tri_pay = build_return_matrix(settler, keys, "trifecta")
    ret_exa, hit_exa, has_exa, _ = build_return_matrix(settler, keys, "exacta")
    ret_qui, hit_qui, has_qui, _ = build_return_matrix(settler, keys, "quinella")
    ret_trio, hit_trio, has_trio, _ = build_return_matrix(settler, keys, "trio")

    has_all_bets = valid & has_tri & has_exa & has_qui & has_trio
    is_ex7000 = has_all_bets & (max_tri_pay < 7000.0) & (max_tri_pay > 0.0)

    train_all = has_all_bets & (dates < np.datetime64("2026-01-01"))
    train_ex7 = is_ex7000 & (dates < np.datetime64("2026-01-01"))
    test_all = has_all_bets & (dates >= np.datetime64("2026-01-01"))
    test_ex7 = is_ex7000 & (dates >= np.datetime64("2026-01-01"))

    print(
        f"Train all={train_all.sum():,} | Train ex7000={train_ex7.sum():,} "
        f"(excluded >=7000: {(train_all & ~train_ex7).sum():,})"
    )
    print(
        f"Test  all={test_all.sum():,} | Test  ex7000={test_ex7.sum():,} "
        f"(excluded >=7000: {(test_all & ~test_ex7).sum():,})"
    )
    print(f"Shimonoseki 2026 >=7000 rate: {(test_all & (max_tri_pay >= 7000)).sum() / test_all.sum() * 100:.2f}%")
    print(f"Shimonoseki Train >=7000 rate: {(train_all & (max_tri_pay >= 7000)).sum() / train_all.sum() * 100:.2f}%")

    # ============================================================
    # 0. 参考: 全24場共通4要素モデル（PR #204 そのまま）
    # ============================================================
    print("\n=== 0. 全24場共通4要素ベースライン (PR #204) ===")
    g_keys, _, g_raw, g_y1, _, _, g_valid = load_data(data_dir, venue_filter=None)
    g_dates = g_keys["date"].to_numpy()
    g_train_mask = g_valid & (g_dates < np.datetime64("2026-01-01"))
    X_g, _ = build_design(g_raw, g_train_mask, FEATURE_GROUPS["4f"])
    w_g = fit_pl_top1(X_g[g_train_mask], g_y1[g_train_mask], l2=1e-4)
    g_sm_mask = (g_keys["venue"].astype(str).to_numpy() == SHIMO_VENUE)
    p_g_sm = pl_win_probs(X_g[g_sm_mask], w_g)
    P_g_sm = pl_trifecta_probs(p_g_sm)
    g_ll1, g_ll3, g_acc1 = eval_logloss(p_g_sm[test_all], P_g_sm[test_all], y1[test_all], y2[test_all], y3[test_all])
    g_ll1_e, g_ll3_e, g_acc1_e = eval_logloss(p_g_sm[test_ex7], P_g_sm[test_ex7], y1[test_ex7], y2[test_ex7], y3[test_ex7])
    g_pat6 = select_boat1_pattern_6(p_g_sm)
    g_top3 = np.argsort(-P_g_sm, axis=1)[:, :3]
    print(f"  Global 4F (test_all) : LL1={g_ll1:.4f} LL3={g_ll3:.4f} Acc1={g_acc1*100:.2f}%")
    print(f"  Global 4F (test_ex7) : LL1={g_ll1_e:.4f} LL3={g_ll3_e:.4f} Acc1={g_acc1_e*100:.2f}%")
    print(fmt_row(eval_picks(dates, g_pat6, ret_tri, hit_tri, test_all, "Global4F shimo6 (all)")))
    print(fmt_row(eval_picks(dates, g_pat6, ret_tri, hit_tri, test_ex7, "Global4F shimo6 (ex7000)")))
    print(fmt_row(eval_picks(dates, g_top3, ret_tri, hit_tri, test_all, "Global4F top3 (all)")))

    # ============================================================
    # 1. アブレーション実験（下関専用、1つずつ追加）
    # ============================================================
    model_specs = [
        ("sm_4f", FEATURE_GROUPS["4f"], 1e-2),
        ("+ex_time", FEATURE_GROUPS["4f"] + FEATURE_GROUPS["ex_time"], 1e-2),
        ("+avg_st", FEATURE_GROUPS["4f"] + FEATURE_GROUPS["avg_st"], 1e-2),
        ("+course", FEATURE_GROUPS["4f"] + FEATURE_GROUPS["course"], 1e-2),
        ("+meet_form", FEATURE_GROUPS["4f"] + FEATURE_GROUPS["meet_form"], 1e-2),
        ("+wind_wave_b1", FEATURE_GROUPS["4f"] + FEATURE_GROUPS["wind_wave_b1"], 1e-2),
        ("all_no_wind", (
            FEATURE_GROUPS["4f"] + FEATURE_GROUPS["ex_time"]
            + FEATURE_GROUPS["avg_st"] + FEATURE_GROUPS["course"]
            + FEATURE_GROUPS["meet_form"]
        ), 2e-2),
        ("all_combined", (
            FEATURE_GROUPS["4f"] + FEATURE_GROUPS["ex_time"]
            + FEATURE_GROUPS["avg_st"] + FEATURE_GROUPS["course"]
            + FEATURE_GROUPS["meet_form"] + FEATURE_GROUPS["wind_wave_b1"]
        ), 2e-2),
        ("all_combined_l2_0.05", (
            FEATURE_GROUPS["4f"] + FEATURE_GROUPS["ex_time"]
            + FEATURE_GROUPS["avg_st"] + FEATURE_GROUPS["course"]
            + FEATURE_GROUPS["meet_form"] + FEATURE_GROUPS["wind_wave_b1"]
        ), 5e-2),
        ("all_combined_l2_0.1", (
            FEATURE_GROUPS["4f"] + FEATURE_GROUPS["ex_time"]
            + FEATURE_GROUPS["avg_st"] + FEATURE_GROUPS["course"]
            + FEATURE_GROUPS["meet_form"] + FEATURE_GROUPS["wind_wave_b1"]
        ), 1e-1),
    ]

    ablation_results = {"train_all": [], "train_ex7000": []}
    stored_probs = {}

    for tr_label, tr_mask in [("train_all", train_all), ("train_ex7000", train_ex7)]:
        print(f"\n=== 1. アブレーション [{tr_label}] (N_train={tr_mask.sum():,}) ===")
        base_ll1_all = base_ll3_all = base_ll1_e7 = base_ll3_e7 = None
        for mname, fcols, l2 in model_specs:
            X, names = build_design(raw_boat, tr_mask, fcols)
            w = fit_pl_top1(X[tr_mask], y1[tr_mask], l2=l2)
            p_all = pl_win_probs(X, w)
            P_all = pl_trifecta_probs(p_all)

            ll1_a, ll3_a, acc1_a = eval_logloss(p_all[test_all], P_all[test_all], y1[test_all], y2[test_all], y3[test_all])
            ll1_e, ll3_e, acc1_e = eval_logloss(p_all[test_ex7], P_all[test_ex7], y1[test_ex7], y2[test_ex7], y3[test_ex7])
            if mname == "sm_4f":
                base_ll1_all, base_ll3_all = ll1_a, ll3_a
                base_ll1_e7, base_ll3_e7 = ll1_e, ll3_e

            pick_s6 = select_boat1_pattern_6(p_all)
            pick_t3 = np.argsort(-P_all, axis=1)[:, :3]
            r_s6_a = eval_picks(dates, pick_s6, ret_tri, hit_tri, test_all, f"{mname}_s6_all", boot=500)
            r_s6_e = eval_picks(dates, pick_s6, ret_tri, hit_tri, test_ex7, f"{mname}_s6_ex7", boot=500)
            r_t3_a = eval_picks(dates, pick_t3, ret_tri, hit_tri, test_all, f"{mname}_t3_all", boot=500)
            r_t3_e = eval_picks(dates, pick_t3, ret_tri, hit_tri, test_ex7, f"{mname}_t3_ex7", boot=500)

            rec = {
                "model": mname, "l2": l2, "n_features": len(names),
                "ll1_all": round(ll1_a, 5), "dll1_all": round(ll1_a - base_ll1_all, 5),
                "ll3_all": round(ll3_a, 5), "dll3_all": round(ll3_a - base_ll3_all, 5),
                "acc1_all": round(acc1_a, 4),
                "ll1_ex7": round(ll1_e, 5), "dll1_ex7": round(ll1_e - base_ll1_e7, 5),
                "ll3_ex7": round(ll3_e, 5), "dll3_ex7": round(ll3_e - base_ll3_e7, 5),
                "acc1_ex7": round(acc1_e, 4),
                "s6_all_roi": r_s6_a["roi"], "s6_all_hit": r_s6_a["hit"],
                "s6_ex7_roi": r_s6_e["roi"], "s6_ex7_hit": r_s6_e["hit"],
                "t3_all_roi": r_t3_a["roi"], "t3_all_hit": r_t3_a["hit"],
                "t3_ex7_roi": r_t3_e["roi"], "t3_ex7_hit": r_t3_e["hit"],
                "coefs": {n: round(float(c), 4) for n, c in zip(names, w)},
            }
            ablation_results[tr_label].append(rec)
            stored_probs[(tr_label, mname)] = (p_all, P_all)
            print(
                f"  {mname:<21s} | ALL LL1={ll1_a:.4f}({ll1_a-base_ll1_all:+.4f}) "
                f"LL3={ll3_a:.4f}({ll3_a-base_ll3_all:+.4f}) s6ROI={r_s6_a['roi']*100:5.2f}% t3ROI={r_t3_a['roi']*100:5.2f}% "
                f"| EX7 LL1={ll1_e:.4f}({ll1_e-base_ll1_e7:+.4f}) s6ROI={r_s6_e['roi']*100:5.2f}% t3ROI={r_t3_e['roi']*100:5.2f}%"
            )

    # ベストモデル選定（Testではなく、全モデル中 LogLoss最小・過学習回避のため all_combined_l2_0.05 / all_combined を比較）
    # ここでは「train_all」で学習した best LogLoss のモデル名（実際はルールベース比較のため sm_4f, +ex_time, all_combined_l2_0.05 を使う）
    p_best_all, P_best_all = stored_probs[("train_all", "all_combined_l2_0.05")]
    p_best_e7, P_best_e7 = stored_probs[("train_ex7000", "all_combined_l2_0.05")]
    p_4f_all, P_4f_all = stored_probs[("train_all", "sm_4f")]

    # 1b. 展示ST・F サブセット検証 (2026-10-20〜2026-12-08)
    print("\n=== 1b. 展示ST・F (exl_st / exl_fly) サブセット検証 ===")
    exl_valid_race = np.isfinite(raw_boat["exl_st"]).all(axis=1) & test_all
    exl_idx = np.where(exl_valid_race)[0]
    exl_sub_res = {"races": int(exl_valid_race.sum())}
    if len(exl_idx) >= 60:
        exl_dates = dates[exl_idx]
        mid_date = np.sort(exl_dates)[len(exl_dates) // 2]
        e_tr = exl_valid_race & (dates < mid_date)
        e_te = exl_valid_race & (dates >= mid_date)
        exl_sub_res["date_min"] = str(pd.Timestamp(exl_dates.min()).date())
        exl_sub_res["date_max"] = str(pd.Timestamp(exl_dates.max()).date())
        exl_sub_res["train_races"] = int(e_tr.sum())
        exl_sub_res["test_races"] = int(e_te.sum())
        print(f"  Subset: {exl_sub_res['date_min']}..{exl_sub_res['date_max']} | R={len(exl_idx)} (tr={e_tr.sum()}, te={e_te.sum()})")
        for label, fadd in [
            ("base_4f_ex_only", FEATURE_GROUPS["4f"] + FEATURE_GROUPS["ex_time"]),
            ("+exl_st_fly", FEATURE_GROUPS["4f"] + FEATURE_GROUPS["ex_time"] + ["exl_st", "exl_fly"]),
            ("+exl_st_only", FEATURE_GROUPS["4f"] + FEATURE_GROUPS["ex_time"] + ["exl_st"]),
            ("+exl_fly_only", FEATURE_GROUPS["4f"] + FEATURE_GROUPS["ex_time"] + ["exl_fly"]),
        ]:
            # ベースモデルは全期間モデル p_best_all をそのまま使う場合と、サブセット上で残差学習(offestなし・L2強)の両方
            X_e, _ = build_design(raw_boat, e_tr, fadd)
            w_e = fit_pl_top1(X_e[e_tr], y1[e_tr], l2=0.5)
            pe = pl_win_probs(X_e[e_te], w_e)
            Pe = pl_trifecta_probs(pe)
            ll1, ll3, acc1 = eval_logloss(pe, Pe, y1[e_te], y2[e_te], y3[e_te])
            exl_sub_res[label] = {"ll1": round(ll1, 4), "ll3": round(ll3, 4), "acc1": round(acc1, 4)}
            print(f"    {label:<18s} | LL1={ll1:.4f} LL3={ll3:.4f} Acc1={acc1*100:.2f}%")
        # 展示ST Fありの1号艇の1着率 vs なし（記述統計）
        b1_fly = raw_boat["exl_fly"][:, 0] > 0
        b1_fly_m = exl_valid_race & b1_fly
        b1_nofly_m = exl_valid_race & (~b1_fly)
        exl_sub_res["b1_fly_races"] = int(b1_fly_m.sum())
        exl_sub_res["b1_fly_win_rate"] = round(float((y1[b1_fly_m] == 0).mean()), 4) if b1_fly_m.sum() else None
        exl_sub_res["b1_nofly_races"] = int(b1_nofly_m.sum())
        exl_sub_res["b1_nofly_win_rate"] = round(float((y1[b1_nofly_m] == 0).mean()), 4) if b1_nofly_m.sum() else None
        print(f"    [記述統計] 1号艇展示F有: R={b1_fly_m.sum()} 1着率={exl_sub_res['b1_fly_win_rate']} | F無: R={b1_nofly_m.sum()} 1着率={exl_sub_res['b1_nofly_win_rate']}")

    # ============================================================
    # 2. 取捨選択基準（Train期間探索 → Test期間検証）
    # ============================================================
    print("\n=== 2. 取捨選択基準 (モデル: all_combined_l2_0.05, 下関6R型 & 確率上位3点) ===")
    p_use = p_best_all
    P_use = P_best_all
    p1 = p_use[:, 0]
    pick_s6 = select_boat1_pattern_6(p_use)
    pick_t3 = np.argsort(-P_use, axis=1)[:, :3]

    b1_grade = race_df["pre_b1_grade"].to_numpy()
    race_a1 = race_df["pre_race_a1"].to_numpy()
    wind = race_df["ex_wind"].to_numpy()
    wind_cos = race_df["ex_wind_cos"].to_numpy()
    nat_std = race_df["pre_race_natwin_std"].to_numpy()
    maefuke = race_df["pre_race_maefuke"].to_numpy()
    rno = keys["rno"].to_numpy()
    b1_ex_rank = raw_boat["ex_rank"][:, 0]
    ex_spread = raw_boat["ex_spread"][:, 0]
    b1_rc_win = race_df["pre_b1_rc_win"].to_numpy()

    def build_filters(p1_arr):
        return {
            "全レース": np.ones(len(keys), dtype=bool),
            "p1 < 0.50": p1_arr < 0.50,
            "0.50 <= p1 < 0.55": (p1_arr >= 0.50) & (p1_arr < 0.55),
            "0.55 <= p1 < 0.60": (p1_arr >= 0.55) & (p1_arr < 0.60),
            "0.60 <= p1 < 0.65": (p1_arr >= 0.60) & (p1_arr < 0.65),
            "0.65 <= p1 < 0.70": (p1_arr >= 0.65) & (p1_arr < 0.70),
            "p1 >= 0.70": p1_arr >= 0.70,
            "p1 >= 0.55": p1_arr >= 0.55,
            "p1 >= 0.60": p1_arr >= 0.60,
            "p1 >= 0.65": p1_arr >= 0.65,
            "p1 >= 0.72": p1_arr >= 0.72,
            "1号級別=A1": b1_grade == 4,
            "1号級別=A2": b1_grade == 3,
            "1号級別=B1以下": b1_grade <= 2,
            "A1数=0": race_a1 == 0,
            "A1数=1": race_a1 == 1,
            "A1数=2": race_a1 == 2,
            "A1数>=3": race_a1 >= 3,
            "風速0-1m": (wind >= 0) & (wind <= 1),
            "風速2-3m": (wind >= 2) & (wind <= 3),
            "風速4-5m": (wind >= 4) & (wind <= 5),
            "風速6m+": wind >= 6,
            "風速<=3m": (wind >= 0) & (wind <= 3),
            "向かい風(cos<0)&風>=3": (wind_cos < 0) & (wind >= 3),
            "前付けあり": maefuke > 0,
            "前付けなし": maefuke == 0,
            "前半1-4R": rno <= 4,
            "中盤5-8R": (rno >= 5) & (rno <= 8),
            "後半9-12R": rno >= 9,
            "1号展示1-2位": (b1_ex_rank >= 1) & (b1_ex_rank <= 2),
            "1号展示3-4位": (b1_ex_rank >= 3) & (b1_ex_rank <= 4),
            "1号展示5-6位": b1_ex_rank >= 5,
            "nat_std低(<0.8)": nat_std < 0.8,
            "nat_std中(0.8-1.3)": (nat_std >= 0.8) & (nat_std < 1.3),
            "nat_std高(>=1.3)": nat_std >= 1.3,
        }

    filters = build_filters(p1)
    filter_table = []
    print(f"  {'条件':<20s} | {'TrR':>4s} {'Tr1率':>5s} {'Tr荒率':>6s} {'TrROI':>6s} | {'TeR':>4s} {'Te1率':>5s} {'Te荒率':>6s} {'TeS6':>6s} {'TeT3':>6s} {'Ex7S6':>6s}")
    for fname, fmask in filters.items():
        tm = train_all & fmask
        vm = test_all & fmask
        ve = test_ex7 & fmask
        tr_r = int(tm.sum()); te_r = int(vm.sum())
        tr_in = float((y1[tm] == 0).mean()) if tr_r else 0.0
        te_in = float((y1[vm] == 0).mean()) if te_r else 0.0
        tr_ar = float((max_tri_pay[tm] >= 7000).mean()) if tr_r else 0.0
        te_ar = float((max_tri_pay[vm] >= 7000).mean()) if te_r else 0.0
        tr_s6 = eval_picks(dates, pick_s6, ret_tri, hit_tri, tm, fname, boot=200)["roi"]
        te_s6 = eval_picks(dates, pick_s6, ret_tri, hit_tri, vm, fname, boot=200)["roi"]
        te_t3 = eval_picks(dates, pick_t3, ret_tri, hit_tri, vm, fname, boot=200)["roi"]
        ex_s6 = eval_picks(dates, pick_s6, ret_tri, hit_tri, ve, fname, boot=200)["roi"]
        print(
            f"  {fname:<20s} | {tr_r:4d} {tr_in*100:4.1f}% {tr_ar*100:5.1f}% {tr_s6*100:5.1f}% "
            f"| {te_r:4d} {te_in*100:4.1f}% {te_ar*100:5.1f}% {te_s6*100:5.1f}% {te_t3*100:5.1f}% {ex_s6*100:5.1f}%"
        )
        filter_table.append({
            "filter": fname,
            "train_races": tr_r, "train_b1_win": round(tr_in, 4), "train_arare7k": round(tr_ar, 4),
            "train_s6_roi": tr_s6,
            "test_races": te_r, "test_b1_win": round(te_in, 4), "test_arare7k": round(te_ar, 4),
            "test_s6_roi": te_s6, "test_t3_roi": te_t3, "test_ex7_s6_roi": ex_s6,
        })

    # 条件分岐ルール（「このときこう」型）の検証
    print("\n=== 2b. 条件分岐ルール（「このときこう」型）の検証 ===")
    cond_rules = {
        "R1: p1>=0.65 & 1号展示1-2位": (p1 >= 0.65) & (b1_ex_rank <= 2),
        "R2: p1>=0.65 & 風速<=3m": (p1 >= 0.65) & (wind <= 3),
        "R3: p1>=0.65 & 1号A1": (p1 >= 0.65) & (b1_grade == 4),
        "R4: p1>=0.60 & 1号展示1-2位 & 風<=3": (p1 >= 0.60) & (b1_ex_rank <= 2) & (wind <= 3),
        "R5: p1>=0.65 & 1号展示1-2位 & 風<=3": (p1 >= 0.65) & (b1_ex_rank <= 2) & (wind <= 3),
        "R6: p1>=0.60 & 1号展示1-3位 & 前付無": (p1 >= 0.60) & (b1_ex_rank <= 3) & (maefuke == 0),
        "R7: p1>=0.60 & A1数<=2 & 風<=3": (p1 >= 0.60) & (race_a1 <= 2) & (wind <= 3),
        "R8: p1>=0.65 & 前付無 & b1_rc>=0.60": (p1 >= 0.65) & (maefuke == 0) & (np.nan_to_num(b1_rc_win) >= 0.60),
        "R9(見送り): 1号B1以下 & A1数>=1": (b1_grade <= 2) & (race_a1 >= 1),
        "R10(見送り): 1号展示5-6位": b1_ex_rank >= 5,
        "R11(見送り): 風速>=4m": wind >= 4,
    }
    cond_results = []
    for cname, cmask in cond_rules.items():
        tm = train_all & cmask
        vm = test_all & cmask
        ve = test_ex7 & cmask
        tr_s6 = eval_picks(dates, pick_s6, ret_tri, hit_tri, tm, cname, boot=300)
        te_s6 = eval_picks(dates, pick_s6, ret_tri, hit_tri, vm, cname, boot=1000)
        te_t3 = eval_picks(dates, pick_t3, ret_tri, hit_tri, vm, cname, boot=1000)
        ex_s6 = eval_picks(dates, pick_s6, ret_tri, hit_tri, ve, cname, boot=1000)
        ex_t3 = eval_picks(dates, pick_t3, ret_tri, hit_tri, ve, cname, boot=1000)
        print(
            f"  {cname:<34s} | TrR={tr_s6['races']:4d} TrS6={tr_s6['roi']*100:5.1f}% "
            f"| TeR={te_s6['races']:4d} 的中={te_s6['hit']*100:5.1f}% S6={te_s6['roi']*100:5.1f}%({te_s6['roi_lo']*100:4.1f}-{te_s6['roi_hi']*100:4.1f}%) "
            f"T3={te_t3['roi']*100:5.1f}% | Ex7 S6={ex_s6['roi']*100:5.1f}% T3={ex_t3['roi']*100:5.1f}%"
        )
        cond_results.append({
            "rule": cname,
            "train_s6": tr_s6, "test_s6": te_s6, "test_t3": te_t3,
            "test_ex7_s6": ex_s6, "test_ex7_t3": ex_t3,
        })

    # ============================================================
    # 3. 掛け方比較（同一の選定レース集合で横並び比較）
    # ============================================================
    P_exa, P_qui, P_trio = marginalize_probs(P_use)
    pick_sets = [
        ("3連単 2点 (上位2)", np.argsort(-P_use, axis=1)[:, :2], ret_tri, hit_tri),
        ("3連単 3点 (上位3)", np.argsort(-P_use, axis=1)[:, :3], ret_tri, hit_tri),
        ("3連単 4点 (上位4)", np.argsort(-P_use, axis=1)[:, :4], ret_tri, hit_tri),
        ("3連単 5点 (上位5)", np.argsort(-P_use, axis=1)[:, :5], ret_tri, hit_tri),
        ("3連単 6点 (下関6R型)", pick_s6, ret_tri, hit_tri),
        ("3連単 6点 (上位6)", np.argsort(-P_use, axis=1)[:, :6], ret_tri, hit_tri),
        ("2連単 1点 (上位1)", np.argsort(-P_exa, axis=1)[:, :1], ret_exa, hit_exa),
        ("2連単 2点 (上位2)", np.argsort(-P_exa, axis=1)[:, :2], ret_exa, hit_exa),
        ("2連単 3点 (上位3)", np.argsort(-P_exa, axis=1)[:, :3], ret_exa, hit_exa),
        ("2連複 1点 (上位1)", np.argsort(-P_qui, axis=1)[:, :1], ret_qui, hit_qui),
        ("2連複 2点 (上位2)", np.argsort(-P_qui, axis=1)[:, :2], ret_qui, hit_qui),
        ("2連複 3点 (上位3)", np.argsort(-P_qui, axis=1)[:, :3], ret_qui, hit_qui),
        ("3連複 1点 (上位1)", np.argsort(-P_trio, axis=1)[:, :1], ret_trio, hit_trio),
        ("3連複 2点 (上位2)", np.argsort(-P_trio, axis=1)[:, :2], ret_trio, hit_trio),
        ("3連複 3点 (上位3)", np.argsort(-P_trio, axis=1)[:, :3], ret_trio, hit_trio),
    ]

    bet_cmp_results = {}
    eval_scopes = [
        ("all_races_test_all", test_all),
        ("all_races_test_ex7000", test_ex7),
        ("p65_test_all", test_all & (p1 >= 0.65)),
        ("p65_test_ex7000", test_ex7 & (p1 >= 0.65)),
        ("R4_p60_ex12_w3_test_all", test_all & (p1 >= 0.60) & (b1_ex_rank <= 2) & (wind <= 3)),
        ("R4_p60_ex12_w3_test_ex7000", test_ex7 & (p1 >= 0.60) & (b1_ex_rank <= 2) & (wind <= 3)),
        ("R1_p65_ex12_test_all", test_all & (p1 >= 0.65) & (b1_ex_rank <= 2)),
        ("R1_p65_ex12_test_ex7000", test_ex7 & (p1 >= 0.65) & (b1_ex_rank <= 2)),
    ]

    for sname, smask in eval_scopes:
        print(f"\n=== 3. 掛け方比較 [{sname}] (R={smask.sum():,}) ===")
        rows = []
        for blabel, bpick, bret, bhit in pick_sets:
            r = eval_picks(dates, bpick, bret, bhit, smask, blabel, boot=1000, seed=42)
            rows.append(r)
            print(fmt_row(r))
        bet_cmp_results[sname] = rows

    # 保存
    out = {
        "venue": "下関 (19)",
        "train_period": "2024-12-01..2025-12-31",
        "test_period": "2026-01-01..2026-12-10",
        "counts": {
            "total_races": int(len(keys)),
            "train_all": int(train_all.sum()),
            "train_ex7000": int(train_ex7.sum()),
            "test_all": int(test_all.sum()),
            "test_ex7000": int(test_ex7.sum()),
            "train_ge7000_rate": round(float((train_all & (max_tri_pay >= 7000)).sum() / train_all.sum()), 4),
            "test_ge7000_rate": round(float((test_all & (max_tri_pay >= 7000)).sum() / test_all.sum()), 4),
        },
        "global_4f_baseline": {
            "test_all": {"ll1": round(g_ll1, 5), "ll3": round(g_ll3, 5), "acc1": round(g_acc1, 4)},
            "test_ex7000": {"ll1": round(g_ll1_e, 5), "ll3": round(g_ll3_e, 5), "acc1": round(g_acc1_e, 4)},
            "shimo6_all": eval_picks(dates, g_pat6, ret_tri, hit_tri, test_all, "Global4F shimo6 (all)", boot=1000),
            "shimo6_ex7000": eval_picks(dates, g_pat6, ret_tri, hit_tri, test_ex7, "Global4F shimo6 (ex7000)", boot=1000),
        },
        "ablation": ablation_results,
        "exl_st_subset": exl_sub_res,
        "parts_exchange_available": False,
        "filter_table": filter_table,
        "conditional_rules": cond_results,
        "bet_comparison": bet_cmp_results,
    }
    out_path = data_dir / "reports" / "shimonoseki_model_study.json"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\nSaved full JSON results to {out_path}")


if __name__ == "__main__":
    main()
