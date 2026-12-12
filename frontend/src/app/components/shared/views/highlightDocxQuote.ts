import { createQuoteIndex, normalizeQuoteText } from "./quoteText";

// Not EigenPal's own `docx-text-highlight`: its stylesheet, loaded with the
// first DOCX, takes every element of that class out of the text flow.
export const QUOTE_HIGHLIGHT_CLASS = "source-text-highlight";
const IGNORED_TEXT_SELECTOR = ".star-pagination,.case-page-number";

function collectTextNodes(root: HTMLElement): Text[] {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode(node: Node) {
            const p = node.parentElement;
            if (!p) return NodeFilter.FILTER_REJECT;
            const tag = p.tagName;
            if (tag === "STYLE" || tag === "SCRIPT")
                return NodeFilter.FILTER_REJECT;
            if (p.closest(IGNORED_TEXT_SELECTOR))
                return NodeFilter.FILTER_REJECT;
            return NodeFilter.FILTER_ACCEPT;
        },
    });
    const out: Text[] = [];
    let cur = walker.nextNode() as Text | null;
    while (cur) {
        out.push(cur);
        cur = walker.nextNode() as Text | null;
    }
    return out;
}

export function clearDocxQuoteHighlights(root: HTMLElement): void {
    root.querySelectorAll(`.${QUOTE_HIGHLIGHT_CLASS}`).forEach((span) => {
        const parent = span.parentNode;
        if (!parent) return;
        while (span.firstChild) parent.insertBefore(span.firstChild, span);
        parent.removeChild(span);
    });
    root.normalize();
}

/**
 * Highlight the given quote inside the visible source document.
 * Locate each segment of an abbreviated quote in order, preserving
 * punctuation between digits and ignoring incidental punctuation.
 *
 * `exactMatch` preserves the entire quote, including Unicode and punctuation,
 * for embedded MCP sources that were verified against canonical plain text.
 *
 * Returns the first highlight span if any match was found, for
 * scroll-into-view by the caller.
 */
export function highlightDocxQuote(
    root: HTMLElement,
    quote: string,
    clearExisting = true,
    exactMatch = false,
): HTMLElement | null {
    if (clearExisting) clearDocxQuoteHighlights(root);
    if (!quote) return null;
    const segments = exactMatch ? [quote] : quote
        .split(/\[\[PAGE_BREAK\]\]|\.{3}|…/)
        .map(normalizeQuoteText)
        .filter((s) => s.length > 0);
    if (segments.length === 0) return null;

    const textNodes = collectTextNodes(root);
    const locate = createQuoteIndex(textNodes.map(node => node.data), exactMatch);
    const ranges = locate(segments);
    if (ranges.length === 0) return null;

    // Apply in reverse document order so splits don't shift earlier ranges.
    const spans: HTMLElement[] = [];
    for (const { run, start, end } of ranges.reverse()) {
        const node = textNodes[run];
        const mid = node.splitText(start);
        mid.splitText(end - start);
        const span = document.createElement("span");
        span.className = QUOTE_HIGHLIGHT_CLASS;
        mid.parentNode?.insertBefore(span, mid);
        span.appendChild(mid);
        spans.push(span);
    }

    // Because we processed ranges in reverse order, the earliest-in-document
    // highlight is the last one we pushed.
    return spans[spans.length - 1] ?? null;
}
