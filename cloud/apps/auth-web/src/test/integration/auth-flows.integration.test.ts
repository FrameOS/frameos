import { eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import {
  accountApiTokens,
  accountIdentities,
  accounts,
  auditEvents,
  createDb,
  emailVerificationTokens,
  googleProviderKey,
  linkIdentityToAccount,
  passwordProviderIssuer,
  passwordResetTokens,
  sessions,
  upsertAccountFromIdentity,
} from "@frameos-cloud/db";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DELETE as adminDeleteUser, PATCH as adminPatchUser } from "../../../app/api/admin/users/[accountId]/route";
import { POST as adminRevokeSessions } from "../../../app/api/admin/users/[accountId]/revoke-sessions/route";
import { POST as revokeOtherSessions } from "../../../app/api/account/sessions/revoke-all/route";
import { GET as adminListUsers } from "../../../app/api/admin/users/route";
import { POST as login } from "../../../app/api/auth/login/route";
import { POST as logout } from "../../../app/api/auth/logout/route";
import { POST as resetConfirm } from "../../../app/api/auth/reset/confirm/route";
import { waitForPendingPasswordResetMail } from "../../lib/password-reset-request";
import { POST as resetRequest } from "../../../app/api/auth/reset/request/route";
import { POST as signup } from "../../../app/api/auth/signup/route";
import { POST as verifyEmail } from "../../../app/api/auth/verify-email/route";
import { POST as googleLink } from "../../../app/api/auth/link/route";
import LoginPage from "../../../app/login/page";
import {
  confirmEmailVerification,
  emailConfirmationAttempts,
} from "../../lib/email-verification";
import { resolveGoogleSignIn } from "../../lib/provider-account";
import {
  createPendingLinkToken as createPendingGoogleLinkToken,
  pendingLinkCookieName as pendingGoogleLinkCookieName,
  readPendingLinkToken as readPendingGoogleLinkToken,
} from "../../lib/provider-link";
import { checkIdentityRateLimit, resetRateLimitForTests } from "../../lib/rate-limit";
import { createSecretToken, hashSecret } from "../../lib/secrets";
import {
  createSession,
  readSession,
  sessionAbsoluteMaxAgeSeconds,
  sessionCookieName,
  sessionIdleMaxAgeSeconds,
  sessionRefreshIntervalSeconds,
} from "../../lib/session";
import { proxy } from "../../../proxy";

// Route handlers read the session cookie through next/headers, which only
// works inside a real Next.js request scope. Replace it with a jar the tests
// control; everything below it (JWT verification, the sessions table check)
// still runs for real.
const cookieJar = vi.hoisted(() => new Map<string, string>());

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = cookieJar.get(name);
      return value === undefined ? undefined : { name, value };
    },
  }),
}));

// The verification links that "went out": the real sender only logs without
// a Postmark token, and the tests need the URL (return_to rides it) and a
// way to make a send fail.
const sentVerificationUrls = vi.hoisted(() => [] as string[]);
const verificationSendFails = vi.hoisted(() => ({ next: false }));

// A test can hold the reset mail back, as a slow mail provider would.
const sendResetMailGate = vi.hoisted(() => ({ wait: undefined as Promise<void> | undefined }));

vi.mock("../../lib/email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/email")>()),
  sendPasswordResetEmail: async () => {
    await sendResetMailGate.wait;
  },
  sendEmailVerificationEmail: async (_to: string, verifyUrl: string) => {
    if (verificationSendFails.next) {
      verificationSendFails.next = false;
      throw new Error("Postmark send failed: 500");
    }
    sentVerificationUrls.push(verifyUrl);
  },
}));

const baseUrl = "http://localhost:3000";
const db = createDb();
let userCounter = 0;

afterAll(async () => {
  await db.$client.end({ timeout: 5 });
});

beforeEach(async () => {
  resetRateLimitForTests();
  cookieJar.clear();
  sentVerificationUrls.length = 0;
  verificationSendFails.next = false;
  const tables = await db.execute<{ tablename: string }>(
    sql`select tablename from pg_tables where schemaname = 'public'`,
  );
  const names = tables
    .map((row) => row.tablename)
    .filter((name) => name !== "schema_migrations")
    .map((name) => `"${name}"`);
  if (names.length > 0) {
    await db.execute(sql.raw(`TRUNCATE TABLE ${names.join(", ")} CASCADE`));
  }
});

function postJson(path: string, body: Record<string, unknown>) {
  return new NextRequest(new URL(path, baseUrl), {
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", origin: baseUrl },
    method: "POST",
  });
}

async function readJson(response: Response) {
  return (await response.json()) as Record<string, unknown>;
}

async function signUpUserUnverified(overrides: Record<string, unknown> = {}) {
  userCounter += 1;
  const email = `auth-tester-${userCounter}@example.com`;
  const response = await signup(
    postJson("/api/auth/signup", {
      email,
      name: `Auth Tester ${userCounter}`,
      password: "a long enough password",
      ...overrides,
    }),
  );
  expect(response.status).toBe(200);
  const [account] = await db
    .select({ id: accounts.id })
    .from(accounts)
    .where(eq(accounts.primaryEmail, email))
    .limit(1);
  if (!account) {
    throw new Error("signup did not create an account");
  }
  return { accountId: account.id, email };
}

// Most tests need an account that can actually log in, so flip the
// verification flag directly instead of round-tripping the emailed token.
async function signUpUser(overrides: Record<string, unknown> = {}) {
  const user = await signUpUserUnverified(overrides);
  await db
    .update(accountIdentities)
    .set({ emailVerified: true })
    .where(eq(accountIdentities.accountId, user.accountId));
  return user;
}

async function establishSession(accountId: string, email: string) {
  const token = await createSession(db, {
    accountId,
    email,
    providerIssuer: passwordProviderIssuer,
    providerSubject: email,
  });
  cookieJar.set(sessionCookieName, token);
  return token;
}

describe("password signup and login", () => {
  it("signs up without a session and records the password identity", async () => {
    const response = await signup(
      postJson("/api/auth/signup", {
        email: "First.User@Example.com",
        name: "First User",
        password: "a long enough password",
      }),
    );

    expect(response.status).toBe(200);
    expect(await readJson(response)).toMatchObject({ verify_email: true });
    // No session until the email is verified.
    expect(response.headers.get("set-cookie")).toBeNull();

    const [identity] = await db
      .select({
        accountId: accountIdentities.accountId,
        providerIssuer: accountIdentities.providerIssuer,
        providerSubject: accountIdentities.providerSubject,
      })
      .from(accountIdentities)
      .limit(1);
    expect(identity?.providerIssuer).toBe(passwordProviderIssuer);
    expect(identity?.providerSubject).toBe("first.user@example.com");

    const [account] = await db
      .select({
        isSuperadmin: accounts.isSuperadmin,
        passwordHash: accounts.passwordHash,
        primaryEmail: accounts.primaryEmail,
      })
      .from(accounts)
      .limit(1);
    expect(account?.primaryEmail).toBe("first.user@example.com");
    expect(account?.passwordHash).toMatch(/^scrypt\$/);
    expect(account?.isSuperadmin).toBe(false);
  });

  it("rejects a duplicate signup for the same email", async () => {
    const { email } = await signUpUser();
    const response = await signup(
      postJson("/api/auth/signup", {
        email: email.toUpperCase(),
        password: "another long password",
      }),
    );
    expect(response.status).toBe(409);
    expect(await readJson(response)).toMatchObject({ error: "email_taken" });
  });

  it("rejects weak passwords", async () => {
    const response = await signup(
      postJson("/api/auth/signup", {
        email: "weak@example.com",
        password: "short",
      }),
    );
    expect(response.status).toBe(400);
    expect(await readJson(response)).toMatchObject({ error: "weak_password" });
  });

  it("refuses a signup that fails the Turnstile check, before touching the database", async () => {
    // The gate has to run before the account row and before the Postmark
    // send — an abuse check that fires after the expensive part has already
    // happened is not a gate.
    // Both halves: with only the secret set, verification deliberately fails
    // open (see turnstile.ts, the site-key-missing-from-build case).
    vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "test-site-key");
    vi.stubEnv("TURNSTILE_SECRET_KEY", "test-secret");
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        new Response(
          JSON.stringify({ "error-codes": ["invalid-input-response"], success: false }),
          { status: 200 },
        ),
      );

    try {
      const response = await signup(
        postJson("/api/auth/signup", {
          email: "bot@example.com",
          password: "a long enough password",
          turnstile_token: "forged",
        }),
      );

      expect(response.status).toBe(400);
      expect(await readJson(response)).toMatchObject({
        error: "turnstile_failed",
      });
      expect(await db.select().from(accounts)).toHaveLength(0);
    } finally {
      fetchMock.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("signs up normally when Turnstile is not configured", async () => {
    // Local development and this suite must not need a Cloudflare account.
    const response = await signup(
      postJson("/api/auth/signup", {
        email: "no-turnstile@example.com",
        password: "a long enough password",
      }),
    );

    expect(response.status).toBe(200);
  });

  it("logs in with the right password and rejects the wrong one", async () => {
    const { email } = await signUpUser();

    const wrong = await login(
      postJson("/api/auth/login", { email, password: "not the password" }),
    );
    expect(wrong.status).toBe(401);

    const right = await login(
      postJson("/api/auth/login", { email, password: "a long enough password" }),
    );
    expect(right.status).toBe(200);
    expect(right.headers.get("set-cookie")).toContain(sessionCookieName);
    expect(await readJson(right)).toMatchObject({ redirect: "/frames" });
  });

  it("rejects logins for unknown emails without leaking existence", async () => {
    const response = await login(
      postJson("/api/auth/login", {
        email: "nobody@example.com",
        password: "whatever password",
      }),
    );
    expect(response.status).toBe(401);
    expect(await readJson(response)).toMatchObject({
      error: "invalid_credentials",
    });
  });

  it("audits a refused password so the Activity page can show credential guessing", async () => {
    const { accountId, email } = await signUpUser();
    const wrong = await login(
      postJson("/api/auth/login", { email, password: "not the password" }),
    );
    expect(wrong.status).toBe(401);

    const [attempt] = await db
      .select({
        accountId: auditEvents.accountId,
        actor: auditEvents.actor,
        metadata: auditEvents.metadata,
      })
      .from(auditEvents)
      .where(eq(auditEvents.eventType, "auth.login_failed"));
    // Hangs off the account, so the owner sees it on their Activity page.
    expect(attempt?.accountId).toBe(accountId);
    expect(attempt?.metadata).toMatchObject({
      method: "password",
      reason: "wrong_password",
    });
    // The address itself is not written for a miss: a digest is enough to
    // correlate a spray and says nothing about who was targeted.
    expect(JSON.stringify(attempt?.actor)).not.toContain(email);
    expect(attempt?.actor).toMatchObject({ accountId });

    // An unknown address leaves an unattached row for the operator's eyes.
    const unknown = await login(
      postJson("/api/auth/login", {
        email: "nobody@example.com",
        password: "whatever password",
      }),
    );
    expect(unknown.status).toBe(401);
    const rows = await db
      .select({ accountId: auditEvents.accountId, metadata: auditEvents.metadata })
      .from(auditEvents)
      .where(eq(auditEvents.eventType, "auth.login_failed"));
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.accountId === null)?.metadata).toMatchObject({
      reason: "unknown_email",
    });
  });

  it("refuses a weak password or a malformed address before spending the Turnstile token", async () => {
    // A Turnstile token is single-use and the server spends it by verifying
    // it. Validation that needs no database must therefore come first, or
    // the corrected resubmit fails the anti-spam check instead.
    vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "test-site-key");
    vi.stubEnv("TURNSTILE_SECRET_KEY", "test-secret");
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }));
    try {
      const weak = await signup(
        postJson("/api/auth/signup", {
          email: "weak@example.com",
          password: "short",
          turnstile_token: "unspent",
        }),
      );
      expect(weak.status).toBe(400);
      expect(await readJson(weak)).toMatchObject({ error: "weak_password" });

      const malformed = await resetRequest(
        postJson("/api/auth/reset/request", {
          email: "not an address",
          turnstile_token: "unspent",
        }),
      );
      expect(malformed.status).toBe(400);
      expect(await readJson(malformed)).toMatchObject({ error: "invalid_request" });

      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      fetchMock.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("revokes the session row on logout", async () => {
    const { accountId, email } = await signUpUser();
    const token = await establishSession(accountId, email);

    const request = new NextRequest(new URL("/api/auth/logout", baseUrl), {
      headers: { origin: baseUrl },
      method: "POST",
    });
    request.cookies.set(sessionCookieName, token);
    const response = await logout(request);
    expect(response.status).toBe(303);

    // The signup call also minted a session; only the one presented in the
    // logout request must be revoked.
    const [row] = await db
      .select({ revokedAt: sessions.revokedAt })
      .from(sessions)
      .where(eq(sessions.tokenHash, hashSecret(token)));
    expect(row?.revokedAt).not.toBeNull();
  });
});

describe("sign out everywhere else", () => {
  function revokeRequest() {
    return new NextRequest(new URL("/api/account/sessions/revoke-all", baseUrl), {
      headers: { "content-type": "application/json", origin: baseUrl },
      method: "POST",
    });
  }

  it("revokes every other session, keeps this one, and audits it", async () => {
    const { accountId, email } = await signUpUser();
    const laptop = await establishSession(accountId, email);
    const phone = await establishSession(accountId, email);
    // The cookie jar now holds the phone's session: that is "this one".
    expect(cookieJar.get(sessionCookieName)).toBe(phone);

    const response = await revokeOtherSessions(revokeRequest());
    expect(response.status).toBe(200);
    expect(await readJson(response)).toMatchObject({ ok: true, revoked: 1 });

    const rows = await db
      .select({ revokedAt: sessions.revokedAt, tokenHash: sessions.tokenHash })
      .from(sessions)
      .where(eq(sessions.accountId, accountId));
    expect(rows.find((row) => row.tokenHash === hashSecret(laptop))?.revokedAt).not.toBeNull();
    expect(rows.find((row) => row.tokenHash === hashSecret(phone))?.revokedAt).toBeNull();
    // Still signed in here.
    expect((await readSession())?.accountId).toBe(accountId);

    const [event] = await db
      .select({ accountId: auditEvents.accountId, metadata: auditEvents.metadata })
      .from(auditEvents)
      .where(eq(auditEvents.eventType, "account.sessions_revoked"));
    expect(event).toMatchObject({ accountId, metadata: { sessions: 1 } });
  });

  it("is behind sudo mode: a stale session is sent to re-authenticate first", async () => {
    const { accountId, email } = await signUpUser();
    await establishSession(accountId, email);
    const current = await establishSession(accountId, email);
    await db
      .update(sessions)
      .set({ authenticatedAt: new Date(Date.now() - 20 * 60 * 1000) })
      .where(eq(sessions.tokenHash, hashSecret(current)));

    const response = await revokeOtherSessions(revokeRequest());
    expect(response.status).toBe(403);
    expect(await readJson(response)).toMatchObject({ error: "reauth_required" });
    const live = await db
      .select({ revokedAt: sessions.revokedAt })
      .from(sessions)
      .where(eq(sessions.accountId, accountId));
    expect(live.every((row) => row.revokedAt === null)).toBe(true);
  });

  it("wants a session and a same-origin request", async () => {
    const anonymous = await revokeOtherSessions(revokeRequest());
    expect(anonymous.status).toBe(401);

    const { accountId, email } = await signUpUser();
    await establishSession(accountId, email);
    const crossSite = await revokeOtherSessions(
      new NextRequest(new URL("/api/account/sessions/revoke-all", baseUrl), {
        headers: { "content-type": "application/json", origin: "https://evil.example" },
        method: "POST",
      }),
    );
    expect(crossSite.status).toBe(403);
  });
});

describe("email verification", () => {
  it("blocks login until the email is verified and resends the link", async () => {
    const { accountId, email } = await signUpUserUnverified();

    const blocked = await login(
      postJson("/api/auth/login", { email, password: "a long enough password" }),
    );
    expect(blocked.status).toBe(403);
    expect(await readJson(blocked)).toMatchObject({
      error: "email_unverified",
    });
    // The blocked login resent a link: signup's token plus the resend.
    const tokens = await db
      .select({ id: emailVerificationTokens.id })
      .from(emailVerificationTokens)
      .where(eq(emailVerificationTokens.accountId, accountId));
    expect(tokens.length).toBe(2);

    await db
      .update(accountIdentities)
      .set({ emailVerified: true })
      .where(eq(accountIdentities.accountId, accountId));

    const allowed = await login(
      postJson("/api/auth/login", { email, password: "a long enough password" }),
    );
    expect(allowed.status).toBe(200);
  });

  // The form's copy depends on it: past the resend limit no fresh link is
  // waiting, and saying otherwise sends people hunting for a mail.
  it("says whether the blocked login actually resent a link", async () => {
    const { email } = await signUpUserUnverified();
    const attempt = async () =>
      readJson(
        await login(
          postJson("/api/auth/login", {
            email,
            password: "a long enough password",
          }),
        ),
      );

    for (let sent = 0; sent < 3; sent += 1) {
      expect(await attempt()).toMatchObject({
        error: "email_unverified",
        verification_sent: true,
      });
    }
    expect(await attempt()).toMatchObject({
      error: "email_unverified",
      verification_sent: false,
    });
    // Signup's link plus the three resends; the refused one sent nothing.
    expect(sentVerificationUrls).toHaveLength(4);

    verificationSendFails.next = true;
    resetRateLimitForTests();
    expect(await attempt()).toMatchObject({ verification_sent: false });
  });

  it("carries a safe return_to from signup into the verification link", async () => {
    await signUpUserUnverified({ return_to: "/my-scenes?tab=private" });
    const [kept] = sentVerificationUrls.splice(0);
    expect(new URL(kept!).searchParams.get("return_to")).toBe(
      "/my-scenes?tab=private",
    );
    expect(new URL(kept!).searchParams.get("token")).toMatch(/^frev_/);

    await signUpUserUnverified({ return_to: "https://evil.example/steal" });
    const [dropped] = sentVerificationUrls.splice(0);
    expect(new URL(dropped!).searchParams.has("return_to")).toBe(false);
  });

  it("tells the signup form when the verification mail could not be sent", async () => {
    verificationSendFails.next = true;
    const response = await signup(
      postJson("/api/auth/signup", {
        email: "unlucky@example.com",
        password: "a long enough password",
      }),
    );
    expect(response.status).toBe(200);
    expect(await readJson(response)).toMatchObject({
      ok: true,
      verification_sent: false,
    });
  });

  it("creates a verification token on signup and verifies the identity once", async () => {
    const { accountId } = await signUpUserUnverified();

    const [tokenRow] = await db
      .select({ tokenHash: emailVerificationTokens.tokenHash })
      .from(emailVerificationTokens)
      .where(eq(emailVerificationTokens.accountId, accountId));
    expect(tokenRow).toBeDefined();

    const [before] = await db
      .select({ emailVerified: accountIdentities.emailVerified })
      .from(accountIdentities)
      .where(eq(accountIdentities.accountId, accountId));
    expect(before?.emailVerified).toBe(false);

    // The raw token only exists in the emailed link; mint a fresh one the
    // test controls, exactly like beginEmailVerification does.
    const rawToken = createSecretToken("frev", 32);
    await db.insert(emailVerificationTokens).values({
      accountId,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      tokenHash: hashSecret(rawToken),
    });

    expect(
      await confirmEmailVerification(db, rawToken, "a long enough password"),
    ).toMatchObject({ account: { id: accountId }, status: "verified" });
    expect(
      await confirmEmailVerification(db, rawToken, "a long enough password"),
    ).toEqual({ status: "invalid" });

    const [after] = await db
      .select({ emailVerified: accountIdentities.emailVerified })
      .from(accountIdentities)
      .where(eq(accountIdentities.accountId, accountId));
    expect(after?.emailVerified).toBe(true);
  });

  it("consumes the verification token through the POST route only", async () => {
    const { accountId } = await signUpUserUnverified();
    const rawToken = createSecretToken("frev", 32);
    await db.insert(emailVerificationTokens).values({
      accountId,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      tokenHash: hashSecret(rawToken),
    });

    // A cross-site POST (a link scanner, a forged form) has no app Origin.
    const noOrigin = await verifyEmail(
      new NextRequest(new URL("/api/auth/verify-email", baseUrl), {
        body: JSON.stringify({ password: "a long enough password", token: rawToken }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    expect(noOrigin.status).toBe(403);

    const verified = await verifyEmail(
      postJson("/api/auth/verify-email", {
        password: "a long enough password",
        token: rawToken,
      }),
    );
    expect(verified.status).toBe(200);
    const [identity] = await db
      .select({ emailVerified: accountIdentities.emailVerified })
      .from(accountIdentities)
      .where(eq(accountIdentities.accountId, accountId));
    expect(identity?.emailVerified).toBe(true);

    const replay = await verifyEmail(
      postJson("/api/auth/verify-email", {
        password: "a long enough password",
        token: rawToken,
      }),
    );
    expect(replay.status).toBe(400);
    expect(await replay.json()).toMatchObject({ error: "invalid_token" });
  });

  // The link says who reads the mailbox, the password who made the account:
  // only the two together make the account live, and they are a sign-in.
  it("confirms with the account's password and signs in right there", async () => {
    const { accountId, email } = await signUpUserUnverified({
      return_to: "/my-scenes?tab=private",
    });
    const link = new URL(sentVerificationUrls[0]!);

    const confirmed = await verifyEmail(
      postJson("/api/auth/verify-email", {
        password: "a long enough password",
        return_to: link.searchParams.get("return_to"),
        token: link.searchParams.get("token"),
      }),
    );
    expect(confirmed.status).toBe(200);
    expect(await readJson(confirmed)).toEqual({
      ok: true,
      redirect: "/my-scenes?tab=private",
    });
    const cookie = confirmed.cookies.get(sessionCookieName)?.value;
    expect(cookie).toBeTruthy();
    cookieJar.set(sessionCookieName, cookie!);
    expect(await readSession()).toMatchObject({ accountId, email });

    const [identity] = await db
      .select({ emailVerified: accountIdentities.emailVerified })
      .from(accountIdentities)
      .where(eq(accountIdentities.accountId, accountId));
    expect(identity?.emailVerified).toBe(true);
    const events = await db
      .select({ eventType: auditEvents.eventType })
      .from(auditEvents)
      .where(eq(auditEvents.accountId, accountId));
    expect(events.map((event) => event.eventType)).toEqual(
      expect.arrayContaining(["account.email_verified", "account.signed_in"]),
    );

    // Somewhere to go that is not this site's is dropped, as at the login.
    const other = await signUpUserUnverified();
    const elsewhere = await verifyEmail(
      postJson("/api/auth/verify-email", {
        password: "a long enough password",
        return_to: "https://evil.example/steal",
        token: new URL(sentVerificationUrls[1]!).searchParams.get("token"),
      }),
    );
    expect(elsewhere.status).toBe(200);
    expect((await readJson(elsewhere)).redirect).not.toContain("evil.example");
    expect(other.accountId).not.toBe(accountId);
  });

  it("a wrong password neither confirms the address nor spends the link", async () => {
    const { accountId, email } = await signUpUserUnverified();
    const token = new URL(sentVerificationUrls[0]!).searchParams.get("token");
    const verified = async () =>
      (
        await db
          .select({ emailVerified: accountIdentities.emailVerified })
          .from(accountIdentities)
          .where(eq(accountIdentities.accountId, accountId))
      )[0]?.emailVerified;

    const wrong = await verifyEmail(
      postJson("/api/auth/verify-email", { password: "not the password", token }),
    );
    expect(wrong.status).toBe(401);
    expect(await readJson(wrong)).toEqual({ error: "wrong_password" });
    expect(wrong.cookies.get(sessionCookieName)).toBeUndefined();
    expect(await verified()).toBe(false);

    // No password at all is no confirmation either: the link alone, which
    // was the whole of it before, is refused.
    for (const body of [{ token }, { password: "", token }, { password: 12345678, token }]) {
      const none = await verifyEmail(postJson("/api/auth/verify-email", body));
      expect(none.status).toBe(400);
      expect(await readJson(none)).toEqual({ error: "password_required" });
      expect(none.cookies.get(sessionCookieName)).toBeUndefined();
    }
    expect(await verified()).toBe(false);
    const [row] = await db
      .select({ usedAt: emailVerificationTokens.usedAt })
      .from(emailVerificationTokens)
      .where(eq(emailVerificationTokens.accountId, accountId));
    expect(row?.usedAt).toBeNull();

    // The account still cannot sign in, and the refusal is on its record
    // with no address in it.
    const blocked = await login(
      postJson("/api/auth/login", { email, password: "a long enough password" }),
    );
    expect(blocked.status).toBe(403);
    const refusals = await db
      .select({ actor: auditEvents.actor, metadata: auditEvents.metadata })
      .from(auditEvents)
      .where(eq(auditEvents.eventType, "account.email_verification_failed"));
    expect(refusals).toHaveLength(1);
    expect(JSON.stringify(refusals[0])).not.toContain(email);
    expect(refusals[0]?.metadata).toMatchObject({ reason: "wrong_password" });

    // The same link, with the right password, still works.
    const right = await verifyEmail(
      postJson("/api/auth/verify-email", { password: "a long enough password", token }),
    );
    expect(right.status).toBe(200);
    expect(await verified()).toBe(true);
  });

  it("caps the passwords tried against one account, whichever link they come with", async () => {
    const { accountId } = await signUpUserUnverified();
    const token = new URL(sentVerificationUrls[0]!).searchParams.get("token")!;
    const second = createSecretToken("frev", 32);
    await db.insert(emailVerificationTokens).values({
      accountId,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      tokenHash: hashSecret(second),
    });

    // A guess with either link is a try against the account...
    for (const link of [token, second]) {
      expect(await confirmEmailVerification(db, link, "a guess")).toEqual({
        status: "wrong_password",
      });
    }
    // ...so with the rest of the quarter hour's tries spent (each guess is a
    // password hash: these are spent on the limiter itself), the two above
    // were the first two of them, and the next is not looked at, right or
    // wrong, by either link.
    for (let spent = 2; spent < emailConfirmationAttempts.limit; spent += 1) {
      expect(
        (
          await checkIdentityRateLimit(
            accountId,
            emailConfirmationAttempts.action,
            emailConfirmationAttempts,
          )
        ).allowed,
      ).toBe(true);
    }
    expect(
      await confirmEmailVerification(db, token, "a long enough password"),
    ).toMatchObject({ status: "rate_limited" });
    const limited = await verifyEmail(
      postJson("/api/auth/verify-email", {
        password: "a long enough password",
        token: second,
      }),
    );
    expect(limited.status).toBe(429);
    expect(await readJson(limited)).toMatchObject({ error: "rate_limited" });
    expect(limited.headers.get("retry-after")).toMatch(/^\d+$/);
    const [identity] = await db
      .select({ emailVerified: accountIdentities.emailVerified })
      .from(accountIdentities)
      .where(eq(accountIdentities.accountId, accountId));
    expect(identity?.emailVerified).toBe(false);

    // Another account's link is not held up by it.
    const other = await signUpUserUnverified();
    expect(
      await confirmEmailVerification(
        db,
        new URL(sentVerificationUrls[1]!).searchParams.get("token")!,
        "a long enough password",
      ),
    ).toMatchObject({ account: { id: other.accountId }, status: "verified" });
  });

  it("only one of two confirmations at once gets the link", async () => {
    const { accountId } = await signUpUserUnverified();
    const token = new URL(sentVerificationUrls[0]!).searchParams.get("token")!;
    const outcomes = await Promise.all(
      [0, 1, 2].map(() => confirmEmailVerification(db, token, "a long enough password")),
    );
    expect(outcomes.filter((outcome) => outcome.status === "verified")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status === "invalid")).toHaveLength(2);
    const verifiedEvents = await db
      .select({ id: auditEvents.id })
      .from(auditEvents)
      .where(eq(auditEvents.eventType, "account.email_verified"));
    expect(verifiedEvents).toHaveLength(1);
    expect(accountId).toBeTruthy();
  });

  // An account made under an address by somebody who does not read its mail:
  // the one who does cannot make it live for them, and takes it over by the
  // reset, after which nothing of the first password is left.
  it("an account made under somebody else's address is theirs only after they choose its password", async () => {
    const { accountId, email } = await signUpUserUnverified({
      password: "the password of whoever signed up",
    });
    const token = new URL(sentVerificationUrls[0]!).searchParams.get("token")!;

    // The address's owner has the mail and not that password.
    const pressed = await verifyEmail(
      postJson("/api/auth/verify-email", { password: "what the owner would type", token }),
    );
    expect(pressed.status).toBe(401);
    const stillOut = await login(
      postJson("/api/auth/login", { email, password: "the password of whoever signed up" }),
    );
    expect(stillOut.status).toBe(403);
    expect(await readJson(stillOut)).toMatchObject({ error: "email_unverified" });

    // They choose a password of their own through the reset.
    const rawReset = createSecretToken("frpr", 32);
    await db.insert(passwordResetTokens).values({
      accountId,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      tokenHash: hashSecret(rawReset),
    });
    const reset = await resetConfirm(
      postJson("/api/auth/reset/confirm", {
        password: "the owner's own password",
        token: rawReset,
      }),
    );
    expect(reset.status).toBe(200);

    // The first password opens nothing: not the login, and not the link that
    // was sent for it, which takes the account's password as it is now.
    const stranger = await login(
      postJson("/api/auth/login", { email, password: "the password of whoever signed up" }),
    );
    expect(stranger.status).toBe(401);
    const strangerLink = await verifyEmail(
      postJson("/api/auth/verify-email", {
        password: "the password of whoever signed up",
        token,
      }),
    );
    expect(strangerLink.status).toBe(401);
    expect(strangerLink.cookies.get(sessionCookieName)).toBeUndefined();

    const owner = await login(
      postJson("/api/auth/login", { email, password: "the owner's own password" }),
    );
    expect(owner.status).toBe(200);
    // The old link with the new password is the owner too: mail and password.
    const ownerLink = await verifyEmail(
      postJson("/api/auth/verify-email", { password: "the owner's own password", token }),
    );
    expect(ownerLink.status).toBe(200);
    expect(ownerLink.cookies.get(sessionCookieName)?.value).toBeTruthy();
  });

  it("rejects expired verification tokens", async () => {
    const { accountId } = await signUpUser();
    const rawToken = createSecretToken("frev", 32);
    await db.insert(emailVerificationTokens).values({
      accountId,
      expiresAt: new Date(Date.now() - 1000),
      tokenHash: hashSecret(rawToken),
    });

    expect(
      await confirmEmailVerification(db, rawToken, "a long enough password"),
    ).toEqual({ status: "invalid" });
  });
});

describe("password reset", () => {
  it("responds identically whether or not the email exists", async () => {
    const { email } = await signUpUser();
    const known = await resetRequest(
      postJson("/api/auth/reset/request", { email }),
    );
    const unknown = await resetRequest(
      postJson("/api/auth/reset/request", { email: "ghost@example.com" }),
    );
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(await known.text()).toBe(await unknown.text());

    await waitForPendingPasswordResetMail();
    const tokens = await db.select().from(passwordResetTokens);
    expect(tokens).toHaveLength(1);
  });

  // The answer was the same either way, but a known address waited for the
  // mail provider. The mail now goes out after the answer.
  it("answers a known address without waiting for the mail", async () => {
    const { email } = await signUpUser();
    let releaseMail: () => void = () => {};
    sendResetMailGate.wait = new Promise<void>((resolve) => {
      releaseMail = resolve;
    });
    try {
      const answer = await Promise.race([
        resetRequest(postJson("/api/auth/reset/request", { email })).then(() => "answered"),
        new Promise((resolve) => setTimeout(() => resolve("waited for the mail"), 5_000)),
      ]);
      expect(answer).toBe("answered");
    } finally {
      releaseMail();
      sendResetMailGate.wait = undefined;
      await waitForPendingPasswordResetMail();
    }
    const tokens = await db.select().from(passwordResetTokens);
    expect(tokens).toHaveLength(1);
  });

  it("resets the password once per token, revokes sessions, and verifies the email", async () => {
    // Unverified on purpose: following the reset link proves email control,
    // so it must also verify the identity or the account stays locked out.
    const { accountId, email } = await signUpUserUnverified();
    await establishSession(accountId, email);
    // A token minted before the reset is the foothold a reset must remove.
    await db.insert(accountApiTokens).values({
      accountId,
      name: "script",
      tokenHash: hashSecret("fc_api_before_reset"),
      tokenHint: "fc_api_b",
    });

    const rawToken = createSecretToken("frpr", 32);
    await db.insert(passwordResetTokens).values({
      accountId,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      tokenHash: hashSecret(rawToken),
    });

    const confirm = await resetConfirm(
      postJson("/api/auth/reset/confirm", {
        password: "a brand new password",
        token: rawToken,
      }),
    );
    expect(confirm.status).toBe(200);

    const [identity] = await db
      .select({ emailVerified: accountIdentities.emailVerified })
      .from(accountIdentities)
      .where(eq(accountIdentities.accountId, accountId));
    expect(identity?.emailVerified).toBe(true);

    // Everything issued before the reset must be revoked; the logins below
    // mint fresh sessions, so assert before them.
    const rows = await db
      .select({ revokedAt: sessions.revokedAt })
      .from(sessions)
      .where(eq(sessions.accountId, accountId));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.revokedAt !== null)).toBe(true);
    const tokens = await db
      .select({ revokedAt: accountApiTokens.revokedAt })
      .from(accountApiTokens)
      .where(eq(accountApiTokens.accountId, accountId));
    expect(tokens).toHaveLength(1);
    expect(tokens[0]?.revokedAt).not.toBeNull();

    const replay = await resetConfirm(
      postJson("/api/auth/reset/confirm", {
        password: "yet another password",
        token: rawToken,
      }),
    );
    expect(replay.status).toBe(400);

    const oldPassword = await login(
      postJson("/api/auth/login", { email, password: "a long enough password" }),
    );
    expect(oldPassword.status).toBe(401);

    const newPassword = await login(
      postJson("/api/auth/login", { email, password: "a brand new password" }),
    );
    expect(newPassword.status).toBe(200);
  });

  it("retires the account's other outstanding reset links on a successful reset", async () => {
    const { accountId } = await signUpUser();
    const first = createSecretToken("frpr", 32);
    const second = createSecretToken("frpr", 32);
    await db.insert(passwordResetTokens).values([
      {
        accountId,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        tokenHash: hashSecret(first),
      },
      {
        accountId,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        tokenHash: hashSecret(second),
      },
    ]);
    // Another account's live link is not the reset's business.
    const bystander = await signUpUser();
    const bystanderToken = createSecretToken("frpr", 32);
    await db.insert(passwordResetTokens).values({
      accountId: bystander.accountId,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      tokenHash: hashSecret(bystanderToken),
    });

    const confirm = await resetConfirm(
      postJson("/api/auth/reset/confirm", {
        password: "a brand new password",
        token: first,
      }),
    );
    expect(confirm.status).toBe(200);

    const sibling = await resetConfirm(
      postJson("/api/auth/reset/confirm", {
        password: "an attacker's password",
        token: second,
      }),
    );
    expect(sibling.status).toBe(400);
    expect(await readJson(sibling)).toMatchObject({ error: "invalid_token" });

    const rows = await db
      .select({ usedAt: passwordResetTokens.usedAt })
      .from(passwordResetTokens)
      .where(eq(passwordResetTokens.accountId, accountId));
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.usedAt !== null)).toBe(true);

    const other = await resetConfirm(
      postJson("/api/auth/reset/confirm", {
        password: "the bystander's new password",
        token: bystanderToken,
      }),
    );
    expect(other.status).toBe(200);
  });

  it("rejects expired tokens", async () => {
    const { accountId } = await signUpUser();
    const rawToken = createSecretToken("frpr", 32);
    await db.insert(passwordResetTokens).values({
      accountId,
      expiresAt: new Date(Date.now() - 1000),
      tokenHash: hashSecret(rawToken),
    });

    const confirm = await resetConfirm(
      postJson("/api/auth/reset/confirm", {
        password: "a brand new password",
        token: rawToken,
      }),
    );
    expect(confirm.status).toBe(400);
  });
});

describe("google sign-in merging", () => {
  const googleIssuer = "https://accounts.google.com";

  // The pending-link cookie the Google callback would have set, built from
  // the same claims; the link route is exercised with it directly.
  async function linkRequest(
    pending: Parameters<typeof createPendingGoogleLinkToken>[0] | undefined,
    body: Record<string, unknown>,
  ) {
    const cookie = pending ? await createPendingGoogleLinkToken(pending) : undefined;
    return new NextRequest(new URL("/api/auth/link", baseUrl), {
      body: JSON.stringify(body),
      headers: {
        "content-type": "application/json",
        origin: baseUrl,
        ...(cookie ? { cookie: `${pendingGoogleLinkCookieName}=${cookie}` } : {}),
      },
      method: "POST",
    });
  }

  it("asks for the password before linking google to a verified password account", async () => {
    const { accountId, email } = await signUpUser();
    const sub = `google-sub-${email}`;

    const resolution = await resolveGoogleSignIn(db, googleIssuer, {
      email,
      email_verified: true,
      sub,
    });
    expect(resolution).toEqual({ accountId, email, status: "requires_link_confirmation" });

    // Google's word alone writes nothing.
    const before = await db
      .select({ providerKey: accountIdentities.providerKey })
      .from(accountIdentities)
      .where(eq(accountIdentities.accountId, accountId));
    expect(before.map((row) => row.providerKey)).toEqual(["password"]);

    const pending = {
      accountId,
      email,
      name: "Google Name",
      providerIssuer: googleIssuer,
      providerKey: "google" as const,
      providerSubject: sub,
      returnTo: "/frames",
    };
    // The cookie round-trips its claims and a fresh jti.
    const token = await createPendingGoogleLinkToken(pending);
    expect(await readPendingGoogleLinkToken(token)).toMatchObject(pending);
    expect(await readPendingGoogleLinkToken(`${token}x`)).toBeUndefined();

    // A session that predates the link, to be evicted by it.
    const staleToken = await createSession(db, {
      accountId,
      email,
      providerIssuer: passwordProviderIssuer,
      providerSubject: email,
    });

    const wrong = await googleLink(await linkRequest(pending, { password: "not it" }));
    expect(wrong.status).toBe(403);
    expect(await readJson(wrong)).toMatchObject({ error: "invalid_password" });
    const stillOne = await db
      .select({ providerKey: accountIdentities.providerKey })
      .from(accountIdentities)
      .where(eq(accountIdentities.accountId, accountId));
    expect(stillOne.map((row) => row.providerKey)).toEqual(["password"]);

    const linked = await googleLink(
      await linkRequest(pending, { password: "a long enough password" }),
    );
    expect(linked.status).toBe(200);
    expect(await readJson(linked)).toMatchObject({ ok: true, redirect: "/frames" });
    const setCookies = linked.headers.getSetCookie().join("\n");
    expect(setCookies).toContain(`${sessionCookieName}=`);
    expect(setCookies).toMatch(new RegExp(`${pendingGoogleLinkCookieName}=;`));

    const identities = await db
      .select({ providerKey: accountIdentities.providerKey, emailVerified: accountIdentities.emailVerified })
      .from(accountIdentities)
      .where(eq(accountIdentities.accountId, accountId));
    expect(identities.map((row) => row.providerKey).sort()).toEqual(["google", "password"]);
    expect(identities.every((row) => row.emailVerified)).toBe(true);

    // The old session is gone; the one minted by the link is live.
    cookieJar.set(sessionCookieName, staleToken);
    expect(await readSession()).toBeUndefined();
    const liveSessions = await db
      .select({ revokedAt: sessions.revokedAt })
      .from(sessions)
      .where(eq(sessions.accountId, accountId));
    expect(liveSessions.filter((row) => row.revokedAt === null)).toHaveLength(1);

    const events = await db
      .select({ eventType: auditEvents.eventType })
      .from(auditEvents)
      .where(eq(auditEvents.accountId, accountId));
    const types = events.map((row) => row.eventType);
    expect(types).toContain("account.google_link_failed");
    expect(types).toContain("account.google_linked");
    expect(types).toContain("account.signed_in");

    // From here on the Google identity signs straight in.
    const again = await resolveGoogleSignIn(db, googleIssuer, {
      email,
      email_verified: true,
      sub,
    });
    expect(again).toEqual({ accountId, created: false, status: "ok" });
  });

  it("refuses to link without a pending cookie, and when the google identity moved elsewhere", async () => {
    const { accountId, email } = await signUpUser();
    const noCookie = await googleLink(
      await linkRequest(undefined, { password: "a long enough password" }),
    );
    expect(noCookie.status).toBe(400);
    expect(await readJson(noCookie)).toMatchObject({ error: "link_expired" });

    // The same Google subject got attached to another account in between.
    const other = await upsertAccountFromIdentity(db, {
      email: "other-google@example.com",
      emailVerified: true,
      providerIssuer: googleIssuer,
      providerKey: googleProviderKey,
      providerSubject: "google-sub-moved",
    });
    const conflict = await googleLink(
      await linkRequest(
        {
          accountId,
          email,
          providerIssuer: googleIssuer,
          providerKey: "google",
          providerSubject: "google-sub-moved",
        },
        { password: "a long enough password" },
      ),
    );
    expect(conflict.status).toBe(409);
    expect(await readJson(conflict)).toMatchObject({ error: "link_conflict" });
    const identities = await db
      .select({ accountId: accountIdentities.accountId })
      .from(accountIdentities)
      .where(eq(accountIdentities.providerSubject, "google-sub-moved"));
    expect(identities).toEqual([{ accountId: other.accountId }]);
  });

  it("requires a password reset before linking to an unverified password account", async () => {
    const { accountId, email } = await signUpUserUnverified();
    const sub = `google-sub-${email}`;

    const blocked = await resolveGoogleSignIn(db, googleIssuer, {
      email,
      email_verified: true,
      sub,
    });
    expect(blocked).toEqual({ email, status: "requires_password_reset" });

    // No google identity may exist yet.
    const identities = await db
      .select({ providerKey: accountIdentities.providerKey })
      .from(accountIdentities)
      .where(eq(accountIdentities.accountId, accountId));
    expect(identities.map((row) => row.providerKey)).toEqual(["password"]);

    // After the reset flow verifies the email, the same google sign-in
    // proceeds to the password confirmation that links it.
    await db
      .update(accountIdentities)
      .set({ emailVerified: true })
      .where(eq(accountIdentities.accountId, accountId));
    const linked = await resolveGoogleSignIn(db, googleIssuer, {
      email,
      email_verified: true,
      sub,
    });
    expect(linked).toEqual({ accountId, email, status: "requires_link_confirmation" });
  });

  it("never links when google did not verify the email", async () => {
    const { email } = await signUpUser();
    const resolution = await resolveGoogleSignIn(db, googleIssuer, {
      email,
      email_verified: false,
      sub: `google-sub-${email}`,
    });
    expect(resolution).toEqual({ status: "email_unverified" });
  });

  it("mints no account for a google identity whose email google did not verify", async () => {
    const resolution = await resolveGoogleSignIn(db, googleIssuer, {
      email: "unverified-google@example.com",
      email_verified: false,
      sub: "google-sub-unverified",
    });
    expect(resolution).toEqual({ status: "email_unverified" });
    const rows = await db
      .select({ id: accountIdentities.id })
      .from(accountIdentities)
      .where(eq(accountIdentities.providerSubject, "google-sub-unverified"));
    expect(rows).toHaveLength(0);
  });

  it("creates a fresh account when the email is unknown", async () => {
    const resolution = await resolveGoogleSignIn(db, googleIssuer, {
      email: "fresh-google@example.com",
      email_verified: true,
      name: "Fresh Google",
      sub: "google-sub-fresh",
    });
    expect(resolution.status).toBe("ok");
    // First sign-in mints the account; only then do signup notifications fire.
    expect(resolution).toMatchObject({ created: true });

    // The same Google identity signing in again is a login, not a signup.
    const again = await resolveGoogleSignIn(db, googleIssuer, {
      email: "fresh-google@example.com",
      email_verified: true,
      name: "Fresh Google",
      sub: "google-sub-fresh",
    });
    expect(again).toMatchObject({ created: false, status: "ok" });
  });

  // A sign-in is not a request to rename the account or move its address:
  // a password account that linked Google kept getting the Google address as
  // its primary one (and the Google name) every time Google signed it in.
  it("keeps a linked account's name and address when google signs it in", async () => {
    const { accountId, email } = await signUpUser({ name: "Password Name" });
    await linkIdentityToAccount(db, {
      accountId,
      email: "linked-elsewhere@gmail.example",
      emailVerified: true,
      providerIssuer: googleIssuer,
      providerKey: googleProviderKey,
      providerSubject: "google-sub-linked",
    });

    const signedIn = await resolveGoogleSignIn(db, googleIssuer, {
      email: "renamed-at-google@gmail.example",
      email_verified: true,
      name: "Google Name",
      sub: "google-sub-linked",
    });
    expect(signedIn).toEqual({ accountId, created: false, status: "ok" });

    const [account] = await db
      .select({
        displayName: accounts.displayName,
        primaryEmail: accounts.primaryEmail,
      })
      .from(accounts)
      .where(eq(accounts.id, accountId));
    expect(account).toEqual({ displayName: "Password Name", primaryEmail: email });
    // The Google identity itself follows Google.
    const [identity] = await db
      .select({ emailSnapshot: accountIdentities.emailSnapshot })
      .from(accountIdentities)
      .where(eq(accountIdentities.providerSubject, "google-sub-linked"));
    expect(identity?.emailSnapshot).toBe("renamed-at-google@gmail.example");
  });

  it("moves a google-first account's address along with google's, and fills a missing name", async () => {
    const { accountId } = await upsertAccountFromIdentity(db, {
      email: "before@gmail.example",
      emailVerified: true,
      providerIssuer: googleIssuer,
      providerKey: googleProviderKey,
      providerSubject: "google-sub-moving",
    });

    await resolveGoogleSignIn(db, googleIssuer, {
      email: "after@gmail.example",
      email_verified: true,
      name: "Named Later",
      sub: "google-sub-moving",
    });
    await resolveGoogleSignIn(db, googleIssuer, {
      email: "after@gmail.example",
      email_verified: true,
      name: "Renamed At Google",
      sub: "google-sub-moving",
    });

    const [account] = await db
      .select({
        displayName: accounts.displayName,
        primaryEmail: accounts.primaryEmail,
      })
      .from(accounts)
      .where(eq(accounts.id, accountId));
    expect(account).toEqual({
      displayName: "Named Later",
      primaryEmail: "after@gmail.example",
    });
  });

  it("adds a password to a google-first account through the reset flow", async () => {
    const email = "google-first@example.com";
    const { accountId } = await upsertAccountFromIdentity(db, {
      displayName: "Google First",
      email,
      emailVerified: true,
      providerIssuer: googleIssuer,
      providerKey: googleProviderKey,
      providerSubject: "google-sub-first",
    });

    // Direct signup on that email is refused so nobody can plant a password.
    const dup = await signup(
      postJson("/api/auth/signup", { email, password: "a long enough password" }),
    );
    expect(dup.status).toBe(409);
    expect(await readJson(dup)).toMatchObject({ error: "email_taken_google" });

    // The reset flow is the sanctioned path: request targets the google
    // account, confirm creates a verified password identity.
    const request = await resetRequest(
      postJson("/api/auth/reset/request", { email }),
    );
    expect(request.status).toBe(200);
    await waitForPendingPasswordResetMail();
    const [tokenRow] = await db
      .select({ id: passwordResetTokens.id })
      .from(passwordResetTokens)
      .where(eq(passwordResetTokens.accountId, accountId));
    expect(tokenRow).toBeDefined();

    const rawToken = createSecretToken("frpr", 32);
    await db.insert(passwordResetTokens).values({
      accountId,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      tokenHash: hashSecret(rawToken),
    });
    const confirm = await resetConfirm(
      postJson("/api/auth/reset/confirm", {
        password: "a chosen google-first password",
        token: rawToken,
      }),
    );
    expect(confirm.status).toBe(200);

    const loggedIn = await login(
      postJson("/api/auth/login", {
        email,
        password: "a chosen google-first password",
      }),
    );
    expect(loggedIn.status).toBe(200);

    // Still one single account with both identities.
    const identities = await db
      .select({ providerKey: accountIdentities.providerKey })
      .from(accountIdentities)
      .where(eq(accountIdentities.accountId, accountId));
    expect(identities.map((row) => row.providerKey).sort()).toEqual([
      "google",
      "password",
    ]);
  });
});

describe("admin panel APIs", () => {
  async function makeSuperadmin(accountId: string) {
    await db
      .update(accounts)
      .set({ isSuperadmin: true })
      .where(eq(accounts.id, accountId));
  }

  it("gates the user list on an authenticated superadmin session", async () => {
    const admin = await signUpUser();
    const regular = await signUpUser();

    const unauthenticated = await adminListUsers(
      new NextRequest(new URL("/api/admin/users", baseUrl)),
    );
    expect(unauthenticated.status).toBe(401);

    await establishSession(regular.accountId, regular.email);
    const forbidden = await adminListUsers(
      new NextRequest(new URL("/api/admin/users", baseUrl)),
    );
    expect(forbidden.status).toBe(403);

    await makeSuperadmin(admin.accountId);
    await establishSession(admin.accountId, admin.email);
    const allowed = await adminListUsers(
      new NextRequest(new URL("/api/admin/users", baseUrl)),
    );
    expect(allowed.status).toBe(200);
    const payload = (await allowed.json()) as {
      users: { id: string; identities: { providerKey: string }[] }[];
    };
    expect(payload.users).toHaveLength(2);
    expect(payload.users[0]?.identities[0]?.providerKey).toBe("password");
  });

  it("toggles the superadmin flag but never on the acting admin", async () => {
    const admin = await signUpUser();
    const target = await signUpUser();
    await makeSuperadmin(admin.accountId);
    await establishSession(admin.accountId, admin.email);

    const granted = await adminPatchUser(
      postJson(`/api/admin/users/${target.accountId}`, {
        is_superadmin: true,
      }),
      { params: Promise.resolve({ accountId: target.accountId }) },
    );
    expect(granted.status).toBe(200);
    const [flag] = await db
      .select({ isSuperadmin: accounts.isSuperadmin })
      .from(accounts)
      .where(eq(accounts.id, target.accountId));
    expect(flag?.isSuperadmin).toBe(true);

    const self = await adminPatchUser(
      postJson(`/api/admin/users/${admin.accountId}`, {
        is_superadmin: false,
      }),
      { params: Promise.resolve({ accountId: admin.accountId }) },
    );
    expect(self.status).toBe(400);
  });

  it("revokes another user's sessions and deletes accounts", async () => {
    const admin = await signUpUser();
    const target = await signUpUser();
    await makeSuperadmin(admin.accountId);
    await createSession(db, {
      accountId: target.accountId,
      providerIssuer: passwordProviderIssuer,
      providerSubject: target.email,
    });
    await establishSession(admin.accountId, admin.email);

    const revoke = await adminRevokeSessions(
      postJson(`/api/admin/users/${target.accountId}/revoke-sessions`, {}),
      { params: Promise.resolve({ accountId: target.accountId }) },
    );
    expect(revoke.status).toBe(200);
    const targetSessions = await db
      .select({ revokedAt: sessions.revokedAt })
      .from(sessions)
      .where(eq(sessions.accountId, target.accountId));
    expect(targetSessions.length).toBeGreaterThan(0);
    expect(targetSessions.every((row) => row.revokedAt !== null)).toBe(true);

    const selfDelete = await adminDeleteUser(
      new NextRequest(new URL(`/api/admin/users/${admin.accountId}`, baseUrl), {
        headers: { origin: baseUrl },
        method: "DELETE",
      }),
      { params: Promise.resolve({ accountId: admin.accountId }) },
    );
    expect(selfDelete.status).toBe(400);

    const deleted = await adminDeleteUser(
      new NextRequest(
        new URL(`/api/admin/users/${target.accountId}`, baseUrl),
        { headers: { origin: baseUrl }, method: "DELETE" },
      ),
      { params: Promise.resolve({ accountId: target.accountId }) },
    );
    expect(deleted.status).toBe(200);

    const remaining = await db
      .select({ id: accounts.id })
      .from(accounts)
      .where(eq(accounts.id, target.accountId));
    expect(remaining).toHaveLength(0);
  });
});

// Sessions slide: activity pushes the idle deadline forward (throttled to one
// write an hour) up to an absolute ceiling, and the row stays the single
// enforcement point so revocation is still instant. The refresh itself lives
// in proxy.ts, the only place in Next 16 that may set cookies for an RSC
// navigation, so these drive the real proxy.
describe("sliding sessions", () => {
  const hour = 60 * 60 * 1000;
  const day = 24 * hour;

  async function sessionRow(token: string) {
    const [row] = await db
      .select()
      .from(sessions)
      .where(eq(sessions.tokenHash, hashSecret(token)));
    if (!row) {
      throw new Error("session row missing");
    }
    return row;
  }

  function ageSession(token: string, values: Partial<typeof sessions.$inferInsert>) {
    return db
      .update(sessions)
      .set(values)
      .where(eq(sessions.tokenHash, hashSecret(token)));
  }

  function visit(token: string | undefined, path = "/account") {
    return proxy(
      new NextRequest(new URL(path, baseUrl), {
        headers: {
          host: "localhost:3000",
          ...(token ? { cookie: `${sessionCookieName}=${token}` } : {}),
        },
      }),
    );
  }

  function maxAgeOf(response: Response) {
    const header = response.headers.get("set-cookie");
    if (!header?.includes(`${sessionCookieName}=`)) {
      return undefined;
    }
    const match = /max-age=(\d+)/i.exec(header);
    return match ? Number(match[1]) : undefined;
  }

  async function establishAgedSession() {
    const { accountId, email } = await signUpUser();
    const token = await establishSession(accountId, email);
    // Older than the throttle window, and with an idle deadline well short of
    // a full window so an extension is visible.
    await ageSession(token, {
      expiresAt: new Date(Date.now() + day),
      lastUsedAt: new Date(Date.now() - 2 * hour),
    });
    return { accountId, email, token };
  }

  it("stamps a new session with both deadlines", async () => {
    const { accountId, email } = await signUpUser();
    const token = await establishSession(accountId, email);
    const row = await sessionRow(token);

    expect(row.expiresAt.getTime() - Date.now()).toBeGreaterThan(
      sessionIdleMaxAgeSeconds * 1000 - 60_000,
    );
    expect(row.absoluteExpiresAt.getTime() - Date.now()).toBeGreaterThan(
      sessionAbsoluteMaxAgeSeconds * 1000 - 60_000,
    );
    expect(row.absoluteExpiresAt.getTime()).toBeGreaterThan(
      row.expiresAt.getTime(),
    );
  });

  it("extends the row and re-issues the cookie when a stale session is used", async () => {
    const { token } = await establishAgedSession();
    const before = await sessionRow(token);

    const response = await visit(token);

    expect(maxAgeOf(response)).toBe(sessionIdleMaxAgeSeconds);
    // The refreshed cookie carries the same token: rotating it would break
    // in-flight requests and the hub's open browser sockets.
    expect(response.headers.get("set-cookie")).toContain(
      `${sessionCookieName}=${token}`,
    );
    expect(response.headers.get("set-cookie")).toContain("HttpOnly");
    expect(response.headers.get("cache-control")).toBe("private, no-store");

    const after = await sessionRow(token);
    expect(after.expiresAt.getTime()).toBeGreaterThan(before.expiresAt.getTime());
    expect(after.expiresAt.getTime() - Date.now()).toBeGreaterThan(
      sessionIdleMaxAgeSeconds * 1000 - 60_000,
    );
    expect(after.lastUsedAt.getTime()).toBeGreaterThan(
      before.lastUsedAt.getTime(),
    );
    // Sliding never moves the ceiling.
    expect(after.absoluteExpiresAt.getTime()).toBe(
      before.absoluteExpiresAt.getTime(),
    );
    // And the session is still readable — the whole point of the exercise.
    expect(await readSession()).toMatchObject({ accountId: after.accountId });
  });

  it("skips the write inside the throttle window", async () => {
    const { accountId, email } = await signUpUser();
    const token = await establishSession(accountId, email);
    await ageSession(token, {
      // Used recently: well inside the once-an-hour refresh window.
      lastUsedAt: new Date(Date.now() - sessionRefreshIntervalSeconds * 500),
    });
    const before = await sessionRow(token);

    const response = await visit(token);

    expect(response.headers.get("set-cookie")).toBeNull();
    const after = await sessionRow(token);
    expect(after.expiresAt.getTime()).toBe(before.expiresAt.getTime());
    expect(after.lastUsedAt.getTime()).toBe(before.lastUsedAt.getTime());
  });

  it("rejects a session left idle past the idle window", async () => {
    const { accountId, email } = await signUpUser();
    const token = await establishSession(accountId, email);
    await ageSession(token, {
      expiresAt: new Date(Date.now() - 1000),
      lastUsedAt: new Date(Date.now() - sessionIdleMaxAgeSeconds * 1000),
    });

    expect(await readSession()).toBeUndefined();
    // And no amount of traffic brings it back.
    const response = await visit(token);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect((await sessionRow(token)).expiresAt.getTime()).toBeLessThan(
      Date.now(),
    );
  });

  it("rejects a session past the absolute cap however recently it was used", async () => {
    const { accountId, email } = await signUpUser();
    const token = await establishSession(accountId, email);
    await ageSession(token, {
      absoluteExpiresAt: new Date(Date.now() - 1000),
      // Idle deadline wide open, last used a moment ago: only the ceiling
      // ends this session.
      expiresAt: new Date(Date.now() + day),
      lastUsedAt: new Date(Date.now() - 2 * hour),
    });

    expect(await readSession()).toBeUndefined();
    const response = await visit(token);
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("shrinks the last window rather than sliding past the ceiling", async () => {
    const { token } = await establishAgedSession();
    await ageSession(token, {
      absoluteExpiresAt: new Date(Date.now() + hour),
    });

    const response = await visit(token);

    const maxAge = maxAgeOf(response);
    expect(maxAge).toBeGreaterThan(3_000);
    expect(maxAge).toBeLessThanOrEqual(3_600);
    const after = await sessionRow(token);
    expect(after.expiresAt.getTime()).toBe(after.absoluteExpiresAt.getTime());
  });

  it("lets revocation win immediately, refresh or not", async () => {
    const { token } = await establishAgedSession();
    await ageSession(token, { revokedAt: new Date() });

    expect(await readSession()).toBeUndefined();
    const response = await visit(token);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect((await sessionRow(token)).lastUsedAt.getTime()).toBeLessThan(
      Date.now() - hour,
    );
  });

  it("keeps its hands off the routes that mint and clear the cookie", async () => {
    const { token } = await establishAgedSession();
    const before = await sessionRow(token);

    for (const path of ["/api/auth/logout", "/logout", "/api/auth/login"]) {
      const response = await visit(token, path);
      expect(response.headers.get("set-cookie")).toBeNull();
    }

    const after = await sessionRow(token);
    expect(after.lastUsedAt.getTime()).toBe(before.lastUsedAt.getTime());
  });

  it("ignores requests without a session cookie, including device traffic", async () => {
    const response = await visit(undefined, "/api/frames/enroll");
    expect(response.headers.get("set-cookie")).toBeNull();
  });
});

describe("the login page with a live session", () => {
  // Where redirect() sends the visitor, or undefined when the page renders.
  // redirect() signals by throwing; the destination rides in the digest.
  async function loginDestination(params: Record<string, string> = {}) {
    try {
      await LoginPage({ searchParams: Promise.resolve(params) });
    } catch (error) {
      const digest = (error as { digest?: unknown }).digest;
      if (typeof digest === "string" && digest.startsWith("NEXT_REDIRECT;")) {
        return digest.split(";")[2];
      }
      throw error;
    }
    return undefined;
  }

  it("shows the form to a signed-out visitor", async () => {
    expect(await loginDestination()).toBeUndefined();
  });

  // Stale links and browsers that cached the old permanent redirect from the
  // cloud root land here with a perfectly good session.
  it("sends a signed-in visitor to the frames workspace", async () => {
    const user = await signUpUser();
    await establishSession(user.accountId, user.email);

    expect(await loginDestination()).toBe(`${baseUrl}/frames`);
  });

  it("honours a safe return_to and ignores a foreign one", async () => {
    const user = await signUpUser();
    await establishSession(user.accountId, user.email);

    expect(await loginDestination({ return_to: "/frames" })).toBe("/frames");
    expect(
      await loginDestination({ return_to: "https://evil.example/steal" }),
    ).toBe(`${baseUrl}/frames`);
  });

  // An error describes something about this session that the visitor has to
  // act on, so the page still renders rather than bouncing them onward.
  it("still renders when the query carries an error", async () => {
    const user = await signUpUser();
    await establishSession(user.accountId, user.email);

    expect(
      await loginDestination({ error: "verify_before_google_link" }),
    ).toBeUndefined();
  });

  // The query is attacker-craftable: a made-up code is not a reason to show a
  // signed-in visitor the sign-in form.
  it("sends a signed-in visitor onward when the error is not one it knows", async () => {
    const user = await signUpUser();
    await establishSession(user.accountId, user.email);

    expect(await loginDestination({ error: "session_expired_sign_in_again" })).toBe(
      `${baseUrl}/frames`,
    );
    expect(await loginDestination({ error: "constructor" })).toBe(
      `${baseUrl}/frames`,
    );
  });

  it("does not follow a revoked session's cookie", async () => {
    const user = await signUpUser();
    const token = await establishSession(user.accountId, user.email);
    await db
      .update(sessions)
      .set({ revokedAt: new Date() })
      .where(eq(sessions.tokenHash, hashSecret(token)));

    expect(await loginDestination()).toBeUndefined();
  });
});
