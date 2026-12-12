import { classifySigma, gradeFeatures } from "./boatrace-b11";
import type { BoatRecord, BoatWeather } from "./boatrace";

export const TICKETS = { exacta: "2連単", trifecta: "3連単", trio: "3連複" } as const;
export type TicketKind = keyof typeof TICKETS;
export const GROUPS = {
  venue: "競艇場", grade: "開催グレード", meeting: "場 × グレード",
  weather: "天気", wind: "風速", wave: "波高", sigma: "級別の標準偏差", exhibition: "展示タイムの標準偏差", date: "開催日",
} as const;
export type Group = keyof typeof GROUPS;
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
      const grades = frozen?.inputs.gradePoints?.map(point => scale[point ?? 0]);
      const sigma = classifySigma(gradeFeatures(grades ?? race.entries.map(entry => entry.grade_original)));
      const t = frozen?.inputs.timeStd, wind = weather?.windSpeedM, wave = weather?.waveCm;
      const groups: Record<Group, string> = {
        venue: race.venueName, grade, meeting: race.venueName + " " + grade, date: race.date,
        weather: weather?.weather || "未取得",
        wind: wind == null ? "未取得" : wind < 2 ? "0〜1m" : wind < 4 ? "2〜3m" : wind < 6 ? "4〜5m" : "6m以上",
        wave: wave == null ? "未取得" : wave < 2 ? "0〜1cm" : wave < 4 ? "2〜3cm" : "4cm以上",
        sigma: sigma === "small" ? "小（≦0.5）" : sigma === "normal" ? "中（0.5超・1未満）" : sigma === "large" ? "大（≧1）" : "未取得",
        exhibition: t == null ? "未取得" : t < .05 ? "0.05秒未満" : t < .1 ? "0.05〜0.10秒未満" : "0.10秒以上",
      };
      return { id: race.id, groups, predictions: frozen?.predictions ?? {}, result: race.result };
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

export function compareResearch(races: ReturnType<typeof researchRaces>, models: string[], kinds: TicketKind[], limit: number, group: Group) {
  const groups = new Map<string, typeof races>();
  groups.set("合計", races);
  for (const race of races) {
    const label = race.groups[group];
    const bucket = groups.get(label) ?? [];
    if (!groups.has(label)) groups.set(label, bucket);
    bucket.push(race);
  }
  return [...groups].flatMap(([label, pool]) => {
    const comparable = pool.filter(race => models.every(name => {
      const prediction = race.predictions[name];
      return prediction && ticketsFor(prediction.tickets, "trifecta", limit).length > 0;
    }));
    return models.flatMap(model => kinds.map(kind => {
      let count = 0, hits = 0, stake = 0, pricedStake = 0, returned = 0, priced = 0;
      let pending = 0, excluded = 0, missing = 0, maxReturn = 0, maxStake = 0;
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
        const winners = new Set(winningKeys.map(key => project(key, kind)));
        const keys = ticketsFor(prediction.tickets, kind, limit);
        const active = keys.filter(key => key.split("-").every(boat => !result.refundBoats.includes(Number(boat))));
        const cost = keys.length * 100;
        if (active.length) {
          count++;
          if (active.some(key => winners.has(key))) hits++;
        }
        stake += cost;
        if (!official) { missing++; continue; }
        const amount = (keys.length - active.length) * 100 + active.reduce((sum, key) => sum + (official[key] ?? 0), 0);
        priced++;
        pricedStake += cost;
        returned += amount;
        if (amount > maxReturn) { maxReturn = amount; maxStake = cost; }
      }
      const roi = pricedStake && missing === 0 ? returned / pricedStake : null;
      return { label, model, versions: [...versions], kind, candidates: pool.length, comparable: comparable.length,
        count, hits, priced, missing, pending, excluded, stake, roi, hitRate: count ? hits / count : null,
        trimmedRoi: roi !== null && pricedStake > maxStake ? (returned - maxReturn) / (pricedStake - maxStake) : null };
    }));
  });
}
