import { classifySigma, gradeFeatures } from "./boatrace-b11";
import type { BoatRecord, BoatWeather } from "./boatrace";

export const TICKETS = { exacta: "2連単", trifecta: "3連単", trio: "3連複" } as const;
export type TicketKind = keyof typeof TICKETS;
export const GROUPS = {
  venue: "競艇場", grade: "開催グレード", meeting: "場 × グレード",
  weather: "天気", wind: "風速", wave: "波高", sigma: "級別の標準偏差", exhibition: "展示タイムの標準偏差", date: "開催日",
} as const;
export type Group = keyof typeof GROUPS;
export const RESEARCH_FILTERS = ["venue", "grade", "weather", "wind", "wave", "sigma", "exhibition"] as const;
export type ResearchFilter = typeof RESEARCH_FILTERS[number];
export const RESEARCH_SORTS = { cutoff: "締切の新しい順", venue: "競艇場順", wind: "風速の強い順", wave: "波高の高い順", sigma: "級別のばらつきが大きい順", exhibition: "展示タイムのばらつきが大きい順" } as const;
export type ResearchSort = keyof typeof RESEARCH_SORTS;
export const RESEARCH_VERSION = "boatrace-conditions-v1";
export const RESEARCH_DAY_MS = 86_400_000;
export const RESEARCH_PAGE_SIZE = 20;
export const MAX_RESEARCH_PAYOUT_CHECKS = 12;
interface Forecast {
  raceId: string;
  frozenAt: string;
  cutoff: string;
  inputs: { gradePoints: (number | null)[]; timeStd?: number | null };
  predictions: Record<string, { version: string; tickets: string[] } | undefined>;
}
export interface ResearchDay {
  date: string;
  records: BoatRecord[];
  shadowPredictions: Forecast[];
  grades: Record<string, string>;
  observations: { raceId: string; at: string; weather?: BoatWeather }[];
}

const before = (at: string | undefined, cutoff: number) => Date.parse(at ?? "") < cutoff;

export function researchRaces(days: ResearchDay[]) {
  return days.flatMap(day => {
    const forecasts = new Map(day.shadowPredictions.map(forecast => [forecast.raceId, forecast]));
    const latest = new Map<string, ResearchDay["observations"][number]>();
    const cutoffs = new Map(day.records.map(race => [race.id,
      Math.min(Date.parse(race.cutoff ?? ""), Date.parse(race.freeze?.cutoff ?? race.cutoff ?? ""))]));
    for (const row of day.observations) {
      const previous = latest.get(row.raceId);
      if (row.weather && before(row.at, cutoffs.get(row.raceId) ?? NaN) &&
          (!previous || before(previous.at, Date.parse(row.at)))) latest.set(row.raceId, row);
    }
    return day.records.map(race => {
      const cutoff = cutoffs.get(race.id)!;
      const forecast = forecasts.get(race.id);
      const frozen = forecast && before(forecast.frozenAt, Math.min(cutoff, Date.parse(forecast.cutoff))) ? forecast : undefined;
      const weather = latest.get(race.id)?.weather
        ?? (before(race.exhibition?.evidence?.fetchedAt, cutoff) ? race.exhibition?.weather : undefined);
      const grade = day.grades[race.venue] ?? "未取得";
      const scale = ["", "B2", "B1", "A2", "A1"];
      const grades = frozen?.inputs?.gradePoints?.map(point => scale[point ?? 0]);
      const features = gradeFeatures(grades ?? (before(race.program?.fetchedAt, cutoff)
        ? race.entries.map(entry => entry.grade_original) : []));
      const sigma = classifySigma(features);
      const t = frozen?.inputs?.timeStd, wind = weather?.windSpeedM, wave = weather?.waveCm;
      const groups: Record<Group, string> = {
        venue: race.venueName, grade, meeting: race.venueName + " " + grade, date: race.date,
        weather: weather?.weather || "未取得",
        wind: wind == null ? "未取得" : wind < 2 ? "0〜1m" : wind < 4 ? "2〜3m" : wind < 6 ? "4〜5m" : "6m以上",
        wave: wave == null ? "未取得" : wave < 2 ? "0〜1cm" : wave < 4 ? "2〜3cm" : "4cm以上",
        sigma: sigma === "small" ? "小（≦0.5）" : sigma === "normal" ? "中（0.5超・1未満）" : sigma === "large" ? "大（≧1）" : "未取得",
        exhibition: t == null ? "未取得" : t < .05 ? "0.05秒未満" : t < .1 ? "0.05〜0.10秒未満" : "0.10秒以上",
      };
      const predictions = Object.fromEntries(Object.entries(frozen?.predictions ?? {}).flatMap(([name, prediction]) =>
        prediction && Array.isArray(prediction.tickets) ? [[name, { version: prediction.version, tickets: prediction.tickets }]] : []));
      const result = race.result && { status: race.result.status, payouts: race.result.payouts, researchPayouts: race.result.researchPayouts,
        refundBoats: race.result.refundBoats, special: race.result.special };
      return { id: race.id, number: race.number, cutoff: race.cutoff, groups, frozenAt: frozen?.frozenAt,
        metrics: { wind: wind ?? null, wave: wave ?? null, sigma: features.sigma, exhibition: t ?? null },
        predictions, result };
    });
  });
}

function project(key: string, kind: TicketKind) {
  const boats = key.split("-");
  if (kind === "exacta") return boats.slice(0, 2).join("-");
  if (kind === "trio") return boats.sort().join("-");
  return key;
}

function ticketsFor(items: string[], kind: TicketKind, limit: number) {
  return [...new Set(items.filter(key => /^[1-6]-[1-6]-[1-6]$/.test(key) && new Set(key.split("-")).size === 3)
    .slice(0, limit).map(key => project(key, kind)))];
}

type ResearchRace = ReturnType<typeof researchRaces>[number];
export type StudioDay = { date: string; races: ResearchRace[] };

function comparableRace(race: ResearchRace, models: string[], limit: number) {
  return models.length > 0 && models.every(name => {
    const prediction = Object.hasOwn(race.predictions, name) ? race.predictions[name] : undefined;
    return prediction && ticketsFor(prediction.tickets, "trifecta", limit).length > 0;
  });
}

export function compareResearch(races: ResearchRace[], models: string[], kinds: TicketKind[], limit: number, group?: Group) {
  const groups = new Map<string, typeof races>();
  groups.set("合計", races);
  if (group) for (const race of races) {
    const label = race.groups[group];
    const bucket = groups.get(label) ?? [];
    if (!groups.has(label)) groups.set(label, bucket);
    bucket.push(race);
  }
  return [...groups].flatMap(([label, pool]) => {
    const comparable = pool.filter(race => comparableRace(race, models, limit));
    return models.flatMap(model => kinds.map(kind => {
      let count = 0, hits = 0, stake = 0, pricedStake = 0, returned = 0, priced = 0;
      let pending = 0, excluded = 0, refunded = 0, missing = 0, maxReturn = 0, maxStake = 0;
      const versions = new Set<string>();
      for (const race of comparable) {
        const prediction = race.predictions[model]!;
        versions.add(prediction.version);
        const result = race.result;
        if (!result) { pending++; continue; }
        if (result.status === "void" || result.special) { excluded++; continue; }
        const official = kind === "trifecta" ? result.payouts : result.researchPayouts?.[kind];
        const winningKeys = Object.keys(result.payouts);
        if (!winningKeys.length) { excluded++; continue; }
        const winners = new Set(official ? Object.keys(official) : winningKeys.map(key => project(key, kind)));
        const keys = ticketsFor(prediction.tickets, kind, limit);
        const active = keys.filter(key => key.split("-").every(boat => !result.refundBoats.includes(Number(boat))));
        const cost = keys.length * 100;
        if (active.length) {
          count++;
          if (active.some(key => winners.has(key))) hits++;
        } else refunded++;
        stake += cost;
        if (!official && active.length) { missing++; continue; }
        const amount = (keys.length - active.length) * 100 + active.reduce((sum, key) => sum + (official?.[key] ?? 0), 0);
        priced++;
        pricedStake += cost;
        returned += amount;
        if (amount > maxReturn) { maxReturn = amount; maxStake = cost; }
      }
      const roi = pricedStake && missing === 0 ? returned / pricedStake : null;
      return { label, model, versions: [...versions].sort(), kind, candidates: pool.length, comparable: comparable.length,
        count, hits, priced, missing, pending, excluded, refunded, stake, returned: missing || !stake ? null : returned,
        net: missing || !stake ? null : returned - stake, roi, hitRate: count ? hits / count : null,
        trimmedRoi: roi !== null && pricedStake > maxStake ? (returned - maxReturn) / (pricedStake - maxStake) : null };
    }));
  });
}

export function researchDates(from: string, to: string) {
  const parse = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(value) : NaN;
  const start = parse(from), end = parse(to);
  const date = (time: number) => new Date(time).toISOString().slice(0, 10);
  if (!Number.isFinite(start) || !Number.isFinite(end) || date(start) !== from || date(end) !== to ||
    end < start || end - start >= 31 * RESEARCH_DAY_MS) throw new Error("開催日は実在する日付で、期間は31日以内で指定してください。");
  return Array.from({ length: (end - start) / RESEARCH_DAY_MS + 1 }, (_, i) => date(start + i * RESEARCH_DAY_MS));
}

export interface ResearchQuery {
  models: string[];
  kinds: TicketKind[];
  limit: 1 | 2;
  group: Group;
  filters: Partial<Record<ResearchFilter, string>>;
  contrast?: ResearchFilter;
  search: string;
  sort: ResearchSort;
  offset: number;
}

export function parseResearchRequest(input: unknown): ResearchQuery & {
  version: typeof RESEARCH_VERSION; from: string; to: string; verifyPayouts: string[];
} {
  const record = (value: unknown): Record<string, unknown> => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("研究条件の形式が不正です。");
    return value as Record<string, unknown>;
  };
  const body = record(input);
  const fields = ["version", "from", "to", "models", "kinds", "limit", "group", "filters", "contrast", "search", "sort", "offset", "verifyPayouts"];
  if (Object.keys(body).some(key => !fields.includes(key))) throw new Error("未対応の研究条件が指定されています。");
  const { version, from, to, models, kinds, limit, group, filters = {}, contrast, search = "", sort = "cutoff", offset = 0,
    verifyPayouts = [] } = body;
  if (version !== RESEARCH_VERSION || typeof from !== "string" || typeof to !== "string") throw new Error("研究APIの版と開催期間を指定してください。");
  researchDates(from, to);
  if (!Array.isArray(models) || models.length < 1 || models.length > 24 ||
    models.some(value => typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(value)) ||
    !Array.isArray(kinds) || kinds.length < 1 || kinds.length > 3 || kinds.some(value => typeof value !== "string" || !Object.hasOwn(TICKETS, value)) ||
    (limit !== 1 && limit !== 2) || typeof group !== "string" || !Object.hasOwn(GROUPS, group) ||
    typeof search !== "string" || search.length > 80 || typeof sort !== "string" || !Object.hasOwn(RESEARCH_SORTS, sort) ||
    typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) throw new Error("モデル、券種、内訳または検索条件が不正です。");
  const entries = Object.entries(record(filters));
  if (entries.some(([key, value]) => !RESEARCH_FILTERS.includes(key as ResearchFilter) || typeof value !== "string" || !value || value.length > 80) ||
    (contrast !== undefined && !entries.some(([key]) => key === contrast))) throw new Error("絞り込み条件または比較軸が不正です。");
  if (!Array.isArray(verifyPayouts) || verifyPayouts.length > MAX_RESEARCH_PAYOUT_CHECKS || verifyPayouts.some(value =>
    typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}-(?:0[1-9]|1\d|2[0-4])-(?:[1-9]|1[0-2])$/.test(value)))
    throw new Error(`公式払戻を照合するレースIDは${MAX_RESEARCH_PAYOUT_CHECKS}件まで指定できます。`);
  return { version, from, to, models: [...new Set<string>(models)], kinds: [...new Set(kinds as TicketKind[])], limit,
    group: group as Group, filters: Object.fromEntries(entries), contrast: contrast as ResearchFilter | undefined,
    search: search.trim(), sort: sort as ResearchSort, offset, verifyPayouts: [...new Set<string>(verifyPayouts)] };
}

export function evaluateResearch(races: ResearchRace[], query: ResearchQuery) {
  const { models, kinds, limit, group, filters, contrast, search, sort, offset } = query;
  const availableModels = [...new Set(races.flatMap(race => Object.keys(race.predictions)))].sort();
  const options = Object.fromEntries(RESEARCH_FILTERS.map(key => [key, [...new Set(races.map(race => race.groups[key]))].sort()]));
  const terms = search.normalize("NFKC").toLowerCase().trim().split(/\s+/).filter(Boolean);
  const base = races.filter(race => {
    const searchable = `${race.id} ${race.number}R ${Object.values(race.groups).join(" ")}`.normalize("NFKC").toLowerCase();
    return terms.every(term => searchable.includes(term)) && RESEARCH_FILTERS.every(key =>
      key === contrast || !filters[key] || race.groups[key] === filters[key]);
  });
  const selected = contrast ? base.filter(race => race.groups[contrast] === filters[contrast]) : base;
  const reference = contrast ? base.filter(race => race.groups[contrast] !== filters[contrast] && race.groups[contrast] !== "未取得") : [];
  const rows = compareResearch(selected, models, kinds, limit, group);
  const referenceRows = contrast ? compareResearch(reference, models, kinds, limit) : [];
  const delta = (a: number | null, b: number | null) => a === null || b === null ? null : a - b;
  const contrasts = referenceRows.map((other, index) => ({ selected: rows[index], reference: other,
    hitRateDelta: delta(rows[index].hitRate, other.hitRate), roiDelta: delta(rows[index].roi, other.roi) }));
  const payoutRaceIds = [...selected, ...reference].filter(race => comparableRace(race, models, limit) &&
    race.result?.status === "official" && !race.result.special && Object.keys(race.result.payouts).length > 0 &&
    kinds.some(kind => kind !== "trifecta" && !race.result?.researchPayouts?.[kind])).map(race => race.id);
  const ordered = [...selected].sort((a, b) => {
    const time = (race: ResearchRace) => Date.parse(race.cutoff ?? "") || 0;
    const byCutoff = (time(b) - time(a)) || a.id.localeCompare(b.id);
    if (sort === "cutoff") return byCutoff;
    if (sort === "venue") return a.groups.venue.localeCompare(b.groups.venue, "ja") || byCutoff;
    return ((b.metrics[sort] ?? -1) - (a.metrics[sort] ?? -1)) || byCutoff;
  });
  return { availableModels, unavailableModels: models.filter(model => !availableModels.includes(model)), options,
    loaded: races.length, candidates: selected.length, referenceCandidates: reference.length,
    rows, contrasts, payoutRaceIds, nextOffset: offset + RESEARCH_PAGE_SIZE < ordered.length ? offset + RESEARCH_PAGE_SIZE : null,
    races: ordered.slice(offset, offset + RESEARCH_PAGE_SIZE).map(race => ({ id: race.id, number: race.number, cutoff: race.cutoff,
      groups: race.groups, metrics: race.metrics, frozenAt: race.frozenAt ?? null, result: race.result?.status ?? null,
      comparable: comparableRace(race, models, limit) })) };
}
