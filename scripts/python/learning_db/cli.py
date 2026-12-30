"""python scripts/python/learning_db/cli.py <build|odds|check> ... (docs/learning-db.md)"""
from __future__ import annotations

import argparse
import json
import sqlite3
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from learning_db.build import build, build_odds, digest, summary  # noqa: E402


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="TurfLab learning DB (analysis only, local files only)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("build", help="rebuild learning.sqlite from the saved CSVs and TurfLab's own records")
    b.add_argument("--csv-dir", action="append", required=True)
    b.add_argument("--exchange-dir")
    b.add_argument("--experiments-dir")
    b.add_argument("--no-features", action="store_true")
    b.add_argument("--out", required=True)
    b.add_argument("--report")
    o = sub.add_parser("odds", help="add final odds archives not read before to learning-odds.sqlite")
    o.add_argument("--odds-dir", action="append", required=True)
    o.add_argument("--out", required=True)
    o.add_argument("--report")
    c = sub.add_parser("check", help="row counts and content digest of an existing DB")
    c.add_argument("--db", required=True)
    a = ap.parse_args(argv)
    if a.cmd == "check":
        db = sqlite3.connect(f"{Path(a.db).resolve().as_uri()}?mode=ro", uri=True)
        report = {**summary(db), "content_sha256": digest(db)}
        db.close()
    elif a.cmd == "odds":
        report = build_odds(Path(a.out), [Path(d) for d in a.odds_dir])
    else:
        report = build(Path(a.out), [Path(d) for d in a.csv_dir], Path(a.exchange_dir) if a.exchange_dir else None,
                       Path(a.experiments_dir) if a.experiments_dir else None, not a.no_features)
    text = json.dumps(report, ensure_ascii=False, indent=1)
    if getattr(a, "report", None):
        target = Path(a.report)
        tmp = target.with_name(target.name + ".tmp")
        tmp.write_text(text, encoding="utf-8")
        tmp.replace(target)
    print(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
