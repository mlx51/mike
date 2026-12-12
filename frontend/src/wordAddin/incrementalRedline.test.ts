import { describe, expect, it } from "vitest";
import wordEditCases from "../../../packages/contracts/fixtures/word-edit-rows.json";
import { createRedlineStreamProjector, projectRedlineStream } from "../../../word-addin/src/taskpane/lib/redline";
import { createMessageEditStateSelector } from "../../../word-addin/src/taskpane/lib/messageEditState";

const edit = { type: "edit_data", kind: "edit", deleted_text: "old", inserted_text: "new" };
describe("incremental Word redline projection", () => {
  it.each(wordEditCases)("matches saved ordinals for $name", ({ text, edits, warning }) => {
    const parser = createRedlineStreamProjector();
    for (const char of text) parser.append(char);
    const rows = parser.projection.edits;
    expect(rows.filter(row => row.sealed).map(row => [row.blockIndex, row.original])).toEqual(edits);
    expect(rows.some(row => !row.sealed)).toBe(warning);
    expect(projectRedlineStream(text)).toEqual(parser.projection);
  });
  it.each([
    `Before\n\n<EDITS>[${JSON.stringify(edit)}]</EDITS>\n\nAfter`,
    `<edits>[${JSON.stringify({ ...edit, inserted_text: 'quote " \\ brace }' })}, ${JSON.stringify({ ...edit, deleted_text: "other" })}]</edits>`,
    `<edits>[${JSON.stringify(edit)}, ${JSON.stringify(edit)}, {"broken":true}]</edits>`,
    `<edits>[1, false, ${JSON.stringify(edit)}]</edits>`,
    `İntro<EDITS>[${JSON.stringify(edit)}]</EDITS>More<edits>[${JSON.stringify(edit)}]</edits>Done`,
    "  Plain answer\n\n\n\nwith a <b> tag, a stray <e and <edit\n\n\n",
    `Lead\n\n\n<edits>[${JSON.stringify(edit)}]</edits>\n\n\n\nTrailing  prose\n\n\n\nmore\n`,
  ])("matches the complete parser at every byte boundary: %s", text => {
    const parser = createRedlineStreamProjector();
    for (let i = 0; i < text.length; i++) expect(parser.append(text[i])).toEqual(projectRedlineStream(text.slice(0, i + 1)));
  });
  it("keeps repeated targets in separate edit blocks, with stable ordinals and no raw JSON", () => {
    const heading = { type: "edit_data", kind: "edit", deleted_text: "old", formats: ["heading1"] };
    const text = `First<EDITS>[${JSON.stringify(heading)}]</EDITS>Second<edits>[${JSON.stringify(edit)}]</edits>`;
    const parser = createRedlineStreamProjector();
    for (const char of text) parser.append(char);
    expect(parser.projection.edits.map(row => [row.blockIndex, row.original])).toEqual([[0, "old"], [1, "old"]]);
    expect(parser.projection.visibleProse).toBe("First\n\nSecond");
    expect(parser.projection.segments.map(segment => segment.kind)).toEqual(["prose", "edit", "prose", "edit"]);
  });
  it("scans growing incomplete JSON once and retains the previous immutable snapshot", () => {
    for (const n of [100, 200, 400]) {
      const parser = createRedlineStreamProjector();
      const before = parser.append('<edits>[{"type":"edit_data","kind":"edit","deleted_text":"old","inserted_text":"');
      const initialScans = parser.scannedCharacters;
      for (let i = 0; i < n; i++) expect(parser.append("x")).toBe(before);
      expect(parser.scannedCharacters - initialScans).toBe(n);
      const after = parser.append('"},');
      expect(after.edits[0]?.sealed).toBe(true);
      expect(before.edits[0]?.sealed).toBe(false);
    }
  });
  it("examines streamed prose once and keeps the snapshot while nothing visible changes", () => {
    for (const [lead, n] of [["", 400], ["", 800], [`Intro <edits>[${JSON.stringify(edit)}]</edits>`, 400], [`Intro <edits>[${JSON.stringify(edit)}]</edits>`, 800]] as const) {
      const parser = createRedlineStreamProjector();
      parser.append(lead);
      const initial = parser.scannedCharacters;
      let text = lead;
      for (let i = 0; i < n; i++) {
        text += "word ";
        expect(parser.append("word ")).toEqual(projectRedlineStream(text));
        const visible = parser.projection;
        expect(parser.append("\n")).toBe(visible);
        text += "\n";
      }
      expect(parser.scannedCharacters - initial).toBe(n * 6);
    }
  });
});
describe("per-message edit state", () => {
  it("preserves completed message props when another message changes", () => {
    const select = createMessageEditStateSelector();
    const a = { status: "pending" as const }, b = { status: "receiving" as const };
    const first = select({ "a:edit-0": a, "b:edit-0": b });
    const next = select({ "a:edit-0": a, "b:edit-0": { status: "pending" } });
    expect(next.get("a")).toBe(first.get("a"));
    expect(next.get("b")).not.toBe(first.get("b"));
    expect(select({ "b:edit-0": b }).has("a")).toBe(false);
  });
});
