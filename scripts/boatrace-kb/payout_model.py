"""配当期待モデル: E[払戻 | 組番が的中, 事前情報] を過去レースの確定払戻から学習する。
- 入力: モデル確率(組番・各艇の1着確率)、艇番構成、級別・勝率などの公開事前情報
- 対象レースのオッズ・人気・払戻は一切使わない（学習ラベルは対象より前のレースの確定払戻のみ）
- EV = p_model(組番) × E[払戻|的中]
"""
import numpy as np
import pandas as pd
import lightgbm as lgb
from ccm import PERMS, TRIO, EXACTA

COMBO_BOATS = {"trifecta": [list(p) for p in PERMS], "trio": [list(p) for p in TRIO],
               "exacta": [list(p) for p in EXACTA]}
PARAMS = dict(objective="regression", learning_rate=0.05, num_leaves=31, min_data_in_leaf=100,
              feature_fraction=0.9, bagging_fraction=0.8, bagging_freq=1, verbose=-1, num_threads=16)


def race_info(keys, feat):
    f = feat.sort_values(["date", "venue", "rno", "boat"])
    g = lambda c: f.pivot_table(index=["date", "venue", "rno"], columns="boat", values=c, aggfunc="first").reindex(
        pd.MultiIndex.from_frame(keys[["date", "venue", "rno"]])).to_numpy(dtype=float)
    return dict(grade=g("pre_grade"), natwin=g("pre_nat_win"), exrank=g("ex_rank"),
                vin=g("pre_v_inwin")[:, 0], a1=g("pre_race_a1")[:, 0], nstd=g("pre_race_natwin_std")[:, 0])


def combo_features(bet, Q, p1, info, r_idx, c_idx):
    """r_idx, c_idx: 対象(レース, 組番)の配列 → 特徴行列"""
    boats = np.array(COMBO_BOATS[bet])[c_idx]           # (n, k)
    k = boats.shape[1]
    rows = np.arange(len(r_idx))
    q = Q[r_idx, c_idx]
    rank = (Q[r_idx] > q[:, None]).sum(1)
    ent = -(Q[r_idx] * np.log(np.clip(Q[r_idx], 1e-12, 1))).sum(1)
    cols = [np.log(np.clip(q, 1e-9, 1)), rank, ent, np.log(np.clip(Q[r_idx].max(1), 1e-9, 1)),
            p1[r_idx, 0], info["vin"][r_idx], info["a1"][r_idx], info["nstd"][r_idx]]
    for j in range(k):
        b = boats[:, j] - 1
        cols += [boats[:, j], p1[r_idx, b], info["grade"][r_idx, b], info["natwin"][r_idx, b], info["exrank"][r_idx, b]]
    return np.column_stack(cols).astype(np.float32)


class PayoutModel:
    def __init__(self, bet, rounds=300):
        self.bet, self.rounds = bet, rounds

    def fit(self, Q, p1, info, ret, hit):
        r, c = np.where(hit)
        y = np.log(ret[r, c] / 100.0)
        X = combo_features(self.bet, Q, p1, info, r, c)
        self.m = lgb.train(PARAMS, lgb.Dataset(X, y), self.rounds)
        res = y - self.m.predict(X)
        self.smear = float(np.mean(np.exp(res)))  # Duan のスミアリング
        return self

    def expected_pay(self, Q, p1, info, r_idx, c_idx):
        X = combo_features(self.bet, Q, p1, info, r_idx, c_idx)
        return 100.0 * np.exp(self.m.predict(X)) * self.smear
