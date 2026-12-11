"""EV(期待回収)の月次ウォークフォワード。
各月 M について、M より前の月の予測と確定払戻だけで
  (a) 配当期待モデル E[払戻|的中]  → EV = p × E[払戻|的中]
  (b) 直接回収モデル E[払戻|組番] (Tweedie回帰; 外れ=0)
を学習し、M の各レース上位K組番のスコアを出す。
出力: OUT_DIR/{variant}/{bet}/YYYY-MM.parquet (race_i, date, venue, rno, combo, p, pay_hat, ev, ret_hat, ret, hit)

usage: python ev_walk.py FEAT PARSED PRED_DIR VARIANT OUT_DIR FIRST_MONTH LAST_MONTH [FIT_START]
"""
import sys, pathlib
import numpy as np
import pandas as pd
import lightgbm as lgb
from evalkit import load_preds, bet_probs, return_matrix, KEY, COMBOS
from settle import Settler
from payout_model import PayoutModel, race_info, combo_features

TOPK = {"trifecta": 20, "trio": 10, "exacta": 10}
TW = dict(objective="tweedie", tweedie_variance_power=1.5, learning_rate=0.03, num_leaves=15, min_data_in_leaf=300,
          feature_fraction=0.9, bagging_fraction=0.8, bagging_freq=1, verbose=-1, num_threads=16)


def main():
    feat_p, parsed, pred_dir, variant, out, m0, m1 = sys.argv[1:8]
    fit_start = pd.Timestamp(sys.argv[8] if len(sys.argv) > 8 else "2025-07-01")
    feat = pd.read_parquet(feat_p)
    keys, P, p1 = load_preds(pred_dir, variant)
    st = Settler(parsed)
    R = {b: return_matrix(st, keys, b) for b in TOPK}
    ok = ~np.isnan(R["trifecta"][0]).any(1)
    keys, P, p1 = keys[ok].reset_index(drop=True), P[ok], p1[ok]
    R = {b: (R[b][0][ok], R[b][1][ok]) for b in R}
    info = race_info(keys, feat)
    if variant == "pre":  # 展示なしモデルの EV には展示情報を入れない
        info["exrank"] = np.full_like(info["exrank"], np.nan)
    month = keys.date.dt.to_period("M")
    for bet, K in TOPK.items():
        Q = bet_probs(P, bet)
        ret, hit = R[bet]
        order = np.argsort(-Q, 1)[:, :K]
        od = pathlib.Path(out) / variant / bet
        od.mkdir(parents=True, exist_ok=True)
        for M in pd.period_range(m0, m1, freq="M"):
            fn = od / f"{M}.parquet"
            if fn.exists():
                continue
            tr = ((keys.date >= fit_start) & (month < M)).to_numpy()
            te = (month == M).to_numpy()
            if te.sum() == 0 or tr.sum() < 3000:
                continue
            ti = np.where(tr)[0]
            # (a) 配当期待
            pm = PayoutModel(bet).fit(Q[ti], p1[ti], {k: v[ti] for k, v in info.items()}, ret[ti], hit[ti])
            # (b) 直接回収 (上位K組番すべて; 外れ=0)
            rr = np.repeat(ti, K); cc = order[ti].ravel()
            Xtr = combo_features(bet, Q, p1, info, rr, cc)
            mdl = lgb.train(TW, lgb.Dataset(Xtr, ret[rr, cc] / 100.0), 300)
            ei = np.where(te)[0]
            re_ = np.repeat(ei, K); ce = order[ei].ravel()
            pay_hat = pm.expected_pay(Q, p1, info, re_, ce)
            Xte = combo_features(bet, Q, p1, info, re_, ce)
            df = pd.DataFrame(dict(race_i=re_, date=keys.date.to_numpy()[re_], venue=keys.venue.to_numpy()[re_],
                                   rno=keys.rno.to_numpy()[re_], combo=np.array(COMBOS[bet])[ce], cidx=ce,
                                   rank=np.tile(np.arange(K), len(ei)), p=Q[re_, ce], pay_hat=pay_hat,
                                   ev=Q[re_, ce] * pay_hat / 100.0, ret_hat=mdl.predict(Xte),
                                   ret=ret[re_, ce], hit=hit[re_, ce]))
            df.to_parquet(fn)
            print(variant, bet, M, "fit races", len(ti), "rows", len(df), flush=True)


if __name__ == "__main__":
    main()
