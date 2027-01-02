import { and, desc, eq, isNull } from "drizzle-orm";
import { storeScenes, storeSceneVersions } from "@frameos-cloud/db";
import { NextRequest, NextResponse } from "next/server";
import { readBlob } from "../../../../../../src/lib/blobs";
import {
  canAccessPrivateScene,
  canReadYankedVersion,
  sessionFrameHoldsVersion,
  canViewPulledScene,
  shareTokenGrantsAccess,
} from "../../../../../../src/lib/store-auth";
import {
  jsonError,
  requireDatabase,
} from "../../../../../../src/lib/device-flow";
import { hasPhotoShareLink, PhotoLinkRedactor } from "../../../../../../src/lib/photos/share-links-in-scenes";
import {
  identityRateLimitResponse,
  rateLimitResponse,
} from "../../../../../../src/lib/rate-limit";
import { withRetiredAppsReplaced } from "../../../../../../src/lib/retired-apps";
import { expandSceneApps } from "../../../../../../../../../frontend/src/utils/sceneApp";
import { readSession } from "../../../../../../src/lib/session";
import { withStoreSceneOrigin } from "../../../../../../src/lib/scene-origin";
import { storeRoute } from "../../../../../../src/lib/store-cache";
import { newestSceneVersionFor } from "../../../../../../src/lib/store-offered";
import { normalizeRequestedFrameosVersion } from "../../../../../../src/lib/store-versions";
import { photoLinkRefusal } from "../../../../../../src/lib/store-photo-links";
import { readSceneZipScenes } from "../../../../../../src/lib/scene-zip";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ sceneId: string }> };

// The scenes.json extracted from a scene's template zip — what the
// in-browser live preview (frameos-wasm) executes. Same access and version
// rules as the zip download: public scenes are open, private ones owner-only,
// pulled 410 for everyone but the owner's and moderators' own sessions;
// `?version=N` picks a version (yanked ones included), the default is the
// newest non-yanked one.
//
// Signed in (a web session or a personal API token), a caller spends their
// account's budget, not their address's. The frames workspace reads one of
// these per installed scene version on every load (20 frames of 20 scenes is
// up to 400), and the MCP tools and the AI chat read them too, all from the
// owner's one address: a per-address 240 ran out after a few workspace
// reloads, and the store page opened next said "Could not load the scene
// (429)". Anyone else is limited per address, as before.
const scenesJsonWindowMs = 15 * 60 * 1000;
const scenesJsonAccountLimit = 1200;
const scenesJsonAddressLimit = 240;

async function handleGet(request: NextRequest, context: RouteContext) {
  const session = await readSession();
  const limited = session?.accountId
    ? await identityRateLimitResponse(session.accountId, "store:scenes-json", {
        limit: scenesJsonAccountLimit,
        windowMs: scenesJsonWindowMs,
      })
    : await rateLimitResponse(request, "store:scenes-json", {
        limit: scenesJsonAddressLimit,
        windowMs: scenesJsonWindowMs,
      });
  if (limited) {
    return limited;
  }

  const { db, response } = requireDatabase();
  if (!db) {
    return response;
  }

  const { sceneId } = await context.params;
  if (!/^[0-9a-f-]{36}$/i.test(sceneId)) {
    return jsonError("scene_not_found", 404);
  }

  const [scene] = await db
    .select({
      accountId: storeScenes.accountId,
      id: storeScenes.id,
      shareToken: storeScenes.shareToken,
      slug: storeScenes.slug,
      status: storeScenes.status,
      visibility: storeScenes.visibility,
    })
    .from(storeScenes)
    .where(eq(storeScenes.id, sceneId))
    .limit(1);

  if (!scene) {
    return jsonError("scene_not_found", 404);
  }
  if (
    scene.status === "pulled" &&
    !(await canViewPulledScene(scene.accountId))
  ) {
    return jsonError("scene_pulled", 410);
  }
  const isPublic = scene.visibility === "public";
  // Through the sharing link alone, a version holding a Photos share link is
  // not served (store-photo-links.ts): album scenes saved before the sharing
  // link was closed for them still have one.
  let sharedOnly = false;
  // Read because a frame the caller uses holds it, not as its author.
  let heldOnly = false;
  if (
    !isPublic &&
    !(await canAccessPrivateScene(
      db,
      request.headers.get("authorization"),
      scene.accountId,
    ))
  ) {
    // Somebody else's private scene on a frame the caller uses: the version
    // that frame was sent, by number, and nothing newer (store-auth.ts).
    const held = versionParam(request);
    if (
      typeof held === "number" &&
      (await sessionFrameHoldsVersion(db, scene.id, held, { placedByAuthor: true }))
    ) {
      // Read as the frame's users read it.
      heldOnly = true;
    } else if (
      !shareTokenGrantsAccess(
        scene.shareToken,
        request.nextUrl.searchParams.get("share"),
      )
    ) {
      return jsonError("scene_not_found", 404);
    } else {
      sharedOnly = true;
    }
  }

  const requestedVersion = versionParam(request);
  if (requestedVersion === null) {
    return jsonError("invalid_version", 400);
  }
  // `frameos`: who installs this, so the default is the newest version that
  // FrameOS runs, the one its listing offered (store-offered.ts).
  const frameos = normalizeRequestedFrameosVersion(
    request.nextUrl.searchParams.get("frameos"),
  );
  const wantedVersion =
    requestedVersion ??
    (frameos ? await newestSceneVersionFor(db, scene.id, frameos) : undefined);
  if (wantedVersion === null) {
    return jsonError("frame_update_required", 409);
  }

  // Default to the newest non-yanked version. A yanked one asked for by
  // number is its owner's, a moderator's and the frames' that hold it, and
  // nobody else's (canReadYankedVersion).
  const [version] = await db
    .select({
      content: storeSceneVersions.content,
      objectKey: storeSceneVersions.objectKey,
      version: storeSceneVersions.version,
      yankedAt: storeSceneVersions.yankedAt,
    })
    .from(storeSceneVersions)
    .where(
      and(
        eq(storeSceneVersions.sceneId, scene.id),
        wantedVersion
          ? eq(storeSceneVersions.version, wantedVersion)
          : isNull(storeSceneVersions.yankedAt),
      ),
    )
    .orderBy(desc(storeSceneVersions.version))
    .limit(1);

  if (!version) {
    return jsonError("version_not_found", 404);
  }
  if (
    version.yankedAt &&
    !(await canReadYankedVersion(
      db,
      request.headers.get("authorization"),
      scene,
      version.version,
    ))
  ) {
    return jsonError("version_not_found", 404);
  }

  const versionContent = await readBlob(version);
  if (!versionContent) {
    return jsonError("version_not_found", 404);
  }

  const scenes = extractScenesJson(Buffer.from(versionContent));
  if (!scenes) {
    return jsonError("invalid_scene_zip", 500);
  }
  if (sharedOnly && hasPhotoShareLink(scenes)) {
    return photoLinkRefusal(403);
  }
  // A Photos share link is its maker's alone (docs/photos.md): to the others
  // who use the frame, the album scene somebody put on it reads with a
  // placeholder where the link is.
  const readable = heldOnly && hasPhotoShareLink(scenes) ? new PhotoLinkRedactor().redact(scenes) : scenes;

  // Each scene leaves with its `origin` (store page, uuid, THIS version) —
  // the workspace hydrates cloud frames from here and keeps the stamp as the
  // record of what the frame is running. See scene-origin.ts. A version saved
  // before a built-in Nim app was retired names it (data/immich); it reads
  // as the JavaScript app that replaced it (retired-apps.ts).
  const served = withRetiredAppsReplaced(
    withStoreSceneOrigin(readable, {
      id: scene.id,
      slug: scene.slug,
      version: version.version,
    }),
  );
  // A scene that is one app (docs/scene-apps.md) leaves as it is written
  // only for a caller that says it reads the form (`?app=1`: the workspace,
  // the editors, the MCP tools, a backend). Anyone else gets the graph it
  // stands for, which every runtime draws the same: a frame with no plane
  // installs from this route and says nothing of its runtime, which may be
  // from before `app`, and so may an app in the field.
  const readsSceneApps = request.nextUrl.searchParams.get("app") === "1";
  const body = JSON.stringify(readsSceneApps ? served : expandSceneApps(served));

  return new NextResponse(body, {
    headers: {
      // A yanked version is served to some callers only: never cached.
      "cache-control": isPublic && !version.yankedAt ? "public, max-age=300" : "no-store",
      "content-type": "application/json",
      "x-scene-version": String(version.version),
    },
  });
}

// Same contract as the download route: absent → default, a positive integer
// → that version, anything else → 400.
function versionParam(request: NextRequest): number | undefined | null {
  const raw = request.nextUrl.searchParams.get("version");
  if (!raw) {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

// The zip was validated at publish (validateSceneZip); this reads the file
// that was checked then (scene-zip.ts) and inflates nothing else.
function extractScenesJson(content: Buffer): unknown[] | undefined {
  return readSceneZipScenes(content)?.scenes;
}

// Cache policy is per-response here (see storeRoute): anything this
// handler did not decide is no-store.
export const GET = storeRoute(handleGet);
