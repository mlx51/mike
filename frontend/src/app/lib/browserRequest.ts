/** Request construction can throw the same TypeError as a transport failure. */
export function prepareBrowserRequest(input: RequestInfo | URL, init: RequestInit) {
    const target = typeof input === "string" && typeof document !== "undefined"
        ? new URL(input, document.baseURI)
        : input;
    const request = new Request(target, init);
    return {
        method: request.method,
        url: request.url,
        signal: request.signal,
        send: () => globalThis.fetch(request),
    };
}
