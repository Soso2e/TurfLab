"""徳山(18)・下関(19)・大村(24) メイン研究対象 総合検証スクリプト (2027-01-02)

【厳密な時間分割（オッズは予測入力に一切使わない）】
- 学習・補正パラメータ推定期間 (TRAIN): 2025-07-01 〜 2026-06-30（12ヶ月）
- 新たな未使用テスト期間 (TEST):        2026-07-01 〜 2026-12-10（約5.3ヶ月、完全未使用）

検証内容:
1. 強風・1号艇モーター実績・開催日目による1号艇の較正バイアス補正（logit較正）vs 既存モデル(ens/ex/pre)
   - TRAINで学習した較正モデルを、TESTの3場(18,19,24)と全24場でアウトオブサンプル評価（日次ブートストラップ検定付き）
2. 2〜6号艇の実力差を利用した2・3着予測の改善（温度スケーリング / 条件付きエントロピー補正）
   - 「外が拮抗しているほど2・3着|1着の確率分布をフラット化する」シンプルな確率較正をTRAINで学習 -> TESTで検証
3. 場別・月別・レース構造別（A〜D型、オッズ不使用推定）の予測精度と仮想回収率を比較
   - 全24場共通の確定払戻ベース仮想回収率（均等100円: 1位予想単勝/2連単/3連単Top1/Top3/Top6）
   - 実測全120通りオッズ取得済みサンプル（top3-trifecta.ndjson）があれば、対市場 ΔLL も参考表示
4. 徳山・下関・大村のメインレース場適性の最終評価サマリー
"""
import json
import math
import pathlib
import sys
import warnings

import lightgbm as lgb
import numpy as np
import pandas as pd
from scipy.optimize import minimize
from sklearn.linear_model import LogisticRegression
from sklearn.preprocessing import StandardScaler

warnings.filterwarnings("ignore")

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))
from ccm import PERMS  # noqa: E402
from evalkit import load_preds  # noqa: E402

DATA_ROOT = pathlib.Path(r"C:\#Project\Server\TurfLab-data\boatrace-research")
PAYOUTS_PATH = DATA_ROOT / "kb-research" / "parsed" / "payouts.parquet"
FEAT_PATH = DATA_ROOT / "kb-research" / "features.parquet"
PRED_DIR = DATA_ROOT / "kb-research" / "preds"
TOP3_ODDS_PATH = DATA_ROOT / "closing-odds" / "top3-trifecta.ndjson"
OUT_DIR = pathlib.Path(r"C:\Users\So2e\.gemini\antigravity-cli\brain\017ff087-9314-4f53-83f7-13589c3601f6\scratch")

TOP3 = {"18": "徳山", "19": "下関", "24": "大村"}
TRAIN_END = "2026-06-30"
TEST_START = "2026-07-01"
EPS = 1e-12

COMBO_TO_IDX = {f"{a}-{b}-{c}": i for i, (a, b, c) in enumerate(PERMS)}
P_B1 = np.array([p[0] - 1 for p in PERMS])
P_B2 = np.array([p[1] - 1 for p in PERMS])
P_B3 = np.array([p[2] - 1 for p in PERMS])


def logit(p):
    p = np.clip(p, 1e-6, 1.0 - 1e-6)
    return np.log(p / (1.0 - p))


def sigmoid(z):
    return 1.0 / (1.0 + np.exp(-np.clip(z, -30, 30)))


def paired_day_bootstrap(dates, diff, n_boot=2000, seed=42):
    tmp = pd.DataFrame({"date": dates, "diff": diff})
    day = tmp.groupby("date")["diff"].agg(["sum", "count"])
    s = day["sum"].to_numpy()
    c = day["count"].to_numpy()
    mean_diff = s.sum() / c.sum()
    rng = np.random.default_rng(seed)
    idx = rng.integers(0, len(day), size=(n_boot, len(day)))
    bm = s[idx].sum(axis=1) / c[idx].sum(axis=1)
    lo, hi = np.percentile(bm, [2.5, 97.5])
    return float(mean_diff), float(lo), float(hi), float(np.mean(bm < 0))


def decompose_P(P: np.ndarray):
    """P (N, 120) -> p1 (N,6), p2|1 (N,6,6), p3|12 (N,120)"""
    P = np.clip(P, EPS, 1.0)
    P = P / P.sum(axis=1, keepdims=True)
    N = P.shape[0]
    p1 = np.zeros((N, 6), dtype=np.float64)
    p12 = np.zeros((N, 6, 6), dtype=np.float64)
    for b in range(6):
        p1[:, b] = P[:, P_B1 == b].sum(axis=1)
    for i in range(120):
        p12[:, P_B1[i], P_B2[i]] += P[:, i]
    return p1, p12, P


def chain_ll(P: np.ndarray, wi: np.ndarray):
    p1, p12, Pn = decompose_P(P)
    rows = np.arange(len(wi))
    b1 = P_B1[wi]
    b2 = P_B2[wi]
    pf = np.clip(Pn[rows, wi], EPS, 1.0)
    pa1 = np.clip(p1[rows, b1], EPS, 1.0)
    pa12 = np.clip(p12[rows, b1, b2], EPS, 1.0)
    return (
        -np.log(pf),
        -np.log(pa1),
        -np.log(np.clip(pa12 / pa1, EPS, 1.0)),
        -np.log(np.clip(pf / pa12, EPS, 1.0)),
        p1,
    )


def apply_b1_recalibration(P: np.ndarray, new_p_b1: np.ndarray):
    """1号艇の1着確率だけを new_p_b1 に差し替え、他艇(2〜6)および条件付き2・3着比率は完全保存。"""
    p1, _p12, Pn = decompose_P(P)
    old_b1 = np.clip(p1[:, 0], 1e-6, 1.0 - 1e-6)
    new_b1 = np.clip(new_p_b1, 1e-6, 1.0 - 1e-6)
    scale_b1 = new_b1 / old_b1
    scale_other = (1.0 - new_b1) / (1.0 - old_b1)
    out = Pn.copy()
    m1 = (P_B1 == 0)
    out[:, m1] *= scale_b1[:, None]
    out[:, ~m1] *= scale_other[:, None]
    out = out / out.sum(axis=1, keepdims=True)
    return out


def apply_cond23_temp(P: np.ndarray, temps: np.ndarray):
    """1着周辺確率 p1 は完全保存し、条件付き2・3着分布 p(2,3|1) のみ温度 T でスケーリング。
    T > 1 でフラット化（外拮抗時に3着荒れを反映）、T < 1 でシャープ化（外差大）。
    """
    p1, _p12, Pn = decompose_P(P)
    out = np.zeros_like(Pn)
    T = np.clip(temps, 0.5, 2.0)
    invT = 1.0 / T
    for b in range(6):
        mask = (P_B1 == b)
        sub = np.clip(Pn[:, mask], EPS, 1.0)
        # p(2,3|1=b) に相当する比率を累乗して正規化
        log_sub = np.log(sub) * invT[:, None]
        log_sub -= log_sub.max(axis=1, keepdims=True)
        w = np.exp(log_sub)
        w /= w.sum(axis=1, keepdims=True)
        out[:, mask] = w * p1[:, b:b+1]
    out = np.clip(out, EPS, 1.0)
    out /= out.sum(axis=1, keepdims=True)
    return out


def load_race_features():
    cols = [
        "date", "venue", "rno", "boat", "pre_grade",
        "pre_nat_win", "pre_motor_2", "pre_m_res", "pre_r_st", "pre_r_ststd",
        "pre_b1_rc_win", "pre_b1_rc_l_sashi", "pre_b1_rc_l_makuri",
        "pre_b1_nat_win", "pre_b1_grade", "pre_race_a1", "pre_race_natwin_std",
        "pre_race_maefuke", "pre_max_other_natwin",
        "ex_time", "ex_spread", "ex_std", "ex_din",
        "wind", "wave", "ex_wind", "ex_wave", "meet_day",
        "pre_v_inwin", "pre_v_k_nige",
    ]
    df = pd.read_parquet(FEAT_PATH, columns=cols)
    df["date"] = df["date"].astype(str).str[:10]
    df = df[df["date"] >= "2025-07-01"].copy()
    df["venue"] = df["venue"].astype(str).str.zfill(2)
    df["rno"] = df["rno"].astype(int)
    df["boat"] = df["boat"].astype(int)

    grp = df.groupby(["date", "venue", "rno"], sort=False)
    agg = grp.agg(
        pre_b1_nat_win=("pre_b1_nat_win", "first"),
        pre_b1_rc_win=("pre_b1_rc_win", "first"),
        pre_race_a1=("pre_race_a1", "first"),
        pre_race_natwin_std=("pre_race_natwin_std", "first"),
        pre_max_other_natwin=("pre_max_other_natwin", "first"),
        ex_spread=("ex_spread", "first"),
        ex_std=("ex_std", "first"),
        wind=("wind", "first"),
        wave=("wave", "first"),
        ex_wind=("ex_wind", "first"),
        ex_wave=("ex_wave", "first"),
        meet_day=("meet_day", "first"),
        pre_v_inwin=("pre_v_inwin", "first"),
    ).reset_index()

    b1 = df[df["boat"] == 1][
        ["date", "venue", "rno", "pre_motor_2", "pre_m_res", "ex_din"]
    ].rename(columns={"pre_motor_2": "b1_motor_2", "pre_m_res": "b1_motor_res", "ex_din": "b1_ex_din"})
    agg = agg.merge(b1, on=["date", "venue", "rno"], how="left")

    out = df[df["boat"] >= 2]
    oagg = out.groupby(["date", "venue", "rno"], sort=False).agg(
        other_natwin_std=("pre_nat_win", "std"),
        other_natwin_spread=("pre_nat_win", lambda s: s.max() - s.min()),
        other_natwin_mean=("pre_nat_win", "mean"),
        other_motor_std=("pre_motor_2", "std"),
        other_a1=("pre_grade", lambda s: (s == "A1").sum() if s.dtype == object else (s == 1).sum()),
    ).reset_index()
    agg = agg.merge(oagg, on=["date", "venue", "rno"], how="left")

    agg["ex_wind_eff"] = agg["ex_wind"].fillna(agg["wind"]).fillna(2.0)
    agg["ex_wave_eff"] = agg["ex_wave"].fillna(agg["wave"]).fillna(2.0)
    agg["b1_motor_res_eff"] = agg["b1_motor_res"].fillna(0.0)
    agg["b1_motor_2_eff"] = agg["b1_motor_2"].fillna(35.0)
    agg["meet_day_eff"] = agg["meet_day"].fillna(3.0).clip(1, 7)
    agg["other_std_eff"] = agg["other_natwin_std"].fillna(1.0)
    agg["other_spread_eff"] = agg["other_natwin_spread"].fillna(2.5)
    agg["b1_vs_mean_nat"] = agg["pre_b1_nat_win"] - agg["other_natwin_mean"]
    agg["month"] = agg["date"].str.slice(0, 7)
    agg["split"] = np.where(agg["date"] <= TRAIN_END, "TRAIN", "TEST")
    return agg


def main():
    print("1. Loading payouts (trifecta + win + exacta)...")
    p = pd.read_parquet(PAYOUTS_PATH)
    p["date"] = p["date"].astype(str).str[:10]
    p = p[p["date"] >= "2025-07-01"].copy()
    p["venue"] = p["venue"].astype(str).str.zfill(2)
    p["rno"] = p["rno"].astype(int)

    tf = p[(p["bet"] == "trifecta") & p["pop"].notna() & p["amount"].notna()].copy()
    cnt = tf.groupby(["date", "venue", "rno"]).size()
    tf = tf.set_index(["date", "venue", "rno"]).loc[cnt[cnt == 1].index].reset_index()
    tf["win_idx"] = tf["combo"].map(COMBO_TO_IDX)
    tf = tf[tf["win_idx"].notna()].copy()
    tf["win_idx"] = tf["win_idx"].astype(int)
    tf["win_b1"] = tf["combo"].str.slice(0, 1).astype(int)
    tf["b1_won"] = (tf["win_b1"] == 1).astype(int)

    # 2連単払戻も辞書化
    ex_p = p[(p["bet"] == "exacta") & p["amount"].notna()].copy()
    ex_cnt = ex_p.groupby(["date", "venue", "rno"]).size()
    ex_p = ex_p.set_index(["date", "venue", "rno"]).loc[ex_cnt[ex_cnt == 1].index].reset_index()
    ex_map = {(r.date, r.venue, r.rno): (r.combo, float(r.amount)) for r in ex_p.itertuples(index=False)}

    print("2. Loading race features (all 24 venues)...")
    feat = load_race_features()
    df = tf.merge(feat, on=["date", "venue", "rno"], how="inner")

    print("3. Loading existing model preds (ens, ex, pre)...")
    key_idx = pd.MultiIndex.from_frame(
        pd.DataFrame({"date": pd.to_datetime(df["date"]), "venue": df["venue"], "rno": df["rno"]})
    )
    P_map = {}
    ok = np.ones(len(df), dtype=bool)
    pos_map = {}
    for mn in ["ens", "ex", "pre"]:
        km, Pm, _ = load_preds(str(PRED_DIR), mn)
        km["venue"] = km["venue"].astype(str).str.zfill(2)
        km["rno"] = km["rno"].astype(int)
        km_idx = pd.MultiIndex.from_frame(km[["date", "venue", "rno"]])
        pos = km_idx.get_indexer(key_idx)
        pos_map[mn] = pos
        ok &= (pos >= 0)
        P_map[mn] = Pm

    df = df.loc[ok].reset_index(drop=True)
    for mn in ["ens", "ex", "pre"]:
        P_map[mn] = P_map[mn][pos_map[mn][ok]]
    wi = df["win_idx"].to_numpy()
    is_tr = (df["split"] == "TRAIN").to_numpy()
    is_te = (df["split"] == "TEST").to_numpy()
    is_top3 = df["venue"].isin(TOP3.keys()).to_numpy()
    print(f"   All 24 venues: total={len(df):,} (TRAIN={is_tr.sum():,}, TEST={is_te.sum():,})")
    print(f"   Top 3 (18,19,24): total={is_top3.sum():,} (TRAIN={(is_tr&is_top3).sum():,}, TEST={(is_te&is_top3).sum():,})")

    # 既存モデルのチェーンルールLL
    for mn in ["ens", "ex", "pre"]:
        lla, ll1, ll2, ll3, p1m = chain_ll(P_map[mn], wi)
        df[f"{mn}_ll_all"] = lla
        df[f"{mn}_ll_1"] = ll1
        df[f"{mn}_ll_2"] = ll2
        df[f"{mn}_ll_3"] = ll3
        df[f"{mn}_p_b1"] = p1m[:, 0]

    # =====================================================================
    # 検証A: 強風・モーター実績・開催日目による1号艇の較正バイアス補正
    # =====================================================================
    print("\n" + "=" * 80)
    print("A. B1 RECALIBRATION (WIND / MOTOR_RES / MEET_DAY) -> UNUSED TEST (2026-07+)")
    print("=" * 80)
    cal_feats = ["ex_wind_eff", "b1_motor_res_eff", "meet_day_eff"]
    # logit(p_b1_ens) をオフセットにするロジスティック較正（全24場TRAINで学習）
    def build_cal_X(d):
        X = pd.DataFrame({
            "logit_p": logit(d["ens_p_b1"].to_numpy()),
            "wind": d["ex_wind_eff"].to_numpy(),
            "motor_res": d["b1_motor_res_eff"].to_numpy(),
            "meet_day": d["meet_day_eff"].to_numpy(),
        })
        return X

    X_cal_tr = build_cal_X(df.loc[is_tr])
    X_cal_all = build_cal_X(df)
    scaler = StandardScaler().fit(X_cal_tr)
    # L2正則化は弱めに（過適合防止しつつバイアスを素直に補正）
    lr = LogisticRegression(C=1.0, max_iter=500).fit(scaler.transform(X_cal_tr), df.loc[is_tr, "b1_won"].to_numpy())
    print("   Learned calibration coefficients (standardized):")
    for col, coef in zip(X_cal_tr.columns, lr.coef_[0]):
        print(f"     {col:12s}: {coef:+.4f}")
    print(f"     intercept   : {lr.intercept_[0]:+.4f}")

    new_p_b1_all = lr.predict_proba(scaler.transform(X_cal_all))[:, 1]
    P_cal1 = apply_b1_recalibration(P_map["ens"], new_p_b1_all)
    c1_lla, c1_ll1, c1_ll2, c1_ll3, _ = chain_ll(P_cal1, wi)
    df["cal1_ll_all"] = c1_lla
    df["cal1_ll_1"] = c1_ll1
    df["cal1_p_b1"] = new_p_b1_all

    # 3場別 & 全24場 TEST で比較
    print("\n   [TEST 2026-07+ : B1 Recalibration vs Baseline ens]")
    for label, msk in [
        ("全24場", is_te),
        ("3場計(徳山・下関・大村)", is_te & is_top3),
        ("18 徳山", is_te & (df["venue"] == "18").to_numpy()),
        ("19 下関", is_te & (df["venue"] == "19").to_numpy()),
        ("24 大村", is_te & (df["venue"] == "24").to_numpy()),
    ]:
        md, lo, hi, pi = paired_day_bootstrap(df.loc[msk, "date"].to_numpy(), c1_lla[msk] - df.loc[msk, "ens_ll_all"].to_numpy())
        md1, lo1, hi1, pi1 = paired_day_bootstrap(df.loc[msk, "date"].to_numpy(), c1_ll1[msk] - df.loc[msk, "ens_ll_1"].to_numpy())
        err_old = (df.loc[msk, "ens_p_b1"].mean() - df.loc[msk, "b1_won"].mean()) * 100
        err_new = (df.loc[msk, "cal1_p_b1"].mean() - df.loc[msk, "b1_won"].mean()) * 100
        print(f"     {label:20s} (n={msk.sum():,}): ΔLL_all={md:+.5f} [{lo:+.5f},{hi:+.5f}] p={pi:.3f} | ΔLL_1={md1:+.5f} p={pi1:.3f} | b1誤差 {err_old:+.2f}%->{err_new:+.2f}%")

    # 強風(6m+) / 低モーター(<-0.5) / 初日(1) でバイアスが消えたか確認！
    print("\n   [TEST 2026-07+ : ALL 24 VENUES Calibration Before vs After]")
    for name, msk in [
        ("風速 0-1m", is_te & (df["ex_wind_eff"] < 2).to_numpy()),
        ("風速 4-5m", is_te & ((df["ex_wind_eff"] >= 4) & (df["ex_wind_eff"] < 6)).to_numpy()),
        ("風速 6m+",  is_te & (df["ex_wind_eff"] >= 6).to_numpy()),
        ("モーター <-0.5", is_te & (df["b1_motor_res_eff"] < -0.5).to_numpy()),
        ("モーター 0.5+",  is_te & (df["b1_motor_res_eff"] >= 0.5).to_numpy()),
        ("初日(1)", is_te & (df["meet_day_eff"] == 1).to_numpy()),
        ("6日目+",  is_te & (df["meet_day_eff"] >= 6).to_numpy()),
    ]:
        real = df.loc[msk, "b1_won"].mean() * 100
        old_p = df.loc[msk, "ens_p_b1"].mean() * 100
        new_p = df.loc[msk, "cal1_p_b1"].mean() * 100
        dll1 = (c1_ll1[msk] - df.loc[msk, "ens_ll_1"].to_numpy()).mean()
        print(f"     {name:14s} (n={msk.sum():,}): 実測={real:5.2f}% | 旧ens={old_p:5.2f}%({old_p-real:+.2f}) -> 補正={new_p:5.2f}%({new_p-real:+.2f}) | ΔLL_1={dll1:+.5f}")

    # =====================================================================
    # 検証B: 2〜6号艇の実力差を利用した2・3着予測の改善（温度スケーリング）
    # =====================================================================
    print("\n" + "=" * 80)
    print("B. CONDITIONAL 2nd/3rd TEMPERATURE SCALING (OTHER BOATS STD) -> TEST")
    print("=" * 80)
    # T(x) = exp(a + b * z(other_std)) を TRAIN の全24場で最小LL最適化
    mu_o = df.loc[is_tr, "other_std_eff"].mean()
    sd_o = df.loc[is_tr, "other_std_eff"].std()
    z_other_all = (df["other_std_eff"].to_numpy() - mu_o) / sd_o
    z_tr = z_other_all[is_tr]
    wi_tr = wi[is_tr]
    p1_tr, _p12_tr, Pn_tr = decompose_P(P_map["ens"][is_tr])

    def loss_temp(params):
        a, b = params
        T = np.clip(np.exp(a + b * z_tr), 0.5, 2.0)
        invT = 1.0 / T
        # 各レースのactual b1のみ計算（高速！）
        b1_act = P_B1[wi_tr]
        ll_sum = 0.0
        for b_val in range(6):
            rm = (b1_act == b_val)
            if not np.any(rm):
                continue
            cm = (P_B1 == b_val)
            sub = np.clip(Pn_tr[rm][:, cm], EPS, 1.0)
            ls = np.log(sub) * invT[rm, None]
            ls -= ls.max(axis=1, keepdims=True)
            log_z = np.log(np.sum(np.exp(ls), axis=1))
            # wi_tr が cm の中で何番目か
            sub_idx = np.where(cm)[0]
            col_map = {int(c): j for j, c in enumerate(sub_idx)}
            act_j = np.array([col_map[int(w)] for w in wi_tr[rm]])
            ll_sum += np.sum(log_z - ls[np.arange(ls.shape[0]), act_j])
        return ll_sum / len(wi_tr)

    res = minimize(loss_temp, x0=[0.0, 0.0], method="Nelder-Mead", options={"maxiter": 80})
    a_opt, b_opt = float(res.x[0]), float(res.x[1])
    print(f"   TRAIN-learned T(other_std) = exp({a_opt:+.4f} + ({b_opt:+.4f}) * z_other_std)")
    temps_all = np.clip(np.exp(a_opt + b_opt * z_other_all), 0.5, 2.0)
    print(f"   T quantiles on TEST: P10={np.percentile(temps_all[is_te], 10):.3f}, P50={np.percentile(temps_all[is_te], 50):.3f}, P90={np.percentile(temps_all[is_te], 90):.3f}")

    # 適用: (1) 温度のみ、(2) B1較正 + 温度（両方）
    P_cal2 = apply_cond23_temp(P_map["ens"], temps_all)
    c2_lla, c2_ll1, c2_ll2, c2_ll3, _ = chain_ll(P_cal2, wi)

    P_both = apply_cond23_temp(P_cal1, temps_all)
    cb_lla, cb_ll1, cb_ll2, cb_ll3, _ = chain_ll(P_both, wi)
    df["both_ll_all"] = cb_lla
    df["both_ll_1"] = cb_ll1
    df["both_ll_2"] = cb_ll2
    df["both_ll_3"] = cb_ll3

    print("\n   [TEST 2026-07+ : Temp Scaling & Combined (B1+Temp) vs Baseline ens]")
    for label, msk in [
        ("全24場", is_te),
        ("3場計(徳山・下関・大村)", is_te & is_top3),
        ("18 徳山", is_te & (df["venue"] == "18").to_numpy()),
        ("19 下関", is_te & (df["venue"] == "19").to_numpy()),
        ("24 大村", is_te & (df["venue"] == "24").to_numpy()),
    ]:
        md2, lo2, hi2, p2 = paired_day_bootstrap(df.loc[msk, "date"].to_numpy(), c2_lla[msk] - df.loc[msk, "ens_ll_all"].to_numpy())
        mdb, lob, hib, pb = paired_day_bootstrap(df.loc[msk, "date"].to_numpy(), cb_lla[msk] - df.loc[msk, "ens_ll_all"].to_numpy())
        md3 = (c2_ll3[msk] - df.loc[msk, "ens_ll_3"].to_numpy()).mean()
        print(f"     {label:20s}: Tempのみ ΔLL={md2:+.5f} (p={p2:.3f}, ΔLL3={md3:+.5f}) | B1+Temp ΔLL={mdb:+.5f} [{lob:+.5f},{hib:+.5f}] p={pb:.3f}")

    # =====================================================================
    # 検証C: 場別・月別・レース構造別（オッズ不使用A〜D）の予測精度＆仮想回収率
    # =====================================================================
    print("\n" + "=" * 80)
    print("C. TOP-3 VENUES: BY VENUE / MONTH / STRUCTURE (TEST 2026-07~2026-12)")
    print("=" * 80)
    # 簡易A-D構造ラベル（オッズ不使用！TRAIN期間の ens のエントロピー中央値で固定定義）
    def ens_entropies(P):
        p1, p12, Pn = decompose_P(P)
        h_all = -np.sum(Pn * np.log(Pn), axis=1)
        h_1 = -np.sum(np.clip(p1, EPS, 1.0) * np.log(np.clip(p1, EPS, 1.0)), axis=1)
        return h_1, np.maximum(h_all - h_1, 0.0)

    h1_e, h23_e = ens_entropies(P_map["ens"])
    th1_tr = np.median(h1_e[is_tr & is_top3])
    th23_tr = np.median(h23_e[is_tr & is_top3])
    abcd = np.empty(len(df), dtype=object)
    abcd[(h1_e < th1_tr) & (h23_e < th23_tr)] = "A.全体堅実"
    abcd[(h1_e < th1_tr) & (h23_e >= th23_tr)] = "B.1着堅×ヒモ荒れ"
    abcd[(h1_e >= th1_tr) & (h23_e < th23_tr)] = "C.1着混戦×ヒモ絞"
    abcd[(h1_e >= th1_tr) & (h23_e >= th23_tr)] = "D.全体混戦"
    df["struct_est"] = abcd

    # 仮想回収率（確定払戻のみ使用・1点100円均等・オッズ不使用！）
    # 戦略: 補正後モデル(P_both) と 既存モデル(P_ens) の三連単Top1 / Top3 / Top6 均等買い
    for tag, Pm in [("ens", P_map["ens"]), ("both", P_both)]:
        # Top6 indices
        top6 = np.argpartition(-Pm, 6, axis=1)[:, :6]
        # 順序づけ
        rows_top6 = np.take_along_axis(Pm, top6, axis=1)
        ord6 = np.argsort(-rows_top6, axis=1)
        top6_sorted = np.take_along_axis(top6, ord6, axis=1)
        amt = df["amount"].to_numpy()
        df[f"{tag}_hit1"] = (top6_sorted[:, 0] == wi).astype(int)
        df[f"{tag}_pay1"] = np.where(df[f"{tag}_hit1"] == 1, amt, 0.0)
        df[f"{tag}_hit3"] = np.any(top6_sorted[:, :3] == wi[:, None], axis=1).astype(int)
        df[f"{tag}_pay3"] = np.where(df[f"{tag}_hit3"] == 1, amt, 0.0)
        df[f"{tag}_hit6"] = np.any(top6_sorted[:, :6] == wi[:, None], axis=1).astype(int)
        df[f"{tag}_pay6"] = np.where(df[f"{tag}_hit6"] == 1, amt, 0.0)

    def print_perf_table(sub, group_col, title):
        print(f"\n  [{title}]")
        rows = []
        for gval, g in sub.groupby(group_col):
            n = len(g)
            rows.append({
                group_col: gval,
                "n": n,
                "b1勝率%": g["b1_won"].mean() * 100,
                "1-10人気%": (g["pop"] <= 10).mean() * 100,
                "万舟%": (g["amount"] >= 10000).mean() * 100,
                "ens_LL": g["ens_ll_all"].mean(),
                "both_LL": g["both_ll_all"].mean(),
                "ΔLL(補-旧)": (g["both_ll_all"] - g["ens_ll_all"]).mean(),
                "Top1的中%": g["both_hit1"].mean() * 100,
                "Top1回収%": g["both_pay1"].sum() / (n * 100) * 100,
                "Top3回収%": g["both_pay3"].sum() / (n * 300) * 100,
                "Top6回収%": g["both_pay6"].sum() / (n * 600) * 100,
                "ens_Top1回収%": g["ens_pay1"].sum() / (n * 100) * 100,
            })
        print(pd.DataFrame(rows).round(3).to_string(index=False))

    t3_te = df.loc[is_te & is_top3].copy()
    t3_te["venue_name"] = t3_te["venue"].map(TOP3)
    print_perf_table(t3_te, "venue_name", "3場別（未使用期間 2026-07〜2026-12）")
    print_perf_table(t3_te, "month", "3場計 月別（未使用期間 2026-07〜2026-12）")
    print_perf_table(t3_te, "struct_est", "3場計 レース構造別（オッズ不使用モデル推定・未使用期間）")

    # 場×構造の簡易比較
    print("\n  [場×構造タイプ 構成比% & both_LL & Top1回収%]")
    for vn in ["徳山", "下関", "大村"]:
        vg = t3_te[t3_te["venue_name"] == vn]
        print(f"    --- {vn} (n={len(vg):,}) ---")
        r_s = vg.groupby("struct_est").agg(
            n=("amount", "size"),
            share=("amount", lambda s: len(s) / len(vg) * 100),
            both_LL=("both_ll_all", "mean"),
            dLL=("both_ll_all", lambda s: (s - vg.loc[s.index, "ens_ll_all"]).mean()),
            top1_hit=("both_hit1", lambda s: s.mean() * 100),
            top1_roi=("both_pay1", lambda s: s.sum() / (len(s) * 100) * 100),
            top6_roi=("both_pay6", lambda s: s.sum() / (len(s) * 600) * 100),
        )
        print(r_s.round(3).to_string())

    # =====================================================================
    # 検証D: 実測全120通りオッズ（top3-trifecta.ndjson）が取れていれば対市場評価
    # =====================================================================
    print("\n" + "=" * 80)
    print("D. REAL CLOSING ODDS CHECK (top3-trifecta.ndjson - SAMPLE)")
    print("=" * 80)
    if TOP3_ODDS_PATH.exists():
        rows_m = []
        P_m_list = []
        with open(TOP3_ODDS_PATH, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                d = json.loads(line)
                odds = d.get("odds") or {}
                if len(odds) < 120:
                    continue
                arr = np.zeros(120, dtype=np.float64)
                ok_o = True
                for i, (a, b, c) in enumerate(PERMS):
                    val = odds.get(f"{a}-{b}-{c}")
                    if val is None or val <= 0:
                        ok_o = False
                        break
                    arr[i] = float(val)
                if not ok_o:
                    continue
                inv = 1.0 / arr
                P_m_list.append(inv / inv.sum())
                rows_m.append({"date": d["date"], "venue": str(d["venue"]).zfill(2), "rno": int(d["race"])})
        if rows_m:
            mdf = pd.DataFrame(rows_m)
            mdf["mrow"] = np.arange(len(mdf))
            jdf = df.merge(mdf, on=["date", "venue", "rno"], how="inner")
            if len(jdf) > 0:
                Pm_s = np.vstack(P_m_list)[jdf["mrow"].to_numpy()]
                m_lla, m_ll1, m_ll2, m_ll3, m_p1 = chain_ll(Pm_s, jdf["win_idx"].to_numpy())
                jdf["mkt_ll_all"] = m_lla
                jdf["mkt_ll_1"] = m_ll1
                jdf["mkt_ll_3"] = m_ll3
                print(f"   Matched measured closing-odds races: {len(jdf):,} ({jdf['venue'].map(TOP3).value_counts().to_dict()})")
                print(f"   mkt_LL={m_lla.mean():.4f} | ens_LL={jdf['ens_ll_all'].mean():.4f} (Δ={jdf['ens_ll_all'].mean()-m_lla.mean():+.4f}) | both_LL={jdf['both_ll_all'].mean():.4f} (Δ={jdf['both_ll_all'].mean()-m_lla.mean():+.4f})")
                for vn_code, vn_name in TOP3.items():
                    jg = jdf[jdf["venue"] == vn_code]
                    if len(jg) > 0:
                        print(f"     {vn_name} (n={len(jg):,}): mkt={jg['mkt_ll_all'].mean():.4f} | ens={jg['ens_ll_all'].mean():.4f} (Δ={jg['ens_ll_all'].mean()-jg['mkt_ll_all'].mean():+.4f}) | both={jg['both_ll_all'].mean():.4f} (Δ={jg['both_ll_all'].mean()-jg['mkt_ll_all'].mean():+.4f})")
            else:
                print("   No overlap between fetched closing odds and df yet.")
        else:
            print("   No complete 120-combo rows in top3-trifecta.ndjson yet.")
    else:
        print("   top3-trifecta.ndjson not found yet.")

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    t3_te[["date", "venue", "rno", "month", "struct_est", "ens_ll_all", "both_ll_all", "ens_pay1", "both_pay1"]].to_csv(
        OUT_DIR / "top3_test_summary.csv", index=False, encoding="utf-8-sig"
    )
    print("\nDONE.")


if __name__ == "__main__":
    main()
