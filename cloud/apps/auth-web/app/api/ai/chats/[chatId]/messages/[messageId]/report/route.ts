import { NextRequest, NextResponse } from "next/server";
import { aiReplyReports } from "@frameos-cloud/db";
import { replyForAccount } from "../../../../../../../../src/lib/ai/chat-store";
import { recordAuditEvent } from "../../../../../../../../src/lib/audit";
import { csrfResponse } from "../../../../../../../../src/lib/csrf";
import {
  jsonError,
  parseOptionalString,
  readBoundedJsonObject,
  requireDatabase,
} from "../../../../../../../../src/lib/device-flow";
import { getAccountBaseUrl } from "../../../../../../../../src/lib/env";
import { capturePostHogEvent } from "../../../../../../../../src/lib/posthog-capture";
import {
  identityRateLimitResponse,
  rateLimitResponse,
} from "../../../../../../../../src/lib/rate-limit";
import { readSession } from "../../../../../../../../src/lib/session";
import {
  maxReportReasonLength,
  maxReportsPerDay,
} from "../../../../../../../../src/lib/store";

// A reason string.
const maxReportBodyBytes = 16 * 1024;

const aiReplyReportedEvent = "ai reply reported";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ chatId: string; messageId: string }> };

// Report something the AI chat wrote (docs/ai-chat.md "Reporting a reply"):
// {reason}. What was written is copied from the chat's own row, so the
// client sends no text of the AI's. Lands in the superadmin queue at
// /admin/reports; a second report of one reply is a no-op.
export async function POST(request: NextRequest, context: RouteContext) {
  const csrf = csrfResponse(request);
  if (csrf) {
    return csrf;
  }
  const limited = await rateLimitResponse(request, "ai:report", {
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
  const identityLimited = await identityRateLimitResponse(
    session.accountId,
    "ai:report",
    { limit: maxReportsPerDay, windowMs: 24 * 60 * 60 * 1000 },
  );
  if (identityLimited) {
    return identityLimited;
  }
  const { db, response } = requireDatabase();
  if (!db) {
    return response;
  }

  const { chatId, messageId } = await context.params;
  const reply = await replyForAccount(db, session.accountId, chatId, messageId);
  if (!reply) {
    return jsonError("message_not_found", 404);
  }

  const parsed = await readBoundedJsonObject(request, maxReportBodyBytes);
  if (parsed.response) {
    return parsed.response;
  }
  const reason = parseOptionalString(parsed.body.reason)?.slice(0, maxReportReasonLength);
  if (!reason) {
    return jsonError("invalid_reason", 400);
  }

  const [created] = await db
    .insert(aiReplyReports)
    .values({
      accountId: session.accountId,
      chatId: reply.chat.id,
      messageId: reply.message.id,
      reason,
      reply: reply.message.content,
      tool: reply.message.tool,
    })
    .onConflictDoNothing()
    .returning({ id: aiReplyReports.id });
  if (!created) {
    return NextResponse.json({ status: "already_reported" });
  }

  await recordAuditEvent(db, {
    accountId: session.accountId,
    actor: {
      accountId: session.accountId,
      providerSubject: session.providerSubject,
    },
    eventType: "ai.reply_reported",
    metadata: { tool: reply.message.tool },
    target: { chatId: reply.chat.id },
  });

  // Heads-up to the moderation channel, as a scene report's
  // (docs/deployment.md, "PostHog"). It names nobody and quotes nothing: the
  // reply and the reason are a private chat's, and /admin/reports, behind
  // `reports_url`, shows them.
  await capturePostHogEvent(aiReplyReportedEvent, session.accountId, {
    report_id: created.id,
    reports_url: new URL("/admin/reports", getAccountBaseUrl()).toString(),
    tool: reply.message.tool,
  });

  return NextResponse.json({ status: "reported" });
}
