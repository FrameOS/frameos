// The bytes an account deletion must take with it. The rows cascade from
// accounts.id (packages/db/src/schema.ts), but objects in the bucket are not
// rows: left alone they stay until someone runs the sweep, and a deleted
// account's photos would sit on R2 for weeks.
//
// Only objects nobody else can point at are deleted here: the account's
// photos and their thumbnails (random keys, one row each) and its frames'
// snapshot cache (`frames/<frame-id>/cache/...`, one frame's namespace).
// Store scene zips, previews and images are content addressed and may be
// shared with another account's fork; once no row names them the sweep
// timer (scripts/object-store-sweep.sh) collects them.

import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import {
  auditEvents,
  frameAssetFiles,
  frames,
  photoEntries,
  type createDb,
} from "@frameos-cloud/db";
import { logWarn } from "./log";
import { objectStore } from "./object-store";

type Database = ReturnType<typeof createDb>;

/**
 * Every object only this account's rows point at. Read it BEFORE the account
 * row goes: afterwards the rows that name the keys are gone.
 */
export async function accountPrivateObjectKeys(db: Database, accountId: string): Promise<string[]> {
  const photoRows = await db
    .select({ objectKey: photoEntries.objectKey, thumbObjectKey: photoEntries.thumbObjectKey })
    .from(photoEntries)
    .where(eq(photoEntries.accountId, accountId));
  const frameIds = (
    await db.select({ id: frames.id }).from(frames).where(eq(frames.accountId, accountId))
  ).map((row) => row.id);
  const snapshotRows = frameIds.length
    ? await db
        .select({ objectKey: frameAssetFiles.objectKey })
        .from(frameAssetFiles)
        .where(and(inArray(frameAssetFiles.frameId, frameIds), isNotNull(frameAssetFiles.objectKey)))
    : [];
  const keys = new Set<string>();
  for (const row of photoRows) {
    for (const key of [row.objectKey, row.thumbObjectKey]) {
      if (key) {
        keys.add(key);
      }
    }
  }
  for (const row of snapshotRows) {
    if (row.objectKey) {
      keys.add(row.objectKey);
    }
  }
  return [...keys];
}

/**
 * What the account did on frames and in organizations that are not its own
 * is filed in their owners' activity trails (src/lib/audit.ts, docs/
 * cloud-frames.md "Projects and sharing"), and those outlive it: the rows are
 * another account's. The entry stays, the owner's record of what happened to
 * their frame, and stops saying who: the account's id, its sign-in subject
 * and the IP address go. Its own trail is handled as before (account_id goes
 * NULL with the account, pruned by scripts/db-cleanup.sh).
 */
export async function forgetAccountInOtherTrails(db: Database, accountId: string) {
  const anotherAccounts = sql`${auditEvents.accountId} is distinct from ${accountId}`;
  // What sharing files under somebody else. An operator's own actions on an
  // account (app/api/admin) are the operator's record, not this.
  const ofSharing = sql`(${auditEvents.target} ? 'frameId'
    or ${auditEvents.target} ? 'organizationId'
    or ${auditEvents.target} ? 'projectId'
    or ${auditEvents.target} ? 'invitationId')`;
  await db
    .update(auditEvents)
    .set({ actor: { kind: "account" } })
    .where(and(sql`${auditEvents.actor} ->> 'accountId' = ${accountId}`, anotherAccounts, ofSharing));
  // And where it was the one acted on: taken off a frame, removed from an
  // organization. That it happened stays; to whom does not.
  await db
    .update(auditEvents)
    .set({ metadata: sql`${auditEvents.metadata} - 'with_account_id'` })
    .where(
      and(sql`${auditEvents.metadata} ->> 'with_account_id' = ${accountId}`, anotherAccounts, ofSharing),
    );
  await db
    .update(auditEvents)
    .set({ target: sql`${auditEvents.target} - 'accountId'` })
    .where(and(sql`${auditEvents.target} ->> 'accountId' = ${accountId}`, anotherAccounts, ofSharing));
}

/**
 * Delete objects whose rows are already gone. Failures are logged, never
 * thrown: the account is deleted either way, and the sweep collects what is
 * left behind.
 */
export async function deleteErasedObjects(keys: string[]) {
  const pending = [...keys];
  const store = objectStore();
  const worker = async () => {
    for (let key = pending.pop(); key !== undefined; key = pending.pop()) {
      try {
        await store.delete(key);
      } catch (error) {
        logWarn("account.object_delete_failed", {
          error: error instanceof Error ? error.message : String(error),
          objectKey: key,
        });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, pending.length) }, worker));
}
