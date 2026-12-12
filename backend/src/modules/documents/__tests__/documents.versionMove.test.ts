import { afterEach, describe, expect, it, vi } from "vitest";
import { tableDb } from "../../../__tests__/helpers/tableDb";
import * as storage from "../../../lib/storage";
import { createVersionFromDocument } from "../documents.versions";

afterEach(() => vi.restoreAllMocks());

const params = {
  documentId: "target", sourceDocumentId: "source", requestedFilename: null,
  userId: "author", userEmail: "author@example.com",
};

function fixture(skillDocument: "source" | "target") {
  const { db, tables } = tableDb({
    documents: ["target", "source"].map(id => ({
      id, user_id: "author", current_version_id: id + "-v1",
      skill_id: id === skillDocument ? "shared" : null,
    })),
    skills: [{ id: "shared", user_id: "other" }],
    skill_shares: [{ skill_id: "shared", shared_with_email: params.userEmail, role: "editor" }],
    document_versions: [{
      id: "source-v1", document_id: "source", storage_path: "v1.pdf",
      filename: "Draft.pdf", file_type: "pdf",
    }],
  });
  const rpc = vi.fn().mockResolvedValue({ data: { id: "new-version" }, error: null });
  Object.assign(db, { rpc });
  vi.spyOn(storage, "downloadFile").mockResolvedValue(new ArrayBuffer(10));
  const transfer = vi.spyOn(storage, "uploadFile").mockResolvedValue(undefined);
  return { db, tables, rpc, transfer };
}

describe("moving a document into a version", () => {
  it("moves an unchanged source after the target write succeeds", async () => {
    const { db, tables, rpc } = fixture("source");
    expect(await createVersionFromDocument(params, db)).toMatchObject({ ok: true });
    expect(rpc).toHaveBeenCalledOnce();
    expect(tables.documents.map(doc => doc.id)).toEqual(["target"]);
  });

  it.each(["target", "source"] as const)("stops if the %s becomes read-only during transfer", async side => {
    const { db, tables, transfer, rpc } = fixture(side);
    transfer.mockImplementationOnce(async () => {
      tables.skill_shares[0].role = "viewer";
    });
    const result = await createVersionFromDocument(params, db);
    expect(transfer).toHaveBeenCalledOnce();
    expect(tables.documents.map(doc => doc.id)).toContain("source");
    expect(rpc).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, kind: side + "_forbidden" });
    expect(tables.db_jobs).toMatchObject([{
      kind: "storage.cleanup", payload: { keys: [transfer.mock.calls[0][0]] },
    }]);
  });

  it.each(["new version", "replacement"])("preserves a source edited during transfer (%s)", async edit => {
    const { db, tables, transfer, rpc } = fixture("source");
    transfer.mockImplementationOnce(async () => {
      if (edit === "replacement") {
        tables.document_versions[0].storage_path = "replacement.pdf";
        return;
      }
      tables.document_versions.push({
        ...tables.document_versions[0], id: "source-v2", storage_path: "v2.pdf",
      });
      tables.documents[1].current_version_id = "source-v2";
    });
    const result = await createVersionFromDocument(params, db);
    expect(transfer).toHaveBeenCalledOnce();
    expect(tables.documents.map(doc => doc.id)).toContain("source");
    expect(rpc).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, kind: "source_changed" });
  });

  it.each(["new version", "replacement", "revocation"])("keeps the source if the target commit overlaps a %s", async change => {
    const { db, tables, rpc } = fixture("source");
    rpc.mockImplementationOnce(async () => {
      if (change === "new version") tables.documents[1].current_version_id = "source-v2";
      if (change === "replacement") tables.document_versions[0].storage_path = "replacement.pdf";
      if (change === "revocation") tables.skill_shares[0].role = "viewer";
      return { data: { id: "new-version" }, error: null };
    });
    await createVersionFromDocument(params, db);
    expect(rpc).toHaveBeenCalledOnce();
    expect(tables.documents.map(doc => doc.id)).toContain("source");
  });
});
