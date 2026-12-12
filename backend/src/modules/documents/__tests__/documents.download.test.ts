import { expect, it, vi } from "vitest";
import { tableDb } from "../../../__tests__/helpers/tableDb";

const mocks = vi.hoisted(() => ({
  access: vi.fn(async () => ({ ok: true })),
  project: vi.fn(async () => ({ ok: true })),
  head: vi.fn(async (): Promise<{ size: number } | null> => ({ size: 10 })),
}));

vi.mock("../../../lib/access", async (original) => ({
  ...(await original<typeof import("../../../lib/access")>()),
  checkProjectAccess: mocks.project,
  createDocumentAccessChecker: () => mocks.access,
}));
vi.mock("../../../lib/storage", async (original) => ({
  ...(await original<typeof import("../../../lib/storage")>()),
  headFile: mocks.head,
}));
import { resolveZipExportDocuments } from "../documents.download";

it("exports a selected folder's whole subtree without reading the project's other folders", async () => {
  const folders = [
    { id: "root", project_id: "p", parent_folder_id: null },
    { id: "child", project_id: "p", parent_folder_id: "root" },
    { id: "grandchild", project_id: "p", parent_folder_id: "child" },
    ...Array.from({ length: 100 }, (_, i) => ({ id: `other-${i}`, project_id: "p", parent_folder_id: null })),
  ];
  const docs = ["root", "child", "grandchild", "other-0"].map((folder) => ({
    id: `doc-${folder}`, folder_id: folder, project_id: "p", user_id: "u", current_version_id: `v-${folder}`,
  }));
  const fake = tableDb({
    project_subfolders: folders,
    library_folders: [],
    documents: docs,
    document_versions: docs.map((doc) => ({ id: doc.current_version_id, storage_path: `${doc.id}.pdf`, filename: `${doc.id}.pdf`, deleted_at: null })),
  });
  const result = await resolveZipExportDocuments({ documentIds: [], folderIds: ["root"], userId: "u", userEmail: "u@example.com" }, fake.db);
  expect(result.ok && result.entries.map((entry) => entry.storagePath).sort()).toEqual([
    "doc-child.pdf", "doc-grandchild.pdf", "doc-root.pdf",
  ]);
  const folderRows = fake.calls.filter((call) => call.table === "project_subfolders").reduce((n, call) => n + call.returned, 0);
  expect(folderRows).toBeLessThanOrEqual(4);
});

it.each(["deleted", "denied", "pending", "missing object"])(
  "refuses a partial direct ZIP for a document with status %s",
  async scenario => {
    const docs = ["first", "second"].map(id => ({
      id, user_id: "u", current_version_id: `${id}-version`,
    }));
    const versions = docs.map(doc => ({
      id: doc.current_version_id, storage_path: `${doc.id}.pdf`, filename: `${doc.id}.pdf`, deleted_at: null,
    }));
    const fake = tableDb({
      documents: scenario === "deleted" ? docs.slice(0, 1) : docs,
      document_versions: scenario === "pending" ? versions.slice(0, 1) : versions,
    });
    if (scenario === "denied") mocks.access.mockResolvedValueOnce({ ok: false });
    if (scenario === "missing object") mocks.head.mockResolvedValueOnce(null);
    expect(await resolveZipExportDocuments({
      documentIds: ["first", "second"], folderIds: [], userId: "u", userEmail: undefined,
    }, fake.db)).toEqual({ ok: false, kind: "not_found", detail: "No documents found" });
  },
);

it.each(["deleted", "denied"])("refuses a partial ZIP for a %s folder", async scenario => {
  if (scenario === "denied") mocks.project.mockResolvedValueOnce({ ok: false });
  const fake = tableDb({
    project_subfolders: scenario === "denied" ? [{ id: "folder", project_id: "p" }] : [],
    documents: [{ id: "doc", user_id: "u", current_version_id: "v" }],
    document_versions: [{ id: "v", storage_path: "doc.pdf", filename: "doc.pdf", deleted_at: null }],
  });
  expect(await resolveZipExportDocuments({
    documentIds: ["doc"], folderIds: ["folder"], userId: "u", userEmail: undefined,
  }, fake.db)).toEqual({ ok: false, kind: "not_found", detail: "No documents found" });
});
