"""CCM のハイパーパラメータと特徴セットを開発期間内だけで比較する（学習 2025-03〜12、評価 2026-01〜02）。
usage: python tune_ccm.py FEAT
"""
import sys, time
import numpy as np
import pandas as pd
from ccm import CCM, PERMS
from walkforward import feature_set, valid_races

CONFIGS = {
    "base": dict(rounds=(400, 300, 250), params={}),
    "deep": dict(rounds=(700, 500, 400), params=dict(learning_rate=0.03, num_leaves=63, min_data_in_leaf=300)),
    "shallow": dict(rounds=(600, 400, 300), params=dict(learning_rate=0.04, num_leaves=15, min_data_in_leaf=200)),
}


def ll(m, te):
    keys, P, p1 = m.predict(te)
    t = te.sort_values(["date", "venue", "rno", "boat"])
    fin = t.y_finish.to_numpy().reshape(-1, 6)
    ai = np.full(len(fin), -1)
    pi = {p: i for i, p in enumerate(PERMS)}
    for r in range(len(fin)):
        try:
            ai[r] = pi[(int(np.where(fin[r] == 1)[0][0]) + 1, int(np.where(fin[r] == 2)[0][0]) + 1, int(np.where(fin[r] == 3)[0][0]) + 1)]
        except (IndexError, KeyError):
            pass
    ok = ai >= 0
    w = (fin == 1)
    return -np.log(P[ok, ai[ok]]).mean(), -np.log((p1 * w).sum(1)[w.any(1)]).mean(), int(ok.sum())


def main():
    f = pd.read_parquet(sys.argv[1])
    tr = valid_races(f[(f.date >= "2025-03-01") & (f.date <= "2025-12-31")])
    te = f[(f.date >= "2026-01-01") & (f.date <= "2026-02-28")]
    for variant in ["ex", "pre"]:
        feats = feature_set(f.columns, variant)
        for name, cfg in CONFIGS.items():
            if variant == "pre" and name != "base":
                continue
            t = time.time()
            m = CCM(feats, rounds=cfg["rounds"], params=cfg["params"]).fit(tr)
            l3, l1, n = ll(m, te)
            print(f"{variant:4s} {name:8s} trifectaLL={l3:.4f} winLL={l1:.4f} n={n} {time.time() - t:.0f}s", flush=True)
    # 特徴ブロックのアブレーション（ex/base）
    feats = feature_set(f.columns, "ex")
    blocks = {"-motor_exrel": [c for c in feats if "m_exrel" in c or "ex_motor_form" in c or "r_exrel" in c or c == "ex_form"],
              "-kimarite_hist": [c for c in feats if any(k in c for k in ["w_nige", "w_sashi", "w_makuri", "w_msashi", "l_sashi", "l_makuri", "c1won"])],
              "-neighbor_diff": [c for c in feats if c.endswith(("_din", "_dout"))],
              "-today_meet": [c for c in feats if "today_prev" in c or c.startswith("pre_k_")],
              "-weather": [c for c in feats if c.startswith("ex_wind") or c == "ex_wave"]}
    for bname, drop in blocks.items():
        fs = [c for c in feats if c not in drop]
        m = CCM(fs).fit(tr)
        l3, l1, n = ll(m, te)
        print(f"ex   {bname:16s} trifectaLL={l3:.4f} winLL={l1:.4f} (dropped {len(drop)})", flush=True)


if __name__ == "__main__":
    main()
