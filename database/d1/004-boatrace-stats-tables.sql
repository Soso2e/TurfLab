-- Precomputed Aggregate Stats Tables for Boatrace (Tier 1 - Tier 3)
-- See docs/boatrace-stats-tables-guideline.md for tiering and usage guidelines.
-- All tables store integer counts (starts, wins, places, shows) to support incremental updates.

-- ============================================================================
-- 1. Racer Stats
-- ============================================================================

CREATE TABLE IF NOT EXISTS boat_racer_venue_stats (
  racer_id TEXT NOT NULL,
  venue TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  avg_st REAL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (racer_id, venue)
);

CREATE TABLE IF NOT EXISTS boat_racer_course_stats (
  racer_id TEXT NOT NULL,
  course INTEGER NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  avg_st REAL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (racer_id, course)
);

CREATE TABLE IF NOT EXISTS boat_racer_venue_course_stats (
  racer_id TEXT NOT NULL,
  venue TEXT NOT NULL,
  course INTEGER NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  avg_st REAL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (racer_id, venue, course)
);

CREATE TABLE IF NOT EXISTS boat_racer_kimarite_stats (
  racer_id TEXT NOT NULL,
  kimarite TEXT NOT NULL,
  wins INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (racer_id, kimarite)
);

CREATE TABLE IF NOT EXISTS boat_racer_grade_stats (
  racer_id TEXT NOT NULL,
  grade TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (racer_id, grade)
);

CREATE TABLE IF NOT EXISTS boat_racer_weather_stats (
  racer_id TEXT NOT NULL,
  wind_band TEXT NOT NULL,
  wave_band TEXT NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (racer_id, wind_band, wave_band)
);

-- ============================================================================
-- 2. Motor Stats (Tier 3)
-- ============================================================================

CREATE TABLE IF NOT EXISTS boat_motor_venue_stats (
  venue TEXT NOT NULL,
  motor_no INTEGER NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (venue, motor_no)
);

CREATE TABLE IF NOT EXISTS boat_motor_course_stats (
  venue TEXT NOT NULL,
  motor_no INTEGER NOT NULL,
  course INTEGER NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (venue, motor_no, course)
);

CREATE TABLE IF NOT EXISTS boat_racer_motor_combos (
  racer_id TEXT NOT NULL,
  venue TEXT NOT NULL,
  motor_no INTEGER NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (racer_id, venue, motor_no)
);

-- ============================================================================
-- 3. Venue & Course Tendency Stats
-- ============================================================================

CREATE TABLE IF NOT EXISTS boat_venue_course_stats (
  venue TEXT NOT NULL,
  course INTEGER NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (venue, course)
);

CREATE TABLE IF NOT EXISTS boat_venue_kimarite_stats (
  venue TEXT NOT NULL,
  kimarite TEXT NOT NULL,
  races INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (venue, kimarite)
);

CREATE TABLE IF NOT EXISTS boat_venue_weather_stats (
  venue TEXT NOT NULL,
  wind_dir TEXT NOT NULL,
  wind_band TEXT NOT NULL,
  course INTEGER NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (venue, wind_dir, wind_band, course)
);

CREATE TABLE IF NOT EXISTS boat_venue_payout_stats (
  venue TEXT NOT NULL,
  popularity_band TEXT NOT NULL,
  races INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (venue, popularity_band)
);

CREATE TABLE IF NOT EXISTS boat_course_exhibition_stats (
  venue TEXT NOT NULL,
  course INTEGER NOT NULL,
  exhibition_rank INTEGER NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  places INTEGER NOT NULL DEFAULT 0,
  shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (venue, course, exhibition_rank)
);

-- ============================================================================
-- 4. Model & ROI Stats
-- ============================================================================

CREATE TABLE IF NOT EXISTS boat_model_venue_stats (
  model_id TEXT NOT NULL,
  venue TEXT NOT NULL,
  predictions INTEGER NOT NULL DEFAULT 0,
  top1_wins INTEGER NOT NULL DEFAULT 0,
  top1_places INTEGER NOT NULL DEFAULT 0,
  top1_shows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (model_id, venue)
);

CREATE TABLE IF NOT EXISTS boat_odds_band_roi_stats (
  bet_type TEXT NOT NULL,
  odds_band TEXT NOT NULL,
  bets INTEGER NOT NULL DEFAULT 0,
  hits INTEGER NOT NULL DEFAULT 0,
  total_stake_yen INTEGER NOT NULL DEFAULT 0,
  total_payout_yen INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (bet_type, odds_band)
);
