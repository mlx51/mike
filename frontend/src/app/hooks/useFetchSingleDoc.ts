"use client";

import { useEffect, useMemo, useState } from "react";
import { API_BASE } from "@/app/lib/mikeApi";
import { readDocumentResponse } from "@/app/lib/downloadDocument";

/**
 * PdfView's loader. /display returns PDF bytes (a stored or on-demand PDF
 * rendition) for the files PdfView shows. Anything else is reported as
 * "docx" so a caller can route it to DocxView. Spreadsheets and .docx files
 * read their raw bytes from /file instead (see useFetchDocxBytes).
 */
export type DocResult =
    | { type: "pdf"; buffer: ArrayBuffer }
    | { type: "docx" }
    | null;

async function readPreview(response: Response): Promise<DocResult> {
    if (response.headers.get("content-type")?.includes("application/pdf")) {
        return { type: "pdf", buffer: await response.arrayBuffer() };
    }
    // Drain non-PDF content so the connection can be reused.
    await response.arrayBuffer().catch(() => {});
    return { type: "docx" };
}

export function useFetchSingleDoc(
    documentId: string | null | undefined,
    versionId?: string | null,
    displayUrl?: string | null,
    refetchKey?: number | string,
) {
    const request = useMemo(() => {
        if (!documentId) return null;
        const qs = versionId
            ? `?version_id=${encodeURIComponent(versionId)}`
            : "";
        return {
            url: displayUrl ?? `${API_BASE}/single-documents/${documentId}/display${qs}`,
            refetchKey,
        };
    }, [displayUrl, documentId, versionId, refetchKey]);
    const [preview, setPreview] = useState<{
        request: NonNullable<typeof request>;
        result: DocResult;
        error: string | null;
    } | null>(null);
    // Release the old buffer before committing a different document or revision.
    if (preview && preview.request !== request) setPreview(null);

    useEffect(() => {
        if (!request) return;
        const controller = new AbortController();
        const { signal } = controller;
        void readDocumentResponse(request.url, readPreview, signal)
            .then((result) => {
                if (!signal.aborted) setPreview({ request, result, error: null });
            })
            .catch(() => {
                if (!signal.aborted) setPreview({ request, result: null, error: "Failed to load document." });
            });

        return () => controller.abort();
    }, [request]);

    return {
        result: preview?.result ?? null,
        loading: request !== null && preview === null,
        error: preview?.error ?? null,
    };
}
