import { and, eq, or, sql, type SQL } from "drizzle-orm";
import { type createDb, frames } from "@frameos-cloud/db";

// Who may use a frame (docs/cloud-frames.md "Projects and sharing").
//
//   owner  — frames.account_id: the account that owns the frame's
//            organization. Its plan counts the frame and its service keys are
//            the ones the frame pulls.
//   member — an account in that organization (organization_members). Uses
//            every frame of every project, the ones added later included.
//   guest  — an account the frame itself was shared with (frame_shares). Uses
//            that frame and sees nothing else of the organization.
//
// There are no finer permissions. What a guest may NOT do is the short list
// of things that are the owner's: delete or re-enroll the frame, move it,
// share it on, and hand the owner's service keys to code (frameForMember
// guards the routes; the key rule is frame-scenes.ts guestKeepsGrants).
//
// Every route that names a frame goes through here, never frames.account_id
// = session: a comparison with the account is a question about the owner
// (quota, keys, export), not about who may open the frame.

type Database = Pick<ReturnType<typeof createDb>, "execute" | "select">;

export type FrameAccess = "owner" | "member" | "guest";

const frameIdPattern = /^[0-9a-f-]{36}$/i;

// Frame ids arrive as raw URL path segments. Postgres throws "invalid input
// syntax for type uuid" on anything else, which surfaces as a 500: screen
// the shape first so a caller's "no such frame" branch answers 404.
export function isFrameId(value: unknown): value is string {
  return typeof value === "string" && frameIdPattern.test(value);
}

function memberOfFramesOrganization(accountId: string): SQL {
  return sql`exists (
    select 1 from "projects" p
    join "organization_members" m on m."organization_id" = p."organization_id"
    where p."id" = ${frames.projectId} and m."account_id" = ${accountId}
  )`;
}

function guestOfFrame(accountId: string): SQL {
  return sql`exists (
    select 1 from "frame_shares" s
    where s."frame_id" = ${frames.id} and s."account_id" = ${accountId}
  )`;
}

/** A WHERE condition over `frames`: the frames this account may use. */
export function framesUsableBy(accountId: string): SQL {
  return or(
    eq(frames.accountId, accountId),
    memberOfFramesOrganization(accountId),
    guestOfFrame(accountId),
  )!;
}

/** The frames this account may use as its owner or a member of its
 *  organization: everything but the frames it is only a guest on. */
export function framesOfOrganizationsOf(accountId: string): SQL {
  return or(
    eq(frames.accountId, accountId),
    memberOfFramesOrganization(accountId),
  )!;
}

/** As what the account uses each of its frames, as a selectable column. */
export function frameAccessColumn(accountId: string) {
  return sql<FrameAccess>`case
    when ${frames.accountId} = ${accountId} then 'owner'
    when ${memberOfFramesOrganization(accountId)} then 'member'
    else 'guest'
  end`;
}

/** The frame, if this account may use it at all. */
export async function usableFrame(
  db: Database,
  accountId: string,
  frameId: string,
) {
  if (!isFrameId(frameId)) {
    return undefined;
  }
  const [frame] = await db
    .select()
    .from(frames)
    .where(and(eq(frames.id, frameId), framesUsableBy(accountId)))
    .limit(1);
  return frame;
}

/** The frame and as what the account uses it. */
export async function frameWithAccess(
  db: Database,
  accountId: string,
  frameId: string,
) {
  if (!isFrameId(frameId)) {
    return undefined;
  }
  const [row] = await db
    .select({ access: frameAccessColumn(accountId), frame: frames })
    .from(frames)
    .where(and(eq(frames.id, frameId), framesUsableBy(accountId)))
    .limit(1);
  return row;
}

/** The frame for its owner or a member of its organization: what guards the
 *  acts a guest has no part in (delete, re-enroll, move, share, key grants). */
export async function frameForMember(
  db: Database,
  accountId: string,
  frameId: string,
) {
  if (!isFrameId(frameId)) {
    return undefined;
  }
  const [frame] = await db
    .select()
    .from(frames)
    .where(and(eq(frames.id, frameId), framesOfOrganizationsOf(accountId)))
    .limit(1);
  return frame;
}

/** For a route only the owner and members may use: the frame, or what to
 *  answer. A guest is told so (403 guest_not_allowed); anybody else gets the
 *  404 an unknown frame gets. */
export async function frameForMemberOr(
  db: Database,
  accountId: string,
  frameId: string,
): Promise<
  | { frame: typeof frames.$inferSelect }
  | { error: "guest_not_allowed" | "invalid_frame"; status: number }
> {
  const frame = await frameForMember(db, accountId, frameId);
  if (frame) {
    return { frame };
  }
  return (await usableFrame(db, accountId, frameId))
    ? { error: "guest_not_allowed", status: 403 }
    : { error: "invalid_frame", status: 404 };
}

/** Whether the account is only a guest on this frame. */
export async function isGuestOnFrame(
  db: Database,
  accountId: string,
  frame: { accountId: string; id: string },
): Promise<boolean> {
  if (frame.accountId === accountId) {
    return false;
  }
  return !(await frameForMember(db, accountId, frame.id));
}

/** The accounts that may use a frame: who its live updates go to. */
export async function accountsUsingFrame(
  db: Database,
  frameId: string,
): Promise<string[]> {
  if (!isFrameId(frameId)) {
    return [];
  }
  const rows = await db.execute<{ account_id: string }>(sql`
    select f."account_id" from "frames" f where f."id" = ${frameId}
    union
    select m."account_id" from "frames" f
      join "projects" p on p."id" = f."project_id"
      join "organization_members" m on m."organization_id" = p."organization_id"
      where f."id" = ${frameId}
    union
    select s."account_id" from "frame_shares" s where s."frame_id" = ${frameId}
  `);
  return [...rows].map((row) => row.account_id);
}

/** What the list and detail routes say beside a frame's summary: as what the
 *  caller uses it and, for a guest, whose it is. (The summary's project_id is
 *  an id and no more to a guest: the projects routes answer them nothing.) */
export async function frameAccessFields(
  db: Database,
  frame: { accountId: string },
  access: FrameAccess,
  // The owners' names when the caller already read them (the list).
  ownerNames?: ReadonlyMap<string, string>,
) {
  if (access !== "guest") {
    return { access };
  }
  let name = ownerNames?.get(frame.accountId);
  if (name === undefined) {
    const rows = await db.execute<{ display_name: string | null }>(
      sql`select "display_name" from "accounts" where "id" = ${frame.accountId}`,
    );
    name = [...rows][0]?.display_name?.trim() || "";
  }
  return { access, shared_by: { name: name || "FrameOS user" } };
}

// --- The frame hub's two questions ---------------------------------------
// The hub routes a frame's live events to the browsers of everybody who
// uses it. It asks for many frames at once and never per event.

/** For these accounts, the frames they use that are another account's:
 *  frame id → those accounts. A frame's owner is on the frame row and needs
 *  no lookup. */
export async function framesSharedWith(
  db: Database,
  accountIds: readonly string[],
): Promise<Map<string, Set<string>>> {
  const shared = new Map<string, Set<string>>();
  if (accountIds.length === 0) {
    return shared;
  }
  const ids = sql.join(
    accountIds.map((id) => sql`${id}`),
    sql`, `,
  );
  const rows = await db.execute<{ account_id: string; frame_id: string }>(sql`
    select f."id" as frame_id, m."account_id" from "organization_members" m
      join "projects" p on p."organization_id" = m."organization_id"
      join "frames" f on f."project_id" = p."id"
      where m."account_id" in (${ids}) and m."account_id" <> f."account_id"
    union
    select s."frame_id", s."account_id" from "frame_shares" s
      where s."account_id" in (${ids})
  `);
  for (const row of rows) {
    let accounts = shared.get(row.frame_id);
    if (!accounts) {
      accounts = new Set();
      shared.set(row.frame_id, accounts);
    }
    accounts.add(row.account_id);
  }
  return shared;
}

/** Of these (frame, account) pairs, the ones where the account may still use
 *  the frame, as `frameId:accountId`. */
export async function pairsStillUsable(
  db: Database,
  pairs: readonly { accountId: string; frameId: string }[],
): Promise<Set<string>> {
  const usable = new Set<string>();
  const asked = pairs.filter(
    (pair) => isFrameId(pair.frameId) && isFrameId(pair.accountId),
  );
  if (asked.length === 0) {
    return usable;
  }
  const values = sql.join(
    asked.map((pair) => sql`(${pair.frameId}::uuid, ${pair.accountId}::uuid)`),
    sql`, `,
  );
  const rows = await db.execute<{ account_id: string; frame_id: string }>(sql`
    select v.frame_id, v.account_id
    from (values ${values}) as v(frame_id, account_id)
    join "frames" f on f."id" = v.frame_id
    where f."account_id" = v.account_id
      or exists (
        select 1 from "projects" p
        join "organization_members" m on m."organization_id" = p."organization_id"
        where p."id" = f."project_id" and m."account_id" = v.account_id
      )
      or exists (
        select 1 from "frame_shares" s
        where s."frame_id" = f."id" and s."account_id" = v.account_id
      )
  `);
  for (const row of rows) {
    usable.add(`${row.frame_id}:${row.account_id}`);
  }
  return usable;
}
