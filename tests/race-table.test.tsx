import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MARK_OPTIONS, pickerLayout } from "../apps/web/src/MarkPicker";
import { RaceTable } from "../apps/web/src/RaceTable";

describe("印の候補の並び", () => {
  it.each([664, 560, 844, 360])("高さ%ipxのどの行でも候補が画面内に重ならず並ぶ", (height) => {
    for (let y = 30; y <= height - 30; y += 7) {
      const { center, options } = pickerLayout(y, height);
      const all = [...options, center].sort((a, b) => a - b);
      expect(options).toHaveLength(MARK_OPTIONS.length);
      expect(all[0]).toBeGreaterThanOrEqual(6);
      expect(all.at(-1)! + 44).toBeLessThanOrEqual(height - 6 + 0.001);
      for (let i = 1; i < all.length; i++) expect(all[i] - all[i - 1]).toBeGreaterThanOrEqual(44);
    }
  });
  it("画面の中ほどでは押したボタンの上下に3つずつ出る", () => {
    const { center, options } = pickerLayout(332, 664);
    expect(center).toBe(310);
    expect(options.filter((top) => top < center)).toHaveLength(3);
  });
});

describe("出走表", () => {
  const entry = (no: number, extra = {}) => ({
    entry_id: `e${no}`, horse_id: `h${no}`, horse_number: no, status: "active", carried_weight_kg: 55,
    horse: { horse_name: `架空馬${no}` }, jockey: { jockey_name: "架空騎手" }, ...extra,
  });
  const html = (props = {}) => renderToStaticMarkup(
    <RaceTable
      api={async () => ({})} raceId="r" entries={[entry(2), entry(1, { status: "scratched" })]}
      evaluations={[]} aiRanks={new Map()} jockeyRates={new Map()} externalMarks={new Map()}
      horseMarks={{ 2: "◎" }} jockeyMarks={{}} onHorseMark={() => {}} onJockeyMark={() => {}}
      profiles={[]} onOpenRuns={() => {}} onOpenBook={() => {}} {...props}
    />,
  );
  it("馬番順に並べ、自分の印と取消を示す", () => {
    const out = html();
    expect(out.indexOf("架空馬1")).toBeLessThan(out.indexOf("架空馬2"));
    expect(out).toContain("lane-m1");
    expect(out).toContain("is-out");
  });
  it("勝率と近走がないときは0ではなく—で示す", () => {
    const out = html();
    expect(out).not.toContain("0.0%");
    expect(out).toContain("<b>—</b>");
  });
  it("公開済みの勝率を小数1桁で示す", () => {
    expect(html({ evaluations: [{ entry_id: "e2", win_probability: 0.2412 }] })).toContain("24.1%");
  });
});
