"""開発期間の結果CSVから、選んだ戦略の閾値(絶対値)を読み出して凍結JSONを書く。テスト期間は読まない。
usage: python freeze.py REPORT_DIR OUT_JSON
"""
import sys, json, datetime
import pandas as pd

rep, out = sys.argv[1:3]
PICK = [
    ("S1_EV2連単_上位1%", "ensnw", "ensnw|exacta|ticket|ev>=q0.99"),
    ("S2_EV2連単_上位2%", "ensnw", "ensnw|exacta|ticket|ev>=q0.98"),
    ("S3_1号艇外し_2連単2点", "ensnw", "ensnw|exacta|top2|ret_hat|non1|3/day"),
    ("S4_1号艇外し_3連単1点_展示なし", "pre", "pre|trifecta|top1|mass|non1|3/day"),
    ("S5_3連複1点_回収予測", "ensnw", "ensnw|trio|top1|ret_hat|all|3/day"),
    ("S6_的中重視_2連単5点", "ensnw", "ensnw|exacta|top5|mass|all|10/day"),
    ("S7_的中回収両立_2連単5点EV", "ensnw", "ensnw|exacta|top5|ev|all|10/day"),
    ("S8_朝決め_展示なし_3連複1点EV", "pre", "pre|trio|top1|ev|all|3/day"),
    ("S9_基準_全レース3連単1点", "ensnw", "ensnw|trifecta|top1|mass|all|1000/day"),
]
specs = []
for name, v, label in PICK:
    r = pd.read_csv(f"{rep}/dev_select_{v}.csv").set_index("label").loc[label]
    s = dict(name=name, variant=v, bet=r.bet, rule=r.rule, score=r.score, flt=r.flt,
             n=None if pd.isna(r.n) else int(r.n), threshold=float(r.threshold),
             dev=dict(races=int(r.races), per_day=float(r.per_day), hit=float(r.hit), roi=float(r.roi),
                      roi_lo=float(r.roi_lo), roi_hi=float(r.roi_hi), max_lose_streak=int(r.max_lose_streak)))
    if name.startswith("S9"):
        s["threshold"] = -1.0  # 全レース
    specs.append(s)
json.dump(dict(frozen_at=datetime.datetime.now().isoformat(timespec="seconds"), dev_period="2025-10-01..2026-04-30",
               note="閾値は開発期間で決めた絶対値。テスト期間(2026-05-01..2026-12-10)に1回だけ適用する。",
               strategies=specs), open(out, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
print(json.dumps(specs, ensure_ascii=False, indent=1)[:3000])
