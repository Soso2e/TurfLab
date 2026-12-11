"""市場の評価ズレは持続するか（エンティティ単位の単勝均等買い回収率の持続性）。
各艇について、過去(前日まで)の同一エンティティの単勝均等買い回収率を計算し、
その帯ごとに「このレースの単勝」回収率を測る。過去のズレが将来も続くなら、市場が織り込めていない情報がある。
対象レースのオッズは使わない(過去の確定払戻のみ)。
期間: DISC 2025-04〜2025-12 / CONF 2026-01〜2026-04（最終テスト期間 2026-05〜 は読まない）
usage: python explore_persist.py PARSED FEAT OUT.md
"""
import sys
import numpy as np
import pandas as pd

DISC = ("2025-04-01", "2025-12-31")
CONF = ("2026-01-01", "2026-04-30")


def rolling_past(df, key, val, n, window):
    """key ごとに、日単位で前日までの window 日の val 合計と件数"""
    d = df.groupby(key + ["date"], as_index=False).agg(s=(val, "sum"), c=(n, "sum"))
    d = d.sort_values("date")
    out = []
    for _, g in d.groupby(key, sort=False):
        g = g.set_index("date")
        r = g[["s", "c"]].rolling(window, closed="left").sum()
        r[key[0]] = g[key[0]].iloc[0]
        out.append(r.reset_index())
    r = pd.concat(out, ignore_index=True)
    return r


def main():
    parsed, feat_p, out = sys.argv[1:4]
    e = pd.read_parquet(f"{parsed}/entries.parquet", columns=["date", "venue", "rno", "boat", "racer", "motor_no", "course", "finish"])
    p = pd.read_parquet(f"{parsed}/payouts.parquet")
    w = p[p.bet == "win"].copy()
    w["boat"] = pd.to_numeric(w.combo, errors="coerce")
    w = w.dropna(subset=["boat", "amount"]).groupby(["date", "venue", "rno", "boat"], as_index=False).amount.max()
    races = p[p.bet == "win"][["date", "venue", "rno"]].drop_duplicates()
    e = e.merge(races, on=["date", "venue", "rno"])
    e = e.merge(w, on=["date", "venue", "rno", "boat"], how="left")
    e["ret"] = e.amount.fillna(0.0)
    e["one"] = 1.0
    e["date"] = pd.to_datetime(e.date)
    e["vm"] = e.venue.astype(str) + "-" + e.motor_no.astype(str)
    e["vb"] = e.venue.astype(str) + "-" + e.boat.astype(str)
    e["rb"] = e.racer.astype(str) + "-" + e.boat.astype(str)
    L = ["# 市場評価ズレの持続性（単勝均等買い）", "",
         "各行: 過去回収率の帯 → 当該レースでの単勝回収率（DISC / CONF）。帯は過去回収率、n>=最小件数のみ。", ""]
    ents = [("選手(365日)", ["racer"], "365D", 30), ("選手×艇番(540日)", ["rb"], "540D", 15),
            ("モーター(場×機番 120日)", ["vm"], "120D", 15), ("場×艇番(365日)", ["vb"], "365D", 200)]
    for name, key, win, mn in ents:
        r = rolling_past(e, key, "ret", "one", win)
        x = e.merge(r.rename(columns={"s": "ps", "c": "pc"}), on=key + ["date"], how="left")
        x["proi"] = x.ps / (100 * x.pc)
        x = x[x.pc >= mn]
        bins = [0, 0.4, 0.6, 0.8, 1.0, 1.2, 1.5, 2.0, 99]
        x["band"] = pd.cut(x.proi, bins)
        L += [f"## {name}（最小件数 {mn}）", "", "| 過去回収率帯 | DISC n | DISC 回収率 | CONF n | CONF 回収率 |", "|---|---:|---:|---:|---:|"]
        for b, g in x.groupby("band", observed=True):
            cells = []
            for a, z in (DISC, CONF):
                gg = g[(g.date >= a) & (g.date <= z)]
                cells += [len(gg), f"{gg.ret.sum() / (100 * max(len(gg), 1)):.3f}"]
            L.append(f"| {b} | {cells[0]} | {cells[1]} | {cells[2]} | {cells[3]} |")
        # 艇番別に分けた選手の例(1号艇以外)
        if name.startswith("選手(") :
            L += ["", "（2〜6号艇に限定）", "", "| 過去回収率帯 | DISC n | DISC 回収率 | CONF n | CONF 回収率 |", "|---|---:|---:|---:|---:|"]
            for b, g in x[x.boat >= 2].groupby("band", observed=True):
                cells = []
                for a, z in (DISC, CONF):
                    gg = g[(g.date >= a) & (g.date <= z)]
                    cells += [len(gg), f"{gg.ret.sum() / (100 * max(len(gg), 1)):.3f}"]
                L.append(f"| {b} | {cells[0]} | {cells[1]} | {cells[2]} | {cells[3]} |")
        L.append("")
    open(out, "w", encoding="utf-8").write("\n".join(L))
    print("\n".join(L))


if __name__ == "__main__":
    main()
