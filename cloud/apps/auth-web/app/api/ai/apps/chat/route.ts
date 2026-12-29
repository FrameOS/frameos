import type { createDb } from "@frameos-cloud/db";
import { NextRequest, NextResponse } from "next/server";
import { aiRefusalResponse } from "../../../../../src/lib/ai/access";
import { admitAiTurn, maxRunningAiTurnsPerSurface, type AiTurn } from "../../../../../src/lib/ai/turn-spend";
import {
  readAppSources,
  runAppChat,
} from "../../../../../src/lib/ai/app-chat";
import {
  appendChatMessage,
  boundHistory,
  ensureChat,
  historyForModel,
} from "../../../../../src/lib/ai/chat-store";
import { emptyUsage } from "../../../../../src/lib/ai/openai";
import { aiErrorForPerson } from "../../../../../src/lib/ai/errors";
import { captureAiTurn } from "../../../../../src/lib/ai/telemetry";
import { csrfResponse } from "../../../../../src/lib/csrf";
import {
  jsonError,
  readJsonObject,
  requireDatabase,
} from "../../../../../src/lib/device-flow";
import { frameForAccount } from "../../../../../src/lib/frames";
import {
  identityRateLimitResponse,
  rateLimitResponse,
} from "../../../../../src/lib/rate-limit";
import { readSession } from "../../../../../src/lib/session";

export const runtime = "nodejs";
// One model call, no agent loop — but a large app rewrite on a reasoning
// model is still slow, so this sits well above the platform default.
export const maxDuration = 300;

// App-code chat for the cloud (the backend's twin is
// backend/app/api/ai_apps.py). Plain JSON in, plain JSON out — the SPA's
// chatLogic fakes the typing client-side for this panel, unlike the scene
// chat's NDJSON stream.
//
// The app's sources arrive in the request; the cloud stores none of them.

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

// Same bound as the scene chat's prompt; the sources are bounded by
// readAppSources (maxAppSourceChars) and the history by boundHistory.
const maxPromptChars = 20_000;

export async function POST(request: NextRequest) {
  const csrf = csrfResponse(request);
  if (csrf) {
    return csrf;
  }
  const limited = await rateLimitResponse(request, "ai:apps-chat", {
    limit: 60,
    windowMs: 15 * 60 * 1000,
  });
  if (limited) {
    return limited;
  }
  const session = await readSession();
  if (!session?.accountId) {
    return jsonError("login_required", 401);
  }
  const { db, response } = requireDatabase();
  if (!db) {
    return response;
  }
  const accountId = session.accountId;
  // Per account as well as per IP: each turn spends the shared key's budget.
  const accountLimited = await identityRateLimitResponse(
    accountId,
    "ai:apps-chat",
    { limit: 40, windowMs: 15 * 60 * 1000 },
  );
  if (accountLimited) {
    return accountLimited;
  }

  const body = await readJsonObject(request);
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!prompt) {
    return jsonError("invalid_prompt", 400, { detail: "Prompt is required" });
  }
  if (prompt.length > maxPromptChars) {
    return jsonError("prompt_too_long", 400, {
      detail: `A message can be at most ${maxPromptChars} characters.`,
      max_chars: maxPromptChars,
    });
  }
  const sources = readAppSources(body.sources);
  if (!sources) {
    return jsonError("invalid_sources", 400, {
      detail: "App sources are required",
    });
  }

  // Same key resolution as the scene chat, which this route used to
  // duplicate by reading the account's setting directly: the account's own
  // key wins, an operator's shared key stands in where the deployment
  // allows it, and the answer says which — so the turn can be metered
  // against whoever actually paid for it.
  const admitted = await admitAiTurn(db, accountId, {
    maxRunning: maxRunningAiTurnsPerSurface,
    surface: "app_chat",
  });
  if (!admitted.ok) {
    return aiRefusalResponse(admitted.refusal);
  }
  const { turn } = admitted;
  try {
    return await answerAppChat(request, { accountId, body, db, prompt, sources, turn });
  } finally {
    turn.finish();
  }
}

async function answerAppChat(
  request: NextRequest,
  {
    accountId,
    body,
    db,
    prompt,
    sources,
    turn,
  }: {
    accountId: string;
    body: Awaited<ReturnType<typeof readJsonObject>>;
    db: ReturnType<typeof createDb>;
    prompt: string;
    sources: NonNullable<ReturnType<typeof readAppSources>>;
    turn: AiTurn;
  },
): Promise<Response> {
  const { credentials } = turn;

  // A frame id the account does not own is dropped rather than refused: the
  // chat is about the app's code, and the frame is only how the panel groups
  // its conversations.
  const requestedFrameId = stringOrNull(body.frameId);
  const frame = requestedFrameId
    ? await frameForAccount(db, accountId, requestedFrameId)
    : undefined;
  const sceneId = stringOrNull(body.sceneId);
  const nodeId = stringOrNull(body.nodeId);

  const chat = await ensureChat(db, accountId, {
    chatId: stringOrNull(body.chatId) ?? crypto.randomUUID(),
    // Same composite the backend builds, so a chat opened on one app node is
    // not confused with another node's in the same scene.
    contextId: sceneId && nodeId ? `${sceneId}::${nodeId}` : null,
    contextType: "app",
    frameId: frame?.id ?? null,
  });
  if (!chat) {
    return jsonError("invalid_chat", 403, {
      detail: "This chat id belongs to another account.",
    });
  }

  let history = await historyForModel(db, chat.id);
  if (history.length === 0 && Array.isArray(body.history)) {
    history = (body.history as unknown[])
      .map((item) =>
        item && typeof item === "object" && !Array.isArray(item)
          ? (item as Record<string, unknown>)
          : null,
      )
      .filter(
        (item): item is Record<string, unknown> =>
          item !== null &&
          (item.role === "user" || item.role === "assistant") &&
          typeof item.content === "string" &&
          Boolean(item.content.trim()),
      )
      .map((item) => ({
        content: (item.content as string).trim(),
        role: item.role as "user" | "assistant",
      }))
      .slice(-12);
    history = boundHistory(history);
  }

  await appendChatMessage(db, chat.id, { content: prompt, role: "user" });

  // The metering handle for this call. The panel makes one model call per
  // request, so the request is the turn.
  const turnId = turn.id;
  const startedAt = Date.now();
  let failedUsage = emptyUsage();
  try {
    const result = await runAppChat({
      apiKey: credentials.apiKey,
      appKeyword: stringOrNull(body.appKeyword),
      appName: stringOrNull(body.appName),
      history,
      model: credentials.model,
      nodeId,
      onFailedUsage: (usage) => {
        failedUsage = usage;
      },
      prompt,
      reasoningEffort: credentials.reasoningEffort,
      sceneId,
      signal: request.signal,
      sources,
      telemetry: { accountId, chatId: chat.id, turnId },
    });
    turn.add(result.usage);
    await turn.meter({
      chatId: chat.id,
      credentialSource: credentials.source,
      model: credentials.model,
      rounds: 1,
      turnId,
      usage: result.usage,
    });
    // The turn summary the scene chat emits from its turn loop; here the
    // request is the turn. Same surface name as the meter row above, so the
    // reconcile can pair them.
    captureAiTurn({
      accountId,
      chatId: chat.id,
      deliveredTool: result.tool,
      disconnects: 0,
      durationMs: Date.now() - startedAt,
      model: credentials.model,
      outcome: "ok",
      resumes: 0,
      rounds: 1,
      surface: "app_chat",
      toolArgErrors: [],
      toolCalls: result.tool === "edit_app" ? ["write_app_files"] : [],
      turnId,
      usage: result.usage,
    });
    const messageId = await appendChatMessage(db, chat.id, {
      content: result.reply,
      // File contents are NOT persisted: they are already in the user's
      // editor, they can be large, and a chat row is not a version store.
      payload: result.files ? { files: Object.keys(result.files) } : null,
      role: "assistant",
      tool: result.tool,
    });
    return NextResponse.json({
      chatId: chat.id,
      ...(messageId === false ? {} : { messageId: String(messageId) }),
      reply: result.reply,
      tool: result.tool,
      ...(result.files ? { files: result.files } : {}),
    });
  } catch (error) {
    // A call that broke off was still billed for what it had read and written.
    if (failedUsage.inputTokens > 0) {
      turn.add(failedUsage);
      await turn.meter({
        chatId: chat.id,
        credentialSource: credentials.source,
        model: credentials.model,
        rounds: 1,
        turnId,
        usage: failedUsage,
      });
    }
    const detail = `App chat failed: ${aiErrorForPerson(error, credentials.source)}`;
    captureAiTurn({
      accountId,
      chatId: chat.id,
      deliveredTool: "error",
      disconnects: 0,
      durationMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
      model: credentials.model,
      outcome: request.signal.aborted ? "stopped" : "error",
      resumes: 0,
      rounds: 1,
      surface: "app_chat",
      toolArgErrors: [],
      toolCalls: [],
      turnId,
      usage: failedUsage,
    });
    try {
      await appendChatMessage(db, chat.id, {
        content: detail,
        role: "assistant",
        tool: "error",
      });
    } catch {
      // persisting the failure is best-effort
    }
    // The panel renders `detail` as the reply, so this reaches the user as
    // the assistant saying what went wrong rather than a silent dead chat.
    return NextResponse.json({ detail, error: "ai_failed" }, { status: 502 });
  }
}
