import { eq } from "drizzle-orm";
import { accounts, createDb, normalizeEmail } from "@frameos-cloud/db";
import { closeOutSubscriptionForDeletedAccount } from "@frameos-cloud/ledger";
import { NextRequest, NextResponse } from "next/server";
import {
  accountPrivateObjectKeys,
  deleteErasedObjects,
  forgetAccountInOtherTrails,
} from "../../../../src/lib/account-erasure";
import { revokeAccountAppleTokens } from "../../../../src/lib/apple-sign-in";
import { recordAuditEvent } from "../../../../src/lib/audit";
import { cancelForErasure } from "../../../../src/lib/billing-provider";
import { reportError } from "../../../../src/lib/log";
import { csrfResponse } from "../../../../src/lib/csrf";
import { assertDatabaseUrlConfigured } from "../../../../src/lib/env";
import { verifyPasswordWithDummyFallback } from "../../../../src/lib/passwords";
import { stripeSetup } from "../../../../src/lib/stripe";
import {
  identityRateLimitResponse,
  rateLimitResponse,
} from "../../../../src/lib/rate-limit";
import {
  requireRecentAuth,
  requireRecentAuthWithSecondFactor,
} from "../../../../src/lib/recent-auth";
import {
  readSession,
  sessionCookieName,
  sessionCookieOptions,
} from "../../../../src/lib/session";

// Self-serve account deletion (GDPR art. 17). Until this existed, erasure
// meant emailing a superadmin and waiting — which is a right on paper only.
//
// Re-authentication is required: deletion is the most destructive thing an
// account can do, and a session alone should not be enough to do it from a
// borrowed laptop. Accounts with a password confirm with it. Accounts without
// one (Google-only, passkey-only) go through the same sudo-mode gate the
// other destructive routes use (requireRecentAuth → /login/reauth, which
// offers Google with prompt=login, a passkey or a code — whatever the account
// has); typing the email address is then the deliberate-action check on top,
// not the proof of identity it was asked to be before.
//
// The delete itself is a single row: every table that holds this account's
// data cascades from accounts.id (see packages/db/src/schema.ts). Two
// exceptions. audit_events is ON DELETE SET NULL, so the security trail
// survives with its link to the account cut (account_id), and no more than
// that: the rows keep the email address, IP address and actor that each
// event recorded, this delete's own included, because a security log the
// subject can erase is not a security log. That is personal data kept on
// legitimate interest; the privacy policy says so out loud ("Security audit
// trail", app/legal/privacy) and scripts/db-cleanup.sh removes such rows
// after two years. Changing what they keep is a change to that policy. And the
// accounting tables reference nothing (cloud/docs/accounting-todo.md §2.1):
// the books keep a bare uuid, and a subscription in progress is closed out
// BELOW before the row goes, so its unearned remainder returns to the
// receivable rather than sitting as deferred revenue nothing will ever earn.
// The bucket is not a table: the account's photos and its frames' snapshots
// are deleted from it right after the row (src/lib/account-erasure.ts).

export async function POST(request: NextRequest) {
  const csrf = csrfResponse(request);
  if (csrf) {
    return csrf;
  }

  const session = await readSession();
  const accountId = session?.accountId;
  if (!accountId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  // Erasure is proved with the password, or for password-less accounts with
  // the primary email — which any token can read. A bearer token is a
  // script's credential, not the person's; it does not get to end the account.
  if (session.apiToken) {
    return NextResponse.json(
      { error: "api_token_not_allowed" },
      { status: 403 },
    );
  }

  const limited =
    (await rateLimitResponse(request, "account:delete", {
      limit: 10,
      windowMs: 60 * 60 * 1000,
    })) ??
    (await identityRateLimitResponse(accountId, "account:delete", {
      limit: 10,
      windowMs: 60 * 60 * 1000,
    }));
  if (limited) {
    return limited;
  }

  const body = (await request.json().catch(() => undefined)) as
    | { confirmEmail?: unknown; password?: unknown }
    | undefined;
  const password = typeof body?.password === "string" ? body.password : "";
  const confirmEmail =
    typeof body?.confirmEmail === "string" ? body.confirmEmail : "";

  assertDatabaseUrlConfigured();
  const db = createDb();

  const [account] = await db
    .select({
      isSuperadmin: accounts.isSuperadmin,
      passwordHash: accounts.passwordHash,
      primaryEmail: accounts.primaryEmail,
    })
    .from(accounts)
    .where(eq(accounts.id, accountId))
    .limit(1);
  if (!account) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  // Same lockout-prevention rule as the admin panel's delete: the last way
  // into /admin must not be removable by accident from a settings page.
  // Superadmins hand the flag over (or have another superadmin do it) first.
  if (account.isSuperadmin) {
    return NextResponse.json(
      { error: "superadmin_cannot_self_delete" },
      { status: 400 },
    );
  }

  if (account.passwordHash) {
    // With two-factor on, the password alone proves less than sign-in did:
    // the session must have passed sudo mode (the second factor) recently.
    const reauth = await requireRecentAuthWithSecondFactor(db, accountId);
    if (reauth) {
      return reauth;
    }
    // Dummy fallback keeps the timing flat whether or not a hash exists.
    const valid = await verifyPasswordWithDummyFallback(
      password,
      account.passwordHash,
    );
    if (!valid) {
      return NextResponse.json({ error: "invalid_password" }, { status: 400 });
    }
  } else {
    // No password to prove with: the session itself has to have proved its
    // credentials recently. The Security page prints the email, so on its
    // own it proves nothing.
    const reauth = await requireRecentAuth(db, accountId);
    if (reauth) {
      return reauth;
    }
    if (
      !account.primaryEmail ||
      normalizeEmail(confirmEmail) !== normalizeEmail(account.primaryEmail)
    ) {
      return NextResponse.json({ error: "invalid_confirmation" }, { status: 400 });
    }
  }

  // A paid plan ends at Stripe first. If that cannot be done
  // the account stays: deleting it would leave a card being charged every
  // month for an account nobody can sign in to.
  try {
    await cancelForErasure(db, stripeSetup(), accountId);
  } catch (error) {
    reportError("billing.erasure_cancel_failed", error, { accountId });
    return NextResponse.json(
      {
        detail:
          "Your paid plan could not be cancelled, or your AI balance not returned, just now, so the account was not deleted. Try again in a moment.",
        error: "subscription_cancel_failed",
      },
      { status: 502 },
    );
  }

  // Recorded BEFORE the delete: recordAuditEvent writes account_id, and after
  // the row is gone the foreign key would reject it. The event survives the
  // cascade because audit_events.account_id is SET NULL, not CASCADE.
  await recordAuditEvent(db, {
    accountId,
    actor: { accountId },
    eventType: "account.self_deleted",
    metadata: { email: account.primaryEmail },
  });

  // Books first: return the unearned rest of any subscription period to the
  // receivable and end the subscription. The receivable that remains is a
  // write-off decision for a human, not something erasure may silently drop.
  await closeOutSubscriptionForDeletedAccount(db, accountId);

  // Apple requires an app offering its sign-in to revoke the person's
  // tokens on deletion (src/lib/apple-sign-in.ts). Never blocks the delete.
  await revokeAccountAppleTokens(db, accountId);

  const objectKeys = await accountPrivateObjectKeys(db, accountId);
  await forgetAccountInOtherTrails(db, accountId);
  await db.delete(accounts).where(eq(accounts.id, accountId));
  await deleteErasedObjects(objectKeys);

  const response = NextResponse.json({ ok: true });
  response.cookies.set(sessionCookieName, "", {
    ...sessionCookieOptions(),
    expires: new Date(0),
    maxAge: 0,
  });
  response.headers.set("Cache-Control", "no-store, max-age=0");
  return response;
}
