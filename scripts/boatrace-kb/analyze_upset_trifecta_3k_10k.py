"""荒れる三連単（3,000〜10,000円帯）を拾う新方向の傾向分析。

そそ提案（2026-12-30）:
  - 三連単払戻 3,000〜10,000 円のレースに絞り、そのレースの三連複払戻・三連複人気を分析
  - 荒れやすいレース場（1号艇勝率が低い場）をデータ駆動（Train期間）で選定
  - 朝（〜11:59）・昼（12:00〜16:59）・夜（17:00〜）の時間帯別で集計
  - 事前観測できる代理指標で 3,000〜10,000 円帯に入りやすいレースを事前選別できるか検証
  - 期間分離（Train: 2024-12-01〜2025-12-31 / Test: 2026-01-01〜2026-12-10）で再現確認
  - 実購入・本番重み変更は一切行わない（完全オフライン研究）

注意:
  - `kb-research`（114,348レース・740日分）には事前オッズ時系列は未収録。
    確定払戻・確定人気は結果後しか分からないため、予測モデルの入力には一切使わない。

usage:
  python scripts/boatrace-kb/analyze_upset_trifecta_3k_10k.py [KB_RESEARCH_DIR]
"""
from __future__ import annotations

import json
import pathlib
import sys
from typing import Any

import numpy as np
import pandas as pd
from sklearn.impute import SimpleImputer
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

DEFAULT_DATA_DIR = pathlib.Path(
    r"C:\#Project\Server\TurfLab-data\boatrace-research\kb-research"
)
DEFAULT_OUT_JSON = (
    DEFAULT_DATA_DIR / "reports" / "upset_trifecta_3k_10k_20261230.json"
)
DEFAULT_OUT_MD = (
    pathlib.Path(__file__).resolve().parents[2]
    / "docs"
    / "research"
    / "boatrace-upset-trifecta-3k-10k.md"
)

TRAIN_END = "2025-12-31"
TEST_START = "2026-01-01"

VENUE_NAMES = {
    "01": "桐生", "02": "戸田", "03": "江戸川", "04": "平和島", "05": "多摩川", "06": "浜名湖",
    "07": "蒲郡", "08": "常滑", "09": "津", "10": "三国", "11": "びわこ", "12": "住之江",
    "13": "尼崎", "14": "鳴門", "15": "丸亀", "16": "児島", "17": "宮島", "18": "徳山",
    "19": "下関", "20": "若松", "21": "芦屋", "22": "福岡", "23": "唐津", "24": "大村",
}

USER_CANDIDATE_VENUES = ["02", "03", "16", "11", "22", "15"]  # 戸田・江戸川・児島・びわこ・福岡・丸亀
TIME_BAND_ORDER = ["morning", "day", "night"]
TIME_BAND_LABEL = {
    "morning": "朝 (~11:59)",
    "day": "昼 (12:00-16:59)",
    "night": "夜 (17:00~)",
}


def cutoff_to_band(cutoff: str) -> str:
    hh = int(str(cutoff)[:2])
    if hh < 12:
        return "morning"
    if hh < 17:
        return "day"
    return "night"


def normalize_key_cols(df: pd.DataFrame) -> pd.DataFrame:
    df = df.copy()
    df["date"] = pd.to_datetime(df["date"]).dt.strftime("%Y-%m-%d")
    df["venue"] = df["venue"].astype(str).str.zfill(2)
    df["rno"] = df["rno"].astype(int)
    return df


def load_dataset(data_dir: pathlib.Path) -> tuple[pd.DataFrame, dict[str, int]]:
    races = normalize_key_cols(pd.read_parquet(data_dir / "parsed" / "races.parquet"))
    payouts = normalize_key_cols(pd.read_parquet(data_dir / "parsed" / "payouts.parquet"))
    entries = normalize_key_cols(
        pd.read_parquet(
            data_dir / "parsed" / "entries.parquet",
            columns=["date", "venue", "rno", "boat", "finish"],
        )
    )
    feat_cols = [
        "date", "venue", "rno", "boat",
        "pre_grade", "pre_nat_win", "pre_motor_2", "pre_r_st",
        "pre_b1_nat_win", "pre_b1_rc_win", "pre_b1_rc_st",
        "pre_b1_rc_l_sashi", "pre_b1_rc_l_makuri", "pre_b1_grade",
        "pre_race_a1", "pre_race_natwin_std", "pre_race_maefuke",
        "pre_max_other_natwin",
        "pre_rt_final", "pre_rt_semi", "pre_rt_special", "pre_rt_yosen",
        "ex_rank", "ex_rel", "ex_spread", "ex_std",
        "wind", "wave", "ex_wind_sin", "ex_wind_cos",
    ]
    feats = normalize_key_cols(
        pd.read_parquet(data_dir / "features.parquet", columns=feat_cols)
    )

    stats: dict[str, int] = {"races_raw": int(len(races))}

    # 同着（同一レースで複数払戻行）は厳密比較のため除外し、件数を記録する
    def single_payout(bet: str) -> tuple[pd.DataFrame, int]:
        sub = payouts[payouts["bet"] == bet].copy()
        cnt = sub.groupby(["date", "venue", "rno"]).size()
        dup_races = int((cnt > 1).sum())
        single_keys = cnt[cnt == 1].index
        sub = sub.set_index(["date", "venue", "rno"]).loc[single_keys].reset_index()
        sub = sub[sub["amount"].notna() & sub["pop"].notna()].copy()
        sub["pop"] = sub["pop"].astype(int)
        sub["amount"] = sub["amount"].astype(float)
        return sub[["date", "venue", "rno", "combo", "amount", "pop"]], dup_races

    tri, dup_tri = single_payout("trifecta")
    trio, dup_trio = single_payout("trio")
    stats["trifecta_dup_excluded"] = dup_tri
    stats["trio_dup_excluded"] = dup_trio

    tri = tri.rename(columns={"combo": "tri_combo", "amount": "tri_pay", "pop": "tri_pop"})
    trio = trio.rename(columns={"combo": "trio_combo", "amount": "trio_pay", "pop": "trio_pop"})

    # 1号艇着順（事後集計用）
    b1_fin = entries[entries["boat"] == 1][["date", "venue", "rno", "finish"]].rename(
        columns={"finish": "b1_finish"}
    )

    # レース単位の事前集計特徴量（grade / motor / nat_win / ex_rank）
    is_other = feats["boat"] != 1
    feats["is_b_grade"] = feats["pre_grade"].isin([1, 2]).astype(float)
    feats["is_b2_grade"] = (feats["pre_grade"] == 1).astype(float)
    feats["other_motor2"] = np.where(is_other, feats["pre_motor_2"], np.nan)
    feats["other_natwin_mean"] = np.where(is_other, feats["pre_nat_win"], np.nan)
    feats["other_ex_min"] = np.where(is_other, feats["ex_rel"], np.nan)

    race_agg = (
        feats.groupby(["date", "venue", "rno"], sort=False)
        .agg(
            pre_race_b_cnt=("is_b_grade", "sum"),
            pre_race_b2_cnt=("is_b2_grade", "sum"),
            pre_other_motor2_max=("other_motor2", "max"),
            pre_other_natwin_mean=("other_natwin_mean", "mean"),
            pre_ex_min_other=("other_ex_min", "min"),
        )
        .reset_index()
    )

    b1_feat = feats[feats["boat"] == 1].drop(
        columns=[
            "boat", "pre_grade", "pre_nat_win", "is_b_grade", "is_b2_grade",
            "other_motor2", "other_natwin_mean", "other_ex_min",
        ]
    ).rename(
        columns={
            "pre_motor_2": "b1_motor_2",
            "pre_r_st": "b1_r_st",
            "ex_rank": "b1_ex_rank",
            "ex_rel": "b1_ex_rel",
        }
    )

    df = (
        races[["date", "venue", "rno", "cutoff", "meet_day", "distance", "weather", "wind_dir", "kimarite"]]
        .merge(b1_fin, on=["date", "venue", "rno"], how="left")
        .merge(tri, on=["date", "venue", "rno"], how="inner")
        .merge(trio, on=["date", "venue", "rno"], how="inner")
        .merge(b1_feat, on=["date", "venue", "rno"], how="inner")
        .merge(race_agg, on=["date", "venue", "rno"], how="inner")
    )

    # 派生列
    df["venue_name"] = df["venue"].map(VENUE_NAMES)
    df["time_band"] = df["cutoff"].map(cutoff_to_band)
    df["period"] = np.where(df["date"] <= TRAIN_END, "train", "test")
    df["b1_win"] = (df["b1_finish"] == 1).astype(float)
    df["y_3k_10k"] = ((df["tri_pay"] >= 3000) & (df["tri_pay"] <= 10000)).astype(int)
    df["y_ge_3k"] = (df["tri_pay"] >= 3000).astype(int)
    df["y_gt_10k"] = (df["tri_pay"] > 10000).astype(int)
    df["y_lt_3k"] = (df["tri_pay"] < 3000).astype(int)

    # 事前特徴量の差分系
    df["b1_minus_max_other_natwin"] = df["pre_b1_nat_win"] - df["pre_max_other_natwin"]
    df["b1_minus_mean_other_natwin"] = df["pre_b1_nat_win"] - df["pre_other_natwin_mean"]
    df["b1_minus_max_other_motor2"] = df["b1_motor_2"] - df["pre_other_motor2_max"]
    df["b1_ex_gap_best_other"] = df["b1_ex_rel"] - df["pre_ex_min_other"]
    df["b1_is_b"] = df["pre_b1_grade"].isin([1, 2]).astype(float)
    df["b1_is_a1"] = (df["pre_b1_grade"] == 4).astype(float)
    df["is_morning"] = (df["time_band"] == "morning").astype(float)
    df["is_night"] = (df["time_band"] == "night").astype(float)
    df["abs_ex_wind_sin"] = df["ex_wind_sin"].abs()

    # 1着艇番（三連単comboの先頭数字）
    df["win_boat"] = df["tri_combo"].astype(str).str.slice(0, 1)

    stats["valid_races"] = int(len(df))
    stats["train_races"] = int((df["period"] == "train").sum())
    stats["test_races"] = int((df["period"] == "test").sum())
    stats["train_days"] = int(df.loc[df["period"] == "train", "date"].nunique())
    stats["test_days"] = int(df.loc[df["period"] == "test", "date"].nunique())
    stats["date_min"] = str(df["date"].min())
    stats["date_max"] = str(df["date"].max())
    return df, stats


def venue_table(df: pd.DataFrame) -> pd.DataFrame:
    g = (
        df.groupby(["venue", "venue_name"], as_index=False)
        .agg(
            n=("tri_pay", "size"),
            b1_win=("b1_win", "mean"),
            r_3k_10k=("y_3k_10k", "mean"),
            n_3k_10k=("y_3k_10k", "sum"),
            r_gt_10k=("y_gt_10k", "mean"),
            r_ge_3k=("y_ge_3k", "mean"),
            tri_med=("tri_pay", "median"),
            tri_mean=("tri_pay", "mean"),
        )
        .sort_values("b1_win", ascending=True)
        .reset_index(drop=True)
    )
    return g


def summarize_3k_10k(df: pd.DataFrame) -> dict[str, Any]:
    n_all = int(len(df))
    sub = df[df["y_3k_10k"] == 1]
    n_sub = int(len(sub))
    if n_sub == 0:
        return {"n_all": n_all, "n_3k_10k": 0}

    trio_pay = sub["trio_pay"]
    trio_pop = sub["trio_pop"]
    tri_pop = sub["tri_pop"]

    pop_bins = {
        "1-3": float(((trio_pop >= 1) & (trio_pop <= 3)).mean()),
        "4-6": float(((trio_pop >= 4) & (trio_pop <= 6)).mean()),
        "7-10": float(((trio_pop >= 7) & (trio_pop <= 10)).mean()),
        "11-15": float(((trio_pop >= 11) & (trio_pop <= 15)).mean()),
        "16-20": float(((trio_pop >= 16) & (trio_pop <= 20)).mean()),
    }
    pop_counts = {
        str(k): {"count": int(v), "share": float(v / n_sub)}
        for k, v in trio_pop.value_counts().sort_index().items()
    }

    trio_pay_bins = {
        "<1000": float((trio_pay < 1000).mean()),
        "1000-1999": float(((trio_pay >= 1000) & (trio_pay < 2000)).mean()),
        "2000-2999": float(((trio_pay >= 2000) & (trio_pay < 3000)).mean()),
        "3000-4999": float(((trio_pay >= 3000) & (trio_pay < 5000)).mean()),
        ">=5000": float((trio_pay >= 5000).mean()),
    }

    tri_sub_bands = {
        "3000-4999": int(((sub["tri_pay"] >= 3000) & (sub["tri_pay"] < 5000)).sum()),
        "5000-7499": int(((sub["tri_pay"] >= 5000) & (sub["tri_pay"] < 7500)).sum()),
        "7500-10000": int(((sub["tri_pay"] >= 7500) & (sub["tri_pay"] <= 10000)).sum()),
    }

    tri_pop_bins = {
        "1-10": float(((tri_pop >= 1) & (tri_pop <= 10)).mean()),
        "11-20": float(((tri_pop >= 11) & (tri_pop <= 20)).mean()),
        "21-30": float(((tri_pop >= 21) & (tri_pop <= 30)).mean()),
        "31-45": float(((tri_pop >= 31) & (tri_pop <= 45)).mean()),
        "46+": float((tri_pop >= 46).mean()),
    }

    b1_fin = sub["b1_finish"]
    b1_finish_dist = {
        "1st": float((b1_fin == 1).mean()),
        "2nd": float((b1_fin == 2).mean()),
        "3rd": float((b1_fin == 3).mean()),
        "out": float((b1_fin.isna() | (b1_fin >= 4)).mean()),
    }

    kimarite_dist = {
        str(k): float(v)
        for k, v in sub["kimarite"].fillna("不明").value_counts(normalize=True).head(6).items()
    }
    win_boat_dist = {
        str(k): float(v)
        for k, v in sub["win_boat"].value_counts(normalize=True).sort_index().items()
    }

    return {
        "n_all": n_all,
        "n_lt_3k": int((df["y_lt_3k"] == 1).sum()),
        "n_3k_10k": n_sub,
        "n_gt_10k": int((df["y_gt_10k"] == 1).sum()),
        "rate_lt_3k": float(df["y_lt_3k"].mean()),
        "rate_3k_10k": float(df["y_3k_10k"].mean()),
        "rate_gt_10k": float(df["y_gt_10k"].mean()),
        "rate_ge_3k": float(df["y_ge_3k"].mean()),
        "b1_win_all": float(df["b1_win"].mean()),
        "tri_sub_bands": tri_sub_bands,
        "tri_pay_mean": float(sub["tri_pay"].mean()),
        "tri_pay_median": float(sub["tri_pay"].median()),
        "trio_pay_mean": float(trio_pay.mean()),
        "trio_pay_median": float(trio_pay.median()),
        "trio_pay_p10": float(np.percentile(trio_pay, 10)),
        "trio_pay_p25": float(np.percentile(trio_pay, 25)),
        "trio_pay_p75": float(np.percentile(trio_pay, 75)),
        "trio_pay_p90": float(np.percentile(trio_pay, 90)),
        "trio_pay_bins": trio_pay_bins,
        "trio_pop_mean": float(trio_pop.mean()),
        "trio_pop_median": float(trio_pop.median()),
        "trio_pop_p25": float(np.percentile(trio_pop, 25)),
        "trio_pop_p75": float(np.percentile(trio_pop, 75)),
        "trio_pop_p90": float(np.percentile(trio_pop, 90)),
        "trio_pop_bins": pop_bins,
        "trio_pop_counts": pop_counts,
        "tri_pop_mean": float(tri_pop.mean()),
        "tri_pop_median": float(tri_pop.median()),
        "tri_pop_bins": tri_pop_bins,
        "b1_finish_dist": b1_finish_dist,
        "kimarite_dist": kimarite_dist,
        "win_boat_dist": win_boat_dist,
    }


def trio_pop_vs_trifecta_band(df: pd.DataFrame) -> dict[str, dict[str, Any]]:
    """比較用: 三連単 <3000 / 3000-10000 / >10000 ごとの三連複払戻・人気。"""
    out: dict[str, dict[str, Any]] = {}
    for label, mask in [
        ("<3000", df["y_lt_3k"] == 1),
        ("3000-10000", df["y_3k_10k"] == 1),
        (">10000", df["y_gt_10k"] == 1),
    ]:
        s = df[mask]
        out[label] = {
            "n": int(len(s)),
            "share": float(len(s) / len(df)) if len(df) else 0.0,
            "trio_pay_median": float(s["trio_pay"].median()),
            "trio_pay_mean": float(s["trio_pay"].mean()),
            "trio_pop_median": float(s["trio_pop"].median()),
            "trio_pop_mean": float(s["trio_pop"].mean()),
            "trio_pop_le6": float((s["trio_pop"] <= 6).mean()),
            "trio_pop_7_10": float(((s["trio_pop"] >= 7) & (s["trio_pop"] <= 10)).mean()),
            "trio_pop_ge11": float((s["trio_pop"] >= 11).mean()),
            "tri_pop_median": float(s["tri_pop"].median()),
        }
    return out


def time_band_summary(df: pd.DataFrame) -> list[dict[str, Any]]:
    rows = []
    for tb in TIME_BAND_ORDER:
        sub = df[df["time_band"] == tb]
        s = summarize_3k_10k(sub)
        rows.append(
            {
                "time_band": tb,
                "label": TIME_BAND_LABEL[tb],
                "n_all": s["n_all"],
                "n_3k_10k": s["n_3k_10k"],
                "b1_win_all": s.get("b1_win_all", 0.0),
                "rate_3k_10k": s.get("rate_3k_10k", 0.0),
                "rate_gt_10k": s.get("rate_gt_10k", 0.0),
                "trio_pay_median": s.get("trio_pay_median", 0.0),
                "trio_pay_mean": s.get("trio_pay_mean", 0.0),
                "trio_pop_median": s.get("trio_pop_median", 0.0),
                "trio_pop_mean": s.get("trio_pop_mean", 0.0),
                "trio_pop_le6": s.get("trio_pop_bins", {}).get("1-3", 0.0)
                + s.get("trio_pop_bins", {}).get("4-6", 0.0),
                "trio_pop_7_10": s.get("trio_pop_bins", {}).get("7-10", 0.0),
                "trio_pop_ge11": s.get("trio_pop_bins", {}).get("11-15", 0.0)
                + s.get("trio_pop_bins", {}).get("16-20", 0.0),
            }
        )
    return rows


def venue_time_cross(df: pd.DataFrame, venues: list[str]) -> list[dict[str, Any]]:
    rows = []
    for v in venues:
        for tb in TIME_BAND_ORDER:
            sub = df[(df["venue"] == v) & (df["time_band"] == tb)]
            if len(sub) < 30:
                continue
            s = summarize_3k_10k(sub)
            rows.append(
                {
                    "venue": v,
                    "venue_name": VENUE_NAMES[v],
                    "time_band": tb,
                    "n_all": s["n_all"],
                    "n_3k_10k": s["n_3k_10k"],
                    "b1_win_all": s["b1_win_all"],
                    "rate_3k_10k": s["rate_3k_10k"],
                    "rate_gt_10k": s["rate_gt_10k"],
                    "trio_pay_median": s["trio_pay_median"],
                    "trio_pop_median": s["trio_pop_median"],
                }
            )
    return rows


def build_model_matrix(
    df: pd.DataFrame, include_exhibition: bool
) -> tuple[pd.DataFrame, list[str]]:
    base_cols = [
        "pre_b1_nat_win",
        "pre_b1_rc_win",
        "pre_b1_rc_st",
        "pre_b1_rc_l_sashi",
        "pre_b1_rc_l_makuri",
        "b1_is_b",
        "b1_is_a1",
        "pre_race_a1",
        "pre_race_b_cnt",
        "pre_race_natwin_std",
        "b1_minus_max_other_natwin",
        "b1_minus_mean_other_natwin",
        "b1_minus_max_other_motor2",
        "pre_race_maefuke",
        "rno",
        "meet_day",
        "is_morning",
        "is_night",
        "pre_rt_final",
        "pre_rt_semi",
        "pre_rt_special",
        "pre_rt_yosen",
    ]
    ex_cols = [
        "b1_ex_rank",
        "b1_ex_rel",
        "b1_ex_gap_best_other",
        "ex_spread",
        "ex_std",
        "wind",
        "wave",
        "ex_wind_cos",
        "abs_ex_wind_sin",
    ]
    cols = base_cols + (ex_cols if include_exhibition else [])
    X = df[cols].copy()
    # 場one-hot（全24場固定）
    for v in sorted(VENUE_NAMES.keys()):
        X[f"venue_{v}"] = (df["venue"] == v).astype(float)
    return X, cols


def eval_predictions(
    df_eval: pd.DataFrame,
    scores: np.ndarray,
    target_col: str,
    label: str,
    coef_list: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    y = df_eval[target_col].to_numpy()
    auc = float(roc_auc_score(y, scores))
    base_rate = float(y.mean())
    base_3k_10k = float(df_eval["y_3k_10k"].mean())
    base_gt_10k = float(df_eval["y_gt_10k"].mean())

    buckets = {}
    for pct in [10, 20, 30, 50]:
        thr = float(np.percentile(scores, 100 - pct))
        m = scores >= thr
        sub = df_eval[m]
        sub_3k = sub[sub["y_3k_10k"] == 1]
        buckets[f"top_{pct}pct"] = {
            "n": int(m.sum()),
            "rate_target": float(y[m].mean()),
            "lift_target": float(y[m].mean() / base_rate) if base_rate > 0 else 0.0,
            "rate_3k_10k": float(sub["y_3k_10k"].mean()),
            "lift_3k_10k": float(sub["y_3k_10k"].mean() / base_3k_10k) if base_3k_10k > 0 else 0.0,
            "rate_gt_10k": float(sub["y_gt_10k"].mean()),
            "lift_gt_10k": float(sub["y_gt_10k"].mean() / base_gt_10k) if base_gt_10k > 0 else 0.0,
            "b1_win": float(sub["b1_win"].mean()),
            "trio_pop_median_in_3k10k": float(sub_3k["trio_pop"].median()) if len(sub_3k) else 0.0,
            "trio_pop_le6_in_3k10k": float((sub_3k["trio_pop"] <= 6).mean()) if len(sub_3k) else 0.0,
            "trio_pop_ge11_in_3k10k": float((sub_3k["trio_pop"] >= 11).mean()) if len(sub_3k) else 0.0,
        }

    # bottom 30% も比較として
    thr_b = float(np.percentile(scores, 30))
    mb = scores <= thr_b
    buckets["bottom_30pct"] = {
        "n": int(mb.sum()),
        "rate_3k_10k": float(df_eval.loc[mb, "y_3k_10k"].mean()),
        "rate_gt_10k": float(df_eval.loc[mb, "y_gt_10k"].mean()),
        "b1_win": float(df_eval.loc[mb, "b1_win"].mean()),
    }

    res: dict[str, Any] = {
        "label": label,
        "target": target_col,
        "n_eval": int(len(df_eval)),
        "base_rate_target": base_rate,
        "base_rate_3k_10k": base_3k_10k,
        "base_rate_gt_10k": base_gt_10k,
        "auc": auc,
        "buckets": buckets,
    }
    if coef_list is not None:
        res["top_coef"] = coef_list
    return res


def run_logit_experiment(
    df_train: pd.DataFrame,
    df_test_all: pd.DataFrame,
    df_test_sel: pd.DataFrame,
    target_col: str,
    include_exhibition: bool,
    tag: str,
) -> dict[str, Any]:
    X_tr, feat_names = build_model_matrix(df_train, include_exhibition)
    y_tr = df_train[target_col].to_numpy()
    pipe = make_pipeline(
        SimpleImputer(strategy="median"),
        StandardScaler(),
        LogisticRegression(C=0.2, max_iter=500),
    )
    pipe.fit(X_tr, y_tr)

    coef = pipe.named_steps["logisticregression"].coef_[0]
    pairs = sorted(
        zip(X_tr.columns, coef),
        key=lambda x: abs(x[1]),
        reverse=True,
    )
    coef_list = [
        {"feature": str(name), "coef": float(val)}
        for name, val in pairs
        if name in feat_names
    ][:15]

    p_test_all = pipe.predict_proba(build_model_matrix(df_test_all, include_exhibition)[0])[:, 1]
    p_test_sel = pipe.predict_proba(build_model_matrix(df_test_sel, include_exhibition)[0])[:, 1]

    return {
        "tag": tag,
        "include_exhibition": include_exhibition,
        "target": target_col,
        "n_train": int(len(df_train)),
        "top_coef": coef_list,
        "test_all": eval_predictions(df_test_all, p_test_all, target_col, f"{tag}_test_all"),
        "test_sel6": eval_predictions(df_test_sel, p_test_sel, target_col, f"{tag}_test_sel6"),
    }


def rule_checks(df_train: pd.DataFrame, df_test: pd.DataFrame) -> list[dict[str, Any]]:
    """現場で解釈しやすい単体・複合ルール（すべて事前観測指標）の再現確認。"""
    rules: list[tuple[str, Any]] = [
        ("全体ベースライン", lambda d: np.ones(len(d), dtype=bool)),
        ("1号艇がB級(B1/B2)", lambda d: d["b1_is_b"] == 1),
        ("1号艇全国勝率 < 5.0", lambda d: d["pre_b1_nat_win"] < 5.0),
        ("1号艇勝率 - 外枠最大勝率 <= -1.0", lambda d: d["b1_minus_max_other_natwin"] <= -1.0),
        ("1号艇コース別勝率 < 40%", lambda d: d["pre_b1_rc_win"] < 0.40),
        ("1号艇がA1以外 & 外枠にA1あり", lambda d: (d["b1_is_a1"] == 0) & (d["pre_race_a1"] >= 1)),
        ("1号艇展示 4位以下", lambda d: d["b1_ex_rank"] >= 4),
        ("1号艇展示 5-6位", lambda d: d["b1_ex_rank"] >= 5),
        ("風速 >= 4m", lambda d: d["wind"] >= 4),
        ("風速 >= 5m", lambda d: d["wind"] >= 5),
        ("波高 >= 5cm", lambda d: d["wave"] >= 5),
        ("1号艇勝率<5.0 & 展示4位以下", lambda d: (d["pre_b1_nat_win"] < 5.0) & (d["b1_ex_rank"] >= 4)),
        ("1号艇勝率-外最大<=-1.0 & 展示4位以下", lambda d: (d["b1_minus_max_other_natwin"] <= -1.0) & (d["b1_ex_rank"] >= 4)),
        ("1号艇B級 & 外枠A1あり & 展示4位以下", lambda d: (d["b1_is_b"] == 1) & (d["pre_race_a1"] >= 1) & (d["b1_ex_rank"] >= 4)),
        ("1号艇B級 & 風速>=4m", lambda d: (d["b1_is_b"] == 1) & (d["wind"] >= 4)),
        ("朝 & 1号艇B級", lambda d: (d["time_band"] == "morning") & (d["b1_is_b"] == 1)),
        ("夜 & 1号艇B級", lambda d: (d["time_band"] == "night") & (d["b1_is_b"] == 1)),
    ]
    out = []
    base_tr = float(df_train["y_3k_10k"].mean())
    base_te = float(df_test["y_3k_10k"].mean())
    for name, fn in rules:
        mtr = np.asarray(fn(df_train), dtype=bool)
        mte = np.asarray(fn(df_test), dtype=bool)
        tr_sub = df_train[mtr]
        te_sub = df_test[mte]
        tr_3k = tr_sub[tr_sub["y_3k_10k"] == 1]
        te_3k = te_sub[te_sub["y_3k_10k"] == 1]
        out.append(
            {
                "rule": name,
                "train_n": int(mtr.sum()),
                "train_share": float(mtr.mean()),
                "train_b1_win": float(tr_sub["b1_win"].mean()) if len(tr_sub) else 0.0,
                "train_r_3k_10k": float(tr_sub["y_3k_10k"].mean()) if len(tr_sub) else 0.0,
                "train_lift": float(tr_sub["y_3k_10k"].mean() / base_tr) if len(tr_sub) and base_tr else 0.0,
                "train_r_gt_10k": float(tr_sub["y_gt_10k"].mean()) if len(tr_sub) else 0.0,
                "train_trio_pop_med": float(tr_3k["trio_pop"].median()) if len(tr_3k) else 0.0,
                "test_n": int(mte.sum()),
                "test_share": float(mte.mean()),
                "test_b1_win": float(te_sub["b1_win"].mean()) if len(te_sub) else 0.0,
                "test_r_3k_10k": float(te_sub["y_3k_10k"].mean()) if len(te_sub) else 0.0,
                "test_lift": float(te_sub["y_3k_10k"].mean() / base_te) if len(te_sub) and base_te else 0.0,
                "test_r_gt_10k": float(te_sub["y_gt_10k"].mean()) if len(te_sub) else 0.0,
                "test_trio_pop_med": float(te_3k["trio_pop"].median()) if len(te_3k) else 0.0,
            }
        )
    return out


def pct(x: float) -> str:
    return f"{x * 100:.1f}%"


def yen(x: float) -> str:
    return f"{x:,.0f}円"


def build_markdown(res: dict[str, Any]) -> str:
    meta = res["meta"]
    sel6_names = "・".join(VENUE_NAMES[v] for v in res["selected_top6_venues"])
    cand_names = "・".join(VENUE_NAMES[v] for v in USER_CANDIDATE_VENUES)

    lines: list[str] = []
    lines += [
        "# 荒れる三連単（3,000〜10,000円帯）の傾向分析と事前選別検証",
        "",
        "- 提案: そそ（2026-12-30）",
        "- 対象データ: `TurfLab-data/boatrace-research/kb-research`（公式B/K解析済みParquet）",
        f"- 期間: **{meta['date_min']} 〜 {meta['date_max']}**（有効 **{meta['valid_races']:,}R**）",
        f"  - Train（前半）: `2024-12-01` 〜 `2025-12-31`（{meta['train_days']}日 / **{meta['train_races']:,}R**）",
        f"  - Test（後半）: `2026-01-01` 〜 `2026-12-10`（{meta['test_days']}日 / **{meta['test_races']:,}R**）",
        f"- 除外: 同着等で払戻行が複数のレース（三連単 {meta['trifecta_dup_excluded']}R / 三連複 {meta['trio_dup_excluded']}R）および払戻・人気欠損",
        "- 安全制約: **オフライン研究のみ。実購入・本番重み変更は一切なし。**",
        "",
        "> **事前オッズに関する重要な制約**: `kb-research`（740日分・114,348R）には締切前オッズ時系列が未収録であり、",
        "> `payouts.parquet` の人気・払戻は確定値（結果後）のみ。したがって本検証では、",
        "> (1) 確定人気・払戻を使った**事後構造分析**（3,000〜10,000円帯で三連複がどう来るか）と、",
        "> (2) **完全に事前観測可能な代理指標のみ**（番組情報・級別・勝率差・展示・気象・時間帯）による**事前選別検証**",
        "> を厳密に分離した。",
        "",
        "---",
        "",
        "## 1. 結論サマリー",
        "",
    ]

    all_s = res["summary_all_full"]
    sel_s = res["summary_sel6_full"]
    sel_tr = res["summary_sel6_train"]
    sel_te = res["summary_sel6_test"]
    m_3k_ex = res["models"]["y_3k_10k_with_ex"]["test_sel6"]
    m_ge_ex = res["models"]["y_ge_3k_with_ex"]["test_sel6"]
    m_3k_pre = res["models"]["y_3k_10k_pre_only"]["test_sel6"]

    lines += [
        f"1. **データ駆動の荒れやすい上位6場（Trainの1号艇1着率ワースト6場）は「{sel6_names}」**。",
        f"   - 候補に挙がった「{cand_names}」のうち、戸田・江戸川はTOP3だが、児島・びわこ・丸亀は中堅〜やや荒れ、福岡はむしろ堅め（1号艇勝率が高い側）だった。",
        f"   - Train選定6場のTest期間での1号艇勝率は **{pct(sel_te['b1_win_all'])}**（全24場平均より明確に低い）で、順位の再現性は高い。",
        f"2. **三連単3,000〜10,000円帯の出現率**: 全24場で **{pct(all_s['rate_3k_10k'])}**（{all_s['n_3k_10k']:,}/{all_s['n_all']:,}R）、選定6場で **{pct(sel_s['rate_3k_10k'])}**（{sel_s['n_3k_10k']:,}/{sel_s['n_all']:,}R）。",
        f"3. **そのときの三連複は「中穴帯が中心」**: 選定6場の3,000〜10,000円帯において、",
        f"   - 三連複払戻: 中央値 **{yen(sel_s['trio_pay_median'])}**（平均 {yen(sel_s['trio_pay_mean'])}、IQR {yen(sel_s['trio_pay_p25'])}〜{yen(sel_s['trio_pay_p75'])}）",
        f"   - 三連複人気: 中央値 **{sel_s['trio_pop_median']:.0f}番人気**（平均 {sel_s['trio_pop_mean']:.2f}番人気）",
        f"   - 1〜6番人気 **{pct(sel_s['trio_pop_bins']['1-3'] + sel_s['trio_pop_bins']['4-6'])}** / 7〜10番人気 **{pct(sel_s['trio_pop_bins']['7-10'])}** / 11番人気以下 **{pct(sel_s['trio_pop_bins']['11-15'] + sel_s['trio_pop_bins']['16-20'])}**",
        f"   - Train / Test でほぼ完全一致（中央値 {sel_tr['trio_pop_median']:.0f}番人気 vs {sel_te['trio_pop_median']:.0f}番人気、三連複中央値 {yen(sel_tr['trio_pay_median'])} vs {yen(sel_te['trio_pay_median'])}）。",
        f"4. **事前選別の限界と可能性（非常に重要）**:",
        f"   - Test選定6場でのロジスティック回帰 AUC は、**「3,000〜10,000円帯ぴったり」で番組のみ `{m_3k_pre['auc']:.3f}` / 展示・気象あり `{m_3k_ex['auc']:.3f}`**。",
        f"   - 一方、**「3,000円以上（万舟含む）」のAUCは展示・気象ありで `{m_ge_ex['auc']:.3f}`** と明確に高い。",
        f"   - 理由: 1号艇が飛ぶ・荒れやすい条件を強くするほど、3,000〜10,000円帯だけでなく **>10,000円（万舟）側にも押し出される** ため（単調ではない）。",
        f"   - ただし実務上、3,000〜10,000円帯狙いの事前選別上位10%（Test選定6場）では3k-10k率が **{pct(m_3k_ex['buckets']['top_10pct']['rate_3k_10k'])}（リフト {m_3k_ex['buckets']['top_10pct']['lift_3k_10k']:.2f}x）** まで上がる。",
        "",
        "---",
        "",
        "## 2. 全24場の荒れ度測定と対象場選定（Train基準）",
        "",
        "Train期間（2024-12-01〜2025-12-31）の1号艇1着率が低い順に全24場を比較。",
        "",
        "| 順位 | 場 | 母数(Tr) | 1号勝率(Tr) | 1号勝率(Te) | 3k-10k率(Tr) | 3k-10k率(Te) | 万舟率(Tr) | 万舟率(Te) | 三連単中央値(Tr) | 区分 |",
        "| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
    ]

    sel_set = set(res["selected_top6_venues"])
    cand_set = set(USER_CANDIDATE_VENUES)
    for i, row in enumerate(res["venues_train_vs_test"], 1):
        tags = []
        if row["venue"] in sel_set:
            tags.append("選定6場")
        if row["venue"] in cand_set:
            tags.append("候補")
        lines.append(
            f"| {i} | {row['venue_name']} ({row['venue']}) | {row['n_tr']:,} | {pct(row['b1_win_tr'])} | {pct(row['b1_win_te'])} | "
            f"{pct(row['r_3k_10k_tr'])} | {pct(row['r_3k_10k_te'])} | {pct(row['r_gt_10k_tr'])} | {pct(row['r_gt_10k_te'])} | "
            f"{yen(row['tri_med_tr'])} | {'/'.join(tags) if tags else '-'} |"
        )

    lines += [
        "",
        f"- **選定6場（データ駆動）**: {sel6_names}",
        f"- **ユーザー例示6場**: {cand_names}（参考集計は下記にも記載）",
        "",
        "---",
        "",
        "## 3. 三連単3,000〜10,000円帯の三連複払戻・人気構造",
        "",
        "### 3-1. 三連単払戻帯ごとの三連複払戻・三連複人気（選定6場・全期間）",
        "",
        "| 三連単帯 | 母数 | 割合 | 三連複中央値 | 三連複平均 | 三連複人気中央値 | 三連複人気平均 | 1-6人気 | 7-10人気 | 11人気以下 | 三連単人気中央値 |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for band in ["<3000", "3000-10000", ">10000"]:
        b = res["band_comparison_sel6_full"][band]
        lines.append(
            f"| {band} | {b['n']:,} | {pct(b['share'])} | {yen(b['trio_pay_median'])} | {yen(b['trio_pay_mean'])} | "
            f"{b['trio_pop_median']:.0f} | {b['trio_pop_mean']:.2f} | {pct(b['trio_pop_le6'])} | {pct(b['trio_pop_7_10'])} | "
            f"{pct(b['trio_pop_ge11'])} | {b['tri_pop_median']:.0f} |"
        )

    lines += [
        "",
        "### 3-2. 3,000〜10,000円帯の期間分離比較（全24場 / 選定6場 / 例示6場）",
        "",
        "| 対象群・期間 | 母数(全体) | 3k-10k母数 | 3k-10k率 | 三連複中央値 | 三連複IQR | 三連複人気中央値 | 1-3人気 | 4-6人気 | 7-10人気 | 11-15人気 | 16-20人気 | 1号艇1着率 |",
        "| --- | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for label, s in [
        ("全24場 (全期間)", res["summary_all_full"]),
        ("全24場 (Train)", res["summary_all_train"]),
        ("全24場 (Test)", res["summary_all_test"]),
        ("選定6場 (全期間)", res["summary_sel6_full"]),
        ("選定6場 (Train)", res["summary_sel6_train"]),
        ("選定6場 (Test)", res["summary_sel6_test"]),
        ("例示6場 (全期間)", res["summary_cand6_full"]),
        ("例示6場 (Train)", res["summary_cand6_train"]),
        ("例示6場 (Test)", res["summary_cand6_test"]),
    ]:
        pb = s["trio_pop_bins"]
        lines.append(
            f"| {label} | {s['n_all']:,} | {s['n_3k_10k']:,} | {pct(s['rate_3k_10k'])} | {yen(s['trio_pay_median'])} | "
            f"{yen(s['trio_pay_p25'])}〜{yen(s['trio_pay_p75'])} | {s['trio_pop_median']:.0f} | "
            f"{pct(pb['1-3'])} | {pct(pb['4-6'])} | {pct(pb['7-10'])} | {pct(pb['11-15'])} | {pct(pb['16-20'])} | "
            f"{pct(s['b1_finish_dist']['1st'])} |"
        )

    lines += [
        "",
        "### 3-3. 3,000〜10,000円帯の三連複人気別分布（選定6場・全期間、1〜20番人気）",
        "",
        "| 三連複人気 | 件数 | 構成比 | 累積構成比 |",
        "| ---: | ---: | ---: | ---: |",
    ]
    cum = 0.0
    for pop_str, info in sel_s["trio_pop_counts"].items():
        cum += info["share"]
        lines.append(f"| {pop_str}番人気 | {info['count']:,} | {pct(info['share'])} | {pct(cum)} |")

    lines += [
        "",
        "### 3-4. 3,000〜10,000円帯の中身（1号艇着順・決まり手・1着艇番 / 選定6場）",
        "",
        f"- **1号艇着順（Train / Test）**: "
        f"1着 {pct(sel_tr['b1_finish_dist']['1st'])} / {pct(sel_te['b1_finish_dist']['1st'])}、"
        f"2着 {pct(sel_tr['b1_finish_dist']['2nd'])} / {pct(sel_te['b1_finish_dist']['2nd'])}、"
        f"3着 {pct(sel_tr['b1_finish_dist']['3rd'])} / {pct(sel_te['b1_finish_dist']['3rd'])}、"
        f"着外 {pct(sel_tr['b1_finish_dist']['out'])} / {pct(sel_te['b1_finish_dist']['out'])}",
        "- **決まり手（全期間）**: "
        + "、".join(f"{k} {pct(v)}" for k, v in sel_s["kimarite_dist"].items()),
        "- **1着艇番（全期間）**: "
        + "、".join(f"{k}号艇 {pct(v)}" for k, v in sel_s["win_boat_dist"].items()),
        "- **三連単人気中央値**: "
        f"{sel_s['tri_pop_median']:.0f}番人気（平均 {sel_s['tri_pop_mean']:.1f}番人気）",
        "",
        "---",
        "",
        "## 4. 朝・昼・夜の時間帯別集計",
        "",
        "### 4-1. 選定6場（Train / Test 比較）",
        "",
        "| 時間帯 | 期間 | 母数 | 3k-10k母数 | 1号勝率 | 3k-10k率 | 万舟率 | 三連複中央値 | 三連複人気中央値 | 1-6人気 | 7-10人気 | 11人気以下 |",
        "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for p_label, key in [("Train", "time_sel6_train"), ("Test", "time_sel6_test")]:
        for r in res[key]:
            lines.append(
                f"| {r['label']} | {p_label} | {r['n_all']:,} | {r['n_3k_10k']:,} | {pct(r['b1_win_all'])} | "
                f"{pct(r['rate_3k_10k'])} | {pct(r['rate_gt_10k'])} | {yen(r['trio_pay_median'])} | "
                f"{r['trio_pop_median']:.0f} | {pct(r['trio_pop_le6'])} | {pct(r['trio_pop_7_10'])} | {pct(r['trio_pop_ge11'])} |"
            )

    lines += [
        "",
        "### 4-2. 全24場（Train / Test 比較）",
        "",
        "| 時間帯 | 期間 | 母数 | 3k-10k母数 | 1号勝率 | 3k-10k率 | 万舟率 | 三連複中央値 | 三連複人気中央値 | 1-6人気 | 7-10人気 | 11人気以下 |",
        "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for p_label, key in [("Train", "time_all_train"), ("Test", "time_all_test")]:
        for r in res[key]:
            lines.append(
                f"| {r['label']} | {p_label} | {r['n_all']:,} | {r['n_3k_10k']:,} | {pct(r['b1_win_all'])} | "
                f"{pct(r['rate_3k_10k'])} | {pct(r['rate_gt_10k'])} | {yen(r['trio_pay_median'])} | "
                f"{r['trio_pop_median']:.0f} | {pct(r['trio_pop_le6'])} | {pct(r['trio_pop_7_10'])} | {pct(r['trio_pop_ge11'])} |"
            )

    lines += [
        "",
        "### 4-3. 選定6場 × 時間帯クロス（全期間、母数30R以上）",
        "",
        "> 戸田・平和島・江戸川はデイ、桐生はナイター、鳴門はモーニング、浜名湖はデイ中心のため、場の構成と時間帯の交絡に注意。",
        "",
        "| 場 | 時間帯 | 母数 | 3k-10k母数 | 1号勝率 | 3k-10k率 | 万舟率 | 三連複中央値 | 三連複人気中央値 |",
        "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for r in res["venue_time_sel6_full"]:
        lines.append(
            f"| {r['venue_name']} | {TIME_BAND_LABEL[r['time_band']]} | {r['n_all']:,} | {r['n_3k_10k']:,} | "
            f"{pct(r['b1_win_all'])} | {pct(r['rate_3k_10k'])} | {pct(r['rate_gt_10k'])} | {yen(r['trio_pay_median'])} | {r['trio_pop_median']:.0f} |"
        )

    lines += [
        "",
        "---",
        "",
        "## 5. 事前観測できる代理指標による事前選別検証（リークなし）",
        "",
        "Train全24場（全レース学習）で L2正則化ロジスティック回帰を学習し、Test期間（2026年）で評価。",
        "確定人気・確定払戻・着順・ST・決まり手は入力から完全除外。",
        "",
        "### 5-1. モデル比較（Test評価）",
        "",
        "| モデル | ターゲット | 特徴量 | 評価対象 | 母数 | AUC | 上位10% 3k-10k率(リフト) | 上位20% 3k-10k率(リフト) | 上位30% 3k-10k率(リフト) | 上位10% 万舟率(リフト) | 下位30% 3k-10k率 |",
        "| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for key, label in [
        ("y_3k_10k_pre_only", "3k-10k狙い"),
        ("y_3k_10k_with_ex", "3k-10k狙い"),
        ("y_ge_3k_pre_only", ">=3000狙い"),
        ("y_ge_3k_with_ex", ">=3000狙い"),
    ]:
        m = res["models"][key]
        feat_lbl = "番組+展示・気象" if m["include_exhibition"] else "番組のみ"
        for ek, elbl in [("test_sel6", "選定6場"), ("test_all", "全24場")]:
            ev = m[ek]
            b10 = ev["buckets"]["top_10pct"]
            b20 = ev["buckets"]["top_20pct"]
            b30 = ev["buckets"]["top_30pct"]
            bot = ev["buckets"]["bottom_30pct"]
            lines.append(
                f"| {label} | `{m['target']}` | {feat_lbl} | {elbl} | {ev['n_eval']:,} | **{ev['auc']:.3f}** | "
                f"{pct(b10['rate_3k_10k'])} ({b10['lift_3k_10k']:.2f}x) | {pct(b20['rate_3k_10k'])} ({b20['lift_3k_10k']:.2f}x) | "
                f"{pct(b30['rate_3k_10k'])} ({b30['lift_3k_10k']:.2f}x) | {pct(b10['rate_gt_10k'])} ({b10['lift_gt_10k']:.2f}x) | "
                f"{pct(bot['rate_3k_10k'])} |"
            )

    lines += [
        "",
        "### 5-2. 効いた事前代理指標（`y_3k_10k` 番組+展示・気象モデルの標準化係数上位）",
        "",
        "| 特徴量 | 標準化係数 | 意味 |",
        "| --- | ---: | --- |",
    ]
    feat_ja = {
        "b1_minus_max_other_natwin": "1号艇勝率 - 外枠最大勝率",
        "pre_b1_nat_win": "1号艇全国勝率",
        "pre_b1_rc_win": "1号艇コース別勝率",
        "b1_ex_rank": "1号艇展示順位",
        "b1_ex_rel": "1号艇展示相対タイム",
        "b1_ex_gap_best_other": "1号艇展示 - 外枠最良展示",
        "pre_race_natwin_std": "出走6艇の勝率ばらつき",
        "b1_minus_mean_other_natwin": "1号艇勝率 - 外枠平均勝率",
        "b1_is_b": "1号艇がB級",
        "b1_is_a1": "1号艇がA1級",
        "pre_race_a1": "A1級人数",
        "pre_race_b_cnt": "B級人数",
        "wind": "風速(m)",
        "wave": "波高(cm)",
        "ex_wind_cos": "追い/向かい風成分",
        "abs_ex_wind_sin": "横風成分(絶対値)",
        "pre_b1_rc_l_makuri": "1号艇の1コース被まくり率",
        "pre_b1_rc_l_sashi": "1号艇の1コース被差し率",
        "pre_b1_rc_st": "1号艇1コース平均ST",
        "b1_minus_max_other_motor2": "1号艇モーター2連率 - 外最大",
        "pre_race_maefuke": "前付け傾向艇数",
        "ex_spread": "展示タイム最大-最小",
        "ex_std": "展示タイム標準偏差",
        "rno": "レース番号",
        "meet_day": "節の日目",
        "is_morning": "朝帯",
        "is_night": "夜帯",
        "pre_rt_final": "優勝戦",
        "pre_rt_semi": "準優勝戦",
        "pre_rt_special": "特賞/選抜等",
        "pre_rt_yosen": "予選",
    }
    for c in res["models"]["y_3k_10k_with_ex"]["top_coef"][:12]:
        lines.append(f"| `{c['feature']}` | {c['coef']:+.4f} | {feat_ja.get(c['feature'], '-')} |")

    lines += [
        "",
        "### 5-3. 現場で使えるシンプル事前ルールの再現確認（選定6場・Train / Test）",
        "",
        "| ルール（事前観測指標） | 母数(Tr) | 3k-10k率(Tr) | リフト(Tr) | 母数(Te) | 3k-10k率(Te) | リフト(Te) | 1号勝率(Te) | 万舟率(Te) | 三連複人気中央値(Te) |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for r in res["rules_sel6"]:
        lines.append(
            f"| {r['rule']} | {r['train_n']:,} | {pct(r['train_r_3k_10k'])} | {r['train_lift']:.2f}x | "
            f"{r['test_n']:,} | {pct(r['test_r_3k_10k'])} | {r['test_lift']:.2f}x | {pct(r['test_b1_win'])} | "
            f"{pct(r['test_r_gt_10k'])} | {r['test_trio_pop_med']:.0f} |"
        )

    lines += [
        "",
        "---",
        "",
        "## 6. 次のアクション候補（研究提案・実装前）",
        "",
        "1. **事前オッズ時系列の蓄積を継続**: 「三連複人気 5〜10番人気帯に絞った買い目設計」を厳密にバックテストするには、確定人気ではなく締切前オッズでの検証が必須。",
        "2. **『3,000円以上』モデルを荒れ判定器に採用**: 3,000〜10,000円ぴったりを直接予測するより、`y_ge_3k`（荒れスコア）の方がAUCが高く単調で安定するため、荒れ判定→買い目フィルタ（過度な大穴カット）の2段構えが合理的。",
        f"3. **場×時間帯×直前展示の組み合わせ検証**: 特に{sel6_names}での「1号艇展示劣位＋外枠勝率上位＋強風」の期待値検証（ただし必ず締切前オッズ取得後に行う）。",
        "",
        "---",
        "",
        "## 7. 再現方法",
        "",
        "```powershell",
        "python scripts/boatrace-kb/analyze_upset_trifecta_3k_10k.py",
        "```",
        "",
    ]
    return "\n".join(lines)


def main() -> None:
    data_dir = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_DATA_DIR
    print(f"Loading dataset from {data_dir} ...")
    df, meta = load_dataset(data_dir)
    print(f"Loaded valid races: {meta['valid_races']:,} (train={meta['train_races']:,}, test={meta['test_races']:,})")

    df_tr = df[df["period"] == "train"].copy()
    df_te = df[df["period"] == "test"].copy()

    # Train基準の荒れ度上位6場を選定
    vt_tr = venue_table(df_tr)
    vt_te = venue_table(df_te)
    selected_top6 = vt_tr["venue"].head(6).tolist()
    print("Selected top6 upset venues (Train b1_win ascending):",
          [f"{v}:{VENUE_NAMES[v]}" for v in selected_top6])

    vt_merge = vt_tr.merge(
        vt_te, on=["venue", "venue_name"], suffixes=("_tr", "_te")
    ).sort_values("b1_win_tr", ascending=True)
    venues_train_vs_test = vt_merge.to_dict(orient="records")

    df_sel = df[df["venue"].isin(selected_top6)].copy()
    df_sel_tr = df_tr[df_tr["venue"].isin(selected_top6)].copy()
    df_sel_te = df_te[df_te["venue"].isin(selected_top6)].copy()

    df_cand = df[df["venue"].isin(USER_CANDIDATE_VENUES)].copy()
    df_cand_tr = df_tr[df_tr["venue"].isin(USER_CANDIDATE_VENUES)].copy()
    df_cand_te = df_te[df_te["venue"].isin(USER_CANDIDATE_VENUES)].copy()

    print("Running pre-race proxy models (Train all 24 venues -> Test all/sel6) ...")
    models = {
        "y_3k_10k_pre_only": run_logit_experiment(
            df_tr, df_te, df_sel_te, "y_3k_10k", False, "y_3k_10k_pre_only"
        ),
        "y_3k_10k_with_ex": run_logit_experiment(
            df_tr, df_te, df_sel_te, "y_3k_10k", True, "y_3k_10k_with_ex"
        ),
        "y_ge_3k_pre_only": run_logit_experiment(
            df_tr, df_te, df_sel_te, "y_ge_3k", False, "y_ge_3k_pre_only"
        ),
        "y_ge_3k_with_ex": run_logit_experiment(
            df_tr, df_te, df_sel_te, "y_ge_3k", True, "y_ge_3k_with_ex"
        ),
    }

    res: dict[str, Any] = {
        "meta": meta,
        "selected_top6_venues": selected_top6,
        "user_candidate_venues": USER_CANDIDATE_VENUES,
        "venues_train_vs_test": venues_train_vs_test,
        "summary_all_full": summarize_3k_10k(df),
        "summary_all_train": summarize_3k_10k(df_tr),
        "summary_all_test": summarize_3k_10k(df_te),
        "summary_sel6_full": summarize_3k_10k(df_sel),
        "summary_sel6_train": summarize_3k_10k(df_sel_tr),
        "summary_sel6_test": summarize_3k_10k(df_sel_te),
        "summary_cand6_full": summarize_3k_10k(df_cand),
        "summary_cand6_train": summarize_3k_10k(df_cand_tr),
        "summary_cand6_test": summarize_3k_10k(df_cand_te),
        "band_comparison_sel6_full": trio_pop_vs_trifecta_band(df_sel),
        "time_all_train": time_band_summary(df_tr),
        "time_all_test": time_band_summary(df_te),
        "time_sel6_train": time_band_summary(df_sel_tr),
        "time_sel6_test": time_band_summary(df_sel_te),
        "venue_time_sel6_full": venue_time_cross(df_sel, selected_top6),
        "models": models,
        "rules_sel6": rule_checks(df_sel_tr, df_sel_te),
    }

    DEFAULT_OUT_JSON.parent.mkdir(parents=True, exist_ok=True)
    DEFAULT_OUT_JSON.write_text(
        json.dumps(res, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    DEFAULT_OUT_MD.parent.mkdir(parents=True, exist_ok=True)
    DEFAULT_OUT_MD.write_text(build_markdown(res), encoding="utf-8")

    print(f"Saved JSON: {DEFAULT_OUT_JSON}")
    print(f"Saved Markdown: {DEFAULT_OUT_MD}")

    # コンソールサマリ
    print("\n=== KEY METRICS (sel6 full) ===")
    s = res["summary_sel6_full"]
    print(f"n_all={s['n_all']:,}, n_3k_10k={s['n_3k_10k']:,} ({pct(s['rate_3k_10k'])})")
    print(f"trio_pay median={yen(s['trio_pay_median'])}, mean={yen(s['trio_pay_mean'])}, IQR={yen(s['trio_pay_p25'])}-{yen(s['trio_pay_p75'])}")
    print(f"trio_pop median={s['trio_pop_median']:.0f}, mean={s['trio_pop_mean']:.2f}, bins={s['trio_pop_bins']}")
    print("\n=== MODEL AUCs (Test sel6) ===")
    for k, m in models.items():
        ev = m["test_sel6"]
        print(f"  {k:20s}: AUC={ev['auc']:.4f} | top10% 3k-10k={pct(ev['buckets']['top_10pct']['rate_3k_10k'])} ({ev['buckets']['top_10pct']['lift_3k_10k']:.2f}x) | top10% >10k={pct(ev['buckets']['top_10pct']['rate_gt_10k'])} ({ev['buckets']['top_10pct']['lift_gt_10k']:.2f}x)")


if __name__ == "__main__":
    main()
