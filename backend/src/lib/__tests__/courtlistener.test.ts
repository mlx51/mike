import { createClient } from "@supabase/supabase-js";
import { afterEach, expect, it, vi } from "vitest";
import {
    getCourtlistenerCaseOpinions,
    getCourtlistenerCases,
    verifyCourtlistenerCitations,
} from "../courtlistener";

const mocks = vi.hoisted(() => ({
    listFiles: vi.fn(),
    downloadFileIfAvailable: vi.fn(),
    guardedFetch: vi.fn(),
}));
vi.mock("../storage", () => mocks);
vi.mock("../mcp/client", () => mocks);

afterEach(() => {
    vi.resetAllMocks();
    vi.unstubAllEnvs();
});

it("orders bulk opinions by numeric ID and preserves literal text and decoded HTML", async () => {
    vi.stubEnv("COURTLISTENER_BULK_DATA_ENABLED", "true");
    mocks.listFiles.mockResolvedValue(["123/10000.json", "123/9999.json"]);
    mocks.downloadFileIfAvailable.mockImplementation(async (key: string) =>
        Buffer.from(JSON.stringify(key.endsWith("/9999.json")
            ? { id: 9999, url: "/first", plainText: "if x < 5 and y > 3" }
            : { id: 10000, url: "/second", html: "<p>42 U.S.C. &sect; 1983 &amp;lt; &#x1F4CB;</p>" })),
    );
    const result = await getCourtlistenerCaseOpinions({ clusterId: 123 });
    expect(result).toMatchObject({
        url: "https://www.courtlistener.com/first",
        opinions: [
            { opinionId: 9999, text: "if x < 5 and y > 3" },
            { opinionId: 10000, text: "42 U.S.C. § 1983 &lt; 📋" },
        ],
    });
});

it("keeps full opinions for cached quote verification and later opinions in the same case", async () => {
    vi.stubEnv("COURTLISTENER_BULK_DATA_ENABLED", "false");
    const text = "x".repeat(55_000) + " end of opinion";
    const html = `<p>${text}</p>`;
    mocks.guardedFetch.mockResolvedValue(Response.json({ results: [
        { id: 1, html, url: "/api/opinion/1", absolute_url: "/opinion/123" },
        { id: 2, plain_text: "A < B and C > D" },
    ] }));
    const { cases } = await getCourtlistenerCases({ clusterIds: [123], apiToken: "token" });
    expect(cases[0]).toMatchObject({
        url: "https://www.courtlistener.com/opinion/123",
        opinions: [{ text, html }, { text: "A < B and C > D" }],
    });
});

it.each([
    ["121 S.Ct. 525", "S. Ct."],
    ["410 U. S. 113", "U.S."],
    ["347 US 483", "U.S."],
    ["123 F. 3d 456", "F.3d"],
])("matches bulk reporter variants without an API token for %s", async (citation, reporter) => {
    vi.stubEnv("COURTLISTENER_BULK_DATA_ENABLED", "true");
    const db = createClient("https://supabase.test", "key", {
        auth: { persistSession: false, autoRefreshToken: false },
        global: {
            fetch: async (input) => {
                const url = new URL(input instanceof Request ? input.url : input);
                if (url.pathname.endsWith("cluster_index")) {
                    return Response.json([{ id: 7, case_name: "Correct" }, { id: 8, case_name: "Other" }]);
                }
                const rows = [{ id: 1, reporter, cluster_id: 7 }, { id: 2, reporter: "Other", cluster_id: 8 }];
                const filter = url.searchParams.get("reporter");
                if (url.searchParams.has("id")) return Response.json([]);
                return Response.json(rows.filter((row) => !filter || filter === `eq.${row.reporter}`));
            },
        },
    });
    expect(await verifyCourtlistenerCitations({ db, citations: [citation] })).toMatchObject({
        results: [{ status: "ok", clusters: [{ id: 7 }] }],
    });
    expect(mocks.guardedFetch).not.toHaveBeenCalled();
});

it("verifies every authority in batches without cutting a citation in half", async () => {
    const citations = Array.from({ length: 300 }, (_, i) => `410 U.S. ${i + 1}`);
    const batches: string[][] = [];
    mocks.guardedFetch.mockImplementation(async (_url, init) => {
        const batch = init.body.get("text").split("\n");
        batches.push(batch);
        return Response.json(batch.map((citation: string) => ({ citation, status: "ok" })));
    });
    const result = await verifyCourtlistenerCitations({ citations, apiToken: "token" });
    expect(result).toMatchObject({ citationsSubmitted: 300 });
    expect(batches.map((batch) => batch.length)).toEqual([250, 50]);
    expect(batches.flat()).toEqual(citations);
    expect(result).toHaveProperty("results.length", 300);
});
