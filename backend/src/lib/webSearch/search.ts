import { setTimeout as sleep } from "node:timers/promises";

import { abortable } from "../abortable";
import { AppError } from "../appError";
import { SearchApiError } from "./http";
import { SEARCH_SERVICES } from "./services";
import type { WebSearchAccount, WebSearchResult } from "./types";

export class WebSearchUnavailableError extends AppError {
    constructor(
        readonly code: "not_configured" | "rejected" | "failed",
        options?: ErrorOptions,
    ) {
        super(`web_search.${code}`, `Web search unavailable: ${code}`, {
            cause: options?.cause,
        });
    }
}

// A turn's searches run in parallel, and a deployment's key is shared by
// everyone without their own, so the wait for a rate-limited key is capped.
const MAX_QUEUE_WAIT_MS = 10_000;

type Deps = {
    fetch: typeof fetch;
    now: () => number;
    sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
};

export function createWebSearch(deps: Deps) {
    const queues = new Map<string, { nextStart: number; waiting: number; tail: Promise<void> }>();

    async function waitForSlot(
        accountId: string,
        spacingMs: number,
        signal?: AbortSignal,
    ) {
        const now = deps.now();
        const queue = queues.get(accountId) ?? { nextStart: now, waiting: 0, tail: Promise.resolve() };
        const waitMs = Math.max(0, queue.nextStart - now) + queue.waiting * spacingMs;
        if (waitMs > MAX_QUEUE_WAIT_MS) {
            throw new WebSearchUnavailableError("failed");
        }
        queues.set(accountId, queue);
        queue.waiting++;
        // Serialize request starts only. A canceled waiter leaves the line
        // immediately and never consumes a slot or sends its query.
        const turn = queue.tail.then(async () => {
            signal?.throwIfAborted();
            const delay = queue.nextStart - deps.now();
            if (delay > 0) await deps.sleep(delay, signal);
            signal?.throwIfAborted();
            queue.nextStart = deps.now() + spacingMs;
        });
        queue.tail = turn.catch(() => {});
        try {
            await (signal ? abortable(turn, signal) : turn);
        } finally {
            queue.waiting--;
        }
    }

    async function searchWeb(
        query: string,
        options: { account: WebSearchAccount | null; signal?: AbortSignal },
    ): Promise<WebSearchResult[]> {
        const { account, signal } = options;
        signal?.throwIfAborted();
        if (!account) throw new WebSearchUnavailableError("not_configured");
        const { apiKey } = account;
        const service = SEARCH_SERVICES[account.backend];

        try {
            if (service.requestSpacingMs) {
                await waitForSlot(`${account.backend}:${apiKey ?? ""}`, service.requestSpacingMs, signal);
            }
            signal?.throwIfAborted();
            const term = query.slice(0, service.maxQueryChars);
            const request = { fetch: deps.fetch, signal };
            return account.backend === "duckduckgo"
                ? await SEARCH_SERVICES.duckduckgo.search(term, undefined, request)
                : await SEARCH_SERVICES[account.backend].search(term, account.apiKey, request);
        } catch (error) {
            if (signal?.aborted) throw error;
            if (account.backend === "duckduckgo" && account.fallback) {
                return searchWeb(query, { account: account.fallback, signal });
            }
            if (error instanceof WebSearchUnavailableError) throw error;
            const rejected =
                error instanceof SearchApiError &&
                service.rejectedStatuses.includes(error.status);
            throw new WebSearchUnavailableError(rejected ? "rejected" : "failed", {
                cause: error,
            });
        }
    }
    return searchWeb;
}

export const searchWeb = createWebSearch({
    fetch,
    now: Date.now,
    sleep: (ms, signal) => sleep(ms, undefined, { signal }),
});
