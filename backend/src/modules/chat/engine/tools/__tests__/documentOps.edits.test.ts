import { beforeEach, describe, expect, it, vi } from "vitest";
import { scriptedDb } from "../../../../../__tests__/helpers/scriptedDb";
import type { Db } from "../../../../../lib/supabase";
const mocks = vi.hoisted(() => ({
  reportError: vi.fn(),
  active: vi.fn(),
  downloadFile: vi.fn(),
  uploadFile: vi.fn(),
  deleteFileBestEffort: vi.fn(),
  apply: vi.fn(),
  docAccess: vi.fn(),
}));
// Only the verdict is stubbed; `can` stays real so the role policy under test
// is the production one.
vi.mock("../../../../../lib/observability/sentry", async original => ({
  ...(await original<typeof import("../../../../../lib/observability/sentry")>()),
  reportError: mocks.reportError,
}));
vi.mock("../../../../../lib/access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../../lib/access")>()),
  ensureDocAccess: mocks.docAccess,
}));
vi.mock("../../../../../lib/documentVersions", () => ({
  loadActiveVersion: mocks.active,
  contentSha256: () => "hash",
}));
vi.mock("../../../../../lib/storage", () => ({
  downloadFile: mocks.downloadFile,
  uploadFile: mocks.uploadFile,
  deleteFileBestEffort: mocks.deleteFileBestEffort,
}));
vi.mock("../../../../../lib/docxEditEngine", () => ({
  applyDocxEdits: mocks.apply,
}));
vi.mock("../../../../../lib/downloadTokens", () => ({
  buildDownloadUrl: (path: string, filename: string) =>
    `download:${filename}:${path}`,
}));
import { runEditDocument } from "../documentOps";
import { applyTrackedEditsToDocument } from "../../../../documents/documents.service";
const change = {
  index: 0,
  op: "replace",
  wIds: ["del", "ins"],
  id: "change",
  delId: "del",
  insId: "ins",
  deletedText: "old",
  insertedText: "new",
  contextBefore: "before",
  contextAfter: "after",
  reason: "clarify",
};
beforeEach(() => {
  vi.resetAllMocks();
  mocks.docAccess.mockResolvedValue({
    ok: true,
    isCreator: false,
    orgRole: null,
    projectRole: "editor",
  });
  mocks.active.mockResolvedValue({
    id: "active",
    filename: "Renamed.docx",
    storage_path: "current",
    content_sha256: "hash",
  });
  mocks.downloadFile.mockResolvedValue(new ArrayBuffer(4));
  mocks.apply.mockResolvedValue({
    bytes: Buffer.from("edited"),
    changes: [change],
    errors: [],
    replay: null,
  });
});
const initial = () => [
  { table: "documents", data: { id: "doc" } },
  { table: "user_profiles", data: { display_name: "Author" } },
];
function publicationDb(options: { conflict?: boolean; errorCode?: string } = {}) {
  const fake = scriptedDb(initial());
  const rpc = vi.fn(async (name: string, params: Record<string, unknown>) => {
    expect(name).toBe("publish_document_edits");
    if (options.errorCode)
      return { data: null, error: { code: options.errorCode, message: "publication failed" } };
    if (options.conflict)
      return { data: { disposition: "source_changed" }, error: null };
    return {
      data: {
        disposition: "published",
        version_id: params.p_reuse ? params.p_expected_version_id : "version",
        version_number: params.p_reuse ? 7 : 9,
        filename: "Renamed.docx",
      },
      error: null,
    };
  });
  return { ...fake, db: { ...fake.db, rpc } as unknown as Db, rpc };
}
const run = (
  db: Db,
  reuseVersion?: {
    versionId: string;
    versionNumber: number;
    storagePath: string;
  },
) =>
  runEditDocument({
    db,
    documentId: "doc",
    userId: "actor",
    userEmail: "actor@example.com",
    edits: [],
    reuseVersion,
  });
describe("assistant document-edit authorization", () => {
  // The turn-level `allowDocumentMutation` gate is decided from the chat's
  // container; an attachment can come from anywhere the caller can READ. The
  // write itself must be authorized against the specific document.
  const docRow = {
    id: "doc",
    user_id: "owner",
    project_id: "project",
    org_id: null,
    skill_id: null,
  };

  it("refuses a caller who can only read the document, before touching bytes", async () => {
    mocks.docAccess.mockResolvedValue({
      ok: true,
      isCreator: false,
      orgRole: null,
      projectRole: "viewer",
    });
    const fake = scriptedDb([{ table: "documents", data: docRow }]);
    const result = await run(fake.db);
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.error).toMatch(/permission to edit/);
    expect(mocks.docAccess).toHaveBeenCalledWith(
      docRow,
      "actor",
      "actor@example.com",
      fake.db,
    );
    expect(mocks.downloadFile).not.toHaveBeenCalled();
    expect(mocks.uploadFile).not.toHaveBeenCalled();
    expect(mocks.apply).not.toHaveBeenCalled();
    fake.done();
  });

  it("treats a document the caller cannot reach as missing", async () => {
    mocks.docAccess.mockResolvedValue({ ok: false });
    const fake = scriptedDb([{ table: "documents", data: docRow }]);
    expect(await run(fake.db)).toEqual({
      ok: false,
      error: "Document not found.",
    });
    expect(mocks.downloadFile).not.toHaveBeenCalled();
    fake.done();
  });

  it("re-checks on a reused same-turn version too", async () => {
    mocks.docAccess.mockResolvedValue({
      ok: true,
      isCreator: true,
      orgRole: null,
      projectRole: "viewer",
    });
    const fake = scriptedDb([{ table: "documents", data: docRow }]);
    const result = await run(fake.db, {
      versionId: "reused",
      versionNumber: 7,
      storagePath: "same-turn",
    });
    expect(result).toMatchObject({ ok: false });
    expect(mocks.uploadFile).not.toHaveBeenCalled();
    fake.done();
  });
});

describe("assistant document-edit lifecycle", () => {
  it.each([
    { id: "older", storagePath: "current" },
    { id: "active", storagePath: "replaced-path" },
  ])("refuses a review of stale bytes before editing or uploading (%j)", async (expectedVersion) => {
    const fake = scriptedDb([{ table: "documents", data: { id: "doc" } }]);
    const result = await applyTrackedEditsToDocument({
      db: fake.db, documentId: "doc", userId: "actor", edits: [], expectedVersion,
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/document changed/i) });
    expect(mocks.downloadFile).not.toHaveBeenCalled();
    expect(mocks.apply).not.toHaveBeenCalled();
    expect(mocks.uploadFile).not.toHaveBeenCalled();
    fake.done();
  });

  it("writes nothing when the turn stops while the source downloads", async () => {
    const fake = scriptedDb(initial());
    const controller = new AbortController();
    mocks.downloadFile.mockImplementationOnce(async () => {
      controller.abort();
      return new ArrayBuffer(4);
    });
    const rpc = vi.fn();
    const result = await runEditDocument({
      db: { ...fake.db, rpc } as unknown as Db,
      documentId: "doc",
      userId: "actor",
      userEmail: "actor@example.com",
      edits: [],
      signal: controller.signal,
    });
    expect(result).toMatchObject({ ok: false });
    expect(mocks.uploadFile).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
    fake.done();
  });

  it("reports a failed storage read and returns the existing edit failure without writing", async () => {
    const fake = scriptedDb([{ table: "documents", data: { id: "doc", user_id: "u", project_id: null } }]);
    const cause = new Error("private storage details");
    mocks.downloadFile.mockRejectedValueOnce(cause);
    await expect(run(fake.db)).resolves.toEqual({ ok: false, error: "Could not load document bytes." });
    expect(mocks.reportError).toHaveBeenCalledWith(cause, { tags: { component: "documents", operation: "documents.edit" } });
    expect(mocks.apply).not.toHaveBeenCalled();
    expect(mocks.uploadFile).not.toHaveBeenCalled();
    fake.done();
  });

  it("publishes once against the exact source and returns annotations with the allocated version and inherited filename", async () => {
    const fake = publicationDb();
    const result = await run(fake.db);
    expect(result).toMatchObject({
      ok: true,
      version_id: "version",
      version_number: 9,
      errors: [],
      annotations: [
        {
          kind: "edit",
          edit_id: expect.any(String),
          document_id: "doc",
          version_id: "version",
          version_number: 9,
          deleted_text: "old",
          inserted_text: "new",
          reason: "clarify",
          status: "pending",
        },
      ],
    });
    if (result.ok) expect(result.download_url).toContain("Renamed.docx");
    expect(fake.rpc).toHaveBeenCalledExactlyOnceWith("publish_document_edits", {
      p_document_id: "doc",
      p_expected_version_id: "active",
      p_expected_storage_path: "current",
      p_expected_sha256: "hash",
      p_reuse: false,
      p_version: {
        storage_path: mocks.uploadFile.mock.calls[0][0],
        content_sha256: "hash",
        size_bytes: 6,
      },
      p_edits: [expect.objectContaining({
        id: result.ok && result.annotations[0].edit_id,
        change_id: "change",
        del_w_id: "del",
        ins_w_id: "ins",
      })],
    });
    fake.done();
  });
  it("keeps a substitution's annotation in its stored shape, plus the ids it carries", async () => {
    const fake = publicationDb();
    const result = await run(fake.db);
    if (!result.ok) throw new Error(result.error);
    expect(result.annotations[0]).not.toHaveProperty("op");
    expect(result.annotations[0]).toMatchObject({ w_ids: ["del", "ins"] });
    // The fallback rewriter logs no steps, so there is nothing to replay.
    expect(result.replay).toBeNull();
    fake.done();
  });
  it("describes a paragraph or font change on its annotation and returns the replay steps", async () => {
    mocks.apply.mockResolvedValue({
      bytes: Buffer.from("edited"),
      changes: [{
        ...change, op: "format", delId: undefined, insId: "fmt", wIds: ["fmt"],
        deletedText: "", insertedText: "", targetText: "Governing law", font: { bold: true, size: 14 },
      }],
      errors: [],
      replay: {
        author: "Author",
        textDigest: "digest",
        steps: [{ op: "format", para: 5, start: 0, end: 13, whole: false, font: { bold: true, size: 14 } }],
      },
    });
    const fake = publicationDb();
    const result = await run(fake.db);
    if (!result.ok) throw new Error(result.error);
    expect(result.annotations[0]).toMatchObject({
      op: "format", ins_w_id: "fmt", w_ids: ["fmt"],
      target_text: "Governing law", font: { bold: true, size: 14 },
      deleted_text: "", inserted_text: "",
    });
    // One id column still names the revision, so the card resolves it.
    expect(fake.rpc.mock.calls[0][1].p_edits).toEqual([
      expect.objectContaining({ ins_w_id: "fmt", del_w_id: null }),
    ]);
    expect(result.replay).toEqual({
      base_sha256: "hash", result_sha256: "hash", author: "Author", text_digest: "digest",
      steps: [{ op: "format", para: 5, start: 0, end: 13, whole: false, font: { bold: true, size: 14 } }],
    });
    fake.done();
  });
  it("rejects downloaded bytes that disagree with the version's recorded hash", async () => {
    mocks.active.mockResolvedValue({ id: "active", storage_path: "current", content_sha256: "other" });
    const fake = scriptedDb([{ table: "documents", data: { id: "doc" } }]);
    expect(await run(fake.db)).toMatchObject({ ok: false, error: expect.stringMatching(/changed/) });
    expect(mocks.uploadFile).not.toHaveBeenCalled();
    fake.done();
  });
  it("retires an upload on a confirmed SQL rollback", async () => {
    const fake = publicationDb({ errorCode: "23502" });
    expect(await run(fake.db)).toMatchObject({ ok: false });
    expect(mocks.deleteFileBestEffort).toHaveBeenCalledWith(mocks.uploadFile.mock.calls[0][0], "assistant-edit-rollback");
    fake.done();
  });
  it("discards an uploaded object when stopped before publication", async () => {
    const fake = publicationDb();
    const controller = new AbortController();
    mocks.uploadFile.mockImplementationOnce(async () => controller.abort());
    const result = await runEditDocument({
      db: fake.db, userId: "actor", documentId: "doc", edits: [], signal: controller.signal,
    });
    expect(result).toMatchObject({ ok: false });
    expect(fake.rpc).not.toHaveBeenCalled();
    expect(mocks.deleteFileBestEffort).toHaveBeenCalledWith(mocks.uploadFile.mock.calls[0][0], "assistant-edit-stopped");
    fake.done();
  });
  it("reuses the same turn's version with immutable bytes and appends edits without allocating another version", async () => {
    const fake = publicationDb();
    mocks.active.mockResolvedValue({ id: "reused", filename: "Renamed.docx", storage_path: "same-turn" });
    const result = await run(fake.db, {
      versionId: "reused",
      versionNumber: 7,
      storagePath: "same-turn",
    });
    expect(result).toMatchObject({
      ok: true,
      version_id: "reused",
      version_number: 7,
      storage_path: expect.stringMatching(/^documents\/actor\/doc\/edits\/.*\.docx$/),
      annotations: [{ version_id: "reused", version_number: 7 }],
    });
    expect(fake.rpc).toHaveBeenCalledExactlyOnceWith("publish_document_edits", expect.objectContaining({
      p_expected_version_id: "reused",
      p_expected_storage_path: "same-turn",
      p_expected_sha256: null,
      p_reuse: true,
      p_version: expect.objectContaining({ storage_path: mocks.uploadFile.mock.calls[0][0] }),
      p_edits: [expect.objectContaining({ change_id: "change" })],
    }));
    fake.done();
  });
  it("does not overwrite a superseded same-turn version", async () => {
    const fake = scriptedDb([{ table: "documents", data: { id: "doc" } }]);
    expect(
      await run(fake.db, {
        versionId: "gone",
        versionNumber: 7,
        storagePath: "same-turn",
      }),
    ).toEqual({ ok: false, error: "This document changed. Read the latest version and try again." });
    expect(mocks.uploadFile).not.toHaveBeenCalled();
    fake.done();
  });
  describe.each([false, true])("publication with reuse=%s", (reuse) => {
    const previous = reuse ? { versionId: "active", versionNumber: 7, storagePath: "current" } : undefined;

    it("uses a concurrent rename returned by the publication transaction for the download link", async () => {
      const fake = publicationDb();
      mocks.active.mockResolvedValue({ id: "active", filename: "Before.docx", storage_path: "current" });
      const result = await run(fake.db, previous);
      if (!result.ok) throw new Error(result.error);
      expect(result.download_url).toContain("Renamed.docx");
      expect(fake.rpc.mock.calls[0][1].p_version).not.toHaveProperty("filename");
      fake.done();
    });

    it("retires only the new object when a concurrent edit wins publication", async () => {
      const fake = publicationDb({ conflict: true });
      expect(await run(fake.db, previous)).toMatchObject({ ok: false, error: expect.stringMatching(/changed/) });
      const uploadedPath = mocks.uploadFile.mock.calls[0][0];
      expect(uploadedPath).not.toBe("current");
      expect(mocks.deleteFileBestEffort).toHaveBeenCalledExactlyOnceWith(uploadedPath, "assistant-edit-conflict");
      fake.done();
    });

    it("preserves the uploaded object when a transport error leaves commit success unknown", async () => {
      const fake = publicationDb({ errorCode: "08006" });
      expect(await run(fake.db, previous)).toMatchObject({ ok: false });
      expect(mocks.uploadFile).toHaveBeenCalledOnce();
      expect(mocks.deleteFileBestEffort).not.toHaveBeenCalled();
      fake.done();
    });
  });
});
