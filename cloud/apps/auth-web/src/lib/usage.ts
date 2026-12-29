// Account storage usage and quotas — the ONE definition both the display
// (/account layout) and the enforcement points (store publish/fork/content,
// gallery images, backups, frame-log culling) share. Before this existed the
// display counted versions + gallery images + preview blobs while enforcement
// counted versions only, and three copies of the query drifted.
//
// Quota philosophy (cloud/docs/cloud-frames.md "Monetization"):
//   * Storage is ONE number: photos, private scenes, backups and frame logs
//     share it, and any of them may fill it.
//   * PUBLIC store scenes are free — publishing for everyone costs the
//     account nothing; only private scenes count.
//   * Frame logs are telemetry: over budget the OLDEST lines are culled,
//     never refused (a frame must not learn its logs bounced). They make
//     room for everything else, so they never cost anybody an upload.
//   * Photos, scenes and backups are user data: over budget new writes are
//     refused with a clear error, never deleted.
// Defaults are deliberately generous; paid tiers can raise them later (the
// limits ride along in every usage payload so UIs never hardcode them).

import {
  cloudRenderedMinIntervalSeconds,
  cloudRenderedPlatformPrefixes,
  hardwareIsCloudRendered,
  reportTakesCloudRenderedPlace,
} from "./cloud-rendered";
import { and, eq, gt, or, sql } from "drizzle-orm";
import {
  accountAiUsage,
  fallbackPaygPlan,
  paygPlanCode,
  readAccountPlan,
  readBillingSettings,
  sharedAiSpend,
  utcDayWindow,
  utcMonthWindow,
  type AccountPlan,
  type BillingPlan,
} from "@frameos-cloud/ledger";
import {
  accountIdentities,
  clientBackups,
  frameLogs,
  frames,
  photoEntries,
  storeImages,
  storeSceneVersionImages,
  storeScenes,
  storeSceneVersions,
  type createDb,
  virtualFrames,
} from "@frameos-cloud/db";
import { accountCapView, resolveAiCredentials } from "./ai/api-key";
import { logWarn } from "./log";
import type { FramesDatabase } from "./frames";

// THE free tier. These plus maxFramesPerAccount (frames.ts) are every
// number an account is measured against, and each is overridable per
// deployment so a paid tier is a config change rather than a code change —
// the limits also ride along in every usage payload, so no UI hardcodes them.
//
// Numbers unchanged from when they were plain constants: they were chosen to
// be generous enough that no hobbyist meets them, and naming them "the free
// tier" must not be the thing that takes storage away from anyone.
function megabyteLimitFromEnv(name: string, fallbackMb: number): number {
  const raw = process.env[name]?.trim();
  const parsed = raw ? Number(raw) : Number.NaN;
  if (raw && (!Number.isFinite(parsed) || parsed <= 0)) {
    // A typo'd limit must not fail the boot, and must not silently run either.
    logWarn("usage.invalid_limit_env", { fallbackMb, name, value: raw });
  }
  const mb = Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackMb;
  return Math.round(mb * 1024 * 1024);
}

// How many frames an account may hold. Lives here rather than in frames.ts
// so the whole free tier is one block; frames.ts re-exports it, because
// usage.ts may only TYPE-import from frames.ts (frames.ts imports this module
// at runtime, and a cycle in the other direction would bite at module load).
export const maxFramesPerAccount = (() => {
  const raw = process.env.FRAMEOS_CLOUD_MAX_FRAMES_PER_ACCOUNT?.trim();
  const parsed = raw ? Number(raw) : Number.NaN;
  if (raw && (!Number.isInteger(parsed) || parsed < 1)) {
    logWarn("usage.invalid_limit_env", {
      fallback: 20,
      name: "FRAMEOS_CLOUD_MAX_FRAMES_PER_ACCOUNT",
      value: raw,
    });
  }
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : 20;
})();

// Which frames the cloud renders for, and their refresh floor: its own file
// so the frame hub can read it without the plan tables (cloud-rendered.ts).
export {
  cloudRenderedMinIntervalSeconds,
  cloudRenderedPlatformPrefixes,
  frameIsCloudRendered,
  hardwareIsCloudRendered,
  reportTakesCloudRenderedPlace,
  settingsRenderOnServer,
} from "./cloud-rendered";

// The free plan's storage, for everything the account keeps. A plan row with
// `storage_bytes` raises it.
export const maxStorageBytesPerAccount = megabyteLimitFromEnv(
  "FRAMEOS_CLOUD_MAX_STORAGE_MB",
  250,
);
// An unverified account (no confirmed email, no social login) keeps at most
// this much in photos whatever its plan, because a bucket anyone can fill
// with a throwaway sign-up is the one that gets abused.
export const maxUnverifiedPhotoBytesPerAccount = megabyteLimitFromEnv(
  "FRAMEOS_CLOUD_MAX_UNVERIFIED_PHOTO_MB",
  250,
);

export interface StorageRoom {
  maxBytes: number;
  // What still fits; never below zero.
  roomBytes: number;
  // Photos, private scenes and backups. Frame logs are left out: they are
  // culled to make room (frameLogBudget), so they never refuse a write.
  usedBytes: number;
}

/** What the account may still store: the one check every write of photos,
 *  private scenes and backups goes through. */
export async function storageRoomForAccount(
  db: FramesDatabase,
  accountId: string,
): Promise<StorageRoom> {
  const [limits, scenes, backups, photos] = await Promise.all([
    accountLimits(db, accountId),
    privateSceneBytesForAccount(db, accountId),
    backupBytesForAccount(db, accountId),
    photoBytesForAccount(db, accountId),
  ]);
  const usedBytes = scenes + backups + photos;
  return {
    maxBytes: limits.storageBytes,
    roomBytes: Math.max(0, limits.storageBytes - usedBytes),
    usedBytes,
  };
}

/**
 * The room as the photo library has it: the account's, and for an account
 * none of whose sign-in identities has a verified email (a social login
 * arrives verified) no more than the unverified number in photos.
 */
export async function photoRoomForAccount(
  db: FramesDatabase,
  accountId: string,
): Promise<StorageRoom> {
  const [room, [verified]] = await Promise.all([
    storageRoomForAccount(db, accountId),
    db
      .select({ id: accountIdentities.id })
      .from(accountIdentities)
      .where(and(eq(accountIdentities.accountId, accountId), eq(accountIdentities.emailVerified, true)))
      .limit(1),
  ]);
  if (verified) {
    return room;
  }
  const photos = await photoBytesForAccount(db, accountId);
  return {
    ...room,
    maxBytes: Math.min(room.maxBytes, maxUnverifiedPhotoBytesPerAccount),
    roomBytes: Math.min(room.roomBytes, Math.max(0, maxUnverifiedPhotoBytesPerAccount - photos)),
  };
}

/**
 * What frame logs may take of the storage: whatever the rest leaves, at most
 * 40% of it (so chatty frames alone never show a full account), and always
 * 4%, so that a frame can still be debugged on an account full of photos.
 */
export function frameLogBudget(storageBytes: number, usedBytes: number): number {
  return Math.round(
    Math.min(storageBytes * 0.4, Math.max(storageBytes * 0.04, storageBytes - usedBytes)),
  );
}

/**
 * The quota numbers that apply to ONE account: its plan's entitlements
 * (cloud/docs/accounting-todo.md §0.1), falling back to the free-tier
 * constants above for a deployment with no plans seeded.
 *
 * Every enforcement point takes its limit from here rather than from the
 * constants, because a display that promises 10 GB while the refusal fires
 * at 100 MB is worse than having no plans at all. The constants stay
 * exported as the free tier and the fallback.
 */
export interface AccountLimits {
  // Frames the cloud renders because there is no computer at the other end
  // (§0.2). Zero on the free plan: it is the one entitlement with a real
  // marginal cost.
  cloudRenderedFrames: number;
  frames: number;
  plan: {
    code: string;
    name: string;
    priceMicros: bigint;
  };
  // Photos, private scenes, backups and frame logs together.
  storageBytes: number;
  subscribed: boolean;
}

export type PlanLimits = Omit<AccountLimits, "plan" | "subscribed">;

export const freeTierLimits: PlanLimits = {
  cloudRenderedFrames: 0,
  frames: maxFramesPerAccount,
  storageBytes: maxStorageBytesPerAccount,
};

/**
 * What a plan's entitlements come to on this deployment: the larger of the
 * plan and the deployment's configured floor, so an operator who raised
 * FRAMEOS_CLOUD_MAX_STORAGE_MB for everybody does not have it silently
 * lowered by a plan row. accountLimits and the plan catalog both read it.
 */
export function limitsForPlan(plan: BillingPlan): PlanLimits {
  const { entitlements } = plan;
  return {
    cloudRenderedFrames: entitlements.cloudRenderedFrames,
    frames: Math.max(entitlements.frames, maxFramesPerAccount),
    storageBytes: Math.max(entitlements.storageBytes ?? 0, maxStorageBytesPerAccount),
  };
}

export async function accountLimits(
  db: FramesDatabase,
  accountId: string,
  // The caller's already-read plan, when it has one. accountUsage() reads it
  // once and hands it to both consumers rather than paying for the same
  // lookup twice on a page that renders one account.
  known?: AccountPlan | undefined,
): Promise<AccountLimits> {
  let accountPlan: AccountPlan | undefined = known;
  try {
    accountPlan ??= await readAccountPlan(db, accountId);
  } catch {
    // A deployment whose plan tables have not been migrated yet must keep
    // enforcing the free tier rather than failing every quota check. The
    // fallback is the same numbers, so nothing changes for anyone.
    accountPlan = undefined;
  }
  if (!accountPlan) {
    return {
      ...freeTierLimits,
      plan: {
        code: paygPlanCode,
        name: fallbackPaygPlan.name,
        priceMicros: 0n,
      },
      subscribed: false,
    };
  }
  return {
    ...limitsForPlan(accountPlan.plan),
    plan: {
      code: accountPlan.plan.code,
      name: accountPlan.plan.name,
      priceMicros: accountPlan.plan.priceMicros,
    },
    subscribed: accountPlan.subscribed,
  };
}

export interface SceneBytesBreakdown {
  privateBytes: number;
  publicBytes: number;
}

// Scene bytes are counted per distinct object, not per row: versions and
// images are content-addressed, so a screenshot kept across ten versions or
// shared by a fork is stored once and billed once. Public scenes are free;
// an object is metered when any private scene of the account uses it.
const distinctVersionBytes = sql`
  select v.sha256, max(v.size_bytes) as size_bytes,
         bool_or(s.visibility <> 'public') as metered
    from ${storeSceneVersions} v
    join ${storeScenes} s on s.id = v.scene_id
   where s.account_id = `;
const distinctImageBytes = sql`
  select i.sha256, max(i.size_bytes) as size_bytes,
         bool_or(s.visibility <> 'public') as metered
    from ${storeImages} i
    join ${storeSceneVersionImages} vi on vi.image_sha256 = i.sha256
    join ${storeSceneVersions} v on v.id = vi.version_id
    join ${storeScenes} s on s.id = v.scene_id
   where s.account_id = `;

async function splitBytes(
  db: FramesDatabase,
  accountId: string,
  distinct: ReturnType<typeof sql>,
): Promise<SceneBytesBreakdown> {
  const [row] = await db.execute<{ private_bytes: number; public_bytes: number }>(
    sql`select coalesce(sum(case when metered then size_bytes else 0 end), 0)::float8 as private_bytes,
               coalesce(sum(case when metered then 0 else size_bytes end), 0)::float8 as public_bytes
          from (${distinct}${accountId} group by 1) as objects`,
  );
  return {
    privateBytes: Number(row?.private_bytes ?? 0),
    publicBytes: Number(row?.public_bytes ?? 0),
  };
}

// Images this account uploaded that no version has bound yet. They belong
// to no scene, so the visibility split above never sees them; they are
// metered as private until a Save links them (or the sweep removes them),
// otherwise the upload route's quota check passes for every upload forever.
async function unboundImageBytes(
  db: FramesDatabase,
  accountId: string,
): Promise<number> {
  const [row] = await db.execute<{ bytes: number }>(
    sql`select coalesce(sum(i.size_bytes), 0)::float8 as bytes
          from ${storeImages} i
         where i.account_id = ${accountId}
           and not exists (
             select 1 from ${storeSceneVersionImages} vi
              where vi.image_sha256 = i.sha256)`,
  );
  return Number(row?.bytes ?? 0);
}

// A scene's bytes = its versions + the images its versions link (+ the
// account's uploads still waiting to be linked).
export async function sceneBytesForAccount(
  db: FramesDatabase,
  accountId: string,
): Promise<SceneBytesBreakdown> {
  const [versions, images, unbound] = await Promise.all([
    splitBytes(db, accountId, distinctVersionBytes),
    splitBytes(db, accountId, distinctImageBytes),
    unboundImageBytes(db, accountId),
  ]);
  return {
    privateBytes: versions.privateBytes + images.privateBytes + unbound,
    publicBytes: versions.publicBytes + images.publicBytes,
  };
}

/** The metered scene bytes only: everything except public scenes. */
export async function privateSceneBytesForAccount(
  db: FramesDatabase,
  accountId: string,
): Promise<number> {
  return (await sceneBytesForAccount(db, accountId)).privateBytes;
}

/** One scene's total bytes (distinct versions + distinct linked images). */
export async function sceneBytesTotal(
  db: FramesDatabase,
  sceneId: string,
): Promise<number> {
  const [row] = await db.execute<{ bytes: number }>(
    sql`select (
      (select coalesce(sum(size_bytes), 0) from (
         select max(size_bytes) as size_bytes from ${storeSceneVersions}
          where scene_id = ${sceneId} group by sha256) as versions)
      +
      (select coalesce(sum(size_bytes), 0) from (
         select max(i.size_bytes) as size_bytes
           from ${storeImages} i
           join ${storeSceneVersionImages} vi on vi.image_sha256 = i.sha256
           join ${storeSceneVersions} v on v.id = vi.version_id
          where v.scene_id = ${sceneId} group by i.sha256) as images)
    )::float8 as bytes`,
  );
  return Number(row?.bytes ?? 0);
}

/** Bytes of every photo file the account stores (thumbnails not counted). */
export async function photoBytesForAccount(
  db: FramesDatabase,
  accountId: string,
): Promise<number> {
  const [row] = await db
    .select({
      bytes: sql<number>`coalesce(sum(${photoEntries.sizeBytes}), 0)::float8`,
    })
    .from(photoEntries)
    .where(and(eq(photoEntries.accountId, accountId), eq(photoEntries.kind, "file")));
  return Number(row?.bytes ?? 0);
}

export async function backupBytesForAccount(
  db: FramesDatabase,
  accountId: string,
): Promise<number> {
  const [row] = await db
    .select({
      bytes: sql<number>`coalesce(sum(${clientBackups.sizeBytes}), 0)::float8`,
    })
    .from(clientBackups)
    .where(eq(clientBackups.accountId, accountId));
  return Number(row?.bytes ?? 0);
}

// Frames revoked within this window still count toward the account quota.
// Without it the quota is freely cycleable (revoke → enroll → revoke → …)
// and the dead rows — with their command queues and retained logs — pile up
// unboundedly. Actually deleting them belongs in db-cleanup.sh, which today
// prunes logs by age but never dead frame rows.
export const revokedFrameQuotaGraceMs = 24 * 60 * 60 * 1000;

/** Frames counting against the quota — the number enrollment refuses on, and
 *  therefore the only number the account page may display. Frames of the
 *  account's own hardware: a virtual frame (a virtual_frames row, not what a
 *  device says of itself) is the cloud's, and has its own pool below — the
 *  plan card sells "40 frames" and "2 virtual frames" as two numbers. */
export async function countFramesForAccount(
  db: FramesDatabase,
  accountId: string,
): Promise<number> {
  const graceCutoff = new Date(Date.now() - revokedFrameQuotaGraceMs);
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(frames)
    .where(
      and(
        eq(frames.accountId, accountId),
        or(sql`${frames.status} <> 'revoked'`, gt(frames.updatedAt, graceCutoff)),
        sql`not exists (select 1 from ${virtualFrames} where ${virtualFrames.frameId} = ${frames.id})`,
      ),
    );
  return row?.count ?? 0;
}

/** Frames the cloud renders for (hardwareIsCloudRendered), counted with the
 *  same revoked-grace rule as countFramesForAccount so the display and the
 *  refusal agree. */
export async function countCloudRenderedFramesForAccount(
  db: FramesDatabase,
  accountId: string,
): Promise<number> {
  const graceCutoff = new Date(Date.now() - revokedFrameQuotaGraceMs);
  const platform = sql`lower(coalesce(${frames.hardware} ->> 'platform', ''))`;
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(frames)
    .where(
      and(
        eq(frames.accountId, accountId),
        or(sql`${frames.status} <> 'revoked'`, gt(frames.updatedAt, graceCutoff)),
        or(
          sql`${frames.hardware} ->> 'localRenderSupported' = 'false'`,
          ...cloudRenderedPlatformPrefixes.map((prefix) => sql`${platform} like ${prefix + "%"}`),
          // A board with a runtime set to render on the server
          // (settingsRenderOnServer, docs/server-rendering.md).
          sql`${frames.settings} ->> 'render_mode' = 'remote'`,
        ),
      ),
    );
  return row?.count ?? 0;
}

/** Whether the plan has a cloud-rendered frame left, asked behind the lock
 *  every taker of one counts under (a settings push to remote, a new virtual
 *  frame, a device's report), so that two cannot both take the last. The
 *  lock is the transaction's: write what takes the place before it ends. */
export async function planHasCloudRenderedPlace(
  tx: FramesDatabase,
  accountId: string,
): Promise<boolean> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`virtual-frames:${accountId}`}, 0))`);
  const limits = await accountLimits(tx, accountId);
  return (await countCloudRenderedFramesForAccount(tx, accountId)) < limits.cloudRenderedFrames;
}

/**
 * A device's hardware report as the plane keeps it: `reported`, or undefined
 * when the frame's record stays as it is.
 *
 * What a device says of itself decides whether the cloud draws for it (a
 * board with no renderer of its own, hardwareIsCloudRendered), and such a
 * frame is one of the plan's cloud-rendered frames. Enrollment counts before
 * it makes one; this is the same count for every report after it (the hub's
 * hello and state, a frame that registers again). The render route stops
 * drawing for an account over its plan, every frame of it, so only a change
 * of plan may take an account there, never what a frame says: a report that
 * would take a place the plan does not have is not kept, that frame stays
 * what the plane had it as, and nobody else's pictures stop. A place taken
 * is written here, behind the count's lock. Every writer of frames.hardware
 * from a device goes through this.
 */
export async function reportedHardwareToKeep(
  db: FramesDatabase,
  frameId: string,
  reported: Record<string, unknown> | null | undefined,
): Promise<Record<string, unknown> | undefined> {
  if (!reported) {
    return undefined;
  }
  // Most reports are of a board that draws its own, and most of the others
  // from a frame that has its place: neither waits for the account's lock.
  if (!hardwareIsCloudRendered(reported)) {
    return reported;
  }
  const frameNow = async (from: FramesDatabase) =>
    (
      await from
        .select({ accountId: frames.accountId, hardware: frames.hardware, settings: frames.settings })
        .from(frames)
        .where(eq(frames.id, frameId))
        .limit(1)
    )[0];
  const before = await frameNow(db);
  if (!before) {
    return undefined;
  }
  if (!reportTakesCloudRenderedPlace(before, reported)) {
    return reported;
  }
  return db.transaction(async (tx) => {
    const place = await planHasCloudRenderedPlace(tx, before.accountId);
    // Read again behind the lock: another report of this frame, or its
    // owner's setting, may have given it its place since.
    const frame = await frameNow(tx);
    if (!frame) {
      return undefined;
    }
    if (!reportTakesCloudRenderedPlace(frame, reported)) {
      return reported;
    }
    if (!place) {
      logWarn("frames.cloud_rendered_report_refused", { accountId: frame.accountId, frameId });
      return undefined;
    }
    await tx.update(frames).set({ hardware: reported }).where(eq(frames.id, frameId));
    return reported;
  });
}

export async function frameLogBytesForAccount(
  db: FramesDatabase,
  accountId: string,
): Promise<number> {
  const [row] = await db
    .select({
      bytes: sql<number>`coalesce(sum(${frameLogs.sizeBytes}), 0)::float8`,
    })
    .from(frameLogs)
    .innerJoin(frames, eq(frames.id, frameLogs.frameId))
    .where(eq(frames.accountId, accountId));
  return Number(row?.bytes ?? 0);
}

/**
 * The account's full usage snapshot, in the wire shape shared by the cloud
 * UI, GET /api/backends/grants (linked backends cache and display it) and —
 * later — paid tiers. snake_case: it crosses the AGPL boundary to
 * third-party reimplementations.
 */
export async function accountUsage(
  // Not a transaction: which key the account would use is read through
  // resolveAiCredentials, which takes the database itself.
  db: ReturnType<typeof createDb>,
  accountId: string,
  // The deployment's env, for which OpenAI key the account's turns would run
  // on (the shared one has its own cap). Tests pass one; routes do not.
  options: { env?: Record<string, string | undefined> | undefined } = {},
) {
  const now = new Date();
  // One plan lookup for both the quota limits and the AI summary; `undefined`
  // when the accounting tables are not migrated, which both handle.
  const plan = await readAccountPlan(db, accountId).catch(() => undefined);
  const limits = await accountLimits(db, accountId, plan);
  const [scenes, backups, logs, frameCount, cloudRenderedCount, ai, photos] =
    await Promise.all([
      sceneBytesForAccount(db, accountId),
      backupBytesForAccount(db, accountId),
      frameLogBytesForAccount(db, accountId),
      countFramesForAccount(db, accountId),
      countCloudRenderedFramesForAccount(db, accountId),
      accountAiSummary(db, accountId, now, plan, options.env),
      photoBytesForAccount(db, accountId),
    ]);
  return {
    ai,
    backups: {
      bytes: Math.round(backups),
      max_bytes: limits.storageBytes,
    },
    // Not bytes, but the same shape of promise to the account: here is the
    // limit, here is where you are against it. Revoked frames still hold a
    // row and still count — same rule the enrollment quota enforces, so the
    // display cannot disagree with the refusal.
    frames: {
      count: frameCount,
      max_count: limits.frames,
    },
    // §0.2: frames the cloud renders for — virtual frames, and boards with
    // no renderer of their own. A separate pool from `frames`: your own Pi
    // costs a WebSocket and a row, one of these costs a render per refresh.
    cloud_rendered_frames: {
      count: cloudRenderedCount,
      max_count: limits.cloudRenderedFrames,
      min_interval_seconds: cloudRenderedMinIntervalSeconds,
    },
    frame_logs: {
      bytes: Math.round(logs),
      max_bytes: limits.storageBytes,
    },
    photos: {
      bytes: Math.round(photos),
      max_bytes: limits.storageBytes,
    },
    // Which plan these limits came from, so a UI can say "on the Private plan"
    // beside the numbers rather than presenting them as laws of nature.
    plan: {
      code: limits.plan.code,
      // A string price: the payload crosses the AGPL
      // boundary to third-party reimplementations, and a micro-dollar amount
      // is a bigint that JSON's single number type would quietly round.
      name: limits.plan.name,
      price_micros: limits.plan.priceMicros.toString(),
      subscribed: limits.subscribed,
    },
    scenes: {
      private_bytes: Math.round(scenes.privateBytes),
      private_max_bytes: limits.storageBytes,
      // Public scenes are free; reported so UIs can say so instead of
      // summing everything into one misleading number.
      public_bytes: Math.round(scenes.publicBytes),
    },
    // The one storage number: photos, private scenes, backups and frame logs
    // against the plan. The `max_bytes` of each of those above is this same
    // number, for readers from before they shared it.
    storage: {
      bytes: Math.round(photos + scenes.privateBytes + backups + logs),
      max_bytes: limits.storageBytes,
    },
  };
}

export type AccountUsage = Awaited<ReturnType<typeof accountUsage>>;

/**
 * AI spend in the same "here is the limit, here is where you are against it"
 * shape as every storage bucket (cloud/docs/accounting-todo.md §5.2).
 *
 * `month_micros` is what this month WOULD be billed at, not what has been
 * charged: while `metering_mode` is "shadow" nothing is charged at all, and
 * `price_micros` is zero on every row — a figure built on it would tell
 * every user they had used nothing. Any UI must read `metering_mode` before
 * putting a currency symbol in front of this and calling it a bill.
 *
 * Degrades to a disabled-looking zero rather than throwing: a deployment
 * whose accounting tables have not been migrated must still render an
 * account page.
 */
async function accountAiSummary(
  db: ReturnType<typeof createDb>,
  accountId: string,
  now: Date,
  known?: AccountPlan | undefined,
  env?: Record<string, string | undefined> | undefined,
) {
  try {
    const [thisMonth, lastMonth, today, settings, credentials] = await Promise.all([
      accountAiUsage(db, accountId, utcMonthWindow(now)),
      accountAiUsage(db, accountId, utcMonthWindow(now, -1)),
      accountAiUsage(db, accountId, utcDayWindow(now)),
      readBillingSettings(db, env),
      resolveAiCredentials(db, accountId, env),
    ]);
    const [account] = await db.execute<{ ai_disabled_at: string | null }>(
      sql`select ai_disabled_at from accounts where id = ${accountId}`,
    );
    // The cap the account's next turn would actually meet: on the shared key
    // that is the operator's allowance, not the billable cap (the same
    // accountCapView /api/account/ai uses).
    const cap = accountCapView(credentials, settings);
    // Against the free allowance count the turns on the shared keys alone.
    const free =
      cap.allowance === "shared" && credentials
        ? await sharedAiSpend(db, accountId, credentials.model, now)
        : null;
    return {
      // What they actually owe, which is narrower than what they used: only
      // the platform key bills anybody (see billing() in metering.ts).
      billable_micros: thisMonth.billableMicros.toString(),
      daily_cap_allowance: cap.allowance as string,
      daily_cap_micros: cap.dailyCapMicros.toString(),
      enabled: !account?.ai_disabled_at,
      margin_basis_points: settings.marginBasisPoints,
      metering_mode: settings.meteringMode as string,
      month_micros: thisMonth.chargeableMicros.toString(),
      // "0": no monthly line (the billable cap is a day's).
      monthly_cap_micros: cap.monthlyCapMicros.toString(),
      own_key_only: thisMonth.ownKeyOnly,
      previous_month_micros: lastMonth.chargeableMicros.toString(),
      today_micros: (free?.dayMicros ?? today.chargeableMicros).toString(),
      turns_this_month: thisMonth.turns,
    };
  } catch {
    return {
      billable_micros: "0",
      daily_cap_allowance: "billable" as string,
      daily_cap_micros: "0",
      enabled: true,
      margin_basis_points: 0,
      metering_mode: "shadow" as string,
      month_micros: "0",
      monthly_cap_micros: "0",
      own_key_only: false,
      previous_month_micros: "0",
      today_micros: "0",
      turns_this_month: 0,
    };
  }
}

async function frameLogBudgetForAccount(db: FramesDatabase, accountId: string): Promise<number> {
  const { maxBytes, usedBytes } = await storageRoomForAccount(db, accountId);
  return frameLogBudget(maxBytes, usedBytes);
}

/**
 * Cull the OLDEST frame-log rows across the whole account until the total is
 * back under budget. Runs inside the log-ingestion transaction; the running
 * sum walks newest→oldest, so everything past the budget line (the oldest
 * lines) goes in one statement. Cheap when under budget: callers gate on the
 * SUM above first.
 */
// The chatty frame pays first: its own oldest lines go until the account is
// back under budget (or the frame has nothing older than the lines it just
// shipped). Only when that is not enough does the account-wide cull run —
// otherwise one frame in a boot loop (or an unconfirmed frame from a leaked
// image, before the hub started dropping those) would erase the quiet
// frames' whole history to make room for its noise. Returns true when the
// account is still over budget afterwards.
export async function cullFrameLogsForFrameOverBudget(
  db: FramesDatabase,
  accountId: string,
  frameId: string,
): Promise<boolean> {
  const [totals] = await db
    .select({
      account: sql<number>`coalesce(sum(${frameLogs.sizeBytes}), 0)::float8`,
      frame: sql<number>`coalesce(sum(${frameLogs.sizeBytes}) filter (where ${frameLogs.frameId} = ${frameId}), 0)::float8`,
    })
    .from(frameLogs)
    .innerJoin(frames, eq(frames.id, frameLogs.frameId))
    .where(eq(frames.accountId, accountId));
  const accountBytes = Number(totals?.account ?? 0);
  const frameBytes = Number(totals?.frame ?? 0);
  // Every log batch comes through here, so what the rest of the account
  // stores is only added up once the logs could be over at all.
  const { storageBytes } = await accountLimits(db, accountId);
  if (accountBytes <= frameLogBudget(storageBytes, storageBytes)) {
    return false;
  }
  const frameLogBytes = await frameLogBudgetForAccount(db, accountId);
  if (accountBytes <= frameLogBytes) {
    return false;
  }
  const allowance = Math.max(0, frameLogBytes - (accountBytes - frameBytes));
  await db.execute(sql`
    with ordered as (
      select fl.id,
             sum(fl.size_bytes) over (order by fl.id desc) as running
      from ${frameLogs} fl
      where fl.frame_id = ${frameId}
    )
    delete from ${frameLogs}
    where id in (
      select id from ordered where running > ${allowance}
    )
  `);
  return accountBytes - Math.max(0, frameBytes - allowance) > frameLogBytes;
}

export async function cullFrameLogsOverBudget(
  db: FramesDatabase,
  accountId: string,
): Promise<void> {
  const frameLogBytes = await frameLogBudgetForAccount(db, accountId);
  await db.execute(sql`
    with ordered as (
      select fl.id,
             sum(fl.size_bytes) over (order by fl.id desc) as running
      from ${frameLogs} fl
      join ${frames} f on f.id = fl.frame_id
      where f.account_id = ${accountId}
    )
    delete from ${frameLogs}
    where id in (
      select id from ordered where running > ${frameLogBytes}
    )
  `);
}
