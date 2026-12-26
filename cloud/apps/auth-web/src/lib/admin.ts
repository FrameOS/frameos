import {
  and,
  desc,
  eq,
  exists,
  gt,
  ilike,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
} from "drizzle-orm";
import {
  accountIdentities,
  accounts,
  aiReplyReports,
  billingPlans,
  clientBackups,
  connectedBackends,
  createDb,
  frames,
  linkedClients,
  photoEntries,
  photoScanHits,
  photoShares,
  sessions,
  storeSceneReports,
  storeScenes,
  subscriptions,
  backupRuns,
} from "@frameos-cloud/db";
import { grantedPlanProvider } from "@frameos-cloud/ledger";
import { NextResponse } from "next/server";
import { hasDatabaseUrl } from "./env";
import { requireRecentAuth } from "./recent-auth";
import { readSession } from "./session";

export type SuperadminContext =
  | { kind: "unauthenticated" }
  | { kind: "forbidden" }
  | { kind: "reauth_required"; response: NextResponse }
  | { kind: "ok"; accountId: string };

// Every /api/admin/* mutation answers a refusal the same way, and the
// reauth one carries its own payload (which proofs /login/reauth offers).
export function superadminRefusal(
  admin: Exclude<SuperadminContext, { kind: "ok" }>,
): NextResponse {
  if (admin.kind === "reauth_required") {
    return admin.response;
  }
  return NextResponse.json(
    { error: admin.kind },
    { status: admin.kind === "unauthenticated" ? 401 : 403 },
  );
}

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Path parameters naming an account are user-typed strings until proven
// otherwise; a non-uuid here is a 404, not a database error to read.
export function isUuid(value: string): boolean {
  return uuidPattern.test(value);
}

// Superadmin is checked against the accounts row on every request, not a
// session claim, so revoking the flag takes effect immediately.
//
// Superadmin is a property of the person at the keyboard, so only a session
// cookie counts: a personal API token minted by a superadmin must not carry
// the power to grant superadmin, delete accounts or post journal entries
// from a script or a leaked ops box. The nightly accounting job, which used
// to be the one token caller here, now runs on its own job-token kind
// (authenticateJobToken, `billing_nightly`) and never touches this.
//
// Mutations pass `mutation: true`: granting superadmin, deleting an account
// or posting a journal entry is sudo-mode work, so a cookie that has not
// proved its credentials in the last fifteen minutes (recent-auth.ts) is
// sent through /login/reauth first, exactly like revoking a frame. Reads
// (the tables, the pages) stay on the plain session.
export async function getSuperadminContext(
  options: { mutation?: boolean } = {},
): Promise<SuperadminContext> {
  const session = await readSession();
  if (!session?.accountId || !hasDatabaseUrl()) {
    return { kind: "unauthenticated" };
  }
  if (session.apiToken) {
    return { kind: "forbidden" };
  }

  const [account] = await createDb()
    .select({ isSuperadmin: accounts.isSuperadmin })
    .from(accounts)
    .where(eq(accounts.id, session.accountId))
    .limit(1);

  if (!account) {
    return { kind: "unauthenticated" };
  }
  if (!account.isSuperadmin) {
    return { kind: "forbidden" };
  }
  if (options.mutation) {
    const reauth = await requireRecentAuth(createDb(), session.accountId);
    if (reauth) {
      return { kind: "reauth_required", response: reauth };
    }
  }
  return { accountId: session.accountId, kind: "ok" };
}

// "Active vs total" pairs: a backend counts as active until its link is
// revoked; a frame once its enrollment is confirmed (status = active) and
// not revoked. Totals include the revoked rows the owner still sees.
export type ActiveTotal = { active: number; total: number };

export type AdminUserRow = {
  activeSessions: number;
  backupBytes: number;
  backupCount: number;
  createdAt: Date;
  displayName: string | null;
  id: string;
  identities: {
    providerKey: string;
    emailSnapshot: string | null;
    emailVerified: boolean;
  }[];
  frames: ActiveTotal & { connected: number };
  isSuperadmin: boolean;
  backends: ActiveTotal;
  /** The paid plan the account is on now; null on the free plan. */
  paidPlan: {
    /** Set while a cancellation runs to the end of the period paid for. */
    cancelAt: Date | null;
    code: string;
    name: string;
    /** Micros of USD, as a string: bigint does not cross into the client. */
    priceMicros: string;
    /** Who bills it (stripe); null for a plan an operator set by hand. */
    provider: string | null;
  } | null;
  primaryEmail: string | null;
  storeScenes: { public: number; total: number };
};

export type AdminSceneRow = {
  category: string | null;
  downloadCount: number;
  featuredAt: Date | null;
  id: string;
  latestVersion: number;
  name: string;
  openReports: number;
  ownerBannedAt: Date | null;
  ownerEmail: string | null;
  ownerId: string;
  ownerName: string | null;
  ownerPublisherBadge: string | null;
  ownerVerifiedAt: Date | null;
  pulledReason: string | null;
  riskFlags: string[];
  slug: string;
  status: string;
  updatedAt: Date;
  visibility: string;
};

// Every scene in the store — including private ones, because moderation has
// to be able to inspect what an account is hosting, not just what it shows.
export async function listScenesForAdmin(
  db: ReturnType<typeof createDb>,
  query?: string,
): Promise<AdminSceneRow[]> {
  const trimmed = query?.trim();
  const filter = trimmed
    ? or(
        ilike(storeScenes.name, `%${trimmed}%`),
        ilike(storeScenes.slug, `%${trimmed}%`),
        ilike(accounts.primaryEmail, `%${trimmed}%`),
      )
    : undefined;

  return db
    .select({
      category: storeScenes.category,
      downloadCount: storeScenes.downloadCount,
      featuredAt: storeScenes.featuredAt,
      id: storeScenes.id,
      latestVersion: storeScenes.latestVersion,
      name: storeScenes.name,
      openReports: sql<number>`(select count(*) from ${storeSceneReports} where ${storeSceneReports.sceneId} = ${storeScenes.id} and ${storeSceneReports.status} = 'open')::int`,
      ownerBannedAt: accounts.storeBannedAt,
      ownerEmail: accounts.primaryEmail,
      ownerId: accounts.id,
      ownerName: accounts.displayName,
      ownerPublisherBadge: accounts.publisherBadge,
      ownerVerifiedAt: accounts.verifiedPublisherAt,
      pulledReason: storeScenes.pulledReason,
      riskFlags: storeScenes.riskFlags,
      slug: storeScenes.slug,
      status: storeScenes.status,
      updatedAt: storeScenes.updatedAt,
      visibility: storeScenes.visibility,
    })
    .from(storeScenes)
    .innerJoin(accounts, eq(accounts.id, storeScenes.accountId))
    .where(filter)
    .orderBy(desc(storeScenes.updatedAt))
    .limit(200);
}

export type AdminReportRow = {
  createdAt: Date;
  id: string;
  reason: string;
  reporterEmail: string | null;
  sceneId: string;
  sceneName: string | null;
  sceneSlug: string | null;
  sceneStatus: string | null;
};

// The open-reports moderation queue, oldest first so nothing rots at the
// bottom. Resolved reports stay in the table for the audit trail but are not
// listed here.
export async function listOpenReportsForAdmin(
  db: ReturnType<typeof createDb>,
): Promise<AdminReportRow[]> {
  return db
    .select({
      createdAt: storeSceneReports.createdAt,
      id: storeSceneReports.id,
      reason: storeSceneReports.reason,
      reporterEmail: accounts.primaryEmail,
      sceneId: storeSceneReports.sceneId,
      sceneName: storeScenes.name,
      sceneSlug: storeScenes.slug,
      sceneStatus: storeScenes.status,
    })
    .from(storeSceneReports)
    .leftJoin(storeScenes, eq(storeScenes.id, storeSceneReports.sceneId))
    .leftJoin(accounts, eq(accounts.id, storeSceneReports.reporterAccountId))
    .where(eq(storeSceneReports.status, "open"))
    .orderBy(storeSceneReports.createdAt)
    .limit(200);
}

export type AdminAiReplyReportRow = {
  createdAt: Date;
  id: string;
  reason: string;
  reply: string;
  reporterEmail: string | null;
  tool: string | null;
};

// The open reports of what the AI chat wrote (docs/ai-chat.md "Reporting a
// reply"), oldest first. The reply is a private chat's: only these rows, which
// their owner sent us, are ever listed.
export async function listOpenAiReplyReportsForAdmin(
  db: ReturnType<typeof createDb>,
): Promise<AdminAiReplyReportRow[]> {
  return db
    .select({
      createdAt: aiReplyReports.createdAt,
      id: aiReplyReports.id,
      reason: aiReplyReports.reason,
      reply: aiReplyReports.reply,
      reporterEmail: accounts.primaryEmail,
      tool: aiReplyReports.tool,
    })
    .from(aiReplyReports)
    .leftJoin(accounts, eq(accounts.id, aiReplyReports.accountId))
    .where(eq(aiReplyReports.status, "open"))
    .orderBy(aiReplyReports.createdAt)
    .limit(200);
}

export type AdminPhotoScanHitRow = {
  accountEmail: string | null;
  accountId: string | null;
  clientIp: string | null;
  createdAt: Date;
  currentEmail: string | null;
  details: unknown;
  id: number;
  photosSuspendedAt: Date | null;
  scanner: string;
  sha256: string;
};

// Photo scan matches (docs/photos.md "Scanning"), newest first. The email is
// the account's current one when the account still exists, else the one
// recorded with the hit.
export async function listPhotoScanHitsForAdmin(
  db: ReturnType<typeof createDb>,
): Promise<AdminPhotoScanHitRow[]> {
  return db
    .select({
      accountEmail: photoScanHits.accountEmail,
      accountId: photoScanHits.accountId,
      clientIp: photoScanHits.clientIp,
      createdAt: photoScanHits.createdAt,
      currentEmail: accounts.primaryEmail,
      details: photoScanHits.details,
      id: photoScanHits.id,
      photosSuspendedAt: accounts.photosSuspendedAt,
      scanner: photoScanHits.scanner,
      sha256: photoScanHits.sha256,
    })
    .from(photoScanHits)
    .leftJoin(accounts, eq(accounts.id, photoScanHits.accountId))
    .orderBy(desc(photoScanHits.createdAt), desc(photoScanHits.id))
    .limit(200);
}

// A subscription that is a paid plan now, by readAccountPlan's rule: a
// cancelled row, or one whose cancel_at has passed before the nightly job
// tidied it, is no plan. Over subscriptions joined to billing_plans.
function onPaidPlan(now: Date) {
  return and(
    ne(subscriptions.status, "canceled"),
    or(isNull(subscriptions.cancelAt), gt(subscriptions.cancelAt, now)),
    gt(billingPlans.priceMicros, 0n),
  );
}

export type AdminUsersFilter = {
  /**
   * Only the accounts that pay: on a paid plan now that a payment provider
   * bills. Not a plan an operator gave for free (`grantAccountPlan`), and
   * not one an operator set by hand, whose receivable nothing collects.
   */
  paying?: boolean;
};

/** The users list's `plan` parameter: "paying" is its one value. */
export function adminUsersFilterOf(plan: string | null | undefined): AdminUsersFilter {
  return plan?.trim() === "paying" ? { paying: true } : {};
}

export async function listAccountsForAdmin(
  db: ReturnType<typeof createDb>,
  query?: string,
  { paying }: AdminUsersFilter = {},
): Promise<AdminUserRow[]> {
  const now = new Date();
  const trimmed = query?.trim();
  // In the query, not over its rows: the list is the newest 200 accounts,
  // and the subscribers are not all among them.
  const filter = and(
    trimmed
      ? or(
          ilike(accounts.primaryEmail, `%${trimmed}%`),
          ilike(accounts.displayName, `%${trimmed}%`),
        )
      : undefined,
    paying
      ? exists(
          db
            .select({ one: sql`1` })
            .from(subscriptions)
            .innerJoin(billingPlans, eq(billingPlans.code, subscriptions.planCode))
            .where(
              and(
                eq(subscriptions.accountId, accounts.id),
                onPaidPlan(now),
                // A plan set by hand has no provider.
                isNotNull(subscriptions.provider),
                ne(subscriptions.provider, grantedPlanProvider),
              ),
            ),
        )
      : undefined,
  );

  const rows = await db
    .select({
      createdAt: accounts.createdAt,
      displayName: accounts.displayName,
      id: accounts.id,
      isSuperadmin: accounts.isSuperadmin,
      primaryEmail: accounts.primaryEmail,
    })
    .from(accounts)
    .where(filter)
    .orderBy(desc(accounts.createdAt))
    .limit(200);

  if (rows.length === 0) {
    return [];
  }

  const accountIds = rows.map((row) => row.id);
  const identities = await db
    .select({
      accountId: accountIdentities.accountId,
      emailSnapshot: accountIdentities.emailSnapshot,
      emailVerified: accountIdentities.emailVerified,
      providerKey: accountIdentities.providerKey,
    })
    .from(accountIdentities)
    .where(inArray(accountIdentities.accountId, accountIds));

  // linked_clients holds both kinds; a frame's row is counted with the
  // frames below, not here.
  const backendCounts = await db
    .select({
      accountId: linkedClients.accountId,
      active: sql<number>`count(*) filter (where ${linkedClients.revokedAt} is null)::int`,
      total: sql<number>`count(*)::int`,
    })
    .from(linkedClients)
    .where(
      and(
        inArray(linkedClients.accountId, accountIds),
        eq(linkedClients.clientKind, "backend"),
      ),
    )
    .groupBy(linkedClients.accountId);

  const sceneCounts = await db
    .select({
      accountId: storeScenes.accountId,
      public: sql<number>`count(*) filter (where ${storeScenes.visibility} = 'public' and ${storeScenes.status} = 'active')::int`,
      total: sql<number>`count(*)::int`,
    })
    .from(storeScenes)
    .where(inArray(storeScenes.accountId, accountIds))
    .groupBy(storeScenes.accountId);

  const backupTotals = await db
    .select({
      accountId: clientBackups.accountId,
      bytes: sql<number>`coalesce(sum(${clientBackups.sizeBytes}), 0)::int`,
      count: sql<number>`count(*)::int`,
    })
    .from(clientBackups)
    .where(inArray(clientBackups.accountId, accountIds))
    .groupBy(clientBackups.accountId);

  // Every frame row the user still sees in their workspace counts, revoked
  // included — deletion removes the row outright, so "gone" means gone.
  const frameCounts = await db
    .select({
      accountId: frames.accountId,
      active: sql<number>`count(*) filter (where ${frames.status} = 'active')::int`,
      connected: sql<number>`count(*) filter (where ${frames.connected})::int`,
      total: sql<number>`count(*)::int`,
    })
    .from(frames)
    .where(inArray(frames.accountId, accountIds))
    .groupBy(frames.accountId);

  const sessionCounts = await db
    .select({
      accountId: sessions.accountId,
      count: sql<number>`count(*)::int`,
    })
    .from(sessions)
    .where(
      and(
        inArray(sessions.accountId, accountIds),
        isNull(sessions.revokedAt),
        gt(sessions.expiresAt, new Date()),
      ),
    )
    .groupBy(sessions.accountId);

  // The paid plan each account is on now.
  const paidPlans = await db
    .select({
      accountId: subscriptions.accountId,
      cancelAt: subscriptions.cancelAt,
      code: billingPlans.code,
      name: billingPlans.name,
      priceMicros: billingPlans.priceMicros,
      provider: subscriptions.provider,
    })
    .from(subscriptions)
    .innerJoin(billingPlans, eq(billingPlans.code, subscriptions.planCode))
    .where(
      and(inArray(subscriptions.accountId, accountIds), onPaidPlan(now)),
    );

  const identityMap = new Map<string, AdminUserRow["identities"]>();
  for (const identity of identities) {
    const list = identityMap.get(identity.accountId) ?? [];
    list.push({
      emailSnapshot: identity.emailSnapshot,
      emailVerified: identity.emailVerified,
      providerKey: identity.providerKey,
    });
    identityMap.set(identity.accountId, list);
  }
  const backendMap = new Map(
    backendCounts.map((row) => [row.accountId, row]),
  );
  const sceneMap = new Map(
    sceneCounts.map((row) => [row.accountId, row]),
  );
  const backupMap = new Map(
    backupTotals.map((row) => [row.accountId, row]),
  );
  const sessionMap = new Map(
    sessionCounts.map((row) => [row.accountId, row.count]),
  );
  const frameMap = new Map(
    frameCounts.map((row) => [row.accountId, row]),
  );
  const paidPlanMap = new Map(
    paidPlans.map(({ accountId, priceMicros, ...plan }) => [
      accountId,
      { ...plan, priceMicros: priceMicros.toString() },
    ]),
  );

  return rows.map((row) => {
    const backends = backendMap.get(row.id);
    const frameRow = frameMap.get(row.id);
    const scenes = sceneMap.get(row.id);
    return {
      activeSessions: sessionMap.get(row.id) ?? 0,
      backends: {
        active: backends?.active ?? 0,
        total: backends?.total ?? 0,
      },
      backupBytes: backupMap.get(row.id)?.bytes ?? 0,
      backupCount: backupMap.get(row.id)?.count ?? 0,
      createdAt: row.createdAt,
      displayName: row.displayName,
      frames: {
        active: frameRow?.active ?? 0,
        connected: frameRow?.connected ?? 0,
        total: frameRow?.total ?? 0,
      },
      id: row.id,
      identities: identityMap.get(row.id) ?? [],
      isSuperadmin: row.isSuperadmin,
      paidPlan: paidPlanMap.get(row.id) ?? null,
      primaryEmail: row.primaryEmail,
      storeScenes: {
        public: scenes?.public ?? 0,
        total: scenes?.total ?? 0,
      },
    };
  });
}

export type AdminOverview = {
  accounts: { superadmins: number; total: number; last7d: number };
  backends: ActiveTotal & { seen24h: number };
  backups: { bytes: number; count: number };
  // The host's own off-box backups (backup_runs), successful runs only.
  backupRuns: { count: number; last7d: number; lastAt: Date | null; lastBytes: number | null };
  frames: ActiveTotal & { connected: number; pending: number };
  // Scenes' and AI replies' together: /admin/reports lists both.
  openReports: number;
  // The photo libraries (docs/photos.md): what the object store holds for
  // them, and how many albums (folders), photos (files), links and
  // accounts that is.
  photos: { accounts: number; albums: number; bytes: number; files: number; shares: number };
  sessions: number;
  storeScenes: { public: number; pulled: number; total: number };
};

// One number per thing the admin pages list. Seven cheap aggregate queries;
// the page is only ever opened by a superadmin.
export async function getAdminOverview(
  db: ReturnType<typeof createDb>,
): Promise<AdminOverview> {
  const now = new Date();
  const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();

  const [accountRow] = await db
    .select({
      last7d: sql<number>`count(*) filter (where ${accounts.createdAt} > ${weekAgo}::timestamptz)::int`,
      superadmins: sql<number>`count(*) filter (where ${accounts.isSuperadmin})::int`,
      total: sql<number>`count(*)::int`,
    })
    .from(accounts);

  const [backendRow] = await db
    .select({
      active: sql<number>`count(*) filter (where ${linkedClients.revokedAt} is null)::int`,
      seen24h: sql<number>`count(*) filter (where ${linkedClients.revokedAt} is null and ${linkedClients.lastSeenAt} > ${dayAgo}::timestamptz)::int`,
      total: sql<number>`count(*)::int`,
    })
    .from(linkedClients)
    .where(eq(linkedClients.clientKind, "backend"));

  const [frameRow] = await db
    .select({
      active: sql<number>`count(*) filter (where ${frames.status} = 'active')::int`,
      connected: sql<number>`count(*) filter (where ${frames.connected})::int`,
      pending: sql<number>`count(*) filter (where ${frames.status} = 'pending')::int`,
      total: sql<number>`count(*)::int`,
    })
    .from(frames);

  const [backupRow] = await db
    .select({
      bytes: sql<number>`coalesce(sum(${clientBackups.sizeBytes}), 0)::bigint`,
      count: sql<number>`count(*)::int`,
    })
    .from(clientBackups);

  const [backupRunRow] = await db
    .select({
      count: sql<number>`count(*)::int`,
      last7d: sql<number>`count(*) filter (where ${backupRuns.finishedAt} > now() - interval '7 days')::int`,
      lastAt: sql<Date | null>`max(${backupRuns.finishedAt})`,
    })
    .from(backupRuns)
    .where(eq(backupRuns.ok, true));
  const [lastDatabaseRun] = await db
    .select({ bytes: backupRuns.bytes })
    .from(backupRuns)
    .where(and(eq(backupRuns.ok, true), eq(backupRuns.kind, "database")))
    .orderBy(desc(backupRuns.finishedAt))
    .limit(1);

  const [sceneRow] = await db
    .select({
      public: sql<number>`count(*) filter (where ${storeScenes.visibility} = 'public' and ${storeScenes.status} = 'active')::int`,
      pulled: sql<number>`count(*) filter (where ${storeScenes.status} = 'pulled')::int`,
      total: sql<number>`count(*)::int`,
    })
    .from(storeScenes);

  const [reportRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(storeSceneReports)
    .where(eq(storeSceneReports.status, "open"));
  const [aiReportRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(aiReplyReports)
    .where(eq(aiReplyReports.status, "open"));

  const [sessionRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(sessions)
    .where(and(isNull(sessions.revokedAt), gt(sessions.expiresAt, now)));

  const [photoRow] = await db
    .select({
      accounts: sql<number>`count(distinct ${photoEntries.accountId})::int`,
      albums: sql<number>`count(*) filter (where ${photoEntries.kind} = 'folder')::int`,
      bytes: sql<number>`coalesce(sum(${photoEntries.sizeBytes}) filter (where ${photoEntries.kind} = 'file'), 0)::float8`,
      files: sql<number>`count(*) filter (where ${photoEntries.kind} = 'file')::int`,
    })
    .from(photoEntries);
  const [shareRow] = await db.select({ count: sql<number>`count(*)::int` }).from(photoShares);

  return {
    accounts: {
      last7d: accountRow?.last7d ?? 0,
      superadmins: accountRow?.superadmins ?? 0,
      total: accountRow?.total ?? 0,
    },
    backends: {
      active: backendRow?.active ?? 0,
      seen24h: backendRow?.seen24h ?? 0,
      total: backendRow?.total ?? 0,
    },
    backups: {
      bytes: Number(backupRow?.bytes ?? 0),
      count: backupRow?.count ?? 0,
    },
    backupRuns: {
      count: backupRunRow?.count ?? 0,
      last7d: backupRunRow?.last7d ?? 0,
      lastAt: backupRunRow?.lastAt ? new Date(backupRunRow.lastAt) : null,
      lastBytes: lastDatabaseRun?.bytes ?? null,
    },
    frames: {
      active: frameRow?.active ?? 0,
      connected: frameRow?.connected ?? 0,
      pending: frameRow?.pending ?? 0,
      total: frameRow?.total ?? 0,
    },
    openReports: (reportRow?.count ?? 0) + (aiReportRow?.count ?? 0),
    photos: {
      accounts: photoRow?.accounts ?? 0,
      albums: photoRow?.albums ?? 0,
      bytes: Number(photoRow?.bytes ?? 0),
      files: photoRow?.files ?? 0,
      shares: shareRow?.count ?? 0,
    },
    sessions: sessionRow?.count ?? 0,
    storeScenes: {
      public: sceneRow?.public ?? 0,
      pulled: sceneRow?.pulled ?? 0,
      total: sceneRow?.total ?? 0,
    },
  };
}

export type AdminBackendRow = {
  createdAt: Date;
  id: string;
  lastSeenAt: Date | null;
  lastSyncAt: Date | null;
  localOrigin: string | null;
  name: string;
  ownerEmail: string | null;
  ownerId: string;
  ownerName: string | null;
  reportedFrameosVersion: string | null;
  revokedAt: Date | null;
};

// Every linked FrameOS backend across all accounts, most recently seen
// first. Revoked links stay listed (greyed in the table) until the owner
// deletes them.
export async function listBackendsForAdmin(
  db: ReturnType<typeof createDb>,
  query?: string,
): Promise<AdminBackendRow[]> {
  const trimmed = query?.trim();
  const filter = trimmed
    ? or(
        ilike(linkedClients.publicDisplayName, `%${trimmed}%`),
        ilike(linkedClients.localOrigin, `%${trimmed}%`),
        ilike(accounts.primaryEmail, `%${trimmed}%`),
        ilike(accounts.displayName, `%${trimmed}%`),
      )
    : undefined;

  return db
    .select({
      createdAt: linkedClients.createdAt,
      id: linkedClients.id,
      lastSeenAt: linkedClients.lastSeenAt,
      lastSyncAt: connectedBackends.lastSyncAt,
      localOrigin: linkedClients.localOrigin,
      name: linkedClients.publicDisplayName,
      ownerEmail: accounts.primaryEmail,
      ownerId: accounts.id,
      ownerName: accounts.displayName,
      reportedFrameosVersion: connectedBackends.reportedFrameosVersion,
      revokedAt: linkedClients.revokedAt,
    })
    .from(linkedClients)
    .innerJoin(accounts, eq(accounts.id, linkedClients.accountId))
    .leftJoin(
      connectedBackends,
      eq(connectedBackends.linkedClientId, linkedClients.id),
    )
    .where(and(eq(linkedClients.clientKind, "backend"), filter))
    .orderBy(
      sql`${linkedClients.lastSeenAt} desc nulls last`,
      desc(linkedClients.createdAt),
    )
    .limit(200);
}

export type AdminFrameRow = {
  connected: boolean;
  createdAt: Date;
  frameosVersion: string | null;
  hardware: unknown;
  id: string;
  lastSeenAt: Date | null;
  name: string;
  ownerEmail: string | null;
  ownerId: string;
  ownerName: string | null;
  status: string;
};

// Every cloud-managed frame across all accounts: connected ones first, then
// by last contact. Device keys and states are deliberately not selected.
export async function listFramesForAdmin(
  db: ReturnType<typeof createDb>,
  query?: string,
): Promise<AdminFrameRow[]> {
  const trimmed = query?.trim();
  const filter = trimmed
    ? or(
        ilike(frames.name, `%${trimmed}%`),
        ilike(frames.frameosVersion, `%${trimmed}%`),
        ilike(accounts.primaryEmail, `%${trimmed}%`),
        ilike(accounts.displayName, `%${trimmed}%`),
      )
    : undefined;

  return db
    .select({
      connected: frames.connected,
      createdAt: frames.createdAt,
      frameosVersion: frames.frameosVersion,
      hardware: frames.hardware,
      id: frames.id,
      lastSeenAt: frames.lastSeenAt,
      name: frames.name,
      ownerEmail: accounts.primaryEmail,
      ownerId: accounts.id,
      ownerName: accounts.displayName,
      status: frames.status,
    })
    .from(frames)
    .innerJoin(accounts, eq(accounts.id, frames.accountId))
    .where(filter)
    .orderBy(
      desc(frames.connected),
      sql`${frames.lastSeenAt} desc nulls last`,
      desc(frames.createdAt),
    )
    .limit(200);
}
