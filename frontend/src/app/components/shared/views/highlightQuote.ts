import { pdfQuoteKeys } from "./pdfQuoteSearch";
import { createQuoteIndex } from "./quoteText";
let pdfjsLib: typeof import("pdfjs-dist") | null = null;

export async function getPdfJs() {
    if (pdfjsLib) return pdfjsLib;
    pdfjsLib = await import("pdfjs-dist");
    pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
        "pdfjs-dist/build/pdf.worker.min.mjs",
        import.meta.url,
    ).toString();
    return pdfjsLib;
}

export const STANDARD_FONT_DATA_URL =
    "https://unpkg.com/pdfjs-dist@4.10.38/standard_fonts/";

const HIGHLIGHT_CLASS = "pdf-text-highlight";
const ORIGINAL_TEXT_ATTR = "data-original-text";

function escapeHtml(str: string): string {
    return str
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
}

const highlightedDivs = new WeakMap<HTMLElement[], Set<HTMLElement>>();
export function clearHighlights(textDivs: HTMLElement[]) {
    for (const div of highlightedDivs.get(textDivs) ?? []) {
        div.textContent = div.getAttribute(ORIGINAL_TEXT_ATTR)!;
        div.removeAttribute(ORIGINAL_TEXT_ATTR);
    }
    highlightedDivs.delete(textDivs);
}

function buildTextIndex(textDivs: HTMLElement[], order?: readonly number[]) {
    const readingOrder = order ?? textDivs.map((_, index) => index);
    const originals = readingOrder.map(i =>
        textDivs[i]?.getAttribute(ORIGINAL_TEXT_ATTR) ?? textDivs[i]?.textContent ?? "",
    );
    return { order, readingOrder, originals, locate: createQuoteIndex(originals) };
}
const indexes = new WeakMap<HTMLElement[], ReturnType<typeof buildTextIndex>>();

/**
 * Wrap the part of the text layer matching `quote` in a highlight span.
 *
 * `order` lists indices into `textDivs` in reading order, as produced by
 * `computeReadingOrder`. It matters because the backend reorders PDF text
 * items into reading order before the model ever sees them, so a quote's
 * characters are contiguous in *that* order — not in `textDivs`, which is in
 * the content stream's drawing order. On a table drawn column by column the
 * two disagree, and a quote reading across a row would never be found. Omit
 * it to match in drawing order.
 */
export async function highlightQuote(
    textDivs: HTMLElement[],
    quote: string,
    order?: readonly number[],
): Promise<boolean> {
    clearHighlights(textDivs);

    const segments = pdfQuoteKeys(quote);

    let indexed = indexes.get(textDivs);
    if (!indexed || indexed.order !== order) {
        indexed = buildTextIndex(textDivs, order);
        indexes.set(textDivs, indexed);
    }
    const { readingOrder, originals, locate } = indexed;

    // An omission may fall inside a single text run.
    const divHighlightRanges = new Map<number, [number, number][]>();
    for (const { run, start, end } of locate(segments)) {
        const ranges = divHighlightRanges.get(run) ?? [];
        ranges.push([start, end]);
        divHighlightRanges.set(run, ranges);
    }

    if (divHighlightRanges.size === 0) return false;

    const changed = new Set<HTMLElement>();
    highlightedDivs.set(textDivs, changed);
    for (const [idx, ranges] of divHighlightRanges) {
        const div = textDivs[readingOrder[idx]];
        const orig = originals[idx];
        changed.add(div);
        div.setAttribute(ORIGINAL_TEXT_ATTR, orig);
        let html = "";
        let end = 0;
        for (const [start, nextEnd] of ranges) {
            html += escapeHtml(orig.slice(end, start));
            end = nextEnd;
            html += `<span class="${HIGHLIGHT_CLASS}">${escapeHtml(orig.slice(start, end))}</span>`;
        }
        div.innerHTML = html + escapeHtml(orig.slice(end));
    }

    return true;
}
