"""公式払戻による仮想購入の精算（100円/点）。
- 的中: 公式払戻(同着は複数組番いずれも有効)
- 返還: F・L・欠場(K) の艇を含む組番は100円返還。券種の「不成立」は全組番返還
- 失格(S)は返還なし
"""
import pandas as pd

KEY = ["date", "venue", "rno"]


class Settler:
    def __init__(self, parsed_dir):
        pays = pd.read_parquet(f"{parsed_dir}/payouts.parquet")
        ents = pd.read_parquet(f"{parsed_dir}/entries.parquet")
        pays["date"] = pd.to_datetime(pays["date"]); ents["date"] = pd.to_datetime(ents["date"])
        self.pay = {}
        self.void = set()
        for r in pays.itertuples(index=False):
            k = (r.date, r.venue, r.rno, r.bet)
            if r.combo == "SPECIAL":
                if r.note and "不成立" in r.note:
                    self.void.add(k)
                continue
            self.pay.setdefault(k, {})[r.combo] = r.amount
        fr = ents.dropna(subset=["finish_raw"])
        bad = fr[fr["finish_raw"].astype(str).str[0].isin(["F", "L", "K"])]
        self.refund = {}
        for r in bad.itertuples(index=False):
            self.refund.setdefault((r.date, r.venue, r.rno), set()).add(int(r.boat))

    def has(self, key, bet):
        k = (key[0], key[1], key[2], bet)
        return k in self.pay or k in self.void

    def ret(self, key, bet, combo: str) -> float:
        """100円購入に対する払戻額"""
        k = (key[0], key[1], key[2], bet)
        if k in self.void:
            return 100.0
        rb = self.refund.get((key[0], key[1], key[2]), ())
        if rb and any(int(x) in rb for x in combo.split("-")):
            return 100.0
        return float(self.pay.get(k, {}).get(combo, 0.0))
