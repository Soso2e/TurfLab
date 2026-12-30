"""Streams CSV tables out of the owner's saved archive. Sources are only ever read, never written or moved."""
from __future__ import annotations

import csv
import hashlib
import io
import re
import sys
import zipfile
from pathlib import Path
from typing import Callable, Iterator

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from analyze_history import norm_text  # noqa: E402

from .schema import LABELS  # noqa: E402

csv.field_size_limit(1_000_000)
PAYOUT_COLUMN = re.compile("^(" + "|".join(sorted(LABELS, key=len, reverse=True)) + ")(.*)$")


def table_kind(header: list[str]) -> str:
    names = set(header)
    if {"競馬場", "競走年月日", "レース番号"} - names:
        return "unknown"
    if "賭式" in names and "オッズ" in names:
        return "odds"
    if {"馬番", "馬名", "着順"} <= names:
        return "horses"
    if "距離" in names and "馬番" not in names:
        return "races"
    if any(PAYOUT_COLUMN.match(h) and "払戻" in h for h in header):
        return "payouts"
    return "unknown"


def _encoding(sample: bytes) -> str:
    try:
        sample.decode("utf-8")
        return "utf-8-sig"
    except UnicodeDecodeError as e:
        return "utf-8-sig" if e.start >= len(sample) - 4 else "cp932"  # a character cut at the end is not evidence


class Table:
    """One CSV: name, content hash, normalised header, kind, and a fresh row iterator on demand."""

    def __init__(self, name: str, opener: Callable):
        self.name, self._open = name, opener
        with opener() as h:
            self.encoding = _encoding(h.read(65536))
        reader = self._raw()
        first = next(reader, [])
        reader.close()  # closes the file now, not at garbage collection
        self.header = [norm_text(c) for c in first]
        self.kind = table_kind(self.header)

    def _raw(self) -> Iterator[list[str]]:
        with io.TextIOWrapper(self._open(), encoding=self.encoding, errors="replace", newline="") as h:
            yield from csv.reader(h)

    def rows(self) -> Iterator[list[str]]:
        it = self._raw()
        next(it, None)
        yield from it

    def sha256(self) -> str:
        digest = hashlib.sha256()
        with self._open() as h:
            for chunk in iter(lambda: h.read(1 << 20), b""):
                digest.update(chunk)
        return digest.hexdigest()


def tables(roots: list[Path]) -> Iterator[Table]:
    """Every CSV below ``roots``, inside ZIPs too, in a stable order."""
    for root in roots:
        if not root.is_dir():
            continue
        for f in sorted((p for p in root.rglob("*") if p.is_file()), key=lambda p: p.as_posix()):
            rel, suffix = f.relative_to(root).as_posix(), f.suffix.lower()
            if suffix == ".csv":
                yield Table(rel, lambda f=f: open(f, "rb"))
            elif suffix == ".zip":
                with zipfile.ZipFile(f) as z:
                    for m in sorted(z.infolist(), key=lambda m: m.filename):
                        if not m.is_dir() and m.filename.lower().endswith(".csv"):
                            yield Table(f"{rel}/{m.filename}", lambda z=z, m=m: z.open(m))
