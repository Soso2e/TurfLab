"""4要素ベースライン（6点買い）のレース場別（全24場）バックテスト分析。

既存 eval_four_factor_6pt.py と同じ Train/Test 分割・同じモデルを使用し、
全24ボートレース場ごとの的中率・ROI・95%CI・1着的中率・実際の1号艇1着率を集計する。

usage:
  python scripts/boatrace-kb/eval_four_factor_by_venue.py [KB_RESEARCH_DIR]
"""
import json
import pathlib
import sys
import numpy as np
import pandas as pd

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from settle import Settler  # noqa: E402
from evalkit import summarize  # noqa: E402
from eval_four_factor_6pt import (  # noqa: E402
    DEFAULT_DATA_DIR,
    build_features,
    build_return_matrix_trifecta,
    fit_pl_top1,
    load_race_arrays,
    pl_trifecta_probs,
    pl_win_probs,
    select_boat1_pattern_6,
)

# 場コード→場名の対応（features.parquet の venue が文字列ならそのまま使う）
VENUE_NAMES = {
    "01": "桐生", "02": "戸田", "03": "江戸川", "04": "平和島", "05": "多摩川", "06": "浜名湖",
    "07": "蒲郡", "08": "常滑", "09": "津", "10": "三国", "11": "びわこ", "12": "住之江",
    "13": "尼崎", "14": "鳴門", "15": "丸亀", "16": "児島", "17": "宮島", "18": "徳山",
    "19": "下関", "20": "若松", "21": "芦屋", "22": "福岡", "23": "唐津", "24": "大村",
}


def venue_label(v) -> str:
    s = str(v)
    if s in VENUE_NAMES:
        return VENUE_NAMES[s]
    if s.isdigit() and s.zfill(2) in VENUE_NAMES:
        return VENUE_NAMES[s.zfill(2)]
    return s


def summarize_subset(dates, pick_idx, ret_mat, mask, label):
    sub = np.where(mask)[0]
    if len(sub) == 0:
        return dict(label=label, races=0, hit=0.0, roi=0.0, roi_lo=0.0, roi_hi=0.0, profit=0)
    stake = np.full(len(sub), pick_idx.shape[1] * 100.0)
    raw_pay = ret_mat[sub[:, None], pick_idx[sub]]
    rets = raw_pay.sum(axis=1)
    hit = (raw_pay > 100.0).any(axis=1)
    return summarize(dates[sub], stake, rets, hit, label=label, boot=1000, seed=42)


def main():
    data_dir = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_DATA_DIR
    print(f"Loading features from {data_dir} ...")
    keys, raw, y1, y2, y3, valid = load_race_arrays(data_dir)
    dates = keys["date"].to_numpy()
    train_mask = valid & (dates < np.datetime64("2026-01-01"))
    test_mask = valid & (dates >= np.datetime64("2026-01-01"))

    # 全体共通の4要素モデルで学習（リークなし）
    X, _ = build_features(raw, train_mask, "boat_4f")
    w = fit_pl_top1(X[train_mask], y1[train_mask])
    p_test = pl_win_probs(X[test_mask], w)
    P_test = pl_trifecta_probs(p_test)

    settler = Settler(str(data_dir / "parsed"))
    test_keys = keys[test_mask].reset_index(drop=True)
    ret_mat, has_pay = build_return_matrix_trifecta(settler, test_keys)
    test_dates = test_keys["date"].to_numpy()
    test_y1 = y1[test_mask]

    pick_pat6 = select_boat1_pattern_6(p_test)
    pick_top6 = np.argsort(-P_test, axis=1)[:, :6]

    venues = sorted(test_keys["venue"].unique(), key=lambda x: str(x))
    rows_out = []
    for v in venues:
        vm = (test_keys["venue"].to_numpy() == v) & has_pay
        vname = venue_label(v)
        n = int(vm.sum())
        if n == 0:
            continue
        actual_in_win = float((test_y1[vm] == 0).mean())
        top1_acc = float((np.argmax(p_test[vm], axis=1) == test_y1[vm]).mean())

        pat = summarize_subset(test_dates, pick_pat6, ret_mat, vm, f"{vname}_pat6")
        top = summarize_subset(test_dates, pick_top6, ret_mat, vm, f"{vname}_top6")
        p65_mask = vm & (p_test[:, 0] >= 0.65)
        pat65 = summarize_subset(test_dates, pick_pat6, ret_mat, p65_mask, f"{vname}_pat6_p65")

        rows_out.append({
            "venue": str(v),
            "name": vname,
            "races": n,
            "actual_in_win": round(actual_in_win, 4),
            "top1_acc": round(top1_acc, 4),
            "pat6_hit": pat["hit"],
            "pat6_roi": pat["roi"],
            "pat6_roi_lo": pat["roi_lo"],
            "pat6_roi_hi": pat["roi_hi"],
            "pat6_profit": pat["profit"],
            "top6_hit": top["hit"],
            "top6_roi": top["roi"],
            "diff_pat_minus_top": round(pat["roi"] - top["roi"], 4),
            "p65_races": pat65["races"],
            "p65_hit": pat65["hit"],
            "p65_roi": pat65["roi"],
            "p65_roi_lo": pat65["roi_lo"],
            "p65_roi_hi": pat65["roi_hi"],
        })

    df_out = pd.DataFrame(rows_out).sort_values("pat6_roi", ascending=False).reset_index(drop=True)
    print("\n=== レース場別 4要素ベースライン（Test: 2026-01-01〜2026-12-10, 下関6R型 ROI 降順） ===")
    print(f"{'場':<6} {'R数':>5} {'1着1率':>6} {'下6的中':>6} {'下6ROI':>7} {'95%CI':>13} {'上6ROI':>7} {'差':>6} {'p65R':>5} {'p65ROI':>7}")
    for _, r in df_out.iterrows():
        ci = f"{r['pat6_roi_lo']*100:4.1f}-{r['pat6_roi_hi']*100:4.1f}"
        print(
            f"{r['name']:<6} {r['races']:5d} {r['actual_in_win']*100:5.1f}% "
            f"{r['pat6_hit']*100:5.1f}% {r['pat6_roi']*100:6.2f}% [{ci:>10}] "
            f"{r['top6_roi']*100:6.2f}% {r['diff_pat_minus_top']*100:+5.2f} "
            f"{r['p65_races']:5d} {r['p65_roi']*100:6.2f}%"
        )

    out_path = data_dir / "reports" / "four_factor_6pt_by_venue.json"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(df_out.to_dict(orient="records"), ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\nSaved JSON summary to {out_path}")


if __name__ == "__main__":
    main()
