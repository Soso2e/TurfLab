"""2027-01-02 そそ指示: オッズ比（10番人気オッズ ÷ 1番人気オッズ）のレース選別検証スクリプト。

読み取り専用・モデル重み自動変更なし・実購入なし。

根拠データ:
  - TurfLab-data/boatrace-research/kb-research/parsed/payouts.parquet（全24場）
  - TurfLab-data/boatrace-research/closing-odds/hot5-trifecta.ndjson（桐生・戸田・江戸川・平和島・鳴門）
  - TurfLab-data/boatrace-research/kb-research/preds/ensnw/*.npz（月次ウォークフォワード予測・全レース学習）

検証内容:
  1. payouts.parquet 全24場の人気帯集計（徳山が1-10人気1位かの確認含む）
  2. hot5-trifecta.ndjson 実オッズ比ビン別の人気帯・払戻帯分布、および
     実オッズ比 vs モデル予測確率比(proxy_ratio = P_(1) / P_(10)) の相関・AUC検証
  3. 本線3場（大村・丸亀・下関）・徳山・全24場における代理オッズ比見送り基準の期間分離検証
     （確率上位3点、全レース & 7,000円以上除外の両方、P1/P2/P3/通算）
  4. 荒れる5場（hot5）における実オッズ比見送り基準の期間分離検証
     （確率上位3点 + 荒れる三連単3,000〜10,000円帯シャドー2点、2025/2026/通算、全レース & 7,000円以上除外）
  5. 低オッズ比(<=2.2)の満遍ないレースをシャドー側で拾えるかの検証

usage:
  python scripts/boatrace-kb/study_odds_ratio_filter_20270102.py \
    --kb-dir "C:/#Project/Server/TurfLab-data/boatrace-research/kb-research" \
    --closing-odds "C:/#Project/Server/TurfLab-data/boatrace-research/closing-odds/hot5-trifecta.ndjson" \
    --out-json "C:/#Project/Server/TurfLab-data/boatrace-research/kb-research/reports/odds_ratio_filter_20270102.json"
"""
from __future__ import annotations

import argparse
import glob
import json
import pathlib
import sys
from typing import Dict, List, Tuple

import numpy as np
import pandas as pd
from sklearn.metrics import roc_auc_score

sys.path.insert(0, str(pathlib.Path(__file__).parent))
from ccm import PERMS  # noqa: E402

VENUE_NAMES = {
    "01": "桐生", "02": "戸田", "03": "江戸川", "04": "平和島", "05": "多摩川", "06": "浜名湖",
    "07": "蒲郡", "08": "常滑", "09": "津", "10": "三国", "11": "びわこ", "12": "住之江",
    "13": "尼崎", "14": "鳴門", "15": "丸亀", "16": "児島", "17": "宮島", "18": "徳山",
    "19": "下関", "20": "若松", "21": "芦屋", "22": "福岡", "23": "唐津", "24": "大村",
}
HOT5 = ["01", "02", "03", "04", "14"]       # 桐生・戸田・江戸川・平和島・鳴門
MAIN3 = ["24", "15", "19"]                  # 大村・丸亀・下関
TOKUYAMA = ["18"]                           # 徳山
MAIN3_TOKUYAMA = ["24", "15", "19", "18"]   # 本線3場 + 徳山

COMBOS = ["-".join(map(str, q)) for q in PERMS]
COMBO_TO_IDX = {c: i for i, c in enumerate(COMBOS)}

# 事前登録フィルタ定義 (name, label, predicate_fn_description)
FILTERS = [
    ("all", "見送りなし"),
    ("gt_2.2", "2.2倍以下見送り (>2.2)"),
    ("ge_2.8", "2.8倍以上のみ (>=2.8)"),
    ("ge_3.5", "3.5倍以上のみ (>=3.5)"),
    ("le_2.2", "2.2倍以下のみ (<=2.2)"),
    ("lt_3.5", "3.5倍未満のみ (<3.5)"),
]


def apply_filter(ratio: np.ndarray, key: str) -> np.ndarray:
    if key == "all":
        return np.ones(len(ratio), dtype=bool)
    if key == "gt_2.2":
        return ratio > 2.2
    if key == "ge_2.8":
        return ratio >= 2.8
    if key == "ge_3.5":
        return ratio >= 3.5
    if key == "le_2.2":
        return ratio <= 2.2
    if key == "lt_3.5":
        return ratio < 3.5
    raise ValueError(f"Unknown filter: {key}")


def day_block_ci(
    dates: np.ndarray,
    stake: np.ndarray,
    ret: np.ndarray,
    n_boot: int = 1000,
    seed: int = 42,
) -> Tuple[float, float]:
    if len(dates) == 0 or stake.sum() <= 0:
        return 0.0, 0.0
    uniq, inv = np.unique(dates, return_inverse=True)
    nd = len(uniq)
    ds = np.bincount(inv, weights=stake, minlength=nd)
    dr = np.bincount(inv, weights=ret, minlength=nd)
    rng = np.random.default_rng(seed)
    idx = rng.integers(0, nd, size=(n_boot, nd))
    rois = dr[idx].sum(axis=1) / np.clip(ds[idx].sum(axis=1), 1.0, None) * 100.0
    return float(np.quantile(rois, 0.025)), float(np.quantile(rois, 0.975))


def calc_bet_stats(
    dates: np.ndarray,
    stakes: np.ndarray,
    rets: np.ndarray,
    hits: np.ndarray,
    pts_per_race: float,
    denom_all: int,
) -> Dict:
    n = int(len(stakes))
    if n == 0 or stakes.sum() <= 0:
        return {
            "n": 0, "share_pct": 0.0, "pts_per_r": pts_per_race,
            "hits": 0, "hit_rate_pct": 0.0, "hits_per_30": 0.0,
            "roi_pct": 0.0, "ci95_lo": 0.0, "ci95_hi": 0.0,
            "ex_max_roi_pct": 0.0, "avg_hit_pay_yen": 0.0,
        }
    total_s = float(stakes.sum())
    total_r = float(rets.sum())
    hit_n = int(hits.sum())
    hit_rate = hit_n / n
    roi = total_r / total_s * 100.0
    ci_lo, ci_hi = day_block_ci(dates, stakes, rets)
    max_idx = int(np.argmax(rets))
    ex_max_roi = (total_r - float(rets[max_idx])) / max(total_s - float(stakes[max_idx]), 1.0) * 100.0
    avg_hit_pay = float(rets[hits > 0].mean()) if hit_n > 0 else 0.0
    return {
        "n": n,
        "share_pct": round(n / max(denom_all, 1) * 100.0, 2),
        "pts_per_r": round(pts_per_race, 2),
        "hits": hit_n,
        "hit_rate_pct": round(hit_rate * 100.0, 2),
        "hits_per_30": round(hit_rate * 30.0, 2),
        "roi_pct": round(roi, 2),
        "ci95_lo": round(ci_lo, 2),
        "ci95_hi": round(ci_hi, 2),
        "ex_max_roi_pct": round(ex_max_roi, 2),
        "avg_hit_pay_yen": round(avg_hit_pay, 1),
    }


def load_payouts_trifecta(kb_dir: pathlib.Path) -> Tuple[pd.DataFrame, Dict]:
    pays = pd.read_parquet(kb_dir / "parsed/payouts.parquet")
    tri = pays[pays["bet"] == "trifecta"].copy()
    raw_rows = int(len(tri))
    tri["date"] = pd.to_datetime(tri["date"]).dt.strftime("%Y-%m-%d")
    tri["venue"] = tri["venue"].astype(str).str.zfill(2)
    tri["rno"] = tri["rno"].astype(int)

    special_rows = int((tri["combo"] == "SPECIAL").sum())
    tri = tri[tri["combo"] != "SPECIAL"].copy()
    tri = tri[tri["amount"].notna() & tri["pop"].notna()].copy()
    tri["amount"] = tri["amount"].astype(float)
    tri["pop"] = tri["pop"].astype(int)

    # 同着（同一レース複数払戻行）除外
    cnt = tri.groupby(["date", "venue", "rno"]).size()
    dup_races = int((cnt > 1).sum())
    single_keys = cnt[cnt == 1].index
    tri = tri.set_index(["date", "venue", "rno"]).loc[single_keys].reset_index()
    tri["venue_name"] = tri["venue"].map(VENUE_NAMES)
    tri = tri[tri["combo"].isin(COMBO_TO_IDX)].copy()

    summary = {
        "trifecta_raw_rows": raw_rows,
        "special_excluded": special_rows,
        "deadheat_races_excluded": dup_races,
        "valid_races": int(len(tri)),
        "valid_races_lt_7000": int((tri["amount"] < 7000).sum()),
        "date_min": str(tri["date"].min()),
        "date_max": str(tri["date"].max()),
    }
    return tri, summary


def analyze_venues_payouts(tri: pd.DataFrame) -> List[Dict]:
    rows = []
    for v, g in tri.groupby("venue"):
        n = len(g)
        lt7 = g[g["amount"] < 7000]
        rows.append({
            "venue": v,
            "venue_name": VENUE_NAMES[v],
            "n_all": int(n),
            "n_lt7k": int(len(lt7)),
            "pop_1_10_pct": round(float((g["pop"] <= 10).mean() * 100.0), 2),
            "pop_11_20_pct": round(float(((g["pop"] >= 11) & (g["pop"] <= 20)).mean() * 100.0), 2),
            "pop_21p_pct": round(float((g["pop"] >= 21).mean() * 100.0), 2),
            "band_3k_10k_pct": round(float(((g["amount"] >= 3000) & (g["amount"] <= 10000)).mean() * 100.0), 2),
            "band_gt_10k_pct": round(float((g["amount"] > 10000).mean() * 100.0), 2),
            "avg_pay_all": round(float(g["amount"].mean()), 1),
            "med_pay_all": round(float(g["amount"].median()), 1),
            "avg_pay_lt7k": round(float(lt7["amount"].mean()), 1) if len(lt7) else 0.0,
            "pop_1_10_lt7k_pct": round(float((lt7["pop"] <= 10).mean() * 100.0), 2) if len(lt7) else 0.0,
        })
    rows.sort(key=lambda x: -x["pop_1_10_pct"])
    return rows


def load_preds(kb_dir: pathlib.Path, model: str = "ensnw") -> Tuple[pd.DataFrame, np.ndarray]:
    files = sorted(glob.glob(str(kb_dir / f"preds/{model}/*.npz")))
    dfs, ps = [], []
    for f in files:
        a = np.load(f, allow_pickle=True)
        dt = pd.to_datetime(a["date"]).strftime("%Y-%m-%d")
        v = [str(x).zfill(2) for x in a["venue"]]
        r = [int(x) for x in a["rno"]]
        P = a["P"].astype(np.float32)
        P = np.clip(P, 1e-9, None)
        P /= P.sum(axis=1, keepdims=True)
        dfs.append(pd.DataFrame({"date": dt, "venue": v, "rno": r}))
        ps.append(P)
    meta = pd.concat(dfs, ignore_index=True)
    P_all = np.vstack(ps)
    meta["period"] = np.where(
        meta["date"] < "2026-01-01", "P1_2025H2",
        np.where(meta["date"] < "2026-07-01", "P2_2026H1", "P3_2026H2"),
    )
    return meta, P_all


def load_refund_map(kb_dir: pathlib.Path) -> Dict[Tuple[str, str, int], set]:
    ents = pd.read_parquet(
        kb_dir / "parsed/entries.parquet",
        columns=["date", "venue", "rno", "boat", "finish_raw"],
    )
    ents["date"] = pd.to_datetime(ents["date"]).dt.strftime("%Y-%m-%d")
    ents["venue"] = ents["venue"].astype(str).str.zfill(2)
    ents["rno"] = ents["rno"].astype(int)
    bad = ents.dropna(subset=["finish_raw"])
    bad = bad[bad["finish_raw"].astype(str).str[0].isin(["F", "L", "K"])]
    refund: Dict[Tuple[str, str, int], set] = {}
    for r in bad.itertuples(index=False):
        refund.setdefault((r.date, r.venue, r.rno), set()).add(int(r.boat))
    return refund


def load_hot5_closing(path: pathlib.Path) -> Tuple[pd.DataFrame, np.ndarray, Dict]:
    rows = []
    odds_list = []
    raw_lines = 0
    bad_lines = 0
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            raw_lines += 1
            rec = json.loads(line)
            od = rec.get("odds") or {}
            arr = np.full(120, np.nan, dtype=np.float32)
            for c, val in od.items():
                idx = COMBO_TO_IDX.get(c)
                if idx is not None and val is not None and val > 0:
                    arr[idx] = float(val)
            valid = arr[np.isfinite(arr) & (arr > 0)]
            if len(valid) < 10:
                bad_lines += 1
                continue
            s = np.sort(valid)
            o1 = float(s[0])
            o10 = float(s[9])
            ratio = o10 / o1 if o1 > 0 else np.nan
            rows.append({
                "date": str(rec["date"]),
                "venue": str(rec["venue"]).zfill(2),
                "rno": int(rec["race"]),
                "o1": o1,
                "o10": o10,
                "odds_ratio": ratio,
                "n_valid_odds": int(len(valid)),
            })
            odds_list.append(arr)
    df = pd.DataFrame(rows)
    O = np.vstack(odds_list)
    meta = {
        "raw_lines": raw_lines,
        "valid_races": int(len(df)),
        "skipped_lt10_odds": bad_lines,
        "date_min": str(df["date"].min()),
        "date_max": str(df["date"].max()),
        "year_counts": {str(k): int(v) for k, v in df["date"].str[:4].value_counts().sort_index().items()},
    }
    return df, O, meta


def eval_top3_group(
    sub_df: pd.DataFrame,
    picks3: np.ndarray,
    win_idx: np.ndarray,
    win_pay: np.ndarray,
    refund_mask3: np.ndarray,
    ratio_col: str,
) -> Dict:
    dates = sub_df["date"].to_numpy()
    ratio = sub_df[ratio_col].to_numpy(dtype=np.float64)
    hit_mat = picks3 == win_idx[:, None]
    ret_mat = np.where(refund_mask3, 100.0, np.where(hit_mat, win_pay[:, None], 0.0))
    hit_any = (hit_mat & (~refund_mask3)).any(axis=1).astype(np.int32)
    stakes = np.full(len(sub_df), 300.0, dtype=np.float64)
    rets = ret_mat.sum(axis=1).astype(np.float64)

    out: Dict[str, Dict] = {}
    for scope_name, scope_mask in [("all_races", np.ones(len(sub_df), dtype=bool)), ("lt_7000", win_pay < 7000.0)]:
        denom = int(scope_mask.sum())
        scope_res = {}
        for fkey, flabel in FILTERS:
            m = scope_mask & apply_filter(ratio, fkey)
            st = calc_bet_stats(dates[m], stakes[m], rets[m], hit_any[m], 3.0, denom)
            st["label"] = flabel
            scope_res[fkey] = st
        out[scope_name] = scope_res
    return out


def eval_shadow_band2(
    dates: np.ndarray,
    ratio: np.ndarray,
    picks2: np.ndarray,
    win_idx: np.ndarray,
    win_pay: np.ndarray,
    refund_mask2: np.ndarray,
) -> Dict:
    hit_mat = picks2 == win_idx[:, None]
    ret_mat = np.where(refund_mask2, 100.0, np.where(hit_mat, win_pay[:, None], 0.0))
    hit_any = (hit_mat & (~refund_mask2)).any(axis=1).astype(np.int32)
    stakes = np.full(len(dates), 200.0, dtype=np.float64)
    rets = ret_mat.sum(axis=1).astype(np.float64)

    out: Dict[str, Dict] = {}
    for scope_name, scope_mask in [("all_races", np.ones(len(dates), dtype=bool)), ("lt_7000", win_pay < 7000.0)]:
        denom = int(scope_mask.sum())
        scope_res = {}
        for fkey, flabel in FILTERS:
            m = scope_mask & apply_filter(ratio, fkey)
            st = calc_bet_stats(dates[m], stakes[m], rets[m], hit_any[m], 2.0, denom)
            st["label"] = flabel
            scope_res[fkey] = st
        out[scope_name] = scope_res
    return out


def build_refund_mask(keys_df: pd.DataFrame, picks: np.ndarray, refund_map: Dict) -> np.ndarray:
    n, k = picks.shape
    mask = np.zeros((n, k), dtype=bool)
    for i, r in enumerate(keys_df.itertuples(index=False)):
        bs = refund_map.get((r.date, r.venue, r.rno))
        if not bs:
            continue
        for j in range(k):
            q = PERMS[int(picks[i, j])]
            if (q[0] in bs) or (q[1] in bs) or (q[2] in bs):
                mask[i, j] = True
    return mask


def bin_odds_ratio_summary(df: pd.DataFrame, ratio_col: str) -> List[Dict]:
    bins = [0.0, 2.2, 2.8, 3.5, 5.0, 9999.0]
    labels = ["<=2.2", "2.2-2.8", "2.8-3.5", "3.5-5.0", ">5.0"]
    cat = pd.cut(df[ratio_col], bins=bins, labels=labels, right=True)
    rows = []
    for lb in labels:
        g = df[cat == lb]
        n = len(g)
        if n == 0:
            rows.append({"bin": lb, "n": 0})
            continue
        lt7 = g[g["amount"] < 7000]
        rows.append({
            "bin": lb,
            "n": int(n),
            "share_pct": round(n / len(df) * 100.0, 2),
            "pop_1_10_pct": round(float((g["pop"] <= 10).mean() * 100.0), 2),
            "pop_11_20_pct": round(float(((g["pop"] >= 11) & (g["pop"] <= 20)).mean() * 100.0), 2),
            "pop_21p_pct": round(float((g["pop"] >= 21).mean() * 100.0), 2),
            "band_3k_10k_pct": round(float(((g["amount"] >= 3000) & (g["amount"] <= 10000)).mean() * 100.0), 2),
            "band_gt_10k_pct": round(float((g["amount"] > 10000).mean() * 100.0), 2),
            "avg_pay_all": round(float(g["amount"].mean()), 1),
            "med_pay_all": round(float(g["amount"].median()), 1),
            "n_lt7k": int(len(lt7)),
            "pop_1_10_lt7k_pct": round(float((lt7["pop"] <= 10).mean() * 100.0), 2) if len(lt7) else 0.0,
            "avg_pay_lt7k": round(float(lt7["amount"].mean()), 1) if len(lt7) else 0.0,
        })
    return rows


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--kb-dir", type=pathlib.Path, required=True)
    ap.add_argument("--closing-odds", type=pathlib.Path, required=True)
    ap.add_argument("--out-json", type=pathlib.Path, required=True)
    args = ap.parse_args()

    print("1) Loading payouts.parquet (trifecta)...")
    tri, tri_meta = load_payouts_trifecta(args.kb_dir)
    venue_stats = analyze_venues_payouts(tri)
    print(f"   valid trifecta races: {tri_meta['valid_races']} (lt7k: {tri_meta['valid_races_lt_7000']})")

    print("2) Loading preds/ensnw & refund map...")
    pred_meta, P_all = load_preds(args.kb_dir, "ensnw")
    # 代理オッズ比: 10番人気予測確率 ÷ 1番人気予測確率 の逆数 = P_(1) / P_(10)
    # 控除率係数は約分されて消える
    p_sorted = np.sort(P_all, axis=1)[:, ::-1]
    proxy_ratio = p_sorted[:, 0] / np.clip(p_sorted[:, 9], 1e-9, None)
    top3_idx = np.argsort(-P_all, axis=1)[:, :3]
    pred_meta["proxy_ratio"] = proxy_ratio
    pred_meta["p1"] = p_sorted[:, 0]
    pred_meta["row_idx"] = np.arange(len(pred_meta), dtype=np.int32)

    refund_map = load_refund_map(args.kb_dir)

    # payouts と突合（通常完走・払戻あり）
    merged = pred_meta.merge(
        tri[["date", "venue", "rno", "combo", "amount", "pop"]],
        on=["date", "venue", "rno"],
        how="inner",
    )
    merged["win_idx"] = merged["combo"].map(COMBO_TO_IDX).astype(np.int32)
    print(f"   ensnw merged valid races: {len(merged)} (lt7k: {(merged['amount'] < 7000).sum()})")

    # 3) 本線3場・徳山・全24場の期間分離検証（代理オッズ比）
    print("3) Evaluating proxy odds ratio filters on MAIN3 / TOKUYAMA / ALL24...")
    row_i = merged["row_idx"].to_numpy()
    m_picks3 = top3_idx[row_i]
    m_win_idx = merged["win_idx"].to_numpy()
    m_win_pay = merged["amount"].to_numpy(dtype=np.float64)
    m_refund3 = build_refund_mask(merged[["date", "venue", "rno"]], m_picks3, refund_map)

    groups = {
        "MAIN3": MAIN3,
        "OMURA_24": ["24"],
        "MARUGAME_15": ["15"],
        "SHIMONOSEKI_19": ["19"],
        "TOKUYAMA_18": TOKUYAMA,
        "MAIN3_PLUS_TOKUYAMA": MAIN3_TOKUYAMA,
        "ALL24": list(VENUE_NAMES.keys()),
    }
    proxy_results: Dict[str, Dict] = {}
    for gname, vlist in groups.items():
        gmask = merged["venue"].isin(vlist).to_numpy()
        gres = {}
        for pname, pmask in [
            ("ALL", np.ones(len(merged), dtype=bool)),
            ("P1_2025H2", (merged["period"] == "P1_2025H2").to_numpy()),
            ("P2_2026H1", (merged["period"] == "P2_2026H1").to_numpy()),
            ("P3_2026H2", (merged["period"] == "P3_2026H2").to_numpy()),
        ]:
            mm = gmask & pmask
            if mm.sum() == 0:
                continue
            gres[pname] = eval_top3_group(
                merged.loc[mm], m_picks3[mm], m_win_idx[mm], m_win_pay[mm], m_refund3[mm], "proxy_ratio"
            )
        proxy_results[gname] = gres

    # 代理オッズ比ビン別集計（本線3場・徳山・全24場）
    proxy_bins = {
        "ALL24": bin_odds_ratio_summary(merged, "proxy_ratio"),
        "MAIN3": bin_odds_ratio_summary(merged[merged["venue"].isin(MAIN3)], "proxy_ratio"),
        "TOKUYAMA_18": bin_odds_ratio_summary(merged[merged["venue"] == "18"], "proxy_ratio"),
    }

    # 4) 荒れる5場 closing-odds（実オッズ比）
    print("4) Loading hot5-trifecta.ndjson...")
    h5_df, h5_odds, h5_meta = load_hot5_closing(args.closing_odds)
    h5_df["odds_row"] = np.arange(len(h5_df), dtype=np.int32)
    h5_tri = h5_df.merge(
        tri[["date", "venue", "rno", "combo", "amount", "pop"]],
        on=["date", "venue", "rno"],
        how="inner",
    )
    h5_tri["win_idx"] = h5_tri["combo"].map(COMBO_TO_IDX).astype(np.int32)
    h5_tri["year"] = h5_tri["date"].str[:4]
    print(f"   hot5 merged with payouts: {len(h5_tri)} (lt7k: {(h5_tri['amount'] < 7000).sum()})")

    # 実オッズ比ビン別分布（2025 / 2026 / ALL）
    hot5_bins = {
        "ALL": bin_odds_ratio_summary(h5_tri, "odds_ratio"),
        "2025": bin_odds_ratio_summary(h5_tri[h5_tri["year"] == "2025"], "odds_ratio"),
        "2026": bin_odds_ratio_summary(h5_tri[h5_tri["year"] == "2026"], "odds_ratio"),
    }

    # ensnw 予測と hot5 の突合
    h5m = h5_tri.merge(
        pred_meta[["date", "venue", "rno", "proxy_ratio", "p1", "row_idx", "period"]],
        on=["date", "venue", "rno"],
        how="inner",
    )
    print(f"   hot5 merged with ensnw: {len(h5m)} (2025: {(h5m['year']=='2025').sum()}, 2026: {(h5m['year']=='2026').sum()})")

    # 実オッズ比 vs 代理オッズ比 相関・AUC
    real_r = h5m["odds_ratio"].to_numpy(dtype=np.float64)
    prox_r = h5m["proxy_ratio"].to_numpy(dtype=np.float64)
    corr_pearson = float(np.corrcoef(real_r, prox_r)[0, 1])
    corr_spearman = float(pd.Series(real_r).corr(pd.Series(prox_r), method="spearman"))
    log_pearson = float(np.corrcoef(np.log(real_r), np.log(prox_r))[0, 1])
    auc_le_22 = float(roc_auc_score((real_r <= 2.2).astype(int), -prox_r))
    auc_ge_35 = float(roc_auc_score((real_r >= 3.5).astype(int), prox_r))
    # 2025 / 2026 ごとのAUCも
    m25 = (h5m["year"] == "2025").to_numpy()
    m26 = (h5m["year"] == "2026").to_numpy()
    proxy_check = {
        "n": int(len(h5m)),
        "pearson_r": round(corr_pearson, 4),
        "log_pearson_r": round(log_pearson, 4),
        "spearman_r": round(corr_spearman, 4),
        "real_ratio_mean": round(float(real_r.mean()), 3),
        "real_ratio_median": round(float(np.median(real_r)), 3),
        "proxy_ratio_mean": round(float(prox_r.mean()), 3),
        "proxy_ratio_median": round(float(np.median(prox_r)), 3),
        "real_le_22_share_pct": round(float((real_r <= 2.2).mean() * 100.0), 2),
        "real_ge_35_share_pct": round(float((real_r >= 3.5).mean() * 100.0), 2),
        "proxy_le_22_share_pct": round(float((prox_r <= 2.2).mean() * 100.0), 2),
        "proxy_ge_35_share_pct": round(float((prox_r >= 3.5).mean() * 100.0), 2),
        "auc_real_le_22": round(auc_le_22, 4),
        "auc_real_ge_35": round(auc_ge_35, 4),
        "auc_real_ge_35_2025": round(float(roc_auc_score((real_r[m25] >= 3.5).astype(int), prox_r[m25])), 4),
        "auc_real_ge_35_2026": round(float(roc_auc_score((real_r[m26] >= 3.5).astype(int), prox_r[m26])), 4),
    }

    # hot5: 実オッズ比フィルタ × 確率上位3点
    h_ri = h5m["row_idx"].to_numpy()
    h_oi = h5m["odds_row"].to_numpy()
    h_picks3 = top3_idx[h_ri]
    h_win_idx = h5m["win_idx"].to_numpy()
    h_win_pay = h5m["amount"].to_numpy(dtype=np.float64)
    h_refund3 = build_refund_mask(h5m[["date", "venue", "rno"]], h_picks3, refund_map)

    hot5_top3_real = {}
    for pname, pmask in [("ALL", np.ones(len(h5m), dtype=bool)), ("2025", m25), ("2026", m26)]:
        hot5_top3_real[pname] = eval_top3_group(
            h5m.loc[pmask], h_picks3[pmask], h_win_idx[pmask], h_win_pay[pmask], h_refund3[pmask], "odds_ratio"
        )

    # hot5: 荒れる三連単3000〜10000円帯シャドー（実オッズ30〜100倍から確率上位2点 / EV上位2点）
    P_h = P_all[h_ri]
    O_h = h5_odds[h_oi]
    band_ok = np.isfinite(O_h) & (O_h >= 30.0) & (O_h <= 100.0)
    ev_h = np.where(band_ok, P_h * O_h, -1.0)
    prob_band = np.where(band_ok, P_h, -1.0)

    picks_prob_band2 = np.argsort(-prob_band, axis=1)[:, :2]
    picks_ev_band2 = np.argsort(-ev_h, axis=1)[:, :2]
    # 該当2点未満のレースは通常上位2点で補完しない（スキップでなくフラグ確認）
    has_prob2 = (prob_band[np.arange(len(h5m))[:, None], picks_prob_band2] >= 0).all(axis=1)
    has_ev2 = (ev_h[np.arange(len(h5m))[:, None], picks_ev_band2] >= 0).all(axis=1)
    print(f"   hot5 band30-100 valid >=2 combos: prob={has_prob2.sum()}/{len(h5m)}, ev={has_ev2.sum()}/{len(h5m)}")

    h_refund_pb2 = build_refund_mask(h5m[["date", "venue", "rno"]], picks_prob_band2, refund_map)
    h_refund_ev2 = build_refund_mask(h5m[["date", "venue", "rno"]], picks_ev_band2, refund_map)

    h_dates = h5m["date"].to_numpy()
    hot5_shadow_prob_band2 = {}
    hot5_shadow_ev_band2 = {}
    for pname, pmask in [("ALL", np.ones(len(h5m), dtype=bool)), ("2025", m25), ("2026", m26)]:
        mp = pmask & has_prob2
        me = pmask & has_ev2
        hot5_shadow_prob_band2[pname] = eval_shadow_band2(
            h_dates[mp], real_r[mp], picks_prob_band2[mp], h_win_idx[mp], h_win_pay[mp], h_refund_pb2[mp]
        )
        hot5_shadow_ev_band2[pname] = eval_shadow_band2(
            h_dates[me], real_r[me], picks_ev_band2[me], h_win_idx[me], h_win_pay[me], h_refund_ev2[me]
        )

    # 全24場代理オッズ比 × 帯2点代理（30-100倍相当 p in [0.0075, 0.025]）
    p_band_mask = (P_all >= 0.0075) & (P_all <= 0.025)
    p_band_val = np.where(p_band_mask, P_all, -1.0)
    proxy_band2_all = np.argsort(-p_band_val, axis=1)[:, :2]
    m_pb2 = proxy_band2_all[row_i]
    m_pb2_ok = (p_band_val[row_i[:, None], m_pb2] >= 0).all(axis=1)
    m_refund_pb2 = build_refund_mask(merged[["date", "venue", "rno"]], m_pb2, refund_map)
    m_dates = merged["date"].to_numpy()
    m_prox = merged["proxy_ratio"].to_numpy(dtype=np.float64)

    proxy_shadow_band2 = {}
    for gname, vlist in [("MAIN3", MAIN3), ("TOKUYAMA_18", TOKUYAMA), ("ALL24", list(VENUE_NAMES.keys()))]:
        gm = merged["venue"].isin(vlist).to_numpy() & m_pb2_ok
        gres = {}
        for pname, pmask in [
            ("ALL", np.ones(len(merged), dtype=bool)),
            ("P1_2025H2", (merged["period"] == "P1_2025H2").to_numpy()),
            ("P2_2026H1", (merged["period"] == "P2_2026H1").to_numpy()),
            ("P3_2026H2", (merged["period"] == "P3_2026H2").to_numpy()),
        ]:
            mm = gm & pmask
            if mm.sum() == 0:
                continue
            gres[pname] = eval_shadow_band2(
                m_dates[mm], m_prox[mm], m_pb2[mm], m_win_idx[mm], m_win_pay[mm], m_refund_pb2[mm]
            )
        proxy_shadow_band2[gname] = gres

    # 結果まとめ
    result = {
        "meta": {
            "date": "2027-01-02",
            "model_used": "ensnw (monthly walk-forward, trained on all races)",
            "payouts_summary": tri_meta,
            "hot5_closing_summary": h5_meta,
            "ensnw_merged_races": int(len(merged)),
            "ensnw_merged_lt7k": int((merged["amount"] < 7000).sum()),
            "hot5_ensnw_merged_races": int(len(h5m)),
            "hot5_ensnw_merged_lt7k": int((h5m["amount"] < 7000).sum()),
            "periods_ensnw": {
                "P1_2025H2": "2025-07-01 ~ 2025-12-31",
                "P2_2026H1": "2026-01-01 ~ 2026-06-30",
                "P3_2026H2": "2026-07-01 ~ 2026-12-10",
            },
            "note_lt7k": "lt_7000は確定払戻7,000円以上を除外した事後参考集計。実運用の選別基準ではない。",
        },
        "venues_payouts_rank": venue_stats,
        "hot5_odds_ratio_bins": hot5_bins,
        "proxy_odds_ratio_bins": proxy_bins,
        "real_vs_proxy_check": proxy_check,
        "proxy_top3_by_group": proxy_results,
        "proxy_shadow_band2_by_group": proxy_shadow_band2,
        "hot5_top3_real_ratio": hot5_top3_real,
        "hot5_shadow_prob_band2_real_ratio": hot5_shadow_prob_band2,
        "hot5_shadow_ev_band2_real_ratio": hot5_shadow_ev_band2,
    }

    args.out_json.parent.mkdir(parents=True, exist_ok=True)
    with open(args.out_json, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)
    print(f"Saved: {args.out_json}")

    # サマリーを標準出力へ
    print("\n=== TOP 5 & BOTTOM 5 VENUES (1-10人気的中率) ===")
    for r in venue_stats[:5] + venue_stats[-3:]:
        print(f"  {r['venue']} {r['venue_name']:4s} n={r['n_all']:5d} 1-10人気={r['pop_1_10_pct']:5.2f}% 21p={r['pop_21p_pct']:5.2f}% 3k-10k={r['band_3k_10k_pct']:5.2f}% avg={r['avg_pay_all']:6.1f}円")

    print("\n=== HOT5 REAL ODDS RATIO BINS (ALL) ===")
    for b in hot5_bins["ALL"]:
        print(f"  {b['bin']:8s} n={b['n']:5d} ({b['share_pct']:5.2f}%) 1-10人気={b['pop_1_10_pct']:5.2f}% 21p={b['pop_21p_pct']:5.2f}% 3k-10k={b['band_3k_10k_pct']:5.2f}% >10k={b['band_gt_10k_pct']:5.2f}% avg={b['avg_pay_all']:6.1f}円")

    print("\n=== REAL vs PROXY CHECK ===")
    print(" ", proxy_check)

    print("\n=== MAIN3 (大村・丸亀・下関) PROXY RATIO × TOP3 (ALL PERIODS, all_races) ===")
    for fk, st in proxy_results["MAIN3"]["ALL"]["all_races"].items():
        print(f"  {fk:8s} n={st['n']:5d} ({st['share_pct']:5.1f}%) hit={st['hit_rate_pct']:5.2f}% ROI={st['roi_pct']:6.2f}% [{st['ci95_lo']:.1f}-{st['ci95_hi']:.1f}] avgHit={st['avg_hit_pay_yen']:6.1f}円")

    print("\n=== TOKUYAMA (徳山18) PROXY RATIO × TOP3 (ALL PERIODS, all_races) ===")
    for fk, st in proxy_results["TOKUYAMA_18"]["ALL"]["all_races"].items():
        print(f"  {fk:8s} n={st['n']:5d} ({st['share_pct']:5.1f}%) hit={st['hit_rate_pct']:5.2f}% ROI={st['roi_pct']:6.2f}% [{st['ci95_lo']:.1f}-{st['ci95_hi']:.1f}] avgHit={st['avg_hit_pay_yen']:6.1f}円")

    print("\n=== HOT5 REAL RATIO × TOP3 (2026, all_races) ===")
    for fk, st in hot5_top3_real["2026"]["all_races"].items():
        print(f"  {fk:8s} n={st['n']:5d} ({st['share_pct']:5.1f}%) hit={st['hit_rate_pct']:5.2f}% ROI={st['roi_pct']:6.2f}% [{st['ci95_lo']:.1f}-{st['ci95_hi']:.1f}] avgHit={st['avg_hit_pay_yen']:6.1f}円")

    print("\n=== HOT5 REAL RATIO × SHADOW BAND2 PROB (2026, all_races) ===")
    for fk, st in hot5_shadow_prob_band2["2026"]["all_races"].items():
        print(f"  {fk:8s} n={st['n']:5d} ({st['share_pct']:5.1f}%) hit={st['hit_rate_pct']:5.2f}% ROI={st['roi_pct']:6.2f}% [{st['ci95_lo']:.1f}-{st['ci95_hi']:.1f}] avgHit={st['avg_hit_pay_yen']:6.1f}円")

    print("\n=== HOT5 REAL RATIO × SHADOW BAND2 EV (2026, all_races) ===")
    for fk, st in hot5_shadow_ev_band2["2026"]["all_races"].items():
        print(f"  {fk:8s} n={st['n']:5d} ({st['share_pct']:5.1f}%) hit={st['hit_rate_pct']:5.2f}% ROI={st['roi_pct']:6.2f}% [{st['ci95_lo']:.1f}-{st['ci95_hi']:.1f}] avgHit={st['avg_hit_pay_yen']:6.1f}円")


if __name__ == "__main__":
    main()
