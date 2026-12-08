// 選手固有の能力・戦術特性の厳格オンライン構築器（date < D の確定レースのみ使用）。
// 経験ベイズ縮小により少数出走選手の過学習を防止する。
import type { RacerOnlineSnapshot, RichBoatRace } from "./types";

interface RacerAcc {
  starts: number;
  stDiffSum: number;
  stCnt: number;
  inWin: number;
  inCnt: number;
  midWin: number;
  midCnt: number;
  outTop3: number;
  outCnt: number;
  attackWins: number;
  makuriWins: number; // 2-4コース勝利時に1コースが3着外（内潰れ）
}

function racerKey(entry: { racerId: string | null; name: string }): string {
  return entry.racerId?.trim() || entry.name.replace(/\s+/g, "");
}

export class RacerOnlineProfiler {
  private readonly stats = new Map<string, RacerAcc>();

  /** 現在までに蓄積された（date < D の）実績のみから1レース6艇分のスナップショットを返す。 */
  snapshotForRace(race: Pick<RichBoatRace, "entries">): RacerOnlineSnapshot[] {
    return race.entries.map((entry) => {
      const key = racerKey(entry);
      const acc = key ? this.stats.get(key) : undefined;
      if (!acc) {
        return {
          relStBias: 0,
          inWinSkill: 0,
          midWinSkill: 0,
          outTop3Skill: 0,
          makuriTendency: 0,
          starts: 0,
        };
      }
      const relStBias = acc.stCnt > 0 ? acc.stDiffSum / (acc.stCnt + 10) : 0;
      const inWinSkill = acc.inCnt > 0 ? (acc.inWin + 8 * 0.55) / (acc.inCnt + 8) - 0.55 : 0;
      const midWinSkill = acc.midCnt > 0 ? (acc.midWin + 10 * 0.13) / (acc.midCnt + 10) - 0.13 : 0;
      const outTop3Skill = acc.outCnt > 0 ? (acc.outTop3 + 10 * 0.35) / (acc.outCnt + 10) - 0.35 : 0;
      const makuriTendency =
        acc.attackWins > 0 ? (acc.makuriWins + 5 * 0.45) / (acc.attackWins + 5) - 0.45 : 0;
      return {
        relStBias,
        inWinSkill,
        midWinSkill,
        outTop3Skill,
        makuriTendency,
        starts: acc.starts,
      };
    });
  }

  /** 確定した過去レースを1件取り込む（必ず評価対象日より前のレースのみ渡すこと）。 */
  ingestCompletedRace(race: RichBoatRace): void {
    const out = race.outcome;
    if (!out) return;
    const [b1, b2, b3] = out.order;

    const validSts = out.actualSts.filter((s): s is number => s !== null && Number.isFinite(s));
    const meanSt = validSts.length === 6 ? validSts.reduce((a, b) => a + b, 0) / 6 : null;

    // 1コース艇を特定（まくりvs差し判定用）
    let c1Boat = 1;
    for (let i = 0; i < 6; i++) {
      if (out.actualCourses[i] === 1) {
        c1Boat = i + 1;
        break;
      }
    }

    for (let i = 0; i < 6; i++) {
      const entry = race.entries[i];
      const key = racerKey(entry);
      if (!key) continue;
      let acc = this.stats.get(key);
      if (!acc) {
        acc = {
          starts: 0,
          stDiffSum: 0,
          stCnt: 0,
          inWin: 0,
          inCnt: 0,
          midWin: 0,
          midCnt: 0,
          outTop3: 0,
          outCnt: 0,
          attackWins: 0,
          makuriWins: 0,
        };
        this.stats.set(key, acc);
      }
      acc.starts++;
      const boat = i + 1;
      const course = out.actualCourses[i] ?? boat;
      const st = out.actualSts[i];
      if (meanSt !== null && st !== null && Number.isFinite(st)) {
        acc.stDiffSum += st - meanSt;
        acc.stCnt++;
      }
      if (course === 1) {
        acc.inCnt++;
        if (b1 === boat) acc.inWin++;
      } else if (course === 2 || course === 3) {
        acc.midCnt++;
        if (b1 === boat) acc.midWin++;
      } else {
        acc.outCnt++;
        if (b1 === boat || b2 === boat || b3 === boat) acc.outTop3++;
      }
      if (b1 === boat && course >= 2 && course <= 4) {
        acc.attackWins++;
        const c1InTop3 = b2 === c1Boat || b3 === c1Boat;
        if (!c1InTop3) acc.makuriWins++;
      }
    }
  }
}
