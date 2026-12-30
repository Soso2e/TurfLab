"""Builds the learning DB from the owner's CSVs and TurfLab's own frozen records.

A rebuild always starts from an empty temporary file and replaces the old DB only when it finished, so a
crash leaves the previous DB in place and the same inputs always give the same content digest.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import sys
from collections import Counter
from pathlib import Path
from typing import Any, Callable, Iterable

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from analyze_history import (  # noqa: E402
    norm_date, norm_going, norm_surface, norm_text, norm_track, parse_carried_weight, parse_corners, parse_float, parse_int,
    parse_nar_archive_seconds,
)
from forecast_lab.corners import horse_corners, race_row_corners  # noqa: E402

from .schema import (  # noqa: E402
    HAS_FINISH, INDEXES, LABELS, ODDS_SCHEMA, SCHEMA_VERSION, TABLES, TICKET_SIZE, TICKETS, VIEWS, normalize_combo, period_of,
    race_key,
)
from .sources import PAYOUT_COLUMN, Table, tables  # noqa: E402

PRINTED = ("騎手成績", "全成績", "ダート左成績", "ダート右成績", "当競馬場成績", "うち当距離成績", "最高タイム", "最高タイム良馬場")


def _text(v: Any) -> str | None:
    return norm_text(v) or None


def _signed(v: Any) -> int | None:
    m = re.fullmatch(r"([+\-±]?)(\d+)", norm_text(v))
    return (-int(m[2]) if m[1] == "-" else int(m[2])) if m else None


def _json(v: Any) -> str:
    return json.dumps(v, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _insert(db: sqlite3.Connection, table: str, row: dict[str, Any], verb: str = "INSERT") -> int:
    return db.execute(f"{verb} INTO {table}({','.join(row)}) VALUES({','.join('?' * len(row))})", tuple(row.values())).rowcount


class Merger:
    """One copy per record. Identical copies are counted. A copy saved before the race is replaced by one with
    the result (months are saved again as they fill up). Two different results quarantine the race."""

    def __init__(self, has_result: Callable[[tuple], bool] = lambda value: True) -> None:
        self.rows: dict[Any, tuple] = {}
        self.has_result = has_result
        self.duplicates = self.superseded = 0
        self._conflicts: dict[Any, str] = {}

    @property
    def conflicts(self) -> set[str]:
        return set(self._conflicts.values())

    def add(self, key: Any, race: str, value: tuple) -> None:
        old = self.rows.setdefault(key, value)
        if old is value:
            return
        if old == value:
            self.duplicates += 1
        elif self.has_result(old) != self.has_result(value):
            self.superseded += 1
            if self.has_result(value):
                self.rows[key] = value
                self._conflicts.pop(key, None)
        else:
            self._conflicts[key] = race


def _key(r: dict[str, str]) -> tuple[str, str, str, int] | None:
    date, no, track = norm_date(r.get("競走年月日")), parse_int(r.get("レース番号")), norm_track(r.get("競馬場"))
    return (race_key(date, track, no), date, track, no) if date and no and track else None


def _race(r: dict[str, str]) -> tuple[dict, dict, list] | None:
    k = _key(r)
    if not k:
        return None
    key, date, track, no = k
    corners = race_row_corners(r)
    pre = {
        "race_key": key, "period": period_of(date), "date": date, "track": track, "race_no": no,
        "start_time": _text(r.get("発走時刻")), "race_kind": _text(r.get("競走種類名称")), "name": _text(r.get("レース名")),
        "class_text": _text(r.get("条件")), "surface": norm_surface(r.get("芝ダート区分")), "turn": _text(r.get("回り")),
        "distance_m": parse_int(r.get("距離")), "field_size": parse_int(r.get("頭数")),
        **{f"prize{i}_yen": parse_int(r.get(f"{i}着賞金(円)") or r.get(f"{i}着賞金")) for i in range(1, 6)},
    }
    post = {
        "race_key": key, "weather": _text(r.get("天候")), "going": norm_going(r.get("馬場")),
        "last_4f_s": parse_float(r.get("上がり4F")), "last_3f_s": parse_float(r.get("上がり3F")),
        "laps_json": _json([v for v in (parse_float(r.get(f"ハロンタイム{i}")) for i in range(1, 16)) if v is not None]),
        "corners_json": _json([[n, _text(r.get(f"コーナー通過順{i}"))] for i in range(1, 9)
                               if (n := _text(r.get(f"コーナー名称{i}")))]),
    }
    return pre, post, corners


def _status(finish_text: str, margin: str, finish: int | None) -> str:
    for label, value in (("取消", "scratched"), ("除外", "excluded"), ("中止", "dnf"), ("失格", "disqualified")):
        if label in finish_text + margin:
            return value
    return "finished" if finish is not None else "unknown"


def _runner(r: dict[str, str]) -> tuple[dict, dict, int | None] | None:
    k, number, name = _key(r), parse_int(r.get("馬番")), norm_text(r.get("馬名"))
    if not k or not number or not name:
        return None
    birth, dam = norm_date(r.get("生年月日")), norm_text(r.get("母馬名"))
    identity = f"{name}|{birth or ''}|{dam}"
    weight = norm_text(r.get("負担重量"))
    raw = norm_text(r.get("着順"))
    finish = int(raw) if re.fullmatch(r"\d+", raw) and int(raw) > 0 else None
    margin = norm_text(r.get("着差"))
    mark = re.match(r"^[▲△☆★◇]+", weight)
    pre = {
        "race_key": k[0], "horse_number": number, "draw": parse_int(r.get("枠番")),
        "horse_key": hashlib.sha256(identity.encode()).hexdigest()[:16], "horse_name": name,
        "sex": _text(r.get("性")), "age": parse_int(r.get("齢")), "birth_date": birth,
        "sire": _text(r.get("父馬名")), "dam": dam or None, "damsire": _text(r.get("母父馬名")),
        "jockey": _text(r.get("騎手名")), "jockey_base": _text(r.get("騎手所属")),
        "carried_weight_kg": parse_carried_weight(weight), "allowance_mark": mark[0] if mark else None,
        "trainer": _text(r.get("調教師")), "trainer_base": _text(r.get("調教師所属")),
        "owner": _text(r.get("馬主氏名")), "breeder": _text(r.get("生産牧場名")),
        "body_weight_kg": parse_int(r.get("馬体重")), "body_weight_change_kg": _signed(r.get("馬体重増減")),
    }
    # The archive does not say whether these printed totals include the race itself, so they are kept with the
    # results and are not features. History is recomputed from earlier rows instead.
    printed = {c: v for c in PRINTED if (v := norm_text(r.get(c)))}
    post = {
        "race_key": k[0], "horse_number": number, "finish": finish, "finish_text": raw or None,
        "status": _status(raw, margin, finish), "time_s": parse_nar_archive_seconds(r.get("タイム")),
        "margin_text": margin or None, "last_3f_s": parse_float(r.get("上がり3F") or r.get("上り3F")),
        "corners_json": _json(parse_corners(r.get("通過順") or r.get("コーナー通過順"))),
        "printed_records_json": _json(printed) if printed else None,
    }
    return pre, post, parse_int(r.get("人気"))


def payout_columns(header: list[str]) -> tuple[dict[tuple[str, str], dict[str, Any]], list[str]]:
    """Payout columns by (ticket, winning set). Columns that cannot be placed are returned, never guessed or dropped silently.

    The official table writes one horse per cell: 馬複組番1/馬複組番2 are the two horses of one set, ワイド組番2馬番1 is
    the first horse of the second set, 複勝組番2 is the second placed horse (a set of its own)."""
    combos: dict[tuple[str, str], dict[int, int]] = {}
    payouts: dict[tuple[str, str], int] = {}
    popularity: dict[tuple[str, str], int] = {}
    unread: list[str] = []
    for i, name in enumerate(header):
        m = PAYOUT_COLUMN.match(name)
        if not m:
            continue
        ticket, rest = LABELS[m[1]], re.sub(r"\(円\)$", "", m[2])
        if c := re.fullmatch(r"組番(\d*)馬番(\d)", rest):
            combos.setdefault((ticket, c[1]), {})[int(c[2])] = i
        elif c := re.fullmatch(r"組番(\d*)", rest):
            if TICKET_SIZE[ticket] == 1 or not c[1]:
                combos.setdefault((ticket, c[1]), {})[1] = i
            else:
                combos.setdefault((ticket, ""), {})[int(c[1])] = i
        elif c := re.fullmatch(r"払戻金?(\d*)", rest):
            payouts[(ticket, c[1])] = i
        elif c := re.fullmatch(r"人気(\d*)", rest):
            popularity[(ticket, c[1])] = i
        else:
            unread.append(name)
    groups: dict[tuple[str, str], dict[str, Any]] = {}
    for key, parts in combos.items():
        if key not in payouts:
            unread += [header[i] for i in parts.values()]
            continue
        # 馬複人気1 belongs to the only set of its ticket although the payout has no number.
        only = sum(k[0] == key[0] for k in combos) == 1
        groups[key] = {"combo": [parts[n] for n in sorted(parts)], "payout": payouts[key],
                       "popularity": popularity.get(key, popularity.get((key[0], "1")) if only else None)}
    unread += [header[i] for key, i in payouts.items() if key not in combos]
    return groups, unread


def _payouts(row: list[str], groups: dict[tuple[str, str], dict[str, Any]], key: str) -> Iterable[tuple[dict, bool]]:
    cell = lambda i: norm_text(row[i]) if i is not None and i < len(row) else ""  # noqa: E731
    for (ticket, _), g in groups.items():
        combo_text, payout_text = " ".join(cell(i) for i in g["combo"]).strip(), cell(g["payout"])
        if not combo_text and not payout_text:
            continue
        combo = normalize_combo(ticket, [int(n) for n in re.findall(r"\d+", combo_text)])
        payout = parse_int(payout_text)
        if combo is None or not payout:
            yield {"ticket": ticket}, False
            continue
        yield {"race_key": key, "ticket": ticket, "combo": "-".join(map(str, combo)), "payout_yen": payout,
               "popularity": parse_int(cell(g["popularity"]))}, True


def load_archive(db: sqlite3.Connection, roots: list[Path]) -> dict[str, Any]:
    races = Merger(lambda v: v[1]["last_3f_s"] is not None or v[1]["laps_json"] != "[]" or v[1]["corners_json"] != "[]")
    runners = Merger(lambda v: bool(v[1]["finish_text"] or v[1]["margin_text"]))
    payouts = Merger()
    corner_map: dict[str, list] = {}
    seen: dict[str, str] = {}
    counts: Counter = Counter()
    unread: set[str] = set()
    unusable: Counter = Counter()
    for t in tables(roots):
        if t.kind == "odds":
            continue  # stored separately by build_odds
        sha = t.sha256()
        if sha in seen:
            counts["identical_files_skipped"] += 1
            continue
        seen[sha] = t.name
        n = bad = 0
        groups, extra = payout_columns(t.header) if t.kind == "payouts" else ({}, [])
        unread.update(extra)
        for row in t.rows() if t.kind != "unknown" else ():
            if not any(c.strip() for c in row):
                continue
            n += 1
            r = dict(zip(t.header, row))
            if t.kind == "races":
                parsed = _race(r)
                if parsed:
                    pre, post, corners = parsed
                    races.add(pre["race_key"], pre["race_key"], (pre, post))
                    if races.rows[pre["race_key"]][0] is pre:  # this copy is the one in use
                        corner_map[pre["race_key"]] = corners
            elif t.kind == "horses":
                parsed = _runner(r)
                if parsed:
                    runners.add((parsed[0]["race_key"], parsed[0]["horse_number"]), parsed[0]["race_key"], parsed)
            else:
                k = _key(r)
                parsed = k
                for p, ok in _payouts(row, groups, k[0]) if k else ():
                    if ok:
                        payouts.add((p["race_key"], p["ticket"], p["combo"]), p["race_key"], (p,))
                    else:
                        unusable[p["ticket"]] += 1
            bad += not parsed
        if t.kind == "unknown":
            _insert(db, "quarantine", {"kind": "file", "item": t.name, "reason": "見出しを認識できない"}, "INSERT OR IGNORE")
        _insert(db, "source_files", {"name": t.name, "kind": t.kind, "sha256": sha, "rows": n, "rows_unusable": bad}, "INSERT OR REPLACE")
    size = Counter(k[0] for k in runners.rows)
    conflicted = races.conflicts | runners.conflicts | payouts.conflicts
    known = set(races.rows)
    for key, (pre, post) in sorted(races.rows.items()):
        _insert(db, "races", {**pre, "field_size": pre["field_size"] or size.get(key), "quarantined": int(key in conflicted)})
        _insert(db, "race_results", post)
    for key in sorted(set(size) - known):  # runners without a race row: kept, but not usable for modelling
        date, track, no = key.split("|")
        _insert(db, "races", {"race_key": key, "period": period_of(date), "date": date, "track": track, "race_no": int(no[:-1]),
                              "field_size": size[key], "quarantined": 1})
        _insert(db, "quarantine", {"kind": "race", "item": key, "reason": "レース一覧に行がない"})
    for _, (pre, post, popularity) in sorted(runners.rows.items()):
        _insert(db, "runners", pre)
        if post["corners_json"] == "[]":  # the horse table's own column wins when it exists
            post = {**post, "corners_json": _json(horse_corners(corner_map.get(pre["race_key"], []), pre["horse_number"]))}
        _insert(db, "runner_results", post)
        if popularity:
            _insert(db, "market_popularity", {"race_key": pre["race_key"], "horse_number": pre["horse_number"], "popularity": popularity})
    for _, (p,) in sorted(payouts.rows.items()):
        _insert(db, "payouts", p)
    for key in sorted(conflicted):
        _insert(db, "quarantine", {"kind": "race", "item": key, "reason": "重複行の内容が一致しない"})
    counts["duplicate_rows"] = races.duplicates + runners.duplicates + payouts.duplicates
    counts["rows_replaced_by_result"] = races.superseded + runners.superseded
    return {**counts, "payouts_unusable": dict(unusable), "races_quarantined": db.execute("SELECT COUNT(*) FROM races WHERE quarantined=1").fetchone()[0],
            "payout_columns_unread": sorted(unread)}


def runs_from_db(db: sqlite3.Connection) -> list[dict[str, Any]]:
    """Rows in the shape forecast_lab expects (same filter as its CSV loader: scratched horses never ran)."""
    out = []
    for r in db.execute("""SELECT r.track, r.date, r.race_no, r.surface, r.distance_m, u.draw, u.horse_number, u.jockey,
            u.horse_name, u.carried_weight_kg, x.finish, x.finish_text, x.time_s, x.last_3f_s, x.corners_json
            FROM races r JOIN runners u USING (race_key) JOIN runner_results x USING (race_key, horse_number)
            WHERE r.quarantined=0 ORDER BY r.date, r.track, r.race_no, u.horse_number"""):
        if not r[11] or re.search(r"[取除欠]", r[11]):
            continue
        out.append({"track": r[0], "date": r[1], "race_no": r[2], "surface": r[3], "distance_m": r[4], "draw": r[5],
                    "horse_number": r[6], "jockey": r[7] or "", "horse_name": r[8], "carried_weight_kg": r[9],
                    "finish": r[10], "finish_time_s": r[12], "last_3f_s": r[13], "corners": json.loads(r[14] or "[]")})
    return out


def add_features(db: sqlite3.Connection) -> dict[str, Any]:
    """Model inputs of every race, computed only from rows of earlier days."""
    try:
        from forecast_lab.data import HistoryIndex, group_races
        from forecast_lab.evaluate import VERSION
        from forecast_lab.features import FEATURES, build_race_features
    except ImportError as e:  # numpy is optional; everything else in the DB works without it
        return {"status": "skipped", "reason": f"numpyが必要: {e}"}
    runs = runs_from_db(db)
    idx, n = HistoryIndex(runs), 0
    for race in group_races(runs):
        key = race_key(race["date"], race["track"], race["race_no"])
        X = build_race_features(race, race["entries"], idx)
        for e, x in zip(race["entries"], X):
            _insert(db, "features", {"race_key": key, "horse_number": e["horse_number"], "feature_version": VERSION,
                                     "history_before": race["date"],
                                     "values_json": _json({f: round(float(v), 6) for f, v in zip(FEATURES, x)})})
            n += 1
    return {"status": "ok", "version": VERSION, "rows": n}


def _documents(root: Path) -> Iterable[tuple[str, dict]]:
    for f in sorted(root.rglob("*.json"), key=lambda p: p.as_posix()) if root.is_dir() else ():
        try:
            doc = json.loads(f.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if isinstance(doc, dict):
            yield f.relative_to(root).as_posix(), doc


def load_exchange(db: sqlite3.Connection, exchange: Path, experiments: Path | None) -> dict[str, int]:
    """TurfLab's own frozen forecasts, virtual bets and review notes. Notes stay 'unverified'."""
    counts: Counter = Counter()
    keys: dict[str, str] = {}
    for _, doc in _documents(exchange / "packs"):
        pack = doc.get("pack") or {}
        race, track = pack.get("race") or {}, pack.get("track") or {}
        if race.get("race_id") and track.get("name") and race.get("race_number"):
            keys[race["race_id"]] = race_key(race.get("race_date_jst", ""), norm_track(track["name"]), int(race["race_number"]))
    for name, f in _documents(exchange / "forecasts"):
        if f.get("schema_version") != "forecast-v1":
            continue
        race, who = f.get("race") or {}, f.get("forecaster") or {}
        counts["forecasts"] += _insert(db, "forecasts", {
            "race_key": race.get("race_key_human"), "forecaster_id": who.get("id"), "kind": who.get("kind"),
            "model_version": who.get("model_version"), "cutoff_at": f.get("cutoff_at"), "generated_at": f.get("generated_at"),
            "start_at": race.get("scheduled_start_at_jst"), "horses_json": _json(f.get("horses")),
            "sha256": hashlib.sha256(_json(f).encode()).hexdigest()}, "INSERT OR IGNORE")
    for name, plan in _documents(exchange / "plans"):
        key = keys.get(plan.get("race_id"))
        if not key:
            counts["plans_without_race"] += 1
            continue
        lane = re.search(r"-(hit|ai|evm|selective)\.json$", name)
        for i, p in enumerate(plan.get("picks") or []):
            combo = p.get("selections_json") or []
            counts["bets"] += _insert(db, "bets", {
                "race_key": key, "lane": lane[1] if lane else "ev", "pick_no": i, "ticket": p.get("ticket_type"),
                "combo": "-".join(map(str, combo)), "amount_yen": p.get("amount_yen"),
                "fixed_at": plan.get("fixed_at") or plan.get("saved_at"), "source": name})
    for name, review in _documents(exchange / "reviews"):
        for kind, field in (("hypothesis", "hypotheses_json"), ("adjustment", "strategy_adjustment")):
            for i, text in enumerate(review.get(field) or []):
                if isinstance(text, str) and text.strip():
                    counts["lessons"] += _insert(db, "lessons", {"source": name, "item_no": i, "kind": kind, "text": text.strip()})
    for name, doc in _documents(experiments) if experiments else ():
        counts["experiments"] += _insert(db, "experiments", {"name": name, "registered_at": doc.get("registered_at"), "body_json": _json(doc)})
    return dict(counts)


def digest(db: sqlite3.Connection) -> str:
    """Hash of all rows in key order. Two builds of the same inputs must agree."""
    h = hashlib.sha256(SCHEMA_VERSION.encode())
    for table in TABLES:
        cols = [r[1] for r in db.execute(f"PRAGMA table_info({table})")]
        h.update(table.encode())
        for row in db.execute(f"SELECT * FROM {table} ORDER BY {','.join(cols)}"):
            h.update(repr(row).encode())
    return h.hexdigest()


def summary(db: sqlite3.Connection) -> dict[str, Any]:
    month = [dict(zip(("month", "races", "runners", "finished"), r)) for r in db.execute("""
        SELECT substr(r.date,1,7) m, COUNT(DISTINCT r.race_key), COUNT(*), SUM(x.finish IS NOT NULL)
        FROM races r JOIN runner_results x USING (race_key) GROUP BY m ORDER BY m""")]
    unfinished = dict(db.execute(f"""SELECT period, COUNT(*) FROM races r WHERE NOT {HAS_FINISH} GROUP BY period"""))
    by_ticket = dict(db.execute("SELECT ticket, COUNT(*) FROM payouts GROUP BY ticket"))
    return {"races_without_finish": unfinished, "payouts_by_ticket": by_ticket,
            "rows": {t: db.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0] for t in TABLES},
            "periods": dict(db.execute("SELECT period, COUNT(*) FROM races GROUP BY period")), "by_month": month}


def build(out: Path, roots: list[Path], exchange: Path | None = None, experiments: Path | None = None,
          features: bool = True) -> dict[str, Any]:
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_name(out.name + ".building")
    tmp.unlink(missing_ok=True)
    db = sqlite3.connect(tmp)
    try:
        db.executescript("PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF;")
        for name, columns in TABLES.items():
            db.execute(f"CREATE TABLE {name}({columns})")
        archive = load_archive(db, roots)
        records = load_exchange(db, exchange, experiments) if exchange else {}
        feats = add_features(db) if features else {"status": "skipped", "reason": "指定により省略"}
        for sql in INDEXES:
            db.execute(sql)
        for name, sql in VIEWS.items():
            db.execute(f"CREATE VIEW {name} AS {sql}")
        db.execute(f"PRAGMA user_version={int(SCHEMA_VERSION.rsplit('v', 1)[1])}")
        db.commit()
        report = {"version": SCHEMA_VERSION, "status": "ok", **summary(db), "archive": archive, "records": records,
                  "features": feats, "content_sha256": digest(db)}
    except BaseException:
        db.close()
        tmp.unlink(missing_ok=True)
        raise
    db.close()
    os.replace(tmp, out)
    return {**report, "bytes": out.stat().st_size}


def build_odds(out: Path, roots: list[Path]) -> dict[str, Any]:
    """Adds final odds of archives not read before. One transaction per file, so a crash loses at most one file."""
    out.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(out)
    try:
        db.executescript(ODDS_SCHEMA)
        done = {r[0] for r in db.execute("SELECT sha256 FROM odds_sources")}
        ids = dict(db.execute("SELECT race_key, id FROM odds_races"))
        files, skipped, labels = [], 0, Counter()
        for t in tables(roots):
            if t.kind != "odds":
                continue
            sha = t.sha256()
            if sha in done:
                skipped += 1
                continue
            files.append(_odds_file(db, t, sha, ids, labels))
            done.add(sha)
        total = db.execute("SELECT COUNT(*) FROM final_odds").fetchone()[0]
        by_ticket = {TICKETS[k]: n for k, n in db.execute("SELECT ticket, COUNT(*) FROM final_odds GROUP BY ticket")}
        return {"status": "ok", "files_added": files, "files_already_read": skipped, "unknown_tickets": dict(labels),
                "races": len(ids), "rows": total, "by_ticket": by_ticket, "bytes": out.stat().st_size}
    finally:
        db.close()


def _odds_file(db: sqlite3.Connection, t: Table, sha: str, ids: dict[str, int], unknown: Counter) -> dict[str, Any]:
    at = {name: i for i, name in enumerate(t.header)}
    track_i, date_i, no_i, kind_i, odds_i = (at[n] for n in ("競馬場", "競走年月日", "レース番号", "賭式", "オッズ"))
    high_i = at.get("オッズ(最大)")
    number_i = [at[f"番号{i}"] for i in range(1, 4)]
    race_cache: dict[tuple, int | None] = {}
    label_cache: dict[str, str | None] = {}
    rows = unusable = added = 0
    batch: list[tuple] = []

    def flush() -> int:
        before = db.total_changes
        db.executemany("INSERT OR IGNORE INTO final_odds VALUES(?,?,?,?,?)", batch)
        batch.clear()
        return db.total_changes - before

    def x10(text: str) -> int | None:
        try:
            value = float(text.replace(",", ""))
        except ValueError:
            return None
        return round(value * 10) if 1 <= value < 1e7 else None

    with db:
        for row in t.rows():
            if len(row) <= odds_i:
                continue
            rows += 1
            raw = (row[date_i], row[track_i], row[no_i])
            if raw not in race_cache:
                date, no = norm_date(raw[0]), parse_int(raw[2])
                key = race_key(date, norm_track(raw[1]), no) if date and no else None
                if key and key not in ids:
                    ids[key] = db.execute("INSERT INTO odds_races(race_key) VALUES(?)", (key,)).lastrowid
                race_cache[raw] = ids.get(key) if key else None
            label = row[kind_i]
            if label not in label_cache:
                label_cache[label] = LABELS.get(norm_text(label))
            ticket, odds = label_cache[label], x10(row[odds_i])
            if ticket is None:
                unknown[norm_text(label)] += 1
            if ticket is None or odds is None or race_cache[raw] is None:
                unusable += 1
                continue
            cells = [row[i].strip() for i in number_i[:TICKET_SIZE[ticket]]]
            combo = normalize_combo(ticket, [int(c) if c.isdigit() else 0 for c in cells])
            if combo is None:
                unusable += 1
                continue
            code = 0
            for n in combo:
                code = code * 100 + n
            batch.append((race_cache[raw], TICKETS.index(ticket), code, odds,
                          x10(row[high_i]) if high_i is not None and ticket in ("place", "wide") else None))
            if len(batch) >= 50_000:
                added += flush()
        added += flush()
        db.execute("INSERT INTO odds_sources VALUES(?,?,?,?,?)", (sha, t.name, rows, added, unusable))
    return {"name": t.name, "rows": rows, "added": added, "unusable": unusable}
