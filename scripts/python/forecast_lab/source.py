"""Read-only access to the NAR archive: CSV files and ZIPs are copied/extracted into a throwaway
directory, so the production data home is never written to."""
from __future__ import annotations

import csv
import io
import re
import shutil
import sys
import tempfile
import zipfile
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from analyze_history import (  # noqa: E402
    decode_csv_bytes, load_nar_csv_dir, norm_date, norm_text, norm_track, parse_int,
)

from .data import clean_runs  # noqa: E402

CORNER_TOKEN = re.compile(r"\((?:\*?\d+,)*\*?\d+\)|\*?\d+")


def corner_ranks(text: str | None) -> dict[int, int]:
    """Horse number -> rank from one corner string such as "3,(1,*5),2-4". Unreadable text gives {}."""
    text = norm_text(text)
    if re.sub(r"[,=\-\s]", "", CORNER_TOKEN.sub("", text)):
        return {}
    ranks, rank = {}, 1
    for item in CORNER_TOKEN.findall(text):
        numbers = [int(n) for n in re.findall(r"\d+", item)]
        for number in numbers:
            if number in ranks or number <= 0:
                return {}
            ranks[number] = rank
        rank += len(numbers)
    return ranks


def race_row_corners(row: dict) -> list[tuple[str, dict[int, int]]]:
    """(corner name, ranks) for every named corner of one race-list row, in running order."""
    return [(norm_text(row.get(f"コーナー名称{i}")), corner_ranks(row.get(f"コーナー通過順{i}") or ""))
            for i in range(1, 9) if re.search(r"[1-4](?:角|コーナー)$", norm_text(row.get(f"コーナー名称{i}")))]


def race_list_corners(staged: Path) -> dict[tuple[str, str, int], list[tuple[str, dict[int, int]]]]:
    """Corner tables of all race-list CSVs. Races whose repeated rows disagree are left out."""
    out: dict[tuple[str, str, int], list[tuple[str, dict[int, int]]]] = {}
    conflicts = set()
    for path in sorted(staged.glob("*.csv")):
        rows = csv.DictReader(io.StringIO(decode_csv_bytes(path.read_bytes())))
        if not {"競馬場", "競走年月日", "レース番号", "コーナー名称1"}.issubset(rows.fieldnames or []):
            continue
        for row in rows:
            key = (norm_track(row["競馬場"]), norm_date(row["競走年月日"]), parse_int(row["レース番号"]))
            if not key[1] or key[2] is None:
                continue
            corners = race_row_corners(row)
            if out.setdefault(key, corners) != corners:
                conflicts.add(key)
    return {k: v for k, v in out.items() if k not in conflicts}


def horse_corners(corners: list[tuple[str, dict[int, int]]], number: int | None) -> list[int]:
    """One horse's ranks up to its first unknown corner, so a later corner is never read as the first."""
    out: list[int] = []
    for _, ranks in corners:
        if number not in ranks:
            break
        out.append(ranks[number])
    return out


@contextmanager
def staged_copy(src: Path) -> Iterator[tuple[Path, dict]]:
    """Yield a temp dir holding every CSV (and every CSV inside any ZIP) under ``src``. Source is only read."""
    info = {"csv_files": 0, "zip_files": 0, "csv_in_zip": 0, "unreadable_zips": []}
    with tempfile.TemporaryDirectory(prefix="forecast-lab-") as tmp:
        out = Path(tmp)
        n = 0
        for f in sorted(p for p in src.rglob("*") if p.is_file()):
            suffix = f.suffix.lower()
            if suffix == ".csv":
                n += 1; info["csv_files"] += 1
                shutil.copyfile(f, out / f"{n:06d}.csv")
            elif suffix == ".zip":
                info["zip_files"] += 1
                try:
                    with zipfile.ZipFile(f) as z:
                        for m in z.infolist():
                            if m.is_dir() or not m.filename.lower().endswith(".csv"):
                                continue
                            n += 1; info["csv_in_zip"] += 1
                            (out / f"{n:06d}.csv").write_bytes(z.read(m))  # name never used as a path (no zip-slip)
                except (zipfile.BadZipFile, OSError) as e:
                    info["unreadable_zips"].append({"file": f.name, "error": str(e)[:120]})
        yield out, info


def load_runs(src: Path) -> tuple[list[dict], dict]:
    """Loader + dedupe. Returns (runs, provenance). Never modifies ``src``."""
    with staged_copy(src) as (tmp, info):
        loaded = load_nar_csv_dir(tmp, archive_values=True)
        tables = race_list_corners(tmp)
    for r in loaded["runs"]:
        if not r["corners"]:  # the horse table's own column wins when it exists
            r["corners"] = horse_corners(tables.get((r["track"], r["date"], r["race_no"]), []), r["horse_number"])
    runs, dedupe = clean_runs(loaded["runs"])
    return runs, {"source": str(src), **info, "loader_files": loaded["files"], "date_range": loaded["date_range"],
                  "tracks": loaded["tracks"], "dedupe": dedupe}
