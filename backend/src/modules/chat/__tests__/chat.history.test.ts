import { describe, expect, it } from "vitest";
import { tableDb } from "../../../__tests__/helpers/tableDb";
import { scriptedDb } from "../../../__tests__/helpers/scriptedDb";
import { getWordChatWithMessages } from "../../word-chat/wordChat.service";
import { getAccessibleChat, getChatMessages, createAssistantHistoryLoader } from "../chat.service";

describe("chat history", () => {
  const rows = Array.from({ length: 1001 }, (_, id) => ({
    id: String(id), role: "user", content: String(id), created_at: id, chat_id: "c",
  }));
  it("loads newer messages beyond the first page in chronological order", async () => {
    const { db, calls } = tableDb({ chat_messages: [...rows].reverse() });
    const messages = await getChatMessages(db, "c");
    expect(messages).toHaveLength(rows.length);
    expect(messages.at(-1)?.id).toBe("1000");
    expect(calls.map(({ returned }) => returned)).toEqual([1000, 1, 0]);
  });

  it("pages Word transcripts before hydrating edits", async () => {
    const { db } = tableDb({
      word_documents: [{ id: "doc", user_id: "u", client_document_id: "doc" }],
      word_chats: [{ id: "c", word_document_id: "doc", user_id: "u", org_id: null }],
      word_chat_messages: rows,
    });
    const result = await getWordChatWithMessages(db, { chatId: "c", clientDocumentId: "doc", userId: "u" });
    expect(result.ok && result.messages.length).toBe(rows.length);
  });

  it.each(["chat_messages", "word_chat_messages"])("retains newest events in %s for model context", async (table) => {
    const { db } = tableDb({ [table]: rows.map((row) => ({ ...row, role: "assistant" })) }, { maxRows: 750 });
    const history = createAssistantHistoryLoader(db, "c", table);
    expect((await history()).data?.at(-1)?.content).toBe("1000");
  });

  it("does not turn database failures into a missing chat or empty transcript", async () => {
    const error = { code: "08006" };
    const { db } = scriptedDb([{ table: "chats", error }, { table: "chat_messages", error }]);
    await expect.soft(getAccessibleChat(db, { chatId: "c", userId: "u", userEmail: null })).rejects.toMatchObject({ cause: error });
    await expect.soft(getChatMessages(db, "c")).rejects.toMatchObject({ cause: error });
  });
});
