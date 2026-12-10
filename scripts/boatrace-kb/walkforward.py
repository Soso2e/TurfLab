"""月次ウォークフォワード: 各月 M について「学習開始日〜M前月末」で CCM を学習し、M の全レースを予測する。
出力: OUT_DIR/{variant}/YYYY-MM.npz  (keys, P(120), p1(6))

usage: python walkforward.py FEAT.parquet OUT_DIR VARIANT FIRST_MONTH LAST_MONTH [TRAIN_START]
VARIANT: pre(展示なし) / ex(展示タイム+気象を追加) / exnw(展示タイムのみ・気象なし) / pl(線形PL, 展示込み・気象なし)
"""
import sys, time, pathlib
import numpy as np
import pandas as pd
from ccm import CCM, KEY
from pllite import PLLite

PRE_DROP = {"pre_venue"}
WEATHER = {"ex_wind", "ex_wave", "ex_wind_sin", "ex_wind_cos"}  # 場IDは数値扱いだと不安定なので除外（場の傾向は pre_v_* で表現）


def feature_set(cols, variant):
    pre = [c for c in cols if c.startswith("pre_") and c not in PRE_DROP]
    if variant == "pre":
        return pre
    if variant in ("ex", "pl"):
        return pre + [c for c in cols if c.startswith("ex_")]
    if variant == "exnw":  # 展示あり・気象なし（K ファイルの気象はレース時点の値で厳密には事後情報のため除外）
        return pre + [c for c in cols if c.startswith("ex_") and c not in WEATHER]
    raise ValueError(variant)


def valid_races(f):
    ok = f.groupby(KEY)["y_finish"].transform(lambda s: (s <= 3).sum() == 3)
    return f[ok]


def main():
    feat, out, variant, m0, m1 = sys.argv[1:6]
    train_start = pd.Timestamp(sys.argv[6] if len(sys.argv) > 6 else "2025-04-01")
    f = pd.read_parquet(feat)
    feats = feature_set(f.columns, variant)
    od = pathlib.Path(out) / variant
    od.mkdir(parents=True, exist_ok=True)
    for month in pd.period_range(m0, m1, freq="M"):
        fn = od / f"{month}.npz"
        if fn.exists():
            continue
        ms, me = month.start_time, month.end_time
        tr = valid_races(f[(f.date >= train_start) & (f.date < ms)])
        te = f[(f.date >= ms) & (f.date <= me)]
        if te.empty:
            continue
        t = time.time()
        if variant == "pl":
            m = PLLite(use_ex=True).fit(tr)
        else:
            m = CCM(feats).fit(tr)
        keys, P, p1 = m.predict(te)
        np.savez_compressed(fn, date=keys.date.astype(str).to_numpy(), venue=keys.venue.to_numpy(),
                            rno=keys.rno.to_numpy(), P=P.astype(np.float32), p1=p1.astype(np.float32))
        if variant != "pl":
            imp = pd.Series(m.m1.feature_importance("gain"), index=feats).sort_values(ascending=False)
            imp.to_csv(od / f"{month}-imp1.csv")
        print(variant, month, "train races", tr.groupby(KEY).ngroups, "test", len(keys), f"{time.time()-t:.0f}s", flush=True)


if __name__ == "__main__":
    main()
