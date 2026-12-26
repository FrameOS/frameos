import { and, eq, isNull } from "drizzle-orm";
import {
  accountIdentities,
  accounts,
  createDb,
  emailVerificationTokens,
  markPasswordIdentityVerified,
  passwordProviderIssuer,
} from "@frameos-cloud/db";
import { recordAuditEvent } from "./audit";
import { sendEmailVerificationEmail } from "./email";
import { getBaseUrl } from "./env";
import { reportError } from "./log";
import { verifyPasswordWithDummyFallback } from "./passwords";
import { checkIdentityRateLimit } from "./rate-limit";
import { createSecretToken, hashSecret } from "./secrets";

const verificationTokenMaxAgeMs = 24 * 60 * 60 * 1000;

// Failure to send must never fail the signup itself; the account works, the
// email just stays unverified until a later verification or password reset.
// Resolves to whether the mail went out, so the caller's copy can say so
// honestly. `returnTo` (already validated by safeAuthReturnPath) rides the
// link, so the page the visitor was headed to before signing up is where the
// sign-in after verifying lands.
export async function beginEmailVerification(
  db: ReturnType<typeof createDb>,
  accountId: string,
  email: string,
  options: { returnTo?: string | undefined } = {},
): Promise<boolean> {
  const token = createSecretToken("frev", 32);
  await db.insert(emailVerificationTokens).values({
    accountId,
    expiresAt: new Date(Date.now() + verificationTokenMaxAgeMs),
    tokenHash: hashSecret(token),
  });

  const verifyUrl = new URL("/verify-email", getBaseUrl());
  verifyUrl.searchParams.set("token", token);
  if (options.returnTo) {
    verifyUrl.searchParams.set("return_to", options.returnTo);
  }

  try {
    await sendEmailVerificationEmail(email, verifyUrl.toString());
    return true;
  } catch (error) {
    // This is the single point of failure that gates every new signup: login
    // requires a verified email, so a bad Postmark token or a provider
    // outage silently locks out everyone who signs up during it, and the
    // user just sees "check your inbox". reportError, not console.error —
    // this has to reach the error tracker, because nobody is watching the
    // journal at 3am and the affected users cannot tell us.
    reportError("email.verification_send_failed", error, { accountId });
    return false;
  }
}

// How many times in a quarter of an hour a confirmation may be tried against
// one account, right password or wrong: each try is a password hash, and
// whoever holds the mail must not get to guess at the password it was made
// with. Per account, so it holds across links and addresses.
export const emailConfirmationAttempts = {
  action: "auth:verify-email-password",
  limit: 10,
  windowMs: 15 * 60 * 1000,
};

export type EmailVerificationOutcome =
  | { status: "invalid" }
  | { status: "wrong_password" }
  | { status: "rate_limited"; retryAfterSeconds: number }
  | {
      status: "verified";
      account: {
        displayName: string | null;
        // The address the account signs in with (the password identity's).
        email: string;
        id: string;
        primaryEmail: string | null;
      };
    };

// Confirming an address takes the link from the mail AND the password the
// account was made with. The link alone proves who reads the mailbox, never
// who chose the password: anybody can sign up under an address that is not
// theirs, and a confirmation by the link alone made such an account live
// with the stranger's password, for the address's owner to walk into later.
// So only the two together confirm. Somebody who holds the mail and not the
// password has the reset flow, which proves the mailbox, replaces the
// password and confirms the address in one go.
//
// A wrong password leaves the link as it was (a typo must not cost a fresh
// mail); the right one spends it, once.
export async function confirmEmailVerification(
  db: ReturnType<typeof createDb>,
  token: string,
  password: string,
): Promise<EmailVerificationOutcome> {
  const tokenHash = hashSecret(token);
  const [pending] = await db
    .select({
      accountId: emailVerificationTokens.accountId,
      displayName: accounts.displayName,
      email: accountIdentities.providerSubject,
      expiresAt: emailVerificationTokens.expiresAt,
      passwordHash: accounts.passwordHash,
      primaryEmail: accounts.primaryEmail,
    })
    .from(emailVerificationTokens)
    .innerJoin(accounts, eq(accounts.id, emailVerificationTokens.accountId))
    .innerJoin(
      accountIdentities,
      and(
        eq(accountIdentities.accountId, emailVerificationTokens.accountId),
        eq(accountIdentities.providerIssuer, passwordProviderIssuer),
      ),
    )
    .where(
      and(
        eq(emailVerificationTokens.tokenHash, tokenHash),
        isNull(emailVerificationTokens.usedAt),
      ),
    )
    .limit(1);
  if (!pending || pending.expiresAt <= new Date()) {
    return { status: "invalid" };
  }

  const attempts = await checkIdentityRateLimit(
    pending.accountId,
    emailConfirmationAttempts.action,
    emailConfirmationAttempts,
  );
  if (!attempts.allowed) {
    return {
      retryAfterSeconds: Math.max(1, Math.ceil((attempts.resetAt - Date.now()) / 1000)),
      status: "rate_limited",
    };
  }

  if (!(await verifyPasswordWithDummyFallback(password, pending.passwordHash))) {
    // On the account's activity like a refused sign-in is, and like it with
    // no address in the row.
    await recordAuditEvent(db, {
      accountId: pending.accountId,
      actor: { accountId: pending.accountId },
      eventType: "account.email_verification_failed",
      metadata: { reason: "wrong_password" },
    });
    return { status: "wrong_password" };
  }

  // Atomic single-use claim, mirroring the password reset flow: of two
  // requests with the right password only one gets the row.
  const [claimed] = await db
    .update(emailVerificationTokens)
    .set({ usedAt: new Date() })
    .where(
      and(
        eq(emailVerificationTokens.tokenHash, tokenHash),
        isNull(emailVerificationTokens.usedAt),
      ),
    )
    .returning({ accountId: emailVerificationTokens.accountId });
  if (!claimed) {
    return { status: "invalid" };
  }

  await markPasswordIdentityVerified(db, claimed.accountId);
  await recordAuditEvent(db, {
    accountId: claimed.accountId,
    actor: { accountId: claimed.accountId },
    eventType: "account.email_verified",
  });

  return {
    account: {
      displayName: pending.displayName,
      email: pending.email,
      id: pending.accountId,
      primaryEmail: pending.primaryEmail,
    },
    status: "verified",
  };
}
