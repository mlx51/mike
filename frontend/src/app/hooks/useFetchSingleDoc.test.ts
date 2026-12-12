import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useFetchSingleDoc } from "./useFetchSingleDoc";

const send = vi.fn<typeof fetch>();
const reporting = vi.hoisted(() => ({
    reportError: vi.fn(),
    reportNetworkFailure: vi.fn(),
}));
vi.mock("@/app/lib/errorReporting", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/app/lib/errorReporting")>();
    reporting.reportNetworkFailure.mockImplementation(actual.markErrorHandled);
    return { ...actual, ...reporting };
});
beforeEach(() => {
    send.mockReset();
    vi.stubGlobal("fetch", send);
    vi.clearAllMocks();
});
afterEach(() => vi.unstubAllGlobals());
const pdf = () =>
    new Response(new Uint8Array([1, 2]), {
        headers: { "Content-Type": "application/pdf" },
    });

it("does not refetch stable inputs, refreshes revisions, and clears a closed document", async () => {
    send.mockImplementation(async () => pdf());
    const { result, rerender } = renderHook(
        ({ id, revision }) => useFetchSingleDoc(id, "v1", null, revision),
        { initialProps: { id: "d1" as string | null, revision: "r1" } },
    );
    await waitFor(() => expect(result.current.result?.type).toBe("pdf"));
    const loaded = result.current.result;
    rerender({ id: "d1", revision: "r1" });
    expect(result.current.result).toBe(loaded);
    expect(send).toHaveBeenCalledTimes(1);
    rerender({ id: "d1", revision: "r2" });
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.loading).toBe(false));
    rerender({ id: null, revision: "r2" });
    expect(result.current.result).toBeNull();
    expect(result.current.error).toBeNull();
});

it("aborts superseded downloads and ignores late results", async () => {
    let finish!: (response: Response) => void;
    send
        .mockReturnValueOnce(
            new Promise((resolve) => {
                finish = resolve;
            }),
        )
        .mockImplementation(async () => pdf());
    const { result, rerender, unmount } = renderHook(
        ({ version }) => useFetchSingleDoc("d1", version),
        { initialProps: { version: "v1" } },
    );
    const oldSignal = (send.mock.calls[0][0] as Request).signal;
    rerender({ version: "v2" });
    expect(oldSignal?.aborted).toBe(true);
    await waitFor(() => expect(result.current.result?.type).toBe("pdf"));
    const latest = result.current.result;
    await act(async () =>
        finish(
            new Response("old spreadsheet", {
                headers: { "Content-Type": "application/vnd.ms-excel" },
            }),
        ),
    );
    expect(result.current.result).toBe(latest);
    const latestSignal = (send.mock.calls[1][0] as Request).signal;
    unmount();
    expect(latestSignal?.aborted).toBe(true);
});

it("reports a 5xx under documents.open with its request id, and keeps the generic message", async () => {
    send.mockResolvedValue(
        new Response("boom", {
            status: 500,
            headers: { "x-request-id": "11111111-2222-4333-8444-555555555555" },
        }),
    );
    const { result } = renderHook(() => useFetchSingleDoc("d1"));
    await waitFor(() => expect(result.current.error).toBe("Failed to load document."));
    expect(reporting.reportError).toHaveBeenCalledTimes(1);
    expect(reporting.reportError.mock.calls[0]![1]).toMatchObject({
        tags: {
            component: "mike-api",
            operation: "documents.open",
            http_method: "GET",
            http_status: 500,
            request_id: "11111111-2222-4333-8444-555555555555",
        },
    });
});

it("does not report a 4xx answer", async () => {
    send.mockResolvedValue(new Response("gone", { status: 404 }));
    const { result } = renderHook(() => useFetchSingleDoc("d1"));
    await waitFor(() => expect(result.current.error).toBe("Failed to load document."));
    expect(reporting.reportError).not.toHaveBeenCalled();
    expect(reporting.reportNetworkFailure).not.toHaveBeenCalled();
});

it("does not duplicate a document failure already reported by the backend", async () => {
    send.mockResolvedValue(Response.json({
        code: "upstream_unavailable", reporting_owner: "backend", detail: "PRIVATE_DIAGNOSTIC",
    }, { status: 503 }));
    const { result } = renderHook(() => useFetchSingleDoc("d1"));
    await waitFor(() => expect(result.current.error).toBe("Failed to load document."));
    expect(reporting.reportError).not.toHaveBeenCalled();
});

it("hands a request that never got a response to the network reporter", async () => {
    const failure = new TypeError("Failed to fetch");
    send.mockRejectedValue(failure);
    const { result } = renderHook(() => useFetchSingleDoc("d1", "v1"));
    await waitFor(() => expect(result.current.error).toBe("Failed to load document."));
    expect(reporting.reportNetworkFailure).toHaveBeenCalledWith(failure, {
        method: "GET",
        url: new URL("/api/single-documents/d1/display?version_id=v1", document.baseURI).href,
        operation: "documents.open",
        startedAt: expect.any(Number),
    });
    expect(reporting.reportError).not.toHaveBeenCalled();
});

it("does not report or set an error for a download it aborted itself", async () => {
    send.mockImplementation(
        (request) =>
            new Promise((_resolve, reject) => {
                (request as Request).signal.addEventListener("abort", () =>
                    reject(new DOMException("Aborted", "AbortError")),
                );
            }),
    );
    const { result, unmount } = renderHook(() => useFetchSingleDoc("d1"));
    unmount();
    await act(async () => {});
    expect(result.current.error).toBeNull();
    expect(reporting.reportError).not.toHaveBeenCalled();
    expect(reporting.reportNetworkFailure).not.toHaveBeenCalled();
});

it("reports a PDF body read failure as a document fault after a successful response", async () => {
    const failure = new TypeError("Failed to fetch");
    const response = pdf();
    vi.spyOn(response, "arrayBuffer").mockRejectedValue(failure);
    send.mockResolvedValue(response);
    const { result } = renderHook(() => useFetchSingleDoc("d1"));
    await waitFor(() => expect(result.current.error).toBe("Failed to load document."));
    expect(reporting.reportNetworkFailure).not.toHaveBeenCalled();
    expect(reporting.reportError).toHaveBeenCalledWith(failure, expect.objectContaining({
        tags: expect.objectContaining({ operation: "documents.open" }),
    }));
});
