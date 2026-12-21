"""変幻自在モデル（shapeshifter-v1）と全24場「何が当たりやすいか」分析スクリプト。

設計原則（リークゼロ）:
  - Train（モデル学習 & 場別戦略の選定）: 2024-12-01 〜 2025-12-31
  - Test （今年のみ・完全未知データで検証）: 2026-01-01 〜 2026-12-10
  - 展示タイム・当日ST・直前オッズは不使用（番組表・過去実績のみで判定）。
  - 公式払戻精算は既存の Settler（F/L/K返還・不成立対応）を使用。

usage:
  python scripts/boatrace-kb/shapeshifter_model.py [KB_RESEARCH_DIR]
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
PERMS = list(itertools.permutations(range(1, 7), 3))
PERM_IDX = np.array([[a - 1, b - 1, c - 1] for a, b, c in PERMS], dtype=np.int32)
COMBO_NAMES = [f"{a}-{b}-{c}" for a, b, c in PERMS]
COMBO_TO_I = {c: i for i, c in enumerate(COMBO_NAMES)}

VENUE_NAMES = {
    "01": "桐生", "02": "戸田", "03": "江戸川", "04": "平和島", "05": "多摩川", "06": "浜名湖",
    "07": "蒲郡", "08": "常滑", "09": "津", "10": "三国", "11": "びわこ", "12": "住之江",
    "13": "尼崎", "14": "鳴門", "15": "丸亀", "16": "児島", "17": "宮島", "18": "徳山",
    "19": "下関", "20": "若松", "21": "芦屋", "22": "福岡", "23": "唐津", "24": "大村",
}

ENHANCED_COLS = [
    # 4要素ベース
    "pre_nat_win", "pre_loc_win", "pre_motor_2", "pre_grade",
    # 強化特徴量（すべて pre_* = 事前取得可能・リークなし）
    "pre_rc_win", "pre_rc_top3", "pre_rc_st",
    "pre_r120_fpts", "pre_r120_top3", "pre_r_st", "pre_r_fly",
    "pre_m_res", "pre_rv_fpts",
    "pre_v_cwin", "pre_v_ctop3",
    "pre_nat_win_rel", "pre_rc_st_rel", "pre_m_res_rel",
]
FOUR_FACTOR_COLS = ["pre_nat_win", "pre_loc_win", "pre_motor_2", "pre_grade"]


def load_data(data_dir: pathlib.Path):
    cols = list(dict.fromkeys(
        KEY + ["boat", "y_finish", "kimarite"] + FOUR_FACTOR_COLS + ENHANCED_COLS
    ))
    df = pd.read_parquet(data_dir / "features.parquet", columns=cols)
    df["date"] = pd.to_datetime(df["date"])
    df = df.sort_values(KEY + ["boat"]).reset_index(drop=True)
    n_races = len(df) // 6
    assert len(df) == n_races * 6
    boats = df["boat"].to_numpy().reshape(n_races, 6)
    assert np.all(boats == np.arange(1, 7))

    keys = df.iloc[::6][KEY + ["kimarite"]].reset_index(drop=True)
    y_finish = df["y_finish"].to_numpy().reshape(n_races, 6)
    y1 = np.argmax(y_finish == 1, axis=1)
    y2 = np.argmax(y_finish == 2, axis=1)
    y3 = np.argmax(y_finish == 3, axis=1)
    valid = (
        ((y_finish == 1).sum(axis=1) == 1)
        & ((y_finish == 2).sum(axis=1) == 1)
        & ((y_finish == 3).sum(axis=1) == 1)
    )
    raw = {c: df[c].to_numpy(dtype=np.float64).reshape(n_races, 6) for c in ENHANCED_COLS}
    return keys, raw, y1, y2, y3, valid


def build_X(raw: dict, train_mask: np.ndarray, cols: list[str], use_venue_boat1: bool = False, venues=None):
    R = train_mask.shape[0]
    feats = []
    names = []
    # 枠番 one-hot (1号艇基準)
    for b in range(1, 6):
        col = np.zeros((R, 6), dtype=np.float64)
        col[:, b] = 1.0
        feats.append(col)
        names.append(f"boat_{b + 1}")
    # 場別1号艇補正（オプション）
    if use_venue_boat1 and venues is not None:
        vlist = sorted(VENUE_NAMES.keys())
        for v in vlist:
            col = np.zeros((R, 6), dtype=np.float64)
            vm = (venues == v)
            col[vm, 0] = 1.0
            feats.append(col)
            names.append(f"v{v}_b1")
    for k in cols:
        arr = raw[k].copy()
        tr_vals = arr[train_mask]
        mu = np.nanmean(tr_vals)
        sd = np.nanstd(tr_vals)
        if not np.isfinite(sd) or sd == 0:
            sd = 1.0
        arr = np.where(np.isfinite(arr), arr, mu)
        feats.append((arr - mu) / sd)
        names.append(k)
    return np.stack(feats, axis=-1), names


def fit_pl_top1(X: np.ndarray, y1: np.ndarray, l2: float = 5e-4) -> np.ndarray:
    R, _, F = X.shape

    def nll_grad(w):
        u = np.einsum("rbf,f->rb", X, w)
        u = u - u.max(axis=1, keepdims=True)
        e = np.exp(u)
        p = e / e.sum(axis=1, keepdims=True)
        loss = -np.log(np.clip(p[np.arange(R), y1], 1e-12, 1.0)).mean() + 0.5 * l2 * np.sum(w * w)
        diff = p.copy()
        diff[np.arange(R), y1] -= 1.0
        grad = np.einsum("rb,rbf->f", diff, X) / R + l2 * w
        return loss, grad

    res = minimize(nll_grad, np.zeros(F), jac=True, method="L-BFGS-B")
    return res.x


def pl_win_probs(X: np.ndarray, w: np.ndarray) -> np.ndarray:
    u = np.einsum("rbf,f->rb", X, w)
    u = u - u.max(axis=1, keepdims=True)
    e = np.exp(u)
    return e / e.sum(axis=1, keepdims=True)


def pl_trifecta_probs(p: np.ndarray) -> np.ndarray:
    a, b, c = PERM_IDX[:, 0], PERM_IDX[:, 1], PERM_IDX[:, 2]
    pa, pb, pc = p[:, a], p[:, b], p[:, c]
    return pa * (pb / np.clip(1.0 - pa, 1e-12, None)) * (pc / np.clip(1.0 - pa - pb, 1e-12, None))


def eval_logloss(p, P120, y1, y2, y3):
    n = len(y1)
    ll1 = -np.log(np.clip(p[np.arange(n), y1], 1e-12, 1.0)).mean()
    idx_map = {(int(a), int(b), int(c)): i for i, (a, b, c) in enumerate(PERM_IDX)}
    tri_idx = np.array([idx_map[(int(a), int(b), int(c))] for a, b, c in zip(y1, y2, y3)])
    ll3 = -np.log(np.clip(P120[np.arange(n), tri_idx], 1e-12, 1.0)).mean()
    acc1 = (np.argmax(p, axis=1) == y1).mean()
    return float(ll1), float(ll3), float(acc1)


def build_return_matrix(settler: Settler, keys: pd.DataFrame):
    R = len(keys)
    ret = np.zeros((R, 120), dtype=np.float64)
    has = np.zeros(R, dtype=bool)
    win_pay = np.full(R, np.nan, dtype=np.float64)
    kk = keys[KEY].to_numpy()
    for r, k in enumerate(kk):
        k4 = (k[0], k[1], k[2], "trifecta")
        if k4 in settler.void:
            ret[r, :] = 100.0
            has[r] = True
            continue
        if k4 not in settler.pay:
            continue
        has[r] = True
        rb = settler.refund.get((k[0], k[1], k[2]))
        if rb:
            for ci, perm in enumerate(PERMS):
                if any(b in rb for b in perm):
                    ret[r, ci] = 100.0
        for combo, amount in settler.pay[k4].items():
            ci = COMBO_TO_I.get(combo)
            if ci is not None and amount is not None:
                ret[r, ci] = float(amount)
                if np.isnan(win_pay[r]):
                    win_pay[r] = float(amount)
    return ret, has, win_pay


def build_template_picks(p: np.ndarray, P120: np.ndarray):
    """各賭け方テンプレートごとの (combos, active_mask) を返す。"""
    R = p.shape[0]
    p1 = p[:, 0]
    # 2..6号艇の勝率順 (1-indexed)
    others = np.argsort(-p[:, 1:], axis=1) + 2
    # 全6艇の勝率順 (1-indexed)
    all_ord = np.argsort(-p, axis=1) + 1
    top_tri = np.argsort(-P120, axis=1)

    def make_from_fn(fn):
        arr = np.empty((R, len(fn(0))), dtype=np.int32)
        for r in range(R):
            arr[r] = [COMBO_TO_I[c] for c in fn(r)]
        return arr

    # 1. 下関6R型: 1頭本線4 + 逆転2
    shimo6 = make_from_fn(lambda r: [
        f"1-{others[r,0]}-{others[r,1]}", f"1-{others[r,0]}-{others[r,2]}",
        f"1-{others[r,1]}-{others[r,0]}", f"1-{others[r,1]}-{others[r,2]}",
        f"{others[r,0]}-1-{others[r,1]}", f"{others[r,0]}-1-{others[r,2]}",
    ])
    # 2. 1頭固定4点 (nige4)
    nige4 = make_from_fn(lambda r: [
        f"1-{others[r,0]}-{others[r,1]}", f"1-{others[r,0]}-{others[r,2]}",
        f"1-{others[r,1]}-{others[r,0]}", f"1-{others[r,1]}-{others[r,2]}",
    ])
    # 3. 1-a軸流し4点
    nagashi4 = make_from_fn(lambda r: [
        f"1-{others[r,0]}-{others[r,1]}", f"1-{others[r,0]}-{others[r,2]}",
        f"1-{others[r,0]}-{others[r,3]}", f"1-{others[r,1]}-{others[r,0]}",
    ])
    # 4. 逆転寄り4点 (1頭2点 + 相手頭2点)
    gyaku4 = make_from_fn(lambda r: [
        f"1-{others[r,0]}-{others[r,1]}", f"1-{others[r,1]}-{others[r,0]}",
        f"{others[r,0]}-1-{others[r,1]}", f"{others[r,0]}-1-{others[r,2]}",
    ])
    # 5. 上位3艇BOX (6点)
    box3 = make_from_fn(lambda r: [
        f"{x}-{y}-{z}" for x, y, z in itertools.permutations(all_ord[r, :3].tolist(), 3)
    ])
    # 6. 非イン狙い2点 (1が1着じゃない時＝上位2艇頭で1を2/3着) / 確率上位4点のうち1頭以外
    soto4 = make_from_fn(lambda r: [
        f"{others[r,0]}-{others[r,1]}-1", f"{others[r,0]}-1-{others[r,1]}",
        f"{others[r,0]}-{others[r,1]}-{others[r,2]}", f"{others[r,1]}-{others[r,0]}-1",
    ])

    all_true = np.ones(R, dtype=bool)
    p1_60 = p1 >= 0.60
    p1_65 = p1 >= 0.65
    p1_low = p1 < 0.50

    return {
        "top6": (top_tri[:, :6], all_true),
        "top3": (top_tri[:, :3], all_true),
        "top1": (top_tri[:, :1], all_true),
        "shimo6": (shimo6, all_true),
        "nige4": (nige4, all_true),
        "nagashi4": (nagashi4, all_true),
        "gyaku4": (gyaku4, all_true),
        "box3": (box3, all_true),
        "soto4_lowp1": (soto4, p1_low),
        "p60_shimo6": (shimo6, p1_60),
        "p65_shimo6": (shimo6, p1_65),
        "p65_top3": (top_tri[:, :3], p1_65),
        "p60_nige4": (nige4, p1_60),
    }


def eval_picks(ret_mat, picks, active_mask):
    sub = np.where(active_mask)[0]
    if len(sub) == 0:
        return dict(races=0, stake=0.0, ret=0.0, hit=0.0, roi=0.0, se=1.0)
    k = picks.shape[1]
    raw_pay = ret_mat[sub[:, None], picks[sub]]
    rets = raw_pay.sum(axis=1)
    stake = k * 100.0
    total_stake = stake * len(sub)
    total_ret = float(rets.sum())
    hit = float((raw_pay > 100.0).any(axis=1).mean())
    roi = total_ret / total_stake
    # レース別リターン比率の標準誤差（選択時の過学習防止用）
    race_roi = rets / stake
    se = float(race_roi.std(ddof=1) / np.sqrt(len(sub))) if len(sub) > 1 else 1.0
    return dict(races=int(len(sub)), stake=float(total_stake), ret=total_ret, hit=hit, roi=roi, se=se)


def venue_tendency_report(keys: pd.DataFrame, y1: np.ndarray, win_pay: np.ndarray, mask: np.ndarray):
    rows = []
    sub_keys = keys[mask].reset_index(drop=True)
    sub_y1 = y1[mask]
    sub_pay = win_pay[mask]
    for v in sorted(VENUE_NAMES.keys()):
        vm = sub_keys["venue"].to_numpy() == v
        n = int(vm.sum())
        if n == 0:
            continue
        ys = sub_y1[vm]
        km = sub_keys["kimarite"].to_numpy()[vm]
        pays = sub_pay[vm]
        pays = pays[np.isfinite(pays)]
        rows.append({
            "venue": v,
            "name": VENUE_NAMES[v],
            "races": n,
            "b1_win": round(float((ys == 0).mean()), 4),
            "b2_win": round(float((ys == 1).mean()), 4),
            "b3_win": round(float((ys == 2).mean()), 4),
            "b4_win": round(float((ys == 3).mean()), 4),
            "b56_win": round(float((ys >= 4).mean()), 4),
            "k_nige": round(float((km == "逃げ").mean()), 4),
            "k_sashi": round(float((km == "差し").mean()), 4),
            "k_makuri": round(float((km == "まくり").mean()), 4),
            "k_msashi": round(float((km == "まくり差し").mean()), 4),
            "k_nuki": round(float((km == "抜き").mean()), 4),
            "pay_mean": int(round(float(pays.mean()))) if len(pays) else 0,
            "pay_median": int(round(float(np.median(pays)))) if len(pays) else 0,
            "under_1000": round(float((pays < 1000).mean()), 4) if len(pays) else 0.0,
            "mid_1000_4999": round(float(((pays >= 1000) & (pays < 5000)).mean()), 4) if len(pays) else 0.0,
            "man_10000": round(float((pays >= 10000).mean()), 4) if len(pays) else 0.0,
        })
    return pd.DataFrame(rows).sort_values("b1_win", ascending=False).reset_index(drop=True)


def run_portfolio_test(dates, venues, ret_mat, has_pay, templates, assignment: dict[str, str], label: str):
    """場別割り当て assignment[venue] = template_name (or 'skip') でTest期間を一括精算."""
    R = len(dates)
    stakes = np.zeros(R, dtype=np.float64)
    rets = np.zeros(R, dtype=np.float64)
    hits = np.zeros(R, dtype=bool)
    used = np.zeros(R, dtype=bool)

    for v, tpl in assignment.items():
        if tpl == "skip":
            continue
        picks, active = templates[tpl]
        vm = (venues == v) & has_pay & active
        sub = np.where(vm)[0]
        if len(sub) == 0:
            continue
        k = picks.shape[1]
        raw_pay = ret_mat[sub[:, None], picks[sub]]
        stakes[sub] = k * 100.0
        rets[sub] = raw_pay.sum(axis=1)
        hits[sub] = (raw_pay > 100.0).any(axis=1)
        used[sub] = True

    sub = np.where(used)[0]
    if len(sub) == 0:
        return dict(label=label, races=0, roi=0.0, hit=0.0, profit=0)
    return summarize(dates[sub], stakes[sub], rets[sub], hits[sub], label=label, boot=2000, seed=42)


def main():
    data_dir = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_DATA_DIR
    print(f"Loading data from {data_dir} ...")
    keys, raw, y1, y2, y3, valid = load_data(data_dir)
    dates = keys["date"].to_numpy()
    venues = keys["venue"].to_numpy()
    train_mask = valid & (dates < np.datetime64("2026-01-01"))
    test_mask = valid & (dates >= np.datetime64("2026-01-01"))
    print(f"Valid Train (〜2025): {train_mask.sum():,} | Valid Test (2026年): {test_mask.sum():,}")

    # ---- モデル学習比較: 4要素 vs 強化モデル（+場別1号艇補正）
    print("\n=== モデル精度比較 (Test: 2026年のみ) ===")
    X4, _ = build_X(raw, train_mask, FOUR_FACTOR_COLS, use_venue_boat1=False)
    w4 = fit_pl_top1(X4[train_mask], y1[train_mask], l2=1e-4)
    p4_te = pl_win_probs(X4[test_mask], w4)
    P4_te = pl_trifecta_probs(p4_te)
    ll1_4, ll3_4, acc_4 = eval_logloss(p4_te, P4_te, y1[test_mask], y2[test_mask], y3[test_mask])
    print(f"  4f-baseline      | top1 LL={ll1_4:.4f} | tri LL={ll3_4:.4f} | top1 Acc={acc_4:.4f}")

    Xe, names_e = build_X(raw, train_mask, ENHANCED_COLS, use_venue_boat1=True, venues=venues)
    we = fit_pl_top1(Xe[train_mask], y1[train_mask], l2=5e-4)
    pe_tr = pl_win_probs(Xe[train_mask], we)
    Pe_tr = pl_trifecta_probs(pe_tr)
    pe_te = pl_win_probs(Xe[test_mask], we)
    Pe_te = pl_trifecta_probs(pe_te)
    ll1_e, ll3_e, acc_e = eval_logloss(pe_te, Pe_te, y1[test_mask], y2[test_mask], y3[test_mask])
    print(f"  shapeshifter-enh | top1 LL={ll1_e:.4f} | tri LL={ll3_e:.4f} | top1 Acc={acc_e:.4f}")

    # ---- 公式払戻
    print("\nLoading official payouts via Settler ...")
    settler = Settler(str(data_dir / "parsed"))
    tr_keys = keys[train_mask].reset_index(drop=True)
    te_keys = keys[test_mask].reset_index(drop=True)
    ret_tr, has_tr, _ = build_return_matrix(settler, tr_keys)
    ret_te, has_te, pay_te = build_return_matrix(settler, te_keys)
    tr_venues = tr_keys["venue"].to_numpy()
    te_venues = te_keys["venue"].to_numpy()
    te_dates = te_keys["date"].to_numpy()
    print(f"Payouts | Train: {has_tr.sum():,} | Test(2026): {has_te.sum():,}")

    # ---- 1. 今年（2026年）のレース場別「何が当たりやすいか」傾向レポート
    df_tend = venue_tendency_report(te_keys, y1[test_mask], pay_te, has_te)
    print("\n=== レース場別「何が当たりやすいか」(2026年実績・1号艇1着率降順) ===")
    print(f"{'場':<6} {'R数':>5} {'1着1':>6} {'1着2':>5} {'1着3':>5} {'1着4':>5} {'5-6':>5} {'逃げ':>5} {'差し':>5} {'捲り':>5} {'捲差':>5} {'中央円':>6} {'鉄板%':>6} {'万舟%':>6}")
    for _, r in df_tend.iterrows():
        print(
            f"{r['name']:<6} {r['races']:5d} {r['b1_win']*100:5.1f}% {r['b2_win']*100:4.1f}% {r['b3_win']*100:4.1f}% "
            f"{r['b4_win']*100:4.1f}% {r['b56_win']*100:4.1f}% {r['k_nige']*100:4.1f}% {r['k_sashi']*100:4.1f}% "
            f"{r['k_makuri']*100:4.1f}% {r['k_msashi']*100:4.1f}% {r['pay_median']:6d} {r['under_1000']*100:5.1f}% {r['man_10000']*100:5.1f}%"
        )

    # ---- 2. テンプレート作成（Train選定 → Test検証）
    tpl_tr = build_template_picks(pe_tr, Pe_tr)
    tpl_te = build_template_picks(pe_te, Pe_te)
    tpl4_te = build_template_picks(p4_te, P4_te)

    # 場別戦略セレクター（Train期間のみで選ぶ！Testは一切見ない）
    all_v = sorted(VENUE_NAMES.keys())
    assign_best_raw = {}      # Train最高ROI（最低R数200以上）
    assign_best_cons = {}     # Train保守的スコア (ROI - 0.5 * SE) 最大
    assign_best_skip = {}     # 保守的スコア < 0.78 の場は見送り (skip)
    venue_plan_rows = []

    print("\n=== 変幻自在モデル: Train(〜2025)で選定した場別戦略 → 今年(2026)の未知検証 ===")
    print(f"{'場':<6} {'採用戦略(保守)':<13} {'TrROI':>6} {'2026R':>5} {'2026的中':>7} {'2026ROI':>7} {'損益':>10}")
    for v in all_v:
        vname = VENUE_NAMES[v]
        vm_tr = (tr_venues == v) & has_tr
        vm_te = (te_venues == v) & has_te

        best_raw = ("shimo6", -1.0)
        best_cons = ("shimo6", -1.0, 0.0)
        for name, (picks, active) in tpl_tr.items():
            st = eval_picks(ret_tr, picks, vm_tr & active)
            if st["races"] < 200:
                continue
            if st["roi"] > best_raw[1]:
                best_raw = (name, st["roi"])
            score = st["roi"] - 0.5 * st["se"]
            if score > best_cons[1]:
                best_cons = (name, score, st["roi"])

        chosen = best_cons[0]
        assign_best_raw[v] = best_raw[0]
        assign_best_cons[v] = chosen
        assign_best_skip[v] = chosen if best_cons[1] >= 0.78 else "skip"

        # Test(2026)の成績を記録（検証専用）
        picks_te, active_te = tpl_te[chosen]
        st_te = eval_picks(ret_te, picks_te, vm_te & active_te)
        print(
            f"{vname:<6} {chosen:<13} {best_cons[2]*100:5.1f}% {st_te['races']:5d} "
            f"{st_te['hit']*100:6.1f}% {st_te['roi']*100:6.2f}% {int(st_te['ret']-st_te['stake']):+10,d}円"
        )
        venue_plan_rows.append({
            "venue": v,
            "name": vname,
            "strategy_raw": best_raw[0],
            "strategy_conservative": chosen,
            "strategy_with_skip": assign_best_skip[v],
            "train_roi": round(best_cons[2], 4),
            "train_conservative_score": round(best_cons[1], 4),
            "test_2026_races": st_te["races"],
            "test_2026_hit": round(st_te["hit"], 4),
            "test_2026_roi": round(st_te["roi"], 4),
            "test_2026_profit": int(st_te["ret"] - st_te["stake"]),
        })

    # ---- 3. 全体比較（今年 2026年のみ）
    print("\n=== モデル・戦略 全体比較（Test: 今年 2026-01-01 〜 2026-12-10） ===")
    comparisons = [
        ("4要素ベース 一律下関6R型", tpl4_te, {v: "shimo6" for v in all_v}),
        ("新モデル 一律確率上位6点", tpl_te, {v: "top6" for v in all_v}),
        ("新モデル 一律確率上位3点", tpl_te, {v: "top3" for v in all_v}),
        ("新モデル 一律確率上位1点", tpl_te, {v: "top1" for v in all_v}),
        ("新モデル 一律下関6R型", tpl_te, {v: "shimo6" for v in all_v}),
        ("新モデル 一律p65_shimo6", tpl_te, {v: "p65_shimo6" for v in all_v}),
        ("新モデル 一律p65_top3", tpl_te, {v: "p65_top3" for v in all_v}),
        ("変幻自在 (Train最高ROI)", tpl_te, assign_best_raw),
        ("変幻自在 (Train保守スコア)", tpl_te, assign_best_cons),
        ("変幻自在 (保守+見送りあり)", tpl_te, assign_best_skip),
    ]
    comp_results = []
    for label, tpls, assign in comparisons:
        res = run_portfolio_test(te_dates, te_venues, ret_te, has_te, tpls, assign, label)
        comp_results.append(res)
        print(
            f"  {label:<26s} | R={res['races']:6,d} | 的中={res['hit']*100:5.2f}% "
            f"| ROI={res['roi']*100:6.2f}% (95%CI {res['roi_lo']*100:5.1f}〜{res['roi_hi']*100:5.1f}%) "
            f"| 損益={res['profit']:+10,d}円 | 最大DD={res['max_dd']:9,d}円"
        )

    # 保存
    out_dir = data_dir / "reports"
    out_dir.mkdir(parents=True, exist_ok=True)
    summary = {
        "train_period": "2024-12-01..2025-12-31",
        "test_period": "2026-01-01..2026-12-10",
        "models": {
            "4f_baseline": {"top1_ll": ll1_4, "tri_ll": ll3_4, "top1_acc": acc_4},
            "shapeshifter_enhanced": {"top1_ll": ll1_e, "tri_ll": ll3_e, "top1_acc": acc_e},
        },
        "venue_tendency_2026": df_tend.to_dict(orient="records"),
        "venue_strategies": venue_plan_rows,
        "comparisons_2026": comp_results,
    }
    (out_dir / "shapeshifter_v1_2026.json").write_text(
        json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    print(f"\nSaved full summary to {out_dir / 'shapeshifter_v1_2026.json'}")


if __name__ == "__main__":
    main()
