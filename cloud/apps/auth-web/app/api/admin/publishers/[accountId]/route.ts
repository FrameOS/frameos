import { eq } from "drizzle-orm";
import { accounts } from "@frameos-cloud/db";
import {
  accountPublisherBadge,
  publisherBadgeKind,
} from "../../../../../../../../frontend/src/utils/publisherBadge";
import { recordAuditEvent } from "../../../../../src/lib/audit";
import { NextRequest, NextResponse } from "next/server";
import { getSuperadminContext, isUuid, superadminRefusal } from "../../../../../src/lib/admin";
import { csrfResponse } from "../../../../../src/lib/csrf";
import {
  jsonError,
  parseOptionalString,
  readJsonObject,
  requireDatabase,
} from "../../../../../src/lib/device-flow";
import { rateLimitResponse } from "../../../../../src/lib/rate-limit";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ accountId: string }> };

// Account-level publisher moderation: the publish ban (the account keeps
// working — sign-in, backups, existing scenes — but every new store publish
// is rejected until the ban is lifted; existing scenes are moderated
// separately, pull them per scene if needed) and the publisher badge: the
// verified-publisher trust flag (also a signal in the AI chat's store search)
// with the mark shown beside the name in the store (publisherBadge.ts).
// `badge` names one or takes it away (null); `verified_publisher` is the plain
// "verified" one, on or off.
export async function PATCH(request: NextRequest, context: RouteContext) {
  const csrf = csrfResponse(request);
  if (csrf) {
    return csrf;
  }

  const limited = await rateLimitResponse(request, "admin:publishers", {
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

  const { accountId } = await context.params;
  if (!isUuid(accountId)) {
    return jsonError("not_found", 404);
  }
  if (!/^[0-9a-f-]{36}$/i.test(accountId)) {
    return jsonError("account_not_found", 404);
  }

  const body = await readJsonObject(request);
  const hasBan = typeof body.store_banned === "boolean";
  const badge =
    body.badge === null || body.verified_publisher === false
      ? null
      : body.verified_publisher === true
        ? "verified"
        : publisherBadgeKind(body.badge);
  // A badge this store does not know is refused, not taken for "none".
  const hasBadge = badge !== null || body.badge === null || body.verified_publisher === false;
  if (!hasBan && !hasBadge) {
    return jsonError("invalid_ban", 400);
  }

  const [account] = await db
    .select({
      displayName: accounts.displayName,
      id: accounts.id,
      publisherBadge: accounts.publisherBadge,
      storeBannedAt: accounts.storeBannedAt,
      verifiedPublisherAt: accounts.verifiedPublisherAt,
    })
    .from(accounts)
    .where(eq(accounts.id, accountId))
    .limit(1);
  if (!account) {
    return jsonError("account_not_found", 404);
  }

  if (hasBan) {
    const banned = body.store_banned === true;
    const reason = parseOptionalString(body.reason)?.slice(0, 500) ?? null;
    await db
      .update(accounts)
      .set(
        banned
          ? { storeBanReason: reason, storeBannedAt: new Date() }
          : { storeBanReason: null, storeBannedAt: null },
      )
      .where(eq(accounts.id, account.id));

    if (banned !== Boolean(account.storeBannedAt)) {
      await recordAuditEvent(db, {
        accountId: account.id,
        actor: { accountId: admin.accountId, role: "superadmin" },
        eventType: banned
          ? "store.publisher_banned"
          : "store.publisher_unbanned",
        metadata: banned ? { reason } : {},
        target: { accountId: account.id },
      });
    }
    return NextResponse.json({
      status: banned ? "banned" : "unbanned",
    });
  }

  const verified = badge !== null;
  await db
    .update(accounts)
    .set({
      publisherBadge: badge,
      // Since when: another badge on a verified account keeps its date.
      verifiedPublisherAt: verified ? (account.verifiedPublisherAt ?? new Date()) : null,
    })
    .where(eq(accounts.id, account.id));
  if (badge !== accountPublisherBadge(account)) {
    await recordAuditEvent(db, {
      accountId: account.id,
      actor: { accountId: admin.accountId, role: "superadmin" },
      eventType: verified
        ? "store.publisher_verified"
        : "store.publisher_unverified",
      metadata: verified ? { badge } : {},
      target: { accountId: account.id },
    });
  }
  return NextResponse.json({
    badge,
    status: verified ? "verified" : "unverified",
  });
}
