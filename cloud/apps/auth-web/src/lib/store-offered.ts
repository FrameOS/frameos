import { and, desc, eq, isNull, not, or, sql, type SQL } from "drizzle-orm";
import { createDb, storeScenes, storeSceneVersions } from "@frameos-cloud/db";
import { frameosVersionKey } from "./store-versions";
import { frameosVersionSatisfiesSql } from "./store-versions-sql";

// Which version of a scene a FrameOS is offered: the newest one it runs.
//
// Each version declares its own minimum FrameOS, and the old versions stay
// in the store, so a scene whose newest version needs a newer FrameOS is not
// gone for everyone else: they are listed, sent and installed the newest
// version they can run. Every listing that is told a FrameOS joins
// `olderVersionFor` and reads its version's own facts through
// `offeredColumns`; every install asks `newestSceneVersionFor`. The two must
// pick alike, or a frame taps one version and gets another.

type Database = ReturnType<typeof createDb>;
type Reader = Pick<Database, "select">;

// The older version offered in place of the latest, to join laterally: no
// row when the latest runs on `target` (or no `target` is given: the latest
// is what everybody is listed), and no row when no version does. A yanked
// version is offered to nobody.
export function olderVersionFor(db: Reader, target: string | undefined) {
  return db
    .select({
      description: storeSceneVersions.description,
      frameosVersion: storeSceneVersions.frameosVersion,
      icon: storeSceneVersions.icon,
      listingRecorded: storeSceneVersions.listingRecorded,
      needs: storeSceneVersions.needs,
      riskFlags: storeSceneVersions.riskFlags,
      version: storeSceneVersions.version,
    })
    .from(storeSceneVersions)
    .where(
      target && frameosVersionKey(target)
        ? and(
            eq(storeSceneVersions.sceneId, storeScenes.id),
            isNull(storeSceneVersions.yankedAt),
            not(frameosVersionSatisfiesSql(storeScenes.frameosVersion, target)),
            frameosVersionSatisfiesSql(storeSceneVersions.frameosVersion, target),
          )
        : sql`false`,
    )
    .orderBy(desc(storeSceneVersions.version))
    .limit(1)
    .as("older");
}

export type OlderVersion = ReturnType<typeof olderVersionFor>;

// Has the scene a version for `target`: the latest, or the older one joined.
export function offeredCondition(older: OlderVersion, target: string): SQL {
  return or(
    frameosVersionSatisfiesSql(storeScenes.frameosVersion, target),
    sql`${older.version} is not null`,
  )!;
}

// What the listing says of the version it offers. The name, the shelf and
// the tags are the scene's and stay the row's (a shelf is where the store
// files the scene now, whatever an old version was filed under).
export function offeredColumns(older: OlderVersion) {
  const isOlder = sql`${older.version} is not null`;
  return {
    description: sql<string | null>`case when ${isOlder} and ${older.listingRecorded} then ${older.description} else ${storeScenes.description} end`,
    frameosVersion: sql<string | null>`case when ${isOlder} then ${older.frameosVersion} else ${storeScenes.frameosVersion} end`,
    icon: sql<string | null>`case when ${isOlder} then ${older.icon} else ${storeScenes.icon} end`,
    isOlder: sql<boolean>`${isOlder}`,
    needs: sql<string[]>`coalesce(${older.needs}, ${storeScenes.needs})`,
    riskFlags: sql<string[]>`coalesce(${older.riskFlags}, ${storeScenes.riskFlags})`,
    version: sql<number>`coalesce(${older.version}, ${storeScenes.latestVersion})`,
  };
}

// The same choice for one scene, for what installs it: the number of the
// newest version `target` runs, or null when none does.
export async function newestSceneVersionFor(
  db: Reader,
  sceneId: string,
  target: string | null | undefined,
): Promise<number | null> {
  const [row] = await db
    .select({ version: storeSceneVersions.version })
    .from(storeSceneVersions)
    .where(
      and(
        eq(storeSceneVersions.sceneId, sceneId),
        isNull(storeSceneVersions.yankedAt),
        ...(target ? [frameosVersionSatisfiesSql(storeSceneVersions.frameosVersion, target)] : []),
      ),
    )
    .orderBy(desc(storeSceneVersions.version))
    .limit(1);
  return row?.version ?? null;
}
