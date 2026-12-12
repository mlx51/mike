// Documents stay in the workspace they were put in.
//
// A workspace is Personal or one team organization. A document's workspace
// is its project's, or its own when it sits in no project; a chat's or a
// review's is found the same way. Something in one workspace is not built
// from documents in another: an organization's file does not go into a
// personal chat, and a personal file does not go into an organization's.
//
// Being allowed to read a document is a separate question, asked by
// ensureDocAccess. The same person can read documents in several workspaces,
// which is exactly why access alone does not keep them apart.
//
// A skill's own files are normally left out: they are reached through the
// skill, and where a skill may be used is the skill's rule. A chat
// attachment is the exception (findNewAttachmentsOutsideWorkspace): a file
// attached by id is placed by the skill it belongs to, and so is a saved
// skill or a playbook attached to a message.

import { filterAccessibleDocumentIds } from "./access";
import { selectAllByKey, selectInBatches } from "./batchedQuery";
import { teamOrgIdsAmong } from "./personalOrgs";
import type { Db } from "./supabase";
import { isUuid } from "./uuid";
import { catalogKeyFromSkillId } from "./skillCatalog";

export const DOCUMENT_WORKSPACE_MISMATCH_CODE = "document_workspace_mismatch";

export const DOCUMENT_WORKSPACE_MISMATCH_DETAIL =
    "One or more of those documents belong to a different workspace. Choose documents from this workspace, or upload them here.";

/** The same refusal for a chat turn, whose attachments include skills
 *  and playbooks. */
export const CHAT_ATTACHMENT_WORKSPACE_MISMATCH_DETAIL =
    "This chat includes documents or skills from a different workspace. Choose ones from this workspace, or start a new chat here.";

type DocumentPlacement = {
    id: string;
    project_id: string | null;
    skill_id?: string | null;
    org_id?: string | null;
};

/**
 * Of `documentIds`, those that live in a different workspace from the one
 * `orgId` names — an organization's id as stored on the chat, review,
 * project or skill, or null. Ids that name no document are not reported.
 *
 * A read failure throws: answering "none" would wave the documents through.
 */
export async function findDocumentsOutsideWorkspace(
    db: Db,
    documentIds: string[],
    orgId: string | null | undefined,
    options: { includeSkillAssets?: boolean } = {},
): Promise<string[]> {
    const data = await selectInBatches<DocumentPlacement>("document workspace lookup", documentIds, (batch) =>
        db.from("documents").select("id, project_id, skill_id, org_id").in("id", batch),
    );
    const documents = data.filter(
        (document) => options.includeSkillAssets || !document.skill_id,
    );
    if (documents.length === 0) return [];

    // A project document follows its project, whatever its own column says.
    const projectOrg = await readFiledOrgs(db, "projects", documents.map((document) => document.project_id));
    const skillOrg = await readFiledOrgs(
        db,
        "skills",
        documents.map((document) => document.skill_id),
    );
    const storedOrg = (document: DocumentPlacement) =>
        document.skill_id
            ? (skillOrg.get(document.skill_id) ?? document.org_id ?? null)
            : document.project_id
              ? (projectOrg.get(document.project_id) ?? null)
              : (document.org_id ?? null);

    return idsOutsideWorkspace(
        db,
        orgId,
        documents.map((document) => ({
            id: document.id,
            orgId: storedOrg(document),
        })),
    );
}

/** The organization each named project, skill or playbook is filed under. */
async function readFiledOrgs(
    db: Db,
    table: "projects" | "skills" | "playbooks",
    rowIds: Iterable<string | null | undefined>,
): Promise<Map<string, string | null>> {
    const rows = await selectInBatches<{ id: string; org_id?: string | null }>(
        `${table} workspace lookup`, rowIds,
        (batch) => db.from(table).select("id, org_id").in("id", batch),
    );
    return new Map(rows.map((row) => [row.id, row.org_id ?? null]));
}

/**
 * Of `placed`, the ids filed in a different workspace from `orgId`'s. A
 * person's own organization and no organization are both Personal.
 */
async function idsOutsideWorkspace(
    db: Db,
    orgId: string | null | undefined,
    placed: { id: string; orgId: string | null }[],
): Promise<string[]> {
    if (placed.length === 0) return [];
    const teamOrgIds = await teamOrgIdsAmong(db, [
        orgId,
        ...placed.map((item) => item.orgId),
    ]);
    const workspaceOf = (stored: string | null | undefined) =>
        stored && teamOrgIds.has(stored) ? stored : null;
    const workspace = workspaceOf(orgId);
    return placed
        .filter((item) => workspaceOf(item.orgId) !== workspace)
        .map((item) => item.id);
}

type MessageAttachments = {
    files?: { document_id?: string | null }[] | null;
    skill?: { id?: string | null } | null;
    playbook?: { id?: string | null } | null;
};

type AttachmentIds = {
    documents: Set<string>;
    skills: Set<string>;
    playbooks: Set<string>;
};

const ATTACHMENT_KINDS = ["documents", "skills", "playbooks"] as const;

/** Documents, saved skills and playbooks attached to `messages`. Catalog
 *  skills belong to no workspace and are left out, and so is a playbook
 *  id that cannot name a row. */
function attachmentIds(messages: MessageAttachments[]): AttachmentIds {
    const ids: AttachmentIds = {
        documents: new Set(),
        skills: new Set(),
        playbooks: new Set(),
    };
    for (const message of messages) {
        for (const file of message.files ?? []) {
            if (typeof file?.document_id === "string" && file.document_id)
                ids.documents.add(file.document_id);
        }
        const skillId = message.skill?.id;
        if (
            typeof skillId === "string" &&
            skillId &&
            catalogKeyFromSkillId(skillId) === null
        )
            ids.skills.add(skillId);
        const playbookId = message.playbook?.id;
        if (typeof playbookId === "string" && isUuid(playbookId))
            ids.playbooks.add(playbookId);
    }
    return ids;
}

/** Where a chat's turns are stored. */
export type StoredChatMessagesTable = "chat_messages" | "word_chat_messages";

type ChatAttachments<T extends MessageAttachments = MessageAttachments> = {
    messages: T[];
    /** The stored chat, when the turn continues one. */
    chatId: string | null;
    /** The organization the chat belongs to, or null. */
    orgId: string | null | undefined;
    messagesTable?: StoredChatMessagesTable;
    storedHistory?: "exempt" | "checked";
};

/**
 * The attachments — documents, saved skills and playbooks — a chat turn would bring
 * in from another workspace. Web, project and Word chats all ask here.
 *
 * `messages` is what the client sent — the whole conversation, every turn —
 * so every attachment in it is looked at, not just the last message's.
 *
 * `storedHistory` decides what happens to what the stored conversation
 * already has attached:
 *
 *   "exempt"   let through, so a chat that drew on another workspace before
 *              this rule keeps working (web and project chats);
 *   "checked"  refused like a new attachment. A Word chat is checked: its
 *              memory and settings follow the chat's workspace, and Word
 *              chats from before they had one may hold another workspace's
 *              files, which the client does not always resend.
 *
 * Returns the offending ids; a read failure throws.
 */
export async function findNewAttachmentsOutsideWorkspace(
    db: Db,
    params: ChatAttachments,
): Promise<string[]> {
    return (await checkAttachmentWorkspaces(db, params)).outside;
}

async function checkAttachmentWorkspaces(db: Db, params: ChatAttachments) {
    let history: (MessageAttachments & { author_user_id: string | null })[] = [];
    const requested = attachmentIds(params.messages);
    const checkHistory = params.storedHistory === "checked";
    const isEmpty = () =>
        ATTACHMENT_KINDS.every((kind) => requested[kind].size === 0);
    if (params.chatId && (checkHistory || !isEmpty())) {
        // A page cap must not hide the caller's own earlier attachments.
        history = await selectAllByKey("chat attachment history", () =>
            db.from(params.messagesTable ?? "chat_messages")
                .select("id, files, skill, playbook, author_user_id")
                .eq("chat_id", params.chatId)
                .eq("role", "user"),
        );
        const stored = attachmentIds(history);
        for (const kind of ATTACHMENT_KINDS) {
            for (const id of stored[kind]) {
                if (checkHistory) requested[kind].add(id);
                else requested[kind].delete(id);
            }
        }
    }
    if (isEmpty()) return { outside: [], history };
    const documents = await findDocumentsOutsideWorkspace(
        db,
        [...requested.documents],
        params.orgId,
        { includeSkillAssets: true },
    );
    const filed = [
        ...(await readFiledOrgs(db, "skills", requested.skills)),
        ...(await readFiledOrgs(db, "playbooks", requested.playbooks)),
    ];
    const skillsAndPlaybooks = await idsOutsideWorkspace(
        db,
        params.orgId,
        filed.map(([id, orgId]) => ({ id, orgId })),
    );
    return { outside: [...documents, ...skillsAndPlaybooks], history };
}

/** Check the files being saved, including answers to document prompts, even
 * when the same ID already occurs in this chat's history. */
export async function validateChatAttachments<T extends MessageAttachments & { role: string }>(
    db: Db,
    params: ChatAttachments<T> & { userId: string; userEmail?: string },
) {
    const { messages, userId, userEmail } = params;
    const { outside, history } = await checkAttachmentWorkspaces(db, params);
    if (outside.length) {
        return {
            ok: false as const,
            status: 400,
            code: DOCUMENT_WORKSPACE_MISMATCH_CODE,
            detail: CHAT_ATTACHMENT_WORKSPACE_MISMATCH_DETAIL,
        };
    }

    const lastUser = [...messages].reverse().find((message) => message.role === "user");
    if (lastUser?.files?.length) {
        const ids = [...attachmentIds([lastUser]).documents];
        const allowed = new Set(await filterAccessibleDocumentIds(ids, userId, userEmail, db));
        if (ids.some((id) => !allowed.has(id.toLowerCase()))) {
            return {
                ok: false as const,
                status: 403,
                detail: "You do not have access to one or more attached documents.",
            };
        }
    }

    // Only replay files the caller attached themselves. Older messages may
    // contain unchecked IDs, and the client resends the entire conversation.
    // Word chats have just one author, including device-only history.
    if (params.messagesTable === "word_chat_messages") {
        return { ok: true as const, documentMessages: messages, lastUser };
    }
    const own = attachmentIds(
        history.filter((row) => row.author_user_id === userId),
    ).documents;
    const documentMessages = messages.map((message) => {
        if (message === lastUser || !message.files?.length) return message;
        return {
            ...message,
            files: message.files.filter((file) => file.document_id && own.has(file.document_id)),
        };
    });
    return { ok: true as const, documentMessages, lastUser };
}
