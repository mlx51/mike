import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { search as scrape, type SearchResults } from "duck-duck-scrape";
import { webSearchAccountFor, webSearchPlanFor } from "../plan";
import { createWebSearch } from "../search";
import { parseWebSearchUpdate, webSearchSettingsFromStored, webSearchSettingsToStored } from "../settings";

vi.mock("duck-duck-scrape", () => ({ search: vi.fn() }));
const account = { backend: "duckduckgo" } as const;
const item = { url: "https://court.test", title: "A &amp; B", description: "<b>Judgment</b>." };

function results(items = [item], noResults = false) {
    return { results: items, noResults } as SearchResults;
}

function harness() {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const sleep = vi.fn(async () => {});
    const search = createWebSearch({ fetch, sleep, now: () => 1_000_000 });
    return { search, fetch, sleep };
}

beforeEach(() => {
    vi.stubEnv("MIKE_DESKTOP_BACKEND", "1");
    vi.mocked(scrape).mockReset();
});
afterEach(() => vi.unstubAllEnvs());

describe("desktop search preferences", () => {
    it.each(["gpt-6.1-sol", "claude-sonnet-5-5", "gemini-3.8-flash", "ollama:local"])(
        "enables keyless search from the first launch for %s", (model) => {
            const settings = webSearchSettingsFromStored({});
            expect(settings).toMatchObject({ enabled: true, desktopSearch: "pi" });
            expect(webSearchPlanFor(settings, model, {})).toBe("duckduckgo");
            expect(webSearchAccountFor("duckduckgo", {})).toEqual(account);
            expect(webSearchSettingsToStored(settings)).toEqual({});
        },
    );
    it("preserves opt-outs and paid services and converts old provider settings", () => {
        const settings = webSearchSettingsFromStored({ openai: "provider", claude: "off", other: "tavily" });
        expect(webSearchPlanFor(settings, "gpt-6.1-sol", {})).toBe("duckduckgo");
        expect(webSearchPlanFor(settings, "claude-sonnet-5-5", {})).toBeNull();
        expect(webSearchPlanFor(settings, "gemini-3.8-flash", {})).toBe("duckduckgo");
        expect(webSearchPlanFor(settings, "gemini-3.8-flash", { tavily: "key" })).toBe("tavily");
        expect(webSearchPlanFor({ ...settings, enabled: false }, "gpt-6.1-sol", {})).toBeNull();
        expect(parseWebSearchUpdate({ openai: "provider" }).ok).toBe(false);
        expect(parseWebSearchUpdate({ openai: "duckduckgo" }).ok).toBe(true);
        expect(parseWebSearchUpdate({ desktopSearch: "pi" }).ok).toBe(false);
    });
    it("selects a saved Brave or Tavily fallback in the workspace, excluding deployment credentials", () => {
        expect(webSearchAccountFor("duckduckgo", { brave: "b" })).toEqual({
            ...account, fallback: { backend: "brave", apiKey: "b" },
        });
        expect(webSearchAccountFor("duckduckgo", { brave: "b", tavily: "t", keySources: { brave: "env", tavily: "org" } })).toEqual({
            ...account, fallback: { backend: "tavily", apiKey: "t" },
        });
    });
    it("keeps provider search for the AI SDK comparison", () => {
        vi.stubEnv("MIKE_DESKTOP_MODEL_LAYER", "ai-sdk");
        const settings = webSearchSettingsFromStored({});
        expect(settings.desktopSearch).toBe("ai-sdk");
        expect(webSearchPlanFor(settings, "gpt-6.1-sol", {})).toBe("provider");
    });
    it("does not accept or expose DuckDuckGo on a web deployment", () => {
        vi.stubEnv("MIKE_DESKTOP_BACKEND", "");
        const settings = webSearchSettingsFromStored({ openai: "duckduckgo" });
        expect(settings).toEqual({ enabled: false, openai: "provider", claude: "provider", other: "off" });
        expect(webSearchPlanFor({ ...settings, enabled: true, openai: "duckduckgo" }, "gpt-6.1-sol", {})).toBeNull();
        expect(webSearchAccountFor("duckduckgo", {})).toBeNull();
        expect(parseWebSearchUpdate({ other: "duckduckgo" }).ok).toBe(false);
    });
});

describe("keyless DuckDuckGo requests", () => {
    it("normalizes web sources and spaces calls from this device", async () => {
        const { search, sleep, fetch } = harness();
        vi.mocked(scrape).mockResolvedValue(results([item, { ...item, url: "javascript:bad" }]));
        const [first] = await Promise.all([search("one", { account }), search("two", { account })]);
        expect(first).toEqual([{ url: "https://court.test", title: "A & B", snippet: "Judgment." }]);
        expect(sleep).toHaveBeenCalledWith(2_000, undefined);
        expect(fetch).not.toHaveBeenCalled();
    });
    it.each([
        ["blocked", new Error("DDG detected an anomaly in the request")],
        ["network", new Error("ECONNRESET")],
        ["parse", new SyntaxError("private query")],
        ["parse", new Error('Failed to get the VQD for query "private query".')],
    ])("returns a safe %s failure and does not retain the query", async (kind, cause) => {
        const { search } = harness();
        vi.mocked(scrape).mockRejectedValue(cause);
        await expect(search("private query", { account })).rejects.toMatchObject({
            code: "failed", cause: { kind, message: `DuckDuckGo search failed (${kind})` },
        });
    });
    it("keeps genuine empty results and detects a changed response shape", async () => {
        const { search } = harness();
        vi.mocked(scrape).mockResolvedValueOnce(results([], true)).mockResolvedValueOnce(results([]));
        await expect(search("one", { account })).resolves.toEqual([]);
        await expect(search("two", { account })).rejects.toMatchObject({ code: "failed", cause: { kind: "parse" } });
    });
    it("uses the saved fallback only after the scraper fails", async () => {
        const { search, fetch } = harness();
        vi.mocked(scrape).mockRejectedValue(new Error("DDG detected an anomaly in the request"));
        fetch.mockResolvedValue(Response.json({ results: [{ url: "https://court.test", title: "Act", content: "About." }] }));
        const results = await search("Act", { account: { ...account, fallback: { backend: "tavily", apiKey: "saved" } } });
        expect(results).toEqual([{ url: "https://court.test", title: "Act", snippet: "About." }]);
        expect(fetch).toHaveBeenCalledOnce();
    });
    it("starts the saved fallback when the scraper's deadline expires in an active turn", async () => {
        const { search, fetch } = harness();
        const turn = new AbortController();
        const deadline = new AbortController();
        const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
        try {
            vi.mocked(scrape).mockImplementationOnce(async (_term, _options, request) => {
                deadline.abort(new DOMException("Search timed out", "TimeoutError"));
                request.signal.throwIfAborted();
                return results();
            });
            fetch.mockResolvedValue(Response.json({ results: [item] }));
            await expect(search("Act", {
                signal: turn.signal,
                account: { ...account, fallback: { backend: "tavily", apiKey: "saved" } },
            })).resolves.toHaveLength(1);
            expect(timeout).toHaveBeenNthCalledWith(1, 15_000);
            expect(fetch).toHaveBeenCalledOnce();
            expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(false);
            expect(turn.signal.aborted).toBe(false);
        } finally {
            timeout.mockRestore();
        }
    });
    it("cancels in-flight HTTP and skips the fallback when a turn stops", async () => {
        const { search, fetch } = harness();
        const controller = new AbortController();
        vi.mocked(scrape).mockImplementation(async (_term, _options, request) => {
            controller.abort();
            expect(request.signal.aborted).toBe(true);
            throw new Error("aborted");
        });
        await expect(search("Act", {
            signal: controller.signal, account: { ...account, fallback: { backend: "brave", apiKey: "saved" } },
        })).rejects.toMatchObject({ name: "AbortError" });
        expect(fetch).not.toHaveBeenCalled();
    });

    it("does not reserve future device search slots for an already stopped turn", async () => {
        const { search, sleep } = harness();
        const signal = AbortSignal.abort();
        const stopped = Array.from({ length: 8 }, () => search("stopped", { account, signal }));
        for (const settled of await Promise.allSettled(stopped)) {
            expect(settled).toMatchObject({ status: "rejected", reason: { name: "AbortError" } });
        }
        vi.mocked(scrape).mockResolvedValue(results());
        await expect(search("next turn", { account })).resolves.toHaveLength(1);
        expect(sleep).not.toHaveBeenCalled();
        expect(scrape).toHaveBeenCalledTimes(1);
    });

    it("releases queued searches when the user stops the turn", async () => {
        let now = 1_000_000;
        const fetch = vi.fn<typeof globalThis.fetch>()
            .mockResolvedValue(Response.json({ results: [item] }));
        const turn = new AbortController();
        let notifyWaiting!: () => void;
        const waiting = new Promise<void>((resolve) => { notifyWaiting = resolve; });
        const sleep = vi.fn(async (ms: number, signal?: AbortSignal) => {
            if (signal) {
                notifyWaiting();
                return new Promise<void>((_resolve, reject) => {
                    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
                });
            }
            now += ms;
        });
        const search = createWebSearch({ fetch, now: () => now, sleep });
        vi.mocked(scrape).mockResolvedValue(results());
        await search("first", { account });
        const pending = Promise.allSettled(Array.from({ length: 5 }, () =>
            search("queued", { account, signal: turn.signal })));
        await waiting;
        turn.abort();
        for (const result of await pending) {
            expect(result).toMatchObject({ status: "rejected", reason: { name: "AbortError" } });
        }

        await expect(search("new turn", {
            account: { ...account, fallback: { backend: "tavily", apiKey: "saved" } },
        })).resolves.toHaveLength(1);
        expect(fetch).not.toHaveBeenCalled();
        expect(now).toBe(1_002_000);
        expect(scrape).toHaveBeenCalledTimes(2);
    });

    it("spaces the next search from the actual start when a waiting timer wakes late", async () => {
        let now = 0;
        let wake!: () => void;
        const waits: number[] = [];
        const sleep = (ms: number) => new Promise<void>((resolve) => {
            waits.push(ms);
            wake = resolve;
        });
        const search = createWebSearch({ fetch: vi.fn(), now: () => now, sleep });
        vi.mocked(scrape).mockResolvedValue(results());
        await search("first", { account });
        const second = search("second", { account });
        await vi.waitFor(() => expect(waits).toEqual([2_000]));
        now = 10_000;
        wake();
        await second;
        const third = search("third", { account });
        await vi.waitFor(() => expect(waits).toEqual([2_000, 2_000]));
        now += 2_000;
        wake();
        await third;
        expect(scrape).toHaveBeenCalledTimes(3);
    });
});
