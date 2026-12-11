"""PL-lite: 線形 Plackett-Luce（段ごとに別の線形効用）。CCM(勾配ブースティング)とは異なる帰納バイアスの比較・合意用モデル。
P(i,j,k) = softmax(u1)_i * softmax_{-i}(u2)_j * softmax_{-i,j}(u3)_k,  u_s = X @ w_s + 枠ダミー_s
"""
from itertools import permutations
import numpy as np
from scipy.optimize import minimize
from ccm import KEY, PERMS

FEATS = ["pre_nat_win", "pre_grade", "pre_rc_win", "pre_rc_top2", "pre_rc_top3", "pre_rc_st", "pre_rc_ststd", "pre_r_fpts",
         "pre_r120_fpts", "pre_m_res", "pre_motor_2", "pre_loc_win", "pre_v_cwin", "pre_v_ctop3", "pre_rc_w_nige",
         "pre_rc_l_sashi", "pre_rc_l_makuri", "pre_rc_w_sashi", "pre_rc_w_makuri", "pre_rc_c1won", "pre_k_avg",
         "pre_today_prev_fin", "pre_r_st", "pre_weight", "pre_m_exrel", "pre_nat_win_din", "pre_rc_st_din", "pre_rc_st_dout"]
EXF = ["ex_rel", "ex_rank", "ex_form", "ex_din", "ex_dout", "ex_self_diff_rel"]
PI = np.array(PERMS) - 1


class PLLite:
    def __init__(self, use_ex=True, l2=1e-3):
        self.use_ex, self.l2 = use_ex, l2

    def _X(self, df):
        cols = [c for c in FEATS + (EXF if self.use_ex else []) if c in df.columns]
        self.cols = cols
        X = df.sort_values(KEY + ["boat"])[cols].to_numpy(dtype=float)
        if not hasattr(self, "mu"):
            self.mu = np.nanmean(X, 0); self.sd = np.nanstd(X, 0) + 1e-9
        X = np.nan_to_num((X - self.mu) / self.sd)
        R = len(X) // 6
        X = X.reshape(R, 6, -1)
        lane = np.tile(np.eye(6)[None], (R, 1, 1))
        return np.concatenate([X, lane], 2)

    @staticmethod
    def _probs(U1, U2, U3):
        """U: (R,6) → (R,120)"""
        e1, e2, e3 = np.exp(U1 - U1.max(1, keepdims=True)), np.exp(U2 - U2.max(1, keepdims=True)), np.exp(U3 - U3.max(1, keepdims=True))
        a, b, c = PI[:, 0], PI[:, 1], PI[:, 2]
        p1 = e1[:, a] / e1.sum(1, keepdims=True)
        p2 = e2[:, b] / (e2.sum(1, keepdims=True) - e2[:, a])
        p3 = e3[:, c] / (e3.sum(1, keepdims=True) - e3[:, a] - e3[:, b])
        return p1 * p2 * p3

    def fit(self, df):
        X = self._X(df)
        fin = df.sort_values(KEY + ["boat"])["y_finish"].to_numpy().reshape(-1, 6)
        ok = ((fin == 1).sum(1) == 1) & ((fin == 2).sum(1) == 1) & ((fin == 3).sum(1) == 1)
        X, fin = X[ok], fin[ok]
        w1, w2, w3 = fin.argmin(1), np.where(fin == 2)[1], np.where(fin == 3)[1]
        R, _, D = X.shape
        rows = np.arange(R)

        def nll(theta):
            W = theta.reshape(3, D)
            U = [X @ W[s] for s in range(3)]
            ll = 0.0
            grads = []
            masks = [np.ones((R, 6)), np.ones((R, 6)), np.ones((R, 6))]
            masks[1][rows, w1] = 0
            masks[2][rows, w1] = 0; masks[2][rows, w2] = 0
            tgt = [w1, w2, w3]
            for s in range(3):
                u = U[s] - U[s].max(1, keepdims=True)
                e = np.exp(u) * masks[s]
                z = e.sum(1)
                ll += (u[rows, tgt[s]] - np.log(z)).sum()
                p = e / z[:, None]
                onehot = np.zeros((R, 6)); onehot[rows, tgt[s]] = 1
                grads.append(-((onehot - p)[:, :, None] * X).sum((0, 1)))
            g = np.concatenate(grads) / R + self.l2 * theta
            return -ll / R + 0.5 * self.l2 * (theta ** 2).sum(), g

        res = minimize(nll, np.zeros(3 * D), jac=True, method="L-BFGS-B", options=dict(maxiter=500))
        self.W = res.x.reshape(3, D)
        return self

    def predict(self, df):
        X = self._X(df)
        U = [X @ self.W[s] for s in range(3)]
        P = self._probs(*U)
        e1 = np.exp(U[0] - U[0].max(1, keepdims=True))
        keys = df.sort_values(KEY + ["boat"])[KEY].iloc[::6].reset_index(drop=True)
        return keys, P, e1 / e1.sum(1, keepdims=True)
