"""4要素ベースライン（枠番・全国/当地勝率・モーター2連対率・級別）の6点買いバックテスト。

リーク防止:
  - Train: 2024-12-01 〜 2025-12-31
  - Test : 2026-01-01 〜 2026-12-10（未知期間）
  - 展示・ST・コース別勝率・今節成績・天候・オッズは一切使用しない。
  - 精算は既存の Settler（公式払戻・F/L/K返還・不成立対応）を使用。

usage:
  python scripts/boatrace-kb/eval_four_factor_6pt.py [KB_RESEARCH_DIR]
"""
import itertools
import json
import pathlib
import sys
import numpy as np
import pandas as pd
from scipy.optimize import minimize

# 同ディレクトリの settle / evalkit を参照
HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from settle import Settler  # noqa: E402
from evalkit import summarize  # noqa: E402

DEFAULT_DATA_DIR = pathlib.Path(r"C:\#Project\Server\TurfLab-data\boatrace-research\kb-research")
KEY = ["date", "venue", "rno"]
PERMS = list(itertools.permutations(range(1, 7), 3))  # 120通り (0-index化は-1)
PERM_IDX = np.array([[a - 1, b - 1, c - 1] for a, b, c in PERMS], dtype=np.int32)
COMBO_NAMES = [f"{a}-{b}-{c}" for a, b, c in PERMS]
FIXED_6_COMBOS = ["1-2-3", "1-2-4", "1-3-2", "1-3-4", "2-1-3", "2-1-4"]
COMBO_TO_I = {c: i for i, c in enumerate(COMBO_NAMES)}
FIXED_6_IDX = np.array([COMBO_TO_I[c] for c in FIXED_6_COMBOS], dtype=np.int32)


def load_race_arrays(data_dir: pathlib.Path):
    cols = KEY + ["boat", "y_finish", "pre_grade", "pre_nat_win", "pre_loc_win", "pre_motor_2"]
    df = pd.read_parquet(data_dir / "features.parquet", columns=cols)
    df["date"] = pd.to_datetime(df["date"])
    df = df.sort_values(KEY + ["boat"]).reset_index(drop=True)

    # 6艇揃っているレースのみ抽出
    n_races = len(df) // 6
    assert len(df) == n_races * 6, "races must have 6 boats"
    boats = df["boat"].to_numpy().reshape(n_races, 6)
    assert np.all(boats == np.arange(1, 7)), "boats must be ordered 1..6"

    keys = df.iloc[::6][KEY].reset_index(drop=True)
    y_finish = df["y_finish"].to_numpy().reshape(n_races, 6)

    # 1..6着が欠けなく存在する有効レース（1着勝者が一意）
    y1 = np.argmax(y_finish == 1, axis=1)
    y2 = np.argmax(y_finish == 2, axis=1)
    y3 = np.argmax(y_finish == 3, axis=1)
    valid = ((y_finish == 1).sum(axis=1) == 1) & ((y_finish == 2).sum(axis=1) == 1) & ((y_finish == 3).sum(axis=1) == 1)

    # 4要素の特徴量 (R, 6, F)
    # 欠損値はレース内平均ではなく学習期間の全体平均で埋める（後で標準化）
    raw = {
        "nat_win": df["pre_nat_win"].to_numpy(dtype=np.float64).reshape(n_races, 6),
        "loc_win": df["pre_loc_win"].to_numpy(dtype=np.float64).reshape(n_races, 6),
        "motor_2": df["pre_motor_2"].to_numpy(dtype=np.float64).reshape(n_races, 6),
        "grade": df["pre_grade"].to_numpy(dtype=np.float64).reshape(n_races, 6),
    }
    return keys, raw, y1, y2, y3, valid


def build_features(raw: dict, train_mask: np.ndarray, mode: str):
    """mode に応じて (R, 6, F) の設計行列を作る。平均・標準偏差は train のみで算出。"""
    R = train_mask.shape[0]
    feats = []
    names = []

    # 枠番 one-hot (1号艇を基準0とし、2〜6号艇)
    for b in range(1, 6):
        col = np.zeros((R, 6), dtype=np.float64)
        col[:, b] = 1.0
        feats.append(col)
        names.append(f"boat_{b + 1}")

    include = {
        "boat_only": [],
        "boat_nat": ["nat_win"],
        "boat_4f": ["nat_win", "loc_win", "motor_2", "grade"],
    }[mode]

    for k in include:
        arr = raw[k].copy()
        tr_vals = arr[train_mask]
        mu = np.nanmean(tr_vals)
        sd = np.nanstd(tr_vals)
        if not np.isfinite(sd) or sd == 0:
            sd = 1.0
        arr = np.where(np.isfinite(arr), arr, mu)
        feats.append((arr - mu) / sd)
        names.append(k)

    X = np.stack(feats, axis=-1)
    return X, names


def fit_pl_top1(X: np.ndarray, y1: np.ndarray, l2: float = 1e-4) -> np.ndarray:
    """1着の条件付きロジット MLE (Plackett-Luce 1着尤度)."""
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
    """(R, 6) 勝率 -> (R, 120) 厳密 Plackett-Luce (Harville) 3連単確率."""
    a, b, c = PERM_IDX[:, 0], PERM_IDX[:, 1], PERM_IDX[:, 2]
    pa = p[:, a]
    pb = p[:, b]
    pc = p[:, c]
    return pa * (pb / np.clip(1.0 - pa, 1e-12, None)) * (pc / np.clip(1.0 - pa - pb, 1e-12, None))


def eval_logloss(p: np.ndarray, P120: np.ndarray, y1: np.ndarray, y2: np.ndarray, y3: np.ndarray):
    n = len(y1)
    ll_top1 = -np.log(np.clip(p[np.arange(n), y1], 1e-12, 1.0)).mean()
    # 実際の3連単インデックス
    idx_map = {(a, b, c): i for i, (a, b, c) in enumerate(PERM_IDX)}
    tri_idx = np.array([idx_map[(int(a), int(b), int(c))] for a, b, c in zip(y1, y2, y3)])
    ll_tri = -np.log(np.clip(P120[np.arange(n), tri_idx], 1e-12, 1.0)).mean()
    top1_acc = (np.argmax(p, axis=1) == y1).mean()
    return float(ll_top1), float(ll_tri), float(top1_acc)


def build_return_matrix_trifecta(settler: Settler, keys: pd.DataFrame):
    """(R, 120) の100円あたり払戻行列と結果有無マスク."""
    R = len(keys)
    ret = np.zeros((R, 120), dtype=np.float64)
    has = np.zeros(R, dtype=bool)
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
    return ret, has


def select_boat1_pattern_6(p: np.ndarray) -> np.ndarray:
    """下関6R型: 1頭固定4点 (1-a-b, 1-a-c, 1-b-a, 1-b-c) + 押さえ2点 (a-1-b, a-1-c).
    相手 a, b, c は 2〜6号艇の勝率(効用)上位3艇。
    """
    R = p.shape[0]
    out = np.empty((R, 6), dtype=np.int32)
    others = p[:, 1:]  # (R, 5) -> 艇番号 2..6
    order = np.argsort(-others, axis=1)[:, :3] + 2  # (R, 3) 1-indexed boat numbers
    for r in range(R):
        a, b, c = int(order[r, 0]), int(order[r, 1]), int(order[r, 2])
        combos = [
            f"1-{a}-{b}",
            f"1-{a}-{c}",
            f"1-{b}-{a}",
            f"1-{b}-{c}",
            f"{a}-1-{b}",
            f"{a}-1-{c}",
        ]
        out[r] = [COMBO_TO_I[x] for x in combos]
    return out


def eval_strategy(label: str, dates, pick_idx: np.ndarray, ret_mat: np.ndarray, mask: np.ndarray):
    sub_idx = np.where(mask)[0]
    n_picks = pick_idx.shape[1]
    stake = np.full(len(sub_idx), n_picks * 100.0)
    rets = ret_mat[sub_idx[:, None], pick_idx[sub_idx]].sum(axis=1)
    # 返還(100円)のみの時は的中扱いしない: 払戻 > 0 かつ (純払戻が100円超 または 返還ではない単発的中)
    # 簡易には、各買い目で返還100円以外の正の払戻があれば的中とする
    raw_pay = ret_mat[sub_idx[:, None], pick_idx[sub_idx]]
    hit = (raw_pay > 100.0).any(axis=1) | ((raw_pay == 100.0).any(axis=1) & (rets > 0) & False)
    return summarize(dates[sub_idx], stake, rets, hit, label=label, boot=1000, seed=42)


def main():
    data_dir = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_DATA_DIR
    print(f"Loading features from {data_dir} ...")
    keys, raw, y1, y2, y3, valid = load_race_arrays(data_dir)
    dates = keys["date"].to_numpy()
    train_mask = valid & (dates < np.datetime64("2026-01-01"))
    test_mask = valid & (dates >= np.datetime64("2026-01-01"))
    print(f"Valid train races: {train_mask.sum():,} | Valid test races: {test_mask.sum():,}")

    # 1. アブレーション: 枠番のみ / 枠番+全国 / 枠番+4要素
    models = {}
    print("\n=== アブレーション (Test: 2026-01-01〜2026-12-10) ===")
    for mode in ["boat_only", "boat_nat", "boat_4f"]:
        X, names = build_features(raw, train_mask, mode)
        w = fit_pl_top1(X[train_mask], y1[train_mask])
        p_test = pl_win_probs(X[test_mask], w)
        P120_test = pl_trifecta_probs(p_test)
        ll1, ll3, acc1 = eval_logloss(p_test, P120_test, y1[test_mask], y2[test_mask], y3[test_mask])
        print(f"  {mode:10s} | top1 LogLoss={ll1:.4f} | tri LogLoss={ll3:.4f} | top1 Acc={acc1:.4f}")
        models[mode] = dict(names=names, w=w.tolist(), p_test=p_test, P120_test=P120_test,
                            ll1=ll1, ll3=ll3, acc1=acc1)

    print("\n--- 4要素モデルの学習済み係数 (標準化後) ---")
    for name, coef in zip(models["boat_4f"]["names"], models["boat_4f"]["w"]):
        print(f"  {name:10s}: {coef:+.4f}")

    # 2. 公式払戻による精算（Test期間のみ）
    print("\nLoading official payouts via Settler ...")
    settler = Settler(str(data_dir / "parsed"))
    test_keys = keys[test_mask].reset_index(drop=True)
    ret_mat, has_pay = build_return_matrix_trifecta(settler, test_keys)
    test_dates = test_keys["date"].to_numpy()
    print(f"Test races with official trifecta payout: {has_pay.sum():,}")

    p4 = models["boat_4f"]["p_test"]
    P4 = models["boat_4f"]["P120_test"]

    pick_fixed6 = np.broadcast_to(FIXED_6_IDX, (len(test_keys), 6)).copy()
    pick_top6 = np.argsort(-P4, axis=1)[:, :6]
    pick_top3 = np.argsort(-P4, axis=1)[:, :3]
    pick_pat6 = select_boat1_pattern_6(p4)
    pick_pat6_nat = select_boat1_pattern_6(models["boat_nat"]["p_test"])

    strategies = [
        ("固定枠順6点 (1-234/2-1-34)", pick_fixed6, has_pay),
        ("4要素 確率上位6点 (全R)", pick_top6, has_pay),
        ("4要素 下関6R型 (全R)", pick_pat6, has_pay),
        ("枠+全国のみ 下関6R型 (全R)", pick_pat6_nat, has_pay),
        ("4要素 確率上位3点 (全R)", pick_top3, has_pay),
        ("4要素 下関6R型 (p1>=0.55)", pick_pat6, has_pay & (p4[:, 0] >= 0.55)),
        ("4要素 下関6R型 (p1>=0.65)", pick_pat6, has_pay & (p4[:, 0] >= 0.65)),
        ("4要素 確率上位6点 (p1>=0.65)", pick_top6, has_pay & (p4[:, 0] >= 0.65)),
    ]

    print("\n=== 仮想購入バックテスト (Test: 2026-01-01〜2026-12-10, 公式払戻精算) ===")
    results = []
    for label, picks, mask in strategies:
        res = eval_strategy(label, test_dates, picks, ret_mat, mask)
        results.append(res)
        print(
            f"  {label:28s} | R={res['races']:6,d} | 的中={res['hit']*100:5.2f}% "
            f"| ROI={res['roi']*100:6.2f}% (95%CI {res['roi_lo']*100:5.1f}〜{res['roi_hi']*100:5.1f}%) "
            f"| 損益={res['profit']:+10,d}円 | 最大DD={res['max_dd']:9,d}円 | 連敗={res['max_lose_streak']}"
        )

    # JSON 結果保存（リポジトリ内の軽量サマリー）
    out_summary = {
        "train_period": "2024-12-01..2025-12-31",
        "test_period": "2026-01-01..2026-12-10",
        "train_races": int(train_mask.sum()),
        "test_races": int(test_mask.sum()),
        "test_races_with_payout": int(has_pay.sum()),
        "ablation": {
            m: {k: v for k, v in d.items() if k not in ("p_test", "P120_test")}
            for m, d in models.items()
        },
        "strategies": results,
    }
    out_path = data_dir / "reports" / "four_factor_6pt_baseline.json"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(out_summary, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\nSaved JSON summary to {out_path}")


if __name__ == "__main__":
    main()
