import { and, desc, eq, inArray, isNotNull, notInArray, sql, type SQL } from "drizzle-orm";
import { accounts, createDb, storeScenes } from "@frameos-cloud/db";
import { sceneAccessFlagIsRisky, type SceneAccessFlag } from "../../../../../frontend/src/utils/sceneAccess";
import { formerCategorySlugs, storeCategories } from "./categories";
import { storeBrowseConditions } from "./store-browse";
import { deviceCoverUrls } from "./store-device-covers";
import { sceneCoverObjectKeyAt, sceneHasImageAt } from "./store-listing";
import { offeredColumns, olderVersionFor, type OlderVersion } from "./store-offered";
import type { StoreBrowseFilters } from "./store-filters";

// The store as a frame reads it (docs/scene-store.md): the Scene store scene
// on a frame fetches a page of scenes at a time. A frame can be an
// ESP32 parsing this in JavaScript with the whole scene running next to it,
// so the answer is small on purpose: a page the size of the app's grid, short
// keys, a description cut to a line or two, the cover as a path, the icon only
// where a scene has one, and no tags or counts. The browser's
// /api/store/browse is the same query with the card's fields.
//
// Only what a frame is offered: public, active, filed under a category (the
// "Other scenes" shelf is where unverified uploads wait, as for the
// repository index), and never a scene whose version runs shell commands,
// which no control plane pushes to a frame. A frame says its FrameOS, and
// each scene is listed at the newest version that runs there, with what that
// version needs and asks for (store-offered.ts).

type Database = ReturnType<typeof createDb>;

export const storeDevicePageSize = 12;
export const storeDeviceMaxPageSize = 24;
const maxNameLength = 80;
const maxByLength = 40;
const maxAboutLength = 140;
const maxDescriptionLength = 280;

export type StoreDeviceScene = {
  id: string;
  name: string;
  category: string | null;
  version: number;
  by: string;
  // The description, cut to a line or two for a card.
  about: string;
  // The cover, as a path on this host (`/api/store/scenes/{id}/image?version=N`):
  // null for a scene without one.
  image: string | null;
  // The cover as a JPEG of at most 512 px, a URL on the store's CDN: what a
  // card needs, a tenth of the cover's bytes or less (store-device-covers.ts).
  // null without a cover, or where the store has no CDN.
  thumb: string | null;
  // The scene's own icon (docs/scene-icons.md): one SVG path in a 0 0 24 24
  // box, filled with the text color, which the app draws where there is no
  // cover. Left out when the scene has none: a frame parses every byte.
  icon?: string;
  // What it needs of a frame (sceneNeeds.ts: fast, touch, keys, linux), left
  // out when nothing.
  needs?: string[];
  // The red permissions its apps ask for (sceneAccess.ts: "assets-write",
  // "frame", ...), left out when none: the store on a frame says what the
  // scene can do there before it is installed.
  asks?: string[];
  // The day it was first public (UTC, "2026-12-21"), in `sort=latest` alone.
  added?: string;
};

export type StoreDeviceSceneInfo = StoreDeviceScene & { description: string };

// What a frame asks beyond the store front's filters: how many a page (its
// grid), a shelf to put first, shelves to leave out, what it cannot do
// (`without=fast` on e-paper, `linux` on an ESP32: docs/scene-store.md "What a
// scene needs") and the needs to put first (`prefer=fast` on an LCD,
// `round` on a round panel, `accelerometer` or `climate` on a frame with one,
// `prefer=fast,round` on both, the first said weighing most). The app before needs asked `prefer=realtime` /
// `exclude=realtime` of the Real time shelf, which was the fast scenes: both
// still mean that.
// `featured=1` is the app's Featured: what an admin featured, then each
// shelf's best by turns, one page (listStoreScenesForDevice).
export type StoreDeviceOptions = {
  limit?: number;
  prefer?: string;
  preferNeeds?: string[];
  exclude?: string[];
  without?: string[];
  featured?: boolean;
  // `sort=latest`, the app's Latest: by when each scene was first public.
  latest?: boolean;
};

const categorySlugs = new Set(storeCategories.map((category) => category.slug));
// The needs a frame can say it lacks: touch and keys never rule a scene out.
const ruledOutNeeds = new Set(["fast", "linux", "video", "sound", "microphone"]);
// The needs a frame can put first, by what it says.
const preferredNeeds: Record<string, string> = {
  fast: "fast",
  realtime: "fast",
  round: "round",
  accelerometer: "accelerometer",
  climate: "climate",
};

export function parseStoreDeviceOptions(params: URLSearchParams): StoreDeviceOptions {
  const limit = Number.parseInt(params.get("limit") ?? "", 10);
  const preferred = (params.get("prefer") ?? "").split(",").map((part) => part.trim());
  const prefer = preferred.find((part) => categorySlugs.has(part)) ?? "";
  const preferNeeds = [
    ...new Set(preferred.map((part) => preferredNeeds[part]).filter((need): need is string => !!need)),
  ];
  const asked = (params.get("exclude") ?? "").split(",").map((slug) => slug.trim());
  const exclude = asked
    .filter((slug) => categorySlugs.has(slug) && !formerCategorySlugs[slug])
    .slice(0, storeCategories.length);
  const without = new Set(
    (params.get("without") ?? "")
      .split(",")
      .map((need) => need.trim())
      .filter((need) => ruledOutNeeds.has(need)),
  );
  if (asked.includes("realtime")) {
    without.add("fast");
  }
  return {
    limit: Number.isFinite(limit) ? Math.min(storeDeviceMaxPageSize, Math.max(1, limit)) : storeDevicePageSize,
    ...(prefer ? { prefer } : {}),
    ...(preferNeeds.length > 0 ? { preferNeeds } : {}),
    exclude,
    without: [...without],
    ...(params.get("featured") === "1" ? { featured: true } : {}),
    ...(params.get("sort") === "latest" ? { latest: true } : {}),
  };
}

function storeDeviceConditions(
  filters: StoreBrowseFilters,
  older: OlderVersion,
  exclude: string[] = [],
  without: string[] = [],
): SQL[] {
  const offered = offeredColumns(older);
  return [
    ...storeBrowseConditions(filters, older),
    isNotNull(storeScenes.category),
    sql`not (${offered.riskFlags} @> array['shell']::text[])`,
    ...(exclude.length > 0 ? [notInArray(storeScenes.category, exclude)] : []),
    ...(without.length > 0 ? [sql`not (${offered.needs} && array[${sql.join(without.map((need) => sql`${need}`), sql`, `)}]::text[])`] : []),
  ];
}

// Cut on a code point, never inside a surrogate pair: what the frame shows
// is drawn glyph by glyph.
function clip(text: string | null | undefined, max: number): string {
  const chars = Array.from((text ?? "").replace(/\s+/g, " ").trim());
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("");
}

type DeviceRow = {
  added: string;
  category: string | null;
  needs: string[];
  riskFlags: string[];
  coverKey: string | null;
  description: string | null;
  hasPreview: boolean;
  icon: string | null;
  id: string;
  version: number;
  name: string;
  publisher: string | null;
};

function deviceScene(row: DeviceRow, thumb: string | null): StoreDeviceScene {
  const asks = row.riskFlags.filter((flag) => sceneAccessFlagIsRisky(flag as SceneAccessFlag));
  return {
    about: clip(row.description, maxAboutLength),
    by: clip(row.publisher, maxByLength),
    category: row.category,
    id: row.id,
    // Versioned, so a frame that keeps covers keeps them by this path.
    image: row.hasPreview ? `/api/store/scenes/${row.id}/image?version=${row.version}` : null,
    name: clip(row.name, maxNameLength),
    thumb,
    version: row.version,
    ...(row.icon ? { icon: row.icon } : {}),
    ...(row.needs.length > 0 ? { needs: row.needs } : {}),
    ...(asks.length > 0 ? { asks } : {}),
  };
}

// When a scene was first public (0093); a row nothing stamped, when it was made.
const addedAt = sql`coalesce(${storeScenes.publishedAt}, ${storeScenes.createdAt})`;

async function deviceScenes(rows: DeviceRow[]): Promise<StoreDeviceScene[]> {
  const thumbs = await deviceCoverUrls(rows.map((row) => (row.hasPreview ? row.coverKey : null)));
  return rows.map((row, index) => deviceScene(row, thumbs[index] ?? null));
}

function deviceColumns(older: OlderVersion) {
  const offered = offeredColumns(older);
  return {
    added: sql<string>`to_char(${addedAt} at time zone 'UTC', 'YYYY-MM-DD')`,
    category: storeScenes.category,
    coverKey: sceneCoverObjectKeyAt(offered.version),
    description: offered.description,
    hasPreview: sceneHasImageAt(offered.version),
    icon: offered.icon,
    id: storeScenes.id,
    name: storeScenes.name,
    needs: offered.needs,
    publisher: accounts.displayName,
    riskFlags: offered.riskFlags,
    version: offered.version,
  };
}

// The app's Featured (`featured=1`, no search and no shelf): what an admin
// featured, newest first, then the best of each shelf by turns, the shelves
// in the store front's order: each one's first, then each one's second, and
// so on, so the page shows the store's range rather than its most
// downloaded shelf. A shelf's best is what the frame puts first (`prefer`:
// the fast scenes on an LCD), then the most downloaded. One page, no more:
// before it was every scene in the store, the fast ones first (2026-11-25).
async function featuredForDevice(
  db: Database,
  filters: StoreBrowseFilters,
  options: StoreDeviceOptions,
  size: number,
): Promise<StoreDeviceScene[]> {
  const older = olderVersionFor(db, filters.version);
  const { needs } = offeredColumns(older);
  const needsFirst = (options.preferNeeds ?? []).map((need) => sql`(${need} = any(${needs})) desc`);
  const rank = sql<number>`row_number() over (partition by ${storeScenes.category} order by ${sql.join(
    [...needsFirst, sql`${storeScenes.downloadCount} desc`, sql`${storeScenes.updatedAt} desc`, sql`${storeScenes.id}`],
    sql`, `,
  )})`;
  const shelves = sql`array[${sql.join(
    storeCategories.map((category) => sql`${category.slug}`),
    sql`, `,
  )}]::text[]`;
  const ranked = db
    .select({
      id: storeScenes.id,
      category: storeScenes.category,
      featuredAt: storeScenes.featuredAt,
      rank: rank.as("rank"),
    })
    .from(storeScenes)
    .innerJoin(accounts, eq(accounts.id, storeScenes.accountId))
    .leftJoinLateral(older, sql`true`)
    .where(and(...storeDeviceConditions(filters, older, options.exclude, options.without)))
    .as("ranked");
  const picked = await db
    .select({ id: ranked.id })
    .from(ranked)
    .orderBy(
      sql`(${ranked.featuredAt} is not null) desc`,
      sql`${ranked.featuredAt} desc nulls last`,
      ranked.rank,
      sql`array_position(${shelves}, ${ranked.category}) nulls last`,
      ranked.id,
    )
    .limit(size);
  if (picked.length === 0) {
    return [];
  }
  const ids = picked.map((row) => row.id);
  const rows = await db
    .select(deviceColumns(older))
    .from(storeScenes)
    .innerJoin(accounts, eq(accounts.id, storeScenes.accountId))
    .leftJoinLateral(older, sql`true`)
    .where(inArray(storeScenes.id, ids));
  const byId = new Map(rows.map((row) => [row.id, row]));
  return deviceScenes(ids.map((id) => byId.get(id)).filter((row): row is DeviceRow => !!row));
}

export async function listStoreScenesForDevice(
  db: Database,
  filters: StoreBrowseFilters,
  page: number,
  options: StoreDeviceOptions = {},
): Promise<{ scenes: StoreDeviceScene[]; more: boolean }> {
  const size = options.limit ?? storeDevicePageSize;
  if (options.featured && !filters.query && !filters.category && !filters.tag) {
    return { more: false, scenes: page === 1 ? await featuredForDevice(db, filters, options, size) : [] };
  }
  // One row past the page says whether there is another, without a count.
  const older = olderVersionFor(db, filters.version);
  const { needs } = offeredColumns(older);
  const rows = await db
    .select(deviceColumns(older))
    .from(storeScenes)
    .innerJoin(accounts, eq(accounts.id, storeScenes.accountId))
    .leftJoinLateral(older, sql`true`)
    .where(and(...storeDeviceConditions(filters, older, options.exclude, options.without)))
    .orderBy(
      ...(options.latest ? [sql`${addedAt} desc`, storeScenes.id] : []),
      ...(options.prefer ? [sql`(${storeScenes.category} = ${options.prefer}) desc`] : []),
      ...(options.preferNeeds ?? []).map((need) => sql`(${need} = any(${needs})) desc`),
      sql`${storeScenes.featuredAt} desc nulls last`,
      desc(storeScenes.downloadCount),
      desc(storeScenes.updatedAt),
      storeScenes.id,
    )
    .limit(size + 1)
    .offset((page - 1) * size);
  const listed = rows.slice(0, size);
  const scenes = await deviceScenes(listed);
  return {
    more: rows.length > size,
    scenes: options.latest ? scenes.map((scene, index) => ({ ...scene, added: listed[index]!.added })) : scenes,
  };
}

// One scene a frame may be offered, with a short description: what the frame
// shows for an installed store scene, and the version an update would bring
// (with `version`, the frame's FrameOS: the newest one that runs there).
export async function storeSceneForDevice(
  db: Database,
  sceneId: string,
  version = "",
): Promise<StoreDeviceSceneInfo | null> {
  const older = olderVersionFor(db, version);
  const [row] = await db
    .select(deviceColumns(older))
    .from(storeScenes)
    .innerJoin(accounts, eq(accounts.id, storeScenes.accountId))
    .leftJoinLateral(older, sql`true`)
    .where(and(eq(storeScenes.id, sceneId), ...storeDeviceConditions({ category: "", query: "", tag: "", version }, older)))
    .limit(1);
  if (!row) {
    return null;
  }
  const [scene] = await deviceScenes([row]);
  return { ...scene!, description: clip(row.description, maxDescriptionLength) };
}

// The shelves, in the store front's order, as slug and title, and `layout:
// true` on a layouts' shelf (the app's Layouts side, docs/scene-store.md).
// A shelf whose scenes all need what the frame says it lacks (Video on an
// ESP32, `without=video`) is left out: it would always be empty there.
export function storeDeviceCategories(
  without: readonly string[] = [],
): { slug: string; title: string; layout?: true }[] {
  const lacking = new Set(without);
  return storeCategories
    .filter((category) => !category.needs || !lacking.has(category.needs))
    .map((category) => ({
      slug: category.slug,
      title: category.title,
      ...(category.kind === "layout" ? { layout: true as const } : {}),
    }));
}
