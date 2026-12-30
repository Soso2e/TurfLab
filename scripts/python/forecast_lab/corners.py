"""Corner strings of the official race list -> each horse's position. Standard library only."""
from __future__ import annotations

import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from analyze_history import norm_text  # noqa: E402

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


def horse_corners(corners: list[tuple[str, dict[int, int]]], number: int | None) -> list[int]:
    """One horse's ranks up to its first unknown corner, so a later corner is never read as the first."""
    out: list[int] = []
    for _, ranks in corners:
        if number not in ranks:
            break
        out.append(ranks[number])
    return out
