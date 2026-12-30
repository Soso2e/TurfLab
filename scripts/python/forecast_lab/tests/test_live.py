import json
import tempfile
import unittest
from pathlib import Path

from .. import synthetic
from ..data import FINAL_CHECK_START, HistoryIndex
from ..live import pack_runs, run_live


def request(date, names, horses=(), start=None):
    return {"cutoff_at": f"{date}T08:00:00+09:00", "generated_at": f"{date}T09:00:00+09:00", "horses": list(horses),
            "race": {"track": "高知競馬場", "race_date_jst": date, "race_no": 5, "surface": "ダート", "distance_m": 1400,
                     "scheduled_start_at": start,
                     "entries": [{"horse_number": i + 1, "horse_name": n, "jockey_name": "騎手01"} for i, n in enumerate(names)]}}


class LiveTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.dir = Path(cls.tmp.name)
        cls.runs = synthetic.generate(days=30, races_per_day=12, start="2026-09-25")  # crosses the reserved date
        synthetic.write_nar_csv(cls.runs, cls.dir / "csv")
        cls.model = cls.dir / "model.json"
        cls.names = sorted({r["horse_name"] for r in cls.runs})[:9]

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_weights_are_fitted_before_the_reserved_period_and_never_refitted(self):
        a = run_live(request("2026-10-20", self.names, start="2026-10-20T15:00:00+09:00"), self.dir / "csv", self.model)
        frozen = self.model.read_text(encoding="utf-8")
        self.assertLess(json.loads(frozen)["model"]["data_through"], FINAL_CHECK_START)
        self.assertEqual(a["training"]["history"]["archive_through"], "2026-10-19")  # history does move forward
        b = run_live(request("2026-10-26", self.names), self.dir / "csv", self.model)
        self.assertEqual(self.model.read_text(encoding="utf-8"), frozen)
        self.assertEqual(a["forecaster"], b["forecaster"])
        self.assertIn("M1-frozen-", a["forecaster"]["model_version"])
        self.assertAlmostEqual(sum(h["win_probability"] for h in a["horses"]), 1, places=4)
        self.assertEqual(a["race"]["scheduled_start_at_jst"], "2026-10-20T15:00:00+09:00")

    def test_altered_model_file_is_refused(self):
        path = self.dir / "altered.json"
        path.write_text(json.dumps({"sha256": "0", "model": {}}), encoding="utf-8")
        with self.assertRaises(ValueError):
            run_live(request("2026-10-20", self.names), self.dir / "csv", path)

    def test_pack_history_fills_only_missing_earlier_days(self):
        ok = {"date_jst": "2026-12-01", "track": "高知", "distance_m": 1400, "finish": 1, "field_size": 10, "corners": [2, 1]}
        rows = pack_runs([{"horse_number": 1, "recent_runs": [
            ok, {**ok, "date_jst": "2026-12-31"}, {**ok, "date_jst": "2026-11-01", "field_size": None}]}], {1: "新馬"}, "2026-12-31")
        self.assertEqual([r["date"] for r in rows], ["2026-12-01"])  # the race day itself and unusable rows are dropped
        idx = HistoryIndex(self.runs)
        self.assertEqual((idx.add_horse_runs(rows), idx.add_horse_runs(rows)), (1, 0))
        day = self.runs[0]
        same = {**rows[0], "horse_name": day["horse_name"], "date": day["date"]}
        self.assertEqual(idx.add_horse_runs([same]), 0)  # the archive row wins


if __name__ == "__main__":
    unittest.main()
