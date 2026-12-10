-- Precomputed Aggregate Stats Tables (Tier 1 - Tier 3)
-- See docs/stats-tables-guideline.md for tiering and usage guidelines.
-- All tables store integer counts (starts, wins, places, shows) to support incremental updates.

-- ============================================================================
-- 1. Horse Stats
-- ============================================================================

CREATE TABLE IF NOT EXISTS horse_track_stats (
  horse_key TEXT NOT NULL,
  track TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  beat_market INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (horse_key, track)
);

CREATE TABLE IF NOT EXISTS horse_course_stats (
  horse_key TEXT NOT NULL,
  course_key TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  best_time_s REAL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (horse_key, course_key)
);

CREATE TABLE IF NOT EXISTS horse_distance_band_stats (
  horse_key TEXT NOT NULL,
  surface TEXT NOT NULL,
  distance_band TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (horse_key, surface, distance_band)
);

CREATE TABLE IF NOT EXISTS horse_going_stats (
  horse_key TEXT NOT NULL,
  surface TEXT NOT NULL,
  going_class TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (horse_key, surface, going_class)
);

CREATE TABLE IF NOT EXISTS horse_rotation_stats (
  horse_key TEXT NOT NULL,
  rotation_band TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (horse_key, rotation_band)
);

CREATE TABLE IF NOT EXISTS horse_style_stats (
  horse_key TEXT NOT NULL,
  running_style TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (horse_key, running_style)
);

CREATE TABLE IF NOT EXISTS horse_draw_stats (
  horse_key TEXT NOT NULL,
  surface TEXT NOT NULL,
  lane TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (horse_key, surface, lane)
);

CREATE TABLE IF NOT EXISTS horse_season_stats (
  horse_key TEXT NOT NULL,
  season TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (horse_key, season)
);

CREATE TABLE IF NOT EXISTS horse_class_stats (
  horse_key TEXT NOT NULL,
  race_class TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (horse_key, race_class)
);

-- ============================================================================
-- 2. Jockey Stats
-- ============================================================================

CREATE TABLE IF NOT EXISTS jockey_track_stats (
  jockey_key TEXT NOT NULL,
  track TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  beat_market INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (jockey_key, track)
);

CREATE TABLE IF NOT EXISTS jockey_course_stats (
  jockey_key TEXT NOT NULL,
  course_key TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  beat_market INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (jockey_key, course_key)
);

CREATE TABLE IF NOT EXISTS jockey_distance_band_stats (
  jockey_key TEXT NOT NULL,
  surface TEXT NOT NULL,
  distance_band TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (jockey_key, surface, distance_band)
);

CREATE TABLE IF NOT EXISTS jockey_going_stats (
  jockey_key TEXT NOT NULL,
  surface TEXT NOT NULL,
  going_class TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (jockey_key, surface, going_class)
);

CREATE TABLE IF NOT EXISTS jockey_style_stats (
  jockey_key TEXT NOT NULL,
  running_style TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (jockey_key, running_style)
);

CREATE TABLE IF NOT EXISTS jockey_draw_stats (
  jockey_key TEXT NOT NULL,
  lane TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (jockey_key, lane)
);

CREATE TABLE IF NOT EXISTS jockey_popularity_stats (
  jockey_key TEXT NOT NULL,
  popularity_band TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (jockey_key, popularity_band)
);

CREATE TABLE IF NOT EXISTS jockey_recent_form_stats (
  jockey_key TEXT NOT NULL,
  window_days INTEGER NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (jockey_key, window_days)
);

-- ============================================================================
-- 3. Trainer Stats (Tier 3)
-- ============================================================================

CREATE TABLE IF NOT EXISTS trainer_track_stats (
  trainer_key TEXT NOT NULL,
  track TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (trainer_key, track)
);

CREATE TABLE IF NOT EXISTS trainer_course_stats (
  trainer_key TEXT NOT NULL,
  course_key TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (trainer_key, course_key)
);

CREATE TABLE IF NOT EXISTS trainer_rotation_stats (
  trainer_key TEXT NOT NULL,
  rotation_band TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (trainer_key, rotation_band)
);

CREATE TABLE IF NOT EXISTS trainer_popularity_stats (
  trainer_key TEXT NOT NULL,
  popularity_band TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (trainer_key, popularity_band)
);

CREATE TABLE IF NOT EXISTS trainer_class_stats (
  trainer_key TEXT NOT NULL,
  race_class TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (trainer_key, race_class)
);

-- ============================================================================
-- 4. Bloodline / Sire & BMS Stats (Tier 3)
-- ============================================================================

CREATE TABLE IF NOT EXISTS sire_course_stats (
  sire_key TEXT NOT NULL,
  course_key TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (sire_key, course_key)
);

CREATE TABLE IF NOT EXISTS sire_going_stats (
  sire_key TEXT NOT NULL,
  surface TEXT NOT NULL,
  going_class TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (sire_key, surface, going_class)
);

CREATE TABLE IF NOT EXISTS sire_distance_band_stats (
  sire_key TEXT NOT NULL,
  surface TEXT NOT NULL,
  distance_band TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (sire_key, surface, distance_band)
);

CREATE TABLE IF NOT EXISTS sire_age_stats (
  sire_key TEXT NOT NULL,
  age INTEGER NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (sire_key, age)
);

CREATE TABLE IF NOT EXISTS bms_course_stats (
  bms_key TEXT NOT NULL,
  course_key TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (bms_key, course_key)
);

-- ============================================================================
-- 5. Combo Stats (Tier 2 - Tier 3)
-- ============================================================================

CREATE TABLE IF NOT EXISTS jockey_trainer_combos (
  jockey_key TEXT NOT NULL,
  trainer_key TEXT NOT NULL,
  track TEXT NOT NULL DEFAULT '',
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (jockey_key, trainer_key, track)
);

CREATE TABLE IF NOT EXISTS horse_jockey_combos (
  horse_key TEXT NOT NULL,
  jockey_key TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (horse_key, jockey_key)
);

CREATE TABLE IF NOT EXISTS jockey_owner_combos (
  jockey_key TEXT NOT NULL,
  owner_key TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (jockey_key, owner_key)
);

CREATE TABLE IF NOT EXISTS trainer_owner_combos (
  trainer_key TEXT NOT NULL,
  owner_key TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (trainer_key, owner_key)
);

-- ============================================================================
-- 6. Course & Track Tendency Stats (Tier 1 - Tier 2)
-- ============================================================================

CREATE TABLE IF NOT EXISTS course_tendency_stats (
  course_key TEXT NOT NULL,
  going_class TEXT NOT NULL,
  races INTEGER NOT NULL DEFAULT 0,
  runners INTEGER NOT NULL DEFAULT 0,
  avg_winner_time_s REAL,
  avg_winner_last3f_s REAL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (course_key, going_class)
);

CREATE TABLE IF NOT EXISTS course_draw_stats (
  course_key TEXT NOT NULL,
  lane TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (course_key, lane)
);

CREATE TABLE IF NOT EXISTS course_style_stats (
  course_key TEXT NOT NULL,
  running_style TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (course_key, running_style)
);

CREATE TABLE IF NOT EXISTS course_popularity_stats (
  course_key TEXT NOT NULL,
  popularity_band TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (course_key, popularity_band)
);

CREATE TABLE IF NOT EXISTS course_pace_stats (
  course_key TEXT NOT NULL,
  pace TEXT NOT NULL,
  races INTEGER NOT NULL DEFAULT 0,
  front_winner_count INTEGER NOT NULL DEFAULT 0,
  closer_winner_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (course_key, pace)
);

CREATE TABLE IF NOT EXISTS track_day_bias_stats (
  track TEXT NOT NULL,
  race_date TEXT NOT NULL,
  surface TEXT NOT NULL,
  going_class TEXT NOT NULL,
  races INTEGER NOT NULL DEFAULT 0,
  inner_top3 INTEGER NOT NULL DEFAULT 0,
  outer_top3 INTEGER NOT NULL DEFAULT 0,
  front_top3 INTEGER NOT NULL DEFAULT 0,
  closer_top3 INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (track, race_date, surface, going_class)
);

-- ============================================================================
-- 7. Owner & Breeder Stats (Tier 3)
-- ============================================================================

CREATE TABLE IF NOT EXISTS owner_track_stats (
  owner_key TEXT NOT NULL,
  track TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner_key, track)
);

CREATE TABLE IF NOT EXISTS breeder_course_stats (
  breeder_key TEXT NOT NULL,
  surface TEXT NOT NULL,
  distance_band TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (breeder_key, surface, distance_band)
);

-- ============================================================================
-- 8. Model & ROI Stats (Tier 1 - Tier 2)
-- ============================================================================

CREATE TABLE IF NOT EXISTS model_course_stats (
  model_id TEXT NOT NULL,
  course_key TEXT NOT NULL,
  predictions INTEGER NOT NULL DEFAULT 0,
  top1_wins INTEGER NOT NULL DEFAULT 0,
  top1_places INTEGER NOT NULL DEFAULT 0,
  top1_shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (model_id, course_key)
);

CREATE TABLE IF NOT EXISTS odds_band_roi_stats (
  bet_type TEXT NOT NULL,
  odds_band TEXT NOT NULL,
  bets INTEGER NOT NULL DEFAULT 0,
  hits INTEGER NOT NULL DEFAULT 0,
  total_stake_yen INTEGER NOT NULL DEFAULT 0,
  total_payout_yen INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (bet_type, odds_band)
);
