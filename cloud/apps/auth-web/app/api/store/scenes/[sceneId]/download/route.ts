import { createHash } from "node:crypto";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { storeScenes, storeSceneVersions } from "@frameos-cloud/db";
import { NextRequest, NextResponse } from "next/server";
import { readBlob } from "../../../../../../src/lib/blobs";
import {
  canAccessPrivateScene,
  canReadYankedVersion,
  canViewPulledScene,
  shareTokenGrantsAccess,
} from "../../../../../../src/lib/store-auth";
import {
  jsonError,
  requireDatabase,
} from "../../../../../../src/lib/device-flow";
import { clientLimitKey, rateLimitResponse } from "../../../../../../src/lib/rate-limit";
import { rebuildZipWithSceneOrigins } from "../../../../../../src/lib/scene-origin";
import { storeRoute } from "../../../../../../src/lib/store-cache";
import { newestSceneVersionFor } from "../../../../../../src/lib/store-offered";
import { normalizeRequestedFrameosVersion } from "../../../../../../src/lib/store-versions";
import { shouldCountDownload } from "../../../../../../src/lib/store-download-count";
import {
  photoLinkRefusal,
  zipHasPhotoShareLink,
} from "../../../../../../src/lib/store-photo-links";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ sceneId: string }> };

// Download a scene's template zip. Public scenes need no auth (this URL is
// what repository.json points frameos installs at). Private scenes are
// downloadable only by their owner's web session. Pulled scenes answer 410
// everywhere — the moderation kill switch — except to the owner's and
// moderators' own web sessions, who can still open the scene page and get
// their own zip back from it.
async function handleGet(request: NextRequest, context: RouteContext) {
  const limited = await rateLimitResponse(request, "store:download", {
    limit: 1200,
    windowMs: 15 * 60 * 1000,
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
  // Through the sharing link alone, a version holding a Photos share link is
  // not served (store-photo-links.ts).
  let sharedOnly = false;
  if (
    scene.visibility !== "public" &&
    !(await canAccessPrivateScene(
      db,
      request.headers.get("authorization"),
      scene.accountId,
    ))
  ) {
    if (
      !shareTokenGrantsAccess(
        scene.shareToken,
        request.nextUrl.searchParams.get("share"),
      )
    ) {
      return jsonError("scene_not_found", 404);
    }
    sharedOnly = true;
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
    .select()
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

  const stored = await readBlob(version);
  if (!stored) {
    return jsonError("version_not_found", 404);
  }
  if (sharedOnly && zipHasPhotoShareLink(Buffer.from(stored))) {
    return photoLinkRefusal(403);
  }
  // The stored zip is the publisher's bytes; what a frame installs from it
  // must say where it came from, so every scene in the served scenes.json
  // carries this scene's `origin` (see scene-origin.ts). The digest header
  // describes the bytes actually served.
  // A scene that is one app (docs/scene-apps.md) leaves as it is written
  // only for a caller that says it reads the form (`?app=1`, as on
  // scenes.json: a backend that reads it asks). Anyone else gets the graph it
  // stands for: a zip saved by hand is imported anywhere, an older backend
  // included.
  const content = rebuildZipWithSceneOrigins(
    Buffer.from(stored),
    {
      id: scene.id,
      slug: scene.slug,
      version: version.version,
    },
    { sceneApps: request.nextUrl.searchParams.get("app") === "1" },
  );
  if (!content) {
    return jsonError("invalid_scene_zip", 500);
  }

  // Fire-and-forget download counting, for a zip actually served: not a
  // HEAD, and an address once a day per scene (store-download-count.ts). A
  // lost increment is fine.
  if (request.method !== "HEAD" && shouldCountDownload(scene.id, clientLimitKey(request))) {
    void db
      .update(storeScenes)
      .set({ downloadCount: sql`${storeScenes.downloadCount} + 1` })
      .where(eq(storeScenes.id, scene.id))
      .then(
        () => undefined,
        () => undefined,
      );
  }

  return new NextResponse(new Uint8Array(content), {
    headers: {
      "cache-control": "no-store",
      "content-disposition": `attachment; filename="${scene.slug}-v${version.version}.zip"`,
      "content-length": String(content.length),
      "content-type": version.contentType,
      "x-scene-sha256": createHash("sha256").update(content).digest("hex"),
      "x-scene-version": String(version.version),
    },
  });
}

function versionParam(request: NextRequest): number | undefined | null {
  const raw = request.nextUrl.searchParams.get("version");
  if (!raw) {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

// Cache policy is per-response here (see storeRoute): anything this
// handler did not decide is no-store.
export const GET = storeRoute(handleGet);
