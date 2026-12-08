import { and, eq } from "drizzle-orm";
import { storeSceneReports, storeScenes } from "@frameos-cloud/db";
import { recordAuditEvent } from "../../../../../../src/lib/audit";
import { NextRequest, NextResponse } from "next/server";
import {
  consentCookieName,
  parseConsent,
} from "../../../../../../src/lib/analytics-consent";
import { csrfResponse } from "../../../../../../src/lib/csrf";
import {
  jsonError,
  parseOptionalString,
  readBoundedJsonObject,
  requireDatabase,
} from "../../../../../../src/lib/device-flow";
import { capturePostHogEvent } from "../../../../../../src/lib/posthog-capture";
import {
  getAccountBaseUrl,
  getScenesBaseUrl,
} from "../../../../../../src/lib/env";
import {
  identityRateLimitResponse,
  rateLimitResponse,
} from "../../../../../../src/lib/rate-limit";
import { readSession } from "../../../../../../src/lib/session";
import {
  maxReportReasonLength,
  maxReportsPerDay,
} from "../../../../../../src/lib/store";
import { storeRoute } from "../../../../../../src/lib/store-cache";

// A reason string.
const maxReportBodyBytes = 16 * 1024;

const storeSceneReportedEvent = "store scene reported";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ sceneId: string }> };

// Report a public scene. Reports need a signed-in
// account (raises the cost of report-spam) and land in the superadmin queue
// at /admin/reports. One open report per (scene, reporter) — enforced by a
// partial unique index — so re-reporting is a no-op.
async function handlePost(request: NextRequest, context: RouteContext) {
  const csrf = csrfResponse(request);
  if (csrf) {
    return csrf;
  }

  const limited = await rateLimitResponse(request, "store:report", {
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
    "store:report",
    { limit: maxReportsPerDay, windowMs: 24 * 60 * 60 * 1000 },
  );
  if (identityLimited) {
    return identityLimited;
  }

  const { db, response } = requireDatabase();
  if (!db) {
    return response;
  }

  const { sceneId } = await context.params;
  if (!/^[0-9a-f-]{36}$/i.test(sceneId)) {
    return jsonError("scene_not_found", 404);
  }

  const [scene] = await db
    .select({
      accountId: storeScenes.accountId,
      id: storeScenes.id,
      name: storeScenes.name,
      slug: storeScenes.slug,
      status: storeScenes.status,
      visibility: storeScenes.visibility,
    })
    .from(storeScenes)
    .where(
      and(
        eq(storeScenes.id, sceneId),
        eq(storeScenes.visibility, "public"),
        eq(storeScenes.status, "active"),
      ),
    )
    .limit(1);
  if (!scene) {
    return jsonError("scene_not_found", 404);
  }

  const parsed = await readBoundedJsonObject(request, maxReportBodyBytes);
  if (parsed.response) {
    return parsed.response;
  }
  const body = parsed.body;
  const reason = parseOptionalString(body.reason)?.slice(
    0,
    maxReportReasonLength,
  );
  if (!reason) {
    return jsonError("invalid_reason", 400);
  }

  const [created] = await db
    .insert(storeSceneReports)
    .values({
      reason,
      reporterAccountId: session.accountId,
      sceneId: scene.id,
    })
    .onConflictDoNothing()
    .returning({ id: storeSceneReports.id });

  if (!created) {
    return NextResponse.json({ status: "already_reported" });
  }

  await recordAuditEvent(db, {
    accountId: session.accountId,
    actor: {
      accountId: session.accountId,
      providerSubject: session.providerSubject,
    },
    eventType: "store.scene_reported",
    metadata: { name: scene.name },
    target: { sceneId: scene.id },
  });

  // Heads-up to the moderation channel; the report itself already succeeded.
  // The PostHog event is the only sink: the Discord message is a PostHog
  // webhook on it (docs/deployment.md, "PostHog").
  //
  // The reporter's address goes along only when they accepted analytics on
  // the cookie banner, the rule of signup-notifications.ts: the privacy page
  // says a notice names nobody who declined. /admin/reports shows who it was
  // either way.
  const identified =
    parseConsent(request.cookies.get(consentCookieName)?.value) === "granted";
  const sceneUrl = new URL(`/s/${scene.slug}`, getScenesBaseUrl()).toString();
  const reportsUrl = new URL("/admin/reports", getAccountBaseUrl()).toString();
  await capturePostHogEvent(storeSceneReportedEvent, session.accountId, {
    reason: reason.slice(0, 500),
    report_id: created.id,
    reporter_email: identified ? session.email : undefined,
    reports_url: reportsUrl,
    scene_id: scene.id,
    scene_name: scene.name,
    scene_url: sceneUrl,
  });

  return NextResponse.json({ status: "reported" });
}

// Cache policy is per-response here (see storeRoute): anything this
// handler did not decide is no-store.
export const POST = storeRoute(handlePost);
