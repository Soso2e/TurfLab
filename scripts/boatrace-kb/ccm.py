"""Conditional Chain Model (CCM): P(i,j,k) = P1(i) * P2(j|i) * P3(k|i,j)

各段を LightGBM の二値分類で学習し、レース内(条件付き)で正規化する。
第2段・第3段は「実際の1着(・2着)」を条件に教師強制で学習し、推論時は全120通りに周辺化する。
段間の情報として、第1段の out-of-fold 予測を第2・3段の入力に加える。
"""
from itertools import permutations
import numpy as np
import pandas as pd
import lightgbm as lgb

KEY = ["date", "venue", "rno"]
PERMS = list(permutations(range(1, 7), 3))           # 120 通り (1着,2着,3着)
PERM_IDX = {p: i for i, p in enumerate(PERMS)}
LGB_PARAMS = dict(objective="binary", learning_rate=0.04, num_leaves=15, min_data_in_leaf=200,
                  feature_fraction=0.8, bagging_fraction=0.8, bagging_freq=1, lambda_l2=1.0, verbose=-1, num_threads=16)

CTX = ["pre_nat_win", "pre_grade", "pre_rc_st", "pre_r_st", "pre_rc_win", "pre_rc_top3", "pre_m_res", "pre_r_fpts"]


def race_matrix(df: pd.DataFrame, cols):
    """df は KEY+boat でソート済み・1レース6行。→ (R, 6, len(cols))"""
    return df[cols].to_numpy(dtype=np.float32).reshape(-1, 6, len(cols))


def norm_within(p, axis=-1):
    s = p.sum(axis=axis, keepdims=True)
    return p / np.where(s > 0, s, 1)


class CCM:
    def __init__(self, feats, rounds=(600, 400, 300), params=None, ctx=None):
        self.feats = list(feats)
        self.rounds = rounds
        self.params = dict(LGB_PARAMS, **(params or {}))
        self.ctx = [c for c in (ctx or CTX) if c in self.feats]

    # ------------------------------------------------------------ stage design matrices
    def _stage1_X(self, df):
        return df[self.feats].to_numpy(dtype=np.float32)

    def _stage2_rows(self, M, p1, cond_w):
        """M: (R,6,F) 特徴, p1: (R,6), cond_w: (R,) 1着艇(1..6)。→ 候補 j≠w の行 (R*5, F')"""
        R = M.shape[0]
        rows, meta = [], []
        ctxi = [self.feats.index(c) for c in self.ctx]
        for jj in range(6):
            j = jj + 1
            mask = cond_w != j
            if not mask.any():
                continue
            idx = np.where(mask)[0]
            w = cond_w[idx] - 1
            Xj = M[idx, jj, :]
            Xw = M[idx, w][:, ctxi]
            extra = np.stack([
                np.full(len(idx), j), w + 1, (j - (w + 1)), (j == w + 2).astype(float), (j < w + 1).astype(float),
                p1[idx, jj], p1[idx, w],
            ], 1).astype(np.float32)
            rows.append(np.hstack([Xj, Xw, Xj[:, ctxi] - Xw, extra]))
            meta.append(np.stack([idx, np.full(len(idx), j)], 1))
        return np.vstack(rows), np.vstack(meta)

    def _stage3_rows(self, M, p1, cond_w, cond_s):
        rows, meta = [], []
        ctxi = [self.feats.index(c) for c in self.ctx]
        for kk in range(6):
            k = kk + 1
            mask = (cond_w != k) & (cond_s != k)
            if not mask.any():
                continue
            idx = np.where(mask)[0]
            w = cond_w[idx] - 1; s = cond_s[idx] - 1
            Xk = M[idx, kk, :]
            Xw = M[idx, w][:, ctxi]; Xs = M[idx, s][:, ctxi]
            extra = np.stack([
                np.full(len(idx), k), w + 1, s + 1, k - (w + 1), k - (s + 1),
                (k == w + 2).astype(float), (k == s + 2).astype(float),
                p1[idx, kk], p1[idx, w], p1[idx, s],
            ], 1).astype(np.float32)
            rows.append(np.hstack([Xk, Xw, Xs, extra]))
            meta.append(np.stack([idx, np.full(len(idx), k)], 1))
        return np.vstack(rows), np.vstack(meta)

    # ------------------------------------------------------------ fit
    def fit(self, df: pd.DataFrame, n_oof=4):
        df = df.sort_values(KEY + ["boat"]).reset_index(drop=True)
        M = race_matrix(df, self.feats)
        fin = df["y_finish"].to_numpy().reshape(-1, 6)
        y1 = (fin == 1)
        # 第1段 OOF (日付ブロック)
        dates = df["date"].to_numpy().reshape(-1, 6)[:, 0]
        ud = np.unique(dates)
        blocks = np.array_split(ud, n_oof)
        p1_oof = np.zeros(y1.shape, dtype=np.float32)
        X1 = M.reshape(-1, M.shape[2])
        for b in blocks:
            te = np.isin(dates, b)
            m = lgb.train(self.params, lgb.Dataset(X1[np.repeat(~te, 6)], y1[~te].ravel().astype(float)), self.rounds[0])
            p1_oof[te] = norm_within(m.predict(X1[np.repeat(te, 6)]).reshape(-1, 6))
        self.m1 = lgb.train(self.params, lgb.Dataset(X1, y1.ravel().astype(float)), self.rounds[0])
        # 実際の1・2着が確定しているレース
        w = np.where(y1.any(1), y1.argmax(1) + 1, 0)
        y2 = fin == 2
        s = np.where(y2.any(1), y2.argmax(1) + 1, 0)
        y3 = fin == 3
        ok2 = w > 0
        X2, meta2 = self._stage2_rows(M[ok2], p1_oof[ok2], w[ok2])
        lab2 = (fin[ok2][meta2[:, 0], meta2[:, 1] - 1] == 2).astype(float)
        self.m2 = lgb.train(self.params, lgb.Dataset(X2, lab2), self.rounds[1])
        ok3 = (w > 0) & (s > 0) & y3.any(1)
        X3, meta3 = self._stage3_rows(M[ok3], p1_oof[ok3], w[ok3], s[ok3])
        lab3 = (fin[ok3][meta3[:, 0], meta3[:, 1] - 1] == 3).astype(float)
        self.m3 = lgb.train(self.params, lgb.Dataset(X3, lab3), self.rounds[2])
        return self

    # ------------------------------------------------------------ predict
    def predict(self, df: pd.DataFrame):
        """→ (keys DataFrame, P (R,120) 三連単確率, p1 (R,6))"""
        df = df.sort_values(KEY + ["boat"]).reset_index(drop=True)
        M = race_matrix(df, self.feats)
        R = M.shape[0]
        p1 = norm_within(self.m1.predict(M.reshape(-1, M.shape[2])).reshape(R, 6))
        # 第2段: 全 w について
        P2 = np.zeros((R, 6, 6))
        for w in range(1, 7):
            X2, meta = self._stage2_rows(M, p1, np.full(R, w))
            pr = self.m2.predict(X2)
            P2[meta[:, 0], w - 1, meta[:, 1] - 1] = pr
        P2 = norm_within(P2)
        P3 = np.zeros((R, 6, 6, 6))
        for w in range(1, 7):
            for s in range(1, 7):
                if s == w:
                    continue
                X3, meta = self._stage3_rows(M, p1, np.full(R, w), np.full(R, s))
                pr = self.m3.predict(X3)
                P3[meta[:, 0], w - 1, s - 1, meta[:, 1] - 1] = pr
        P3 = norm_within(P3)
        P = np.zeros((R, 120))
        for i, (a, b, c) in enumerate(PERMS):
            P[:, i] = p1[:, a - 1] * P2[:, a - 1, b - 1] * P3[:, a - 1, b - 1, c - 1]
        keys = df[KEY].iloc[::6].reset_index(drop=True)
        return keys, P, p1


# ---------------------------------------------------------------- 券種変換
TRIO = sorted({tuple(sorted(p)) for p in PERMS})       # 20
EXACTA = [(a, b) for a in range(1, 7) for b in range(1, 7) if a != b]  # 30
TRIO_MAP = np.zeros((120, 20)); EX_MAP = np.zeros((120, 30))
for i, p in enumerate(PERMS):
    TRIO_MAP[i, TRIO.index(tuple(sorted(p)))] = 1
    EX_MAP[i, EXACTA.index(p[:2])] = 1


def to_trio(P):
    return P @ TRIO_MAP


def to_exacta(P):
    return P @ EX_MAP


def combo_str(bet, idx):
    if bet == "trifecta":
        return "-".join(map(str, PERMS[idx]))
    if bet == "trio":
        return "-".join(map(str, TRIO[idx]))
    return "-".join(map(str, EXACTA[idx]))
