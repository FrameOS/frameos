import { and, desc, eq, gt, ilike, isNull, or, sql, type SQL } from "drizzle-orm";
import { accounts, createDb, storeScenes } from "@frameos-cloud/db";
import { storePageSize, type StoreBrowseFilters } from "./store-filters";
import { sceneHasImageAt } from "./store-listing";
import { offeredColumns, offeredCondition, olderVersionFor, type OlderVersion } from "./store-offered";

// One definition of "browse the public store": the SQL that applies the
// filters from store-filters.ts, and the row shape the cards need. The store
// front (app/page) server-renders the first page from here and the lazy feed
// (/api/store/browse) appends the next ones through the very same query, so a
// deep link and an infinite scroll can never disagree.

type Database = ReturnType<typeof createDb>;

// Every query that uses these joins `accounts` (for the publisher's name):
// the ban condition reads it, and `older` laterally (store-offered.ts): asked
// for a FrameOS, the store lists each scene at the newest version it runs.
export function storeBrowseConditions(
  filters: StoreBrowseFilters,
  older: OlderVersion,
): SQL[] {
  const conditions: SQL[] = [
    eq(storeScenes.visibility, "public"),
    eq(storeScenes.status, "active"),
    gt(storeScenes.latestVersion, 0),
    // A banned publisher's scenes are in no listing (store-ban.ts).
    isNull(accounts.storeBannedAt),
  ];
  if (filters.query) {
    const pattern = `%${filters.query.replace(/[%_\\]/g, "\\$&")}%`;
    const match = or(
      ilike(storeScenes.name, pattern),
      ilike(storeScenes.description, pattern),
      ilike(accounts.displayName, pattern),
      sql`array_to_string(${storeScenes.tags}, ' ') ilike ${pattern}`,
    );
    if (match) {
      conditions.push(match);
    }
  }
  if (filters.tag) {
    conditions.push(sql`${storeScenes.tags} @> array[${filters.tag}]::text[]`);
  }
  if (filters.category) {
    conditions.push(eq(storeScenes.category, filters.category));
  }
  if (filters.version) {
    conditions.push(offeredCondition(older, filters.version));
  }
  return conditions;
}

export type StoreBrowseRow = {
  category: string | null;
  description: string | null;
  downloadCount: number;
  featuredAt: Date | null;
  frameosVersion: string | null;
  hasPreview: boolean;
  // The scene's icon (docs/scene-icons.md), null for none.
  icon: string | null;
  id: string;
  name: string;
  publisher: string | null;
  riskFlags: string[];
  slug: string;
  tags: string[];
  updatedAt: Date;
  // The version listed: the latest, or the newest one the FrameOS asked
  // about runs (store-offered.ts).
  version: number;
};

// The card payload as it crosses into the browser (Dates become ISO strings).
export type StoreBrowseScene = Omit<
  StoreBrowseRow,
  "featuredAt" | "updatedAt"
> & {
  updatedAt: string;
};

export function serializeStoreScene(row: StoreBrowseRow): StoreBrowseScene {
  const { featuredAt: _featuredAt, updatedAt, ...rest } = row;
  return { ...rest, updatedAt: updatedAt.toISOString() };
}

export async function countStoreScenes(
  db: Database,
  filters: StoreBrowseFilters,
) {
  const older = olderVersionFor(db, filters.version);
  const [counted] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(storeScenes)
    .innerJoin(accounts, eq(accounts.id, storeScenes.accountId))
    .leftJoinLateral(older, sql`true`)
    .where(and(...storeBrowseConditions(filters, older)));
  return counted?.count ?? 0;
}

export async function listStoreScenes(
  db: Database,
  filters: StoreBrowseFilters,
  page: number,
): Promise<StoreBrowseRow[]> {
  const older = olderVersionFor(db, filters.version);
  const offered = offeredColumns(older);
  return db
    .select({
      category: storeScenes.category,
      description: offered.description,
      downloadCount: storeScenes.downloadCount,
      featuredAt: storeScenes.featuredAt,
      frameosVersion: offered.frameosVersion,
      hasPreview: sceneHasImageAt(offered.version),
      icon: offered.icon,
      id: storeScenes.id,
      name: storeScenes.name,
      publisher: accounts.displayName,
      riskFlags: offered.riskFlags,
      slug: storeScenes.slug,
      tags: storeScenes.tags,
      updatedAt: storeScenes.updatedAt,
      version: offered.version,
    })
    .from(storeScenes)
    .innerJoin(accounts, eq(accounts.id, storeScenes.accountId))
    .leftJoinLateral(older, sql`true`)
    .where(and(...storeBrowseConditions(filters, older)))
    .orderBy(
      sql`${storeScenes.featuredAt} desc nulls last`,
      desc(storeScenes.downloadCount),
      desc(storeScenes.updatedAt),
    )
    .limit(storePageSize)
    .offset((page - 1) * storePageSize);
}
