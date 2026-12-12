import { normalizeQuoteText } from "./quoteText";

export const normalizePdfQuoteText = normalizeQuoteText;
export const pdfQuoteKeys = (quote: string) => quote.split(/\.{3}|…/).map(normalizeQuoteText).filter(Boolean);

/** Match a batch of whole quote segments in one pass over each page (Aho–Corasick). */
export function createPdfQuoteMatcher(quotes: readonly string[]) {
    type Node = { next: Map<string, number>; fail: number; results: number[]; visited?: boolean };
    const nodes: Node[] = [{next:new Map(),fail:0,results:[]}];
    quotes.forEach((quote, index) => {
        for (const pattern of pdfQuoteKeys(quote)) {
            let state = 0;
            for (const char of pattern) {
                let next = nodes[state].next.get(char);
                if (next === undefined) {
                    next = nodes.length;
                    nodes.push({next:new Map(),fail:0,results:[]});
                    nodes[state].next.set(char, next);
                }
                state = next;
            }
            nodes[state].results.push(index);
        }
    });
    const queue = [...nodes[0].next.values()];
    for (let position = 0; position < queue.length; position++) {
        const state = queue[position];
        for (const [char, next] of nodes[state].next) {
            let fallback = nodes[state].fail;
            while (fallback && !nodes[fallback].next.has(char)) fallback = nodes[fallback].fail;
            nodes[next].fail = nodes[fallback].next.get(char) ?? 0;
            queue.push(next);
        }
    }
    const pages = new Map<number, number>();
    return {
        pages,
        scan(text: string, page: number) {
            let state = 0;
            for (const char of text) {
                while (state && !nodes[state].next.has(char)) state = nodes[state].fail;
                state = nodes[state].next.get(char) ?? 0;
                // A previous visit covered this entire suffix chain. We only
                // need each pattern's first page, even for very long quotes.
                for (let suffix = state; suffix && !nodes[suffix].visited; suffix = nodes[suffix].fail) {
                    nodes[suffix].visited = true;
                    for (const index of nodes[suffix].results) if (!pages.has(index)) pages.set(index, page);
                }
            }
        },
    };
}
