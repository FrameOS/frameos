import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  accounts,
  type createDb,
  frameEnrollmentTokens,
  frameShares,
  frames,
  invitations,
  organizationMembers,
  organizations,
  projects,
} from "@frameos-cloud/db";

// Organizations and projects (docs/cloud-frames.md "Projects and sharing").
//
// An organization owns frames; its ONE owner account pays for them and holds
// their service keys. Its members use everything in it. A project is a
// folder of frames inside it: it groups and shares nothing. Somebody who
// should have one frame and no more is a guest on that frame
// (frame-access.ts, sharing.ts), not a member.
//
// There are no roles beyond owner and member, and a member may do whatever
// the owner may, but for removing the owner.

type Database = ReturnType<typeof createDb>;
type Reader = Pick<Database, "execute" | "select">;

export const maxNameLength = 80;
export const maxProjectsPerOrganization = 50;
export const maxMembersPerOrganization = 100;
export const maxGuestsPerFrame = 50;

const idPattern = /^[0-9a-f-]{36}$/i;

/** Ids arrive in URLs and JSON: screen the shape before Postgres sees it. */
export function isUuid(value: unknown): value is string {
  return typeof value === "string" && idPattern.test(value);
}

/** A name somebody typed, trimmed; undefined when it is no name. */
export function cleanName(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const name = value.replace(/\s+/g, " ").trim();
  return name.length > 0 && name.length <= maxNameLength ? name : undefined;
}

/** How one account is shown to another it shares something with. */
export function personOf(row: {
  accountId: string;
  displayName: string | null;
  primaryEmail: string | null;
}) {
  return {
    account_id: row.accountId,
    email: row.primaryEmail,
    name: row.displayName?.trim() || row.primaryEmail || "FrameOS user",
  };
}

/** The account's own organization and its first project, made if they are
 *  not there: the SQL function of migration 0098, the one place that makes
 *  them (a frame inserted without a project gets it from the same). */
export async function personalProjectId(
  db: Pick<Database, "execute">,
  accountId: string,
): Promise<string> {
  const rows = await db.execute<{ project_id: string | null }>(
    sql`select "frameos_personal_project"(${accountId}) as project_id`,
  );
  const projectId = [...rows][0]?.project_id;
  if (!projectId) {
    throw new Error("personal_project_failed");
  }
  return projectId;
}

/** Whether anything was ever shared with the account or made for it: an
 *  account that came by an invitation gets no organization of its own until
 *  it asks for one (it adds a frame, or makes a project). */
async function hasAnythingShared(db: Reader, accountId: string): Promise<boolean> {
  const rows = await db.execute<{ shared: boolean }>(sql`
    select (
      exists (select 1 from "organization_members" m where m."account_id" = ${accountId})
      or exists (select 1 from "frame_shares" s where s."account_id" = ${accountId})
    ) as shared
  `);
  return [...rows][0]?.shared === true;
}

// A project as GET /api/projects lists it: the self-hosted backend's shape
// (id, name, organization), with how many frames are in it.
export type WorkspaceProject = {
  frame_count: number;
  id: string;
  name: string;
  organization: { id: string; name: string };
};
export type WorkspaceOrganization = {
  id: string;
  name: string;
  owner: { name: string };
  personal: boolean;
  role: "owner" | "member";
};

/** Every organization the account is in, their projects, and how many
 *  frames are shared with it from outside them. An account nothing was ever
 *  shared with gets its own organization here, the first time it looks. */
export async function workspaceForAccount(db: Database, accountId: string) {
  if (!(await hasAnythingShared(db, accountId))) {
    await personalProjectId(db, accountId);
  }
  const memberships = await db
    .select({
      id: organizations.id,
      name: organizations.name,
      ownerAccountId: organizations.ownerAccountId,
      ownerDisplayName: accounts.displayName,
      personal: organizations.personal,
      role: organizationMembers.role,
    })
    .from(organizationMembers)
    .innerJoin(organizations, eq(organizations.id, organizationMembers.organizationId))
    .innerJoin(accounts, eq(accounts.id, organizations.ownerAccountId))
    .where(eq(organizationMembers.accountId, accountId))
    .orderBy(asc(organizations.createdAt), asc(organizations.id));
  const organizationIds = memberships.map((row) => row.id);
  const projectRows = organizationIds.length
    ? await db
        .select({
          // The column by its name: drizzle writes a lone table's columns
          // without the table, and `"id"` here would be the frame's.
          frameCount: sql<number>`(
            select count(*)::int from "frames" f
            where f."project_id" = "projects"."id" and f."status" <> 'revoked'
          )`,
          id: projects.id,
          name: projects.name,
          organizationId: projects.organizationId,
        })
        .from(projects)
        .where(inArray(projects.organizationId, organizationIds))
        .orderBy(asc(projects.createdAt), asc(projects.id))
    : [];
  const [shared] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(frameShares)
    .innerJoin(frames, eq(frames.id, frameShares.frameId))
    .where(
      and(
        eq(frameShares.accountId, accountId),
        // A frame of an organization the account is in is not "shared with
        // me": it is in one of its projects already.
        sql`not exists (
          select 1 from "projects" p
          join "organization_members" m on m."organization_id" = p."organization_id"
          where p."id" = ${frames.projectId} and m."account_id" = ${accountId}
        )`,
      ),
    );
  // Its own organization first, then the others in the order they were made.
  const own = memberships.filter((row) => row.ownerAccountId === accountId);
  const others = memberships.filter((row) => row.ownerAccountId !== accountId);
  const ordered = [...own, ...others];
  const listed: WorkspaceOrganization[] = ordered.map((row) => ({
    id: row.id,
    name: row.name,
    owner: {
      name: personOf({
        accountId: row.ownerAccountId,
        displayName: row.ownerDisplayName,
        primaryEmail: null,
      }).name,
    },
    personal: row.personal,
    role: row.ownerAccountId === accountId ? "owner" : "member",
  }));
  const listedProjects: WorkspaceProject[] = ordered.flatMap((row) =>
    projectRows
      .filter((project) => project.organizationId === row.id)
      .map((project) => ({
        frame_count: project.frameCount,
        id: project.id,
        name: project.name,
        organization: { id: row.id, name: row.name },
      })),
  );
  return {
    organizations: listed,
    projects: listedProjects,
    shared_frame_count: shared?.count ?? 0,
  };
}

/** The organization, if the account is in it. */
export async function organizationForMember(
  db: Reader,
  accountId: string,
  organizationId: string,
) {
  if (!isUuid(organizationId)) {
    return undefined;
  }
  const [row] = await db
    .select({ organization: organizations })
    .from(organizations)
    .innerJoin(
      organizationMembers,
      eq(organizationMembers.organizationId, organizations.id),
    )
    .where(
      and(
        eq(organizations.id, organizationId),
        eq(organizationMembers.accountId, accountId),
      ),
    )
    .limit(1);
  return row?.organization;
}

/** The project and its organization, if the account is in that organization. */
export async function projectForMember(
  db: Reader,
  accountId: string,
  projectId: string,
) {
  if (!isUuid(projectId)) {
    return undefined;
  }
  const [row] = await db
    .select({ organization: organizations, project: projects })
    .from(projects)
    .innerJoin(organizations, eq(organizations.id, projects.organizationId))
    .innerJoin(
      organizationMembers,
      eq(organizationMembers.organizationId, organizations.id),
    )
    .where(
      and(eq(projects.id, projectId), eq(organizationMembers.accountId, accountId)),
    )
    .limit(1);
  return row;
}

/** A new project. In the account's own organization when none is named: an
 *  account that had no organization gets one whose first project this is. */
export async function createProject(
  db: Database,
  accountId: string,
  input: { name: string; organizationId?: string | undefined },
): Promise<
  | { project: typeof projects.$inferSelect }
  | { error: "invalid_organization" | "too_many_projects" }
> {
  return db.transaction(async (tx) => {
    let organizationId = input.organizationId;
    if (organizationId) {
      if (!(await organizationForMember(tx, accountId, organizationId))) {
        return { error: "invalid_organization" as const };
      }
    } else {
      const [own] = await tx
        .select({ id: organizations.id })
        .from(organizations)
        .where(
          and(eq(organizations.ownerAccountId, accountId), eq(organizations.personal, true)),
        )
        .limit(1);
      if (!own) {
        // Its organization comes with a first project: that is this one.
        const firstId = await personalProjectId(tx, accountId);
        const [renamed] = await tx
          .update(projects)
          .set({ name: input.name, updatedAt: new Date() })
          .where(eq(projects.id, firstId))
          .returning();
        return { project: renamed! };
      }
      organizationId = own.id;
    }
    // One at a time an organization, so two requests cannot both be the last
    // project under the limit.
    await tx.execute(
      sql`select 1 from "organizations" where "id" = ${organizationId} for update`,
    );
    const [count] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(projects)
      .where(eq(projects.organizationId, organizationId));
    if ((count?.count ?? 0) >= maxProjectsPerOrganization) {
      return { error: "too_many_projects" as const };
    }
    const [project] = await tx
      .insert(projects)
      .values({ name: input.name, organizationId })
      .returning();
    return { project: project! };
  });
}

export async function renameProject(db: Database, projectId: string, name: string) {
  const [project] = await db
    .update(projects)
    .set({ name, updatedAt: new Date() })
    .where(eq(projects.id, projectId))
    .returning();
  return project;
}

export async function renameOrganization(
  db: Database,
  organizationId: string,
  name: string,
) {
  const [organization] = await db
    .update(organizations)
    .set({ name, updatedAt: new Date() })
    .where(eq(organizations.id, organizationId))
    .returning();
  return organization;
}

/** Delete a project that has no frame in it and is not its organization's
 *  last: frames are moved out first, never deleted with their folder (the
 *  database refuses that too). */
export async function deleteProject(
  db: Database,
  project: { id: string; organizationId: string },
): Promise<"deleted" | "project_not_empty" | "last_project"> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select 1 from "organizations" where "id" = ${project.organizationId} for update`,
    );
    const [held] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(frames)
      .where(eq(frames.projectId, project.id));
    if ((held?.count ?? 0) > 0) {
      return "project_not_empty";
    }
    const [siblings] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(projects)
      .where(eq(projects.organizationId, project.organizationId));
    if ((siblings?.count ?? 0) <= 1) {
      return "last_project";
    }
    await tx.delete(projects).where(eq(projects.id, project.id));
    return "deleted";
  });
}

/** Put a frame in another project of the organization it is in. Another
 *  organization would be another owner (its plan, its keys, the frame's
 *  link): that is not a move, and is not offered. */
export async function moveFrameToProject(
  db: Database,
  frame: { id: string; projectId: string },
  project: { id: string; organizationId: string },
): Promise<"moved" | "other_organization"> {
  const [current] = await db
    .select({ organizationId: projects.organizationId })
    .from(projects)
    .where(eq(projects.id, frame.projectId))
    .limit(1);
  if (!current || current.organizationId !== project.organizationId) {
    return "other_organization";
  }
  await db
    .update(frames)
    .set({ projectId: project.id, updatedAt: new Date() })
    .where(eq(frames.id, frame.id));
  return "moved";
}

/** Everybody in an organization: its members, and the guests on its frames
 *  with the frames each one has. */
export async function organizationPeople(db: Reader, organizationId: string) {
  const memberRows = await db
    .select({
      accountId: accounts.id,
      displayName: accounts.displayName,
      joinedAt: organizationMembers.createdAt,
      primaryEmail: accounts.primaryEmail,
      role: organizationMembers.role,
    })
    .from(organizationMembers)
    .innerJoin(accounts, eq(accounts.id, organizationMembers.accountId))
    .where(eq(organizationMembers.organizationId, organizationId))
    .orderBy(asc(organizationMembers.createdAt), asc(organizationMembers.id));
  const guestRows = await db
    .select({
      accountId: accounts.id,
      displayName: accounts.displayName,
      frameId: frames.id,
      frameName: frames.name,
      primaryEmail: accounts.primaryEmail,
      sharedAt: frameShares.createdAt,
    })
    .from(frameShares)
    .innerJoin(frames, eq(frames.id, frameShares.frameId))
    .innerJoin(projects, eq(projects.id, frames.projectId))
    .innerJoin(accounts, eq(accounts.id, frameShares.accountId))
    .where(eq(projects.organizationId, organizationId))
    .orderBy(asc(frameShares.createdAt), asc(frameShares.id));
  const memberIds = new Set(memberRows.map((row) => row.accountId));
  const guests = new Map<
    string,
    ReturnType<typeof personOf> & { frames: { id: string; name: string }[] }
  >();
  for (const row of guestRows) {
    if (memberIds.has(row.accountId)) {
      // Became a member since: everything is theirs already.
      continue;
    }
    const guest = guests.get(row.accountId) ?? { ...personOf(row), frames: [] };
    guest.frames.push({ id: row.frameId, name: row.frameName });
    guests.set(row.accountId, guest);
  }
  return {
    guests: [...guests.values()],
    members: memberRows.map((row) => ({
      ...personOf(row),
      joined_at: row.joinedAt.toISOString(),
      role: row.role === "owner" ? ("owner" as const) : ("member" as const),
    })),
  };
}

/** Take a member out of an organization (or leave it). Never its owner: the
 *  frames are that account's. What they made to let others in goes with
 *  them: the invitation links nobody used yet, and the claim tokens that
 *  would still enroll a device as a frame of the owner's. */
export async function removeMember(
  db: Database,
  organization: { id: string; ownerAccountId: string },
  accountId: string,
): Promise<"removed" | "is_owner" | "not_a_member"> {
  if (accountId === organization.ownerAccountId) {
    return "is_owner";
  }
  return db.transaction(async (tx) => {
    const removed = await tx
      .delete(organizationMembers)
      .where(
        and(
          eq(organizationMembers.organizationId, organization.id),
          eq(organizationMembers.accountId, accountId),
        ),
      )
      .returning({ id: organizationMembers.id });
    if (removed.length === 0) {
      return "not_a_member" as const;
    }
    await tx
      .delete(invitations)
      .where(
        and(
          eq(invitations.organizationId, organization.id),
          eq(invitations.createdByAccountId, accountId),
          isNull(invitations.acceptedAt),
        ),
      );
    await tx
      .delete(frameEnrollmentTokens)
      .where(
        and(
          eq(frameEnrollmentTokens.accountId, organization.ownerAccountId),
          eq(frameEnrollmentTokens.mintedByAccountId, accountId),
          // A used one is the record of a frame that enrolled.
          isNull(frameEnrollmentTokens.usedAt),
        ),
      );
    return "removed" as const;
  });
}

/** The organization a frame is in. */
export async function organizationOfFrame(
  db: Reader,
  frame: { projectId: string },
) {
  const [row] = await db
    .select({ organization: organizations, project: projects })
    .from(projects)
    .innerJoin(organizations, eq(organizations.id, projects.organizationId))
    .where(eq(projects.id, frame.projectId))
    .limit(1);
  return row;
}
