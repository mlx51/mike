import type { SearchResult } from "duck-duck-scrape";
import { convert } from "html-to-text";
import { withTimeout } from "./http";
import { MAX_SEARCH_RESULTS, text, webResults } from "./results";
import type { SearchService } from "./types";

const plainText = (html: string) => convert(html, {
    wordwrap: false,
    selectors: [{ selector: "a", options: { ignoreHref: true } }],
}).trim();

type FailureKind = "blocked" | "parse" | "network";

export class DuckDuckGoSearchError extends Error {
    constructor(readonly kind: FailureKind) {
        super(`DuckDuckGo search failed (${kind})`);
    }
}

function failureKind(error: unknown): FailureKind {
    if (error instanceof Error && error.message.startsWith("DDG detected an anomaly")) return "blocked";
    if (error instanceof SyntaxError || error instanceof TypeError ||
        (error instanceof Error && /Failed to get the VQD/.test(error.message))) return "parse";
    return "network";
}

export const duckduckgo: SearchService<undefined> = {
    maxQueryChars: 400,
    requestSpacingMs: 2_000,
    rejectedStatuses: [],
    async search(query, _apiKey, { signal }) {
        const { search } = await import("duck-duck-scrape");
        const requestSignal = withTimeout(signal, 15_000);
        try {
            const response = await search(query, undefined, { signal: requestSignal });
            const results = webResults<SearchResult>(response.results, (result) => ({
                title: plainText(text(result.title)),
                snippet: plainText(text(result.description)),
            })).slice(0, MAX_SEARCH_RESULTS);
            if (!response.noResults && !results.length) throw new DuckDuckGoSearchError("parse");
            return results;
        } catch (error) {
            signal?.throwIfAborted();
            if (error instanceof DuckDuckGoSearchError) throw error;
            // Scraper exceptions can contain the entire search query.
            throw new DuckDuckGoSearchError(requestSignal.aborted ? "network" : failureKind(error));
        }
    },
};
