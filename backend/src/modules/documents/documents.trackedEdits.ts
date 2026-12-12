// Tracked-change edits to a stored .docx: the edits become a new, active
// document version with one document_edits row per change, which the user
// later accepts or rejects. As with playbook reviews, one RPC publishes
// the edits and version only if the document still matches the source.
// The one exception is a document the same answer generated and has not yet
// handed over: its edits are made outright (`untracked`).

import crypto from "node:crypto";
import type { DocEditReplay, EditAnnotation } from "@mike/contracts";
import { can, ensureDocAccess } from "../../lib/access";
import {
  acceptAllDocxRevisions,
  applyDocxEdits,
  type DocxEdit,
} from "../../lib/docxEditEngine";
import { contentSha256, loadActiveVersion } from "../../lib/documentVersions";
import { buildDownloadUrl } from "../../lib/downloadTokens";
import { deleteFileBestEffort, downloadFile, uploadFile } from "../../lib/storage";
import { reportError } from "../../lib/observability/sentry";
import type { Db } from "../../lib/supabase";
import { profileAttributionName } from "../../lib/userLookup";
import { logError } from "../../lib/log";
import { safeError } from "../../lib/safeError";
import { processDocumentTextInline } from "./documents.indexing";
import {
  captureInlineVersionUpdateCleanup,
  completeInlineDocumentCleanup,
} from "./documents.cleanupJobs";

/**
 * Resolve the current .docx bytes for a document, preferring the active
 * tracked-changes version if one exists, else the original upload.
 */
export async function loadCurrentVersionBytes(
  documentId: string,
  db: Db,
  versionId?: string | null,
): Promise<{ bytes: Buffer; storage_path: string } | null> {
  const active = await loadActiveVersion(documentId, db, versionId);
  if (!active) return null;
  const raw = await downloadFile(active.storage_path);
  if (!raw) return null;
  return { bytes: Buffer.from(raw), storage_path: active.storage_path };
}

const documentChanged = {
  ok: false,
  error: "This document changed. Read the latest version and try again.",
} as const;

export async function applyTrackedEditsToDocument(params: {
  documentId: string;
  userId: string;
  /**
   * The caller's authenticated email, needed to resolve direct (email-keyed)
   * grants in the write check below. Without it only creator and
   * organization access count, which fails closed.
   */
  userEmail?: string | null;
  edits: DocxEdit[];
  db: Db;
  /** A long-running review must not apply suggestions to a newer document. */
  expectedVersion?: { id: string; storagePath: string };
  /**
   * If provided, append these edits to the existing turn-scoped version
   * (publishes a new file and reuses the document_versions row) instead
   * of creating a new version. Used to collapse multiple
   * edit_document tool calls within a single assistant turn into one
   * version.
   */
  reuseVersion?: {
    versionId: string;
    versionNumber: number;
    storagePath: string;
  };
  /**
   * Make the edits outright in `reuseVersion`: the version is rewritten with
   * every change accepted and no document_edits rows. For a document the
   * same answer generated, which nobody else has seen. If the version has
   * moved on since (the user saved over it, a review added a version), the
   * edits are tracked in a new version as usual.
   */
  untracked?: boolean;
  /**
   * The assistant turn's signal. Checked once the edit is computed and before
   * anything is written: a turn stopped while the source was downloading
   * publishes no new version.
   */
  signal?: AbortSignal;
}): Promise<
  | {
      ok: true;
      version_id: string;
      version_number: number;
      storage_path: string;
      download_url: string;
      annotations: EditAnnotation[];
      errors: { index: number; reason: string }[];
      /**
       * The same change as steps an open editor can run, or null when the
       * edit could not be expressed that way.
       */
      replay: DocEditReplay | null;
      /** The edits were made outright: the version has no tracked changes. */
      untracked?: true;
    }
  | { ok: false; error: string }
> {
  const { documentId, userId, userEmail, edits, db } = params;

  const { data: doc } = await db
    .from("documents")
    .select("id, user_id, project_id, org_id, skill_id")
    .eq("id", documentId)
    .single();
  if (!doc) return { ok: false, error: "Document not found." };

  // The write is authorized against THIS document, not the turn. Whether a
  // turn may write at all (`allowDocumentMutation`) is decided from the
  // chat's container, but the chat's attachments can come from anywhere the
  // caller can read — a standalone chat, or a project chat that attached a
  // document from another project. Reading is not editing: a Viewer on the
  // document's project must not get a new active version through the
  // assistant when the version routes would refuse them.
  const access = await ensureDocAccess(
    doc as {
      user_id: string | null;
      project_id: string | null;
      org_id?: string | null;
      skill_id?: string | null;
    },
    userId,
    userEmail,
    db,
  );
  if (!access.ok) return { ok: false, error: "Document not found." };
  if (!can(access.projectRole, "content.edit"))
    return {
      ok: false,
      error:
        "You do not have permission to edit this document. Use replicate_document to make an editable copy instead.",
    };

  const activeVersion = await loadActiveVersion(documentId, db);
  if (params.expectedVersion && (
    activeVersion?.id !== params.expectedVersion.id ||
    activeVersion.storage_path !== params.expectedVersion.storagePath
  )) {
    return { ok: false, error: "This document changed. Run the review again before applying its suggestions." };
  }
  let raw: ArrayBuffer | null;
  try {
    raw = activeVersion ? await downloadFile(activeVersion.storage_path) : null;
  } catch (error) {
    reportError(error, { tags: { component: "documents", operation: "documents.edit" } });
    return { ok: false, error: "Could not load document bytes." };
  }
  if (!raw || !activeVersion) return { ok: false, error: "Could not load document bytes." };
  const current = Buffer.from(raw);
  const sourceSha256 = contentSha256(current);
  if (activeVersion.content_sha256 != null && activeVersion.content_sha256 !== sourceSha256)
    return documentChanged;

  // A draft is rewritten outright only while it is still the file this answer
  // last wrote. Once someone else has saved over it, or a review has put a
  // version on top, it is a document someone has seen: track the edits.
  const draftCurrent =
    params.untracked === true &&
    !!params.reuseVersion &&
    activeVersion.id === params.reuseVersion.versionId &&
    activeVersion.storage_path === params.reuseVersion.storagePath;
  const reuseVersion =
    params.untracked === true && !draftCurrent ? undefined : params.reuseVersion;

  if (reuseVersion && (
    activeVersion.id !== reuseVersion.versionId ||
    activeVersion.storage_path !== reuseVersion.storagePath
  )) return documentChanged;

  const { data: authorProfile } = await db
    .from("user_profiles")
    .select("display_name, email")
    .eq("user_id", userId)
    .maybeSingle();
  const author = profileAttributionName(authorProfile, "Mike");

  const {
    bytes: editedBytes,
    changes,
    errors,
    replay: steps,
  } = await applyDocxEdits(current, edits, { author });

  if (changes.length === 0) {
    return {
      ok: false,
      error:
        errors[0]?.reason ??
        "No edits could be applied. Refine context_before/context_after and retry.",
    };
  }

  // Made outright: the edited bytes with every change accepted. If that would
  // leave a revision behind, the changes stay tracked for the user instead.
  const accepted = draftCurrent
    ? await acceptAllDocxRevisions(
        editedBytes,
        changes.flatMap((change) => change.wIds),
      )
    : null;
  const untracked = accepted !== null;
  const savedBytes = accepted ?? editedBytes;

  const ab = savedBytes.buffer.slice(
    savedBytes.byteOffset,
    savedBytes.byteOffset + savedBytes.byteLength,
  ) as ArrayBuffer;

  if (params.signal?.aborted) {
    return { ok: false, error: "The turn was stopped before the edit was saved." };
  }

  const newPath = `documents/${userId}/${documentId}/edits/${crypto.randomUUID().replace(/-/g, "")}.docx`;
  const version = {
    storage_path: newPath,
    content_sha256: contentSha256(savedBytes),
    size_bytes: savedBytes.byteLength,
  };
  const cleanupKeys = reuseVersion
    ? await captureInlineVersionUpdateCleanup(db, documentId, activeVersion.id, {
        ...version, pdf_storage_path: null,
      })
    : [];
  // Allocate annotation IDs once. The transaction inserts these exact rows
  // or none, so the response needn't echo the document text back to us.
  const editRows = untracked ? [] : changes.map((c) => ({
    id: crypto.randomUUID(),
    change_id: c.id,
    del_w_id: c.delId ?? null,
    ins_w_id: c.insId ?? null,
    deleted_text: c.deletedText,
    inserted_text: c.insertedText,
    context_before: c.contextBefore ?? "",
    context_after: c.contextAfter ?? "",
  }));
  try {
    await uploadFile(newPath, ab, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  } catch (error) {
    // Even a lost upload response is safe to clean before publication.
    await deleteFileBestEffort(newPath, "assistant-edit-upload");
    throw error;
  }
  if (params.signal?.aborted) {
    await deleteFileBestEffort(newPath, "assistant-edit-stopped");
    return { ok: false, error: "The turn was stopped before the edit was saved." };
  }

  const { data, error } = await db.rpc("publish_document_edits", {
    p_document_id: documentId,
    p_expected_version_id: activeVersion.id,
    p_expected_storage_path: activeVersion.storage_path,
    p_expected_sha256: activeVersion.content_sha256 ?? null,
    p_reuse: !!reuseVersion,
    p_version: version,
    p_edits: editRows,
  });
  if (!error && data?.disposition === "source_changed") {
    await deleteFileBestEffort(newPath, "assistant-edit-conflict");
    return documentChanged;
  }
  if (error || data?.disposition !== "published" || !data.version_id) {
    // SQL validation/constraint errors prove rollback. A connection failure
    // could follow a commit, in which case deleting would destroy live bytes.
    if (error && (/^(22|23)/.test(error.code) || error.code === "P0002"))
      await deleteFileBestEffort(newPath, "assistant-edit-rollback");
    return { ok: false, error: "Failed to publish edits. Read the latest version and try again." };
  }
  const versionRowId = data.version_id as string;
  const nextVersionNumber = (data.version_number ?? reuseVersion?.versionNumber) as number;
  const versionFilename = (data.filename as string | null)?.trim() || "Untitled document";
  if (reuseVersion) await completeInlineDocumentCleanup(db, cleanupKeys);
  await processDocumentTextInline(db, [versionRowId])
    .catch((err) => logError("document-text", safeError(err)));

  // Edits made outright leave nothing to accept or reject, so no edit rows.
  // No replay either: its steps would put tracked changes into an editor that
  // has the draft open.
  if (untracked) {
    return {
      ok: true,
      version_id: versionRowId,
      version_number: nextVersionNumber,
      storage_path: newPath,
      download_url: buildDownloadUrl(newPath, versionFilename),
      annotations: [],
      errors,
      replay: null,
      untracked: true,
    };
  }

  const annotations: EditAnnotation[] = editRows.map(
    (r, index) => {
      const src = changes[index];
      return {
        kind: "edit",
        edit_id: r.id,
        document_id: documentId,
        version_id: versionRowId,
        version_number: nextVersionNumber,
        change_id: r.change_id,
        del_w_id: src?.delId,
        ins_w_id: src?.insId,
        deleted_text: r.deleted_text ?? "",
        inserted_text: r.inserted_text ?? "",
        context_before: r.context_before ?? "",
        context_after: r.context_after ?? "",
        reason: src?.reason,
        status: "pending",
        // A substitution keeps the shape stored events have always had.
        ...(src && src.op !== "replace" ? { op: src.op } : {}),
        ...(src && src.wIds.length ? { w_ids: src.wIds } : {}),
        ...(src?.targetText !== undefined ? { target_text: src.targetText } : {}),
        ...(src?.font ? { font: src.font } : {}),
      };
    },
  );

  // Persistent, non-expiring permalink. The backend streams fresh bytes
  // on each request, so this URL stays valid as long as the file exists.
  const permalink = buildDownloadUrl(newPath, versionFilename);

  return {
    ok: true,
    version_id: versionRowId,
    version_number: nextVersionNumber,
    storage_path: newPath,
    download_url: permalink,
    annotations,
    errors,
    replay: steps && {
      base_sha256: sourceSha256,
      result_sha256: version.content_sha256,
      author: steps.author,
      text_digest: steps.textDigest,
      steps: steps.steps,
    },
  };
}
