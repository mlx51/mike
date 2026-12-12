import { filterAccessibleDocumentIds } from "./access";
import { selectAllByKey, selectInBatches } from "./batchedQuery";
import type { Db } from "./supabase";

type Row = Record<string, unknown>;
type TurnSources = {
    id: string;
    chat_id: string;
    author_user_id: string | null;
    source_document_ids: string[] | null;
};

function loadTurnSources(db: Db, chatIds: string[]) {
    return selectInBatches<TurnSources>(
        "review chat sources",
        chatIds,
        batch => selectAllByKey("review chat sources", () =>
            db.from("tabular_review_chat_messages")
                .select("id, chat_id, author_user_id, source_document_ids")
                .in("chat_id", batch)
                .eq("role", "user"),
        ),
    );
}

/**
 * A project memory file has a wider audience than a review chat. Only
 * documents in that same project inherit its readers. Check the entire
 * history, since a follow-up can repeat an earlier answer.
 */
export async function reviewChatSourcesInProject(
    db: Db,
    chatId: string,
    projectId: string,
): Promise<boolean> {
    const turns = await loadTurnSources(db, [chatId]);
    if (!turns.length || turns.some(turn => turn.source_document_ids == null)) return false;
    const ids = new Set(turns.flatMap(turn => turn.source_document_ids ?? []));
    const documents = await selectInBatches("review chat project documents", ids, batch =>
        db.from("documents").select("id").eq("project_id", projectId).in("id", batch),
    );
    return documents.length === ids.size;
}

/**
 * Call only after authorizing the parent reviews. A thread can quote any row
 * the model saw, even without a citation or after the row is removed. Check
 * all turns together so the same document is authorized once per request.
 */
export async function readableReviewChatSources(
    db: Db,
    reviews: Row[],
    chats: Row[],
    userId: string,
    userEmail: string | null | undefined,
): Promise<Map<string, Set<string>>> {
    const byReview = new Map(reviews.map(review => [review.id, review]));
    const turns = await loadTurnSources(db, chats.map(chat => chat.id as string));
    const sources = new Map<string, Set<string>>();
    const legacy = new Set<string>();
    const otherAuthor = new Set<string>();
    for (const turn of turns) {
        const ids = sources.get(turn.chat_id) ?? new Set<string>();
        sources.set(turn.chat_id, ids);
        if (turn.source_document_ids == null) legacy.add(turn.chat_id);
        if (turn.author_user_id && turn.author_user_id !== userId)
            otherAuthor.add(turn.chat_id);
        for (const id of turn.source_document_ids ?? []) ids.add(id);
    }

    // Earlier turns have no trustworthy record of removed sources. Keep those
    // threads private to their author and recheck every current document.
    for (const chat of chats) {
        const id = chat.id as string;
        if (sources.has(id) && !legacy.has(id)) continue;
        const review = byReview.get(chat.review_id);
        if (!review || chat.user_id !== userId || otherAuthor.has(id)) {
            sources.delete(id);
            continue;
        }
        const ids = sources.get(id) ?? new Set<string>();
        for (const source of (review.document_ids ?? []) as string[]) ids.add(source);
        sources.set(id, ids);
    }

    const allIds = new Set<string>();
    for (const ids of sources.values()) for (const id of ids) allIds.add(id);
    const readable = new Set(await filterAccessibleDocumentIds([...allIds], userId, userEmail, db));
    for (const [chatId, ids] of sources) {
        if (![...ids].every(id => readable.has(id))) sources.delete(chatId);
    }
    return sources;
}
