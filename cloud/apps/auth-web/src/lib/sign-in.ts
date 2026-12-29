// The last step of every sign-in, shared by the password and Google routes:
// either mint the session right away, or — when the account has a second
// factor — hand back a pending-sign-in token and let /login/verify finish.

import { accounts, type createDb } from "@frameos-cloud/db";
import { eq } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import { recordAuditEvent } from "./audit";
import type { PendingLink } from "./provider-link";
import { writeProviderLink } from "./provider-link-write";
import { defaultSignInRedirect } from "./sign-in-redirect";
import {
  createSession,
  sessionCookieName,
  sessionCookieOptions,
  type SessionProfile,
} from "./session";
import { claimSingleUse, singleUseClaimed } from "./rate-limit";
import {
  availableSecondFactors,
  createPendingSignInToken,
  pendingSignInClaimKey,
  pendingSignInCookieName,
  pendingSignInCookieOptions,
  pendingSignInMaxAgeSeconds,
  readPendingSignInToken,
  type PendingSignIn,
  type PendingSignInToken,
  type SecondFactorMethod,
} from "./two-factor";

export type FirstFactorOutcome =
  | { kind: "session"; token: string }
  | {
      kind: "second_factor";
      factors: Awaited<ReturnType<typeof availableSecondFactors>>;
      pendingToken: string;
    };

export async function completeFirstFactor(
  db: ReturnType<typeof createDb>,
  input: {
    auditMetadata?: Record<string, unknown> | undefined;
    // When this first factor was really proven, if not now (a provider's
    // auth_time). Only for the session minted here: with a second factor
    // the session is minted when that factor is shown, which is the proof.
    authenticatedAt?: Date | undefined;
    // An identity this sign-in attaches to the account, written only when the
    // account is proven whole: here, or after its second factor.
    link?: PendingLink | undefined;
    method: PendingSignIn["method"];
    profile: SessionProfile & { accountId: string };
    returnTo?: string | undefined;
  },
): Promise<FirstFactorOutcome> {
  const factors = await availableSecondFactors(db, input.profile.accountId);
  if (factors.enabled) {
    const pendingToken = await createPendingSignInToken({
      auditMetadata: input.auditMetadata,
      ...(input.link ? { link: input.link } : {}),
      method: input.method,
      profile: input.profile,
      returnTo: input.returnTo,
    });
    return { factors, kind: "second_factor", pendingToken };
  }
  if (input.link) {
    await writeProviderLink(db, input.link, {
      notify: await accountEmail(db, input.link),
      proof: "password",
    });
  }
  await recordSignedIn(db, input.profile, {
    ...input.auditMetadata,
    method: input.method,
  });
  const token = await createSession(db, input.profile, {
    authenticatedAt: input.authenticatedAt,
  });
  return { kind: "session", token };
}

// The JSON answer to a first factor that checked out, for a form that reads
// `redirect`: the session cookie and where the visitor was headed, or, with a
// second factor enrolled, no session yet: the pending token rides an httpOnly
// cookie to /login/verify, which finishes the sign-in once a passkey,
// authenticator code or recovery code checks out. The password login and the
// email confirmation (which takes the password too) both end here.
export function firstFactorResponse(
  outcome: FirstFactorOutcome,
  returnTo: string | undefined,
) {
  if (outcome.kind === "second_factor") {
    const response = NextResponse.json({
      ok: true,
      redirect: "/login/verify",
      second_factor_required: true,
    });
    response.cookies.set(
      pendingSignInCookieName,
      outcome.pendingToken,
      pendingSignInCookieOptions(),
    );
    return response;
  }
  const response = NextResponse.json({
    ok: true,
    redirect: returnTo ?? defaultSignInRedirect,
  });
  response.cookies.set(sessionCookieName, outcome.token, sessionCookieOptions());
  return response;
}

// A sign-in whose proof is a recent session of the same account (POST
// /api/auth/link after the visitor signed in to it another way): that
// session already passed the second factor, so none is asked again, and the
// new session keeps its proof time, so it is never fresher than the one it
// replaces.
export async function continueProvenSignIn(
  db: ReturnType<typeof createDb>,
  input: {
    auditMetadata?: Record<string, unknown> | undefined;
    authenticatedAt: Date;
    method: PendingSignIn["method"];
    profile: SessionProfile & { accountId: string };
  },
) {
  await recordSignedIn(db, input.profile, {
    ...input.auditMetadata,
    method: input.method,
  });
  return createSession(db, input.profile, {
    authenticatedAt: input.authenticatedAt,
  });
}

// Second factor satisfied: the session the first step withheld. The pending
// token is spent here, so a second presentation of the same cookie — even
// with another valid code — gets nothing; `undefined` means it was already
// spent and the caller answers sign_in_expired.
export async function completeSecondFactor(
  db: ReturnType<typeof createDb>,
  pending: PendingSignInToken,
  secondFactor: SecondFactorMethod,
  extra: Record<string, unknown> = {},
) {
  const claimed = await claimSingleUse(
    pendingSignInClaimKey(pending.tokenId),
    pendingSignInMaxAgeSeconds * 1000,
  );
  if (!claimed) {
    return undefined;
  }
  if (
    pending.link &&
    !(await writeProviderLink(db, pending.link, {
      notify: await accountEmail(db, pending.link),
      proof: "second_factor",
    }))
  ) {
    // The identity became another account's since the password was typed:
    // there is nothing to sign in with.
    return undefined;
  }
  await recordSignedIn(db, pending.profile, {
    ...pending.auditMetadata,
    method: pending.method,
    second_factor: secondFactor,
    ...extra,
  });
  return createSession(db, pending.profile);
}

// The cheap early answer for a spent pending token, checked before the code
// or assertion so a replay does not get to burn a recovery code or a TOTP
// step first. Does not spend the token: a wrong code must leave it usable.
export async function pendingSignInSpent(pending: PendingSignInToken) {
  return singleUseClaimed(pendingSignInClaimKey(pending.tokenId));
}

/** Where the owner is told of a new way into the account: its own address. */
async function accountEmail(db: ReturnType<typeof createDb>, link: PendingLink) {
  const [account] = await db
    .select({ primaryEmail: accounts.primaryEmail })
    .from(accounts)
    .where(eq(accounts.id, link.accountId))
    .limit(1);
  return account?.primaryEmail ?? link.email;
}

async function recordSignedIn(
  db: ReturnType<typeof createDb>,
  profile: SessionProfile & { accountId: string },
  metadata: Record<string, unknown>,
) {
  await recordAuditEvent(db, {
    accountId: profile.accountId,
    actor: {
      accountId: profile.accountId,
      providerSubject: profile.providerSubject,
    },
    eventType: "account.signed_in",
    metadata,
    target: { providerIssuer: profile.providerIssuer },
  });
}

// Reads the pending-sign-in cookie from a second-factor route's request.
export async function pendingSignInFromRequest(request: NextRequest) {
  return readPendingSignInToken(
    request.cookies.get(pendingSignInCookieName)?.value,
  );
}

// The JSON response that turns a finished second factor into a session:
// session cookie on, pending cookie off, redirect where the first step was
// headed.
export function signedInResponse(
  sessionToken: string,
  returnTo: string | undefined,
  extra: Record<string, unknown> = {},
) {
  const response = NextResponse.json({
    ok: true,
    redirect: returnTo ?? defaultSignInRedirect,
    ...extra,
  });
  response.cookies.set(sessionCookieName, sessionToken, sessionCookieOptions());
  response.cookies.set(pendingSignInCookieName, "", {
    ...pendingSignInCookieOptions(),
    maxAge: 0,
  });
  return response;
}
