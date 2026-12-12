import type { EditAnnotation } from "./types";
import { docxEditElements } from "./views/docxRevisionElements";

type Box = Pick<DOMRect, "left" | "top" | "right" | "bottom">;

/** Space between the bubble and the highlight, and the edges of the canvas. */
const GAP = 6;
const MARGIN = 8;

// What each viewer paints: PDF text, a legal source's text, a DOCX citation,
// and the spreadsheet's marker over its canvas.
const QUOTE_MARKS = [
    ".pdf-text-highlight",
    ".case-quote-highlight",
    '[data-highlight-set="citation"] .docx-text-highlight',
    "[data-highlight-anchor]",
].join(",");
const SCROLL_VIEWPORT =
    ".docx-editor__scroll-container, [data-document-scroll-viewport]";

/** The painted lines of the highlighted quote or tracked change, in order. */
export function highlightRects(
    host: HTMLElement,
    edit: EditAnnotation | null,
): DOMRect[] {
    const revisions = edit ? docxEditElements(host, edit) : [];
    // An edit the review model does not know is found by its text and painted
    // like a quote.
    const marks = revisions.length
        ? revisions
        : [...host.querySelectorAll<HTMLElement>(QUOTE_MARKS)];
    const rects = marks.flatMap((mark) => [...mark.getClientRects()]);
    const sized = rects.filter((rect) => rect.width > 0 && rect.height > 0);
    // The mark of an added or removed paragraph is drawn without height. It
    // is all there is to an empty paragraph, and still says where that is.
    return (sized.length || !revisions.length ? sized : rects).sort(
        (a, b) => a.bottom - b.bottom || a.left - b.left,
    );
}

/** The text layers of the PDF pages a highlight is painted on. */
function pdfHighlightLayers(host: HTMLElement): Element[] {
    const layers = new Set<Element>();
    for (const mark of host.querySelectorAll(".pdf-text-highlight")) {
        const layer = mark.closest(".pdf-text-layer");
        if (layer) layers.add(layer);
    }
    return [...layers];
}

function textLines(layers: Element[]): DOMRect[] {
    return layers.flatMap((layer) =>
        [...layer.querySelectorAll<HTMLElement>(".pdf-text-item")]
            .filter((item) => item.textContent?.trim())
            .map((item) => item.getBoundingClientRect()),
    );
}

/**
 * The other lines of text on a highlighted PDF page, which the bubble should
 * leave readable: a quote's first line often sits just under a title.
 */
export function pdfTextLineRects(host: HTMLElement): DOMRect[] {
    return textLines(pdfHighlightLayers(host));
}

/**
 * pdfTextLineRects for one highlight, measured again only when its pages'
 * text layers or the size of its first line change (a page drawn, a zoom).
 * As the document scrolls the lines move with that line, so they are moved
 * by as much rather than measured.
 */
export function pdfTextLineTracker() {
    let measured: { layers: Element[]; items: number[]; anchor: Box & { width: number; height: number }; lines: Box[] } | null = null;
    return (host: HTMLElement, anchor: DOMRect): Box[] => {
        const layers = pdfHighlightLayers(host);
        const items = layers.map((layer) => layer.childElementCount);
        const last = measured;
        const same =
            !!last &&
            last.anchor.width === anchor.width &&
            last.anchor.height === anchor.height &&
            last.layers.length === layers.length &&
            layers.every((layer, i) => layer === last.layers[i] && items[i] === last.items[i]);
        const current = same ? last : { layers, items, anchor, lines: textLines(layers) };
        measured = current;
        const dx = anchor.left - current.anchor.left;
        const dy = anchor.top - current.anchor.top;
        return current.lines.map((line) => ({
            left: line.left + dx,
            right: line.right + dx,
            top: line.top + dy,
            bottom: line.bottom + dy,
        }));
    };
}

/** The part of the canvas the document scrolls in, without its toolbars. */
export function highlightViewport(host: HTMLElement): DOMRect {
    return (
        host.querySelector(SCROLL_VIEWPORT) ?? host
    ).getBoundingClientRect();
}

/**
 * Where the bubble goes for a highlight, in the same coordinates: over its
 * first visible line, starting where that line starts; under its last visible
 * line where there is no room above, or where that keeps it off a line of
 * `text` that over it would cover. Null while the highlight is scrolled away.
 */
export function placeHighlightBubble(
    rects: readonly Box[],
    viewport: Box,
    size: { width: number; height: number },
    text: readonly Box[] = [],
): { left: number; top: number } | null {
    const visible = visibleRects(rects, viewport);
    const first = visible[0];
    const last = visible[visible.length - 1];
    if (!first || !last) return null;
    const above = first.top - GAP - size.height;
    const below = last.bottom + GAP;
    const highest = viewport.top + MARGIN;
    const lowest = viewport.bottom - MARGIN - size.height;
    const left = clamp(
        first.left,
        viewport.left + MARGIN,
        viewport.right - MARGIN - size.width,
    );
    const fits = [
        ...(above >= highest ? [above] : []),
        ...(below <= lowest ? [below] : []),
    ];
    const clear = (top: number) =>
        !text.some(
            (line) =>
                line.left < left + size.width &&
                line.right > left &&
                line.top < top + size.height &&
                line.bottom > top,
        );
    return { left, top: fits.find(clear) ?? fits[0] ?? highest };
}

/** The lines of a highlight that are in view. */
export function visibleRects<T extends Box>(rects: readonly T[], viewport: Box): T[] {
    return rects.filter(
        (rect) =>
            rect.bottom > viewport.top &&
            rect.top < viewport.bottom &&
            rect.right > viewport.left &&
            rect.left < viewport.right,
    );
}

/** Over the bottom of the canvas, for a highlight that has no place in it. */
export function dockHighlightBubble(
    viewport: Box,
    size: { width: number; height: number },
): { left: number; top: number } {
    return {
        left: (viewport.left + viewport.right - size.width) / 2,
        top: viewport.bottom - 2 * MARGIN - size.height,
    };
}

function clamp(value: number, min: number, max: number) {
    return Math.max(min, Math.min(value, max));
}
