import { expect, it } from "vitest";
import { dueTasks, doneKeys, hasFuture, taskKey, toRow, type Kind, type Slot } from "../scripts/boatrace-odds-recorder";
import type { BoatRace } from "../packages/shared/src/boatrace";
import { officialUrl, parseTrifectaFull, parseTrioFull } from "../workers/api/src/boatrace-official";

const date = "2026-12-30";
const cutoff = `${date}T15:23:00+09:00`;
const at = (seconds: number) => Date.parse(cutoff) + seconds * 1000;
const race: BoatRace = {
  id: `${date}-02-1`, date, venue: "02", venueName: "戸田", number: 1, cutoff, entries: [],
  program: { url: "", fetchedAt: "" },
};
const boats = [1, 2, 3, 4, 5, 6];
// 実ページと同じく、艇番の隣に選手名のヘッダーが並ぶ
const head = `<thead><tr>${boats.map((b) => `<th>${b}</th><th colspan="2">選手 ${b}</th>`).join("")}</tr></thead>`;
const blank = '<td class="is-disabled"> </td>';

function trioTable(missing = "") {
  const rows: string[] = [];
  for (let b = 2; b <= 5; b++) for (let c = b + 1; c <= 6; c++) rows.push(boats.map((a) => {
    const first = c === b + 1;
    if (a >= b) return blank.repeat(first ? 3 : 2);
    const key = `${a}-${b}-${c}`;
    return `${first ? `<td rowspan="${6 - b}">${b}</td>` : ""}<td>${c}</td><td class="oddsPoint">${key === missing ? "欠場" : `${a}${b}${c}.5`}</td>`;
  }).join(""));
  return `<table>${head}<tbody>${rows.map((r) => `<tr>${r}</tr>`).join("")}</tbody></table>`;
}
function trifectaTable() {
  const columns = boats.map((a) => boats.filter((b) => b !== a).flatMap((b) => boats.filter((c) => c !== a && c !== b)
    .map((c, i) => `${i ? "" : `<td rowspan="4">${b}</td>`}<td>${c}</td><td class="oddsPoint">${a}${b}${c}</td>`)));
  return `<table>${head}<tbody>${columns[0].map((_, i) => `<tr>${columns.map((col) => col[i]).join("")}</tr>`).join("")}</tbody></table>`;
}
const page = (seconds: number, state: "open" | "closed", kind: Kind = "trio", close = "15:23") => ({
  html: `${state === "open" ? '<p class="tab4_refreshText">オッズ更新時間 15:17</p>' : '<p class="tab4_time">締切時オッズ</p>'}
    <table><tr><td>締切予定時刻</td><td>${close}</td></tr></table>${kind === "trio" ? trioTable() : trifectaTable()}`,
  evidence: { url: officialUrl(kind === "trio" ? "odds3f" : "odds3t", date, "02", 1), fetchedAt: new Date(at(seconds)).toISOString() },
});
const task = (slot: Slot, kind: Kind = "trio") => ({ race, kind, slot });

it("選手名の列がある実ページの段組で、三連複20通り・三連単120通りを読む", () => {
  const trio = parseTrioFull(page(-60, "open"));
  expect(Object.keys(trio)).toHaveLength(20);
  expect(Object.entries(trio).every(([key, value]) => value === Number(key.replaceAll("-", "") + ".5"))).toBe(true);
  const trifecta = parseTrifectaFull(page(-60, "open", "trifecta"));
  expect(Object.keys(trifecta)).toHaveLength(120);
  expect(trifecta["6-5-4"]).toBe(654);
  const missing = parseTrioFull({ ...page(-60, "open"), html: trioTable("2-4-6") });
  expect(Object.keys(missing)).toHaveLength(19);
  expect(missing["2-4-6"]).toBeUndefined();
});

it("締切10・5・1.5分前と締切5分後から、各時点を一度だけ対象にする", () => {
  const slots = (seconds: number, done = new Set<string>()) => dueTasks([race], done, at(seconds)).map(({ kind, slot }) => `${slot}/${kind}`);
  expect(slots(-601)).toEqual([]);
  expect(slots(-600)).toEqual(["t10/trio", "t10/trifecta"]);
  expect(slots(-300)).toEqual(["t5/trio", "t5/trifecta"]);
  expect(slots(-90)).toEqual(["t1/trio", "t1/trifecta"]);
  expect(slots(0)).toEqual([]);
  expect(slots(300)).toEqual(["final/trio", "final/trifecta"]);
  expect(slots(-90, new Set([taskKey(race.id, "trio", "t1")]))).toEqual(["t1/trifecta"]);
  expect(hasFuture([race], new Set(), at(7199))).toBe(true);
  expect(hasFuture([race], new Set(), at(7200))).toBe(false);
});

it("締切が近いレースの締切前オッズを、締切時オッズより先に取る", () => {
  const later = { ...race, id: "later", cutoff: `${date}T15:31:00+09:00` };
  const closed = { ...race, id: "closed", cutoff: `${date}T15:00:00+09:00` };
  const order = dueTasks([closed, later, race], new Set(), at(-60)).map((t) => t.race.id);
  expect([...new Set(order)]).toEqual([race.id, "later", "closed"]);
});

it("発売中の値だけを締切前、締切時表示だけを確定として保存する", () => {
  expect(toRow(task("t5"), page(-240, "open"))).toMatchObject({ phase: "prerace", seconds_to_cutoff: 240, combos: 20, cutoff });
  expect(toRow(task("final"), page(400, "closed"))).toMatchObject({ phase: "final", updated_at: null, seconds_to_cutoff: -400 });
  expect(() => toRow(task("t1"), page(-30, "closed"))).toThrow("発売中");
  expect(() => toRow(task("t1"), page(0, "open"))).toThrow("締切を過ぎ");
  expect(() => toRow(task("final"), page(400, "open"))).toThrow("未掲載");
  expect(() => toRow(task("t5"), page(-240, "open", "trio", "15:40"))).toThrow("締切が後ろへ");
  expect(() => toRow(task("t5"), { ...page(-240, "open"), html: page(-240, "open").html.replaceAll("oddsPoint", "x") })).toThrow("読み取れません");
});

it("再開時は保存済みを飛ばし、途中で切れた行は無視する", () => {
  const row = JSON.stringify(toRow(task("t5"), page(-240, "open")));
  expect([...doneKeys(`${row}\n${row.slice(0, 50)}`)]).toEqual([taskKey(race.id, "trio", "t5")]);
});
