import { afterEach, describe, expect, it, vi } from "vitest";
import {
    createUploadDocumentHandler,
    UploadBatchError,
    uploadFilesWithSessionCore,
    type UploadProgress,
} from "./uploadSessionClient";

const files = ["a", "b"].map((clientId) => ({
    clientId,
    file: new File([clientId], "contract.pdf"),
}));

type Status = "pending_upload" | "processing" | "completed" | "error";

function snapshot(first: Status, second: Status) {
    return {
        session: {
            id: "batch",
            status: first === "completed" && second === "completed" ? "completed" : "processing",
        },
        files: files.map(({ clientId, file }, index) => {
            const status = index ? second : first;
            return {
                id: clientId,
                client_id: clientId,
                filename: file.name,
                status,
                result: status === "completed" ? { id: clientId } : null,
                error_code: status === "error" ? "processing_failed" : null,
                upload: { method: "PUT", url: `https://storage.test/${clientId}`, headers: {} },
            };
        }),
    };
}

function upload(
    poll: () => ReturnType<typeof snapshot>,
    options: {
        signal?: AbortSignal;
        retry?: boolean;
        onProgress?: (progress: UploadProgress<{ id: string }>) => void;
    } = {},
) {
    return uploadFilesWithSessionCore<{ id: string }>({
        purpose: "document_create",
        destination: { scope: "standalone" },
        files,
        signal: options.signal,
        onProgress: options.onProgress,
        transport: {
            async apiRequest<T>(path: string, init?: RequestInit) {
                if (init?.method === "DELETE") return undefined as T;
                if (path === "/upload-sessions") return snapshot("pending_upload", "pending_upload") as T;
                // Concurrent completion responses may arrive out of order.
                if (path.endsWith("/a/complete")) return snapshot("completed", "processing") as T;
                if (path.endsWith("/b/complete")) return snapshot("pending_upload", "processing") as T;
                if (path === "/upload-sessions/batch") return poll() as T;
                throw new Error(`Unexpected path ${path}`);
            },
            fetchStorage: async () => new Response(null),
            shouldRetryControlRequest: () => !!options.retry,
        },
    });
}

describe("upload accounting", () => {
    afterEach(() => vi.useRealTimers());

    it("delivers each document once per batch across progress and final results", () => {
        const receive = vi.fn();
        const deliver = createUploadDocumentHandler(receive);
        const first = { id: "a", filename: "contract.pdf" };
        const second = { id: "b", filename: "contract.pdf" };
        deliver([first]);
        deliver([{ ...first }]);
        deliver([{ ...first }, second, { ...second }]);
        expect(receive.mock.calls).toEqual([[[first]], [[second]]]);

        const nextBatch = createUploadDocumentHandler(receive);
        nextBatch([first, second]);
        expect(receive).toHaveBeenLastCalledWith([first, second]);
    });

    it("retains confirmed files in input order if a status request fails", async () => {
        const progress: string[] = [];
        const result = upload(() => { throw new Error("Session unavailable"); }, {
            onProgress: (file) => {
                if (file.clientId === "a") progress.push(file.status);
            },
        });

        await expect(result).rejects.toBeInstanceOf(UploadBatchError);
        await expect(result).rejects.toMatchObject({
            outcomes: [
                { clientId: "a", status: "completed", result: { id: "a" } },
                { clientId: "b", status: "error", result: null },
            ],
        });
        expect(progress).toEqual(["pending", "uploading", "uploaded", "completed"]);
    });

    it("times out only unconfirmed files when every status poll fails", async () => {
        vi.useFakeTimers();
        const result = upload(() => { throw new Error("Offline"); }, { retry: true });
        await vi.advanceTimersByTimeAsync(31 * 60_000);
        await expect(result).resolves.toMatchObject([
            { clientId: "a", status: "completed", result: { id: "a" } },
            { clientId: "b", status: "error", errorCode: "processing_timeout" },
        ]);
    });

    it("allows worker retries while publishing each confirmed document once", async () => {
        vi.useFakeTimers();
        const completed: string[] = [];
        let polls = 0;
        const result = upload(() => snapshot("completed", ++polls === 1 ? "error" : "completed"), {
            onProgress: (file) => {
                if (file.status === "completed") completed.push(file.clientId);
            },
        });
        await vi.runAllTimersAsync();
        await expect(result).resolves.toMatchObject([{ status: "completed" }, { status: "completed" }]);
        expect(completed).toEqual(["a", "b"]);
    });

    it("releases each backoff listener and honours cancellation while waiting", async () => {
        vi.useFakeTimers();
        const controller = new AbortController();
        const signal = controller.signal;
        const add = vi.spyOn(signal, "addEventListener");
        const remove = vi.spyOn(signal, "removeEventListener");
        const poll = vi.fn(() => snapshot("completed", "processing"));
        const result = upload(poll, { signal });
        await vi.advanceTimersByTimeAsync(10_000);
        expect(poll.mock.calls.length).toBeGreaterThan(2);
        expect(add.mock.calls.length - remove.mock.calls.length).toBe(1);
        controller.abort();
        await expect(result).rejects.toMatchObject({ name: "AbortError" });
        expect(vi.getTimerCount()).toBe(0);
    });
});
