/**
 * 競艇: 過去レースの「締切時オッズ」（三連単120通り）を公式ページから少しずつ取得する。研究用の読み取りだけ。
 * 締切時の値なので、締切前に見えていたオッズとは一致しない。
 *
 * tsx scripts/boatrace-closing-odds-backfill.ts --races <対象レースのJSON> --out <保存先.ndjson> --limit <件数>
 * JSON: [{ "date": "2026-01-01", "venue": "02", "race": 1 }, ...]（この順に取得し、保存済みは飛ばす）
 */
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { BoatOfficialSource, officialUrl } from "../workers/api/src/boatrace-official";
import { doneKeys, taskKey, toRow } from "./boatrace-odds-recorder";

async function main() {
  const { values } = parseArgs({ options: { races: { type: "string" }, out: { type: "string" }, limit: { type: "string" } } });
  const limit = Number(values.limit);
  if (!values.races || !values.out || !Number.isInteger(limit) || limit < 1) throw new Error("--races・--out・--limit を指定してください");
  const list = JSON.parse(await readFile(values.races, "utf8")) as { date: string; venue: string; race: number }[];
  await mkdir(path.dirname(values.out), { recursive: true });
  const saved = await readFile(values.out, "utf8").catch(() => "");
  if (saved && !saved.endsWith("\n")) await appendFile(values.out, "\n");
  const done = doneKeys(saved);
  // 過去ページは応答に10秒ほどかかるため、既定より長く待つ。同時接続は1本だけ
  const source = new BoatOfficialSource((input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(45_000) }), 1500);
  let requests = 0;
  let failedInRow = 0;
  for (const { date, venue, race } of list) {
    if (requests >= limit) break;
    const id = `${date}-${venue}-${race}`;
    if (done.has(taskKey(id, "trifecta", "final"))) continue;
    requests++;
    const target = { id, date, venue, venueName: "", number: race, cutoff: null, entries: [], program: { url: "", fetchedAt: "" } };
    try {
      const row = toRow({ race: target, kind: "trifecta", slot: "final" }, await source.page(officialUrl("odds3t", date, venue, race)));
      await appendFile(values.out, JSON.stringify(row) + "\n");
      failedInRow = 0;
    } catch (error) {
      console.log(id, String(error));
      if (++failedInRow >= 5) throw new Error("連続で失敗したため中止します", { cause: error });
    }
    if (requests % 25 === 0) console.log(new Date().toISOString(), requests);
  }
  console.log("done", requests);
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
