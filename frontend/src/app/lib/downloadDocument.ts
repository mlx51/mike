import { getDocumentFile } from "./mikeApi";
import { authenticatedFetch } from "./authEvents";
import { HttpError, readHttpFailure } from "./httpFailure";
import { reportFlowFailure } from "./userFacingError";

/** Share HTTP and body-read reporting across document previews and chat downloads. */
export async function readDocumentResponse<T>(
    url: string,
    read: (response: Response) => Promise<T>,
    signal?: AbortSignal,
): Promise<T> {
    // Dispatch failures are already accounted for by authenticatedFetch.
    const response = await authenticatedFetch(url, { signal }, { operation: "documents.open" });
    try {
        signal?.throwIfAborted();
        if (!response.ok) {
            const failure = await readHttpFailure(response);
            throw new HttpError({ ...failure, message: `HTTP ${response.status}` });
        }
        return await read(response);
    } catch (error) {
        if (!signal?.aborted) {
            reportFlowFailure({ operation: "documents.open", method: "GET", path: url, error });
        }
        throw error;
    }
}

/** Download bytes with consistent filename handling and object-URL cleanup. */
export function downloadBlob(blob: Blob, filename: string) {
    const url = URL.createObjectURL(blob);
    try {
        const link = document.createElement("a");
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        try { link.click(); } finally { link.remove(); }
    } finally {
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
}

export async function downloadDocumentFile(documentId: string, versionId?: string | null, filename = "document") {
    const file = await getDocumentFile(documentId, versionId);
    downloadBlob(file.blob, file.filename || filename);
}
