"""Schema of the analysis-only learning DB (docs/learning-db.md).

What is known before the start and what is known only afterwards live in different tables, so a query
cannot pick up a result by accident. Market data (popularity, odds, payouts) is kept apart from both:
it may be used for settlement and benchmarks, never as an ability feature.
"""
from __future__ import annotations

SCHEMA_VERSION = "learning-db-v1"
# Results on or after this day are reserved for the one-time final check. The dev_* views stop before it.
FINAL_CHECK_START = "2026-10-13"

TABLES: dict[str, str] = {
    "source_files": """name TEXT PRIMARY KEY, kind TEXT NOT NULL, sha256 TEXT NOT NULL, rows INTEGER NOT NULL,
        rows_unusable INTEGER NOT NULL""",
    # -- before the start -------------------------------------------------------------------------
    "races": """race_key TEXT PRIMARY KEY, period TEXT NOT NULL CHECK (period IN ('dev','sealed')),
        date TEXT NOT NULL, track TEXT NOT NULL, race_no INTEGER NOT NULL, start_time TEXT, race_kind TEXT, name TEXT,
        class_text TEXT, surface TEXT, turn TEXT, distance_m INTEGER, field_size INTEGER,
        prize1_yen INTEGER, prize2_yen INTEGER, prize3_yen INTEGER, prize4_yen INTEGER, prize5_yen INTEGER,
        quarantined INTEGER NOT NULL DEFAULT 0""",
    "runners": """race_key TEXT NOT NULL, horse_number INTEGER NOT NULL, draw INTEGER, horse_key TEXT NOT NULL,
        horse_name TEXT NOT NULL, sex TEXT, age INTEGER, birth_date TEXT, sire TEXT, dam TEXT, damsire TEXT,
        jockey TEXT, jockey_base TEXT, carried_weight_kg REAL, allowance_mark TEXT, trainer TEXT, trainer_base TEXT,
        owner TEXT, breeder TEXT, body_weight_kg INTEGER, body_weight_change_kg INTEGER,
        PRIMARY KEY (race_key, horse_number)""",
    # -- after the start --------------------------------------------------------------------------
    "race_results": """race_key TEXT PRIMARY KEY, weather TEXT, going TEXT, last_4f_s REAL, last_3f_s REAL,
        laps_json TEXT, corners_json TEXT""",
    "runner_results": """race_key TEXT NOT NULL, horse_number INTEGER NOT NULL, finish INTEGER, finish_text TEXT,
        status TEXT NOT NULL, time_s REAL, margin_text TEXT, last_3f_s REAL, corners_json TEXT,
        printed_records_json TEXT, PRIMARY KEY (race_key, horse_number)""",
    # -- market: settlement and benchmark only ----------------------------------------------------
    "market_popularity": """race_key TEXT NOT NULL, horse_number INTEGER NOT NULL, popularity INTEGER NOT NULL,
        PRIMARY KEY (race_key, horse_number)""",
    "payouts": """race_key TEXT NOT NULL, ticket TEXT NOT NULL, combo TEXT NOT NULL, payout_yen INTEGER NOT NULL,
        popularity INTEGER, PRIMARY KEY (race_key, ticket, combo)""",
    # -- derived and recorded ---------------------------------------------------------------------
    "features": """race_key TEXT NOT NULL, horse_number INTEGER NOT NULL, feature_version TEXT NOT NULL,
        history_before TEXT NOT NULL, values_json TEXT NOT NULL,
        PRIMARY KEY (race_key, horse_number, feature_version)""",
    "forecasts": """race_key TEXT NOT NULL, forecaster_id TEXT NOT NULL, kind TEXT NOT NULL, model_version TEXT,
        cutoff_at TEXT, generated_at TEXT, start_at TEXT, horses_json TEXT NOT NULL, sha256 TEXT NOT NULL,
        PRIMARY KEY (race_key, forecaster_id)""",
    "bets": """race_key TEXT NOT NULL, lane TEXT NOT NULL, pick_no INTEGER NOT NULL, ticket TEXT, combo TEXT,
        amount_yen INTEGER, fixed_at TEXT, virtual INTEGER NOT NULL DEFAULT 1, source TEXT NOT NULL,
        PRIMARY KEY (source, pick_no)""",
    "experiments": """name TEXT PRIMARY KEY, registered_at TEXT, body_json TEXT NOT NULL""",
    "lessons": """source TEXT NOT NULL, item_no INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'unverified', PRIMARY KEY (source, kind, item_no)""",
    "quarantine": """kind TEXT NOT NULL, item TEXT NOT NULL, reason TEXT NOT NULL, PRIMARY KEY (kind, item, reason)""",
}

INDEXES = (
    "CREATE INDEX runners_horse ON runners(horse_key)",
    "CREATE INDEX runners_name ON runners(horse_name)",
    "CREATE INDEX races_date ON races(date)",
)

# Races called off, or saved before they were run, have no finisher. They stay in the DB but not in the dev views.
HAS_FINISH = "EXISTS (SELECT 1 FROM runner_results f WHERE f.race_key=r.race_key AND f.finish IS NOT NULL)"

VIEWS = {
    "dev_races": f"SELECT * FROM races r WHERE period='dev' AND quarantined=0 AND {HAS_FINISH}",
    "dev_runs": f"""SELECT r.date, r.track, r.race_no, r.surface, r.distance_m, r.class_text, r.prize1_yen, r.field_size,
        u.*, x.finish, x.status, x.time_s, x.margin_text, x.last_3f_s, x.corners_json
        FROM races r JOIN runners u USING (race_key) JOIN runner_results x USING (race_key, horse_number)
        WHERE r.period='dev' AND r.quarantined=0 AND {HAS_FINISH}""",
    "dev_features": """SELECT f.* FROM features f JOIN races r USING (race_key)
        WHERE r.period='dev' AND r.quarantined=0""",
}

# Final odds live in their own file: about nine million small integer rows that change only when a new archive arrives.
ODDS_SCHEMA = """
CREATE TABLE IF NOT EXISTS odds_sources(sha256 TEXT PRIMARY KEY, name TEXT, rows INTEGER, added INTEGER, unusable INTEGER);
CREATE TABLE IF NOT EXISTS odds_races(id INTEGER PRIMARY KEY, race_key TEXT UNIQUE NOT NULL);
CREATE TABLE IF NOT EXISTS final_odds(race_id INTEGER NOT NULL, ticket INTEGER NOT NULL, combo INTEGER NOT NULL,
  odds_x10 INTEGER NOT NULL, odds_high_x10 INTEGER, PRIMARY KEY (race_id, ticket, combo)) WITHOUT ROWID;
"""

TICKETS = ("win", "place", "bracket", "bracket_exacta", "quinella", "exacta", "wide", "trio", "trifecta")
TICKET_SIZE = dict(zip(TICKETS, (1, 1, 2, 2, 2, 2, 2, 3, 3)))
UNORDERED = {"bracket", "quinella", "wide", "trio"}
LABELS = {
    "単勝": "win", "複勝": "place", "枠複": "bracket", "枠連複": "bracket", "枠連": "bracket",
    "枠単": "bracket_exacta", "枠連単": "bracket_exacta", "馬複": "quinella", "馬連複": "quinella", "馬連": "quinella",
    "馬単": "exacta", "馬連単": "exacta", "ワイド": "wide", "3連複": "trio", "三連複": "trio",
    "3連単": "trifecta", "三連単": "trifecta",
}


def period_of(date: str) -> str:
    return "sealed" if date >= FINAL_CHECK_START else "dev"


def race_key(date: str, track: str, race_no: int) -> str:
    """Same key as forecast-v1 race_key_human."""
    return f"{date}|{track}|{race_no}R"


def normalize_combo(ticket: str, numbers: list[int]) -> list[int] | None:
    if len(numbers) != TICKET_SIZE[ticket] or any(not 1 <= n <= 18 for n in numbers):
        return None
    if not ticket.startswith("bracket") and len(set(numbers)) != len(numbers):
        return None
    return sorted(numbers) if ticket in UNORDERED else numbers
