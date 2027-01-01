import { and, asc, eq, gt, inArray, isNull, lt, sql } from "drizzle-orm";
import {
  accounts,
  type createDb,
  frameShares,
  frames,
  invitationFrames,
  invitations,
  organizationMembers,
  organizations,
  projects,
} from "@frameos-cloud/db";
import { getAccountBaseUrl } from "./env";
import { isFrameId } from "./frame-access";
import {
  isUuid,
  maxGuestsPerFrame,
  maxMembersPerOrganization,
  personOf,
} from "./projects";
import { createSecretToken, hashSecret } from "./secrets";

// Invitations and guests (docs/cloud-frames.md "Projects and sharing").
//
// An invitation is a LINK its maker sends by hand: the cloud keeps its hash,
// stores no address and mails nothing. It works once, for seven days, for
// whoever opens it signed in:
//
//   member — joins the organization: every frame of every project.
//   guest  — is put on the frames the link names, and no others.
//
// Whoever holds the link gets what it gives, so it is single use, short
// lived and listed (with a Revoke) until it is used, and who came in by it
// is listed after.

type Database = ReturnType<typeof createDb>;
type Reader = Pick<Database, "execute" | "select">;

export const invitationPrefix = "FRIN";
export const invitationTtlMs = 7 * 24 * 60 * 60 * 1000;
export const maxPendingInvitationsPerOrganization = 50;
export const maxFramesPerInvitation = 50;

export type InvitationKind = "member" | "guest";

export function invitationUrl(token: string): string {
  return new URL(`/invite/${encodeURIComponent(token)}`, getAccountBaseUrl()).toString();
}

export function looksLikeInvitationToken(token: unknown): token is string {
  return (
    typeof token === "string" &&
    token.startsWith(`${invitationPrefix}_`) &&
    token.length <= 128
  );
}

/** Make an invitation. `frameIds` (a guest's) are frames of the organization,
 *  checked by the caller. The token is returned here and never again. */
export async function createInvitation(
  db: Database,
  input: {
    createdByAccountId: string;
    frameIds: string[];
    kind: InvitationKind;
    organizationId: string;
  },
): Promise<
  | { expiresAt: Date; id: string; token: string }
  | { error: "too_many_invitations" }
> {
  const token = createSecretToken(invitationPrefix);
  const expiresAt = new Date(Date.now() + invitationTtlMs);
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select 1 from "organizations" where "id" = ${input.organizationId} for update`,
    );
    // Links nobody used are of no use to anybody once they ran out.
    await tx
      .delete(invitations)
      .where(
        and(
          eq(invitations.organizationId, input.organizationId),
          isNull(invitations.acceptedAt),
          lt(invitations.expiresAt, new Date()),
        ),
      );
    const [pending] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(invitations)
      .where(
        and(
          eq(invitations.organizationId, input.organizationId),
          isNull(invitations.acceptedAt),
        ),
      );
    if ((pending?.count ?? 0) >= maxPendingInvitationsPerOrganization) {
      return { error: "too_many_invitations" as const };
    }
    const [invitation] = await tx
      .insert(invitations)
      .values({
        createdByAccountId: input.createdByAccountId,
        expiresAt,
        kind: input.kind,
        organizationId: input.organizationId,
        tokenHash: hashSecret(token),
      })
      .returning({ id: invitations.id });
    if (input.kind === "guest" && input.frameIds.length > 0) {
      await tx.insert(invitationFrames).values(
        input.frameIds.map((frameId) => ({
          frameId,
          invitationId: invitation!.id,
        })),
      );
    }
    return { expiresAt, id: invitation!.id, token };
  });
}

/** The links of an organization that can still be used. */
export async function pendingInvitations(
  db: Reader,
  organizationId: string,
  // Only the ones for this frame.
  frameId?: string,
) {
  const rows = await db
    .select({
      createdAt: invitations.createdAt,
      createdByDisplayName: accounts.displayName,
      createdByEmail: accounts.primaryEmail,
      createdById: accounts.id,
      expiresAt: invitations.expiresAt,
      id: invitations.id,
      kind: invitations.kind,
    })
    .from(invitations)
    .innerJoin(accounts, eq(accounts.id, invitations.createdByAccountId))
    .where(
      and(
        eq(invitations.organizationId, organizationId),
        isNull(invitations.acceptedAt),
        gt(invitations.expiresAt, new Date()),
        ...(frameId
          ? [
              sql`exists (
                select 1 from "invitation_frames" i
                where i."invitation_id" = ${invitations.id} and i."frame_id" = ${frameId}
              )`,
            ]
          : []),
      ),
    )
    .orderBy(asc(invitations.createdAt), asc(invitations.id));
  const frameRows = rows.length
    ? await db
        .select({
          frameId: frames.id,
          frameName: frames.name,
          invitationId: invitationFrames.invitationId,
        })
        .from(invitationFrames)
        .innerJoin(frames, eq(frames.id, invitationFrames.frameId))
        .where(
          inArray(
            invitationFrames.invitationId,
            rows.map((row) => row.id),
          ),
        )
        .orderBy(asc(frames.name))
    : [];
  return rows.map((row) => ({
    created_at: row.createdAt.toISOString(),
    created_by: personOf({
      accountId: row.createdById,
      displayName: row.createdByDisplayName,
      primaryEmail: row.createdByEmail,
    }).name,
    expires_at: row.expiresAt.toISOString(),
    frames: frameRows
      .filter((frame) => frame.invitationId === row.id)
      .map((frame) => ({ id: frame.frameId, name: frame.frameName })),
    id: row.id,
    kind: row.kind === "member" ? ("member" as const) : ("guest" as const),
  }));
}

/** Take a link back before it is used. */
export async function revokeInvitation(
  db: Database,
  organizationId: string,
  invitationId: string,
): Promise<boolean> {
  if (!isUuid(invitationId)) {
    return false;
  }
  const removed = await db
    .delete(invitations)
    .where(
      and(
        eq(invitations.id, invitationId),
        eq(invitations.organizationId, organizationId),
        isNull(invitations.acceptedAt),
      ),
    )
    .returning({ id: invitations.id });
  return removed.length > 0;
}

async function invitationByToken(db: Reader, token: unknown) {
  if (!looksLikeInvitationToken(token)) {
    return undefined;
  }
  const [row] = await db
    .select({
      invitation: invitations,
      inviterDisplayName: accounts.displayName,
      inviterEmail: accounts.primaryEmail,
      organization: organizations,
    })
    .from(invitations)
    .innerJoin(organizations, eq(organizations.id, invitations.organizationId))
    .innerJoin(accounts, eq(accounts.id, invitations.createdByAccountId))
    .where(
      and(
        eq(invitations.tokenHash, hashSecret(token)),
        // A link is its maker's word for the organization: it is one only
        // while they are in it (removeMember deletes theirs; this is the
        // same rule where the link is used).
        sql`(${organizations.ownerAccountId} = ${invitations.createdByAccountId} or exists (
          select 1 from "organization_members" m
          where m."organization_id" = "invitations"."organization_id"
            and m."account_id" = "invitations"."created_by_account_id"
        ))`,
      ),
    )
    .limit(1);
  return row;
}

async function invitationFrameRows(db: Reader, invitationId: string) {
  return db
    .select({ id: frames.id, name: frames.name })
    .from(invitationFrames)
    .innerJoin(frames, eq(frames.id, invitationFrames.frameId))
    .where(
      and(
        eq(invitationFrames.invitationId, invitationId),
        sql`${frames.status} <> 'revoked'`,
      ),
    )
    .orderBy(asc(frames.name));
}

/** What a link is for, for the page that asks whether to accept it. Says the
 *  inviter's name and the frames' names to whoever holds the link, which is
 *  what the link is: nothing else of the organization. */
export async function invitationPreview(db: Reader, token: unknown) {
  const row = await invitationByToken(db, token);
  if (!row) {
    return undefined;
  }
  const { invitation, organization } = row;
  const status: "pending" | "accepted" | "expired" = invitation.acceptedAt
    ? "accepted"
    : invitation.expiresAt.getTime() <= Date.now()
      ? "expired"
      : "pending";
  return {
    created_by_account_id: invitation.createdByAccountId,
    expires_at: invitation.expiresAt.toISOString(),
    frames:
      invitation.kind === "guest" && status === "pending"
        ? (await invitationFrameRows(db, invitation.id)).map((frame) => ({ name: frame.name }))
        : [],
    invited_by: personOf({
      accountId: invitation.createdByAccountId,
      displayName: row.inviterDisplayName,
      primaryEmail: null,
    }).name,
    kind: invitation.kind === "member" ? ("member" as const) : ("guest" as const),
    organization: { name: organization.name },
    status,
  };
}

export type AcceptedInvitation =
  | {
      frameIds: string[];
      kind: InvitationKind;
      organizationId: string;
      ownerAccountId: string;
    }
  | {
      error:
        | "invalid_invitation"
        | "already_member"
        | "sharing_limit"
        | "nothing_to_share";
    };

/** Use a link: once, by one account. A link that would give its holder
 *  nothing they lack (the organization's own members) is not spent. */
export async function acceptInvitation(
  db: Database,
  token: unknown,
  accountId: string,
): Promise<AcceptedInvitation> {
  return db.transaction(async (tx) => {
    const row = await invitationByToken(tx, token);
    if (!row) {
      return { error: "invalid_invitation" as const };
    }
    const { invitation, organization } = row;
    const [membership] = await tx
      .select({ id: organizationMembers.id })
      .from(organizationMembers)
      .where(
        and(
          eq(organizationMembers.organizationId, organization.id),
          eq(organizationMembers.accountId, accountId),
        ),
      )
      .limit(1);
    if (membership || organization.ownerAccountId === accountId) {
      return { error: "already_member" as const };
    }
    const kind: InvitationKind = invitation.kind === "member" ? "member" : "guest";
    const frameRows = kind === "guest" ? await invitationFrameRows(tx, invitation.id) : [];
    if (kind === "guest" && frameRows.length === 0) {
      // Every frame it named is gone.
      return { error: "nothing_to_share" as const };
    }
    // The single use: one statement, so two holders of one link cannot both
    // get through.
    const now = new Date();
    const spent = await tx
      .update(invitations)
      .set({ acceptedAt: now, acceptedByAccountId: accountId })
      .where(
        and(
          eq(invitations.id, invitation.id),
          isNull(invitations.acceptedAt),
          gt(invitations.expiresAt, now),
        ),
      )
      .returning({ id: invitations.id });
    if (spent.length === 0) {
      return { error: "invalid_invitation" as const };
    }
    if (kind === "member") {
      const [count] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(organizationMembers)
        .where(eq(organizationMembers.organizationId, organization.id));
      if ((count?.count ?? 0) >= maxMembersPerOrganization) {
        throw new SharingLimitError();
      }
      await tx
        .insert(organizationMembers)
        .values({ accountId, organizationId: organization.id, role: "member" })
        .onConflictDoNothing();
      // What they had as a guest is theirs as a member.
      await tx.execute(sql`
        delete from "frame_shares" s using "frames" f, "projects" p
        where s."frame_id" = f."id" and p."id" = f."project_id"
          and p."organization_id" = ${organization.id} and s."account_id" = ${accountId}
      `);
    } else {
      for (const frame of frameRows) {
        const [count] = await tx
          .select({ count: sql<number>`count(*)::int` })
          .from(frameShares)
          .where(eq(frameShares.frameId, frame.id));
        if ((count?.count ?? 0) >= maxGuestsPerFrame) {
          throw new SharingLimitError();
        }
      }
      await tx
        .insert(frameShares)
        .values(
          frameRows.map((frame) => ({
            accountId,
            frameId: frame.id,
            invitedByAccountId: invitation.createdByAccountId,
          })),
        )
        .onConflictDoNothing();
    }
    return {
      frameIds: frameRows.map((frame) => frame.id),
      kind,
      organizationId: organization.id,
      ownerAccountId: organization.ownerAccountId,
    };
  }).catch((error: unknown) => {
    if (error instanceof SharingLimitError) {
      // Rolled back: the link is not spent.
      return { error: "sharing_limit" as const };
    }
    throw error;
  });
}

class SharingLimitError extends Error {}

/** The guests on one frame. */
export async function frameGuests(db: Reader, frameId: string) {
  const rows = await db
    .select({
      accountId: accounts.id,
      displayName: accounts.displayName,
      primaryEmail: accounts.primaryEmail,
      sharedAt: frameShares.createdAt,
    })
    .from(frameShares)
    .innerJoin(accounts, eq(accounts.id, frameShares.accountId))
    .where(eq(frameShares.frameId, frameId))
    .orderBy(asc(frameShares.createdAt), asc(frameShares.id));
  return rows.map((row) => ({
    ...personOf(row),
    shared_at: row.sharedAt.toISOString(),
  }));
}

/** Put somebody the organization already shares with on one more frame: a
 *  guest of another of its frames. Anybody else comes by a link, so nobody
 *  is ever added by an address or an id somebody guessed. */
export async function addKnownGuest(
  db: Database,
  frame: { accountId: string; id: string; projectId: string },
  accountId: string,
  invitedByAccountId: string,
): Promise<"added" | "unknown_person" | "already_member" | "sharing_limit"> {
  if (!isUuid(accountId)) {
    return "unknown_person";
  }
  return db.transaction(async (tx) => {
    const [known] = await tx
      .select({
        // "projects" by its name in both: drizzle writes a lone table's
        // columns without the table, and a bare "organization_id" in these
        // would be the inner table's own.
        guest: sql<boolean>`exists (
          select 1 from "frame_shares" s
          join "frames" f on f."id" = s."frame_id"
          join "projects" theirs on theirs."id" = f."project_id"
          where s."account_id" = ${accountId}
            and theirs."organization_id" = "projects"."organization_id"
        )`,
        member: sql<boolean>`exists (
          select 1 from "organization_members" m
          where m."organization_id" = "projects"."organization_id"
            and m."account_id" = ${accountId}
        )`,
      })
      .from(projects)
      .where(eq(projects.id, frame.projectId))
      .limit(1);
    if (known?.member || accountId === frame.accountId) {
      return "already_member";
    }
    if (!known?.guest) {
      return "unknown_person";
    }
    const [count] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(frameShares)
      .where(eq(frameShares.frameId, frame.id));
    if ((count?.count ?? 0) >= maxGuestsPerFrame) {
      return "sharing_limit";
    }
    await tx
      .insert(frameShares)
      .values({ accountId, frameId: frame.id, invitedByAccountId })
      .onConflictDoNothing();
    return "added";
  });
}

/** Take a guest off a frame, or leave it. */
export async function removeGuest(
  db: Database,
  frameId: string,
  accountId: string,
): Promise<boolean> {
  if (!isFrameId(frameId) || !isUuid(accountId)) {
    return false;
  }
  const removed = await db
    .delete(frameShares)
    .where(and(eq(frameShares.frameId, frameId), eq(frameShares.accountId, accountId)))
    .returning({ id: frameShares.id });
  return removed.length > 0;
}

/** Which of these frames are the organization's own, not revoked. */
export async function framesOfOrganization(
  db: Reader,
  organizationId: string,
  frameIds: string[],
) {
  const ids = [...new Set(frameIds)].filter(isFrameId);
  if (ids.length === 0) {
    return [];
  }
  return db
    .select({ id: frames.id, name: frames.name })
    .from(frames)
    .innerJoin(projects, eq(projects.id, frames.projectId))
    .where(
      and(
        inArray(frames.id, ids),
        eq(projects.organizationId, organizationId),
        sql`${frames.status} <> 'revoked'`,
      ),
    );
}
