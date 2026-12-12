import { describe, expect, it } from "vitest";
import { tableDb } from "../../__tests__/helpers/tableDb";
import { scriptedDb } from "../../__tests__/helpers/scriptedDb";
import {
    findDocumentsOutsideWorkspace,
    findNewAttachmentsOutsideWorkspace,
    validateChatAttachments,
} from "../documentWorkspace";

const FIRM = "firm";
const OTHER_FIRM = "other-firm";
const MINE = "my-personal-org";

const organizations = {
    table: "organizations",
    data: [
        { id: FIRM, kind: "team" },
        { id: OTHER_FIRM, kind: "team" },
        { id: MINE, kind: "personal" },
    ],
};

function doc(
    id: string,
    placement: {
        project_id?: string | null;
        skill_id?: string | null;
        org_id?: string | null;
    },
) {
    return { id, project_id: null, skill_id: null, org_id: null, ...placement };
}

describe("findDocumentsOutsideWorkspace", () => {
    it("checks every document and its project in bounded batches", async () => {
        const documents = Array.from({ length: 300 }, (_, i) => doc(`d${i}`, { project_id: `p${i}` }));
        const projects = documents.map(({ project_id }, i) => ({
            id: project_id, org_id: i === 299 ? OTHER_FIRM : FIRM,
        }));
        const fake = tableDb({ documents, projects, organizations: organizations.data });
        const ids = documents.map(({ id }) => id);
        expect(await findDocumentsOutsideWorkspace(fake.db, ids, FIRM)).toEqual(["d299"]);
        expect(fake.calls.every((call) => call.inSizes.every((size) => size <= 50))).toBe(true);
    });

    it("asks nothing when no document is named", async () => {
        const fake = scriptedDb([]);
        expect(await findDocumentsOutsideWorkspace(fake.db, [], FIRM)).toEqual(
            [],
        );
        fake.done();
    });

    it("keeps an organization's documents out of Personal, and personal ones out of an organization", async () => {
        const documents = {
            table: "documents",
            data: [
                doc("firm-file", { org_id: FIRM }),
                doc("personal-file", {}),
                doc("my-org-file", { org_id: MINE }),
            ],
        };
        const ids = ["firm-file", "personal-file", "my-org-file"];

        const inFirm = scriptedDb([documents, organizations]);
        expect(
            await findDocumentsOutsideWorkspace(inFirm.db, ids, FIRM),
        ).toEqual(["personal-file", "my-org-file"]);
        inFirm.done();

        // A person's own organization is Personal, however it is named: no
        // organization at all, or theirs.
        for (const personal of [null, MINE]) {
            const inPersonal = scriptedDb([documents, organizations]);
            expect(
                await findDocumentsOutsideWorkspace(
                    inPersonal.db,
                    ids,
                    personal,
                ),
            ).toEqual(["firm-file"]);
            inPersonal.done();
        }
    });

    it("keeps one organization's documents out of another", async () => {
        const fake = scriptedDb([
            { table: "documents", data: [doc("firm-file", { org_id: FIRM })] },
            organizations,
        ]);
        expect(
            await findDocumentsOutsideWorkspace(
                fake.db,
                ["firm-file"],
                OTHER_FIRM,
            ),
        ).toEqual(["firm-file"]);
        fake.done();
    });

    it("places a project document by its project, not by its own column", async () => {
        const fake = scriptedDb([
            {
                table: "documents",
                data: [
                    // Stamped with nothing, but filed in the firm's matter.
                    doc("matter-file", { project_id: "matter" }),
                    // Stamped with the firm, but filed in a personal project.
                    doc("stale-file", { project_id: "mine", org_id: FIRM }),
                ],
            },
            {
                table: "projects",
                data: [
                    { id: "matter", org_id: FIRM },
                    { id: "mine", org_id: null },
                ],
            },
            organizations,
        ]);
        expect(
            await findDocumentsOutsideWorkspace(
                fake.db,
                ["matter-file", "stale-file"],
                FIRM,
            ),
        ).toEqual(["stale-file"]);
        fake.done();
    });

    it("leaves a skill's own files to the skill", async () => {
        const fake = scriptedDb([
            {
                table: "documents",
                data: [doc("asset", { skill_id: "wf", org_id: FIRM })],
            },
        ]);
        expect(
            await findDocumentsOutsideWorkspace(fake.db, ["asset"], null),
        ).toEqual([]);
        fake.done();
    });

    it("throws rather than wave documents through when it cannot read them", async () => {
        const fake = scriptedDb([
            { table: "documents", error: { message: "boom" } },
        ]);
        await expect(
            findDocumentsOutsideWorkspace(fake.db, ["firm-file"], null),
        ).rejects.toThrow("document workspace lookup failed");
    });
});

describe("findNewAttachmentsOutsideWorkspace", () => {
    const firmFile = { filename: "firm.pdf", document_id: "firm-file" };

    it("asks nothing when the turn carries no attachment", async () => {
        const fake = scriptedDb([]);
        expect(
            await findNewAttachmentsOutsideWorkspace(fake.db, {
                messages: [{ files: null }, {}],
                chatId: "chat",
                orgId: null,
            }),
        ).toEqual([]);
        fake.done();
    });

    it("looks at every message the client sent, not only the last", async () => {
        const fake = scriptedDb([
            { table: "documents", data: [doc("firm-file", { org_id: FIRM })] },
            organizations,
        ]);
        expect(
            await findNewAttachmentsOutsideWorkspace(fake.db, {
                messages: [{ files: [firmFile] }, { files: [] }],
                chatId: null,
                orgId: null,
            }),
        ).toEqual(["firm-file"]);
        fake.done();
    });

    it("lets through what the stored conversation already has attached", async () => {
        const fake = scriptedDb([
            { table: "chat_messages", data: [{ id: "1", files: [firmFile] }] },
            { table: "chat_messages", data: [] },
        ]);
        expect(
            await findNewAttachmentsOutsideWorkspace(fake.db, {
                messages: [{ files: [firmFile] }, { files: [] }],
                chatId: "chat",
                orgId: null,
            }),
        ).toEqual([]);
        // Only this chat's own user messages were read.
        expect(fake.calls[0].filters).toEqual(expect.arrayContaining([
            ["eq", "chat_id", "chat"],
            ["eq", "role", "user"],
        ]));
        fake.done();
    });

    it("still refuses a new attachment in a chat that has older ones", async () => {
        const fake = scriptedDb([
            { table: "chat_messages", data: [{ id: "1", files: [firmFile] }] },
            { table: "chat_messages", data: [] },
            {
                table: "documents",
                data: [doc("other-file", { org_id: OTHER_FIRM })],
            },
            organizations,
        ]);
        expect(
            await findNewAttachmentsOutsideWorkspace(fake.db, {
                messages: [
                    { files: [firmFile] },
                    {
                        files: [
                            { filename: "o.pdf", document_id: "other-file" },
                        ],
                    },
                ],
                chatId: "chat",
                orgId: FIRM,
            }),
        ).toEqual(["other-file"]);
        fake.done();
    });
    it("places a skill's file, attached by id, by its skill", async () => {
        const fake = scriptedDb([
            {
                table: "documents",
                data: [doc("asset", { skill_id: "wf", org_id: null })],
            },
            { table: "skills", data: [{ id: "wf", org_id: FIRM }] },
            organizations,
        ]);
        expect(
            await findNewAttachmentsOutsideWorkspace(fake.db, {
                messages: [{ files: [{ document_id: "asset" }] }],
                chatId: null,
                orgId: null,
            }),
        ).toEqual(["asset"]);
        fake.done();
    });

    it("refuses a saved skill from another workspace, never a catalog one", async () => {
        const fake = scriptedDb([
            { table: "skills", data: [{ id: "wf", org_id: null }] },
            organizations,
        ]);
        expect(
            await findNewAttachmentsOutsideWorkspace(fake.db, {
                messages: [
                    { skill: { id: "wf" } },
                    { skill: { id: "builtin-nda-review" } },
                ],
                chatId: null,
                orgId: FIRM,
            }),
        ).toEqual(["wf"]);
        // The catalog skill was never looked up.
        expect(fake.calls[0].filters).toEqual([["in", "id", ["wf"]]]);
        fake.done();
    });

    it("refuses another workspace's playbook, and ignores an id that cannot name one", async () => {
        const playbookId = "5d0c1c7e-8f0e-4c55-9a43-3c1d2f9f6b10";
        const fake = scriptedDb([
            { table: "playbooks", data: [{ id: playbookId, org_id: FIRM }] },
            organizations,
        ]);
        expect(
            await findNewAttachmentsOutsideWorkspace(fake.db, {
                messages: [
                    { playbook: { id: playbookId } },
                    { playbook: { id: "not-a-uuid" } },
                ],
                chatId: null,
                orgId: null,
            }),
        ).toEqual([playbookId]);
        expect(fake.calls[0].filters).toEqual([["in", "id", [playbookId]]]);
        fake.done();
    });

    it("refuses what a checked conversation already holds, from its own table", async () => {
        const fake = scriptedDb([
            { table: "word_chat_messages", data: [{ id: "1", files: [firmFile] }] },
            { table: "word_chat_messages", data: [] },
            { table: "documents", data: [doc("firm-file", { org_id: FIRM })] },
            organizations,
        ]);
        expect(
            await findNewAttachmentsOutsideWorkspace(fake.db, {
                messages: [],
                chatId: "word-chat",
                orgId: null,
                messagesTable: "word_chat_messages",
                storedHistory: "checked",
            }),
        ).toEqual(["firm-file"]);
        fake.done();
    });

    it("throws rather than wave a conversation through when its history cannot be read", async () => {
        const fake = scriptedDb([
            { table: "word_chat_messages", error: { message: "offline" } },
        ]);
        await expect(
            findNewAttachmentsOutsideWorkspace(fake.db, {
                messages: [],
                chatId: "word-chat",
                orgId: null,
                messagesTable: "word_chat_messages",
                storedHistory: "checked",
            }),
        ).rejects.toThrow("chat attachment history failed");
    });
});

describe("validateChatAttachments", () => {
    const params = { userId: "me", chatId: "chat", orgId: null };
    const files = [{ document_id: "file" }];
    const message = { role: "user", files };

    it("checks a newly posted ID even if a colleague already attached it", async () => {
        const fake = scriptedDb([
            { table: "chat_messages", data: [{ id: "1", files, author_user_id: "colleague" }] },
            { table: "chat_messages", data: [] },
            { table: "documents", data: [{ ...doc("file", {}), user_id: "colleague" }] },
        ]);
        expect(await validateChatAttachments(fake.db, {
            ...params, messages: [message],
        })).toMatchObject({ ok: false, status: 403 });
        fake.done();
    });

    it("only replays the caller's own attachments, including those on later history pages", async () => {
        const own = { document_id: "mine" };
        const fake = scriptedDb([
            { table: "chat_messages", data: [{ id: "1", files, author_user_id: "colleague" }] },
            { table: "chat_messages", data: [{ id: "2", files: [own], author_user_id: "me" }] },
            { table: "chat_messages", data: [] },
        ]);
        const prior = { ...message, files: [...files, own], author_user_id: "me" };
        const next = { role: "user", files: [] };
        expect(await validateChatAttachments(fake.db, {
            ...params, messages: [prior, next],
        })).toMatchObject({
            ok: true, documentMessages: [{ files: [own] }, next], lastUser: next,
        });
        expect(fake.calls[1].filters).toContainEqual(["gt", "id", "1"]);
        fake.done();
    });

    it("allows readable uploads, checking each distinct ID once", async () => {
        const data = [{ ...doc("file", {}), user_id: "me" }];
        const fake = scriptedDb([{ table: "documents", data }, { table: "documents", data }]);
        const upload = { ...message, files: [...files, ...files] };
        expect(await validateChatAttachments(fake.db, {
            ...params, chatId: null, messages: [upload],
        })).toMatchObject({ ok: true, documentMessages: [upload] });
        expect(fake.calls[1].filters).toEqual([["in", "id", ["file"]]]);
        fake.done();
    });
});
