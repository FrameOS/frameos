import { and, eq } from "drizzle-orm";
import { aiReplyReports } from "@frameos-cloud/db";
import { NextRequest, NextResponse } from "next/server";
import { getSuperadminContext, superadminRefusal } from "../../../../../src/lib/admin";
import { recordAuditEvent } from "../../../../../src/lib/audit";
import { csrfResponse } from "../../../../../src/lib/csrf";
import {
  jsonError,
  parseOptionalString,
  readJsonObject,
  requireDatabase,
} from "../../../../../src/lib/device-flow";
import { rateLimitResponse } from "../../../../../src/lib/rate-limit";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ reportId: string }> };

// Resolve a report of an AI reply from the superadmin queue. Resolving is
// just closing it; what there is to do about a reply (the prompt, the model,
// the linter) is done in the code.
export async function PATCH(request: NextRequest, context: RouteContext) {
  const csrf = csrfResponse(request);
  if (csrf) {
    return csrf;
  }
  const limited = await rateLimitResponse(request, "admin:reports", {
    limit: 120,
    windowMs: 15 * 60 * 1000,
  });
  if (limited) {
    return limited;
  }
  const admin = await getSuperadminContext({ mutation: true });
  if (admin.kind !== "ok") {
    return superadminRefusal(admin);
  }
  const { db, response } = requireDatabase();
  if (!db) {
    return response;
  }

  const { reportId } = await context.params;
  if (!/^[0-9a-f-]{36}$/i.test(reportId)) {
    return jsonError("report_not_found", 404);
  }
  const body = await readJsonObject(request);
  if (parseOptionalString(body.status) !== "resolved") {
    return jsonError("invalid_status", 400);
  }

  const [report] = await db
    .select({ accountId: aiReplyReports.accountId, status: aiReplyReports.status })
    .from(aiReplyReports)
    .where(eq(aiReplyReports.id, reportId))
    .limit(1);
  if (!report) {
    return jsonError("report_not_found", 404);
  }
  const [resolved] = await db
    .update(aiReplyReports)
    .set({ resolvedAt: new Date(), resolvedByAccountId: admin.accountId, status: "resolved" })
    .where(and(eq(aiReplyReports.id, reportId), eq(aiReplyReports.status, "open")))
    .returning({ id: aiReplyReports.id });
  if (resolved) {
    await recordAuditEvent(db, {
      accountId: report.accountId,
      actor: { accountId: admin.accountId, role: "superadmin" },
      eventType: "ai.reply_report_resolved",
      target: { reportId },
    });
  }
  return NextResponse.json({ status: "resolved" });
}
