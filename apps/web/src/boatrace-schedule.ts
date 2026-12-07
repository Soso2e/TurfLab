export type BoatRaceViewMode = "venue" | "time" | "list";
export type BoatRaceTimeBand = "all" | "morning" | "day" | "evening" | "night";
export type BoatRaceState = "scheduled" | "pending" | "settled" | "result_only" | "missing" | "void";
export type BoatRaceFilter = "all" | "predicted" | "waiting" | "results" | "scheduled" | "settled";
export type BoatRaceSort = "time" | "latest" | "venue" | "sigma";
export type BoatRaceSigmaFilter = "all" | "small" | "normal" | "large" | "missing";

export interface BoatRaceScheduleItem {
  id: string;
  venueName: string;
  number: number;
  cutoff: string | null;
  state: BoatRaceState;
  tickets: unknown[];
  net: number | null;
  top3?: number[];
  research?: {
    sigma: number | null;
    sigmaClass: string | null;
  };
}

export interface VenueSummary {
  venueName: string;
  count: number;
  frozenCount: number;
  settledCount: number;
  firstCutoff: string | null;
  lastCutoff: string | null;
}

export interface TimeBandSummary {
  band: Exclude<BoatRaceTimeBand, "all">;
  label: string;
  shortLabel: string;
  count: number;
}

export interface VenueGroup<T extends BoatRaceScheduleItem> {
  venueName: string;
  races: T[];
  frozenCount: number;
  settledCount: number;
  firstCutoff: string | null;
  lastCutoff: string | null;
}

export interface HourGroup<T extends BoatRaceScheduleItem> {
  key: string;
  label: string;
  hour: number | null;
  races: T[];
  frozenCount: number;
  settledCount: number;
}

const JST_OFFSET_MS = 9 * 3600_000;

export function getJstHourMinute(value: string | null): { hour: number; minute: number } | null {
  if (!value) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const jst = new Date(ms + JST_OFFSET_MS);
  return {
    hour: jst.getUTCHours(),
    minute: jst.getUTCMinutes(),
  };
}

export function formatJstTime(value: string | null): string {
  const hm = getJstHourMinute(value);
  if (!hm) return "時刻未取得";
  return `${String(hm.hour).padStart(2, "0")}:${String(hm.minute).padStart(2, "0")}`;
}

export function getTimeBand(value: string | null): Exclude<BoatRaceTimeBand, "all"> | "unknown" {
  const hm = getJstHourMinute(value);
  if (!hm) return "unknown";
  if (hm.hour < 12) return "morning";
  if (hm.hour < 15) return "day";
  if (hm.hour < 18) return "evening";
  return "night";
}

export const TIME_BAND_META: {
  band: Exclude<BoatRaceTimeBand, "all">;
  label: string;
  shortLabel: string;
}[] = [
  { band: "morning", label: "朝（〜11:59）", shortLabel: "朝 〜11時" },
  { band: "day", label: "昼（12:00〜14:59）", shortLabel: "昼 12〜14時" },
  { band: "evening", label: "夕（15:00〜17:59）", shortLabel: "夕 15〜17時" },
  { band: "night", label: "夜（18:00〜）", shortLabel: "夜 18時〜" },
];

export function isFinishedRace(race: Pick<BoatRaceScheduleItem, "state">): boolean {
  return race.state === "settled" || race.state === "result_only" || race.state === "void" || race.state === "missing";
}

function compareCutoffAsc(a: string | null, b: string | null): number {
  if (a && b) return a.localeCompare(b);
  if (a) return -1;
  if (b) return 1;
  return 0;
}

export function summarizeVenues<T extends BoatRaceScheduleItem>(races: readonly T[]): VenueSummary[] {
  const map = new Map<string, VenueSummary>();
  for (const race of races) {
    let entry = map.get(race.venueName);
    if (!entry) {
      entry = {
        venueName: race.venueName,
        count: 0,
        frozenCount: 0,
        settledCount: 0,
        firstCutoff: null,
        lastCutoff: null,
      };
      map.set(race.venueName, entry);
    }
    entry.count += 1;
    if (race.tickets.length > 0) entry.frozenCount += 1;
    if (race.net !== null) entry.settledCount += 1;
    if (race.cutoff) {
      if (!entry.firstCutoff || race.cutoff < entry.firstCutoff) entry.firstCutoff = race.cutoff;
      if (!entry.lastCutoff || race.cutoff > entry.lastCutoff) entry.lastCutoff = race.cutoff;
    }
  }
  return [...map.values()].sort(
    (a, b) => compareCutoffAsc(a.firstCutoff, b.firstCutoff) || a.venueName.localeCompare(b.venueName, "ja"),
  );
}

export function summarizeTimeBands<T extends BoatRaceScheduleItem>(races: readonly T[]): TimeBandSummary[] {
  const counts = new Map<Exclude<BoatRaceTimeBand, "all">, number>();
  for (const race of races) {
    const band = getTimeBand(race.cutoff);
    if (band !== "unknown") {
      counts.set(band, (counts.get(band) ?? 0) + 1);
    }
  }
  return TIME_BAND_META.map((meta) => ({
    ...meta,
    count: counts.get(meta.band) ?? 0,
  }));
}

export interface FilterAndSortOptions {
  venue: string;
  timeBand: BoatRaceTimeBand;
  raceFilter: BoatRaceFilter;
  sigmaFilter: BoatRaceSigmaFilter;
  raceSort: BoatRaceSort;
  hideFinished: boolean;
}

export function filterAndSortBoatRaces<T extends BoatRaceScheduleItem>(
  races: readonly T[],
  options: FilterAndSortOptions,
): T[] {
  const { venue, timeBand, raceFilter, sigmaFilter, raceSort, hideFinished } = options;
  const venueNames = new Set(races.map((r) => r.venueName));
  const activeVenue = venue && venueNames.has(venue) ? venue : "";

  return races
    .filter((race) => {
      if (activeVenue && race.venueName !== activeVenue) return false;
      if (timeBand !== "all" && getTimeBand(race.cutoff) !== timeBand) return false;
      if (sigmaFilter !== "all") {
        if (sigmaFilter === "missing") {
          if (race.research?.sigmaClass !== null) return false;
        } else if (race.research?.sigmaClass !== sigmaFilter) {
          return false;
        }
      }
      if (raceFilter === "predicted" && race.tickets.length === 0) return false;
      else if (raceFilter === "results" && !race.top3?.length && race.state !== "void") return false;
      else if (raceFilter === "waiting" && race.state !== "pending") return false;
      else if (raceFilter !== "all" && raceFilter !== "predicted" && raceFilter !== "results" && raceFilter !== "waiting" && race.state !== raceFilter) {
        return false;
      }
      if (hideFinished && raceFilter !== "results" && raceFilter !== "settled" && isFinishedRace(race)) {
        return false;
      }
      return true;
    })
    .sort((a, b) => {
      const time = compareCutoffAsc(a.cutoff, b.cutoff);
      if (raceSort === "sigma") {
        const sa = a.research?.sigma ?? null;
        const sb = b.research?.sigma ?? null;
        const sigmaOrder =
          sa === null || sb === null ? Number(sa === null) - Number(sb === null) : sa - sb;
        return sigmaOrder || time || a.id.localeCompare(b.id);
      }
      if (raceSort === "venue") {
        return a.venueName.localeCompare(b.venueName, "ja") || a.number - b.number || a.id.localeCompare(b.id);
      }
      if (raceSort === "latest") {
        if (a.cutoff && b.cutoff) return -time || a.id.localeCompare(b.id);
        return time || a.id.localeCompare(b.id);
      }
      return time || a.id.localeCompare(b.id);
    });
}

export function groupBoatRacesByVenue<T extends BoatRaceScheduleItem>(
  races: readonly T[],
  sortOrder: BoatRaceSort = "time",
): VenueGroup<T>[] {
  const map = new Map<string, T[]>();
  for (const race of races) {
    const list = map.get(race.venueName);
    if (list) list.push(race);
    else map.set(race.venueName, [race]);
  }

  const groups: VenueGroup<T>[] = [...map.entries()].map(([venueName, items]) => {
    const sorted = [...items].sort((a, b) => {
      if (sortOrder === "latest") {
        const t = compareCutoffAsc(a.cutoff, b.cutoff);
        return (a.cutoff && b.cutoff ? -t : t) || b.number - a.number || a.id.localeCompare(b.id);
      }
      if (sortOrder === "sigma") {
        const sa = a.research?.sigma ?? null;
        const sb = b.research?.sigma ?? null;
        const sigmaOrder =
          sa === null || sb === null ? Number(sa === null) - Number(sb === null) : sa - sb;
        return sigmaOrder || a.number - b.number || a.id.localeCompare(b.id);
      }
      return a.number - b.number || compareCutoffAsc(a.cutoff, b.cutoff) || a.id.localeCompare(b.id);
    });
    let firstCutoff: string | null = null;
    let lastCutoff: string | null = null;
    let frozenCount = 0;
    let settledCount = 0;
    for (const r of sorted) {
      if (r.tickets.length > 0) frozenCount += 1;
      if (r.net !== null) settledCount += 1;
      if (r.cutoff) {
        if (!firstCutoff || r.cutoff < firstCutoff) firstCutoff = r.cutoff;
        if (!lastCutoff || r.cutoff > lastCutoff) lastCutoff = r.cutoff;
      }
    }
    return { venueName, races: sorted, frozenCount, settledCount, firstCutoff, lastCutoff };
  });

  return groups.sort((a, b) => {
    if (sortOrder === "venue") return a.venueName.localeCompare(b.venueName, "ja");
    if (sortOrder === "latest") {
      if (a.lastCutoff && b.lastCutoff) return -a.lastCutoff.localeCompare(b.lastCutoff) || a.venueName.localeCompare(b.venueName, "ja");
      return compareCutoffAsc(a.lastCutoff, b.lastCutoff) || a.venueName.localeCompare(b.venueName, "ja");
    }
    return compareCutoffAsc(a.firstCutoff, b.firstCutoff) || a.venueName.localeCompare(b.venueName, "ja");
  });
}

export function groupBoatRacesByHour<T extends BoatRaceScheduleItem>(
  races: readonly T[],
  sortOrder: BoatRaceSort = "time",
): HourGroup<T>[] {
  const map = new Map<string, { hour: number | null; races: T[] }>();
  for (const race of races) {
    const hm = getJstHourMinute(race.cutoff);
    const key = hm ? String(hm.hour).padStart(2, "0") : "unknown";
    const existing = map.get(key);
    if (existing) existing.races.push(race);
    else map.set(key, { hour: hm ? hm.hour : null, races: [race] });
  }

  const groups: HourGroup<T>[] = [...map.entries()].map(([key, bucket]) => {
    const sorted = [...bucket.races].sort((a, b) => {
      if (sortOrder === "venue") {
        return a.venueName.localeCompare(b.venueName, "ja") || a.number - b.number || a.id.localeCompare(b.id);
      }
      if (sortOrder === "sigma") {
        const sa = a.research?.sigma ?? null;
        const sb = b.research?.sigma ?? null;
        const sigmaOrder =
          sa === null || sb === null ? Number(sa === null) - Number(sb === null) : sa - sb;
        return sigmaOrder || compareCutoffAsc(a.cutoff, b.cutoff) || a.id.localeCompare(b.id);
      }
      const time = compareCutoffAsc(a.cutoff, b.cutoff);
      if (sortOrder === "latest" && a.cutoff && b.cutoff) {
        return -time || a.venueName.localeCompare(b.venueName, "ja") || a.id.localeCompare(b.id);
      }
      return time || a.venueName.localeCompare(b.venueName, "ja") || a.number - b.number || a.id.localeCompare(b.id);
    });
    const label = bucket.hour !== null ? `${String(bucket.hour).padStart(2, "0")}時台` : "時刻未取得";
    return {
      key,
      label,
      hour: bucket.hour,
      races: sorted,
      frozenCount: sorted.filter((r) => r.tickets.length > 0).length,
      settledCount: sorted.filter((r) => r.net !== null).length,
    };
  });

  return groups.sort((a, b) => {
    if (a.hour === null && b.hour === null) return 0;
    if (a.hour === null) return 1;
    if (b.hour === null) return -1;
    return sortOrder === "latest" ? b.hour - a.hour : a.hour - b.hour;
  });
}
