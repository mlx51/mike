import { afterEach, describe, expect, it, vi } from "vitest";
import {
    dockHighlightBubble,
    highlightRects,
    pdfTextLineRects,
    pdfTextLineTracker,
    placeHighlightBubble,
} from "./highlightBubblePlacement";
import type { EditAnnotation } from "./types";

const box = (left: number, top: number, width: number, height = 20) => ({
    left,
    top,
    right: left + width,
    bottom: top + height,
});
const viewport = box(0, 0, 600, 800);
const size = { width: 200, height: 36 };

describe("placeHighlightBubble", () => {
    it("sits above the first line, starting where it starts", () => {
        const rects = [box(120, 300, 300), box(40, 320, 500)];
        expect(placeHighlightBubble(rects, viewport, size)).toEqual({ left: 120, top: 300 - 6 - 36 });
    });

    it("goes below the last line where there is no room above", () => {
        const rects = [box(120, 10, 300), box(40, 30, 500)];
        expect(placeHighlightBubble(rects, viewport, size)).toEqual({ left: 120, top: 50 + 6 });
    });

    it("stays on the canvas beside a highlight that fills it", () => {
        expect(placeHighlightBubble([box(0, -50, 600, 900)], viewport, size)).toEqual({ left: 8, top: 8 });
    });

    it("is kept inside the canvas at its right edge", () => {
        expect(placeHighlightBubble([box(550, 300, 40)], viewport, size)?.left).toBe(600 - 8 - 200);
    });

    it("follows the part of the highlight that is in view", () => {
        const rects = [box(40, -400, 300), box(40, 500, 300)];
        expect(placeHighlightBubble(rects, viewport, size)?.top).toBe(500 - 6 - 36);
    });

    it("has no place while the highlight is scrolled away, or is not painted", () => {
        expect(placeHighlightBubble([box(40, 900, 300)], viewport, size)).toBeNull();
        expect(placeHighlightBubble([box(40, -30, 300)], viewport, size)).toBeNull();
        expect(placeHighlightBubble([], viewport, size)).toBeNull();
    });

    it("goes below a quote rather than over the title just above it", () => {
        const title = box(120, 280, 150, 14);
        const quote = [box(120, 300, 300, 14)];
        expect(placeHighlightBubble(quote, viewport, size, [title])).toEqual({ left: 120, top: 314 + 6 });
    });

    it("stays above when the line below is text too, or the free side has no room", () => {
        const quote = [box(120, 300, 300, 14)];
        const around = [box(120, 280, 150, 14), box(120, 320, 300, 14)];
        expect(placeHighlightBubble(quote, viewport, size, around)?.top).toBe(300 - 6 - 36);
        const nearBottom = [box(120, 750, 300, 14)];
        expect(placeHighlightBubble(nearBottom, viewport, size, [box(120, 730, 150, 14)])?.top).toBe(750 - 6 - 36);
    });

    it("ignores text beside the place it would take", () => {
        const quote = [box(120, 300, 300, 14)];
        expect(placeHighlightBubble(quote, viewport, size, [box(400, 270, 100, 14)])?.top).toBe(300 - 6 - 36);
    });

    it("docks over the middle of the bottom of the canvas", () => {
        expect(dockHighlightBubble(viewport, size)).toEqual({ left: 200, top: 800 - 16 - 36 });
    });
});

describe("pdfTextLineRects", () => {
    afterEach(() => vi.restoreAllMocks());

    it("lists the text lines of the highlighted page only", () => {
        const host = document.createElement("div");
        host.innerHTML =
            '<div class="pdf-text-layer" id="p1">' +
            '<span class="pdf-text-item" data-y="10">Title</span>' +
            '<span class="pdf-text-item" data-y="30"><span class="pdf-text-highlight">Quote</span></span>' +
            '<span class="pdf-text-item" data-y="50"> </span>' +
            "</div>" +
            '<div class="pdf-text-layer"><span class="pdf-text-item" data-y="900">Next page</span></div>';
        vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
            return new DOMRect(0, Number(this.dataset.y ?? 0), 100, 14);
        });
        expect(pdfTextLineRects(host).map((rect) => rect.top)).toEqual([10, 30]);
    });

    it("lists nothing without a PDF highlight", () => {
        const host = document.createElement("div");
        host.innerHTML = '<div class="pdf-text-layer"><span class="pdf-text-item">Title</span></div>';
        expect(pdfTextLineRects(host)).toEqual([]);
    });
});

describe("pdfTextLineTracker", () => {
    afterEach(() => vi.restoreAllMocks());

    function page() {
        const host = document.createElement("div");
        host.innerHTML =
            '<div class="pdf-text-layer">' +
            '<span class="pdf-text-item" data-y="10">Title</span>' +
            '<span class="pdf-text-item" data-y="30"><span class="pdf-text-highlight">Quote</span></span>' +
            "</div>";
        const measured: number[] = [];
        vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
            measured.push(Number(this.dataset.y));
            return new DOMRect(0, Number(this.dataset.y ?? 0), 100, 14);
        });
        return { host, measured };
    }

    it("measures the page's lines once, and moves them with the highlight as it scrolls", () => {
        const { host, measured } = page();
        const lines = pdfTextLineTracker();
        expect(lines(host, new DOMRect(0, 30, 50, 14)).map((line) => line.top)).toEqual([10, 30]);
        expect(lines(host, new DOMRect(0, 30, 50, 14)).map((line) => line.top)).toEqual([10, 30]);
        expect(lines(host, new DOMRect(5, -70, 50, 14))).toEqual([
            { left: 5, right: 105, top: -90, bottom: -76 },
            { left: 5, right: 105, top: -70, bottom: -56 },
        ]);
        expect(measured).toEqual([10, 30]);
    });

    it("measures again after a zoom or when the page's text is drawn again", () => {
        const { host, measured } = page();
        const lines = pdfTextLineTracker();
        lines(host, new DOMRect(0, 30, 50, 14));
        lines(host, new DOMRect(0, 60, 100, 28));
        expect(measured).toEqual([10, 30, 10, 30]);
        host.querySelector(".pdf-text-layer")!.insertAdjacentHTML("beforeend", '<span class="pdf-text-item" data-y="50">More</span>');
        expect(lines(host, new DOMRect(0, 60, 100, 28)).map((line) => line.top)).toEqual([10, 30, 50]);
        expect(measured).toHaveLength(7);
    });
});

describe("highlightRects", () => {
    afterEach(() => vi.restoreAllMocks());
    const host = (html: string) => {
        const element = document.createElement("div");
        element.innerHTML = html;
        // jsdom has no layout: place each mark by its own attribute.
        vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (this: HTMLElement) {
            const y = this.dataset.y;
            const height = Number(this.dataset.height ?? 20);
            return (y === undefined ? [] : [new DOMRect(0, Number(y), 100, height)]) as unknown as DOMRectList;
        });
        return element;
    };
    const tops = (element: HTMLElement, edit: Partial<EditAnnotation> | null = null) =>
        highlightRects(element, edit as EditAnnotation | null).map((rect) => rect.top);

    it.each([
        ["PDF", '<span class="pdf-text-highlight" data-y="40"></span><span class="pdf-text-highlight" data-y="10"></span>', [10, 40]],
        ["legal source", '<mark class="case-quote-highlight" data-y="5"></mark>', [5]],
        ["spreadsheet", '<div data-highlight-anchor data-y="7"></div>', [7]],
        ["DOCX citation", '<div data-highlight-set="citation"><div class="docx-text-highlight" data-y="9"></div></div>', [9]],
        ["Find result, which is not a citation", '<div data-highlight-set="search"><div class="docx-text-highlight" data-y="9"></div></div>', []],
    ])("finds the highlight of a %s", (_, html, expected) => {
        expect(tops(host(html))).toEqual(expected);
    });

    const revisions =
        '<del data-revision-kind="delete" data-revision-id="7" data-y="10"></del>' +
        '<ins data-revision-kind="insert" data-revision-id="8" data-y="30"></ins>' +
        '<ins data-revision-kind="insert" data-revision-id="9" data-y="50"></ins>';

    it("finds both halves of one tracked change, and no other", () => {
        expect(tops(host(revisions), { ins_w_id: "8", del_w_id: "7" })).toEqual([10, 30]);
    });

    it("finds a font change, which is neither inserted nor deleted text", () => {
        const html = `${revisions}<span data-revision-kind="format" data-revision-id="0" data-y="70"></span>`;
        expect(tops(host(html), { op: "format", ins_w_id: "0", w_ids: ["0"] })).toEqual([70]);
    });

    it("finds an added paragraph whose first id is on its mark, which has no height", () => {
        const html =
            '<ins data-revision-kind="insert" data-revision-id="3" data-y="30"></ins>' +
            '<span data-revision-kind="insert" data-revision-id="4" data-y="36" data-height="0"></span>';
        expect(tops(host(html), { op: "insert_paragraph", ins_w_id: "4", w_ids: ["4", "3"] })).toEqual([30]);
    });

    it("places an empty paragraph by its mark alone", () => {
        const html = '<span data-revision-kind="delete" data-revision-id="2" data-y="36" data-height="0"></span>';
        expect(tops(host(html), { op: "delete_paragraph", del_w_id: "2", w_ids: ["2"] })).toEqual([36]);
    });

    it("finds a change painted as text when the review model does not know it", () => {
        const html = `${revisions}<div data-highlight-set="citation"><div class="docx-text-highlight" data-y="80"></div></div>`;
        expect(tops(host(html), { ins_w_id: "404", deleted_text: "" })).toEqual([80]);
    });
});
