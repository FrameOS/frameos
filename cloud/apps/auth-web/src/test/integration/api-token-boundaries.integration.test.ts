// A personal API token stands in for the session cookie on ordinary routes.
// These tests pin the routes where it must NOT: the second-factor enrolment
// routes, self-serve account deletion, the superadmin API, and — for the
// enrolment routes — that even a cookie session needs a recent proof.
import { generateKeyPairSync } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { strToU8, zipSync } from "fflate";
import { NextRequest } from "next/server";
import {
  accountApiTokens,
  accountIdentities,
  accountTotp,
  accounts,
  createDb,
  frameCommands,
  frames,
  linkedClients,
  passwordProviderIssuer,
  sessions,
  storeScenes,
  storeSceneVersions,
} from "@frameos-cloud/db";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as createApiToken } from "../../../app/api/account/api-tokens/route";
import { POST as deleteAccount } from "../../../app/api/account/delete/route";
import { PUT as changePlan } from "../../../app/api/account/plan/route";
import { POST as withdrawFromPlan } from "../../../app/api/account/plan/withdrawal/route";
import { GET as exportAccount } from "../../../app/api/account/export/route";
import { PATCH as adminPatchUser } from "../../../app/api/admin/users/[accountId]/route";
import { GET as listApiTokens } from "../../../app/api/account/api-tokens/route";
import { GET as accountSettings } from "../../../app/api/settings/route";
import { POST as passkeyOptions } from "../../../app/api/account/two-factor/passkeys/options/route";
import {
  POST as beginTotp,
  DELETE as removeTotp,
} from "../../../app/api/account/two-factor/totp/route";
import { POST as confirmTotp } from "../../../app/api/account/two-factor/totp/confirm/route";
import { GET as adminUsers } from "../../../app/api/admin/users/route";
import { POST as mintClaimToken } from "../../../app/api/frames/claim-tokens/route";
import { POST as confirmFrame } from "../../../app/api/frames/[frameId]/confirm/route";
import { POST as enrollFrame } from "../../../app/api/frames/enroll/route";
import { GET as frameAsset } from "../../../app/api/frames/[frameId]/asset/route";
import { GET as frameAssets } from "../../../app/api/frames/[frameId]/assets/route";
import { GET as frameImage } from "../../../app/api/frames/[frameId]/image/route";
import { GET as getScenesJson } from "../../../app/api/store/scenes/[sceneId]/scenes.json/route";
import { totpCodeAtStep, totpStepFor } from "../../lib/two-factor";
import { POST as signup } from "../../../app/api/auth/signup/route";
import { resetRateLimitForTests } from "../../lib/rate-limit";
import { hashSecret } from "../../lib/secrets";
import { createSession, sessionCookieName } from "../../lib/session";

const cookieJar = vi.hoisted(() => new Map<string, string>());
const requestHeaders = vi.hoisted(() => new Map<string, string>());

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = cookieJar.get(name);
      return value === undefined ? undefined : { name, value };
    },
  }),
  headers: async () => new Headers(Object.fromEntries(requestHeaders)),
}));

// The security mails that "went out" (the real sender only logs without a
// Postmark token): which change, to whom, and the details line.
const securityMails = vi.hoisted(
  () => [] as { detail?: string | undefined; to: string; what: string }[],
);

vi.mock("../../lib/email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/email")>()),
  sendSecurityNotificationEmail: async (
    to: string,
    notification: { detail?: string | undefined; what: string },
  ) => {
    securityMails.push({ detail: notification.detail, to, what: notification.what });
  },
}));

const baseUrl = "http://localhost:3000";
const password = "a long enough password";
const db = createDb();
let userCounter = 0;

afterAll(async () => {
  await db.$client.end({ timeout: 5 });
});

beforeEach(async () => {
  resetRateLimitForTests();
  cookieJar.clear();
  requestHeaders.clear();
  securityMails.length = 0;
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

function request(
  path: string,
  body: Record<string, unknown> | undefined,
  method = "POST",
  headers: Record<string, string> = {},
) {
  return new NextRequest(new URL(path, baseUrl), {
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: {
      "content-type": "application/json",
      origin: baseUrl,
      ...headers,
    },
    method,
  });
}

async function signUpVerifiedUser() {
  userCounter += 1;
  const email = `token-tester-${userCounter}@example.com`;
  const response = await signup(
    request("/api/auth/signup", {
      email,
      name: `Token Tester ${userCounter}`,
      password,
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
  await db
    .update(accountIdentities)
    .set({ emailVerified: true })
    .where(eq(accountIdentities.accountId, account.id));
  return { accountId: account.id, email };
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

// Mint a full-access token with a fresh cookie session, then drop the cookie
// so the token is the only credential on later requests.
async function switchToApiToken(accountId: string, email: string) {
  await establishSession(accountId, email);
  const response = await createApiToken(
    request("/api/account/api-tokens", { name: "script" }),
  );
  expect(response.status).toBe(201);
  const { token } = (await response.json()) as { token: string };
  expect(token).toMatch(/^fc_api_/);
  cookieJar.clear();
  requestHeaders.set("authorization", `Bearer ${token}`);
  return token;
}

describe("what a personal API token may not do", () => {
  it("cannot download the account export with a read-only token", async () => {
    const { accountId, email } = await signUpVerifiedUser();
    await establishSession(accountId, email);
    const minted = await createApiToken(
      request("/api/account/api-tokens", { access: "read_only", name: "dash" }),
    );
    expect(minted.status).toBe(201);
    const { token } = (await minted.json()) as { token: string };
    expect(token).toMatch(/^fc_apiro_/);
    cookieJar.clear();
    requestHeaders.set("authorization", `Bearer ${token}`);

    const refused = await exportAccount();
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: "read_only_token" });
  });

  it("never puts service-setting values in the export", async () => {
    const { accountId, email } = await signUpVerifiedUser();
    await establishSession(accountId, email);
    await db.execute(
      sql`insert into account_settings (account_id, key, value) values (${accountId}, 'openAiApiKey', ${JSON.stringify("sk-proj-0123456789abcdef")}::jsonb)`,
    );
    const response = await exportAccount();
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).not.toContain("sk-proj-0123456789abcdef");
    const parsed = JSON.parse(body) as { settings: { key: string; value: unknown }[] };
    expect(parsed.settings).toEqual([
      expect.objectContaining({ key: "openAiApiKey", value: "••••cdef" }),
    ]);
  });

  it("cannot enrol an authenticator or a passkey", async () => {
    const { accountId, email } = await signUpVerifiedUser();
    const token = await switchToApiToken(accountId, email);
    const bearer = { authorization: `Bearer ${token}` };

    const totp = await beginTotp(
      request("/api/account/two-factor/totp", {}, "POST", bearer),
    );
    expect(totp.status).toBe(403);
    expect((await totp.json()).error).toBe("api_token_not_allowed");

    const passkey = await passkeyOptions(
      request("/api/account/two-factor/passkeys/options", {}, "POST", bearer),
    );
    expect(passkey.status).toBe(403);
    expect((await passkey.json()).error).toBe("api_token_not_allowed");
  });

  it("cannot change the account's plan", async () => {
    const { accountId, email } = await signUpVerifiedUser();
    const token = await switchToApiToken(accountId, email);
    const response = await changePlan(
      request("/api/account/plan", { plan: "free" }, "PUT", {
        authorization: `Bearer ${token}`,
      }),
    );
    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe("api_token_not_allowed");
  });

  it("cannot withdraw from the plan's contract", async () => {
    const { accountId, email } = await signUpVerifiedUser();
    const token = await switchToApiToken(accountId, email);
    const response = await withdrawFromPlan(
      request("/api/account/plan/withdrawal", { name: "Token Tester" }, "POST", {
        authorization: `Bearer ${token}`,
      }),
    );
    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe("api_token_not_allowed");
  });

  it("cannot delete the account", async () => {
    const { accountId, email } = await signUpVerifiedUser();
    const token = await switchToApiToken(accountId, email);
    const response = await deleteAccount(
      request(
        "/api/account/delete",
        { confirmEmail: email, password: "a long enough password" },
        "POST",
        { authorization: `Bearer ${token}` },
      ),
    );
    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe("api_token_not_allowed");
    const [account] = await db
      .select({ id: accounts.id })
      .from(accounts)
      .where(eq(accounts.id, accountId));
    expect(account).toBeDefined();
  });

  it("cannot reach the superadmin API even when its owner is a superadmin", async () => {
    const { accountId, email } = await signUpVerifiedUser();
    await db
      .update(accounts)
      .set({ isSuperadmin: true })
      .where(eq(accounts.id, accountId));

    await establishSession(accountId, email);
    const withCookie = await adminUsers(
      request("/api/admin/users", undefined, "GET"),
    );
    expect(withCookie.status).toBe(200);

    const token = await switchToApiToken(accountId, email);
    const withToken = await adminUsers(
      request("/api/admin/users", undefined, "GET", {
        authorization: `Bearer ${token}`,
      }),
    );
    expect(withToken.status).toBe(403);
    expect((await withToken.json()).error).toBe("forbidden");
  });
});

describe("a claim token minted with an API token", () => {
  // A single-use code a person mints in the browser enrolls its frame active,
  // and an active frame pulls the account's service keys. A script's token
  // minting one must not get that: its frame waits for the owner's click.
  const hardware = { height: 480, platform: "pi-zero2w", width: 800 };
  const publicKey = () => generateKeyPairSync("ed25519")
    .publicKey.export({ format: "der", type: "spki" })
    .subarray(-32)
    .toString("base64");

  it("enrolls its frame as pending, and cannot confirm it", async () => {
    const { accountId, email } = await signUpVerifiedUser();
    const token = await switchToApiToken(accountId, email);
    const bearer = { authorization: `Bearer ${token}` };

    const minted = await mintClaimToken(
      request("/api/frames/claim-tokens", { name: "Script frame" }, "POST", bearer),
    );
    expect(minted.status).toBe(200);
    const mintedBody = (await minted.json()) as {
      claim_token: string;
      max_uses: number;
      needs_confirmation?: boolean;
    };
    expect(mintedBody.max_uses).toBe(1);
    expect(mintedBody.needs_confirmation).toBe(true);

    const enrolled = await enrollFrame(
      request("/api/frames/enroll", {
        claim_token: mintedBody.claim_token,
        frameos_version: "2026.8.1",
        hardware,
        public_key: publicKey(),
      }),
    );
    expect(enrolled.status).toBe(200);
    const frame = (await enrolled.json()) as { frame_id: string; status: string };
    expect(frame.status).toBe("pending");

    const confirmed = await confirmFrame(
      request(`/api/frames/${frame.frame_id}/confirm`, {}, "POST", bearer),
      { params: Promise.resolve({ frameId: frame.frame_id }) },
    );
    expect(confirmed.status).toBe(403);
    expect((await confirmed.json()).error).toBe("api_token_not_allowed");
    const [row] = await db
      .select({ status: frames.status })
      .from(frames)
      .where(eq(frames.id, frame.frame_id));
    expect(row?.status).toBe("pending");
  });

  it("still enrolls active when a person minted it in the browser", async () => {
    const { accountId, email } = await signUpVerifiedUser();
    await establishSession(accountId, email);
    const minted = await mintClaimToken(
      request("/api/frames/claim-tokens", { name: "My frame" }),
    );
    expect(minted.status).toBe(200);
    const mintedBody = (await minted.json()) as {
      claim_token: string;
      needs_confirmation?: boolean;
    };
    expect(mintedBody.needs_confirmation).toBeUndefined();
    const enrolled = await enrollFrame(
      request("/api/frames/enroll", {
        claim_token: mintedBody.claim_token,
        frameos_version: "2026.8.1",
        hardware,
        public_key: publicKey(),
      }),
    );
    expect(enrolled.status).toBe(200);
    expect(((await enrolled.json()) as { status: string }).status).toBe("active");
  });

  it("cannot mint a code that re-keys an existing frame", async () => {
    const { accountId, email } = await signUpVerifiedUser();
    await establishSession(accountId, email);
    const minted = await mintClaimToken(
      request("/api/frames/claim-tokens", { name: "My frame" }),
    );
    const { claim_token: claimToken } = (await minted.json()) as { claim_token: string };
    const enrolled = await enrollFrame(
      request("/api/frames/enroll", {
        claim_token: claimToken,
        frameos_version: "2026.8.1",
        hardware,
        public_key: publicKey(),
      }),
    );
    const { frame_id: frameId } = (await enrolled.json()) as { frame_id: string };

    const token = await switchToApiToken(accountId, email);
    const refused = await mintClaimToken(
      request("/api/frames/claim-tokens", { frame_id: frameId }, "POST", {
        authorization: `Bearer ${token}`,
      }),
    );
    expect(refused.status).toBe(403);
    expect((await refused.json()).error).toBe("api_token_not_allowed");
  });
});

describe("a superadmin's API token is no moderator", () => {
  // A moderator opens somebody else's pulled scene from the browser; a
  // script holding the moderator's token does not (store-auth.ts).
  it("reads a pulled scene of another account only with the cookie", async () => {
    const owner = await signUpVerifiedUser();
    const zip = zipSync({
      "scene/scenes.json": strToU8(JSON.stringify([{ id: "s", nodes: [] }])),
      "scene/template.json": strToU8(JSON.stringify({ name: "Gone", scenes: "./scenes.json" })),
    });
    const [scene] = await db
      .insert(storeScenes)
      .values({
        accountId: owner.accountId,
        latestVersion: 1,
        name: "Gone",
        slug: `gone-${owner.accountId.slice(0, 8)}`,
        status: "pulled",
        visibility: "public",
      })
      .returning();
    await db.insert(storeSceneVersions).values({
      content: Buffer.from(zip),
      contentType: "application/zip",
      riskFlags: [],
      sceneId: scene!.id,
      sha256: `sha-${scene!.id}`,
      sizeBytes: zip.length,
      version: 1,
    });

    const admin = await signUpVerifiedUser();
    await db.update(accounts).set({ isSuperadmin: true }).where(eq(accounts.id, admin.accountId));
    const read = () =>
      getScenesJson(request(`/api/store/scenes/${scene!.id}/scenes.json`, undefined, "GET"), {
        params: Promise.resolve({ sceneId: scene!.id }),
      });

    await establishSession(admin.accountId, admin.email);
    expect((await read()).status).toBe(200);

    await switchToApiToken(admin.accountId, admin.email);
    expect((await read()).status).toBe(410);
  });
});

describe("a read-only token may look but not ask the device", () => {
  // Several GETs queue a device command on a cache miss (asset bytes, the
  // asset listing, the current image). A read-only token gets what the hub
  // already caches and never puts work on the frame's queue.
  async function frameFor(accountId: string) {
    const [client] = await db
      .insert(linkedClients)
      .values({
        accountId,
        clientKind: "frame",
        providerClientMetadata: { requestedScopes: ["frame:managed"] },
        publicDisplayName: "Token frame",
        tokenReference: hashSecret(`fc_link_token_${accountId}`),
      })
      .returning();
    const [frame] = await db
      .insert(frames)
      .values({
        accountId,
        connected: true,
        linkedClientId: client!.id,
        name: "Token frame",
        publicKey: Buffer.alloc(32, 7).toString("base64"),
        status: "active",
      })
      .returning();
    return frame!;
  }
  const params = (frameId: string) => ({ params: Promise.resolve({ frameId }) });
  const queued = async (frameId: string) =>
    (
      await db
        .select({ type: frameCommands.type })
        .from(frameCommands)
        .where(eq(frameCommands.frameId, frameId))
    ).map((row) => row.type);

  it("never queues a device command from a GET", async () => {
    const { accountId, email } = await signUpVerifiedUser();
    const frame = await frameFor(accountId);
    await establishSession(accountId, email);
    const minted = await createApiToken(
      request("/api/account/api-tokens", { access: "read_only", name: "dash" }),
    );
    const { token } = (await minted.json()) as { token: string };
    cookieJar.clear();
    requestHeaders.set("authorization", `Bearer ${token}`);

    const asset = await frameAsset(
      request(`/api/frames/${frame.id}/asset?path=photos/cat.jpg`, undefined, "GET"),
      params(frame.id),
    );
    expect(asset.status).toBe(403);
    expect(await asset.json()).toMatchObject({ error: "read_only_token" });
    const image = await frameImage(
      request(`/api/frames/${frame.id}/image?t=${Date.now()}`, undefined, "GET"),
      params(frame.id),
    );
    expect(image.status).toBe(403);
    const listing = await frameAssets(
      request(`/api/frames/${frame.id}/assets?refresh=1`, undefined, "GET"),
      params(frame.id),
    );
    expect(listing.status).toBe(200);
    expect(await listing.json()).toEqual({
      assets: [],
      storage: "assets",
      storages: [{ id: "assets", name: "Internal storage" }],
    });
    expect(await queued(frame.id)).toEqual([]);

    // A full token asks the device like the browser would.
    await switchToApiToken(accountId, email);
    const refreshed = await frameAssets(
      request(`/api/frames/${frame.id}/assets?refresh=1`, undefined, "GET"),
      params(frame.id),
    );
    expect(refreshed.status).toBe(200);
    expect(await queued(frame.id)).toEqual(["assets_list"]);
  });
});

describe("a job token is not a person", () => {
  it("opens no ordinary route, not even a read", async () => {
    const { accountId } = await signUpVerifiedUser();
    const token = `fc_apijob_${"k".repeat(43)}`;
    await db.insert(accountApiTokens).values({
      access: "billing_nightly",
      accountId,
      name: "nightly accounting job",
      tokenHash: hashSecret(token),
      tokenHint: token.slice(0, 14),
    });
    requestHeaders.set("authorization", `Bearer ${token}`);
    const settings = await accountSettings(
      request("/api/settings", undefined, "GET", { authorization: `Bearer ${token}` }),
    );
    expect(settings.status).toBe(401);
    const tokens = await listApiTokens(
      request("/api/account/api-tokens", undefined, "GET", {
        authorization: `Bearer ${token}`,
      }),
    );
    expect(tokens.status).toBe(401);
  });
});

describe("enrolling a second factor revokes every API token", () => {
  // A token never answers a second factor, so one minted before 2FA was on
  // would keep bypassing it for as long as it lived.
  it("kills the tokens minted before an authenticator was confirmed", async () => {
    const { accountId, email } = await signUpVerifiedUser();
    await establishSession(accountId, email);
    const minted = await createApiToken(
      request("/api/account/api-tokens", { name: "script" }),
    );
    expect(minted.status).toBe(201);
    const { token } = (await minted.json()) as { token: string };

    const start = await beginTotp(
      request("/api/account/two-factor/totp", { password }),
    );
    expect(start.status).toBe(200);
    const { secret } = (await start.json()) as { secret: string };
    const confirm = await confirmTotp(
      request("/api/account/two-factor/totp/confirm", {
        code: totpCodeAtStep(secret, totpStepFor()),
      }),
    );
    expect(confirm.status).toBe(200);
    expect(await confirm.json()).toMatchObject({ api_tokens_revoked: 1, ok: true });

    // The token is dead: the row is revoked and the bearer no longer resolves.
    const [row] = await db
      .select({ revokedAt: accountApiTokens.revokedAt })
      .from(accountApiTokens)
      .where(eq(accountApiTokens.accountId, accountId));
    expect(row?.revokedAt).not.toBeNull();
    cookieJar.clear();
    const asToken = await listApiTokens(
      request("/api/account/api-tokens", undefined, "GET", {
        authorization: `Bearer ${token}`,
      }),
    );
    expect(asToken.status).toBe(401);
  });
});

describe("turning two-factor on signs the other browsers out", () => {
  // A session that signed in before the account had a second factor never
  // answered one; it must not keep walking past the factor just enrolled.
  it("revokes every other session when the first factor is confirmed", async () => {
    const { accountId, email } = await signUpVerifiedUser();
    const elsewhere = await createSession(db, {
      accountId,
      email,
      providerIssuer: passwordProviderIssuer,
      providerSubject: email,
    });
    const current = await establishSession(accountId, email);

    const start = await beginTotp(
      request("/api/account/two-factor/totp", { password }),
    );
    const { secret } = (await start.json()) as { secret: string };
    const confirm = await confirmTotp(
      request("/api/account/two-factor/totp/confirm", {
        code: totpCodeAtStep(secret, totpStepFor()),
      }),
    );
    expect(confirm.status).toBe(200);
    expect(await confirm.json()).toMatchObject({ ok: true, sessions_revoked: 1 });

    const rows = await db
      .select({ revokedAt: sessions.revokedAt, tokenHash: sessions.tokenHash })
      .from(sessions)
      .where(eq(sessions.accountId, accountId));
    const byHash = new Map(rows.map((row) => [row.tokenHash, row.revokedAt]));
    expect(byHash.get(hashSecret(elsewhere))).not.toBeNull();
    expect(byHash.get(hashSecret(current))).toBeNull();
  });
});

describe("minting an API token tells the owner", () => {
  it("sends the security mail with the token's name and access", async () => {
    const { accountId, email } = await signUpVerifiedUser();
    await establishSession(accountId, email);
    const minted = await createApiToken(
      request("/api/account/api-tokens", { access: "read_only", name: "dash" }),
    );
    expect(minted.status).toBe(201);
    expect(securityMails).toHaveLength(1);
    expect(securityMails[0]).toMatchObject({ to: email, what: "api_token_created" });
    expect(securityMails[0]?.detail).toContain('"dash"');
    expect(securityMails[0]?.detail).toContain("read-only");
    // The secret itself never rides the mail.
    const { token } = (await minted.json()) as { token: string };
    expect(securityMails[0]?.detail).not.toContain(token);
  });
});

describe("on an account with two-factor, the password alone weakens nothing", () => {
  // The password is the one credential a phishing page or a reused secret
  // hands over. With a second factor on, a session that has not passed sudo
  // mode (the second factor) recently cannot use it to remove that factor or
  // delete the account.
  async function userWithTotp() {
    const { accountId, email } = await signUpVerifiedUser();
    const sessionToken = await establishSession(accountId, email);
    const start = await beginTotp(
      request("/api/account/two-factor/totp", { password }),
    );
    const { secret } = (await start.json()) as { secret: string };
    const confirm = await confirmTotp(
      request("/api/account/two-factor/totp/confirm", {
        code: totpCodeAtStep(secret, totpStepFor()),
      }),
    );
    expect(confirm.status).toBe(200);
    return { accountId, email, sessionToken };
  }

  async function ageSession(sessionToken: string) {
    await db
      .update(sessions)
      .set({ authenticatedAt: new Date(Date.now() - 60 * 60 * 1000) })
      .where(eq(sessions.tokenHash, hashSecret(sessionToken)));
  }

  it("does not remove the authenticator from a stale session", async () => {
    const { accountId, sessionToken } = await userWithTotp();
    await ageSession(sessionToken);

    const refused = await removeTotp(
      request("/api/account/two-factor/totp", { password }, "DELETE"),
    );
    expect(refused.status).toBe(403);
    const payload = (await refused.json()) as {
      error: string;
      reauth?: { methods?: { code?: boolean; password?: boolean } };
    };
    expect(payload.error).toBe("reauth_required");
    // Sudo mode on a two-factor account is the second factor, not the password.
    expect(payload.reauth?.methods).toMatchObject({ code: true, password: false });
    const [row] = await db
      .select({ confirmedAt: accountTotp.confirmedAt })
      .from(accountTotp)
      .where(eq(accountTotp.accountId, accountId));
    expect(row?.confirmedAt).not.toBeNull();
    expect(row).toBeDefined();
  });

  it("does not delete the account from a stale session", async () => {
    const { accountId, sessionToken } = await userWithTotp();
    await ageSession(sessionToken);

    const refused = await deleteAccount(
      request("/api/account/delete", { password }),
    );
    expect(refused.status).toBe(403);
    expect((await refused.json()).error).toBe("reauth_required");
    const [row] = await db
      .select({ id: accounts.id })
      .from(accounts)
      .where(eq(accounts.id, accountId));
    expect(row?.id).toBe(accountId);
  });

  it("still deletes an account without two-factor on the password alone", async () => {
    const { accountId, email } = await signUpVerifiedUser();
    const sessionToken = await establishSession(accountId, email);
    await ageSession(sessionToken);

    const deleted = await deleteAccount(
      request("/api/account/delete", { password }),
    );
    expect(deleted.status).toBe(200);
  });
});

describe("removing a second factor revokes every API token", () => {
  // Symmetric with enrolment: a token does not outlive the second-factor
  // setup it was minted under.
  it("kills the tokens minted while the authenticator was on", async () => {
    const { accountId, email } = await signUpVerifiedUser();
    await establishSession(accountId, email);
    const start = await beginTotp(
      request("/api/account/two-factor/totp", { password }),
    );
    const { secret } = (await start.json()) as { secret: string };
    const confirm = await confirmTotp(
      request("/api/account/two-factor/totp/confirm", {
        code: totpCodeAtStep(secret, totpStepFor()),
      }),
    );
    expect(confirm.status).toBe(200);

    const minted = await createApiToken(
      request("/api/account/api-tokens", { name: "script" }),
    );
    expect(minted.status).toBe(201);
    const { token } = (await minted.json()) as { token: string };

    const removed = await removeTotp(
      request("/api/account/two-factor/totp", { password }, "DELETE"),
    );
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({
      api_tokens_revoked: 1,
      ok: true,
      two_factor_enabled: false,
    });

    cookieJar.clear();
    const asToken = await listApiTokens(
      request("/api/account/api-tokens", undefined, "GET", {
        authorization: `Bearer ${token}`,
      }),
    );
    expect(asToken.status).toBe(401);
  });
});

describe("superadmin mutations need a recent proof of credentials", () => {
  it("sends a superadmin cookie through reauth before a mutation", async () => {
    const admin = await signUpVerifiedUser();
    const target = await signUpVerifiedUser();
    await db
      .update(accounts)
      .set({ isSuperadmin: true })
      .where(eq(accounts.id, admin.accountId));
    const sessionToken = await establishSession(admin.accountId, admin.email);

    const fresh = await adminPatchUser(
      request(`/api/admin/users/${target.accountId}`, { is_superadmin: true }, "PATCH"),
      { params: Promise.resolve({ accountId: target.accountId }) },
    );
    expect(fresh.status).toBe(200);
    // A garbage id is a 404, never a database error.
    const garbage = await adminPatchUser(
      request(`/api/admin/users/not-a-uuid`, { is_superadmin: true }, "PATCH"),
      { params: Promise.resolve({ accountId: "not-a-uuid" }) },
    );
    expect(garbage.status).toBe(404);

    await db
      .update(sessions)
      .set({ authenticatedAt: new Date(Date.now() - 60 * 60 * 1000) })
      .where(eq(sessions.tokenHash, hashSecret(sessionToken)));
    const stale = await adminPatchUser(
      request(`/api/admin/users/${target.accountId}`, { is_superadmin: false }, "PATCH"),
      { params: Promise.resolve({ accountId: target.accountId }) },
    );
    expect(stale.status).toBe(403);
    expect(await stale.json()).toMatchObject({
      error: "reauth_required",
      reauth: { path: "/login/reauth" },
    });
    const [row] = await db
      .select({ isSuperadmin: accounts.isSuperadmin })
      .from(accounts)
      .where(eq(accounts.id, target.accountId));
    expect(row?.isSuperadmin).toBe(true);
  });
});

describe("second-factor enrolment needs a recent proof of credentials", () => {
  it("refuses a cookie session that proved itself too long ago", async () => {
    const { accountId, email } = await signUpVerifiedUser();
    const sessionToken = await establishSession(accountId, email);

    const fresh = await beginTotp(request("/api/account/two-factor/totp", { password }));
    expect(fresh.status).toBe(200);

    await db
      .update(sessions)
      .set({ authenticatedAt: new Date(Date.now() - 60 * 60 * 1000) })
      .where(eq(sessions.tokenHash, hashSecret(sessionToken)));

    const stale = await beginTotp(request("/api/account/two-factor/totp", { password }));
    expect(stale.status).toBe(403);
    const payload = (await stale.json()) as {
      error: string;
      reauth?: { path?: string };
    };
    expect(payload.error).toBe("reauth_required");
    expect(payload.reauth?.path).toBe("/login/reauth");
  });
});
