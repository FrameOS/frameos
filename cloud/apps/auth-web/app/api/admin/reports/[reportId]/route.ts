import { eq } from "drizzle-orm";
import {
  accounts,
  storeSceneReports,
  storeScenes,
} from "@frameos-cloud/db";
import { recordAuditEvent } from "../../../../../src/lib/audit";
import { NextRequest, NextResponse } from "next/server";
import { getSuperadminContext, superadminRefusal } from "../../../../../src/lib/admin";
import { csrfResponse } from "../../../../../src/lib/csrf";
import {
  jsonError,
  parseOptionalString,
  readJsonObject,
  requireDatabase,
} from "../../../../../src/lib/device-flow";
import { sendReportDecisionNotice } from "../../../../../src/lib/moderation-notices";
import { rateLimitResponse } from "../../../../../src/lib/rate-limit";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ reportId: string }> };

// Resolve a scene report from the superadmin queue. Resolving is just
// closing the report — pulling the scene or banning the publisher are
// separate, deliberate actions. Closing it tells the reporter what was
// decided (moderation-notices.ts): the scene is gone if it is pulled by now
// and stays if it is not, so pull first and resolve after.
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
    .select({
      id: storeSceneReports.id,
      reporterAccountId: storeSceneReports.reporterAccountId,
      sceneId: storeSceneReports.sceneId,
      status: storeSceneReports.status,
    })
    .from(storeSceneReports)
    .where(eq(storeSceneReports.id, reportId))
    .limit(1);
  if (!report) {
    return jsonError("report_not_found", 404);
  }
  if (report.status === "resolved") {
    return NextResponse.json({ status: "resolved" });
  }

  await db
    .update(storeSceneReports)
    .set({
      resolvedAt: new Date(),
      resolvedByAccountId: admin.accountId,
      status: "resolved",
    })
    .where(eq(storeSceneReports.id, report.id));

  const [scene] = await db
    .select({
      accountId: storeScenes.accountId,
      name: storeScenes.name,
      status: storeScenes.status,
    })
    .from(storeScenes)
    .where(eq(storeScenes.id, report.sceneId))
    .limit(1);

  await recordAuditEvent(db, {
    accountId: scene?.accountId,
    actor: { accountId: admin.accountId, role: "superadmin" },
    eventType: "store.report_resolved",
    metadata: { name: scene?.name },
    target: { reportId: report.id, sceneId: report.sceneId },
  });

  if (scene && report.reporterAccountId) {
    const [reporter] = await db
      .select({ email: accounts.primaryEmail })
      .from(accounts)
      .where(eq(accounts.id, report.reporterAccountId))
      .limit(1);
    await sendReportDecisionNotice(
      reporter?.email,
      { removed: scene.status === "pulled", sceneName: scene.name },
      report.reporterAccountId,
    );
  }

  return NextResponse.json({ status: "resolved" });
}
