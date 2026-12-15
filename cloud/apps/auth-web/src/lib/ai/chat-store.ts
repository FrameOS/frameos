// Persistence for AI chats. The cloud chat used to be stateless (history
// vanished on reload); v2 stores every turn. Chat ids are client-minted uuids
// — ownership is checked on every access, and an id owned by another account
// is refused, never adopted.
import { and, asc, desc, eq, isNull, lt, sql } from "drizzle-orm";
import { aiChatMessages, aiChats, createDb } from "@frameos-cloud/db";
import { stopTurnsForChat } from "./turn-runner";

type Database = ReturnType<typeof createDb>;

export const maxChatsPerAccount = 100;
export const maxMessagesPerChat = 400;
// What one persisted message may weigh. The message cap bounds the count;
// without these, one turn that delivered twenty large scenes (or a scene the
// model padded with a megabyte of markdown) would go whole into
// ai_chat_messages.payload and be re-read on every chat open. Over the cap
// the payload is replaced by a marker the client renders as "too large to
// replay" and the text is cut; the turn's live stream already showed both.
export const maxMessageContentBytes = 256 * 1024;
export const maxMessagePayloadBytes = 1024 * 1024;

export type PersistedMessage = {
  role: "user" | "assistant";
  content: string;
  tool?: string | null;
  payload?: unknown;
};

// The message as stored: content and payload each within their byte cap.
// Pure so the rule is unit-testable without a database.
export function boundMessageForStorage(message: PersistedMessage): {
  content: string;
  payload: unknown;
  truncated: boolean;
} {
  let truncated = false;
  let content = message.content;
  if (Buffer.byteLength(content, "utf8") > maxMessageContentBytes) {
    content = `${Buffer.from(content, "utf8").subarray(0, maxMessageContentBytes).toString("utf8")}\n\n[message truncated]`;
    truncated = true;
  }
  let payload: unknown = message.payload ?? null;
  if (payload !== null) {
    const bytes = Buffer.byteLength(JSON.stringify(payload) ?? "", "utf8");
    if (bytes > maxMessagePayloadBytes) {
      payload = { bytes, max_bytes: maxMessagePayloadBytes, truncated: true };
      truncated = true;
    }
  }
  return { content, payload, truncated };
}
export const maxChatTitleChars = 60;

// A chat's title is its first user message, cut to one line: what the drawer
// lists it under. Pure so the rule is unit-testable.
export function deriveChatTitle(prompt: string): string | null {
  const line = prompt.replace(/\s+/g, " ").trim();
  if (!line) {
    return null;
  }
  if (line.length <= maxChatTitleChars) {
    return line;
  }
  const cut = line.slice(0, maxChatTitleChars);
  if (line[maxChatTitleChars] === " ") {
    return `${cut}…`;
  }
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > maxChatTitleChars / 2 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

// postgres.js surfaces SQLSTATE on `code` (drizzle wraps it as `cause`);
// 23503 = foreign_key_violation, which is what an insert into
// ai_chat_messages raises once the chat row is gone (deleted or evicted
// while its turn was still running).
export function isForeignKeyViolation(error: unknown): boolean {
  for (let depth = 0; depth < 4 && typeof error === "object" && error !== null; depth += 1) {
    if ((error as { code?: unknown }).code === "23503") {
      return true;
    }
    error = (error as { cause?: unknown }).cause;
  }
  return false;
}

const chatIdPattern = /^[0-9a-f-]{36}$/i;

export function isChatId(value: unknown): value is string {
  return typeof value === "string" && chatIdPattern.test(value);
}

export async function chatForAccount(
  db: Database,
  accountId: string,
  chatId: string,
) {
  if (!isChatId(chatId)) {
    return undefined;
  }
  const [chat] = await db
    .select()
    .from(aiChats)
    .where(and(eq(aiChats.id, chatId), eq(aiChats.accountId, accountId)))
    .limit(1);
  return chat;
}

// Get-or-create. Returns undefined when the id exists but belongs to someone
// else (the caller should answer 403, not create a shadow chat).
export async function ensureChat(
  db: Database,
  accountId: string,
  input: {
    chatId: string;
    frameId?: string | null;
    contextType?: string | null;
    contextId?: string | null;
  },
) {
  if (!isChatId(input.chatId)) {
    return undefined;
  }
  const [existing] = await db
    .select()
    .from(aiChats)
    .where(eq(aiChats.id, input.chatId))
    .limit(1);
  if (existing) {
    return existing.accountId === accountId ? existing : undefined;
  }
  const contextType =
    input.contextType === "scene" || input.contextType === "app"
      ? input.contextType
      : "frame";
  const [created] = await db
    .insert(aiChats)
    .values({
      accountId,
      contextId: input.contextId ?? null,
      contextType,
      frameId: input.frameId ?? null,
      id: input.chatId,
    })
    .onConflictDoNothing()
    .returning();
  if (!created) {
    // Lost a concurrent insert race; re-read with the ownership check.
    return chatForAccount(db, accountId, input.chatId);
  }
  // Cap chats per account: drop the oldest beyond the limit.
  const stale = await db
    .select({ id: aiChats.id })
    .from(aiChats)
    .where(eq(aiChats.accountId, accountId))
    .orderBy(desc(aiChats.updatedAt), desc(aiChats.id))
    .offset(maxChatsPerAccount);
  if (stale.length > 0) {
    for (const chat of stale) {
      await deleteChat(db, chat.id, "This chat was removed to make room for newer ones.");
    }
  }
  return created;
}

// Deletes a chat (its messages cascade). A turn still running on it is
// stopped first, so it ends as "stopped" rather than failing on the foreign
// key when it tries to persist its reply.
export async function deleteChat(
  db: Database,
  chatId: string,
  stopDetail = "The chat was deleted.",
) {
  stopTurnsForChat(chatId, stopDetail);
  await db.delete(aiChats).where(eq(aiChats.id, chatId));
}

// Persists one message and returns its id. Returns false — and writes nothing
// — when the chat row no longer exists: a turn whose chat was deleted while it
// ran must not surface that as a failure of its own.
export async function appendChatMessage(
  db: Database,
  chatId: string,
  message: PersistedMessage,
): Promise<number | false> {
  const bounded = boundMessageForStorage(message);
  let messageId: number;
  try {
    const [row] = await db
      .insert(aiChatMessages)
      .values({
        chatId,
        content: bounded.content,
        payload: bounded.payload,
        role: message.role,
        tool: message.tool ?? null,
      })
      .returning({ id: aiChatMessages.id });
    messageId = row!.id;
  } catch (error) {
    if (isForeignKeyViolation(error)) {
      return false;
    }
    throw error;
  }
  // The first user message names the chat; later ones leave the title alone.
  const title = message.role === "user" ? deriveChatTitle(message.content) : null;
  await db
    .update(aiChats)
    .set({
      messageCount: sql`${aiChats.messageCount} + 1`,
      ...(title ? { title: sql`coalesce(${aiChats.title}, ${title})` } : {}),
      updatedAt: new Date(),
    })
    .where(eq(aiChats.id, chatId));
  // Cap messages per chat (keep the newest window). message_count follows
  // what is actually retained, not the number ever written.
  const [cutoff] = await db
    .select({ id: aiChatMessages.id })
    .from(aiChatMessages)
    .where(eq(aiChatMessages.chatId, chatId))
    .orderBy(desc(aiChatMessages.id))
    .offset(maxMessagesPerChat)
    .limit(1);
  if (cutoff) {
    await db
      .delete(aiChatMessages)
      .where(
        and(eq(aiChatMessages.chatId, chatId), lt(aiChatMessages.id, cutoff.id + 1)),
      );
    await db
      .update(aiChats)
      .set({
        messageCount: sql`(select count(*)::int from ${aiChatMessages} where ${aiChatMessages.chatId} = ${aiChats.id})`,
      })
      .where(eq(aiChats.id, chatId));
  }
  return messageId;
}

// The tools a stored assistant row can have that the AI did not write: a
// failure's text, and the voice chat's log of the tools that ran.
const notAReply = new Set(["error", "log"]);

// One reply of the AI in a chat of this account, or undefined: what a report
// is about (app/api/ai/chats/[chatId]/messages/[messageId]/report).
export async function replyForAccount(
  db: Database,
  accountId: string,
  chatId: string,
  messageId: string,
) {
  // Message ids are bigints that fit a JS number; a longer one is not ours.
  if (!/^\d{1,15}$/.test(messageId)) {
    return undefined;
  }
  const chat = await chatForAccount(db, accountId, chatId);
  if (!chat) {
    return undefined;
  }
  const [message] = await db
    .select()
    .from(aiChatMessages)
    .where(and(eq(aiChatMessages.chatId, chat.id), eq(aiChatMessages.id, Number(messageId))))
    .limit(1);
  if (!message || message.role !== "assistant" || notAReply.has(message.tool ?? "")) {
    return undefined;
  }
  return { chat, message };
}

export async function listChats(
  db: Database,
  accountId: string,
  options: { frameId?: string | null; frameless?: boolean; limit: number; offset: number },
) {
  const conditions = [eq(aiChats.accountId, accountId)];
  if (options.frameId) {
    conditions.push(eq(aiChats.frameId, options.frameId));
  } else if (options.frameless) {
    // The frames home's drawer: the chats about no frame.
    conditions.push(isNull(aiChats.frameId));
  }
  const rows = await db
    .select()
    .from(aiChats)
    .where(and(...conditions))
    .orderBy(desc(aiChats.updatedAt))
    .limit(options.limit + 1)
    .offset(options.offset);
  const hasMore = rows.length > options.limit;
  const page = hasMore ? rows.slice(0, options.limit) : rows;
  return {
    chats: page.map((chat) => ({
      contextId: chat.contextId,
      contextType: chat.contextType,
      createdAt: chat.createdAt.toISOString(),
      frameId: chat.frameId,
      id: chat.id,
      messageCount: chat.messageCount,
      sceneId: chat.contextType === "scene" ? chat.contextId : null,
      title: chat.title,
      updatedAt: chat.updatedAt.toISOString(),
    })),
    hasMore,
    nextOffset: options.offset + page.length,
  };
}

export async function chatMessages(db: Database, chatId: string) {
  const rows = await db
    .select()
    .from(aiChatMessages)
    .where(eq(aiChatMessages.chatId, chatId))
    .orderBy(asc(aiChatMessages.id));
  return rows.map((row) => ({
    content: row.content,
    createdAt: row.createdAt.toISOString(),
    id: String(row.id),
    // Structured extras of the turn (delivered scenes), so a client that lost
    // the live stream can still pick up what the assistant made.
    payload: row.payload ?? null,
    role: row.role as "user" | "assistant",
    tool: row.tool,
  }));
}

// Bounds on what a chat's history puts back into the model context. A
// persisted reply can be long (a model that pasted a scene into its answer,
// or a user who pasted a document); each item is cut and the whole window is
// bounded, so a chat cannot grow its own per-turn context without limit.
export const maxHistoryItemChars = 8_000;
export const maxHistoryTotalChars = 60_000;

export function boundHistory(
  items: { role: "user" | "assistant"; content: string }[],
): { role: "user" | "assistant"; content: string }[] {
  const bounded: { role: "user" | "assistant"; content: string }[] = [];
  let budget = maxHistoryTotalChars;
  // Newest first, so what is dropped when the window is full is the oldest.
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (budget <= 0) {
      break;
    }
    const cut = Math.min(item.content.length, maxHistoryItemChars, budget);
    const content =
      cut < item.content.length
        ? `${item.content.slice(0, cut)}\n…(truncated)`
        : item.content;
    budget -= cut;
    bounded.unshift({ content, role: item.role });
  }
  return bounded;
}

// The model-facing history: recent user/assistant turns as plain text.
export async function historyForModel(
  db: Database,
  chatId: string,
  limit = 12,
): Promise<{ role: "user" | "assistant"; content: string }[]> {
  const rows = await db
    .select()
    .from(aiChatMessages)
    .where(eq(aiChatMessages.chatId, chatId))
    .orderBy(desc(aiChatMessages.id))
    .limit(limit);
  rows.reverse();
  return boundHistory(
    rows
      .filter(
        (row) =>
          (row.role === "user" || row.role === "assistant") && row.content.trim(),
      )
      .map((row) => ({
        content: row.content,
        role: row.role as "user" | "assistant",
      })),
  );
}
