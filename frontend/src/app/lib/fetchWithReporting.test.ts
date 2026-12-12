import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { authenticatedFetch } from "./authEvents";
import { fetchWithReporting } from "./fetchWithReporting";

const reporting = vi.hoisted(() => ({
    release: vi.fn(),
    reportError: vi.fn(),
    markErrorHandled: vi.fn(),
    reportNetworkFailure: vi.fn(),
}));
vi.mock("./errorReporting", () => ({ ...reporting, trackPendingRequest: () => reporting.release }));
const dispatch = vi.fn<typeof fetch>();

beforeEach(() => {
    vi.clearAllMocks();
    dispatch.mockReset();
    vi.stubGlobal("fetch", dispatch);
});
afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

it("dispatches a validated Request once with its effective headers, method, body, and credentials", async () => {
    const original = new Request("https://example.test/api/projects", { method: "POST", body: "contents" });
    dispatch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await authenticatedFetch(original, { headers: { "x-header": "ok" } }, { operation: "projects.manage" });
    expect(dispatch).toHaveBeenCalledTimes(1);
    const [request, init] = dispatch.mock.calls[0]!;
    expect(init).toBeUndefined();
    expect(request).toBeInstanceOf(Request);
    const sent = request as Request;
    expect(sent.method).toBe("POST");
    expect(sent.headers.get("x-header")).toBe("ok");
    expect(sent.credentials).toBe("include");
    expect(await sent.text()).toBe("contents");
    expect(reporting.release).toHaveBeenCalledOnce();
});

it("resolves a relative URL against the document base", async () => {
    const base = document.createElement("base");
    base.href = "https://example.test/base/";
    document.head.append(base);
    try {
        dispatch.mockResolvedValueOnce(new Response());
        await fetchWithReporting("relative", {}, {});
        expect((dispatch.mock.calls[0][0] as Request).url).toBe("https://example.test/base/relative");
    } finally {
        base.remove();
    }
});

it("keeps a Request's explicit media type and other headers when applying a JSON default", async () => {
    const original = new Request("https://example.test/api/auth", {
        method: "POST",
        headers: [["cOnTeNt-TyPe", "application/problem+json"], ["X-Trace", "one"]],
        body: "{}",
    });
    dispatch.mockResolvedValueOnce(new Response());
    await fetchWithReporting(original, {}, { defaultJsonHeader: "Content-Type" });
    const sent = dispatch.mock.calls[0][0] as Request;
    expect(sent.headers.get("Content-Type")).toBe("application/problem+json");
    expect(sent.headers.get("X-Trace")).toBe("one");
});

it("reports malformed header defaults during request construction without dispatching", async () => {
    const error = await fetchWithReporting("/path", { headers: [["invalid header", "value"]] }, {
        defaultJsonHeader: "Accept",
        operation: "settings.profile",
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TypeError);
    expect(reporting.reportError).toHaveBeenCalledExactlyOnceWith(error, expect.objectContaining({
        tags: expect.objectContaining({ operation: "settings.profile" }),
    }));
    expect(dispatch).not.toHaveBeenCalled();
    expect(reporting.reportNetworkFailure).not.toHaveBeenCalled();
    expect(reporting.release).toHaveBeenCalledOnce();
});

it.each([
    ["http://[", {}],
    ["/path", { method: "GET", body: "invalid" }],
    ["/path", { headers: { "invalid header": "value" } }],
] as [string, RequestInit][])("keeps invalid request construction out of connectivity reporting", async (input, init) => {
    const error = await fetchWithReporting(input, init, { operation: "projects.manage" }).catch(e => e);
    expect(error).toBeInstanceOf(TypeError);
    expect(reporting.reportError).toHaveBeenCalledExactlyOnceWith(error, expect.objectContaining({
        tags: expect.objectContaining({ operation: "projects.manage" }),
    }));
    expect(dispatch).not.toHaveBeenCalled();
    expect(reporting.reportNetworkFailure).not.toHaveBeenCalled();
    expect(reporting.release).toHaveBeenCalledOnce();
});

it("keeps the original error when a silent retry fails during setup", async () => {
    const error = await fetchWithReporting("/path", { method: "GET", body: "invalid" }, { suppressFailure: () => true }).catch(e => e);
    expect(error).toBeInstanceOf(TypeError);
    expect(reporting.markErrorHandled).toHaveBeenCalledExactlyOnceWith(error);
    expect(reporting.reportError).not.toHaveBeenCalled();
    expect(reporting.reportNetworkFailure).not.toHaveBeenCalled();
});

it("honors cancellation inherited from a Request and preserves its custom reason", async () => {
    const controller = new AbortController();
    const original = new Request("https://example.test/api", { signal: controller.signal });
    const reason = new Error("navigation");
    dispatch.mockImplementation(async () => {
        controller.abort(reason);
        throw reason;
    });
    await expect(fetchWithReporting(original, {}, { operation: "projects.manage" })).rejects.toBe(reason);
    expect(reporting.reportNetworkFailure).not.toHaveBeenCalled();
    expect(reporting.release).toHaveBeenCalledOnce();
});

it("reports an opaque dispatch TypeError unchanged", async () => {
    const failure = new TypeError("different runtime wording");
    dispatch.mockRejectedValueOnce(failure);
    const url = new URL("https://example.test/api");
    await expect(fetchWithReporting(url, {}, { operation: "projects.manage" })).rejects.toBe(failure);
    expect(reporting.reportNetworkFailure).toHaveBeenCalledExactlyOnceWith(failure, {
        method: "GET", url: url.href, operation: "projects.manage", startedAt: expect.any(Number),
    });
    expect(reporting.release).toHaveBeenCalledOnce();
});

it("keeps a post-response session invalidation exception out of connectivity reporting", async () => {
    const failure = new TypeError("Failed to fetch");
    dispatch.mockResolvedValueOnce(new Response(null, { status: 401 }));
    vi.spyOn(window, "dispatchEvent").mockImplementation(() => { throw failure; });
    await expect(authenticatedFetch("/path", {}, { operation: "projects.manage" })).rejects.toBe(failure);
    expect(reporting.reportNetworkFailure).not.toHaveBeenCalled();
    expect(reporting.release).toHaveBeenCalledOnce();
});

it("allows absolute URLs without a document", async () => {
    vi.stubGlobal("document", undefined);
    dispatch.mockResolvedValueOnce(new Response());
    await fetchWithReporting("https://example.test/path", {}, {});
    expect((dispatch.mock.calls[0][0] as Request).url).toBe("https://example.test/path");
});
