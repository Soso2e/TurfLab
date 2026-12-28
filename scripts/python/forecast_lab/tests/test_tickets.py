"""Ticket study: probabilities, payouts and the reserved window, on synthetic data."""
import csv
import itertools
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from forecast_lab import synthetic, tickets as T  # noqa: E402
from forecast_lab.data import group_races  # noqa: E402

TAKE = 0.75


def write_odds(runs, out: Path, rng) -> None:
    """A noisy market that keeps 25%: every ticket pays TAKE / (its market probability)."""
    with open(out / "all_odds.csv", "w", newline="", encoding="cp932") as f:
        w = csv.writer(f)
        w.writerow(["競馬場", "競走年月日", "レース番号", "賭式", "馬番1", "馬番2", "馬番3", "オッズ"])
        for r in group_races(runs):
            nums = [e["horse_number"] for e in r["entries"]]
            z = rng.normal(0, 0.5, len(nums))
            z[r["winner_index"]] += 0.6
            p = np.exp(z) / np.exp(z).sum()
            cube = T.order_probs(p)
            probs = T.ticket_probs(cube)
            head = [r["track"], r["date"].replace("-", ""), r["race_no"]]
            for i, n in enumerate(nums):
                w.writerow([*head, "単勝", n, "", "", max(1.0, round(0.8 / p[i], 1))])
            for i, j in itertools.combinations(range(len(nums)), 2):
                w.writerow([*head, "馬連", nums[i], nums[j], "", max(1.0, TAKE / probs["quinella"][i, j])])
            for c in itertools.combinations(range(len(nums)), 3):
                w.writerow([*head, "３連複", *[nums[k] for k in c], max(1.0, TAKE / probs["trio"][c])])
            for c in itertools.permutations(range(len(nums)), 3):
                w.writerow([*head, "３連単", *[nums[k] for k in c], max(1.0, TAKE / cube[c])])


class Probabilities(unittest.TestCase):
    def test_tables_sum_to_one_and_agree_with_enumeration(self):
        p = np.array([0.4, 0.25, 0.2, 0.1, 0.05])
        for d in ((1.0, 1.0), (0.8, 0.65)):
            cube = T.order_probs(p, d)
            probs = T.ticket_probs(cube)
            for table in (cube, probs["quinella"], probs["trio"]):
                self.assertAlmostEqual(float(table.sum()), 1.0, places=9)
            np.testing.assert_allclose(cube.sum(axis=(1, 2)), p)
            s, t = p ** d[0], p ** d[1]
            by_hand = p[2] * s[0] / (s.sum() - s[2]) * t[3] / (t.sum() - t[2] - t[0])
            self.assertAlmostEqual(float(cube[2, 0, 3]), float(by_hand), places=12)
            self.assertAlmostEqual(float(probs["trio"][0, 2, 3]),
                                   sum(float(cube[o]) for o in itertools.permutations((0, 2, 3))), places=12)

    def test_discount_is_recovered_from_simulated_orders(self):
        rng = np.random.default_rng(1)
        ps, tops = [], []
        for _ in range(6000):
            p = rng.dirichlet(np.ones(8))
            flat = T.order_probs(p, (0.8, 0.6)).ravel()
            tops.append(tuple(int(v) for v in np.unravel_index(rng.choice(len(flat), p=flat / flat.sum()), (8, 8, 8))))
            ps.append(p)
        d2, d3 = T.fit_discount(ps, tops)
        self.assertAlmostEqual(d2, 0.8, delta=0.1)
        self.assertAlmostEqual(d3, 0.6, delta=0.1)


class Ledger(unittest.TestCase):
    def test_roi_and_streak(self):
        book = T.Ledger()
        for day, n, back in (("a", 2, 0), ("a", 0, 0), ("b", 2, 500), ("c", 2, 0), ("d", 2, 0)):
            book.add(day, n, back)
        rep = book.report("c")
        self.assertEqual((rep["races"], rep["roi"], rep["roi_without_best_payout"], rep["longest_losing_streak"]), (4, 0.625, 0.0, 2))
        self.assertEqual((rep["roi_first_half"], rep["roi_second_half"]), (1.25, 0.0))


class Study(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.runs = synthetic.generate(days=90, races_per_day=12, seed=5)
        cls.tmp = tempfile.TemporaryDirectory()
        cls.dir = Path(cls.tmp.name)
        write_odds(cls.runs, cls.dir, np.random.default_rng(3))
        cls.report = T.run_ticket_study(cls.runs, cls.dir)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_reserved_days_are_not_scored(self):
        rep = self.report
        self.assertEqual(rep["status"], "ok")
        self.assertLess(rep["window"]["last"], rep["holdout_start"])
        cut = [r for r in self.runs if r["date"] < rep["holdout_start"]]
        wanted = {r["key"] for r in group_races(cut)}
        self.assertEqual(rep["odds"]["races"], len(wanted))  # odds of the reserved days are skipped at load

    def test_a_market_with_a_25_percent_cut_returns_about_75_percent(self):
        rep = self.report
        self.assertAlmostEqual(rep["rules"]["quinella|market|top6"]["roi"], TAKE, delta=0.15)
        for name, rule in rep["rules"].items():
            if rule["races"]:
                self.assertLessEqual(rule["tickets_per_race"], 10, name)

    def test_blend_beats_a_market_that_misses_the_model_signal(self):
        self.assertLess(self.report["win_log_loss_pairs"]["blend_vs_market"]["mean"], 0)

    def test_results_of_later_days_cannot_change_earlier_scores(self):
        days = sorted({r["date"] for r in self.runs})
        cut = days[int(len(days) * 0.7)]
        changed = [dict(r, finish=(r["finish"] % 3) + 1 if r["finish"] <= 3 else r["finish"]) if r["date"] >= cut else r
                   for r in self.runs]
        seen = []
        original = T._report
        T._report = lambda scored, odds, head: seen.append([r for r in scored if r["day"] < cut]) or {}
        try:
            T.run_ticket_study(self.runs, self.dir)
            T.run_ticket_study(changed, self.dir)
        finally:
            T._report = original
        self.assertGreater(len(seen[0]), 50)
        for x, y in zip(*seen, strict=True):
            np.testing.assert_array_equal(x["blend"], y["blend"])

    def test_zip_archives_give_the_same_odds(self):
        with tempfile.TemporaryDirectory() as d:
            with zipfile.ZipFile(Path(d) / "202606_odds.zip", "w") as z:
                z.write(self.dir / "all_odds.csv", "x/odds.csv")
            key = group_races(self.runs)[0]["key"]
            a, _ = T.load_odds(self.dir, {key})
            b, info = T.load_odds(Path(d), {key})
        self.assertEqual(info["unusable_rows"], 0)
        for kind in ("win", "quinella", "trio", "trifecta"):
            np.testing.assert_array_equal(a[key][kind], b[key][kind])


if __name__ == "__main__":
    unittest.main()
