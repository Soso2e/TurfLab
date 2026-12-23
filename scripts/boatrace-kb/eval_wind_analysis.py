"""風速・風向き条件別の1号艇勝率・単勝回収率・3連単イン逃げ率の集計スクリプト.

データソース:
  - TurfLab-data/boatrace-research/kb-research/parsed/races.parquet
  - TurfLab-data/boatrace-research/kb-research/parsed/payouts.parquet

既存モデル（4要素ベースライン PR #204）および夜間検証は一切変更しない。

usage:
  python scripts/boatrace-kb/eval_wind_analysis.py
  python scripts/boatrace-kb/eval_wind_analysis.py --year 2026 --out report.json
"""

from __future__ import annotations

import argparse
import json
import pathlib
from typing import Dict, List, Tuple

import numpy as np
import pandas as pd


def wind_speed_band(w: float) -> str:
    if pd.isna(w):
        return "未取得"
    if w == 0:
        return "0m(無風)"
    if w <= 2:
        return "1-2m"
    if w <= 4:
        return "3-4m"
    if w <= 6:
        return "5-6m"
    return "7m以上"


def bootstrap_ci(
    values: np.ndarray, n_boot: int = 1000, seed: int = 42
) -> Tuple[float, float]:
    if len(values) < 20:
        m = float(np.mean(values)) if len(values) else 0.0
        return (m, m)
    rng = np.random.default_rng(seed)
    idx = rng.integers(0, len(values), size=(n_boot, len(values)))
    means = values[idx].mean(axis=1)
    lo, hi = np.percentile(means, [2.5, 97.5])
    return (float(lo), float(hi))


def summarize_group(df: pd.DataFrame, group_col: str, order: List[str] | None = None) -> List[dict]:
    rows = []
    keys = order if order else sorted(df[group_col].dropna().unique().tolist())
    for k in keys:
        sub = df[df[group_col] == k]
        n = len(sub)
        if n == 0:
            continue
        win1 = sub["boat1_win"].to_numpy(dtype=float)
        ret = sub["win1_return"].to_numpy(dtype=float)  # 100円当たり払戻（不的中0）
        roi_arr = ret / 100.0
        lo, hi = bootstrap_ci(roi_arr, n_boot=500, seed=42)
        rows.append(
            {
                "group": str(k),
                "races": int(n),
                "boat1_win_rate": round(float(win1.mean()), 4),
                "boat1_win_roi": round(float(roi_arr.mean()), 4),
                "roi_ci95_lo": round(lo, 4),
                "roi_ci95_hi": round(hi, 4),
                "avg_win1_payout": round(float(ret[win1 > 0].mean()), 1) if (win1 > 0).any() else None,
                "avg_wave_cm": round(float(sub["wave"].mean()), 2) if sub["wave"].notna().any() else None,
                "avg_wind_m": round(float(sub["wind"].mean()), 2) if sub["wind"].notna().any() else None,
                "trifecta_boat1_avg_payout": (
                    round(float(sub.loc[win1 > 0, "trifecta_payout"].mean()), 1)
                    if (win1 > 0).any() and sub["trifecta_payout"].notna().any()
                    else None
                ),
            }
        )
    return rows


def build_dataset(data_dir: pathlib.Path, year: int | None = None) -> pd.DataFrame:
    kb_dir = data_dir / "boatrace-research" / "kb-research" / "parsed"
    races = pd.read_parquet(kb_dir / "races.parquet")
    payouts = pd.read_parquet(kb_dir / "payouts.parquet")

    races["date_dt"] = pd.to_datetime(races["date"])
    if year is not None:
        races = races[races["date_dt"].dt.year == year].copy()

    # 単勝の公式払戻（1号艇が1着のレースのみ行が存在する）
    win_p = payouts[payouts["bet"] == "win"].copy()
    win1_p = (
        win_p[win_p["combo"].astype(str) == "1"]
        .groupby(["date", "venue", "rno"], as_index=False)["amount"]
        .sum()
        .rename(columns={"amount": "win1_return"})
    )
    # 3連単の公式払戻（1レースに複数同着の場合は最大/合計ではなく平均参考）
    tri_p = payouts[payouts["bet"] == "trifecta"].copy()
    tri_p["head_boat"] = tri_p["combo"].astype(str).str.split("-").str[0]
    tri_first = (
        tri_p.groupby(["date", "venue", "rno"], as_index=False)
        .agg(trifecta_payout=("amount", "first"), trifecta_head=("head_boat", "first"))
    )

    df = races.merge(win1_p, on=["date", "venue", "rno"], how="left")
    df = df.merge(tri_first, on=["date", "venue", "rno"], how="left")

    # 結果（3連単払戻）が存在するレースのみ対象
    df = df[df["trifecta_payout"].notna()].copy()
    df["win1_return"] = df["win1_return"].fillna(0.0)
    df["boat1_win"] = (df["trifecta_head"] == "1").astype(int)
    df["wind_band"] = df["wind"].apply(wind_speed_band)
    df["wind_dir_clean"] = df["wind_dir"].fillna("未取得").astype(str)
    return df


def main() -> None:
    parser = argparse.ArgumentParser(description="風速・風向き別の1号艇勝率/単勝ROI集計")
    parser.add_argument(
        "--data-dir",
        type=pathlib.Path,
        default=pathlib.Path(r"C:\#Project\Server\TurfLab-data"),
    )
    parser.add_argument("--year", type=int, default=None, help="指定するとその年のみ集計")
    parser.add_argument(
        "--out",
        type=pathlib.Path,
        default=pathlib.Path(
            r"C:\#Project\Server\TurfLab-data\boatrace-research\kb-research\reports\wind_analysis.json"
        ),
    )
    args = parser.parse_args()

    df_all = build_dataset(args.data_dir, year=args.year)
    band_order = ["0m(無風)", "1-2m", "3-4m", "5-6m", "7m以上", "未取得"]
    dir_order = ["無風", "北", "北東", "東", "南東", "南", "南西", "西", "北西", "未取得"]

    strong = df_all[df_all["wind"] >= 4].copy()
    strong_by_dir = summarize_group(strong, "wind_dir_clean", dir_order)

    report = {
        "period": {
            "year_filter": args.year,
            "date_min": str(df_all["date"].min()),
            "date_max": str(df_all["date"].max()),
            "total_races": int(len(df_all)),
            "overall_boat1_win_rate": round(float(df_all["boat1_win"].mean()), 4),
            "overall_boat1_win_roi": round(float((df_all["win1_return"] / 100.0).mean()), 4),
        },
        "by_wind_speed": summarize_group(df_all, "wind_band", band_order),
        "by_wind_direction": summarize_group(df_all, "wind_dir_clean", dir_order),
        "strong_wind_ge4m_by_direction": strong_by_dir,
        "notes": [
            "wind / wind_dir / wave は races.parquet（公式確定時観測値）を使用。",
            "単勝ROIは全レースで1号艇単勝100円均等購入時の公式払戻ベース（95%CIは500回ブートストラップ）。",
            "競艇場ごとにコース方位が異なるため、本集計の『風向き』は絶対8方位。場別の追い風/向かい風変換には24場の方位定義テーブルが別途必要。",
        ],
    }

    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
