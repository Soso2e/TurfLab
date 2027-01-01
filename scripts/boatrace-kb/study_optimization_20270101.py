"""2027-01-01 そそ指示: 学習内容の総括・最適化検証スクリプト（読み取り専用・実購入/重み変更なし）。

検証項目:
  1. 対象場比較: 大村(24) vs 常滑(08) 入替（参考: 下関19/徳山18/芦屋21/荒れる5場）
  2. 提出形比較: 上位3点 vs 頭違い2点 vs 帯2点（事前確率代理版 / 実締切オッズ版）vs 2連複2点
     - 的中10/30(33.3%) と 回収率150% の両立可能性を理論必要平均配当と実測で比較
  3. 下関(19) 2連複2点の期間分離再現性 + 前向き必要標本数の概算
  4. 荒れる三連単シャドー（荒れる5場、closing-odds 実オッズ帯2点買いを含む）
  5. 較正(α):
     - (a) 温度スケーリング P_a ∝ P^a（P1でα推定 → P2/P3で検証）
     - (b) 市場ブレンド P_a ∝ P^a * M^(1-a)（closing-odds 2025で推定 → 2026で検証）

usage:
  python scripts/boatrace-kb/study_optimization_20270101.py \
    --kb-dir "C:/#Project/Server/TurfLab-data/boatrace-research/kb-research" \
    --closing-odds "C:/#Project/Server/TurfLab-data/boatrace-research/closing-odds/hot5-trifecta.ndjson" \
    --out-json "C:/#Project/Server/TurfLab-data/boatrace-research/kb-research/reports/optimization_20270101.json"
"""
from __future__ import annotations

import argparse
import glob
import json
import math
import pathlib
import sys
from typing import Dict, List, Tuple

import numpy as np
import pandas as pd

sys.path.insert(0, str(pathlib.Path(__file__).parent))
from ccm import PERMS  # noqa: E402

VENUE_NAMES = {
    "01": "桐生", "02": "戸田", "03": "江戸川", "04": "平和島", "05": "多摩川", "06": "浜名湖",
    "07": "蒲郡", "08": "常滑", "09": "津", "10": "三国", "11": "びわこ", "12": "住之江",
    "13": "尼崎", "14": "鳴門", "15": "丸亀", "16": "児島", "17": "宮島", "18": "徳山",
    "19": "下関", "20": "若松", "21": "芦屋", "22": "福岡", "23": "唐津", "24": "大村",
}
HOT5 = {"01", "02", "03", "04", "14"}
COMBOS = ["-".join(map(str, q)) for q in PERMS]
COMBO_TO_IDX = {c: i for i, c in enumerate(COMBOS)}
FIRST_BOAT = np.array([q[0] for q in PERMS], dtype=np.int8)

# 2連複 15通りマッピング
QUINELLA_COMBOS = [f"{a}-{b}" for a in range(1, 7) for b in range(a + 1, 7)]
Q_TO_IDX = {c: i for i, c in enumerate(QUINELLA_COMBOS)}
PERM_TO_Q = np.array([Q_TO_IDX[f"{min(q[0], q[1])}-{max(q[0], q[1])}"] for q in PERMS], dtype=np.int8)
Q_MAT = np.zeros((120, 15), dtype=np.float32)
Q_MAT[np.arange(120), PERM_TO_Q] = 1.0

# 1着 6通りマッピング
W_MAT = np.zeros((120, 6), dtype=np.float32)
W_MAT[np.arange(120), FIRST_BOAT - 1] = 1.0


def load_preds(kb_dir: pathlib.Path, model: str) -> Tuple[pd.DataFrame, np.ndarray]:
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


def load_outcomes(kb_dir: pathlib.Path) -> Tuple[Dict, Dict, Dict, Dict, Dict]:
    pays = pd.read_parquet(kb_dir / "parsed/payouts.parquet")
    pays["date"] = pd.to_datetime(pays["date"]).dt.strftime("%Y-%m-%d")
    pays["venue"] = pays["venue"].astype(str).str.zfill(2)
    pays["rno"] = pays["rno"].astype(int)

    tri_pay: Dict[Tuple[str, str, int], Tuple[str, float]] = {}
    qui_pay: Dict[Tuple[str, str, int], Tuple[str, float]] = {}
    tri_void, qui_void = set(), set()

    for r in pays[pays["bet"].isin(["trifecta", "quinella"])].itertuples(index=False):
        k = (r.date, r.venue, r.rno)
        if r.combo == "SPECIAL":
            if r.note and "不成立" in str(r.note):
                (tri_void if r.bet == "trifecta" else qui_void).add(k)
            continue
        if pd.isna(r.amount):
            continue
        if r.bet == "trifecta":
            if k not in tri_pay:
                tri_pay[k] = (str(r.combo), float(r.amount))
            else:
                tri_pay[k] = ("DEADHEAT", -1.0)
        else:
            if k not in qui_pay:
                qui_pay[k] = (str(r.combo), float(r.amount))
            else:
                qui_pay[k] = ("DEADHEAT", -1.0)

    tri_pay = {k: v for k, v in tri_pay.items() if v[0] in COMBO_TO_IDX}
    qui_pay = {k: v for k, v in qui_pay.items() if v[0] in Q_TO_IDX}

    ents = pd.read_parquet(kb_dir / "parsed/entries.parquet", columns=["date", "venue", "rno", "boat", "finish_raw"])
    ents["date"] = pd.to_datetime(ents["date"]).dt.strftime("%Y-%m-%d")
    ents["venue"] = ents["venue"].astype(str).str.zfill(2)
    ents["rno"] = ents["rno"].astype(int)
    bad = ents.dropna(subset=["finish_raw"])
    bad = bad[bad["finish_raw"].astype(str).str[0].isin(["F", "L", "K"])]
    refund: Dict[Tuple[str, str, int], set] = {}
    for r in bad.itertuples(index=False):
        refund.setdefault((r.date, r.venue, r.rno), set()).add(int(r.boat))

    # 1号艇展示タイム順位
    feats = pd.read_parquet(kb_dir / "features.parquet", columns=["date", "venue", "rno", "boat", "ex_time"])
    feats["date"] = pd.to_datetime(feats["date"]).dt.strftime("%Y-%m-%d")
    feats["venue"] = feats["venue"].astype(str).str.zfill(2)
    feats["rno"] = feats["rno"].astype(int)
    feats["ex_rank"] = feats.groupby(["date", "venue", "rno"])["ex_time"].rank(method="min")
    b1_ex = feats[feats["boat"] == 1].set_index(["date", "venue", "rno"])["ex_rank"].to_dict()

    return tri_pay, qui_pay, refund, b1_ex, {"tri_void": tri_void, "qui_void": qui_void}


def day_block_ci(dates: np.ndarray, stake: np.ndarray, ret: np.ndarray, n_boot: int = 1000, seed: int = 42) -> Tuple[float, float]:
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


def calc_stats(dates: np.ndarray, stakes: np.ndarray, rets: np.ndarray, hits: np.ndarray, n_pts_per_race: float) -> Dict:
    n = int(len(stakes))
    if n == 0 or stakes.sum() <= 0:
        return {"n": 0, "hit_rate": 0.0, "hits_per_30": 0.0, "roi": 0.0, "ci_lo": 0.0, "ci_hi": 0.0, "ex_max_roi": 0.0, "avg_hit_pay": 0.0, "max_dd": 0.0}
    total_s = float(stakes.sum())
    total_r = float(rets.sum())
    hit_n = int(hits.sum())
    hit_rate = hit_n / n
    roi = total_r / total_s * 100.0
    ci_lo, ci_hi = day_block_ci(dates, stakes, rets)
    max_idx = int(np.argmax(rets))
    ex_max_roi = (total_r - float(rets[max_idx])) / max(total_s - float(stakes[max_idx]), 1.0) * 100.0
    avg_hit_pay = float(rets[hits > 0].mean()) if hit_n > 0 else 0.0
    cum = np.cumsum(rets - stakes)
    peak = np.maximum.accumulate(np.concatenate([[0.0], cum]))[1:]
    max_dd = float((peak - cum).max())
    return {
        "n": n,
        "pts_per_r": round(n_pts_per_race, 2),
        "hits": hit_n,
        "hit_rate_pct": round(hit_rate * 100.0, 2),
        "hits_per_30": round(hit_rate * 30.0, 2),
        "roi_pct": round(roi, 2),
        "ci95_lo": round(ci_lo, 2),
        "ci95_hi": round(ci_hi, 2),
        "ex_max_roi_pct": round(ex_max_roi, 2),
        "avg_hit_pay_yen": round(avg_hit_pay, 1),
        "max_dd_yen": round(max_dd, 0),
    }


def eval_trifecta_picks(
    picks_list: np.ndarray,  # (N, K) combo idx
    win_idx: np.ndarray,     # (N,)
    win_pay: np.ndarray,     # (N,)
    dates: np.ndarray,
    refund_mask: np.ndarray | None = None,  # (N, K) bool
) -> Dict:
    n, k = picks_list.shape
    hit_mat = picks_list == win_idx[:, None]
    if refund_mask is not None:
        # F/L/K艇を含む買い目は返還(100円)
        ret_mat = np.where(refund_mask, 100.0, np.where(hit_mat, win_pay[:, None], 0.0))
        hit_any = (hit_mat & (~refund_mask)).any(axis=1).astype(np.int32)
    else:
        ret_mat = np.where(hit_mat, win_pay[:, None], 0.0)
        hit_any = hit_mat.any(axis=1).astype(np.int32)
    stakes = np.full(n, k * 100.0, dtype=np.float64)
    rets = ret_mat.sum(axis=1).astype(np.float64)
    return calc_stats(dates, stakes, rets, hit_any, float(k))


def eval_quinella_picks(
    picks_list: np.ndarray,  # (N, K) q idx
    win_q: np.ndarray,       # (N,)
    win_q_pay: np.ndarray,   # (N,)
    dates: np.ndarray,
) -> Dict:
    n, k = picks_list.shape
    hit_mat = picks_list == win_q[:, None]
    stakes = np.full(n, k * 100.0, dtype=np.float64)
    rets = np.where(hit_mat, win_q_pay[:, None], 0.0).sum(axis=1).astype(np.float64)
    hit_any = hit_mat.any(axis=1).astype(np.int32)
    return calc_stats(dates, stakes, rets, hit_any, float(k))


def pick_head_diff_2(P: np.ndarray) -> np.ndarray:
    """1着艇が互いに異なる3連単上位2点。"""
    n = P.shape[0]
    order = np.argsort(-P, axis=1)
    picks = np.empty((n, 2), dtype=np.int32)
    for i in range(n):
        c1 = int(order[i, 0])
        h1 = FIRST_BOAT[c1]
        c2 = int(order[i, 1])
        for j in range(1, 120):
            cand = int(order[i, j])
            if FIRST_BOAT[cand] != h1:
                c2 = cand
                break
        picks[i, 0] = c1
        picks[i, 1] = c2
    return picks


def pick_band_proxy_2(P: np.ndarray, p_lo: float = 0.0075, p_hi: float = 0.025) -> np.ndarray:
    """オッズなし帯2点の代理: 控除率0.75下で概ね30〜100倍相当(p in [0.0075, 0.025])の上位2点。"""
    masked = np.where((P >= p_lo) & (P <= p_hi), P, -1.0)
    picks = np.argsort(-masked, axis=1)[:, :2]
    # 該当が2点未満なら通常上位で補完
    bad = (masked[np.arange(len(P))[:, None], picks] < 0).any(axis=1)
    if bad.any():
        top2 = np.argsort(-P[bad], axis=1)[:, :2]
        picks[bad] = top2
    return picks.astype(np.int32)


def compute_ece(probs: np.ndarray, hits: np.ndarray, n_bins: int = 10) -> float:
    edges = np.linspace(0.0, 1.0, n_bins + 1)
    ece = 0.0
    total = float(len(probs))
    for i in range(n_bins):
        lo, hi = edges[i], edges[i + 1]
        m = (probs >= lo) & (probs < hi if i < n_bins - 1 else probs <= hi)
        if m.any():
            ece += (m.sum() / total) * abs(float(hits[m].mean()) - float(probs[m].mean()))
    return float(ece)


def temp_scale(P: np.ndarray, alpha: float) -> np.ndarray:
    logP = np.log(np.clip(P, 1e-12, 1.0)) * alpha
    logP -= logP.max(axis=1, keepdims=True)
    Q = np.exp(logP)
    Q /= Q.sum(axis=1, keepdims=True)
    return Q


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--kb-dir", required=True)
    ap.add_argument("--closing-odds", required=True)
    ap.add_argument("--out-json", required=True)
    args = ap.parse_args()

    kb_dir = pathlib.Path(args.kb_dir)
    out_json = pathlib.Path(args.out_json)
    out_json.parent.mkdir(parents=True, exist_ok=True)

    print("Loading outcomes & exhibition ranks...")
    tri_pay, qui_pay, refund, b1_ex, _voids = load_outcomes(kb_dir)

    results: Dict = {"generated_at": "2027-01-01", "models": {}}

    # 全モデルの予測読み込み
    loaded = {}
    for m in ["ensnw", "exnw", "pre", "pl"]:
        print(f"Loading model: {m}")
        meta, P = load_preds(kb_dir, m)
        keys = list(zip(meta["date"], meta["venue"], meta["rno"]))
        # 有効な3連単+2連複払戻があり、かつ返還艇のない通常完走レースで統一比較
        valid_mask = np.array([k in tri_pay and k in qui_pay and k not in refund for k in keys], dtype=bool)
        meta = meta[valid_mask].reset_index(drop=True)
        P = P[valid_mask]
        keys = [k for k, ok in zip(keys, valid_mask) if ok]
        w_tri = np.array([COMBO_TO_IDX[tri_pay[k][0]] for k in keys], dtype=np.int32)
        pay_tri = np.array([tri_pay[k][1] for k in keys], dtype=np.float64)
        w_qui = np.array([Q_TO_IDX[qui_pay[k][0]] for k in keys], dtype=np.int32)
        pay_qui = np.array([qui_pay[k][1] for k in keys], dtype=np.float64)
        ex1 = np.array([b1_ex.get(k, np.nan) for k in keys], dtype=np.float64)
        loaded[m] = (meta, P, w_tri, pay_tri, w_qui, pay_qui, ex1)
        print(f"  valid normal races: {len(meta)}")

    # ==========================================================
    # 1. 対象場比較: 大村(24) vs 常滑(08) (+ 参考: 下関/徳山/芦屋/荒れる5場)
    # ==========================================================
    print("\n[1] Venue comparison: Omura(24) vs Tokoname(08)...")
    venue_groups = {
        "大村(24)": lambda v: v == "24",
        "常滑(08)": lambda v: v == "08",
        "下関(19)": lambda v: v == "19",
        "徳山(18)": lambda v: v == "18",
        "芦屋(21)": lambda v: v == "21",
        "荒れる5場": lambda v: v.isin(HOT5),
        "全24場": lambda v: np.ones(len(v), dtype=bool),
    }
    sec1 = {}
    for m in ["ensnw", "exnw", "pre", "pl"]:
        meta, P, w_tri, pay_tri, w_qui, pay_qui, _ex1 = loaded[m]
        top3 = np.argsort(-P, axis=1)[:, :3]
        top1 = top3[:, :1]
        PQ = P @ Q_MAT
        q2 = np.argsort(-PQ, axis=1)[:, :2]
        dates = meta["date"].values
        ll3_arr = -np.log(np.clip(P[np.arange(len(P)), w_tri], 1e-12, 1.0))
        b1_win = (FIRST_BOAT[w_tri] == 1).astype(np.float64)
        c123 = (w_tri == COMBO_TO_IDX["1-2-3"]).astype(np.float64)
        sec1[m] = {}
        for gname, fn in venue_groups.items():
            gm = np.asarray(fn(meta["venue"]), dtype=bool)
            sec1[m][gname] = {}
            for per in ["P1_2025H2", "P2_2026H1", "P3_2026H2", "ALL"]:
                pm = gm if per == "ALL" else (gm & (meta["period"].values == per))
                if pm.sum() == 0:
                    continue
                sec1[m][gname][per] = {
                    "n": int(pm.sum()),
                    "ll3": round(float(ll3_arr[pm].mean()), 4),
                    "b1_win_pct": round(float(b1_win[pm].mean() * 100.0), 2),
                    "c123_pct": round(float(c123[pm].mean() * 100.0), 2),
                    "trifecta_top1": eval_trifecta_picks(top1[pm], w_tri[pm], pay_tri[pm], dates[pm]),
                    "trifecta_top3": eval_trifecta_picks(top3[pm], w_tri[pm], pay_tri[pm], dates[pm]),
                    "quinella_top2": eval_quinella_picks(q2[pm], w_qui[pm], pay_qui[pm], dates[pm]),
                }
    results["venue_comparison"] = sec1

    # ==========================================================
    # 2. 提出形比較: 上位3点 vs 頭違い2点 vs 帯2点(代理) vs 上位2点 vs 2連複2点
    # ==========================================================
    print("[2] Ticket format comparison...")
    meta, P, w_tri, pay_tri, w_qui, pay_qui, ex1 = loaded["ensnw"]
    dates = meta["date"].values
    p1 = (P @ W_MAT)[:, 0]
    top3 = np.argsort(-P, axis=1)[:, :3]
    top2 = top3[:, :2]
    head_diff2 = pick_head_diff_2(P)
    band2 = pick_band_proxy_2(P, 0.0075, 0.025)
    PQ = P @ Q_MAT
    q2 = np.argsort(-PQ, axis=1)[:, :2]
    q1 = q2[:, :1]

    sec2 = {}
    scopes = {
        "全24場": np.ones(len(meta), dtype=bool),
        "大村(24)": (meta["venue"].values == "24"),
        "常滑(08)": (meta["venue"].values == "08"),
        "下関(19)": (meta["venue"].values == "19"),
        "荒れる5場": meta["venue"].isin(HOT5).values,
        "全24場_p1>=0.70": (p1 >= 0.70),
        "全24場_p1>=0.60_ex12": (p1 >= 0.60) & (ex1 <= 2),
    }
    for sname, sm in scopes.items():
        sec2[sname] = {}
        for per in ["P1_2025H2", "P2_2026H1", "P3_2026H2", "ALL"]:
            pm = sm if per == "ALL" else (sm & (meta["period"].values == per))
            if pm.sum() == 0:
                continue
            sec2[sname][per] = {
                "top3": eval_trifecta_picks(top3[pm], w_tri[pm], pay_tri[pm], dates[pm]),
                "top2": eval_trifecta_picks(top2[pm], w_tri[pm], pay_tri[pm], dates[pm]),
                "head_diff2": eval_trifecta_picks(head_diff2[pm], w_tri[pm], pay_tri[pm], dates[pm]),
                "band_proxy2_30_100x": eval_trifecta_picks(band2[pm], w_tri[pm], pay_tri[pm], dates[pm]),
                "quinella2": eval_quinella_picks(q2[pm], w_qui[pm], pay_qui[pm], dates[pm]),
                "quinella1": eval_quinella_picks(q1[pm], w_qui[pm], pay_qui[pm], dates[pm]),
            }
    results["ticket_formats_ensnw"] = sec2

    # ==========================================================
    # 3. 下関(19) 2連複2点 期間分離再現性
    # ==========================================================
    print("[3] Shimonoseki(19) quinella top2 reproducibility...")
    sec3 = {}
    for m in ["ensnw", "exnw", "pre", "pl"]:
        meta, P, _wt, _pt, w_qui, pay_qui, ex1 = loaded[m]
        dates = meta["date"].values
        p1 = (P @ W_MAT)[:, 0]
        PQ = P @ Q_MAT
        q2 = np.argsort(-PQ, axis=1)[:, :2]
        sm_base = meta["venue"].values == "19"
        conds = {
            "全R": sm_base,
            "p1>=0.60": sm_base & (p1 >= 0.60),
            "1号展示1-2位": sm_base & (ex1 <= 2),
            "p1>=0.60_ex12": sm_base & (p1 >= 0.60) & (ex1 <= 2),
        }
        sec3[m] = {}
        for cname, cm in conds.items():
            sec3[m][cname] = {}
            for per in ["P1_2025H2", "P2_2026H1", "P3_2026H2", "ALL"]:
                pm = cm if per == "ALL" else (cm & (meta["period"].values == per))
                if pm.sum() == 0:
                    continue
                sec3[m][cname][per] = eval_quinella_picks(q2[pm], w_qui[pm], pay_qui[pm], dates[pm])
    results["shimonoseki_quinella2"] = sec3

    # ==========================================================
    # 4. 荒れる三連単シャドー（closing-odds 実オッズ帯2点検証）
    # ==========================================================
    print("[4] Closing-odds hot5 band2 & market blend calibration...")
    co_rows = {}
    with open(args.closing_odds, encoding="utf8") as fh:
        for line in fh:
            try:
                x = json.loads(line)
            except json.JSONDecodeError:
                continue
            if x.get("combos") == 120:
                co_rows[(x["date"], str(x["venue"]).zfill(2), int(x["race"]))] = [x["odds"][c] for c in COMBOS]

    sec4 = {}
    sec5_blend = {}
    for m in ["pre", "ensnw"]:
        meta, P, w_tri, pay_tri, _wq, _pq, _ex1 = loaded[m]
        keys = list(zip(meta["date"], meta["venue"], meta["rno"]))
        cmask = np.array([k in co_rows for k in keys], dtype=bool)
        if not cmask.any():
            continue
        sub_meta = meta[cmask].reset_index(drop=True)
        sub_P = P[cmask]
        sub_w = w_tri[cmask]
        sub_pay = pay_tri[cmask]
        sub_dates = sub_meta["date"].values
        sub_keys = [k for k, ok in zip(keys, cmask) if ok]
        O = np.array([co_rows[k] for k in sub_keys], dtype=np.float64)
        O[O <= 0] = np.nan
        M = np.nan_to_num(1.0 / O)
        M /= np.clip(M.sum(axis=1, keepdims=True), 1e-12, None)
        is_2025 = sub_meta["date"].values < "2026-01-01"
        is_2026 = ~is_2025

        # 実オッズ 30〜100倍帯での2点買い
        in_band = (O >= 30.0) & (O <= 100.0)
        p_band = np.where(in_band, sub_P, -1.0)
        picks_band_p2 = np.argsort(-p_band, axis=1)[:, :2]
        ev = np.nan_to_num(sub_P * O)
        ev_band = np.where(in_band, ev, -1.0)
        picks_band_ev2 = np.argsort(-ev_band, axis=1)[:, :2]
        picks_top3 = np.argsort(-sub_P, axis=1)[:, :3]
        picks_hd2 = pick_head_diff_2(sub_P)

        # 帯内に2点あるレースのみ
        ok_b = in_band.sum(axis=1) >= 2
        sec4[m] = {
            "n_total": int(len(sub_meta)),
            "n_2025": int(is_2025.sum()),
            "n_2026": int(is_2026.sum()),
            "top3": {
                "2025": eval_trifecta_picks(picks_top3[is_2025], sub_w[is_2025], sub_pay[is_2025], sub_dates[is_2025]),
                "2026": eval_trifecta_picks(picks_top3[is_2026], sub_w[is_2026], sub_pay[is_2026], sub_dates[is_2026]),
            },
            "head_diff2": {
                "2025": eval_trifecta_picks(picks_hd2[is_2025], sub_w[is_2025], sub_pay[is_2025], sub_dates[is_2025]),
                "2026": eval_trifecta_picks(picks_hd2[is_2026], sub_w[is_2026], sub_pay[is_2026], sub_dates[is_2026]),
            },
            "real_band_30_100x_prob_top2": {
                "2025": eval_trifecta_picks(picks_band_p2[is_2025 & ok_b], sub_w[is_2025 & ok_b], sub_pay[is_2025 & ok_b], sub_dates[is_2025 & ok_b]),
                "2026": eval_trifecta_picks(picks_band_p2[is_2026 & ok_b], sub_w[is_2026 & ok_b], sub_pay[is_2026 & ok_b], sub_dates[is_2026 & ok_b]),
            },
            "real_band_30_100x_ev_top2": {
                "2025": eval_trifecta_picks(picks_band_ev2[is_2025 & ok_b], sub_w[is_2025 & ok_b], sub_pay[is_2025 & ok_b], sub_dates[is_2025 & ok_b]),
                "2026": eval_trifecta_picks(picks_band_ev2[is_2026 & ok_b], sub_w[is_2026 & ok_b], sub_pay[is_2026 & ok_b], sub_dates[is_2026 & ok_b]),
            },
        }

        # 市場ブレンド較正: log Q ∝ alpha * log P + (1 - alpha) * log M
        logP = np.log(np.clip(sub_P, 1e-12, 1.0))
        logM = np.log(np.clip(M, 1e-12, 1.0))
        alphas = [0.0, 0.05, 0.1, 0.15, 0.2, 0.3, 0.5, 0.7, 1.0]
        rows_b = []
        idx_25 = np.arange(is_2025.sum())
        idx_26 = np.arange(is_2026.sum())
        for al in alphas:
            L = al * logP + (1.0 - al) * logM
            L -= L.max(axis=1, keepdims=True)
            Q = np.exp(L)
            Q /= Q.sum(axis=1, keepdims=True)
            ll25 = float(-np.log(np.clip(Q[is_2025][idx_25, sub_w[is_2025]], 1e-12, 1.0)).mean())
            ll26 = float(-np.log(np.clip(Q[is_2026][idx_26, sub_w[is_2026]], 1e-12, 1.0)).mean())
            rows_b.append({"alpha_model": al, "ll3_2025": round(ll25, 5), "ll3_2026": round(ll26, 5)})
        best_25 = min(rows_b, key=lambda r: r["ll3_2025"])
        sec5_blend[m] = {"grid": rows_b, "best_by_2025": best_25}

    results["closing_odds_hot5"] = sec4
    results["calibration_market_blend"] = sec5_blend

    # ==========================================================
    # 5. 較正(α): 温度スケーリング P_a ∝ P^a（P1で推定 → P2/P3で検証）
    # ==========================================================
    print("[5] Temperature scaling calibration (alpha)...")
    alphas_t = [0.7, 0.8, 0.85, 0.9, 0.95, 1.0, 1.05, 1.1, 1.2, 1.3]
    sec5_temp = {}
    for m in ["ensnw", "exnw", "pre", "pl"]:
        meta, P, w_tri, _pay_tri, _wq, _pq, _ex1 = loaded[m]
        per_vals = meta["period"].values
        m1 = per_vals == "P1_2025H2"
        m2 = per_vals == "P2_2026H1"
        m3 = per_vals == "P3_2026H2"
        b1_actual = (FIRST_BOAT[w_tri] == 1).astype(np.float64)
        grid = []
        for al in alphas_t:
            Q = temp_scale(P, al)
            ll_all = -np.log(np.clip(Q[np.arange(len(Q)), w_tri], 1e-12, 1.0))
            p1_q = (Q @ W_MAT)[:, 0]
            brier1 = (p1_q - b1_actual) ** 2
            grid.append({
                "alpha": al,
                "P1_ll3": round(float(ll_all[m1].mean()), 5),
                "P2_ll3": round(float(ll_all[m2].mean()), 5),
                "P3_ll3": round(float(ll_all[m3].mean()), 5),
                "P1_brier1": round(float(brier1[m1].mean()), 5),
                "P2_brier1": round(float(brier1[m2].mean()), 5),
                "P3_brier1": round(float(brier1[m3].mean()), 5),
                "P2_ece1": round(compute_ece(p1_q[m2], b1_actual[m2]), 5),
                "P3_ece1": round(compute_ece(p1_q[m3], b1_actual[m3]), 5),
            })
        best_p1 = min(grid, key=lambda r: r["P1_ll3"])
        base_1 = next(r for r in grid if r["alpha"] == 1.0)
        sec5_temp[m] = {"grid": grid, "best_by_P1": best_p1, "base_alpha_1": base_1}
    results["calibration_temperature"] = sec5_temp

    out_json.write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf8")
    print(f"\nSaved JSON: {out_json}")

    # コンソールサマリー出力
    print("\n=== [1] 大村(24) vs 常滑(08) (ensnw) ===")
    for g in ["大村(24)", "常滑(08)", "下関(19)", "全24場"]:
        for per in ["P1_2025H2", "P2_2026H1", "P3_2026H2", "ALL"]:
            d = results["venue_comparison"]["ensnw"][g][per]
            print(f"  {g:8s} {per:9s} n={d['n']:5d} LL3={d['ll3']:.4f} 1号={d['b1_win_pct']:5.1f}% 123={d['c123_pct']:4.1f}% | 3単3:{d['trifecta_top3']['roi_pct']:5.1f}%({d['trifecta_top3']['hit_rate_pct']:4.1f}%) | 2複2:{d['quinella_top2']['roi_pct']:5.1f}%({d['quinella_top2']['hit_rate_pct']:4.1f}%)")

    print("\n=== [2] 提出形比較 (ensnw, ALL) ===")
    for s in ["全24場", "大村(24)", "下関(19)", "荒れる5場", "全24場_p1>=0.70"]:
        print(f"  [{s}]")
        for fmt, d in results["ticket_formats_ensnw"][s]["ALL"].items():
            print(f"    {fmt:20s}: n={d['n']:5d} 当/30={d['hits_per_30']:5.2f} ({d['hit_rate_pct']:5.2f}%) ROI={d['roi_pct']:5.2f}% [{d['ci95_lo']:.1f}-{d['ci95_hi']:.1f}] exMax={d['ex_max_roi_pct']:5.2f}% 平均払={d['avg_hit_pay_yen']:6.1f}円")

    print("\n=== [3] 下関(19) 2連複2点 (ensnw) ===")
    for c, pv in results["shimonoseki_quinella2"]["ensnw"].items():
        for per in ["P1_2025H2", "P2_2026H1", "P3_2026H2", "ALL"]:
            d = pv[per]
            print(f"  {c:14s} {per:9s}: n={d['n']:4d} 的中={d['hit_rate_pct']:5.2f}% ROI={d['roi_pct']:5.2f}% [{d['ci95_lo']:.1f}-{d['ci95_hi']:.1f}] exMax={d['ex_max_roi_pct']:5.2f}%")

    print("\n=== [4] closing-odds 実オッズ帯2点 (hot5) ===")
    for m, d in results["closing_odds_hot5"].items():
        print(f"  [{m}] total={d['n_total']} (2025={d['n_2025']}, 2026={d['n_2026']})")
        for k in ["top3", "head_diff2", "real_band_30_100x_prob_top2", "real_band_30_100x_ev_top2"]:
            a, b = d[k]["2025"], d[k]["2026"]
            print(f"    {k:28s}: 2025 {a['roi_pct']:5.1f}% (当/30={a['hits_per_30']:4.2f}, [{a['ci95_lo']:.0f}-{a['ci95_hi']:.0f}]) | 2026 {b['roi_pct']:5.1f}% (当/30={b['hits_per_30']:4.2f}, [{b['ci95_lo']:.0f}-{b['ci95_hi']:.0f}])")

    print("\n=== [5a] 温度スケーリング較正 (P1最適α → P2/P3) ===")
    for m, d in results["calibration_temperature"].items():
        b = d["best_by_P1"]
        o = d["base_alpha_1"]
        print(f"  {m:6s}: best_alpha={b['alpha']:.2f} | P1 LL3 {o['P1_ll3']:.5f}->{b['P1_ll3']:.5f} | P2 LL3 {o['P2_ll3']:.5f}->{b['P2_ll3']:.5f} | P3 LL3 {o['P3_ll3']:.5f}->{b['P3_ll3']:.5f} | P3 ECE1 {o['P3_ece1']:.5f}->{b['P3_ece1']:.5f}")

    print("\n=== [5b] 市場ブレンド較正 (closing-odds) ===")
    for m, d in results["calibration_market_blend"].items():
        b = d["best_by_2025"]
        g0 = next(r for r in d["grid"] if r["alpha_model"] == 0.0)
        g1 = next(r for r in d["grid"] if r["alpha_model"] == 1.0)
        print(f"  {m:6s}: best_alpha_model={b['alpha_model']:.2f} | 2025 LL3 market={g0['ll3_2025']:.5f}, model={g1['ll3_2025']:.5f}, blend={b['ll3_2025']:.5f} | 2026 LL3 market={g0['ll3_2026']:.5f}, model={g1['ll3_2026']:.5f}, blend={b['ll3_2026']:.5f}")


if __name__ == "__main__":
    main()
