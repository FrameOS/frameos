import { and, desc, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import { accounts, createDb, storeScenes } from "@frameos-cloud/db";
import { accountPublisherBadge } from "../../../../../frontend/src/utils/publisherBadge";
import { getScenesBaseUrl } from "./env";
import { sceneCoverHeightAt, sceneCoverWidthAt, sceneHasImageAt } from "./store-listing";
import { offeredColumns, offeredCondition, olderVersionFor } from "./store-offered";

// The public store index in the frameos repository JSON format, shared by the
// unversioned index (/api/store/repository.json) and the per-version ones
// (/api/store/{frameosVersion}/repository.json). A per-version index lists
// each scene at the newest version that FrameOS runs (store-offered.ts), its
// zip and its cover by number when that is not the latest.

type Database = ReturnType<typeof createDb>;

export const storeRepositoryLimit = 500;

export async function buildStoreRepository(
  db: Database,
  { frameosVersion }: { frameosVersion?: string } = {},
) {
  const conditions = [
    eq(storeScenes.visibility, "public"),
    eq(storeScenes.status, "active"),
    gt(storeScenes.latestVersion, 0),
    // A banned publisher's scenes are in no listing (store-ban.ts).
    isNull(accounts.storeBannedAt),
    // Uncategorized scenes stay out of the exported index for now
    // (2026-09-17): the "Other scenes" shelf is where unverified and junk
    // uploads land until someone files them, and frames should not offer
    // those. The store front still lists them; lift this once the shelf is
    // curated.
    isNotNull(storeScenes.category),
  ];
  const older = olderVersionFor(db, frameosVersion);
  const offered = offeredColumns(older);
  if (frameosVersion) {
    conditions.push(offeredCondition(older, frameosVersion));
  }

  const scenes = await db
    .select({
      authorBadge: accounts.publisherBadge,
      authorId: storeScenes.accountId,
      authorName: accounts.displayName,
      authorVerifiedAt: accounts.verifiedPublisherAt,
      category: storeScenes.category,
      createdAt: storeScenes.createdAt,
      description: offered.description,
      downloadCount: storeScenes.downloadCount,
      featuredAt: storeScenes.featuredAt,
      frameosVersion: offered.frameosVersion,
      hasPreview: sceneHasImageAt(offered.version),
      icon: offered.icon,
      id: storeScenes.id,
      isOlder: offered.isOlder,
      name: storeScenes.name,
      previewImageHeight: sceneCoverHeightAt(offered.version),
      previewImageWidth: sceneCoverWidthAt(offered.version),
      riskFlags: offered.riskFlags,
      needs: offered.needs,
      slug: storeScenes.slug,
      tags: storeScenes.tags,
      updatedAt: storeScenes.updatedAt,
      version: offered.version,
    })
    .from(storeScenes)
    .leftJoin(accounts, eq(accounts.id, storeScenes.accountId))
    .leftJoinLateral(older, sql`true`)
    .where(and(...conditions))
    .orderBy(
      sql`${storeScenes.featuredAt} desc nulls last`,
      desc(storeScenes.downloadCount),
      desc(storeScenes.updatedAt),
    )
    .limit(storeRepositoryLimit);

  const baseUrl = getScenesBaseUrl();
  const absolute = (path: string) => new URL(path, baseUrl).toString();
  // The unversioned index sits next to the scene routes, so it can keep the
  // relative "./..." form frameos resolves against the repository URL. A
  // versioned index lives one directory deeper, where "./scenes/…" would
  // resolve inside the version folder — and the frameos backend only rewrites
  // URLs that start with "./" (app/models/repository.py), so "../scenes/…"
  // would leak through unresolved. Versioned indexes therefore emit absolute
  // URLs, exactly like the "my cloud drive" index does.
  const asset = frameosVersion
    ? (path: string) => absolute(`/api/store${path}`)
    : (path: string) => `.${path}`;

  return {
    description: frameosVersion
      ? `Scenes published by the FrameOS community that run on FrameOS ${frameosVersion}`
      : "Scenes published by the FrameOS community",
    name: "FrameOS Cloud store",
    templates: scenes.map((scene) => ({
      // Extra fields (author, flags) are ignored by older frameos installs.
      author: scene.authorName ?? undefined,
      // The publisher's page and the mark they wear (publisherBadge.ts), for
      // the name on a tile. Older frameos installs ignore both.
      authorBadge:
        accountPublisherBadge({
          publisherBadge: scene.authorBadge,
          verifiedPublisherAt: scene.authorVerifiedAt,
        }) ?? undefined,
      authorUrl: absolute(`/publishers/${scene.authorId}`),
      category: scene.category ?? undefined,
      // When the scene was first added, so a client can show the store's
      // latest additions (the frames home); `updated` below is its last
      // change. Older frameos installs ignore extra fields.
      created: scene.createdAt.toISOString(),
      description: scene.description ?? undefined,
      // How many times the scene was installed, so the store pages can show
      // it and sort by it (the index itself comes featured first, then by
      // this count). Older frameos installs ignore extra fields.
      downloads: scene.downloadCount,
      flags: scene.riskFlags.length > 0 ? scene.riskFlags : undefined,
      // What it needs of a frame (sceneNeeds.ts): the store front's badges and filter.
      needs: scene.needs.length > 0 ? scene.needs : undefined,
      frameosVersion: scene.frameosVersion ?? undefined,
      // The scene's own icon (docs/scene-icons.md): one SVG path in a 24 box,
      // which the tiles draw where there is no cover. Older frameos installs
      // ignore extra fields.
      icon: scene.icon ?? undefined,
      id: scene.slug,
      // ?v pins the preview to the published version, making the image URL
      // immutable — the route answers it with a forever cache-control, so
      // the CDN edge serves thumbnails without touching Postgres.
      image: scene.hasPreview
        ? asset(`/scenes/${scene.id}/image?${scene.isOlder ? "version" : "v"}=${scene.version}`)
        : undefined,
      imageHeight: scene.previewImageHeight ?? undefined,
      imageWidth: scene.previewImageWidth ?? undefined,
      name: scene.name,
      // The scene uuid. The /frames workspace needs it to assign a picked
      // scene to a cloud frame (POST /api/frames/{id}/scenes takes store
      // scene ids) and to reach /scenes/{id}/scenes.json without parsing it
      // out of the zip URL; the drive index has carried it for the same
      // reason since it shipped. Older frameos installs ignore extra fields.
      sceneId: scene.id,
      tags: scene.tags.length > 0 ? scene.tags : undefined,
      // When the scene last changed (a new version, a listing edit), so a
      // client can show the latest additions first; the index itself keeps
      // featured scenes first.
      updated: scene.updatedAt.toISOString(),
      // Human-facing scene page ("View store page" in frameos' templates
      // panel); absolute because it lives outside the /api/store/ prefix
      // that the "./" URLs resolve against.
      url: absolute(`/s/${scene.slug}`),
      version: String(scene.version),
      zip: asset(`/scenes/${scene.id}/download${scene.isOlder ? `?version=${scene.version}` : ""}`),
    })),
  };
}
