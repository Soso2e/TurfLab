// 競艇勝敗決定構造リバースエンジニアリング・並行検証用の型定義（研究専用・本番非干渉）。
// オッズ・人気は特徴量・モデル・選別ルールに一切使用しない。
import type { BoatRecord, Grade } from "../boatrace";

export interface RichBoatEntry {
  boat: number;
  racerId: string | null;
  name: string;
  grade: Grade | null;
  flyingCount: number | null;
  lateCount: number | null;
  avgSt: number | null;
  nationalWinRate: number | null;
  national2Rate: number | null;
  national3Rate: number | null;
  localWinRate: number | null;
  local2Rate: number | null;
  local3Rate: number | null;
  motor2Rate: number | null;
  motor3Rate: number | null;
  boat2Rate: number | null;
  boat3Rate: number | null;
}

export interface RichBoatExhibition {
  courses: number[]; // 艇1..6 -> 展示コース(1..6)
  sts: (number | null)[]; // 符号付き展示ST（Fは負）
  isF: boolean[];
  fDepth: number[];
  times: number[]; // 展示タイム（秒）
  tilts: number[]; // チルト角度（既定 -0.5）
  weights: (number | null)[]; // 体重（kg）
}

export interface RichBoatOutcome {
  /** 1着, 2着, 3着の艇番 (1..6) */
  order: [number, number, number];
  /** 的中3連単の100円あたり払戻金（評価専用・予測入力には一切渡さない） */
  payout: number;
  /** 本番コース (艇1..6 -> コース1..6)。前日以前確定分の選手履歴更新のみに使用 */
  actualCourses: (number | null)[];
  /** 本番ST (艇1..6 -> 秒)。前日以前確定分の選手履歴更新のみに使用 */
  actualSts: (number | null)[];
}

export interface RichBoatRace {
  id: string;
  date: string;
  venue: string;
  venueName: string;
  number: number;
  cutoff: string | null;
  /** racelist詳細（全国勝率・平均ST・モーター等）が6艇揃っているか */
  hasRichRacelist: boolean;
  entries: RichBoatEntry[];
  exhibition: RichBoatExhibition | null;
  /** 既存Hydroモデル比較用の BoatRecord 参照 */
  baseRecord: BoatRecord;
  /** 確定結果（予測関数には絶対に渡さない） */
  outcome: RichBoatOutcome | null;
}

export interface RacerOnlineSnapshot {
  /** 過去レース（date < D）におけるレース平均STとの差（負ほど速い） */
  relStBias: number;
  /** 1コース時の勝率偏差（経験ベイズ縮小済み） */
  inWinSkill: number;
  /** 2-3コース時の勝率偏差（経験ベイズ縮小済み） */
  midWinSkill: number;
  /** 4-6コース時の3連対率偏差（経験ベイズ縮小済み） */
  outTop3Skill: number;
  /** 2-4コース勝利時に1コースを残す（差し）傾向 vs 沈める（まくり）傾向 */
  makuriTendency: number;
  /** 過去出走数 */
  starts: number;
}

export interface CausalVenueStats {
  globalB1Rate: number;
  globalC34Rate: number;
  /** 場別イン強度（z化） */
  venueB1Diff: Record<string, number>;
  /** 場別センター/カドまくり強度（z化） */
  venueC34Diff: Record<string, number>;
  /** 場別イン勝率（縮小済み生率） */
  venueB1Rate: Record<string, number>;
}

export type TrifectaDistribution = Record<string, number>;

export interface ModelPrediction {
  distribution: TrifectaDistribution;
  top2HeadFixed: [string, string];
  top2Simple: [string, string];
  top2Prob: number;
  top1HeadProb: number;
  entropy: number;
}

export interface StrategyMetrics {
  name: string;
  evaluated: number;
  purchased: number;
  purchaseRate: number;
  hits: number;
  hitRate: number;
  hit1stRate: number;
  top5Rate: number;
  logLoss: number | null;
  ll1st: number | null;
  ll2nd: number | null;
  ll3rd: number | null;
  roi: number;
  roiCiLow: number;
  roiCiHigh: number;
  roiExMax: number;
  roiExTop5: number;
  netYen: number;
  maxDrawdownYen: number;
}

export const GRADE_POINTS: Record<Grade, number> = {
  B2: 1,
  B1: 2,
  A2: 3,
  A1: 4,
};

export function parseSignedSt(
  st: string | null | undefined,
  flying: boolean | null | undefined,
): { signed: number | null; isF: boolean; depth: number } {
  if (st === null || st === undefined) return { signed: null, isF: false, depth: 0 };
  const s = st.trim();
  if (!s || s === "-") return { signed: null, isF: false, depth: 0 };
  if (s.startsWith("L")) return { signed: null, isF: false, depth: 0 };
  if (s.startsWith("F")) {
    const val = Number(s.slice(1));
    if (!Number.isFinite(val)) return { signed: null, isF: true, depth: 0 };
    return { signed: -val, isF: true, depth: val };
  }
  const val = Number(s);
  if (!Number.isFinite(val)) return { signed: null, isF: false, depth: 0 };
  const isF = flying === true;
  return { signed: isF ? -val : val, isF, depth: isF ? val : 0 };
}

export function zscore(arr: readonly number[]): number[] {
  const n = arr.length;
  if (n === 0) return [];
  let sum = 0;
  for (let i = 0; i < n; i++) sum += arr[i];
  const mean = sum / n;
  let sq = 0;
  for (let i = 0; i < n; i++) {
    const d = arr[i] - mean;
    sq += d * d;
  }
  const std = Math.sqrt(sq / n);
  if (std < 1e-9) return new Array<number>(n).fill(0);
  return arr.map((v) => (v - mean) / std);
}
