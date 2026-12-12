import { describe, expect, it } from "vitest";
import { citationMarkers } from "./citationUtils";

describe("citationMarkers", () => {
    it("turns each cited marker into a citation in order", () => {
        const result = citationMarkers("A [1]. B [1, 2].", new Set([1, 2]));
        expect(result.flatMap((part) => part.type === "element" ? [part.properties.dataCitationRef] : [])).toEqual([1, 1, 2]);
    });

    it.each([
        "As held at [45] and [12, 13].",
        "Lord Reed held at [3] that the duty applies",
        "See paragraphs [2] and [3]",
    ])("leaves paragraph references untouched in %s", (text) => {
        expect(citationMarkers(text, new Set([1, 2, 3]))).toEqual([{ type: "text", value: text }]);
    });

    it("keeps an uncited ref of a partly cited group as text in its place", () => {
        expect(citationMarkers("See [45, 1, 46].", new Set([1]))).toEqual([
            { type: "text", value: "See " },
            { type: "text", value: "[45]" },
            expect.objectContaining({ type: "element", properties: { dataCitationRef: 1 } }),
            { type: "text", value: "[46]" },
            { type: "text", value: "." },
        ]);
    });
});
