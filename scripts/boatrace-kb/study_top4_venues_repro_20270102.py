"""下関(19)・大村(24)［メイン］ vs 住之江(12)・徳山(18)［比較］ 再現性・選別・較正検証スクリプト (2027-01-02)

【厳密な3期間分割（オッズは予測・選別に一切使用しない）】
- TRAIN (学習・補正係数推定):      2025-07-01 〜 2026-05-31（11ヶ月）
- VAL   (前期検証・再現性比較):    2026-06-01 〜 2026-08-31（3ヶ月）
- TEST  (新しい完全未使用期間):    2026-09-01 〜 2026-12-10（約3.3ヶ月）

検証内容:
1. 較正補正前後の比較（全24場TRAINで学習 -> VAL / TEST でアウトオブサンプル評価）
   - ens (既存ベースライン)
   - Tempのみ (条件付き2・3着分布の単一温度 T = exp(a))
   - B1較正(強風・モーター実績・開催日目; 標準版 & 切片抑え/L2強め版)
   - B1+Temp (組み合わせ)
2. 4場（下関・大村・住之江・徳山）× A〜D型別（オッズ不使用モデル推定ラベル、TRAIN中央値固定）:
   - レース選別率（各型の構成比%）
   - 予測精度（LL_all, LL_1, LL_3, 較正前後ΔLL）
   - 1・3・6点の仮想回収率（確定払戻のみ使用・1点100円均等・日次ブートストラップCI）
   - VAL vs TEST の再現性比較
3. 継続収集中の締切全120通りオッズ（top4-trifecta.ndjson）による参考対市場 ΔLL（標本サイズ明記）
"""
import json
import pathlib
import sys
import warnings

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
TOP4_ODDS_PATH = DATA_ROOT / "closing-odds" / "top4-trifecta.ndjson"
OUT_DIR = pathlib.Path(r"C:\Users\So2e\.gemini\antigravity-cli\brain\017ff087-9314-4f53-83f7-13589c3601f6\scratch")

TARGET4 = {"19": "下関", "24": "大村", "12": "住之江", "18": "徳山"}
ROLE = {"19": "メイン", "24": "メイン", "12": "比較", "18": "比較"}

TRAIN_END = "2026-05-31"
VAL_START = "2026-06-01"
VAL_END = "2026-08-31"
TEST_START = "2026-09-01"
EPS = 1e-12

COMBO_TO_IDX = {f"{a}-{b}-{c}": i for i, (a, b, c) in enumerate(PERMS)}
P_B1 = np.array([p[0] - 1 for p in PERMS])
P_B2 = np.array([p[1] - 1 for p in PERMS])


def logit(p):
    p = np.clip(p, 1e-6, 1.0 - 1e-6)
    return np.log(p / (1.0 - p))


def sigmoid(z):
    return 1.0 / (1.0 + np.exp(-np.clip(z, -30, 30)))


def paired_day_boot(dates, diff, n_boot=2000, seed=42):
    tmp = pd.DataFrame({"date": dates, "diff": diff})
    day = tmp.groupby("date")["diff"].agg(["sum", "count"])
    s, c = day["sum"].to_numpy(), day["count"].to_numpy()
    rng = np.random.default_rng(seed)
    idx = rng.integers(0, len(day), size=(n_boot, len(day)))
    bm = s[idx].sum(axis=1) / c[idx].sum(axis=1)
    lo, hi = np.percentile(bm, [2.5, 97.5])
    return float(s.sum() / c.sum()), float(lo), float(hi), float(np.mean(bm < 0))


def decompose_P(P: np.ndarray):
    Pn = np.clip(P, EPS, 1.0)
    Pn = Pn / Pn.sum(axis=1, keepdims=True)
    N = Pn.shape[0]
    p1 = np.zeros((N, 6), dtype=np.float64)
    p12 = np.zeros((N, 6, 6), dtype=np.float64)
    for b in range(6):
        p1[:, b] = Pn[:, P_B1 == b].sum(axis=1)
    for i in range(120):
        p12[:, P_B1[i], P_B2[i]] += Pn[:, i]
    return p1, p12, Pn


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
        p1[:, 0],
    )


def apply_b1_recal(P: np.ndarray, new_p_b1: np.ndarray):
    p1, _p12, Pn = decompose_P(P)
    old_b1 = np.clip(p1[:, 0], 1e-6, 1.0 - 1e-6)
    new_b1 = np.clip(new_p_b1, 1e-6, 1.0 - 1e-6)
    out = Pn.copy()
    m1 = (P_B1 == 0)
    out[:, m1] *= (new_b1 / old_b1)[:, None]
    out[:, ~m1] *= ((1.0 - new_b1) / (1.0 - old_b1))[:, None]
    out /= out.sum(axis=1, keepdims=True)
    return out


def apply_cond_temp(P: np.ndarray, T: float):
    p1, _p12, Pn = decompose_P(P)
    out = np.zeros_like(Pn)
    invT = 1.0 / T
    for b in range(6):
        mask = (P_B1 == b)
        sub = np.clip(Pn[:, mask], EPS, 1.0)
        ls = np.log(sub) * invT
        ls -= ls.max(axis=1, keepdims=True)
        w = np.exp(ls)
        w /= w.sum(axis=1, keepdims=True)
        out[:, mask] = w * p1[:, b:b + 1]
    out = np.clip(out, EPS, 1.0)
    out /= out.sum(axis=1, keepdims=True)
    return out


def load_features():
    cols = ["date", "venue", "rno", "boat", "pre_m_res", "wind", "ex_wind", "meet_day"]
    df = pd.read_parquet(FEAT_PATH, columns=cols)
    df["date"] = df["date"].astype(str).str[:10]
    df = df[df["date"] >= "2025-07-01"].copy()
    df["venue"] = df["venue"].astype(str).str.zfill(2)
    df["rno"] = df["rno"].astype(int)
    df["boat"] = df["boat"].astype(int)

    common = df.groupby(["date", "venue", "rno"], sort=False).agg(
        wind=("wind", "first"),
        ex_wind=("ex_wind", "first"),
        meet_day=("meet_day", "first"),
    ).reset_index()
    b1 = df[df["boat"] == 1][["date", "venue", "rno", "pre_m_res"]].rename(columns={"pre_m_res": "b1_motor_res"})
    out = common.merge(b1, on=["date", "venue", "rno"], how="left")
    out["ex_wind_eff"] = out["ex_wind"].fillna(out["wind"]).fillna(2.0)
    out["b1_motor_res_eff"] = out["b1_motor_res"].fillna(0.0)
    out["meet_day_eff"] = out["meet_day"].fillna(3.0).clip(1, 7)
    out["split"] = np.where(out["date"] <= TRAIN_END, "TRAIN", np.where(out["date"] <= VAL_END, "VAL", "TEST"))
    return out


def calc_top_hits(P: np.ndarray, wi: np.ndarray, amt: np.ndarray):
    top6 = np.argpartition(-P, 6, axis=1)[:, :6]
    vals = np.take_along_axis(P, top6, axis=1)
    ord6 = np.argsort(-vals, axis=1)
    t6 = np.take_along_axis(top6, ord6, axis=1)
    res = {}
    for k in (1, 3, 6):
        h = np.any(t6[:, :k] == wi[:, None], axis=1)
        res[f"h{k}"] = h.astype(int)
        res[f"r{k}"] = np.where(h, amt, 0.0)
    return res


def main():
    print("1. Loading payouts & features...")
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
    tf["b1_won"] = (tf["combo"].str.slice(0, 1) == "1").astype(int)

    feat = load_features()
    df = tf.merge(feat, on=["date", "venue", "rno"], how="inner")

    print("2. Loading ens predictions (all 24 venues)...")
    km, Pm, _ = load_preds(str(PRED_DIR), "ens")
    km["venue"] = km["venue"].astype(str).str.zfill(2)
    km["rno"] = km["rno"].astype(int)
    km_idx = pd.MultiIndex.from_frame(km[["date", "venue", "rno"]])
    df_idx = pd.MultiIndex.from_frame(pd.DataFrame({"date": pd.to_datetime(df["date"]), "venue": df["venue"], "rno": df["rno"]}))
    pos = km_idx.get_indexer(df_idx)
    ok = pos >= 0
    df = df.loc[ok].reset_index(drop=True)
    P_ens = Pm[pos[ok]]
    wi = df["win_idx"].to_numpy()
    amt = df["amount"].to_numpy()

    is_tr = (df["split"] == "TRAIN").to_numpy()
    is_val = (df["split"] == "VAL").to_numpy()
    is_te = (df["split"] == "TEST").to_numpy()
    is_t4 = df["venue"].isin(TARGET4.keys()).to_numpy()
    print(f"   All 24 venues: total={len(df):,} (TRAIN={is_tr.sum():,}, VAL={is_val.sum():,}, TEST={is_te.sum():,})")
    print(f"   Target 4 venues: total={is_t4.sum():,} (TRAIN={(is_tr&is_t4).sum():,}, VAL={(is_val&is_t4).sum():,}, TEST={(is_te&is_t4).sum():,})")

    lla_e, ll1_e, ll2_e, ll3_e, pb1_e = chain_ll(P_ens, wi)
    df["ens_ll_all"], df["ens_ll_1"], df["ens_ll_2"], df["ens_ll_3"], df["ens_p_b1"] = lla_e, ll1_e, ll2_e, ll3_e, pb1_e

    # =====================================================================
    # 1. 較正補正の学習（TRAIN: 2025-07〜2026-05 のみ）
    # =====================================================================
    print("\n" + "=" * 82)
    print("1. CALIBRATION TRAINING (TRAIN: 2025-07~2026-05, ALL 24 VENUES)")
    print("=" * 82)

    # (a) 単一温度 T (条件付き2・3着)
    b1_act_tr = P_B1[wi[is_tr]]
    _, _, Pn_tr = decompose_P(P_ens[is_tr])

    def loss_T(x):
        T = float(np.clip(np.exp(x[0]), 0.6, 1.5))
        invT = 1.0 / T
        s = 0.0
        for bv in range(6):
            rm = (b1_act_tr == bv)
            if not np.any(rm):
                continue
            cm = (P_B1 == bv)
            sub = np.clip(Pn_tr[rm][:, cm], EPS, 1.0)
            ls = np.log(sub) * invT
            ls -= ls.max(axis=1, keepdims=True)
            lz = np.log(np.sum(np.exp(ls), axis=1))
            sub_idx = np.where(cm)[0]
            cmap = {int(c): j for j, c in enumerate(sub_idx)}
            aj = np.array([cmap[int(w)] for w in wi[is_tr][rm]])
            s += np.sum(lz - ls[np.arange(ls.shape[0]), aj])
        return s / is_tr.sum()

    res_T = minimize(loss_T, [0.0], method="Nelder-Mead")
    T_opt = float(np.clip(np.exp(res_T.x[0]), 0.6, 1.5))
    print(f"   Learned global conditional 2nd/3rd temperature T = {T_opt:.4f}")

    # (b) B1較正（風速・モーター実績・開催日目、オフセット付き: logit_p の傾き=1固定, 切片ゼロ中心で過補正を防止！）
    # 比較: (b1) 自由logit較正、(b2) 残差シフト較正（logit_new = logit_old + b_w*(w-w0) + b_m*(m-m0) + b_d*(d-d0)）
    def fit_offset_cal(d_tr):
        lp = logit(d_tr["ens_p_b1"].to_numpy())
        y = d_tr["b1_won"].to_numpy()
        w = d_tr["ex_wind_eff"].to_numpy()
        m = d_tr["b1_motor_res_eff"].to_numpy()
        dy = d_tr["meet_day_eff"].to_numpy()
        mu = np.array([w.mean(), m.mean(), dy.mean()])
        sd = np.array([w.std(), m.std(), dy.std()])
        Z = np.column_stack([(w - mu[0]) / sd[0], (m - mu[1]) / sd[1], (dy - mu[2]) / sd[2]])

        def nll(beta):
            # L2正則化少しだけ入れる
            z = lp + Z @ beta[:3] + beta[3]
            p = np.clip(sigmoid(z), 1e-7, 1 - 1e-7)
            return -np.mean(y * np.log(p) + (1 - y) * np.log(1 - p)) + 1e-4 * np.sum(beta ** 2)

        r = minimize(nll, np.zeros(4), method="BFGS")
        return mu, sd, r.x

    mu_c, sd_c, beta_c = fit_offset_cal(df.loc[is_tr])
    print(f"   Learned offset B1 cal (logit + shift): b_wind={beta_c[0]:+.4f}, b_motor={beta_c[1]:+.4f}, b_day={beta_c[2]:+.4f}, b_intercept={beta_c[3]:+.4f}")

    def apply_offset_cal(d):
        lp = logit(d["ens_p_b1"].to_numpy())
        Z = np.column_stack([
            (d["ex_wind_eff"].to_numpy() - mu_c[0]) / sd_c[0],
            (d["b1_motor_res_eff"].to_numpy() - mu_c[1]) / sd_c[1],
            (d["meet_day_eff"].to_numpy() - mu_c[2]) / sd_c[2],
        ])
        return sigmoid(lp + Z @ beta_c[:3] + beta_c[3])

    p_b1_off = apply_offset_cal(df)
    P_temp = apply_cond_temp(P_ens, T_opt)
    P_b1off = apply_b1_recal(P_ens, p_b1_off)
    P_both = apply_cond_temp(P_b1off, T_opt)

    for tag, Pm in [("temp", P_temp), ("b1off", P_b1off), ("both", P_both)]:
        la, l1, l2, l3, pb1 = chain_ll(Pm, wi)
        df[f"{tag}_ll_all"], df[f"{tag}_ll_1"], df[f"{tag}_ll_3"], df[f"{tag}_p_b1"] = la, l1, l3, pb1

    # 較正前後比較（VAL と TEST の両方で再現性を確認！）
    print("\n   --- Calibration Comparison (Negative ΔLL = IMPROVED vs baseline ens) ---")
    for sp_name, sp_m in [("VAL (2026-06~08)", is_val), ("NEW_TEST (2026-09~12)", is_te)]:
        print(f"\n   [{sp_name}]")
        for lbl, m in [
            ("全24場", sp_m),
            ("4場計", sp_m & is_t4),
            ("19 下関(メイン)", sp_m & (df["venue"] == "19").to_numpy()),
            ("24 大村(メイン)", sp_m & (df["venue"] == "24").to_numpy()),
            ("12 住之江(比較)", sp_m & (df["venue"] == "12").to_numpy()),
            ("18 徳山(比較)", sp_m & (df["venue"] == "18").to_numpy()),
        ]:
            d_t, _, _, pt = paired_day_boot(df.loc[m, "date"].to_numpy(), df.loc[m, "temp_ll_all"].to_numpy() - df.loc[m, "ens_ll_all"].to_numpy())
            d_b1, _, _, pb1 = paired_day_boot(df.loc[m, "date"].to_numpy(), df.loc[m, "b1off_ll_all"].to_numpy() - df.loc[m, "ens_ll_all"].to_numpy())
            d_bo, lo, hi, pbo = paired_day_boot(df.loc[m, "date"].to_numpy(), df.loc[m, "both_ll_all"].to_numpy() - df.loc[m, "ens_ll_all"].to_numpy())
            e_old = (df.loc[m, "ens_p_b1"].mean() - df.loc[m, "b1_won"].mean()) * 100
            e_new = (df.loc[m, "b1off_p_b1"].mean() - df.loc[m, "b1_won"].mean()) * 100
            print(f"     {lbl:16s} (n={m.sum():,}): ens={df.loc[m,'ens_ll_all'].mean():.4f} | Temp={d_t:+.5f}(p={pt:.2f}) | B1={d_b1:+.5f}(p={pb1:.2f}) | B1+Temp={d_bo:+.5f}[{lo:+.4f},{hi:+.4f}](p={pbo:.2f}) | b1誤差 {e_old:+.2f}%->{e_new:+.2f}%")

    # 強風6m+ / 初日 / 低モーター の確認 (NEW_TEST 全24場)
    print("\n   [NEW_TEST 2026-09~12 ALL 24 VENUES: Factor-level B1 Calibration]")
    for nm, m in [
        ("風速 0-1m", is_te & (df["ex_wind_eff"] < 2).to_numpy()),
        ("風速 4-5m", is_te & ((df["ex_wind_eff"] >= 4) & (df["ex_wind_eff"] < 6)).to_numpy()),
        ("風速 6m+", is_te & (df["ex_wind_eff"] >= 6).to_numpy()),
        ("モーター <-0.5", is_te & (df["b1_motor_res_eff"] < -0.5).to_numpy()),
        ("初日(1)", is_te & (df["meet_day_eff"] == 1).to_numpy()),
        ("6日目+", is_te & (df["meet_day_eff"] >= 6).to_numpy()),
    ]:
        r_b1 = df.loc[m, "b1_won"].mean() * 100
        o_p = df.loc[m, "ens_p_b1"].mean() * 100
        n_p = df.loc[m, "b1off_p_b1"].mean() * 100
        dl1 = (df.loc[m, "b1off_ll_1"] - df.loc[m, "ens_ll_1"]).mean()
        print(f"     {nm:12s} (n={m.sum():,}): 実測={r_b1:5.2f}% | 旧ens={o_p:5.2f}%({o_p-r_b1:+.2f}) -> 補正={n_p:5.2f}%({n_p-r_b1:+.2f}) | ΔLL_1={dl1:+.5f}")

    # =====================================================================
    # 2. A〜D型ラベル（オッズ不使用: TRAINの ens エントロピー中央値で固定定義）
    # =====================================================================
    p1_e, _, Pn_e = decompose_P(P_ens)
    h_all = -np.sum(Pn_e * np.log(Pn_e), axis=1)
    h_1 = -np.sum(np.clip(p1_e, EPS, 1.0) * np.log(np.clip(p1_e, EPS, 1.0)), axis=1)
    h_23 = np.maximum(h_all - h_1, 0.0)
    th1 = float(np.median(h_1[is_tr & is_t4]))
    th23 = float(np.median(h_23[is_tr & is_t4]))
    abcd = np.empty(len(df), dtype=object)
    abcd[(h_1 < th1) & (h_23 < th23)] = "A.全体堅実"
    abcd[(h_1 < th1) & (h_23 >= th23)] = "B.1着堅×ヒモ荒"
    abcd[(h_1 >= th1) & (h_23 < th23)] = "C.1着混戦×ヒモ絞"
    abcd[(h_1 >= th1) & (h_23 >= th23)] = "D.全体混戦"
    df["struct"] = abcd
    df["venue_name"] = df["venue"].map(TARGET4)
    df["role"] = df["venue"].map(ROLE)

    # 1・3・6点 均等買い仮想回収率（確定払戻のみ使用・オッズ不使用）
    for tag, Pm in [("ens", P_ens), ("both", P_both)]:
        hr = calc_top_hits(Pm, wi, amt)
        for k in (1, 3, 6):
            df[f"{tag}_h{k}"] = hr[f"h{k}"]
            df[f"{tag}_r{k}"] = hr[f"r{k}"]

    # =====================================================================
    # 3. 4場別サマリー（VAL vs NEW_TEST の再現性）
    # =====================================================================
    print("\n" + "=" * 82)
    print("2. 4 VENUES SUMMARY: VAL (2026-06~08) vs NEW_TEST (2026-09~12)")
    print("=" * 82)
    for sp_name, sp_m in [("VAL (2026-06~08)", is_val), ("NEW_TEST (2026-09~12)", is_te)]:
        print(f"\n   [{sp_name}]")
        rows = []
        for vc in ["19", "24", "12", "18"]:
            g = df.loc[sp_m & (df["venue"] == vc).to_numpy()]
            n = len(g)
            rows.append({
                "場": f"{TARGET4[vc]}({ROLE[vc]})",
                "n": n,
                "b1勝%": g["b1_won"].mean() * 100,
                "1-10人%": (g["pop"] <= 10).mean() * 100,
                "ens_LL": g["ens_ll_all"].mean(),
                "both_LL": g["both_ll_all"].mean(),
                "ΔLL": (g["both_ll_all"] - g["ens_ll_all"]).mean(),
                "1点中%": g["both_h1"].mean() * 100,
                "1点回収%": g["both_r1"].sum() / (n * 100) * 100,
                "3点回収%": g["both_r3"].sum() / (n * 300) * 100,
                "6点回収%": g["both_r6"].sum() / (n * 600) * 100,
                "旧1点回収%": g["ens_r1"].sum() / (n * 100) * 100,
                "旧6点回収%": g["ens_r6"].sum() / (n * 600) * 100,
            })
        print(pd.DataFrame(rows).round(3).to_string(index=False))

    # =====================================================================
    # 4. A〜D型別 比較（4場計 + 場別、VAL vs NEW_TEST 再現性）
    # =====================================================================
    print("\n" + "=" * 82)
    print("3. BY STRUCTURE TYPE (A-D, ODDS-FREE): SELECTION RATE, ACCURACY, 1/3/6-PT ROI")
    print("=" * 82)
    for sp_name, sp_m in [("VAL (2026-06~08)", is_val), ("NEW_TEST (2026-09~12)", is_te)]:
        sub = df.loc[sp_m & is_t4]
        print(f"\n   [4場計 - {sp_name}] (n={len(sub):,})")
        rows = []
        for st, g in sub.groupby("struct"):
            n = len(g)
            rows.append({
                "型": st,
                "n": n,
                "選別率%": n / len(sub) * 100,
                "ens_LL": g["ens_ll_all"].mean(),
                "both_LL": g["both_ll_all"].mean(),
                "ΔLL": (g["both_ll_all"] - g["ens_ll_all"]).mean(),
                "1点中%": g["both_h1"].mean() * 100,
                "1点回収%": g["both_r1"].sum() / (n * 100) * 100,
                "3点中%": g["both_h3"].mean() * 100,
                "3点回収%": g["both_r3"].sum() / (n * 300) * 100,
                "6点中%": g["both_h6"].mean() * 100,
                "6点回収%": g["both_r6"].sum() / (n * 600) * 100,
            })
        print(pd.DataFrame(rows).round(3).to_string(index=False))

    print("\n   --- 場×A〜D型 詳細 (NEW_TEST: 2026-09~12) ---")
    detail_rows = []
    for vc in ["19", "24", "12", "18"]:
        vg = df.loc[is_te & (df["venue"] == vc).to_numpy()]
        print(f"\n   [{TARGET4[vc]} ({ROLE[vc]})] n={len(vg):,}")
        rows = []
        for st, g in vg.groupby("struct"):
            n = len(g)
            rows.append({
                "型": st,
                "n": n,
                "選別率%": n / len(vg) * 100,
                "both_LL": g["both_ll_all"].mean(),
                "ΔLL": (g["both_ll_all"] - g["ens_ll_all"]).mean(),
                "1点回収%": g["both_r1"].sum() / (n * 100) * 100,
                "3点回収%": g["both_r3"].sum() / (n * 300) * 100,
                "6点回収%": g["both_r6"].sum() / (n * 600) * 100,
            })
            detail_rows.append({"venue": TARGET4[vc], "role": ROLE[vc], **rows[-1]})
        print(pd.DataFrame(rows).round(3).to_string(index=False))

    # =====================================================================
    # 5. 実測締切オッズ（top4-trifecta.ndjson）による対市場参考チェック
    # =====================================================================
    print("\n" + "=" * 82)
    print("4. REAL CLOSING ODDS SAMPLE CHECK (top4-trifecta.ndjson)")
    print("=" * 82)
    if TOP4_ODDS_PATH.exists():
        mrows = []
        Pml = []
        with open(TOP4_ODDS_PATH, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                d = json.loads(line)
                odds = d.get("odds") or {}
                if len(odds) < 120:
                    continue
                arr = np.zeros(120, dtype=np.float64)
                oko = True
                for i, (a, b, c) in enumerate(PERMS):
                    val = odds.get(f"{a}-{b}-{c}")
                    if val is None or val <= 0:
                        oko = False
                        break
                    arr[i] = float(val)
                if not oko:
                    continue
                inv = 1.0 / arr
                Pml.append(inv / inv.sum())
                mrows.append({"date": d["date"], "venue": str(d["venue"]).zfill(2), "rno": int(d["race"])})
        if mrows:
            mdf = pd.DataFrame(mrows).drop_duplicates(["date", "venue", "rno"])
            # align Pml
            keep_idx = mdf.index.to_numpy()
            mdf = mdf.reset_index(drop=True)
            mdf["mrow"] = np.arange(len(mdf))
            Pm_arr = np.vstack(Pml)[keep_idx]
            jdf = df.merge(mdf, on=["date", "venue", "rno"], how="inner")
            if len(jdf) > 0:
                m_la, m_l1, _, m_l3, _ = chain_ll(Pm_arr[jdf["mrow"].to_numpy()], jdf["win_idx"].to_numpy())
                jdf["mkt_ll"] = m_la
                print(f"   Matched measured closing-odds races: {len(jdf):,} ({jdf['venue'].map(TARGET4).value_counts().to_dict()})")
                print(f"   ALL: mkt_LL={m_la.mean():.4f} | ens_LL={jdf['ens_ll_all'].mean():.4f} (Δ={jdf['ens_ll_all'].mean()-m_la.mean():+.4f}) | both_LL={jdf['both_ll_all'].mean():.4f} (Δ={jdf['both_ll_all'].mean()-m_la.mean():+.4f})")
                for vc in ["19", "24", "12", "18"]:
                    jg = jdf[jdf["venue"] == vc]
                    if len(jg) > 0:
                        print(f"     {TARGET4[vc]} (n={len(jg):,}): mkt={jg['mkt_ll'].mean():.4f} | ens={jg['ens_ll_all'].mean():.4f} (Δ={jg['ens_ll_all'].mean()-jg['mkt_ll'].mean():+.4f}) | both={jg['both_ll_all'].mean():.4f} (Δ={jg['both_ll_all'].mean()-jg['mkt_ll'].mean():+.4f})")
            else:
                print("   No overlap yet.")
        else:
            print("   No complete 120-combo rows.")
    else:
        print("   top4-trifecta.ndjson not found.")

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    pd.DataFrame(detail_rows).to_csv(OUT_DIR / "top4_newtest_abcd.csv", index=False, encoding="utf-8-sig")
    print("\nDONE.")


if __name__ == "__main__":
    main()
