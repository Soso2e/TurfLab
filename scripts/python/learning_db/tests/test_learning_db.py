import csv
import json
import sqlite3
import tempfile
import unittest
import zipfile
from pathlib import Path

from forecast_lab import synthetic
from forecast_lab.data import HistoryIndex, group_races
from forecast_lab.features import FEATURES, build_race_features
from forecast_lab.source import load_runs
from learning_db.build import build, build_odds, payout_columns
from learning_db.schema import FINAL_CHECK_START, TABLES

RACE = ["競馬場", "競走年月日", "レース番号", "発走時刻", "競走種類名称", "レース名", "芝ダート区分", "回り", "距離", "天候", "馬場", "頭数", "条件",
        "1着賞金(円)", "上がり4F", "上がり3F", "ハロンタイム1", "コーナー名称1", "コーナー通過順1"]
HORSE = ["競馬場", "競走年月日", "レース番号", "枠番", "馬番", "馬名", "性", "齢", "生年月日", "父馬名", "母馬名", "母父馬名", "騎手名", "負担重量",
         "調教師", "馬体重", "馬体重増減", "全成績", "着順", "タイム", "着差", "上がり3F", "人気"]
PAY = ["競馬場", "競走年月日", "レース番号", "レース名", "単勝組番1", "単勝払戻金1(円)", "単勝人気1", "3連単組番1", "3連単払戻金1(円)", "3連単人気1", "ワイド備考"]
ODDS = ["競馬場", "競走年月日", "レース番号", "賭式", "番号1", "番号2", "番号3", "オッズ", "オッズ（最大）", "人気"]


def write(path: Path, rows, encoding="cp932"):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", newline="", encoding=encoding) as f:
        csv.writer(f).writerows(rows)


def race_rows(date, no, first="3,1,2"):
    return [["高知競馬場", date, no, "15:00", "サラ系", "テスト", "ダート", "右", 1400, "晴", "良", 3, "C3-5", 270000, "", "38.5", "12.3", "1コーナー", first]]


def horse_rows(date, no, winner=3):
    out = []
    for n in (1, 2, 3):
        fin = 1 if n == winner else n + 1
        out.append(["高知競馬場", date, no, n, n, f"馬{n}", "牝", 4, "2022/04/01", "父", f"母{n}", "母父", "騎手", "▲52.0" if n == 1 else "55.0",
                    "調教師", 450 + n, "-4" if n == 1 else "+2", "10 1 2 3", fin, "1314", "", "38.9", n])
    out.append(["高知競馬場", date, no, 4, 4, "馬4", "牡", 5, "2021/04/01", "父", "母4", "母父", "騎手", "55.0", "調教師", "", "", "", "", "", "取消", "", ""])
    return out


class LearningDbTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.addCleanup(self.tmp.cleanup)

    def archive(self):
        src = self.dir / "csv"
        write(src / "race.csv", [RACE, *race_rows("2026/10/12", 1), *race_rows("2026/10/13", 1)])
        write(src / "horse.csv", [HORSE, *horse_rows("2026/10/12", 1), *horse_rows("2026/10/13", 1)])
        write(src / "pay.csv", [PAY, ["高知", "2026/10/12", 1, "テスト", "3", "250", "1", "3-1-2", "12,340", "5", ""]])
        return src

    def rows(self, db, sql):
        con = sqlite3.connect(db)
        try:
            return con.execute(sql).fetchall()
        finally:
            con.close()

    def test_one_row_per_runner_with_results_market_and_periods_apart(self):
        db = self.dir / "learning.sqlite"
        rep = build(db, [self.archive()], features=False)
        self.assertEqual((rep["rows"]["races"], rep["rows"]["runners"], rep["rows"]["payouts"]), (2, 8, 2))
        self.assertEqual(rep["by_month"], [{"month": "2026-10", "races": 2, "runners": 8, "finished": 6}])
        self.assertEqual(rep["archive"]["payout_columns_unread"], ["ワイド備考"])
        self.assertEqual(self.rows(db, "SELECT carried_weight_kg, allowance_mark, body_weight_change_kg FROM runners WHERE horse_number=1 LIMIT 1"),
                         [(52.0, "▲", -4)])
        self.assertEqual(self.rows(db, "SELECT status, finish FROM runner_results WHERE horse_number=4 LIMIT 1"), [("scratched", None)])
        self.assertEqual(self.rows(db, "SELECT time_s, corners_json FROM runner_results WHERE horse_number=2 LIMIT 1"), [(91.4, "[3]")])
        self.assertEqual(self.rows(db, "SELECT combo, payout_yen FROM payouts WHERE ticket='trifecta'"), [("3-1-2", 12340)])
        # the dev view never shows a race of the reserved period
        self.assertEqual(self.rows(db, "SELECT DISTINCT date FROM dev_runs"), [("2026-10-12",)])
        self.assertLess("2026-10-12", FINAL_CHECK_START)
        # no result or market column sits in a pre-race table
        for table in ("races", "runners"):
            for word in ("finish", "time_s", "going", "odds", "popularity", "payout", "margin", "corner"):
                self.assertNotIn(word, TABLES[table])

    def test_rebuild_is_deterministic_and_keeps_the_old_db_on_failure(self):
        src, db = self.archive(), self.dir / "learning.sqlite"
        first = build(db, [src], features=False)["content_sha256"]
        self.assertEqual(build(db, [src], features=False)["content_sha256"], first)
        with open(src / "broken.zip", "wb") as f:
            f.write(b"not a zip")
        with self.assertRaises(zipfile.BadZipFile):
            build(db, [src], features=False)
        self.assertEqual(self.rows(db, "SELECT COUNT(*) FROM runners"), [(8,)])
        self.assertEqual([p.name for p in self.dir.glob("*.building")], [])

    def test_overlapping_files_do_not_double_and_disagreement_quarantines(self):
        src = self.archive()
        write(src / "again.csv", [HORSE, *horse_rows("2026/10/12", 1), *horse_rows("2026/10/13", 1, winner=2)])
        db = self.dir / "learning.sqlite"
        rep = build(db, [src], features=False)
        self.assertEqual(rep["rows"]["runners"], 8)
        self.assertEqual(rep["archive"]["duplicate_rows"], 6)  # 4 of the same day + 2 unchanged rows of the other
        self.assertEqual(self.rows(db, "SELECT item FROM quarantine"), [("2026-10-13|高知|1R",)])

    def test_features_match_the_forecast_lab_and_use_earlier_days_only(self):
        runs = synthetic.generate(days=12, races_per_day=6)
        synthetic.write_nar_csv(runs, self.dir / "csv")
        db = self.dir / "learning.sqlite"
        rep = build(db, [self.dir / "csv"])
        self.assertEqual(rep["features"]["rows"], len(runs))
        lab, _ = load_runs(self.dir / "csv")
        races = group_races(lab)
        race = races[-1]
        # truncating at the race day gives the same numbers: nothing later was read
        idx = HistoryIndex([r for r in lab if r["date"] < race["date"]])
        X = build_race_features(race, race["entries"], idx)
        key = f"{race['date']}|{race['track']}|{race['race_no']}R"
        saved = self.rows(db, f"SELECT values_json FROM features WHERE race_key='{key}' ORDER BY horse_number")
        for x, (text,) in zip(X, saved):
            values = json.loads(text)
            for name, v in zip(FEATURES, x):
                self.assertAlmostEqual(values[name], v, places=5)

    def test_own_records_are_linked_and_lessons_stay_unverified(self):
        ex = self.dir / "exchange"
        def put(name, doc):
            (ex / name).parent.mkdir(parents=True, exist_ok=True)
            (ex / name).write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
        put("packs/2026-12-31/a.json", {"pack": {"race": {"race_id": "r1", "race_date_jst": "2026-12-31", "race_number": 5}, "track": {"name": "高知"}}})
        put("forecasts/2026-12-31/x/math-m1.json", {"schema_version": "forecast-v1", "forecaster": {"id": "math-m1", "kind": "math"},
                                                    "race": {"race_key_human": "2026-12-31|高知|5R"}, "horses": []})
        put("plans/2026-12-31/k-hit.json", {"race_id": "r1", "picks": [{"ticket_type": "trio", "selections_json": [1, 2, 3], "amount_yen": 100}]})
        put("reviews/2026-12-31/k-v1.json", {"hypotheses_json": ["内枠有利かもしれない"], "strategy_adjustment": ["先行馬を重視"]})
        db = self.dir / "learning.sqlite"
        rep = build(db, [self.archive()], ex, features=False)
        self.assertEqual(rep["records"], {"forecasts": 1, "bets": 1, "lessons": 2})
        self.assertEqual(self.rows(db, "SELECT race_key, lane, combo, virtual FROM bets"), [("2026-12-31|高知|5R", "hit", "1-2-3", 1)])
        self.assertEqual(self.rows(db, "SELECT DISTINCT status FROM lessons"), [("unverified",)])

    def test_final_odds_are_compact_incremental_and_reject_unusable_rows(self):
        src = self.dir / "odds"
        body = [["高知", "2026/10/12", 1, "単勝", 3, "", "", "2.5", "", 1], ["高知", "2026/10/12", 1, "複勝", 3, "", "", "1.1", "1.4", 1],
                ["高知", "2026/10/12", 1, "3連単", 3, 1, 2, "123.4", "", 9], ["高知", "2026/10/12", 1, "馬複", 3, 1, "", "8.0", "", 2],
                ["高知", "2026/10/12", 1, "単勝", 4, "", "", "0.0", "", ""], ["高知", "2026/10/12", 1, "謎", 4, "", "", "2.0", "", ""]]
        write(self.dir / "o.csv", [ODDS, *body])
        src.mkdir()
        with zipfile.ZipFile(src / "202610_odds.zip", "w") as z:
            z.write(self.dir / "o.csv", "o.csv")
        db = self.dir / "learning-odds.sqlite"
        rep = build_odds(db, [src])
        self.assertEqual((rep["rows"], rep["files_added"][0]["unusable"], rep["unknown_tickets"]), (4, 2, {"謎": 1}))
        self.assertEqual(self.rows(db, "SELECT combo, odds_x10 FROM final_odds ORDER BY ticket"), [(3, 25), (3, 11), (103, 80), (30102, 1234)])
        again = build_odds(db, [src])
        self.assertEqual((again["files_added"], again["files_already_read"], again["rows"]), ([], 1, 4))

    def test_payout_header_variants(self):
        groups, unread = payout_columns(["3連複組番", "3連複払戻金", "3連複人気", "複勝馬番2", "複勝払戻金2"])
        self.assertEqual(sorted(groups), [("place", "2"), ("trio", "")])
        self.assertEqual(unread, [])


if __name__ == "__main__":
    unittest.main()
