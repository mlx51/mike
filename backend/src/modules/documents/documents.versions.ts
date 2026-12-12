import {
    captureInlineDocumentCleanup,
    completeInlineDocumentCleanup,
} from "./documents.cleanupJobs";
import { copyDocumentVersionFiles } from "./documents.copyFiles";
import { createDocumentVersion } from "./documents.lifecycle";
// Version lifecycle for documents: listing, creating one from another
// document's bytes, renaming, and deleting versions.
//
// Uploading bytes is NOT here: browser clients create versions through the
// direct object-storage upload-session protocol (modules/uploads), and the
// former multipart endpoints answer 410.

import { AppError } from "../../lib/appError";
import { reportError } from "../../lib/observability/sentry";
import {
    downloadFile,
    uploadFile,
    versionStorageKey,
} from "../../lib/storage";
import { convertedPdfKey, docxToPdf } from "../../lib/convert";
import { enqueueConversion } from "../../lib/queue/conversionQueue";
import { contentSha256, loadActiveVersion, type ActiveVersion } from "../../lib/documentVersions";
import { enqueueStorageCleanup } from "../../lib/dbq/enqueue";
import { canManageDocument } from "../../lib/access";
import { can, DOCUMENT_EDIT_FORBIDDEN } from "../../lib/permissions";
import {
    documentSuffix,
    documentVersionFilename,
    shouldConvertToPdf,
} from "../../lib/documentTypes";
import { deleteDocumentAndVersionFiles, type Db } from "./documents.shared";
import { ensureDocumentAccess } from "./documents.access";

// ---------------------------------------------------------------------------
// Versions list
// ---------------------------------------------------------------------------

export async function listVersions(
    documentId: string,
    userId: string,
    userEmail: string | undefined,
    db: Db,
): Promise<
    | { ok: true; current_version_id: string | null; versions: unknown[] }
    | { ok: false; detail: string }
> {
    const access = await ensureDocumentAccess(
        documentId,
        userId,
        userEmail,
        db,
        {
            select:
                "id, current_version_id, user_id, project_id, org_id, skill_id",
        },
    );
    if (!access.ok) return { ok: false, detail: "Document not found" };

    const { data: rows } = await db
        .from("document_versions")
        .select(
            "id, version_number, source, created_at, filename, file_type, size_bytes, page_count, textless_page_count, deleted_at, deleted_by",
        )
        .eq("document_id", documentId)
        .order("created_at", { ascending: true });

    return {
        ok: true,
        current_version_id: access.doc.current_version_id ?? null,
        versions: rows ?? [],
    };
}

// ---------------------------------------------------------------------------
// Create version from another document
// ---------------------------------------------------------------------------

type VersionCopyParams = {
    documentId: string;
    sourceDocumentId: string;
    requestedFilename: string | null;
    userId: string;
    userEmail: string | undefined;
};

type VersionCopyRefusal = {
    ok: false;
    kind:
        | "target_not_found"
        | "target_forbidden"
        | "source_not_found"
        | "source_forbidden"
        | "source_changed"
        | "source_no_active"
        | "source_bytes";
    detail: string;
};

type VersionCopy = { ok: true; willDeleteSource: boolean; active: ActiveVersion };

async function loadVersionCopy(
    { documentId, sourceDocumentId, userId, userEmail }: VersionCopyParams,
    db: Db,
    expected?: VersionCopy,
): Promise<VersionCopy | VersionCopyRefusal> {
    const targetAccess = await ensureDocumentAccess(
        documentId,
        userId,
        userEmail,
        db,
    );
    // Adding a version mutates the target, so read access is not enough:
    // a viewer-only skill share must not be able to write into it.
    if (!targetAccess.ok)
        return {
            ok: false,
            kind: "target_not_found",
            detail: "Document not found",
        };
    // Same split as the version routes: a Viewer who can open the target is
    // refused with the reason, not told the document vanished.
    if (!can(targetAccess.projectRole, "content.edit"))
        return {
            ok: false,
            kind: "target_forbidden",
            detail: DOCUMENT_EDIT_FORBIDDEN,
        };
    const targetDoc = targetAccess.doc;

    const sourceAccess = await ensureDocumentAccess(
        sourceDocumentId,
        userId,
        userEmail,
        db,
    );
    if (!sourceAccess.ok)
        return {
            ok: false,
            kind: "source_not_found",
            detail: "Source document not found",
        };
    const sourceDoc = sourceAccess.doc;
    const willDeleteSource =
        (sourceDoc.project_id &&
            targetDoc.project_id &&
            sourceDoc.project_id === targetDoc.project_id) ||
        (!sourceDoc.project_id &&
            !targetDoc.project_id &&
            sourceDoc.user_id === userId &&
            targetDoc.user_id === userId);
    // A move destroys the source. Apply the same current permissions as DELETE
    // before copying any bytes, even when the caller originally uploaded it.
    if (willDeleteSource && !canManageDocument(sourceAccess, sourceDoc)) {
        return {
            ok: false,
            kind: "source_forbidden",
            detail: "You do not have permission to move the source document into a version.",
        };
    }

    const active = await loadActiveVersion(sourceDocumentId, db);
    if (!active)
        return {
            ok: false,
            kind: "source_no_active",
            detail: "Source document has no active version.",
        };
    // Replacing an existing version keeps its ID but changes its storage key.
    if (expected && (willDeleteSource !== expected.willDeleteSource ||
        active.id !== expected.active.id || active.storage_path !== expected.active.storage_path)) {
        return {
            ok: false,
            kind: "source_changed",
            detail: "The source document changed during the copy. Refresh and try again.",
        };
    }
    return { ok: true, willDeleteSource, active };
}

export async function createVersionFromDocument(
    params: VersionCopyParams,
    db: Db,
): Promise<
    | { ok: true; version: unknown }
    | VersionCopyRefusal
    // Internal failures carry the cause as an AppError: the route hands it to
    // sendInternalError, which reports it once with the kind and the code
    // (a failed RPC's SQLSTATE, a storage SDK's error) on the event.
    | {
          ok: false;
          kind: "storage_write" | "version_insert" | "source_delete";
          detail: string;
          error: AppError;
      }
> {
    const { documentId, sourceDocumentId, requestedFilename, userId } = params;
    const initial = await loadVersionCopy(params, db);
    if (!initial.ok) return initial;
    const { willDeleteSource, active } = initial;
    const sourceType = active.file_type ?? "";

    const bytes = await downloadFile(active.storage_path);
    if (!bytes)
        return {
            ok: false,
            kind: "source_bytes",
            detail: "Source document bytes not available.",
        };

    const filename =
        requestedFilename && requestedFilename.trim()
            ? documentVersionFilename(requestedFilename, active)
            : active.filename?.trim() || "Untitled document";
    const suffix = sourceType || documentSuffix(filename);
    const versionSlug = crypto.randomUUID().replace(/-/g, "");
    const key = versionStorageKey(userId, documentId, versionSlug, filename);
    let pdfStoragePath: string | null = null;

    try {
        ({ pdfStoragePath } = await copyDocumentVersionFiles({
            source: { ...active, file_type: suffix },
            storagePath: key,
            pdfStoragePath: convertedPdfKey(userId, documentId, versionSlug),
            transport: "download",
            rendition: "optional",
            sourceBytes: bytes,
        }));
    } catch (e) {
        return {
            ok: false,
            kind: "storage_write",
            detail: "Failed to create new version.",
            error:
                e instanceof AppError
                    ? e
                    : new AppError(
                          "storage.copy_failed",
                          "[versions/copy] storage write failed",
                          { cause: e },
                      ),
        };
    }

    let deferConversion = false;
    if (suffix === "pdf") {
        pdfStoragePath = key;
    } else if (!active.pdf_storage_path && shouldConvertToPdf(suffix)) {
        // Only reached when the source has no rendition to copy — this is the
        // one branch of the copy flow that pays for LibreOffice, so it's the
        // branch the conversion queue takes over when the flag is on.
        if (process.env.ASYNC_DOCUMENT_CONVERSION === "true") {
            deferConversion = true;
        } else {
            try {
                const pdfBuf = await docxToPdf(Buffer.from(bytes));
                const pdfKey = convertedPdfKey(userId, documentId, versionSlug);
                await uploadFile(
                    pdfKey,
                    pdfBuf.buffer.slice(
                        pdfBuf.byteOffset,
                        pdfBuf.byteOffset + pdfBuf.byteLength,
                    ) as ArrayBuffer,
                    "application/pdf",
                );
                pdfStoragePath = pdfKey;
            } catch (err) {
                // Non-fatal: the version keeps its source without a rendition.
                // docxToPdf throws a conversion.* AppError, so the report
                // names the kind; the same object is logged so the console
                // bridge files no second event.
                reportError(err, {
                    level: "warning",
                    tags: { stage: "docx-to-pdf" },
                    extra: { document_id: documentId },
                });
                console.error(
                    "[versions/copy] Office→PDF conversion failed",
                    { error: err },
                );
            }
        }
    }

    // Copying and conversion can outlast a grant or a concurrent edit.
    const current = await loadVersionCopy(params, db, initial);
    if (!current.ok) {
        const keys = pdfStoragePath && pdfStoragePath !== key ? [key, pdfStoragePath] : [key];
        await enqueueStorageCleanup(db, keys);
        return current;
    }

    const { data: versionRow, error: verErr } = await createDocumentVersion(
        db,
        {
            document_id: documentId,
            storage_path: key,
            pdf_storage_path: pdfStoragePath,
            source: "user_upload",

            filename: filename,
            file_type: sourceType || null,
            size_bytes: active.size_bytes ?? bytes.byteLength,
            page_count: active.page_count,
            textless_page_count: active.textless_page_count,
            content_sha256: contentSha256(bytes),
        },
    );
    if (verErr || !versionRow) {
        return {
            ok: false,
            kind: "version_insert",
            detail: "Failed to record new version.",
            error: new AppError(
                "db.rpc_failed",
                "[versions/copy] insert failed",
                { cause: verErr ?? new Error("version_insert_returned_no_data") },
            ),
        };
    }

    if (deferConversion) {
        await enqueueConversion({
            documentId,
            versionId: versionRow.id as string,
            userId,
            storagePath: key,
            fileType: suffix,
            pdfKey: convertedPdfKey(userId, documentId, versionSlug),
            finalizeDocumentStatus: false,
        });
    }

    // Inline indexing or conversion queueing may take time after the target
    // commits. If the move is no longer safe, keep the successful copy.
    if (willDeleteSource && (await loadVersionCopy(params, db, initial)).ok) {
        const { error: deleteErr } = await deleteDocumentAndVersionFiles(
            db,
            sourceDocumentId,
            active.id,
        );
        if (deleteErr) {
            return {
                ok: false,
                kind: "source_delete",
                detail: "Failed to delete source document.",
                error: new AppError(
                    "db.query_failed",
                    "[versions/copy] source document delete failed",
                    { cause: deleteErr },
                ),
            };
        }
    }

    const {
        id,
        version_number,
        source,
        created_at,
        filename: savedFilename,
    } = versionRow;
    return {
        ok: true,
        version: {
            id,
            version_number,
            source,
            created_at,
            filename: savedFilename,
        },
    };
}

// ---------------------------------------------------------------------------
// Rename a version
// ---------------------------------------------------------------------------

export async function renameVersion(
    params: {
        documentId: string;
        versionId: string;
        rawFilename: unknown;
        userId: string;
        userEmail: string | undefined;
    },
    db: Db,
): Promise<
    | { ok: true; version: unknown }
    | { ok: false; detail: string; status?: number }
> {
    const { documentId, versionId, rawFilename, userId, userEmail } = params;

    const access = await ensureDocumentAccess(
        documentId,
        userId,
        userEmail,
        db,
    );
    // A document a Viewer can open has not disappeared — say so, instead of
    // reporting the read-only tier as a missing row.
    if (!access.ok) return { ok: false, detail: "Document not found" };
    if (!can(access.projectRole, "content.edit"))
        return { ok: false, status: 403, detail: DOCUMENT_EDIT_FORBIDDEN };

    if (typeof rawFilename !== "string" || !rawFilename.trim())
        return { ok: false, status: 400, detail: "Filename is required" };

    const { data: source, error: sourceError } = await db
        .from("document_versions")
        .select("filename, file_type")
        .eq("id", versionId)
        .eq("document_id", documentId)
        .is("deleted_at", null)
        .maybeSingle();
    if (sourceError) throw sourceError;
    if (!source) return { ok: false, detail: "Version not found" };
    const filename = documentVersionFilename(rawFilename, source);

    const { data: updated, error } = await db
        .from("document_versions")
        .update({ filename })
        .eq("id", versionId)
        .eq("document_id", documentId)
        .is("deleted_at", null)
        .select(
            "id, version_number, source, created_at, filename, file_type, size_bytes, page_count, textless_page_count",
        )
        .single();
    if (error || !updated) {
        return { ok: false, detail: "Version not found" };
    }
    return { ok: true, version: updated };
}

// ---------------------------------------------------------------------------
// Delete a version
// ---------------------------------------------------------------------------

export async function deleteVersion(
    documentId: string,
    versionId: string,
    userId: string,
    userEmail: string | undefined,
    db: Db,
): Promise<
    | { ok: true; payload: Record<string, unknown> }
    | {
          ok: false;
          kind:
              | "doc_not_found"
              | "version_not_found"
              | "only_version"
              | "version_forbidden";
          detail: string;
      }
    // Every DB failure on this path is an opaque internal error — the route
    // hands the raw error to sendInternalError rather than echoing it.
    | { ok: false; kind: "db"; error: unknown }
> {
    const access = await ensureDocumentAccess(
        documentId,
        userId,
        userEmail,
        db,
        {
            select: "id, user_id, project_id, org_id, skill_id, current_version_id",
        },
    );
    // Deleting a version is creator-scoped (with the admin heir once the
    // creator's account is gone) AND needs current content.edit, so a creator
    // downgraded to Viewer cannot prune history (canManageDocument). Skill
    // documents are the exception: an editor on the skill share manages
    // its versions too. Versions carry no author column, so the scope is the
    // document's creator, who manages that document's history.
    //
    // Same split as the whole-document DELETE: a caller with no verdict is
    // told the row does not exist, and a caller who can open the document but
    // not delete this version is REFUSED by name. Collapsing both into 404
    // told a Viewer their version had vanished.
    if (!access.ok)
        return {
            ok: false,
            kind: "doc_not_found",
            detail: "Document not found",
        };
    if (!canManageDocument(access, access.doc))
        return {
            ok: false,
            kind: "version_forbidden",
            detail: "You do not have permission to delete this version.",
        };
    const keys = await captureInlineDocumentCleanup(db, {
        versionIds: [versionId],
    });
    const { data, error } = await db.rpc("delete_document_version", {
        p_document_id: documentId,
        p_version_id: versionId,
        p_actor_id: userId,
    });
    if (error) return { ok: false, kind: "db", error };
    if (data?.kind === "only_version")
        return {
            ok: false,
            kind: "only_version",
            detail: "Cannot delete the only document version.",
        };
    if (data?.kind === "doc_not_found")
        return {
            ok: false,
            kind: "doc_not_found",
            detail: "Document not found",
        };
    if (data?.kind === "version_not_found")
        return {
            ok: false,
            kind: "version_not_found",
            detail: "Version not found",
        };
    if (!data?.deleted_version_id)
        return {
            ok: false,
            kind: "db",
            error: new Error("version_delete_returned_no_data"),
        };
    await completeInlineDocumentCleanup(db, keys);
    return { ok: true, payload: data };
}
