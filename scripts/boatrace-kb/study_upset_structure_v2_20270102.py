"""荒れ構造研究・発展検証スクリプト (2027-01-02 v2)

検証する4項目（すべて未使用期間 H2: 2026-04〜2026-12 で検証）:
1. オッズを使わず、出走表・展示・気象等からA〜D型を識別できるか（H1学習 -> H2評価）
2. 構造別のモデルブレンドで既存モデルの予測精度が改善するか（H1で重み決定 -> H2評価、日次ブートストラップ検定付き）
3. 強風・モーター・開催日目・2〜6号艇の実力差が、実際の予測誤差・確率較正にどう影響するか（H1/H2比較）
4. 全24場の構造別出現率（5場は実測＋推定、19場は推定と明記）とモデル性能（全24場実測）を比較し、メインレース場候補を選定

usage: python study_upset_structure_v2_20270102.py
"""
import json
import math
import pathlib
import sys
import warnings

import lightgbm as lgb
import numpy as np
import pandas as pd
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import accuracy_score, f1_score, roc_auc_score, confusion_matrix
from sklearn.preprocessing import StandardScaler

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
OUT_DIR = pathlib.Path(r"C:\Users\So2e\.gemini\antigravity-cli\brain\017ff087-9314-4f53-83f7-13589c3601f6\scratch")

ALL_VENUES = {
    "01": "桐生", "02": "戸田", "03": "江戸川", "04": "平和島",
    "05": "多摩川", "06": "浜名湖", "07": "蒲郡", "08": "常滑",
    "09": "津", "10": "三国", "11": "びわこ", "12": "住之江",
    "13": "尼崎", "14": "鳴門", "15": "丸亀", "16": "児島",
    "17": "宮島", "18": "徳山", "19": "下関", "20": "若松",
    "21": "芦屋", "22": "福岡", "23": "唐津", "24": "大村",
}
ODDS_VENUES = {"01", "02", "03", "04", "14"}
COMBO_TO_IDX = {f"{a}-{b}-{c}": i for i, (a, b, c) in enumerate(PERMS)}
P_B1 = np.array([p[0] - 1 for p in PERMS])
P_B2 = np.array([p[1] - 1 for p in PERMS])
EPS = 1e-12
SPLIT_DATE = "2026-03-31"  # H1: <= 2026-03-31, H2 (未使用テスト): >= 2026-04-01


def probs_to_entropy(P: np.ndarray):
    P = np.clip(P, EPS, 1.0)
    P = P / P.sum(axis=1, keepdims=True)
    N = P.shape[0]
    p1 = np.zeros((N, 6), dtype=np.float64)
    p12 = np.zeros((N, 6, 6), dtype=np.float64)
    for b in range(6):
        p1[:, b] = P[:, P_B1 == b].sum(axis=1)
    for i in range(120):
        p12[:, P_B1[i], P_B2[i]] += P[:, i]
    H_all = -np.sum(P * np.log(P), axis=1)
    H_1 = -np.sum(np.clip(p1, EPS, 1.0) * np.log(np.clip(p1, EPS, 1.0)), axis=1)
    H_12 = -np.sum(np.clip(p12, EPS, 1.0) * np.log(np.clip(p12, EPS, 1.0)), axis=(1, 2))
    H_23_g1 = np.maximum(H_all - H_1, 0.0)
    H_3_g12 = np.maximum(H_all - H_12, 0.0)
    return p1, H_all, H_1, H_23_g1, H_3_g12


def chain_ll(P: np.ndarray, actual_idx: np.ndarray):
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
    return (
        -np.log(p_full),
        -np.log(p_a1),
        -np.log(np.clip(p_a12 / p_a1, EPS, 1.0)),
        -np.log(np.clip(p_full / p_a12, EPS, 1.0)),
        p1[:, 0],  # 1号艇の1着予測確率
    )


def paired_day_bootstrap(dates: np.ndarray, diff: np.ndarray, n_boot: int = 2000, seed: int = 42):
    """diff = new_LL - base_LL (負なら改善)。日次クラスタで95%CIとp値を推定。"""
    tmp = pd.DataFrame({"date": dates, "diff": diff})
    day = tmp.groupby("date")["diff"].agg(["sum", "count"])
    s = day["sum"].to_numpy()
    c = day["count"].to_numpy()
    mean_diff = s.sum() / c.sum()
    rng = np.random.default_rng(seed)
    idx = rng.integers(0, len(day), size=(n_boot, len(day)))
    boot_means = s[idx].sum(axis=1) / c[idx].sum(axis=1)
    lo, hi = np.percentile(boot_means, [2.5, 97.5])
    p_improve = np.mean(boot_means < 0)
    return float(mean_diff), float(lo), float(hi), float(p_improve)


def build_all24_race_features():
    """全24場(2025-07以降)のレース単位特徴量を作成（オッズ特徴量ゼロ）。"""
    cols = [
        "date", "venue", "rno", "boat", "y_finish", "pre_grade",
        "pre_nat_win", "pre_nat_2", "pre_loc_win", "pre_motor_2", "pre_boat_2",
        "pre_age", "pre_r_st", "pre_r_ststd", "pre_r_fly_cnt",
        "pre_b1_rc_win", "pre_b1_rc_l_sashi", "pre_b1_rc_l_makuri", "pre_b1_rc_st",
        "pre_b1_nat_win", "pre_b1_grade", "pre_race_a1", "pre_race_natwin_std",
        "pre_race_maefuke", "pre_max_other_natwin", "pre_m_res", "pre_m_exrel",
        "ex_time", "ex_spread", "ex_std", "ex_din", "ex_dout",
        "wind", "wave", "ex_wind", "ex_wave", "meet_day",
        "pre_rt_final", "pre_rt_semi", "pre_rt_special", "pre_rt_yosen",
        "pre_v_inwin", "pre_v_k_nige", "pre_v_k_sashi", "pre_v_k_makuri", "pre_v_k_msashi",
    ]
    df = pd.read_parquet(FEAT_PATH, columns=cols)
    df["date"] = df["date"].astype(str).str[:10]
    df = df[df["date"] >= "2025-07-01"].copy()
    df["venue"] = df["venue"].astype(str).str.zfill(2)
    df["rno"] = df["rno"].astype(int)
    df["boat"] = df["boat"].astype(int)

    grp = df.groupby(["date", "venue", "rno"], sort=False)
    agg = grp.agg(
        nat_win_mean=("pre_nat_win", "mean"),
        nat_win_min=("pre_nat_win", "min"),
        nat_win_max=("pre_nat_win", "max"),
        motor_2_std=("pre_motor_2", "std"),
        motor_2_spread=("pre_motor_2", lambda s: s.max() - s.min()),
        motor_res_std=("pre_m_res", "std"),
        age_std=("pre_age", "std"),
        r_st_std=("pre_r_st", "std"),
        r_ststd_mean=("pre_r_ststd", "mean"),
        n_pre_fly=("pre_r_fly_cnt", lambda s: (s > 0).sum()),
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
        pre_v_inwin=("pre_v_inwin", "first"),
        pre_v_k_nige=("pre_v_k_nige", "first"),
        pre_v_k_sashi=("pre_v_k_sashi", "first"),
        pre_v_k_makuri=("pre_v_k_makuri", "first"),
        pre_v_k_msashi=("pre_v_k_msashi", "first"),
    ).reset_index()

    # 1号艇
    b1 = df[df["boat"] == 1][
        ["date", "venue", "rno", "pre_motor_2", "pre_m_res", "pre_m_exrel",
         "ex_time", "ex_din", "pre_loc_win", "pre_r_st", "pre_r_ststd", "pre_r_fly_cnt"]
    ].rename(columns={
        "pre_motor_2": "b1_motor_2",
        "pre_m_res": "b1_motor_res",
        "pre_m_exrel": "b1_motor_exrel",
        "ex_time": "b1_ex_time",
        "ex_din": "b1_ex_din",
        "pre_loc_win": "b1_loc_win",
        "pre_r_st": "b1_r_st",
        "pre_r_ststd": "b1_r_ststd",
        "pre_r_fly_cnt": "b1_fly_cnt",
    })
    agg = agg.merge(b1, on=["date", "venue", "rno"], how="left")

    # 2〜6号艇
    out = df[df["boat"] >= 2]
    oagg = out.groupby(["date", "venue", "rno"], sort=False).agg(
        other_natwin_std=("pre_nat_win", "std"),
        other_natwin_mean=("pre_nat_win", "mean"),
        other_natwin_spread=("pre_nat_win", lambda s: s.max() - s.min()),
        other_motor_std=("pre_motor_2", "std"),
        other_motor_res_std=("pre_m_res", "std"),
        other_ex_std=("ex_time", "std"),
        other_a1=("pre_grade", lambda s: (s == "A1").sum() if s.dtype == object else (s == 1).sum()),
        b2_3_nat_max=("pre_nat_win", lambda s: s.nlargest(2).mean()),
    ).reset_index()
    agg = agg.merge(oagg, on=["date", "venue", "rno"], how="left")

    # 派生
    agg["b1_nat_gap"] = agg["pre_b1_nat_win"] - agg["pre_max_other_natwin"]
    agg["b1_vs_mean_nat"] = agg["pre_b1_nat_win"] - agg["other_natwin_mean"]
    agg["nat_win_spread"] = agg["nat_win_max"] - agg["nat_win_min"]
    agg["ex_wind_eff"] = agg["ex_wind"].fillna(agg["wind"])
    agg["ex_wave_eff"] = agg["ex_wave"].fillna(agg["wave"])
    agg["is_high_grade_race"] = ((agg["pre_rt_final"] > 0) | (agg["pre_rt_semi"] > 0)).astype(int)
    agg["venue_code_num"] = agg["venue"].astype(int)
    agg["venue_name"] = agg["venue"].map(ALL_VENUES)
    agg["half"] = np.where(agg["date"] <= SPLIT_DATE, "H1", "H2")
    return agg


def assign_abcd(h1_hi, h23_hi):
    out = np.empty(len(h1_hi), dtype=object)
    out[(~h1_hi) & (~h23_hi)] = "A"
    out[(~h1_hi) & (h23_hi)] = "B"
    out[(h1_hi) & (~h23_hi)] = "C"
    out[(h1_hi) & (h23_hi)] = "D"
    return out


def main():
    print("1. Loading payouts (all 24 venues, 2025-07+)...")
    p = pd.read_parquet(PAYOUTS_PATH)
    tf = p[(p["bet"] == "trifecta") & p["pop"].notna() & p["amount"].notna()].copy()
    tf["date"] = tf["date"].astype(str).str[:10]
    tf = tf[tf["date"] >= "2025-07-01"].copy()
    tf["venue"] = tf["venue"].astype(str).str.zfill(2)
    tf["rno"] = tf["rno"].astype(int)
    tf["pop"] = tf["pop"].astype(int)
    tf["amount"] = tf["amount"].astype(float)
    cnt = tf.groupby(["date", "venue", "rno"]).size()
    tf = tf.set_index(["date", "venue", "rno"]).loc[cnt[cnt == 1].index].reset_index()
    tf["win_idx"] = tf["combo"].map(COMBO_TO_IDX)
    tf = tf[tf["win_idx"].notna()].copy()
    tf["win_idx"] = tf["win_idx"].astype(int)
    tf["win_b1"] = tf["combo"].str.slice(0, 1).astype(int)
    tf["b1_won"] = (tf["win_b1"] == 1).astype(int)

    print("2. Building race-level features (all 24 venues)...")
    feat_all = build_all24_race_features()
    base = tf.merge(feat_all, on=["date", "venue", "rno"], how="inner")
    print(f"   All 24 venues merged races (2025-07~2026-12): {len(base):,} (H1={(base['half']=='H1').sum():,}, H2={(base['half']=='H2').sum():,})")

    print("3. Loading closing odds (5 venues)...")
    res_map = {
        (r.date, r.venue, r.rno): r.win_idx
        for r in base[["date", "venue", "rno", "win_idx"]].itertuples(index=False)
    }
    odds_rows = []
    P_mkt_list = []
    with open(ODDS_PATH, encoding="utf-8") as f:
        for line in f:
            d = json.loads(line)
            v = str(d["venue"]).zfill(2)
            key = (d["date"], v, int(d["race"]))
            if key not in res_map:
                continue
            odds = d.get("odds") or {}
            if len(odds) < 120:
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
            P_mkt_list.append(inv / inv.sum())
            odds_rows.append({"date": d["date"], "venue": v, "rno": int(d["race"])})

    odds_keys = pd.DataFrame(odds_rows)
    P_mkt = np.vstack(P_mkt_list)
    _, H_all_m, H_1_m, H_23_m, H_3_m = probs_to_entropy(P_mkt)
    odds_keys["mkt_H_all"] = H_all_m
    odds_keys["mkt_H_1"] = H_1_m
    odds_keys["mkt_H_23"] = H_23_m
    odds_keys["mkt_H_3"] = H_3_m

    # 既存モデル予測の読み込み（全24場）
    print("4. Loading existing model predictions (pre, ex, exnw, pl, ens, ensnw)...")
    model_names = ["pre", "ex", "exnw", "pl", "ens", "ensnw"]
    base_dt_idx = pd.MultiIndex.from_frame(
        pd.DataFrame({"date": pd.to_datetime(base["date"]), "venue": base["venue"], "rno": base["rno"]})
    )
    P_models = {}
    ok_all = np.ones(len(base), dtype=bool)
    pos_map = {}
    for mn in model_names:
        km, Pm, _ = load_preds(str(PRED_DIR), mn)
        km["venue"] = km["venue"].astype(str).str.zfill(2)
        km["rno"] = km["rno"].astype(int)
        km_idx = pd.MultiIndex.from_frame(km[["date", "venue", "rno"]])
        pos = km_idx.get_indexer(base_dt_idx)
        pos_map[mn] = pos
        ok_all &= (pos >= 0)
        P_models[mn] = Pm

    base = base.loc[ok_all].reset_index(drop=True)
    for mn in model_names:
        P_models[mn] = P_models[mn][pos_map[mn][ok_all]]
    print(f"   All 24 venues with all 6 model preds: {len(base):,}")

    # 全24場の各モデルLL & 1号艇予測勝率を計算
    wi_all = base["win_idx"].to_numpy()
    for mn in ["pre", "ex", "exnw", "pl", "ens", "ensnw"]:
        ll_all, ll_1, ll_2, ll_3, p_b1 = chain_ll(P_models[mn], wi_all)
        base[f"{mn}_ll_all"] = ll_all
        base[f"{mn}_ll_1"] = ll_1
        base[f"{mn}_ll_2"] = ll_2
        base[f"{mn}_ll_3"] = ll_3
        base[f"{mn}_p_b1"] = p_b1

    # 5場サブセット（市場オッズ結合）
    base["row_id"] = np.arange(len(base))
    sub5_meta = base.merge(odds_keys, on=["date", "venue", "rno"], how="inner")
    # P_mkt を同じ行順で揃える
    ok_map = odds_keys.reset_index().rename(columns={"index": "mkt_row"})
    sub5_meta = sub5_meta.merge(ok_map[["date", "venue", "rno", "mkt_row"]], on=["date", "venue", "rno"], how="left")
    P_mkt5 = P_mkt[sub5_meta["mkt_row"].to_numpy()]
    m_ll_all, m_ll_1, m_ll_2, m_ll_3, m_p_b1 = chain_ll(P_mkt5, sub5_meta["win_idx"].to_numpy())
    sub5_meta["mkt_ll_all"] = m_ll_all
    sub5_meta["mkt_ll_1"] = m_ll_1
    sub5_meta["mkt_ll_2"] = m_ll_2
    sub5_meta["mkt_ll_3"] = m_ll_3
    sub5_meta["mkt_p_b1"] = m_p_b1

    # H1のみで市場しきい値を決定（リーク防止！）
    h1_5 = (sub5_meta["half"] == "H1").to_numpy()
    h2_5 = ~h1_5
    th_H1 = float(np.median(sub5_meta.loc[h1_5, "mkt_H_1"]))
    th_H23 = float(np.median(sub5_meta.loc[h1_5, "mkt_H_23"]))
    sub5_meta["true_h1_hi"] = (sub5_meta["mkt_H_1"] >= th_H1).astype(int)
    sub5_meta["true_h23_hi"] = (sub5_meta["mkt_H_23"] >= th_H23).astype(int)
    sub5_meta["true_abcd"] = assign_abcd(sub5_meta["true_h1_hi"].to_numpy() == 1, sub5_meta["true_h23_hi"].to_numpy() == 1)

    print(f"   5-venue odds subset: {len(sub5_meta):,} (H1={h1_5.sum():,}, H2={h2_5.sum():,})")
    print(f"   H1-fixed thresholds: th_H1={th_H1:.4f}, th_H23={th_H23:.4f}")

    # =====================================================================
    # 検証1: オッズを使わず、出走表・展示・気象等からA〜D型を識別できるか
    # =====================================================================
    print("\n" + "=" * 80)
    print("CHECK 1: CAN WE CLASSIFY A-D TYPES WITHOUT ODDS? (Train: H1 -> Test: H2)")
    print("=" * 80)
    pre_feats = [
        "pre_b1_nat_win", "b1_nat_gap", "b1_vs_mean_nat", "pre_b1_rc_win",
        "pre_b1_rc_l_sashi", "pre_b1_rc_l_makuri", "pre_b1_rc_st", "pre_b1_grade",
        "pre_race_a1", "other_a1", "pre_race_natwin_std", "other_natwin_std",
        "other_natwin_spread", "nat_win_mean", "nat_win_spread", "pre_max_other_natwin",
        "b2_3_nat_max", "b1_motor_2", "b1_motor_res", "motor_2_std", "motor_2_spread",
        "other_motor_std", "b1_fly_cnt", "n_pre_fly", "pre_race_maefuke",
        "age_std", "r_st_std", "r_ststd_mean", "rno", "meet_day",
        "is_high_grade_race", "pre_v_inwin", "pre_v_k_nige", "pre_v_k_sashi",
        "pre_v_k_makuri", "pre_v_k_msashi",
    ]
    ex_extra_feats = [
        "ex_spread", "ex_std", "other_ex_std", "b1_ex_din", "b1_motor_exrel",
        "ex_wind_eff", "ex_wave_eff",
    ]
    # pre_b1_grade が文字列なら数値化
    for ddf in [base, sub5_meta]:
        if ddf["pre_b1_grade"].dtype == object:
            gmap = {"A1": 4, "A2": 3, "B1": 2, "B2": 1}
            ddf["pre_b1_grade"] = ddf["pre_b1_grade"].map(gmap).fillna(2)

    def fit_eval_classifier(cols, label):
        X_tr = sub5_meta.loc[h1_5, cols].copy()
        X_te = sub5_meta.loc[h2_5, cols].copy()
        y1_tr = sub5_meta.loc[h1_5, "true_h1_hi"].to_numpy()
        y1_te = sub5_meta.loc[h2_5, "true_h1_hi"].to_numpy()
        y23_tr = sub5_meta.loc[h1_5, "true_h23_hi"].to_numpy()
        y23_te = sub5_meta.loc[h2_5, "true_h23_hi"].to_numpy()
        params = dict(
            n_estimators=250, learning_rate=0.04, num_leaves=15,
            min_child_samples=80, subsample=0.8, colsample_bytree=0.8,
            random_state=42, verbose=-1,
        )
        m1 = lgb.LGBMClassifier(**params).fit(X_tr, y1_tr)
        m23 = lgb.LGBMClassifier(**params).fit(X_tr, y23_tr)
        p1_te = m1.predict_proba(X_te)[:, 1]
        p23_te = m23.predict_proba(X_te)[:, 1]
        auc1 = roc_auc_score(y1_te, p1_te)
        auc23 = roc_auc_score(y23_te, p23_te)
        acc1 = accuracy_score(y1_te, p1_te >= 0.5)
        acc23 = accuracy_score(y23_te, p23_te >= 0.5)
        pred_abcd = assign_abcd(p1_te >= 0.5, p23_te >= 0.5)
        true_abcd = sub5_meta.loc[h2_5, "true_abcd"].to_numpy()
        acc4 = accuracy_score(true_abcd, pred_abcd)
        f1_macro = f1_score(true_abcd, pred_abcd, average="macro")
        print(f"  [{label}] H2 AUC(H1軸)={auc1:.4f} Acc={acc1*100:.1f}% | AUC(H23軸)={auc23:.4f} Acc={acc23*100:.1f}% | 4分類Acc={acc4*100:.1f}% MacroF1={f1_macro:.3f}")
        return m1, m23, p1_te, p23_te, pred_abcd, {"auc1": auc1, "auc23": auc23, "acc1": acc1, "acc23": acc23, "acc4": acc4, "f1_macro": f1_macro}

    # ※全24場へ外挿するために「会場ダミーなし・会場特性数値(`pre_v_*`)あり」モデルを主軸にする！
    m1_pre, m23_pre, p1_pre_te, p23_pre_te, pred_pre_te, res_pre = fit_eval_classifier(pre_feats, "出走表+場特性のみ(pre)")
    m1_ex, m23_ex, p1_ex_te, p23_ex_te, pred_ex_te, res_ex = fit_eval_classifier(pre_feats + ex_extra_feats, "出走表+展示+気象(ex)")
    # 参考: 場ID込み
    _m1_v, _m23_v, _, _, _, res_ex_v = fit_eval_classifier(pre_feats + ex_extra_feats + ["venue_code_num"], "出走表+展示+気象+場ID")

    # さらに「既存モデル(ens/pre)自体のエントロピー」を特徴量に加えた場合も確認（オッズなし！）
    for mn in ["pre", "ex", "ens"]:
        _, h_all, h_1, h_23, _ = probs_to_entropy(P_models[mn])
        base[f"{mn}_H_1"] = h_1
        base[f"{mn}_H_23"] = h_23
        sub5_meta[f"{mn}_H_1"] = h_1[sub5_meta["row_id"].to_numpy()]
        sub5_meta[f"{mn}_H_23"] = h_23[sub5_meta["row_id"].to_numpy()]

    model_ent_feats = pre_feats + ex_extra_feats + ["pre_H_1", "pre_H_23", "ex_H_1", "ex_H_23"]
    m1_me, m23_me, p1_me_te, p23_me_te, pred_me_te, res_me = fit_eval_classifier(model_ent_feats, "出走表+展示+気象+モデルH")

    # 混同行列 (ex)
    labels4 = ["A", "B", "C", "D"]
    true_h2_abcd = sub5_meta.loc[h2_5, "true_abcd"].to_numpy()
    cm = pd.DataFrame(confusion_matrix(true_h2_abcd, pred_ex_te, labels=labels4), index=[f"真{x}" for x in labels4], columns=[f"予{x}" for x in labels4])
    print("\n--- 1B. Confusion Matrix on H2 (ex, odds-free) ---")
    print(cm.to_string())
    # H2 での真 vs 推定の構成比
    dist_cmp = pd.DataFrame({
        "真(市場実測)%": pd.Series(true_h2_abcd).value_counts(normalize=True).reindex(labels4).fillna(0) * 100,
        "推定(ex)%": pd.Series(pred_ex_te).value_counts(normalize=True).reindex(labels4).fillna(0) * 100,
        "推定(モデルH込)%": pd.Series(pred_me_te).value_counts(normalize=True).reindex(labels4).fillna(0) * 100,
    })
    print("\n--- 1C. H2 Class Share (True vs Odds-free Predicted) ---")
    print(dist_cmp.round(1).to_string())

    # 重要度Top10
    imp1 = pd.Series(m1_ex.feature_importances_, index=pre_feats + ex_extra_feats).sort_values(ascending=False).head(8)
    imp23 = pd.Series(m23_ex.feature_importances_, index=pre_feats + ex_extra_feats).sort_values(ascending=False).head(8)
    print("\n--- 1D. Top Features (Odds-free LGB) ---")
    print("  H_1軸:", ", ".join([f"{k}({v})" for k, v in imp1.items()]))
    print("  H_23軸:", ", ".join([f"{k}({v})" for k, v in imp23.items()]))

    # =====================================================================
    # 検証2: 構造別のモデルブレンドで予測精度が改善するか (H1で最適化 -> H2検証)
    # =====================================================================
    print("\n" + "=" * 80)
    print("CHECK 2: DOES STRUCTURE-AWARE BLENDING IMPROVE H2 LOGLOSS?")
    print("=" * 80)
    row5 = sub5_meta["row_id"].to_numpy()
    wi5 = sub5_meta["win_idx"].to_numpy()
    d5 = sub5_meta["date"].to_numpy()
    P_pre5 = P_models["pre"][row5]
    P_ex5 = P_models["ex"][row5]
    P_pl5 = P_models["pl"][row5]
    P_ens5 = P_models["ens"][row5]
    P_exnw5 = P_models["exnw"][row5]

    # H1で全レース共通の最適 (pre, ex, pl) 重み vs 構造別最適重み を探索
    def best_w_ex(P_a, P_b, ai, mask):
        best = (0.5, 999.0)
        for w in np.linspace(0, 1, 21):
            ll = -np.log(np.clip((w * P_a[mask] + (1 - w) * P_b[mask])[np.arange(mask.sum()), ai[mask]], EPS, 1.0)).mean()
            if ll < best[1]:
                best = (float(w), float(ll))
        return best

    # 2A. 既存基準 (ens) & グローバル最適 (ex + pre)
    w_glob, ll_glob_h1 = best_w_ex(P_ex5, P_pre5, wi5, h1_5)
    P_glob_h2 = w_glob * P_ex5[h2_5] + (1 - w_glob) * P_pre5[h2_5]
    ll_ens_h2 = -np.log(np.clip(P_ens5[h2_5][np.arange(h2_5.sum()), wi5[h2_5]], EPS, 1.0))
    ll_ex_h2 = -np.log(np.clip(P_ex5[h2_5][np.arange(h2_5.sum()), wi5[h2_5]], EPS, 1.0))
    ll_pre_h2 = -np.log(np.clip(P_pre5[h2_5][np.arange(h2_5.sum()), wi5[h2_5]], EPS, 1.0))
    ll_glob_h2 = -np.log(np.clip(P_glob_h2[np.arange(h2_5.sum()), wi5[h2_5]], EPS, 1.0))
    print(f"  Baseline H2 LL (5 venues, n={h2_5.sum():,}):")
    print(f"    mkt={sub5_meta.loc[h2_5, 'mkt_ll_all'].mean():.5f} | ens={ll_ens_h2.mean():.5f} | ex={ll_ex_h2.mean():.5f} | pre={ll_pre_h2.mean():.5f}")
    print(f"    global (ex*w + pre*(1-w), H1 w_ex={w_glob:.2f}): H2 LL={ll_glob_h2.mean():.5f}")

    # 2B. 構造別重み (H1学習) -> オラクル(真のA-D) & オッズなし(推定A-D) で H2評価
    w_struct = {}
    pred_h1_abcd = assign_abcd(m1_ex.predict_proba(sub5_meta.loc[h1_5, pre_feats + ex_extra_feats])[:, 1] >= 0.5,
                               m23_ex.predict_proba(sub5_meta.loc[h1_5, pre_feats + ex_extra_feats])[:, 1] >= 0.5)
    print("\n  H1-learned optimal w_ex (ex*w + pre*(1-w)) by TRUE A-D type:")
    for st in labels4:
        m_st = h1_5 & (sub5_meta["true_abcd"].to_numpy() == st)
        w, ll = best_w_ex(P_ex5, P_pre5, wi5, m_st)
        w_struct[st] = w
        print(f"    {st}: n={m_st.sum():,} w_ex={w:.2f} (w_pre={1-w:.2f})")

    # オラクル H2 適用
    P_oracle_h2 = np.zeros_like(P_ex5[h2_5])
    for i, st in enumerate(true_h2_abcd):
        w = w_struct[st]
        P_oracle_h2[i] = w * P_ex5[h2_5][i] + (1 - w) * P_pre5[h2_5][i]
    ll_oracle_h2 = -np.log(np.clip(P_oracle_h2[np.arange(h2_5.sum()), wi5[h2_5]], EPS, 1.0))

    # オッズなし予測(ex) H2 適用
    P_pred_h2 = np.zeros_like(P_ex5[h2_5])
    for i, st in enumerate(pred_ex_te):
        w = w_struct[st]
        P_pred_h2[i] = w * P_ex5[h2_5][i] + (1 - w) * P_pre5[h2_5][i]
    ll_pred_h2 = -np.log(np.clip(P_pred_h2[np.arange(h2_5.sum()), wi5[h2_5]], EPS, 1.0))

    # 3モデル(pre, ex, pl)グローバル最適 vs 構造別(ex, pre, pl)
    # まずH2での日次ブートストラップ検定
    print("\n  H2 Comparison (vs global ex+pre and vs ens; negative = IMPROVED):")
    for name, ll_arr in [
        ("構造別(オラクルA-D) vs 全体ex+pre", ll_oracle_h2 - ll_glob_h2),
        ("構造別(オッズなしA-D) vs 全体ex+pre", ll_pred_h2 - ll_glob_h2),
        ("全体ex+pre vs 既存ens", ll_glob_h2 - ll_ens_h2),
        ("構造別(オラクルA-D) vs 既存ens", ll_oracle_h2 - ll_ens_h2),
        ("構造別(オッズなしA-D) vs 既存ens", ll_pred_h2 - ll_ens_h2),
    ]:
        md, lo, hi, p_imp = paired_day_bootstrap(d5[h2_5], ll_arr)
        print(f"    {name:34s}: diff={md:+.5f} [95%CI {lo:+.5f}, {hi:+.5f}] p(改善)={p_imp:.3f}")

    # 構造タイプ別のH2 LL差（ex vs pre vs ens）
    print("\n  H2 Detail by True A-D Type (LL_pre vs LL_ex vs LL_ens):")
    for st in labels4:
        msk = (true_h2_abcd == st)
        print(f"    {st} (n={msk.sum():,}): mkt={sub5_meta.loc[h2_5, 'mkt_ll_all'].to_numpy()[msk].mean():.4f} | pre={ll_pre_h2[msk].mean():.4f} | ex={ll_ex_h2[msk].mean():.4f} | ens={ll_ens_h2[msk].mean():.4f} | ex-pre={(ll_ex_h2[msk]-ll_pre_h2[msk]).mean():+.4f}")

    # さらに「全24場 H2」でも global (ex + pre) vs ens をテスト！
    h1_24 = (base["half"] == "H1").to_numpy()
    h2_24 = ~h1_24
    w24_glob, _ = best_w_ex(P_models["ex"], P_models["pre"], wi_all, h1_24)
    P24_glob_h2 = w24_glob * P_models["ex"][h2_24] + (1 - w24_glob) * P_models["pre"][h2_24]
    ll24_glob_h2 = -np.log(np.clip(P24_glob_h2[np.arange(h2_24.sum()), wi_all[h2_24]], EPS, 1.0))
    ll24_ens_h2 = base.loc[h2_24, "ens_ll_all"].to_numpy()
    md24, lo24, hi24, p24 = paired_day_bootstrap(base.loc[h2_24, "date"].to_numpy(), ll24_glob_h2 - ll24_ens_h2)
    print(f"\n  [ALL 24 VENUES H2, n={h2_24.sum():,}] global(w_ex={w24_glob:.2f}*ex + {1-w24_glob:.2f}*pre) vs ens: diff={md24:+.5f} [95%CI {lo24:+.5f}, {hi24:+.5f}] p(改善)={p24:.3f}")

    # =====================================================================
    # 検証3: 強風・モーター・開催日目・2〜6号艇実力差が予測誤差/較正に与える影響
    # =====================================================================
    print("\n" + "=" * 80)
    print("CHECK 3: IMPACT OF WIND / MOTOR / MEET_DAY / OTHER_STD ON PREDICTION ERROR")
    print("=" * 80)

    def check_factor(ddf, col, bins, labels, title, has_mkt=True):
        print(f"\n  [{title}]")
        tmp = ddf.copy()
        tmp["bin"] = pd.cut(pd.to_numeric(tmp[col], errors="coerce"), bins=bins, labels=labels, right=False)
        rows = []
        for b, g in tmp.groupby("bin", observed=True):
            gh1 = g[g["half"] == "H1"]
            gh2 = g[g["half"] == "H2"]
            r = {
                "bin": str(b),
                "n": len(g),
                "b1実測%": g["b1_won"].mean() * 100,
                "ens_b1予測%": g["ens_p_b1"].mean() * 100,
                "ens誤差(予-実)": (g["ens_p_b1"].mean() - g["b1_won"].mean()) * 100,
                "ens_LL1": g["ens_ll_1"].mean(),
                "ens_LL3": g["ens_ll_3"].mean(),
                "ex-pre(LL)": (g["ex_ll_all"] - g["pre_ll_all"]).mean(),
            }
            if has_mkt:
                r["mkt誤差(予-実)"] = (g["mkt_p_b1"].mean() - g["b1_won"].mean()) * 100
                r["dLL_H1"] = (gh1["ens_ll_all"] - gh1["mkt_ll_all"]).mean() if len(gh1) else np.nan
                r["dLL_H2"] = (gh2["ens_ll_all"] - gh2["mkt_ll_all"]).mean() if len(gh2) else np.nan
                r["dLL1_H1"] = (gh1["ens_ll_1"] - gh1["mkt_ll_1"]).mean() if len(gh1) else np.nan
                r["dLL1_H2"] = (gh2["ens_ll_1"] - gh2["mkt_ll_1"]).mean() if len(gh2) else np.nan
            else:
                r["ens_LL_H1"] = gh1["ens_ll_all"].mean() if len(gh1) else np.nan
                r["ens_LL_H2"] = gh2["ens_ll_all"].mean() if len(gh2) else np.nan
            rows.append(r)
        print(pd.DataFrame(rows).round(4).to_string(index=False))

    print("\n  --- 3A. 5 Venues (with Market Odds baseline, H1/H2 ΔLL) ---")
    check_factor(sub5_meta, "ex_wind_eff", [-1, 2, 4, 6, 99], ["0-1m", "2-3m", "4-5m", "6m+"], "風速 (ex_wind優先)", True)
    check_factor(sub5_meta, "b1_motor_res", [-99, -0.5, 0.0, 0.5, 99], ["<-0.5(低)", "-0.5~0", "0~0.5", "0.5+(高)"], "1号艇 モーター実績 (pre_m_res)", True)
    check_factor(sub5_meta, "meet_day", [1, 2, 4, 6, 99], ["初日(1)", "2-3日目", "4-5日目", "6日目+"], "開催日目", True)
    check_factor(sub5_meta, "other_natwin_std", [0, 0.5, 0.9, 1.3, 99], ["<0.5(外拮抗)", "0.5-0.9", "0.9-1.3", "1.3+(外差大)"], "2-6号艇 勝率バラつき(std)", True)

    print("\n  --- 3B. ALL 24 Venues Calibration Check (n=85k+, no market odds) ---")
    check_factor(base, "ex_wind_eff", [-1, 2, 4, 6, 99], ["0-1m", "2-3m", "4-5m", "6m+"], "全24場・風速", False)
    check_factor(base, "b1_motor_res", [-99, -0.5, 0.0, 0.5, 99], ["<-0.5(低)", "-0.5~0", "0~0.5", "0.5+(高)"], "全24場・1号艇モーター実績", False)
    check_factor(base, "meet_day", [1, 2, 4, 6, 99], ["初日(1)", "2-3日目", "4-5日目", "6日目+"], "全24場・開催日目", False)
    check_factor(base, "other_natwin_std", [0, 0.5, 0.9, 1.3, 99], ["<0.5(外拮抗)", "0.5-0.9", "0.9-1.3", "1.3+(外差大)"], "全24場・2-6号艇勝率std", False)

    # =====================================================================
    # 検証4: 全24場の構造別出現率（実測/推定を区別）とモデル性能比較
    # =====================================================================
    print("\n" + "=" * 80)
    print("CHECK 4: ALL 24 VENUES STRUCTURE SHARE (MEASURED vs ESTIMATED) & MODEL PERF")
    print("=" * 80)
    # H1で学習したオッズなし識別器(ex)で、全24場の H2（未使用期間）を推定！
    X_all24_h2 = base.loc[h2_24, pre_feats + ex_extra_feats]
    p1_24 = m1_ex.predict_proba(X_all24_h2)[:, 1]
    p23_24 = m23_ex.predict_proba(X_all24_h2)[:, 1]
    base_h2 = base.loc[h2_24].copy()
    base_h2["est_abcd"] = assign_abcd(p1_24 >= 0.5, p23_24 >= 0.5)
    base_h2["est_p_h1"] = p1_24
    base_h2["est_p_h23"] = p23_24

    # 5場の実測 H2 A-D% も用意
    true_share5 = {}
    for vcode, vg in sub5_meta.loc[h2_5].groupby("venue"):
        vc = vg["true_abcd"].value_counts(normalize=True) * 100
        true_share5[vcode] = {k: float(vc.get(k, 0.0)) for k in labels4}

    vrows = []
    for vcode, vg in base_h2.groupby("venue"):
        vc = vg["est_abcd"].value_counts(normalize=True) * 100
        has_odds = vcode in ODDS_VENUES
        row = {
            "code": vcode,
            "venue": ALL_VENUES[vcode],
            "区分": "実測有(5場)" if has_odds else "推定のみ",
            "n_H2": len(vg),
            "est_A%": vc.get("A", 0.0),
            "est_B%": vc.get("B", 0.0),
            "est_C%": vc.get("C", 0.0),
            "est_D%": vc.get("D", 0.0),
            "true_A%": true_share5[vcode]["A"] if has_odds else np.nan,
            "true_B%": true_share5[vcode]["B"] if has_odds else np.nan,
            "true_C%": true_share5[vcode]["C"] if has_odds else np.nan,
            "true_D%": true_share5[vcode]["D"] if has_odds else np.nan,
            "b1_win%": vg["b1_won"].mean() * 100,
            "top10%": (vg["pop"] <= 10).mean() * 100,
            "manfune%": (vg["amount"] >= 10000).mean() * 100,
            "med_yen": vg["amount"].median(),
            "ens_LL": vg["ens_ll_all"].mean(),
            "pre_LL": vg["pre_ll_all"].mean(),
            "ex_LL": vg["ex_ll_all"].mean(),
            "ens_LL1": vg["ens_ll_1"].mean(),
            "ens_LL3": vg["ens_ll_3"].mean(),
            "展示ゲイン": (vg["pre_ll_all"] - vg["ens_ll_all"]).mean(),
            "b1較正誤差": (vg["ens_p_b1"].mean() - vg["b1_won"].mean()) * 100,
        }
        vrows.append(row)

    vdf = pd.DataFrame(vrows).sort_values("ens_LL")
    print("\n--- 4A. All 24 Venues on Unused Period H2 (2026-04~2026-12) ---")
    print(vdf.round(3).to_string(index=False))

    # 5場のみ: 対市場 ΔLL も併記
    print("\n--- 4B. 5 Measured Venues: True vs Estimated A-D & Model vs Market ΔLL (H2) ---")
    r5 = []
    for vcode, vg in sub5_meta.loc[h2_5].groupby("venue"):
        d_ens = (vg["ens_ll_all"] - vg["mkt_ll_all"]).mean()
        d_pre = (vg["pre_ll_all"] - vg["mkt_ll_all"]).mean()
        d_ex = (vg["ex_ll_all"] - vg["mkt_ll_all"]).mean()
        d_ens1 = (vg["ens_ll_1"] - vg["mkt_ll_1"]).mean()
        d_ens3 = (vg["ens_ll_3"] - vg["mkt_ll_3"]).mean()
        r5.append({
            "venue": ALL_VENUES[vcode],
            "n_H2": len(vg),
            "mkt_LL": vg["mkt_ll_all"].mean(),
            "ens_ΔLL": d_ens,
            "ex_ΔLL": d_ex,
            "pre_ΔLL": d_pre,
            "ens_ΔLL1": d_ens1,
            "ens_ΔLL3": d_ens3,
        })
    print(pd.DataFrame(r5).sort_values("ens_ΔLL").round(4).to_string(index=False))

    # 保存
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    vdf.to_csv(OUT_DIR / "all24_h2_structure_perf.csv", index=False, encoding="utf-8-sig")
    print(f"\nDONE. Saved {OUT_DIR / 'all24_h2_structure_perf.csv'}")


if __name__ == "__main__":
    main()
