import type { Operation } from "@mike/client";
import { prepareBrowserRequest } from "./browserRequest";
import { markErrorHandled, reportError, reportNetworkFailure, trackPendingRequest } from "./errorReporting";

export type FetchOptions = {
    operation?: Operation;
    /** A retry may repeat a known failure or expose a new one. Decide after the failure. */
    suppressFailure?: (error: unknown) => boolean;
    defaultJsonHeader?: "Accept" | "Content-Type";
};

/** Owns only dispatch. Callers handle HTTP responses and body reads separately. */
export async function fetchWithReporting(
    input: RequestInfo | URL,
    init: RequestInit,
    { operation, suppressFailure, defaultJsonHeader }: FetchOptions,
): Promise<Response> {
    const release = trackPendingRequest();
    try {
        let request: ReturnType<typeof prepareBrowserRequest>;
        let pending: Promise<Response>;
        const startedAt = performance.now();
        try {
            if (defaultJsonHeader) {
                // Copy every HeadersInit form before applying defaults. Keep
                // invalid headers in the same reporting path as invalid URLs.
                const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
                if (!headers.has(defaultJsonHeader)) headers.set(defaultJsonHeader, "application/json");
                init = { ...init, headers };
            }
            request = prepareBrowserRequest(input, init);
            pending = request.send();
        } catch (error) {
            // Invalid URL, headers, method/body, etc. Preserve the fault's stack.
            if (suppressFailure?.(error)) markErrorHandled(error);
            else reportError(error, { tags: { component: "mike-api", operation } });
            throw error;
        }
        try {
            return await pending;
        } catch (error) {
            if (suppressFailure?.(error)) markErrorHandled(error);
            else if (!request.signal.aborted) {
                reportNetworkFailure(error, { method: request.method, url: request.url, operation, startedAt });
            }
            throw error;
        }
    } finally {
        release();
    }
}
