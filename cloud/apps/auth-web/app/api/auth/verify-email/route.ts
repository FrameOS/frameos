import { createDb, passwordProviderIssuer } from "@frameos-cloud/db";
import { NextRequest, NextResponse } from "next/server";
import { safeAuthReturnPath } from "../../../../src/lib/auth-cookies";
import { csrfResponse } from "../../../../src/lib/csrf";
import { confirmEmailVerification } from "../../../../src/lib/email-verification";
import { assertDatabaseUrlConfigured, hasDatabaseUrl } from "../../../../src/lib/env";
import { rateLimitResponse } from "../../../../src/lib/rate-limit";
import {
  completeFirstFactor,
  firstFactorResponse,
} from "../../../../src/lib/sign-in";

// Consumes an email-verification token. A POST behind a button, never the
// page render: mail providers and chat clients fetch links to preview them,
// and a GET that verified on sight let a link scanner at the victim's mail
// provider verify an account an attacker had created under the victim's
// address — which then quietly became the account the victim's later Google
// sign-in linked into.
//
// And it takes the password the account was made with, beside the token
// (email-verification.ts): the link says who reads the mailbox, the password
// who made the account, and only the two together make it live. The right
// pair is a sign-in, so it ends as one: the session, as the password login
// gives it.
//
//   400 invalid_token      the link is unknown, expired or spent
//   400 password_required  no password came with it
//   401 wrong_password     not this account's password; the link stays good
//   429 rate_limited       too many tries, for this client or this account
export async function POST(request: NextRequest) {
  const csrf = csrfResponse(request);
  if (csrf) {
    return csrf;
  }
  const limited = await rateLimitResponse(request, "auth:verify-email", {
    limit: 20,
    windowMs: 15 * 60 * 1000,
  });
  if (limited) {
    return limited;
  }

  const body = (await request.json().catch(() => undefined)) as
    | { password?: unknown; return_to?: unknown; token?: unknown }
    | undefined;
  const token = typeof body?.token === "string" ? body.token.trim() : "";
  if (!token || token.length > 512 || !hasDatabaseUrl()) {
    return NextResponse.json({ error: "invalid_token" }, { status: 400 });
  }
  const password = typeof body?.password === "string" ? body.password : "";
  if (!password) {
    return NextResponse.json({ error: "password_required" }, { status: 400 });
  }

  assertDatabaseUrlConfigured();
  const db = createDb();
  const result = await confirmEmailVerification(db, token, password);
  if (result.status === "rate_limited") {
    return NextResponse.json(
      { error: "rate_limited", retry_after: result.retryAfterSeconds },
      {
        headers: { "retry-after": String(result.retryAfterSeconds) },
        status: 429,
      },
    );
  }
  if (result.status === "wrong_password") {
    return NextResponse.json({ error: "wrong_password" }, { status: 401 });
  }
  if (result.status !== "verified") {
    return NextResponse.json({ error: "invalid_token" }, { status: 400 });
  }

  const returnTo =
    typeof body?.return_to === "string"
      ? safeAuthReturnPath(body.return_to)
      : undefined;
  const { account } = result;
  const outcome = await completeFirstFactor(db, {
    method: "password",
    profile: {
      accountId: account.id,
      email: account.primaryEmail ?? account.email,
      emailVerified: true,
      name: account.displayName ?? undefined,
      providerIssuer: passwordProviderIssuer,
      providerSubject: account.email,
    },
    returnTo,
  });
  return firstFactorResponse(outcome, returnTo);
}
