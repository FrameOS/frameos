// Reporting what the AI chat wrote (docs/ai-chat.md "Reporting a reply"),
// against a real database: a live turn's `done` names the stored reply, the
// report keeps the server's copy of it whatever becomes of the chat, only the
// chat's owner can report it, and the notice to the operator quotes nothing.

import { eq, sql } from "drizzle-orm";
import {
  accounts,
  accountSettings,
  aiChats,
  aiReplyReports,
  createDb,
  upsertAccountFromIdentity,
} from "@frameos-cloud/db";
import { NextRequest } from "next/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSession, sessionCookieName } from "../../lib/session";
import { resetRateLimitForTests } from "../../lib/rate-limit";
import { waitForPendingAiMetering } from "../../lib/billing";

const cookieJar = vi.hoisted(() => new Map<string, string>());
const captured = vi.hoisted(
  () => [] as { event: string; distinctId: string; properties: Record<string, unknown> }[],
);

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = cookieJar.get(name);
      return value === undefined ? undefined : { name, value };
    },
  }),
  headers: async () => new Headers(),
}));

vi.mock("../../lib/posthog-capture", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/posthog-capture")>()),
  capturePostHogEvent: async (event: string, distinctId: string, properties: Record<string, unknown>) => {
    captured.push({ distinctId, event, properties });
  },
}));

vi.mock("../../lib/ai/openai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/ai/openai")>();
  return {
    ...actual,
    streamResponse: async ({ onTextDelta }: { onTextDelta: (delta: string) => void }) => {
      onTextDelta("something rude");
      return {
        functionCalls: [],
        output: [],
        outputText: "something rude",
        status: "completed",
        usage: actual.emptyUsage(),
      };
    },
  };
});

import { PATCH as resolveReport } from "../../../app/api/admin/ai-reports/[reportId]/route";
import { POST as chatRoute } from "../../../app/api/ai/chat/route";
import { DELETE as deleteChatRoute } from "../../../app/api/ai/chats/[chatId]/route";
import { POST as reportRoute } from "../../../app/api/ai/chats/[chatId]/messages/[messageId]/report/route";
import { listOpenAiReplyReportsForAdmin } from "../../lib/admin";
import { appendChatMessage, ensureChat } from "../../lib/ai/chat-store";
import { resetSpendReservationsForTests } from "../../lib/ai/spend-reservations";
import { resetTurnsForTests } from "../../lib/ai/turn-runner";

const baseUrl = "http://localhost:3000";
const db = createDb();
let userCounter = 0;

afterAll(async () => {
  await waitForPendingAiMetering();
  await db.$client.end({ timeout: 5 });
});

beforeEach(async () => {
  resetRateLimitForTests();
  resetSpendReservationsForTests();
  resetTurnsForTests();
  cookieJar.clear();
  captured.length = 0;
  await waitForPendingAiMetering();
  const tables = await db.execute<{ tablename: string }>(
    sql`select tablename from pg_tables where schemaname = 'public'`,
  );
  const names = tables
    .map((row) => row.tablename)
    .filter((name) => name !== "schema_migrations")
    .map((name) => `"${name}"`);
  await db.execute(sql.raw(`TRUNCATE TABLE ${names.join(", ")} CASCADE`));
});

async function signIn() {
  userCounter += 1;
  const providerSubject = `ai-reports-user-${userCounter}`;
  const email = `ai-reports-${userCounter}@example.com`;
  const { accountId } = await upsertAccountFromIdentity(db, {
    displayName: `AI Reports User ${userCounter}`,
    email,
    emailVerified: true,
    providerIssuer: "https://accounts.google.com",
    providerKey: "google",
    providerSubject,
  });
  cookieJar.set(
    sessionCookieName,
    await createSession(db, {
      accountId,
      email,
      providerIssuer: "https://accounts.google.com",
      providerSubject,
    }),
  );
  return { accountId, email };
}

function request(path: string, method: string, body?: unknown) {
  return new NextRequest(new URL(path, baseUrl), {
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: { "content-type": "application/json", origin: baseUrl },
    method,
  });
}

async function report(chatId: string, messageId: string, reason: unknown = "This is rude") {
  const response = await reportRoute(
    request(`/api/ai/chats/${chatId}/messages/${messageId}/report`, "POST", { reason }),
    { params: Promise.resolve({ chatId, messageId }) },
  );
  return { body: (await response.json()) as Record<string, unknown>, status: response.status };
}

// A chat of the signed-in account with one reply of the AI in it.
async function chatWithReply(accountId: string, content = "a reply") {
  const chatId = crypto.randomUUID();
  await ensureChat(db, accountId, { chatId });
  await appendChatMessage(db, chatId, { content: "hello", role: "user" });
  const messageId = await appendChatMessage(db, chatId, { content, role: "assistant", tool: "reply" });
  return { chatId, messageId: String(messageId) };
}

describe("reporting a reply", () => {
  it("names the stored reply in `done`, and keeps the server's copy of it", async () => {
    const { accountId, email } = await signIn();
    await db.insert(accountSettings).values({ accountId, key: "openAI", value: { backendApiKey: "sk-test" } });
    const chatId = crypto.randomUUID();
    const turn = await chatRoute(request("/api/ai/chat", "POST", { chatId, prompt: "say hi" }));
    const done = (await turn.text())
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .at(-1)!;
    expect(done).toMatchObject({ reply: "something rude", type: "done" });
    const messageId = done.messageId as string;
    expect(messageId).toMatch(/^\d+$/);

    expect(await report(chatId, messageId)).toEqual({ body: { status: "reported" }, status: 200 });
    expect(await report(chatId, messageId, "Again")).toEqual({
      body: { status: "already_reported" },
      status: 200,
    });

    const rows = await db.select().from(aiReplyReports);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      accountId,
      chatId,
      messageId: Number(messageId),
      reason: "This is rude",
      reply: "something rude",
      status: "open",
    });

    // The notice says that there is one, and nothing of what it says or of
    // who it is (signup-notifications.ts is the rule).
    const notices = captured.filter((entry) => entry.event === "ai reply reported");
    expect(notices).toHaveLength(1);
    expect(notices[0]!.properties.reports_url).toMatch(/\/admin\/reports$/);
    const sent = JSON.stringify(notices[0]!.properties);
    for (const secret of [email, "something rude", "This is rude"]) {
      expect(sent).not.toContain(secret);
    }
  });

  it("takes only a reply of the AI in a chat of one's own", async () => {
    const owner = await signIn();
    const { chatId, messageId } = await chatWithReply(owner.accountId);
    const prompt = await appendChatMessage(db, chatId, { content: "a question", role: "user" });
    const failure = await appendChatMessage(db, chatId, { content: "AI chat failed", role: "assistant", tool: "error" });
    const other = await chatWithReply(owner.accountId);
    for (const [chat, message] of [
      [chatId, String(prompt)],
      [chatId, String(failure)],
      // Another chat's message, and ids that are none.
      [other.chatId, messageId],
      [chatId, "99999999999999999999"],
      [chatId, "1 or 1=1"],
      ["not-a-chat", messageId],
    ] as const) {
      expect((await report(chat, message)).status).toBe(404);
    }
    expect(await report(chatId, messageId, "  ")).toEqual({ body: { error: "invalid_reason" }, status: 400 });

    await signIn(); // somebody else
    expect((await report(chatId, messageId)).status).toBe(404);
    cookieJar.clear();
    expect((await report(chatId, messageId)).status).toBe(401);
    expect(await db.select().from(aiReplyReports)).toHaveLength(0);
  });

  it("outlives its chat, not its account", async () => {
    const { accountId } = await signIn();
    const { chatId, messageId } = await chatWithReply(accountId, "kept");
    expect((await report(chatId, messageId)).status).toBe(200);

    const deleted = await deleteChatRoute(request(`/api/ai/chats/${chatId}`, "DELETE"), {
      params: Promise.resolve({ chatId }),
    });
    expect(deleted.status).toBe(200);
    expect(await db.select().from(aiChats)).toHaveLength(0);
    const [row] = await db.select().from(aiReplyReports);
    expect(row).toMatchObject({ chatId: null, reply: "kept" });

    await db.delete(accounts).where(eq(accounts.id, accountId));
    expect(await db.select().from(aiReplyReports)).toHaveLength(0);
  });

  it("is listed for superadmins until one resolves it", async () => {
    const reporter = await signIn();
    const { chatId, messageId } = await chatWithReply(reporter.accountId, "look at this");
    await report(chatId, messageId);
    const [open] = await listOpenAiReplyReportsForAdmin(db);
    expect(open).toMatchObject({ reason: "This is rude", reply: "look at this", reporterEmail: reporter.email });

    const resolve = async () =>
      (
        await resolveReport(request(`/api/admin/ai-reports/${open!.id}`, "PATCH", { status: "resolved" }), {
          params: Promise.resolve({ reportId: open!.id }),
        })
      ).status;
    expect(await resolve()).toBe(403); // the reporter is no superadmin

    const admin = await signIn();
    await db.update(accounts).set({ isSuperadmin: true }).where(eq(accounts.id, admin.accountId));
    expect(await resolve()).toBe(200);
    expect(await listOpenAiReplyReportsForAdmin(db)).toHaveLength(0);
    const [row] = await db.select().from(aiReplyReports);
    expect(row).toMatchObject({ resolvedByAccountId: admin.accountId, status: "resolved" });
  });
});
