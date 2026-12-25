"""下関モデル(PR #207)の掛け方・組み合わせ・金額配分・傾向探索スクリプト。

目的:
  PR #207 の下関専用モデル (`all_combined_l2_0.05` / 学習は全レース `train_all`) を土台に、
  2連複2点(推奨条件R4で的中64.38%・回収率96.28%)を基準として以下を同一条件・同一期間分離で比較する。

  1. 基準再現チェック (`2連複2点` @ R4 / ALL / R1)
  2. 単一券種比較: 2連複(1/2/3), 2連単(1/2/3 + 順番自信フィルタ), 3連複(1/2/3/4), 3連単(2/3/4/5/6/下関6R型)
  3. ハイブリッド切替: 順番自信ありなら2連単、なければ2連複
  4. 複数券種組み合わせ・軸固定フォーメーション (2連複+3連複, 2連複+3連単, 3連複+3連単, 3種トリプル, 軸固定)
  5. 金額配分 (均等 / 確率比例 / 平方根比例 / 確率2乗 / Kelly風(Train校正・オッズ非使用))
  6. 傾向探索: どの条件でどの券種が勝つか (Train/Test両方で再現性を確認)

注意:
  - 学習は全レース (`train_all`, 2024-12-01..2025-12-31)
  - 集計は全R (`test_all`) と 7,000円未満 (`test_ex7000`) の両母数
  - 実購入・本番重みの自動変更は一切行わない

usage:
  python scripts/boatrace-kb/study_shimonoseki_betting.py [KB_RESEARCH_DIR]
"""
import json
import pathlib
import sys
import numpy as np
import pandas as pd

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import eval_shimonoseki_model as esm  # noqa: E402
from evalkit import summarize  # noqa: E402

SHIMO_VENUE = esm.SHIMO_VENUE
DEFAULT_DATA_DIR = esm.DEFAULT_DATA_DIR


def eval_multi_leg(
    dates: np.ndarray,
    legs: list[tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]],
    mask: np.ndarray,
    label: str,
    boot: int = 1000,
    seed: int = 42,
):
    """複数券種・任意賭金のポートフォリオをレース単位で精算・集計。

    legs: list of (pick_idx[R,k], ret_mat[R,C], hit_mat[R,C], stake_mat[R,k])
          stake_mat は1点ごとの賭金(円)。0円は買わない扱い。
    """
    sub = np.where(mask)[0]
    if len(sub) == 0:
        return dict(
            label=label, races=0, days=0, hit=0.0, roi=0.0, roi_lo=0.0, roi_hi=0.0,
            roi_ex_max=0.0, profit=0, max_dd=0, max_lose_streak=0, std_race_ret=0.0,
            sharpe_race=0.0, avg_stake=0.0, points=0.0, avg_hit_pay=0.0, win_days=0.0,
        )

    n = len(sub)
    total_stake = np.zeros(n, dtype=np.float64)
    total_ret = np.zeros(n, dtype=np.float64)
    any_hit = np.zeros(n, dtype=bool)
    total_pts = np.zeros(n, dtype=np.float64)

    for pick_idx, ret_mat, hit_mat, stake_mat in legs:
        p_sub = pick_idx[sub]
        s_sub = stake_mat[sub]
        assert p_sub.shape == s_sub.shape, f"shape mismatch: {p_sub.shape} vs {s_sub.shape}"
        active = s_sub > 0
        # 100円あたりの払戻を賭金倍率に換算
        raw_pay = ret_mat[sub[:, None], p_sub] / 100.0
        raw_hit = hit_mat[sub[:, None], p_sub]
        total_stake += s_sub.sum(axis=1)
        total_ret += (raw_pay * s_sub).sum(axis=1)
        any_hit |= (raw_hit & active).any(axis=1)
        total_pts += active.sum(axis=1)

    # 賭金0のレース(見送り)は除外して実参加レースで集計
    bet_m = total_stake > 0
    if bet_m.sum() == 0:
        return dict(
            label=label, races=0, days=0, hit=0.0, roi=0.0, roi_lo=0.0, roi_hi=0.0,
            roi_ex_max=0.0, profit=0, max_dd=0, max_lose_streak=0, std_race_ret=0.0,
            sharpe_race=0.0, avg_stake=0.0, points=0.0, avg_hit_pay=0.0, win_days=0.0,
        )

    d_use = dates[sub][bet_m]
    s_use = total_stake[bet_m]
    r_use = total_ret[bet_m]
    h_use = any_hit[bet_m]
    pts_use = total_pts[bet_m]

    res = summarize(d_use, s_use, r_use, h_use, label=label, boot=boot, seed=seed)
    rr = r_use / s_use
    sd = float(np.std(rr, ddof=1)) if len(rr) > 1 else 0.0
    mean_excess = float(np.mean(rr - 1.0))
    res["std_race_ret"] = round(sd, 4)
    res["sharpe_race"] = round(mean_excess / sd, 4) if sd > 0 else 0.0
    res["avg_stake"] = round(float(s_use.mean()), 1)
    res["points"] = round(float(pts_use.mean()), 2)
    return res


def flat_leg(pick_idx: np.ndarray, ret_mat: np.ndarray, hit_mat: np.ndarray, unit: float = 100.0):
    R, k = pick_idx.shape
    return (pick_idx, ret_mat, hit_mat, np.full((R, k), unit, dtype=np.float64))


def fmt_row(r: dict) -> str:
    if r["races"] == 0:
        return f"  {r['label']:<36s} | R=0"
    return (
        f"  {r['label']:<36s} | R={r['races']:4d} | 点={r['points']:4.1f} "
        f"| 的中={r['hit']*100:5.2f}% | ROI={r['roi']*100:6.2f}% ({r['roi_lo']*100:5.1f}-{r['roi_hi']*100:5.1f}%) "
        f"| exM={r['roi_ex_max']*100:5.1f}% | 損益={r['profit']:+9,d} | DD={r['max_dd']:7,d} | SD={r['std_race_ret']:.2f}"
    )


def round_budget_yen(weights: np.ndarray, budget: int = 1000, unit: int = 100) -> np.ndarray:
    """weights[R, K] を合計 budget 円(unit円単位)に丸める。全0行は0のまま。"""
    R, K = weights.shape
    out = np.zeros((R, K), dtype=np.float64)
    n_units = budget // unit
    sums = weights.sum(axis=1)
    for r in range(R):
        s = sums[r]
        if s <= 0 or not np.isfinite(s):
            continue
        exact = (weights[r] / s) * n_units
        base = np.floor(exact).astype(int)
        rem = n_units - int(base.sum())
        if rem > 0:
            frac = exact - base
            order = np.argsort(-frac)
            for j in order[:rem]:
                base[j] += 1
        out[r] = base * unit
    return out


def make_b1_fixed_tri(p: np.ndarray, n_second: int, n_third: int) -> np.ndarray:
    """1号艇1着固定の3連単フォーメーション: 1 -> (上位n_second) -> (上位n_third, ただし2着と重複除外)。"""
    R = p.shape[0]
    order = np.argsort(-p[:, 1:], axis=1) + 2  # 2..6 の確率順
    rows = []
    for r in range(R):
        secs = list(order[r, :n_second])
        thds = list(order[r, :n_third])
        combos = []
        for s in secs:
            for t in thds:
                if t != s:
                    combos.append(esm.COMBO_TRI_I[f"1-{int(s)}-{int(t)}"])
        rows.append(combos)
    return np.array(rows, dtype=np.int32)


def make_top1_fixed_tri(p: np.ndarray, n_second: int, n_third: int) -> np.ndarray:
    """モデル1位艇(1号艇に限らない)1着固定の3連単フォーメーション。"""
    R = p.shape[0]
    order = np.argsort(-p, axis=1) + 1  # 1..6 の確率順
    rows = []
    for r in range(R):
        a = int(order[r, 0])
        rest = list(order[r, 1:])
        secs = rest[:n_second]
        thds = rest[:n_third]
        combos = []
        for s in secs:
            for t in thds:
                if t != s:
                    combos.append(esm.COMBO_TRI_I[f"{a}-{int(s)}-{int(t)}"])
        rows.append(combos)
    return np.array(rows, dtype=np.int32)


def make_b1_fixed_exa(p: np.ndarray, n_second: int) -> np.ndarray:
    R = p.shape[0]
    order = np.argsort(-p[:, 1:], axis=1) + 2
    rows = [[esm.COMBO_EXA_I[f"1-{int(order[r, j])}"] for j in range(n_second)] for r in range(R)]
    return np.array(rows, dtype=np.int32)


def make_b1_fixed_qui(p: np.ndarray, n_opp: int) -> np.ndarray:
    R = p.shape[0]
    order = np.argsort(-p[:, 1:], axis=1) + 2
    rows = []
    for r in range(R):
        c = []
        for j in range(n_opp):
            b = int(order[r, j])
            c.append(esm.COMBO_QUI_I[f"{min(1, b)}-{max(1, b)}"])
        rows.append(c)
    return np.array(rows, dtype=np.int32)


def make_b1_fixed_trio_box(p: np.ndarray, n_opp: int) -> np.ndarray:
    """1号艇軸・相手n_opp頭BOXの3連複 (n_opp=3なら3点, n_opp=4なら6点)。"""
    R = p.shape[0]
    order = np.argsort(-p[:, 1:], axis=1) + 2
    rows = []
    for r in range(R):
        opps = [int(order[r, j]) for j in range(n_opp)]
        c = []
        for i in range(len(opps)):
            for j in range(i + 1, len(opps)):
                tri = sorted([1, opps[i], opps[j]])
                c.append(esm.COMBO_TRIO_I[f"{tri[0]}-{tri[1]}-{tri[2]}"])
        rows.append(c)
    return np.array(rows, dtype=np.int32)


def make_top1_fixed_qui(p: np.ndarray, n_opp: int) -> np.ndarray:
    R = p.shape[0]
    order = np.argsort(-p, axis=1) + 1
    rows = []
    for r in range(R):
        a = int(order[r, 0])
        c = []
        for j in range(1, 1 + n_opp):
            b = int(order[r, j])
            c.append(esm.COMBO_QUI_I[f"{min(a, b)}-{max(a, b)}"])
        rows.append(c)
    return np.array(rows, dtype=np.int32)


def make_top12_rev_tri(p: np.ndarray) -> np.ndarray:
    """モデル上位2頭を1-2着折返し固定、3着全通り(残り4頭)=8点。"""
    R = p.shape[0]
    order = np.argsort(-p, axis=1) + 1
    rows = []
    for r in range(R):
        a, b = int(order[r, 0]), int(order[r, 1])
        rest = [int(order[r, j]) for j in range(2, 6)]
        c = []
        for t in rest:
            c.append(esm.COMBO_TRI_I[f"{a}-{b}-{t}"])
            c.append(esm.COMBO_TRI_I[f"{b}-{a}-{t}"])
        rows.append(c)
    return np.array(rows, dtype=np.int32)


def compute_order_ratio(P_exa: np.ndarray) -> np.ndarray:
    """2連単トップ1点 (a-b) に対する順番確信度 P(a-b) / (P(a-b) + P(b-a))。"""
    top_exa = np.argmax(P_exa, axis=1)
    R = len(top_exa)
    ratio = np.zeros(R, dtype=np.float64)
    for r in range(R):
        ab = esm.COMBO_EXA[top_exa[r]]
        a, b = ab.split("-")
        ba_idx = esm.COMBO_EXA_I[f"{b}-{a}"]
        p_ab = P_exa[r, top_exa[r]]
        p_ba = P_exa[r, ba_idx]
        denom = p_ab + p_ba
        ratio[r] = p_ab / denom if denom > 0 else 0.5
    return ratio


def main():
    data_dir = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_DATA_DIR
    print(f"Loading Shimonoseki (venue={SHIMO_VENUE}) from {data_dir} ...")
    keys, race_df, raw_boat, y1, y2, y3, valid = esm.load_data(data_dir, venue_filter=SHIMO_VENUE)
    dates = keys["date"].to_numpy()

    settler = esm.Settler(str(data_dir / "parsed"))
    ret_tri, hit_tri, has_tri, max_tri_pay = esm.build_return_matrix(settler, keys, "trifecta")
    ret_exa, hit_exa, has_exa, _ = esm.build_return_matrix(settler, keys, "exacta")
    ret_qui, hit_qui, has_qui, _ = esm.build_return_matrix(settler, keys, "quinella")
    ret_trio, hit_trio, has_trio, _ = esm.build_return_matrix(settler, keys, "trio")

    has_all_bets = valid & has_tri & has_exa & has_qui & has_trio
    is_ex7000 = has_all_bets & (max_tri_pay < 7000.0) & (max_tri_pay > 0.0)

    train_all = has_all_bets & (dates < np.datetime64("2026-01-01"))
    train_ex7 = is_ex7000 & (dates < np.datetime64("2026-01-01"))
    test_all = has_all_bets & (dates >= np.datetime64("2026-01-01"))
    test_ex7 = is_ex7000 & (dates >= np.datetime64("2026-01-01"))

    print(
        f"Train all={train_all.sum():,} (ex7={train_ex7.sum():,}) | "
        f"Test all={test_all.sum():,} (ex7={test_ex7.sum():,})"
    )

    # PR #207 主モデル: all_combined_l2_0.05 (学習母数: train_all)
    f_all_combined = (
        esm.FEATURE_GROUPS["4f"] + esm.FEATURE_GROUPS["ex_time"]
        + esm.FEATURE_GROUPS["avg_st"] + esm.FEATURE_GROUPS["course"]
        + esm.FEATURE_GROUPS["meet_form"] + esm.FEATURE_GROUPS["wind_wave_b1"]
    )
    f_all_no_wind = (
        esm.FEATURE_GROUPS["4f"] + esm.FEATURE_GROUPS["ex_time"]
        + esm.FEATURE_GROUPS["avg_st"] + esm.FEATURE_GROUPS["course"]
        + esm.FEATURE_GROUPS["meet_form"]
    )
    X_main, _ = esm.build_design(raw_boat, train_all, f_all_combined)
    w_main = esm.fit_pl_top1(X_main[train_all], y1[train_all], l2=0.05)
    p = esm.pl_win_probs(X_main, w_main)
    P_tri = esm.pl_trifecta_probs(p)
    P_exa, P_qui, P_trio = esm.marginalize_probs(P_tri)

    # 感度確認用: all_no_wind (l2=0.05)
    X_nw, _ = esm.build_design(raw_boat, train_all, f_all_no_wind)
    w_nw = esm.fit_pl_top1(X_nw[train_all], y1[train_all], l2=0.05)
    p_nw = esm.pl_win_probs(X_nw, w_nw)
    P_tri_nw = esm.pl_trifecta_probs(p_nw)
    P_exa_nw, P_qui_nw, P_trio_nw = esm.marginalize_probs(P_tri_nw)

    # レース特徴
    p1 = p[:, 0]
    p_sorted = np.sort(p, axis=1)[:, ::-1]
    p_gap12 = p_sorted[:, 0] - p_sorted[:, 1]
    top2_sum = p_sorted[:, 0] + p_sorted[:, 1]
    p_opp_ratio = p_sorted[:, 1] / np.clip(p_sorted[:, 1] + p_sorted[:, 2] + p_sorted[:, 3], 1e-9, None)
    order_ratio = compute_order_ratio(P_exa)

    b1_ex_rank = raw_boat["ex_rank"][:, 0]
    b1_grade = race_df["pre_b1_grade"].to_numpy()
    race_a1 = race_df["pre_race_a1"].to_numpy()
    wind = race_df["ex_wind"].to_numpy()
    wind_cos = race_df["ex_wind_cos"].to_numpy()
    nat_std = race_df["pre_race_natwin_std"].to_numpy()
    maefuke = race_df["pre_race_maefuke"].to_numpy()
    rno = keys["rno"].to_numpy()

    # 推奨条件 R4 / 全R / R1
    cond_R4 = (p1 >= 0.60) & (b1_ex_rank <= 2) & (wind <= 3)
    cond_R4_nw = (p_nw[:, 0] >= 0.60) & (b1_ex_rank <= 2) & (wind <= 3)
    cond_R1 = (p1 >= 0.65) & (b1_ex_rank <= 2)

    print(
        f"R4 races: Train={int((train_all & cond_R4).sum())}, "
        f"Test={int((test_all & cond_R4).sum())}, "
        f"Test_ex7={int((test_ex7 & cond_R4).sum())}"
    )

    # よく使うピック配列
    qui1 = np.argsort(-P_qui, axis=1)[:, :1]
    qui2 = np.argsort(-P_qui, axis=1)[:, :2]
    qui3 = np.argsort(-P_qui, axis=1)[:, :3]
    exa1 = np.argsort(-P_exa, axis=1)[:, :1]
    exa2 = np.argsort(-P_exa, axis=1)[:, :2]
    exa3 = np.argsort(-P_exa, axis=1)[:, :3]
    trio1 = np.argsort(-P_trio, axis=1)[:, :1]
    trio2 = np.argsort(-P_trio, axis=1)[:, :2]
    trio3 = np.argsort(-P_trio, axis=1)[:, :3]
    trio4 = np.argsort(-P_trio, axis=1)[:, :4]
    tri2 = np.argsort(-P_tri, axis=1)[:, :2]
    tri3 = np.argsort(-P_tri, axis=1)[:, :3]
    tri4 = np.argsort(-P_tri, axis=1)[:, :4]
    tri5 = np.argsort(-P_tri, axis=1)[:, :5]
    tri6 = np.argsort(-P_tri, axis=1)[:, :6]
    tri_s6 = esm.select_boat1_pattern_6(p)

    # フォーメーション
    fm_b1_1_2_3 = make_b1_fixed_tri(p, 2, 3)   # 4点
    fm_b1_1_2_4 = make_b1_fixed_tri(p, 2, 4)   # 6点
    fm_b1_1_1_3 = make_b1_fixed_tri(p, 1, 3)   # 2点
    fm_b1_1_1_4 = make_b1_fixed_tri(p, 1, 4)   # 3点
    fm_b1_exa2 = make_b1_fixed_exa(p, 2)       # 2点
    fm_b1_exa3 = make_b1_fixed_exa(p, 3)       # 3点
    fm_b1_qui2 = make_b1_fixed_qui(p, 2)       # 2点
    fm_b1_qui3 = make_b1_fixed_qui(p, 3)       # 3点
    fm_b1_trio3 = make_b1_fixed_trio_box(p, 3) # 3点
    fm_b1_trio6 = make_b1_fixed_trio_box(p, 4) # 6点
    fm_t1_1_2_3 = make_top1_fixed_tri(p, 2, 3) # 4点
    fm_t1_qui2 = make_top1_fixed_qui(p, 2)     # 2点
    fm_top12_rev = make_top12_rev_tri(p)       # 8点

    # ============================================================
    # 1. 券種・組み合わせ・フォーメーション一覧 (均等100円/点)
    # ============================================================
    strategies = [
        # 単一券種
        ("2連複 2点 [基準]", [flat_leg(qui2, ret_qui, hit_qui)]),
        ("2連複 1点", [flat_leg(qui1, ret_qui, hit_qui)]),
        ("2連複 3点", [flat_leg(qui3, ret_qui, hit_qui)]),
        ("2連単 1点", [flat_leg(exa1, ret_exa, hit_exa)]),
        ("2連単 2点", [flat_leg(exa2, ret_exa, hit_exa)]),
        ("2連単 3点", [flat_leg(exa3, ret_exa, hit_exa)]),
        ("3連複 1点", [flat_leg(trio1, ret_trio, hit_trio)]),
        ("3連複 2点", [flat_leg(trio2, ret_trio, hit_trio)]),
        ("3連複 3点", [flat_leg(trio3, ret_trio, hit_trio)]),
        ("3連複 4点", [flat_leg(trio4, ret_trio, hit_trio)]),
        ("3連単 2点", [flat_leg(tri2, ret_tri, hit_tri)]),
        ("3連単 3点", [flat_leg(tri3, ret_tri, hit_tri)]),
        ("3連単 4点", [flat_leg(tri4, ret_tri, hit_tri)]),
        ("3連単 5点", [flat_leg(tri5, ret_tri, hit_tri)]),
        ("3連単 6点(上位6)", [flat_leg(tri6, ret_tri, hit_tri)]),
        ("3連単 6点(下関6R型)", [flat_leg(tri_s6, ret_tri, hit_tri)]),
        # 2連複 + 3連複
        ("2連複1+3連複1 (2点)", [flat_leg(qui1, ret_qui, hit_qui), flat_leg(trio1, ret_trio, hit_trio)]),
        ("2連複2+3連複1 (3点)", [flat_leg(qui2, ret_qui, hit_qui), flat_leg(trio1, ret_trio, hit_trio)]),
        ("2連複1+3連複2 (3点)", [flat_leg(qui1, ret_qui, hit_qui), flat_leg(trio2, ret_trio, hit_trio)]),
        ("2連複2+3連複2 (4点)", [flat_leg(qui2, ret_qui, hit_qui), flat_leg(trio2, ret_trio, hit_trio)]),
        # 2連複 + 3連単
        ("2連複1+3連単2 (3点)", [flat_leg(qui1, ret_qui, hit_qui), flat_leg(tri2, ret_tri, hit_tri)]),
        ("2連複1+3連単3 (4点)", [flat_leg(qui1, ret_qui, hit_qui), flat_leg(tri3, ret_tri, hit_tri)]),
        ("2連複2+3連単2 (4点)", [flat_leg(qui2, ret_qui, hit_qui), flat_leg(tri2, ret_tri, hit_tri)]),
        ("2連複2+3連単3 (5点)", [flat_leg(qui2, ret_qui, hit_qui), flat_leg(tri3, ret_tri, hit_tri)]),
        # 3連複 + 3連単
        ("3連複1+3連単2 (3点)", [flat_leg(trio1, ret_trio, hit_trio), flat_leg(tri2, ret_tri, hit_tri)]),
        ("3連複1+3連単3 (4点)", [flat_leg(trio1, ret_trio, hit_trio), flat_leg(tri3, ret_tri, hit_tri)]),
        ("3連複2+3連単2 (4点)", [flat_leg(trio2, ret_trio, hit_trio), flat_leg(tri2, ret_tri, hit_tri)]),
        # 3種トリプル
        ("2連複1+3連複1+3連単2 (4点)", [
            flat_leg(qui1, ret_qui, hit_qui),
            flat_leg(trio1, ret_trio, hit_trio),
            flat_leg(tri2, ret_tri, hit_tri),
        ]),
        ("2連複1+3連複1+3連単3 (5点)", [
            flat_leg(qui1, ret_qui, hit_qui),
            flat_leg(trio1, ret_trio, hit_trio),
            flat_leg(tri3, ret_tri, hit_tri),
        ]),
        # 軸固定フォーメーション
        ("軸1: 3連単 1->1頭->3頭(2点)", [flat_leg(fm_b1_1_1_3, ret_tri, hit_tri)]),
        ("軸1: 3連単 1->1頭->4頭(3点)", [flat_leg(fm_b1_1_1_4, ret_tri, hit_tri)]),
        ("軸1: 3連単 1->2頭->3頭(4点)", [flat_leg(fm_b1_1_2_3, ret_tri, hit_tri)]),
        ("軸1: 3連単 1->2頭->4頭(6点)", [flat_leg(fm_b1_1_2_4, ret_tri, hit_tri)]),
        ("軸1: 2連単 1->2頭(2点)", [flat_leg(fm_b1_exa2, ret_exa, hit_exa)]),
        ("軸1: 2連単 1->3頭(3点)", [flat_leg(fm_b1_exa3, ret_exa, hit_exa)]),
        ("軸1: 2連複 1-2頭(2点)", [flat_leg(fm_b1_qui2, ret_qui, hit_qui)]),
        ("軸1: 2連複 1-3頭(3点)", [flat_leg(fm_b1_qui3, ret_qui, hit_qui)]),
        ("軸1: 3連複 1-3頭BOX(3点)", [flat_leg(fm_b1_trio3, ret_trio, hit_trio)]),
        ("軸1: 3連複 1-4頭BOX(6点)", [flat_leg(fm_b1_trio6, ret_trio, hit_trio)]),
        ("軸top1: 3連単 a->2頭->3頭(4点)", [flat_leg(fm_t1_1_2_3, ret_tri, hit_tri)]),
        ("軸top1: 2連複 a-2頭(2点)", [flat_leg(fm_t1_qui2, ret_qui, hit_qui)]),
        ("上位2頭折返し->全(8点)", [flat_leg(fm_top12_rev, ret_tri, hit_tri)]),
    ]

    scopes = [
        ("R4_test_all", test_all & cond_R4),
        ("R4_test_ex7000", test_ex7 & cond_R4),
        ("R4_train_all", train_all & cond_R4),
        ("ALL_test_all", test_all),
        ("ALL_test_ex7000", test_ex7),
        ("ALL_train_all", train_all),
    ]

    strategy_results = {}
    for sname, smask in scopes:
        rows = []
        for st_label, legs in strategies:
            rows.append(eval_multi_leg(dates, legs, smask, st_label, boot=1000, seed=42))
        strategy_results[sname] = rows

    for sname in ["R4_test_all", "R4_test_ex7000", "ALL_test_all", "ALL_test_ex7000"]:
        print(f"\n=== 1. 券種・組合せ・フォーメーション [{sname}] (R={int(dict(scopes)[sname].sum()):,}) ===")
        for r in sorted(strategy_results[sname], key=lambda x: -x["roi"]):
            print(fmt_row(r))

    # ============================================================
    # 2. 2連単 順番自信フィルタ & ハイブリッド切替(2連単⇔2連複)
    # ============================================================
    print("\n=== 2. 2連単 順番自信条件のみ & 2連単/2連複ハイブリッド切替 ===")
    order_results = {"R4": [], "ALL": []}
    order_conds = [
        ("常時(フィルタなし)", np.ones(len(keys), dtype=bool)),
        ("order_ratio>=0.65", order_ratio >= 0.65),
        ("order_ratio>=0.70", order_ratio >= 0.70),
        ("order_ratio>=0.75", order_ratio >= 0.75),
        ("order_ratio>=0.80", order_ratio >= 0.80),
        ("order_ratio>=0.85", order_ratio >= 0.85),
        ("p_gap12>=0.30", p_gap12 >= 0.30),
        ("p_gap12>=0.40", p_gap12 >= 0.40),
        ("p_gap12>=0.50", p_gap12 >= 0.50),
        ("p1>=0.70", p1 >= 0.70),
        ("p1>=0.75", p1 >= 0.75),
    ]

    for base_name, base_cond in [("R4", cond_R4), ("ALL", np.ones(len(keys), dtype=bool))]:
        print(f"\n  --- Scope: {base_name} ---")
        for cname, cmask in order_conds:
            # 2連単1点のみ(条件合致Rのみ買う)
            te_all = eval_multi_leg(dates, [flat_leg(exa1, ret_exa, hit_exa)], test_all & base_cond & cmask, f"2単1点 [{cname}]", boot=1000)
            te_ex7 = eval_multi_leg(dates, [flat_leg(exa1, ret_exa, hit_exa)], test_ex7 & base_cond & cmask, f"2単1点 [{cname}]", boot=1000)
            tr_all = eval_multi_leg(dates, [flat_leg(exa1, ret_exa, hit_exa)], train_all & base_cond & cmask, f"2単1点 [{cname}]", boot=500)
            # 2連単2点のみ
            te2_all = eval_multi_leg(dates, [flat_leg(exa2, ret_exa, hit_exa)], test_all & base_cond & cmask, f"2単2点 [{cname}]", boot=1000)
            te2_ex7 = eval_multi_leg(dates, [flat_leg(exa2, ret_exa, hit_exa)], test_ex7 & base_cond & cmask, f"2単2点 [{cname}]", boot=1000)
            tr2_all = eval_multi_leg(dates, [flat_leg(exa2, ret_exa, hit_exa)], train_all & base_cond & cmask, f"2単2点 [{cname}]", boot=500)
            # ハイブリッド: 条件合致→2連単1点(200円) / 非合致→2連複2点(100円x2)
            s_e1 = np.where(cmask[:, None], 200.0, 0.0)
            s_q2 = np.where(np.repeat(~cmask[:, None], 2, axis=1), 100.0, 0.0)
            hyb_legs = [(exa1, ret_exa, hit_exa, s_e1), (qui2, ret_qui, hit_qui, s_q2)]
            hb_te = eval_multi_leg(dates, hyb_legs, test_all & base_cond, f"切替(2単1@200/2複2) [{cname}]", boot=1000)
            hb_ex7 = eval_multi_leg(dates, hyb_legs, test_ex7 & base_cond, f"切替(2単1@200/2複2) [{cname}]", boot=1000)
            hb_tr = eval_multi_leg(dates, hyb_legs, train_all & base_cond, f"切替(2単1@200/2複2) [{cname}]", boot=500)
            # ハイブリッド2: 条件合致→2連単2点(100円x2) / 非合致→2連複2点(100円x2)
            s_e2 = np.where(np.repeat(cmask[:, None], 2, axis=1), 100.0, 0.0)
            hyb2_legs = [(exa2, ret_exa, hit_exa, s_e2), (qui2, ret_qui, hit_qui, s_q2)]
            hb2_te = eval_multi_leg(dates, hyb2_legs, test_all & base_cond, f"切替(2単2/2複2) [{cname}]", boot=1000)
            hb2_ex7 = eval_multi_leg(dates, hyb2_legs, test_ex7 & base_cond, f"切替(2単2/2複2) [{cname}]", boot=1000)
            hb2_tr = eval_multi_leg(dates, hyb2_legs, train_all & base_cond, f"切替(2単2/2複2) [{cname}]", boot=500)

            print(
                f"    {cname:<18s} | 2単1 Tr={tr_all['roi']*100:5.1f}% Te={te_all['roi']*100:5.1f}%({te_all['races']:3d}R) ex7={te_ex7['roi']*100:5.1f}% "
                f"| 2単2 Tr={tr2_all['roi']*100:5.1f}% Te={te2_all['roi']*100:5.1f}% ex7={te2_ex7['roi']*100:5.1f}% "
                f"| 切替1 Te={hb_te['roi']*100:5.1f}%(Tr{hb_tr['roi']*100:4.1f}%) | 切替2 Te={hb2_te['roi']*100:5.1f}%(Tr{hb2_tr['roi']*100:4.1f}%)"
            )
            order_results[base_name].append({
                "cond": cname,
                "exa1_train": tr_all, "exa1_test_all": te_all, "exa1_test_ex7": te_ex7,
                "exa2_train": tr2_all, "exa2_test_all": te2_all, "exa2_test_ex7": te2_ex7,
                "hyb1_train": hb_tr, "hyb1_test_all": hb_te, "hyb1_test_ex7": hb_ex7,
                "hyb2_train": hb2_tr, "hyb2_test_all": hb2_te, "hyb2_test_ex7": hb2_ex7,
            })

    # ============================================================
    # 3. 金額配分 (均等 / 確率比例 / 平方根比例 / 確率2乗 / Kelly風)
    #    1レース予算1,000円(100円単位)
    # ============================================================
    print("\n=== 3. 金額配分比較 (1レース予算1,000円・100円単位 / Kelly風はTrain校正・オッズ非使用) ===")

    def eval_allocations_for_strategy(name, leg_defs, mask_tr, mask_te, mask_te_ex7):
        """leg_defs: list of (pick_idx, prob_mat, ret_mat, hit_mat)"""
        R = len(keys)
        # 各買い目を横に連結して1本の配分ベクトルとして扱う
        probs_list = [pmat[np.arange(R)[:, None], pk] for pk, pmat, _, _ in leg_defs]
        P_all = np.concatenate(probs_list, axis=1)
        K_total = P_all.shape[1]

        # Train期間で各スロットの「平均払戻倍率(的中時ではなく期待倍率 = E[ret]/100) & 的中時平均オッズ b_k+1」を校正
        tr_idx = np.where(mask_tr)[0]
        raw_ret_list = []
        raw_hit_list = []
        for pk, _, rmat, hmat in leg_defs:
            raw_ret_list.append(rmat[np.arange(R)[:, None], pk] / 100.0)
            raw_hit_list.append(hmat[np.arange(R)[:, None], pk])
        R_all = np.concatenate(raw_ret_list, axis=1)
        H_all = np.concatenate(raw_hit_list, axis=1)

        # スロットごとの Train 中央値ではなく平均オッズ(的中時払戻倍率)と期待回収率
        slot_avg_odds = np.zeros(K_total, dtype=np.float64)
        for j in range(K_total):
            hj = H_all[tr_idx, j]
            slot_avg_odds[j] = float(R_all[tr_idx, j][hj].mean()) if hj.sum() >= 5 else 1.5

        # Kelly風(1): Train校正オッズ(b_j = avg_odds - 1) × モデル確率 p_{r,j}
        # edge_j = (p * avg_odds - 1) / (avg_odds - 1)
        b_j = np.clip(slot_avg_odds - 1.0, 0.2, None)
        kelly_raw = np.maximum(0.0, (P_all * slot_avg_odds[None, :] - 1.0) / b_j[None, :])
        # 全スロット0の場合は均等にフォールバックせず見送りにする案と、相対配分(合計1000円)の案の両方
        kelly_rel_w = kelly_raw.copy()
        zero_row = kelly_rel_w.sum(axis=1) <= 0
        kelly_rel_w[zero_row] = 0.0  # 見送り

        # Kelly風(2): 期待値比率 (p * slot_avg_odds)^2 を正規化(常に1000円投資)
        kelly_soft_w = np.maximum(0.01, P_all * slot_avg_odds[None, :]) ** 2

        alloc_schemes = {
            "flat(均等)": np.ones_like(P_all),
            "prob_prop(確率比例)": np.clip(P_all, 1e-6, None),
            "sqrt_prop(平方根比例)": np.sqrt(np.clip(P_all, 1e-6, None)),
            "prob_pow2(確率2乗集中)": np.clip(P_all, 1e-6, None) ** 2,
            "kelly_edge(正エッジのみ投資)": kelly_rel_w,
            "kelly_soft(Train期待倍率重み)": kelly_soft_w,
        }

        out_rows = {}
        for aname, wmat in alloc_schemes.items():
            # 1000円予算で丸める(kelly_edgeは全0行は0のまま=見送り)
            stakes_full = round_budget_yen(wmat, budget=1000, unit=100)
            legs = []
            off = 0
            for pk, _, rmat, hmat in leg_defs:
                k = pk.shape[1]
                legs.append((pk, rmat, hmat, stakes_full[:, off:off + k]))
                off += k
            r_tr = eval_multi_leg(dates, legs, mask_tr, f"{name} | {aname}", boot=400)
            r_te = eval_multi_leg(dates, legs, mask_te, f"{name} | {aname}", boot=1000)
            r_ex7 = eval_multi_leg(dates, legs, mask_te_ex7, f"{name} | {aname}", boot=1000)
            out_rows[aname] = {"train_all": r_tr, "test_all": r_te, "test_ex7": r_ex7}
        return out_rows

    alloc_targets = [
        ("2連複2点[基準]", [(qui2, P_qui, ret_qui, hit_qui)]),
        ("2連複3点", [(qui3, P_qui, ret_qui, hit_qui)]),
        ("2連複1+3連単2", [(qui1, P_qui, ret_qui, hit_qui), (tri2, P_tri, ret_tri, hit_tri)]),
        ("2連複2+3連複1", [(qui2, P_qui, ret_qui, hit_qui), (trio1, P_trio, ret_trio, hit_trio)]),
        ("2連複2+3連単2", [(qui2, P_qui, ret_qui, hit_qui), (tri2, P_tri, ret_tri, hit_tri)]),
        ("3連複2点", [(trio2, P_trio, ret_trio, hit_trio)]),
        ("3連単3点", [(tri3, P_tri, ret_tri, hit_tri)]),
        ("軸1:3連単1->2->3(4点)", [(fm_b1_1_2_3, P_tri, ret_tri, hit_tri)]),
    ]

    alloc_results = {"R4": {}, "ALL": {}}
    for scope_name, m_tr, m_te, m_ex7 in [
        ("R4", train_all & cond_R4, test_all & cond_R4, test_ex7 & cond_R4),
        ("ALL", train_all, test_all, test_ex7),
    ]:
        print(f"\n  --- Scope: {scope_name} ---")
        for tname, tdefs in alloc_targets:
            res_map = eval_allocations_for_strategy(tname, tdefs, m_tr, m_te, m_ex7)
            alloc_results[scope_name][tname] = res_map
            print(f"    [{tname}]")
            for aname, rd in res_map.items():
                rt, ra, re = rd["train_all"], rd["test_all"], rd["test_ex7"]
                print(
                    f"      {aname:<28s} | Tr={rt['roi']*100:5.1f}%({rt['races']:4d}R) "
                    f"| Te={ra['roi']*100:6.2f}%({ra['roi_lo']*100:5.1f}-{ra['roi_hi']*100:5.1f}%) "
                    f"SD={ra['std_race_ret']:.2f} DD={ra['max_dd']:7,d} | ex7={re['roi']*100:6.2f}%"
                )

    # ============================================================
    # 4. 傾向探索: どの条件でどの券種が勝つか (Train/Test 再現性)
    # ============================================================
    print("\n=== 4. 傾向探索: 条件 × 券種 ROI マトリクス (Train/Test 両再現チェック) ===")
    explore_conds = {
        "全レース": np.ones(len(keys), dtype=bool),
        "p1<0.45": p1 < 0.45,
        "0.45<=p1<0.55": (p1 >= 0.45) & (p1 < 0.55),
        "0.55<=p1<0.65": (p1 >= 0.55) & (p1 < 0.65),
        "0.65<=p1<0.75": (p1 >= 0.65) & (p1 < 0.75),
        "p1>=0.75": p1 >= 0.75,
        "order_ratio<0.65": order_ratio < 0.65,
        "0.65<=order<0.75": (order_ratio >= 0.65) & (order_ratio < 0.75),
        "order_ratio>=0.75": order_ratio >= 0.75,
        "opp集中(高>=0.48)": p_opp_ratio >= 0.48,
        "opp混戦(低<0.40)": p_opp_ratio < 0.40,
        "1号展示1位": b1_ex_rank == 1,
        "1号展示2位": b1_ex_rank == 2,
        "1号展示1-2位": (b1_ex_rank >= 1) & (b1_ex_rank <= 2),
        "1号展示3-4位": (b1_ex_rank >= 3) & (b1_ex_rank <= 4),
        "1号展示5-6位": b1_ex_rank >= 5,
        "風0-1m": (wind >= 0) & (wind <= 1),
        "風2-3m": (wind >= 2) & (wind <= 3),
        "風<=3m": (wind >= 0) & (wind <= 3),
        "風4m+": wind >= 4,
        "向風&風>=3": (wind_cos < 0) & (wind >= 3),
        "追風&風>=3": (wind_cos > 0) & (wind >= 3),
        "1号A1": b1_grade == 4,
        "1号A2": b1_grade == 3,
        "1号B1以下": b1_grade <= 2,
        "A1数=0": race_a1 == 0,
        "A1数=1": race_a1 == 1,
        "A1数=2": race_a1 == 2,
        "A1数>=3": race_a1 >= 3,
        "前半1-4R": rno <= 4,
        "中盤5-8R": (rno >= 5) & (rno <= 8),
        "後半9-12R": rno >= 9,
        "前付けあり": maefuke > 0,
        "前付けなし": maefuke == 0,
        "nat_std低(<0.8)": nat_std < 0.8,
        "nat_std中(0.8-1.3)": (nat_std >= 0.8) & (nat_std < 1.3),
        "nat_std高(>=1.3)": nat_std >= 1.3,
        "R4:p>=60&ex12&w<=3": cond_R4,
        "R1:p>=65&ex12": cond_R1,
        "p>=60&ex12": (p1 >= 0.60) & (b1_ex_rank <= 2),
        "p>=60&風<=3": (p1 >= 0.60) & (wind <= 3),
        "p>=60&展示1位": (p1 >= 0.60) & (b1_ex_rank == 1),
        "p<55&展示1-2位": (p1 < 0.55) & (b1_ex_rank <= 2),
        "B1以下&展示1-2位": (b1_grade <= 2) & (b1_ex_rank <= 2),
    }

    explore_bets = [
        ("2複1", [flat_leg(qui1, ret_qui, hit_qui)]),
        ("2複2", [flat_leg(qui2, ret_qui, hit_qui)]),
        ("2単1", [flat_leg(exa1, ret_exa, hit_exa)]),
        ("2単2", [flat_leg(exa2, ret_exa, hit_exa)]),
        ("3複1", [flat_leg(trio1, ret_trio, hit_trio)]),
        ("3複2", [flat_leg(trio2, ret_trio, hit_trio)]),
        ("3単3", [flat_leg(tri3, ret_tri, hit_tri)]),
        ("2複1+3単2", [flat_leg(qui1, ret_qui, hit_qui), flat_leg(tri2, ret_tri, hit_tri)]),
        ("2複2+3複1", [flat_leg(qui2, ret_qui, hit_qui), flat_leg(trio1, ret_trio, hit_trio)]),
        ("軸1:3単1-1-3", [flat_leg(fm_b1_1_1_3, ret_tri, hit_tri)]),
    ]

    matrix_rows = []
    consistent_winners = []
    for cname, cmask in explore_conds.items():
        tm = train_all & cmask
        vm = test_all & cmask
        ve = test_ex7 & cmask
        row = {"cond": cname, "train_r": int(tm.sum()), "test_r": int(vm.sum()), "test_ex7_r": int(ve.sum()), "bets": {}}
        for bname, blegs in explore_bets:
            r_tr = eval_multi_leg(dates, blegs, tm, bname, boot=100)
            r_te = eval_multi_leg(dates, blegs, vm, bname, boot=200)
            r_ex7 = eval_multi_leg(dates, blegs, ve, bname, boot=100)
            row["bets"][bname] = {
                "tr_roi": r_tr["roi"], "te_roi": r_te["roi"], "ex7_roi": r_ex7["roi"],
                "te_hit": r_te["hit"], "tr_hit": r_tr["hit"],
            }
            if int(tm.sum()) >= 100 and int(vm.sum()) >= 100:
                min_roi = min(r_tr["roi"], r_te["roi"])
                consistent_winners.append((min_roi, (r_tr["roi"] + r_te["roi"]) / 2.0, cname, bname, int(tm.sum()), int(vm.sum()), r_tr["roi"], r_te["roi"], r_ex7["roi"], r_te["hit"]))
        matrix_rows.append(row)

    print("\n  [Train>=100R & Test>=100R で Train/Test 両方強い条件×券種 TOP 20 (min(Tr,Te) ROI順)]")
    consistent_winners.sort(key=lambda x: (-x[0], -x[1]))
    for item in consistent_winners[:20]:
        min_r, avg_r, cname, bname, trn, ten, tr_roi, te_roi, ex7_roi, te_hit = item
        print(
            f"    {cname:<20s} × {bname:<11s} | Tr={tr_roi*100:5.1f}%({trn:4d}R) "
            f"| Te={te_roi*100:5.1f}%({ten:4d}R, 的中{te_hit*100:4.1f}%) | ex7={ex7_roi*100:5.1f}% | min={min_r*100:5.1f}%"
        )

    # ============================================================
    # 5. モデル感度チェック (all_no_wind L2=0.05) - 主要戦略のみ
    # ============================================================
    print("\n=== 5. モデル感度チェック (all_no_wind L2=0.05 @ R4) ===")
    qui2_nw = np.argsort(-P_qui_nw, axis=1)[:, :2]
    qui1_nw = np.argsort(-P_qui_nw, axis=1)[:, :1]
    trio1_nw = np.argsort(-P_trio_nw, axis=1)[:, :1]
    tri2_nw = np.argsort(-P_tri_nw, axis=1)[:, :2]
    tri3_nw = np.argsort(-P_tri_nw, axis=1)[:, :3]
    exa1_nw = np.argsort(-P_exa_nw, axis=1)[:, :1]
    nw_checks = [
        ("2連複 2点 [基準]", [flat_leg(qui2_nw, ret_qui, hit_qui)]),
        ("2連複 1点", [flat_leg(qui1_nw, ret_qui, hit_qui)]),
        ("2連単 1点", [flat_leg(exa1_nw, ret_exa, hit_exa)]),
        ("3連複 1点", [flat_leg(trio1_nw, ret_trio, hit_trio)]),
        ("3連単 3点", [flat_leg(tri3_nw, ret_tri, hit_tri)]),
        ("2連複1+3連単2 (3点)", [flat_leg(qui1_nw, ret_qui, hit_qui), flat_leg(tri2_nw, ret_tri, hit_tri)]),
        ("2連複2+3連複1 (3点)", [flat_leg(qui2_nw, ret_qui, hit_qui), flat_leg(trio1_nw, ret_trio, hit_trio)]),
    ]
    nw_results = {"R4_test_all": [], "R4_test_ex7000": []}
    for nlabel, nlegs in nw_checks:
        ra = eval_multi_leg(dates, nlegs, test_all & cond_R4_nw, nlabel, boot=1000)
        re = eval_multi_leg(dates, nlegs, test_ex7 & cond_R4_nw, nlabel, boot=1000)
        nw_results["R4_test_all"].append(ra)
        nw_results["R4_test_ex7000"].append(re)
        print(f"  {nlabel:<24s} | TeR={ra['races']:3d} 的中={ra['hit']*100:5.2f}% ROI={ra['roi']*100:6.2f}% | ex7={re['roi']*100:6.2f}%")

    # 保存
    out = {
        "venue": "下関 (19)",
        "model": "all_combined_l2_0.05 (train_all)",
        "train_period": "2024-12-01..2025-12-31",
        "test_period": "2026-01-01..2026-12-10",
        "counts": {
            "train_all": int(train_all.sum()),
            "train_ex7000": int(train_ex7.sum()),
            "test_all": int(test_all.sum()),
            "test_ex7000": int(test_ex7.sum()),
            "R4_train_all": int((train_all & cond_R4).sum()),
            "R4_test_all": int((test_all & cond_R4).sum()),
            "R4_test_ex7000": int((test_ex7 & cond_R4).sum()),
        },
        "strategies": strategy_results,
        "exacta_order_confidence": order_results,
        "allocations": alloc_results,
        "explore_matrix": matrix_rows,
        "consistent_winners_top20": [
            {
                "min_roi": round(x[0], 4), "avg_roi": round(x[1], 4), "cond": x[2], "bet": x[3],
                "train_r": x[4], "test_r": x[5], "train_roi": x[6], "test_roi": x[7],
                "test_ex7_roi": x[8], "test_hit": x[9],
            }
            for x in consistent_winners[:20]
        ],
        "sensitivity_all_no_wind": nw_results,
    }
    out_path = data_dir / "reports" / "shimonoseki_betting_study.json"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\nSaved full JSON results to {out_path}")


if __name__ == "__main__":
    main()
