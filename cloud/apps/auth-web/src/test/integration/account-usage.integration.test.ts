// Per-account storage (src/lib/usage.ts), one number: photos, private scenes
// and backups refuse over it, public scenes are free, frame logs cull their
// oldest lines instead. Sizes are seeded via the size_bytes columns — the
// same numbers the accounting sums — so no test ships hundreds of megabytes.
import { generateKeyPairSync } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import {
  accountSettings,
  clientBackups,
  createDb,
  frameLogs,
  frames,
  linkedClients,
  photoEntries,
  storeScenes,
  storeSceneVersions,
  upsertAccountFromIdentity,
} from "@frameos-cloud/db";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as getGrants } from "../../../app/api/backends/grants/route";
import { POST as saveBackup } from "../../../app/api/backends/backups/route";
import { GET as getPlan } from "../../../app/api/account/plan/route";
import { POST as createScene } from "../../../app/api/account/scenes/route";
import { POST as authorizeDevice } from "../../../app/api/device/authorize/route";
import { POST as pollDevice } from "../../../app/api/device/poll/route";
import { POST as startDevice } from "../../../app/api/device/start/route";
import { storeFrameLogs } from "../../lib/frames";
import { resetRateLimitForTests } from "../../lib/rate-limit";
import { hashSecret } from "../../lib/secrets";
import { createSession, sessionCookieName } from "../../lib/session";
import {
  billingSettingKeys,
  checkDailyCapRespected,
  checkSharedMonthlyCapRespected,
  recordAiUsage,
  writeBillingSetting,
} from "@frameos-cloud/ledger";
import { resolveAiAccess } from "../../lib/ai/api-key";
import { sealedBackupBase64 } from "./sealed-backup";
import type { PlanCatalog } from "../../lib/plan-catalog";
import {
  accountUsage,
  frameLogBudget,
  maxStorageBytesPerAccount,
  storageRoomForAccount,
} from "../../lib/usage";

const cookieJar = vi.hoisted(() => new Map<string, string>());

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = cookieJar.get(name);
      return value === undefined ? undefined : { name, value };
    },
  }),
  headers: async () => new Headers(),
}));

const baseUrl = "http://localhost:3000";
const issuer = "https://accounts.google.com";
const db = createDb();
let userCounter = 0;

afterAll(async () => {
  await db.$client.end({ timeout: 5 });
});

beforeEach(async () => {
  resetRateLimitForTests();
  cookieJar.clear();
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

function postJson(
  path: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  return new NextRequest(new URL(path, baseUrl), {
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", origin: baseUrl, ...headers },
    method: "POST",
  });
}

async function readJson(response: Response) {
  return (await response.json()) as Record<string, unknown>;
}

async function signIn() {
  userCounter += 1;
  const providerSubject = `usage-user-${userCounter}`;
  const { accountId } = await upsertAccountFromIdentity(db, {
    displayName: `Usage Tester ${userCounter}`,
    email: `usage-${userCounter}@example.com`,
    emailVerified: true,
    providerIssuer: issuer,
    providerKey: "google",
    providerSubject,
  });
  const token = await createSession(db, {
    accountId,
    providerIssuer: issuer,
    providerSubject,
  });
  cookieJar.set(sessionCookieName, token);
  return accountId;
}

async function seedScene(
  accountId: string,
  visibility: "private" | "public",
  sizeBytes: number,
) {
  const [scene] = await db
    .insert(storeScenes)
    .values({
      accountId,
      latestVersion: 1,
      name: `Seeded ${visibility} ${userCounter}-${sizeBytes}`,
      slug: `seeded-${visibility}-${userCounter}-${sizeBytes}`,
      status: "active",
      visibility,
    })
    .returning();
  // Bytes are billed per distinct digest, so each seeded version needs a
  // digest of its own — two scenes with the same zip really would share.
  await db.insert(storeSceneVersions).values({
    content: Buffer.from("tiny"),
    contentType: "application/zip",
    sceneId: scene!.id,
    sha256: `seeded-${scene!.id}`,
    sizeBytes,
    version: 1,
  });
  return scene!;
}

function rawPublicKeyBase64() {
  const { publicKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  return Buffer.from(spki.subarray(spki.length - 32)).toString("base64");
}

async function seedFrame(accountId: string, suffix = "") {
  const [client] = await db
    .insert(linkedClients)
    .values({
      accountId,
      clientKind: "frame",
      providerClientMetadata: { requestedScopes: ["frame:managed"] },
      publicDisplayName: "Usage frame",
      tokenReference: hashSecret(`fc_link_usage_${accountId}${suffix}`),
    })
    .returning();
  const [frame] = await db
    .insert(frames)
    .values({
      accountId,
      linkedClientId: client!.id,
      name: "Usage frame",
      publicKey: rawPublicKeyBase64(),
      status: "active",
    })
    .returning();
  return frame!;
}

async function linkBackend() {
  const startResponse = await startDevice(
    postJson("/api/device/start", {
      local_origin: "http://10.2.2.2:8989",
      public_display_name: "Usage Backend",
      scopes: ["backend:link", "backup:frames"],
    }),
  );
  const startPayload = await readJson(startResponse);
  const accountId = await signIn();
  const authorizeResponse = await authorizeDevice(
    postJson("/api/device/authorize", { user_code: startPayload.user_code }),
  );
  expect(authorizeResponse.status).toBe(200);
  const pollResponse = await pollDevice(
    postJson("/api/device/poll", { device_code: startPayload.device_code }),
  );
  expect(pollResponse.status).toBe(200);
  const { access_token: accessToken } = await readJson(pollResponse);
  return { accessToken: accessToken as string, accountId };
}

// The daily cap (cloud/docs/accounting-todo.md §5.3) refuses AT the cap; the
// overdraft is how far a turn already running may overshoot, not extra
// headroom for the next one. The gate used to refuse at cap + overdraft,
// which made the real cap $11 and every honest overshoot a nightly alert
// (§9.2 item 3).
describe("the daily AI cap", () => {
  const env = {
    FRAMEOS_AI_CHAT_ANTHROPIC_API_KEY: "sk-ant-shared",
    FRAMEOS_AI_CHAT_OPENAI_API_KEY: "sk-shared",
    FRAMEOS_AI_SHARED_KEY_ACCESS: "all",
  };
  // A daily line alone, where the month is not what the test is about.
  const noMonth = () => writeBillingSetting(db, billingSettingKeys.sharedKeyMonthlyCapMicros, "0");
  const turn = (accountId: string, n: number) =>
    recordAiUsage(db, {
      accountId,
      credentialSource: "shared",
      model: "gpt-5.6-terra",
      surface: "scene_chat",
      turnId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
      // 442,400 of provider cost; 575,120 at the 30% fallback margin the
      // tests' empty plan table leaves in force.
      usage: { cachedInputTokens: 12_000, inputTokens: 52_000, outputTokens: 30_000 },
    });

  it("lets a turn start under the cap and refuses at it", async () => {
    const accountId = await signIn();
    await noMonth();
    await writeBillingSetting(db, billingSettingKeys.sharedKeyDailyCapMicros, "10000000");
    // 17 turns: 9,777,040, under the cap, with the budget the runner keeps
    // checking against handed back.
    for (let n = 1; n <= 17; n += 1) {
      await turn(accountId, n);
    }
    const under = await resolveAiAccess(db, accountId, { env, surface: "scene_chat" });
    expect(under.ok).toBe(true);
    if (under.ok) {
      expect(under.budget).toMatchObject({
        capMicros: 10_000_000n,
        overdraftMicros: 250_000n,
        spentMicros: 9_777_040n,
        window: "day",
      });
    }

    // One more: 10,352,160 — past the cap but inside cap + overdraft, which
    // the old gate would still have let through.
    await turn(accountId, 18);
    const over = await resolveAiAccess(db, accountId, { env, surface: "scene_chat" });
    expect(over.ok).toBe(false);
    if (!over.ok) {
      expect(over.refusal).toMatchObject({
        capMicros: "10000000",
        reason: "daily_cap_reached",
        spentMicros: "10352160",
      });
    }
    // An absorbed surface is never refused by the cap.
    const absorbed = await resolveAiAccess(db, accountId, { env, surface: "scene_convert" });
    expect(absorbed.ok).toBe(true);
  });

  // §9.3: the shared key is the operator's free tier, and its usage is our
  // money. It gets its own cap, and the refusal says whose allowance ran
  // out rather than showing a dollar limit on a bill the account does not
  // owe.
  it("caps the shared key on its own allowance, and says so", async () => {
    const accountId = await signIn();
    await turn(accountId, 1);
    // $1 a day until an operator says otherwise.
    const under = await resolveAiAccess(db, accountId, { env, surface: "scene_chat" });
    expect(under.ok).toBe(true);
    if (under.ok) {
      expect(under.budget).toMatchObject({ capMicros: 1_000_000n, window: "day" });
    }
    for (let n = 2; n <= 3; n += 1) {
      await turn(accountId, n); // 1,725,360 in all
    }

    // A $1.50 shared allowance: the same three turns are over it, while
    // the $10 billable cap is untouched.
    await writeBillingSetting(db, billingSettingKeys.sharedKeyDailyCapMicros, "1500000");
    const over = await resolveAiAccess(db, accountId, { env, surface: "scene_chat" });
    expect(over.ok).toBe(false);
    if (!over.ok) {
      expect(over.refusal).toMatchObject({
        allowance: "shared",
        capMicros: "1500000",
        reason: "daily_cap_reached",
        spentMicros: "1725360",
      });
      expect(over.refusal.detail).toContain("free AI allowance");
      expect(over.refusal.detail).not.toContain("daily AI limit");
    }
    // The usage payload names the cap the gate just applied, not the
    // billable one it used to show every account.
    expect((await accountUsage(db, accountId, { env })).ai).toMatchObject({
      daily_cap_allowance: "shared",
      daily_cap_micros: "1500000",
      monthly_cap_micros: "5000000",
      today_micros: "1725360",
    });
    expect((await accountUsage(db, accountId, { env: {} })).ai).toMatchObject({
      daily_cap_allowance: "billable",
      daily_cap_micros: "10000000",
      monthly_cap_micros: "0",
    });
    // The nightly check judges a shared-key day against the shared ceiling.
    const violations = await checkDailyCapRespected(db, {
      dailyCapMicros: 10_000_000n,
      overdraftMicros: 0n,
      sharedKeyDailyCapMicros: 1_500_000n,
    });
    expect(violations).toHaveLength(1);
    expect(violations[0]?.detail).toContain("past the 1500000 ceiling");
    expect(
      await checkDailyCapRespected(db, { dailyCapMicros: 10_000_000n, overdraftMicros: 0n }),
    ).toEqual([]);
  });

  it("holds a month's allowance over a fresh day's", async () => {
    const accountId = await signIn();
    // The 10th and the 20th, so neither day nor month depends on today.
    const spentOn = new Date("2026-11-10T12:00:00.000Z");
    const now = new Date("2026-11-20T12:00:00.000Z");
    for (let n = 1; n <= 9; n += 1) {
      await turn(accountId, n); // 5,176,080
    }
    await db.execute(sql`update ai_usage_records set occurred_at = ${spentOn.toISOString()}::timestamptz`);
    vi.useFakeTimers({ now, toFake: ["Date"] });
    try {
      const refused = await resolveAiAccess(db, accountId, { env, surface: "scene_chat" });
      expect(refused).toMatchObject({
        ok: false,
        refusal: {
          capMicros: "5000000",
          model: null,
          reason: "monthly_cap_reached",
          resetAt: "2026-12-01T00:00:00.000Z",
          spentMicros: "5176080",
        },
      });
      // A new month starts from nothing.
      vi.setSystemTime(new Date("2026-12-01T00:00:01.000Z"));
      expect((await resolveAiAccess(db, accountId, { env, surface: "scene_chat" })).ok).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    const check = (sharedKeyMonthlyCapMicros: bigint, at = now) =>
      checkSharedMonthlyCapRespected(db, { now: at, sharedKeyMonthlyCapMicros, sharedKeyOverdraftMicros: 0n });
    expect(await check(5_000_000n)).toHaveLength(1);
    expect(await check(6_000_000n)).toEqual([]);
    expect(await check(0n)).toEqual([]);
    // The night of the 1st still judges the month that ended; the next does not.
    expect(await check(5_000_000n, new Date("2026-12-01T03:00:00.000Z"))).toHaveLength(1);
    expect(await check(5_000_000n, new Date("2026-12-02T03:00:00.000Z"))).toEqual([]);
  });

  it("stops one model at its own limit and leaves the others", async () => {
    const accountId = await signIn();
    const pick = (chatModel: string) =>
      db
        .insert(accountSettings)
        .values({ accountId, key: "openAI", value: { chatModel } })
        .onConflictDoUpdate({
          set: { value: { chatModel } },
          target: [accountSettings.accountId, accountSettings.key],
        });
    await writeBillingSetting(db, billingSettingKeys.sharedKeyModelCaps, {
      "claude-opus-5-6": { daily_micros: "100000", monthly_micros: "0" },
    });
    await recordAiUsage(db, {
      accountId,
      credentialSource: "shared",
      model: "claude-opus-5-6",
      surface: "scene_chat",
      turnId: "00000000-0000-4000-8000-0000000000c1",
      // $0.04 in, $0.10 out; $0.182 with the 30% fallback margin.
      usage: { cachedInputTokens: 0, inputTokens: 10_000, outputTokens: 5_000 },
    });
    await pick("claude-opus-5-6");
    expect(await resolveAiAccess(db, accountId, { env, surface: "scene_chat" })).toMatchObject({
      ok: false,
      refusal: { model: "claude-opus-5-6", reason: "daily_cap_reached", spentMicros: "182000" },
    });
    await pick("claude-sonnet-5-6");
    expect(await resolveAiAccess(db, accountId, { env, surface: "scene_chat" })).toMatchObject({
      credentials: { apiKey: "sk-ant-shared", model: "claude-sonnet-5-6", source: "shared" },
      ok: true,
    });
  });

  it("never runs the chat on the store's key, and asks for speech where it is needed", async () => {
    const accountId = await signIn();
    const access = (extra: Record<string, string>, needsSpeech = false) =>
      resolveAiAccess(db, accountId, {
        env: { FRAMEOS_AI_SHARED_KEY_ACCESS: "all", ...extra },
        needsSpeech,
        surface: needsSpeech ? "voice_chat" : "scene_chat",
      });
    expect(await access({ OPENAI_API_KEY: "sk-moderation" })).toMatchObject({
      ok: false,
      refusal: { reason: "missing_api_key" },
    });
    const claude = { FRAMEOS_AI_CHAT_ANTHROPIC_API_KEY: "sk-ant-shared" };
    expect(await access(claude)).toMatchObject({ credentials: { model: "claude-opus-5-6", openai: null }, ok: true });
    expect(await access(claude, true)).toMatchObject({ ok: false, refusal: { reason: "missing_api_key" } });
  });
});

// What frame logs may take on an account that stores nothing else.
const maxLogBytes = frameLogBudget(maxStorageBytesPerAccount, 0);

describe("account storage usage and quotas", () => {
  it("splits scene bytes by visibility — public scenes are free", async () => {
    const accountId = await signIn();
    await seedScene(accountId, "private", 5_000_000);
    await seedScene(accountId, "public", 50_000_000);

    const usage = await accountUsage(db, accountId);
    expect(usage.scenes.private_bytes).toBe(5_000_000);
    expect(usage.scenes.public_bytes).toBe(50_000_000);
    expect(usage.scenes.private_max_bytes).toBe(maxStorageBytesPerAccount);
    // One number, which everything but the public scenes counts against.
    expect(usage.storage).toEqual({ bytes: 5_000_000, max_bytes: maxStorageBytesPerAccount });
    expect(usage.backups.max_bytes).toBe(maxStorageBytesPerAccount);
    expect(usage.frame_logs.max_bytes).toBe(maxStorageBytesPerAccount);
  });

  // The plan cards on the usage page: Free is the account's own limits, the
  // paid stops name more, and only Free can be chosen.
  it("offers Free, Private and Business built from the free plan's own numbers", async () => {
    const accountId = await signIn();
    const usage = await accountUsage(db, accountId);
    expect(usage.plan.name).toBe("Free");
    expect(usage.photos.max_bytes).toBe(maxStorageBytesPerAccount);

    const response = await getPlan(new NextRequest(new URL("/api/account/plan", baseUrl)));
    expect(response.status).toBe(200);
    const { catalog } = (await response.json()) as { catalog: PlanCatalog };
    expect(catalog.groups.map((group) => [group.key, group.available])).toEqual([
      ["free", true],
      ["private", false],
      ["business", false],
    ]);
    const free = catalog.groups[0]?.stops[0];
    expect(free).toMatchObject({ code: "payg", current: true, features: [], price_micros: "0" });
    expect(free?.limits).toEqual({
      cloud_rendered_frames: usage.cloud_rendered_frames.max_count,
      frames: usage.frames.max_count,
      people: 1,
      storage_bytes: usage.storage.max_bytes,
    });
    const privatePlan = catalog.groups[1]?.stops[0];
    expect(privatePlan).toMatchObject({ code: "private-2", current: false, price_micros: "2000000" });
    expect(privatePlan?.limits).toMatchObject({
      cloud_rendered_frames: 2,
      frames: 40,
      people: 2,
      storage_bytes: 1024 ** 3,
    });
  });

  it("refuses a new private scene over the private byte quota", async () => {
    const accountId = await signIn();
    await seedScene(accountId, "private", maxStorageBytesPerAccount);

    const response = await createScene(
      postJson("/api/account/scenes", {
        name: "One scene too many",
        scenes: [{ edges: [], id: "s1", name: "One scene too many", nodes: [] }],
      }),
    );
    expect(response.status).toBe(403);
    expect((await readJson(response)).error).toBe("storage_quota_exceeded");
  });

  it("counts photos, scenes and backups against the same storage", async () => {
    const accountId = await signIn();
    const third = Math.floor(maxStorageBytesPerAccount / 3);
    await seedScene(accountId, "private", third);
    await db.insert(photoEntries).values({
      accountId,
      kind: "file",
      path: "a.jpg",
      sizeBytes: third,
    });
    expect((await storageRoomForAccount(db, accountId)).roomBytes).toBe(maxStorageBytesPerAccount - 2 * third);
    await db.update(photoEntries).set({ sizeBytes: 2 * third + 3 }).where(eq(photoEntries.accountId, accountId));
    const response = await createScene(
      postJson("/api/account/scenes", {
        name: "No room beside the photos",
        scenes: [{ edges: [], id: "s1", name: "No room", nodes: [] }],
      }),
    );
    expect(response.status).toBe(403);
    expect(await readJson(response)).toMatchObject({
      error: "storage_quota_exceeded",
      max_bytes: maxStorageBytesPerAccount,
    });
  });

  it("lets frame logs take what the rest leaves, and never refuses for them", async () => {
    const mb = 1024 * 1024;
    expect(frameLogBudget(250 * mb, 0)).toBe(100 * mb);
    expect(frameLogBudget(250 * mb, 200 * mb)).toBe(50 * mb);
    expect(frameLogBudget(250 * mb, 400 * mb)).toBe(10 * mb);

    const accountId = await signIn();
    const frame = await seedFrame(accountId);
    // Logs alone at their share do not take room from a scene.
    await db.insert(frameLogs).values({
      frameId: frame.id,
      payload: { label: "old" },
      sizeBytes: maxLogBytes - 1024,
      timestamp: new Date(),
    });
    expect((await storageRoomForAccount(db, accountId)).usedBytes).toBe(0);
    // A full account squeezes them to their floor at the next line.
    await seedScene(accountId, "private", maxStorageBytesPerAccount);
    const stored = await storeFrameLogs(
      db,
      frame.id,
      [{ payload: { label: "fresh" }, timestamp: new Date() }],
      accountId,
    );
    expect(stored).toHaveLength(1);
    const rows = await db.select({ payload: frameLogs.payload }).from(frameLogs).where(eq(frameLogs.frameId, frame.id));
    expect(rows.map((row) => (row.payload as { label: string }).label)).toEqual(["fresh"]);
  });

  it("ignores public bytes when metering a new private scene", async () => {
    const accountId = await signIn();
    // Way past the quota — but public, so free.
    await seedScene(accountId, "public", maxStorageBytesPerAccount * 2);

    const response = await createScene(
      postJson("/api/account/scenes", {
        name: "Fits fine",
        scenes: [{ edges: [], id: "s1", name: "Fits fine", nodes: [] }],
      }),
    );
    expect(response.status).toBe(200);
  });

  it("enforces the backup byte quota, letting same-key replacements through", async () => {
    const { accessToken, accountId } = await linkBackend();
    // Fill the budget with one fat row (size_bytes is what the meter sums).
    await db.insert(clientBackups).values({
      accountId,
      content: Buffer.from("tiny"),
      itemKey: "existing",
      kind: "frames",
      linkedClientId: (
        await db
          .select({ id: linkedClients.id })
          .from(linkedClients)
          .where(eq(linkedClients.accountId, accountId))
      )[0]!.id,
      sha256: "seeded",
      sizeBytes: maxStorageBytesPerAccount - 2,
    });

    const refused = await saveBackup(
      postJson(
        "/api/backends/backups",
        {
          content_base64: sealedBackupBase64("abcdef"),
          item_key: "new-item",
          kind: "frames",
        },
        { authorization: `Bearer ${accessToken}` },
      ),
    );
    expect(refused.status).toBe(403);
    expect((await readJson(refused)).error).toBe(
      "backup_storage_quota_exceeded",
    );

    // Replacing the existing key only counts the delta, so a small payload
    // under the freed size passes.
    const replaced = await saveBackup(
      postJson(
        "/api/backends/backups",
        {
          content_base64: sealedBackupBase64("ok"),
          item_key: "existing",
          kind: "frames",
        },
        { authorization: `Bearer ${accessToken}` },
      ),
    );
    expect(replaced.status).toBe(200);
  });

  it("culls the oldest frame logs across the account instead of refusing", async () => {
    const accountId = await signIn();
    const frame = await seedFrame(accountId);
    // Three fat rows, oldest first: 40 + 40 + 40 MiB > the logs' 100 MiB.
    const fat = Math.floor(maxLogBytes * 0.4);
    for (const label of ["oldest", "middle", "newest"]) {
      await db.insert(frameLogs).values({
        frameId: frame.id,
        payload: { label },
        sizeBytes: fat,
        timestamp: new Date(),
      });
    }

    const stored = await storeFrameLogs(
      db,
      frame.id,
      [{ payload: { line: "fresh" }, timestamp: new Date() }],
      accountId,
    );
    expect(stored).toHaveLength(1);

    const remaining = await db
      .select({ payload: frameLogs.payload, sizeBytes: frameLogs.sizeBytes })
      .from(frameLogs)
      .where(eq(frameLogs.frameId, frame.id))
      .orderBy(frameLogs.id);
    const totalBytes = remaining.reduce((sum, row) => sum + row.sizeBytes, 0);
    expect(totalBytes).toBeLessThanOrEqual(maxLogBytes);
    const labels = remaining.map(
      (row) => (row.payload as Record<string, unknown>).label ?? "fresh",
    );
    expect(labels).not.toContain("oldest");
    expect(labels).toContain("newest");
    expect(labels).toContain("fresh");
  });

  it("hands back only the lines of a batch that survived the cull", async () => {
    // The hub broadcasts what storeFrameLogs returns. It used to re-select
    // the newest N rows by count, so a batch partly eaten by the cull came
    // back padded with older, already-broadcast lines.
    const accountId = await signIn();
    const quiet = await seedFrame(accountId, "-quiet");
    const chatty = await seedFrame(accountId, "-chatty");
    // The quiet frame's history leaves 10 KiB of headroom in the budget.
    await db.insert(frameLogs).values({
      frameId: quiet.id,
      payload: { label: "quiet-history" },
      sizeBytes: maxLogBytes - 10 * 1024,
      timestamp: new Date(),
    });
    // Three ~6 KiB lines: only the newest fits the chatty frame's allowance.
    const stored = await storeFrameLogs(
      db,
      chatty.id,
      ["first", "second", "third"].map((label) => ({
        payload: { label, pad: "x".repeat(6000) },
        timestamp: new Date(),
      })),
      accountId,
    );
    expect(
      stored.map((row) => (row.payload as Record<string, unknown>).label),
    ).toEqual(["third"]);
    const chattyRows = await db
      .select({ id: frameLogs.id })
      .from(frameLogs)
      .where(eq(frameLogs.frameId, chatty.id));
    expect(chattyRows.map((row) => row.id)).toEqual(stored.map((row) => row.id));
  });

  it("culls the overflowing frame's own logs before a quiet frame's history", async () => {
    const accountId = await signIn();
    const quiet = await seedFrame(accountId, "-quiet");
    const chatty = await seedFrame(accountId, "-chatty");
    const fat = Math.floor(maxLogBytes * 0.3);
    // Quiet frame: 30% of the budget as history, written first (lowest ids
    // = the oldest rows, which the account-wide cull would take first).
    await db.insert(frameLogs).values({
      frameId: quiet.id,
      payload: { label: "quiet-history" },
      sizeBytes: fat,
      timestamp: new Date(),
    });
    // Chatty frame: 3 × 30% → the account is at 120% of budget.
    for (const label of ["chatty-old", "chatty-mid", "chatty-new"]) {
      await db.insert(frameLogs).values({
        frameId: chatty.id,
        payload: { label },
        sizeBytes: fat,
        timestamp: new Date(),
      });
    }

    await storeFrameLogs(
      db,
      chatty.id,
      [{ payload: { line: "fresh" }, timestamp: new Date() }],
      accountId,
    );

    const quietRows = await db
      .select({ payload: frameLogs.payload })
      .from(frameLogs)
      .where(eq(frameLogs.frameId, quiet.id));
    expect(quietRows).toHaveLength(1);
    const chattyRows = await db
      .select({ payload: frameLogs.payload, sizeBytes: frameLogs.sizeBytes })
      .from(frameLogs)
      .where(eq(frameLogs.frameId, chatty.id))
      .orderBy(frameLogs.id);
    const labels = chattyRows.map(
      (row) => (row.payload as Record<string, unknown>).label ?? "fresh",
    );
    expect(labels).not.toContain("chatty-old");
    expect(labels).toContain("chatty-new");
    expect(labels).toContain("fresh");
    const total =
      fat + chattyRows.reduce((sum, row) => sum + row.sizeBytes, 0);
    expect(total).toBeLessThanOrEqual(maxLogBytes);
  });

  it("reports usage with limits on the grants poll", async () => {
    const { accessToken, accountId } = await linkBackend();
    await seedScene(accountId, "private", 1_234_567);

    const response = await getGrants(
      new NextRequest(new URL("/api/backends/grants", baseUrl), {
        headers: { authorization: `Bearer ${accessToken}` },
      }),
    );
    expect(response.status).toBe(200);
    const payload = await readJson(response);
    const usage = payload.usage as {
      scenes: { private_bytes: number; private_max_bytes: number };
    };
    expect(usage.scenes.private_bytes).toBe(1_234_567);
    expect(usage.scenes.private_max_bytes).toBe(maxStorageBytesPerAccount);
  });
});
