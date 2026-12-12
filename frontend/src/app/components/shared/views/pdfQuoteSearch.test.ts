import { expandDocumentQuoteEntry } from "../types";
import { describe, expect, it } from "vitest";
import { createPdfQuoteMatcher, normalizePdfQuoteText } from "./pdfQuoteSearch";
describe("batched PDF quote search", () => {
    it("handles overlapping prefixes, duplicate quotes, segments and first-page preference", () => {
        const matcher = createPdfQuoteMatcher(["she", "he", "she", "absent…hers", "never"]);
        matcher.scan(normalizePdfQuoteText("She is here, hers."), 2);
        matcher.scan("she", 3);
        expect([...matcher.pages]).toEqual([[0,2],[2,2],[1,2],[3,2]]);
    });
    it.each([100,200,400])("scans a page once for %i missing quotes", n => {
        const matcher = createPdfQuoteMatcher(Array.from({length:n}, (_,i) => `missing${i}`));
        let reads = 0;
        const text = { *[Symbol.iterator]() { for (let i=0; i<1000; i++) {reads++; yield "a";} } } as unknown as string;
        matcher.scan(text, 1);
        expect(reads).toBe(1000);
        expect(matcher.pages.size).toBe(0);
    });
});

it("checks whole quotes in every script before choosing a fallback page", () => {
    const matcher = createPdfQuoteMatcher([
        "The Supplier shall indemnify the Customer against IP claims",
        "第五条 买方应在30日内付款",
        "Обязанности покупателя",
    ]);
    matcher.scan(normalizePdfQuoteText("The Supplier shall indemnify the Customer against all losses. 30"), 1);
    matcher.scan(normalizePdfQuoteText("The Supplier shall indemnify the Customer against IP claims. 第五条 买方应在30日内付款 Обязанности покупателя"), 2);
    expect([...matcher.pages]).toEqual([[0,2],[1,2],[2,2]]);
});

it("assigns every page-break fragment to its page", () => {
    expect(expandDocumentQuoteEntry({ page: "41-43", quote: "first [[PAGE_BREAK]] middle [[PAGE_BREAK]] last" })).toEqual([
        { page: 41, quote: "first" },
        { page: 42, quote: "middle" },
        { page: 43, quote: "last" },
    ]);
});

it("keeps numeric punctuation when choosing the fallback page", () => {
    const matcher = createPdfQuoteMatcher(["Payment in 15 days", "Sections 1-5"]);
    matcher.scan(normalizePdfQuoteText("Payment in 1.5 days. Sections 15."), 1);
    matcher.scan(normalizePdfQuoteText("Payment in 15 days. Sections 1–5."), 2);
    expect([...matcher.pages]).toEqual([[0, 2], [1, 2]]);
});
