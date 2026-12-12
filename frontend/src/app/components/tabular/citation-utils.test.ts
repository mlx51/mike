import { describe, expect, it } from "vitest";
import { preprocessCitations, resolveCitedCell } from "./citation-utils";

describe("preprocessCitations", () => {
    it("parses a source-aware page citation", () => {
        const result = preprocessCitations(
            "Value [[document:doc-2||page:4||quote:Exact language]]",
        );

        expect(result.processed).toBe("Value §0§");
        expect(result.citations).toEqual([
            {
                documentId: "doc-2",
                page: 4,
                quote: "Exact language",
            },
        ]);
    });

    it("parses a source-aware spreadsheet citation", () => {
        const result = preprocessCitations(
            "Value [[document:doc-sheet||sheet:Summary||cell:B7||quote:42]]",
        );

        expect(result.citations).toEqual([
            {
                documentId: "doc-sheet",
                sheet: "Summary",
                cell: "B7",
                quote: "42",
            },
        ]);
    });

    it("keeps legacy page citations compatible", () => {
        const result = preprocessCitations(
            "Value [[page:2||quote:Legacy language]]",
        );

        expect(result.citations).toEqual([
            {
                documentId: undefined,
                page: 2,
                quote: "Legacy language",
            },
        ]);
    });
});

describe("resolveCitedCell", () => {
    const rows = [{ id: "b", label: "B" }, { id: "c", label: "C" }];
    const columns = [{ index: 7, name: "Rent" }, { index: 8, name: "Terms" }];
    const old = { type: "tabular_citation" as const, ref: 1, quote: "rent",
        row_index: 1, col_index: 1, doc_name: "B", col_name: "Rent" };

    it("follows stable keys after removals and refuses a deleted target", () => {
        const citation = { ...old, row_id: "b", column_index: 7 };
        expect(resolveCitedCell(citation, rows, columns)).toEqual({ rowIdx: 0, colIdx: 0 });
        expect(resolveCitedCell(citation, rows.slice(1), columns)).toBeNull();
        expect(resolveCitedCell(citation, rows, columns.slice(1))).toBeNull();
    });

    it("requires unique names on older annotations", () => {
        expect(resolveCitedCell(old, rows, columns)).toEqual({ rowIdx: 0, colIdx: 0 });
        expect(resolveCitedCell(old, [...rows, { id: "a", label: "B" }], columns)).toBeNull();
    });
});
