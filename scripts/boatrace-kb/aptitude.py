"""モデル固有の「得意レース」メタモデル（月次ウォークフォワード）。
対象: (bet, n点=モデル上位n組番)。各月 M について M より前の月の OOF 予測・結果だけで
  hit_hat : 上位n点のどれかが的中する確率
  ret_hat : 上位n点の回収率の期待値（Tweedie回帰）
を学習し、M の各レースに付与する。入力はレース文脈・モデル確信度・モデル間不一致（すべて締切前に計算可能）。
出力: OUT_DIR/{variant}-{bet}-top{n}.parquet

usage: python aptitude.py FEAT PARSED PRED_DIR VARIANT BET N OUT_DIR FIRST_MONTH LAST_MONTH [OTHER_VARIANT]
"""
import sys, pathlib
import numpy as np
import pandas as pd
import lightgbm as lgb
from evalkit import load_preds, return_matrix, bet_probs, KEY
from settle import Settler

CLS = dict(objective="binary", learning_rate=0.03, num_leaves=15, min_data_in_leaf=200, feature_fraction=0.8,
           bagging_fraction=0.8, bagging_freq=1, verbose=-1, num_threads=16)
TW = dict(CLS, objective="tweedie", tweedie_variance_power=1.5)


def race_context(keys, feat, use_ex):
    f = feat.sort_values(KEY + ["boat"])
    first = f.groupby(KEY).first()
    cols = ["pre_v_inwin", "pre_race_a1", "pre_race_natwin_std", "pre_race_maefuke", "pre_rt_final", "pre_rt_semi",
            "pre_rt_special", "pre_rt_yosen", "pre_rno", "pre_meet_day", "pre_v_k_nige", "pre_b1_rc_win", "pre_b1_grade",
            "pre_b1_rc_st", "pre_b1_rc_l_sashi", "pre_b1_rc_l_makuri"]
    if use_ex:
        cols += ["ex_spread", "ex_std"]  # 気象(ex_wind等)はレース時点の値=事後情報のため使わない
    X = first[cols].reindex(pd.MultiIndex.from_frame(keys[KEY]))
    b1ex = f[f.boat == 1].set_index(KEY)["ex_rank"].reindex(pd.MultiIndex.from_frame(keys[KEY])) if use_ex else None
    if use_ex:
        X["b1_ex_rank"] = b1ex.to_numpy()
    X["venue"] = keys["venue"].astype(int).to_numpy()
    return X.reset_index(drop=True)


def main():
    feat_p, parsed, pred_dir, variant, bet, n, out, m0, m1 = sys.argv[1:10]
    other = sys.argv[10] if len(sys.argv) > 10 else None
    n = int(n)
    feat = pd.read_parquet(feat_p)
    keys, P, p1 = load_preds(pred_dir, variant)
    st = Settler(parsed)
    ret, hit = return_matrix(st, keys, bet)
    ok = ~np.isnan(ret).any(1)
    keys, P, p1, ret, hit = keys[ok].reset_index(drop=True), P[ok], p1[ok], ret[ok], hit[ok]
    Q = bet_probs(P, bet)
    order = np.argsort(-Q, 1)[:, :n]
    qs = np.take_along_axis(Q, order, 1)
    X = race_context(keys, feat, variant != "pre")
    X["mass"] = qs.sum(1); X["q1"] = qs[:, 0]; X["qn"] = qs[:, -1]
    X["ent"] = -(P * np.log(np.clip(P, 1e-12, 1))).sum(1)
    X["p1_b1"] = p1[:, 0]; X["p1_max"] = p1.max(1); X["fav"] = p1.argmax(1) + 1
    X["p1_gap"] = np.sort(p1, 1)[:, -1] - np.sort(p1, 1)[:, -2]
    if other:
        ok2, P2, _ = load_preds(pred_dir, other)
        P2 = pd.DataFrame(P2).set_index(pd.MultiIndex.from_frame(ok2[KEY])).reindex(pd.MultiIndex.from_frame(keys[KEY])).to_numpy()
        Q2 = bet_probs(P2, bet)
        X["dis_l1"] = np.abs(P - P2).sum(1)
        X["other_mass_same"] = np.take_along_axis(Q2, order, 1).sum(1)
        X["agree_top1"] = (Q2.argmax(1) == order[:, 0]).astype(float)
    y_hit = np.take_along_axis(hit, order, 1).any(1).astype(float)
    y_ret = np.take_along_axis(ret, order, 1).sum(1) / (100.0 * n)
    month = keys.date.dt.to_period("M")
    rows = []
    for M in pd.period_range(m0, m1, freq="M"):
        tr = (month < M).to_numpy(); te = (month == M).to_numpy()
        if te.sum() == 0 or tr.sum() < 5000:
            continue
        mh = lgb.train(CLS, lgb.Dataset(X[tr], y_hit[tr], categorical_feature=["venue"]), 300)
        mr = lgb.train(TW, lgb.Dataset(X[tr], y_ret[tr], categorical_feature=["venue"]), 300)
        d = keys[te][KEY].copy()
        d["mass"] = X["mass"][te].to_numpy(); d["hit_hat"] = mh.predict(X[te]); d["ret_hat"] = mr.predict(X[te])
        d["fav"] = X["fav"][te].to_numpy(); d["p1_b1"] = X["p1_b1"][te].to_numpy()
        if other:
            d["agree_top1"] = X["agree_top1"][te].to_numpy(); d["other_mass_same"] = X["other_mass_same"][te].to_numpy()
        d["hit"] = y_hit[te]; d["ret"] = y_ret[te]
        rows.append(d)
        print(variant, bet, n, M, "train", int(tr.sum()), flush=True)
    pathlib.Path(out).mkdir(parents=True, exist_ok=True)
    pd.concat(rows).to_parquet(pathlib.Path(out) / f"{variant}-{bet}-top{n}.parquet")
    imp = pd.DataFrame(dict(hit_gain=mh.feature_importance("gain"), ret_gain=mr.feature_importance("gain")), index=X.columns)
    (imp / imp.sum()).sort_values("hit_gain", ascending=False).to_csv(pathlib.Path(out) / f"{variant}-{bet}-top{n}-importance.csv")


if __name__ == "__main__":
    main()
