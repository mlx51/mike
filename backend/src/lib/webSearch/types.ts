import type { KeyedWebSearchBackend } from "./settings";

export type WebSearchResult = { url: string; title: string; snippet: string };

export type WebPage = {
    url: string;
    title: string | null;
    text: string;
};

type KeyedAccount = { backend: KeyedWebSearchBackend; apiKey: string };

/** A per-turn account. Only DuckDuckGo can run without credentials. */
export type WebSearchAccount =
    | KeyedAccount
    | { backend: "duckduckgo"; apiKey?: never; fallback?: KeyedAccount };

export type SearchApiDeps = {
    fetch: typeof fetch;
    signal?: AbortSignal;
};

export type SearchService<Key extends string | undefined = string> = {
    /** The longest query the service accepts. */
    maxQueryChars: number;
    /** HTTP statuses that mean the key or its plan was refused. */
    rejectedStatuses: readonly number[];
    /** The least time between two requests made with the same key. */
    requestSpacingMs?: number;
    search(
        query: string,
        apiKey: Key,
        deps: SearchApiDeps,
    ): Promise<WebSearchResult[]>;
    /** Reads a page on the search service's servers instead of Mike's. */
    read?(url: string, apiKey: string, deps: SearchApiDeps): Promise<WebPage>;
};
