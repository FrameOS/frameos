import { and, eq, isNull, max, ne, sql } from "drizzle-orm";
import {
  type createDb,
  storeSceneVersionImages,
  storeSceneVersions,
  storeScenes,
} from "@frameos-cloud/db";
import { blobNamespaces, blobSha256, storeBlob, type StoredBlob } from "./blobs";
import { isLayoutCategory } from "./categories";
import { ruleTags } from "./store-classify";
import type { SceneListing } from "./store-listing";
import {
  readStoreImage,
  sameImageSet,
  type StoreImage,
} from "./store-images";
import {
  maxSceneZipBytes,
  rebuildZip,
  validateSceneZip,
  type ValidatedSceneZip,
} from "./store";

type Database =
  | ReturnType<typeof createDb>
  | Parameters<Parameters<ReturnType<typeof createDb>["transaction"]>[0]>[0];

// The one place a version is written. Every path that publishes — the
// editor's Save, a zip upload, a linked backend's push, a fork, the AI's
// save_scene — ends here, so a version always records the same three
// things: the zip, the listing it was published with, and its image set,
// with the scene row projected from it in the same transaction. What the zip
// itself says (its risk flags, its icon, its needs) is read here from `validated`, so
// no path can publish a version without it.

/** Make the zip's single cover (image.jpg) the set's position 0 — the
 * interchange format knows one image, and a download must show what the
 * page shows. Leaves the zip alone when it already does. Returns the bytes
 * to publish, or the error code. */
export async function alignZipCover(
  content: Buffer,
  validated: ValidatedSceneZip,
  images: readonly StoreImage[],
): Promise<
  | { content: Buffer; validated: ValidatedSceneZip }
  | { error: "invalid_scene_zip" | "scene_too_large" | "image_not_found" | string }
> {
  const cover = images[0];
  const currentSha = validated.previewImage ? blobSha256(validated.previewImage) : undefined;
  if ((cover?.sha256 ?? undefined) === currentSha) {
    return { content, validated };
  }
  const coverBytes = cover ? await readStoreImage(cover) : undefined;
  if (cover && !coverBytes) {
    return { error: "image_not_found" };
  }
  const rebuilt = rebuildZip(content, { previewImage: coverBytes ?? null });
  if (!rebuilt) {
    return { error: "invalid_scene_zip" };
  }
  if (rebuilt.length > maxSceneZipBytes) {
    return { error: "scene_too_large" };
  }
  const revalidated = validateSceneZip(rebuilt);
  if (!revalidated.ok) {
    return { error: revalidated.error };
  }
  return { content: rebuilt, validated: revalidated.value };
}

export type WriteVersionInput = {
  sceneId: string;
  version: number;
  /** The final zip bytes, already validated (`validated` is their result). */
  content: Buffer;
  validated: ValidatedSceneZip;
  /** The listing this version records — and projects onto the scene row. */
  listing: SceneListing;
  /** The ordered image set, all registered. */
  images: readonly StoreImage[];
  message?: string | null | undefined;
  publishedByLinkedClientId?: string | undefined;
  /** Extra scene-row updates published alongside (name, visibility…).
   *  `shareToken: null` turns the sharing link off with the version that
   *  needs it off (store-photo-links.ts). */
  rowChanges?: Partial<{
    linkedClientId: string | null;
    name: string;
    shareToken: null;
    visibility: string;
  }>;
};

/** Stores the zip (outside the transaction: a network call must not pin a
 * connection) then writes the version, its links and the row projection
 * atomically. */
export async function writeSceneVersion(
  db: Database,
  input: WriteVersionInput,
): Promise<
  | { stored: StoredBlob; updated: typeof storeScenes.$inferSelect }
  | { error: "scene_update_failed" }
> {
  const stored = await storeBlob(
    blobNamespaces.sceneVersion,
    input.content,
    "application/zip",
    { extension: "zip" },
  );
  // A scene that names one of the store's categories (its settings.category,
  // by title) is filed under it, so the shelf and the scene agree; a layout
  // always goes on its kind's shelf (validateSceneZip says which); otherwise
  // the listing's category stands, unless it is a layout's and this is none.
  const category =
    input.validated.sceneCategory ??
    (isLayoutCategory(input.listing.category) ? null : input.listing.category);
  // A version is never listed without tags: the store's search reads them,
  // and the editor's Save, an AI save or a fork may carry none. The rules'
  // (store-classify.ts) stand in until the owner sets some.
  const tags =
    input.listing.tags.length > 0
      ? input.listing.tags
      : ruleTags({
          appKeywords: input.validated.appKeywords,
          category,
          name: input.validated.manifestName ?? "",
          needs: input.validated.needs,
        });
  const result = await db.transaction(async (tx) => {
    const [version] = await tx
      .insert(storeSceneVersions)
      .values({
        category,
        contentType: "application/zip",
        description: input.listing.description,
        frameosVersion: input.listing.frameosVersion,
        icon: input.validated.icon,
        listingRecorded: true,
        message: input.message ?? null,
        needs: input.validated.needs,
        objectKey: stored.objectKey,
        ...(input.publishedByLinkedClientId
          ? { publishedByLinkedClientId: input.publishedByLinkedClientId }
          : {}),
        riskFlags: input.validated.riskFlags,
        sceneId: input.sceneId,
        sha256: stored.sha256,
        sizeBytes: stored.sizeBytes,
        tags,
        version: input.version,
      })
      .returning({ id: storeSceneVersions.id });
    if (!version) {
      return undefined;
    }
    if (input.images.length > 0) {
      await tx.insert(storeSceneVersionImages).values(
        input.images.map((image, position) => ({
          imageSha256: image.sha256,
          position,
          versionId: version.id,
        })),
      );
    }
    const [updated] = await tx
      .update(storeScenes)
      .set({
        category,
        description: input.listing.description,
        frameosVersion: input.listing.frameosVersion,
        icon: input.validated.icon,
        latestVersion: input.version,
        needs: input.validated.needs,
        riskFlags: input.validated.riskFlags,
        tags,
        updatedAt: new Date(),
        ...(input.rowChanges ?? {}),
        // When it was first public, for the store's Latest (0093).
        ...(input.rowChanges?.visibility === "public"
          ? { publishedAt: sql`coalesce(${storeScenes.publishedAt}, now())` }
          : {}),
      })
      .where(eq(storeScenes.id, input.sceneId))
      .returning();
    return updated;
  });
  if (!result) {
    return { error: "scene_update_failed" };
  }
  return { stored, updated: result };
}

/** The number the next version of a scene gets: one past the highest ever
 * published, yanked ones included. `latest_version` is NOT that number — it
 * follows the newest non-yanked version (syncLatestVersion), so a scene whose
 * latest was yanked would otherwise re-issue a number it already used and
 * hit the (scene_id, version) unique key on the next Save. */
export async function nextSceneVersion(
  db: Database,
  sceneId: string,
): Promise<number> {
  const [row] = await db
    .select({ highest: max(storeSceneVersions.version) })
    .from(storeSceneVersions)
    .where(eq(storeSceneVersions.sceneId, sceneId));
  return (row?.highest ?? 0) + 1;
}

/** Points `latest_version` at the newest non-yanked version and returns it.
 * Run after a yank or an unyank, inside the same transaction: "latest" is
 * what the store index advertises, what the cover SQL joins on and what the
 * `?v=N` cover URL names, so it
 * must not keep naming a version the download route no longer serves by
 * default. Every version yanked (the yank route refuses that) leaves the
 * column alone.
 *
 * The scene row's listing columns are the projection of the latest
 * version's listing (writeSceneVersion writes both), so when the pointer
 * moves the projection moves with it: the description, tags, category,
 * minimum FrameOS version and risk flags the store page, its search and
 * the repository index show are those of the version now served, not of
 * the one just yanked. A version from before listings were recorded per
 * version (listingRecorded false) has nothing to project and leaves the
 * row's text alone. A moderator's later recategorize lands on the row
 * only, so a yank after it re-derives the category from the version. The
 * icon is read from the zip, not the listing, so it always follows (a
 * version from before icons existed holds none). */
export async function syncLatestVersion(
  db: Database,
  sceneId: string,
): Promise<number | undefined> {
  const [row] = await db
    .select({ newest: max(storeSceneVersions.version) })
    .from(storeSceneVersions)
    .where(
      and(
        eq(storeSceneVersions.sceneId, sceneId),
        isNull(storeSceneVersions.yankedAt),
      ),
    );
  const newest = row?.newest ?? undefined;
  if (newest === undefined) {
    return undefined;
  }
  const [latest] = await db
    .select({
      category: storeSceneVersions.category,
      description: storeSceneVersions.description,
      frameosVersion: storeSceneVersions.frameosVersion,
      icon: storeSceneVersions.icon,
      listingRecorded: storeSceneVersions.listingRecorded,
      needs: storeSceneVersions.needs,
      riskFlags: storeSceneVersions.riskFlags,
      tags: storeSceneVersions.tags,
    })
    .from(storeSceneVersions)
    .where(
      and(
        eq(storeSceneVersions.sceneId, sceneId),
        eq(storeSceneVersions.version, newest),
      ),
    )
    .limit(1);
  await db
    .update(storeScenes)
    .set({
      icon: latest?.icon ?? null,
      latestVersion: newest,
      // Read from the zip like the icon, so it always follows.
      needs: latest?.needs ?? [],
      ...(latest?.listingRecorded
        ? {
            category: latest.category,
            description: latest.description,
            frameosVersion: latest.frameosVersion,
            riskFlags: latest.riskFlags,
            tags: latest.tags,
          }
        : {}),
    })
    .where(
      and(eq(storeScenes.id, sceneId), ne(storeScenes.latestVersion, newest)),
    );
  return newest;
}

export { sameImageSet };
