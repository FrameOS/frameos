import { asc, eq } from "drizzle-orm";
import {
  frameDeviceScenes,
  frameSceneAssignments,
  storeScenes,
} from "@frameos-cloud/db";
import { NextRequest, NextResponse } from "next/server";
import { csrfResponse } from "../../../../../src/lib/csrf";
import {
  jsonError,
  readJsonObject,
  requireDatabase,
} from "../../../../../src/lib/device-flow";
import { deviceScenesSummary } from "../../../../../src/lib/device-scenes";
import { isGuestOnFrame } from "../../../../../src/lib/frame-access";
import {
  assignedSceneVersion,
  assignScenesToFrame,
  maxScenesPerFrame,
  readActiveSceneState,
  readSettingsGroupsField,
  type RequestedScene,
} from "../../../../../src/lib/frame-scenes";
import {
  frameForAccount,
  grantedSettingsGroupsForAssignment,
  readServiceSettingGroups,
} from "../../../../../src/lib/frames";
import { ownScenesRemovedBy } from "../../../../../src/lib/own-scenes";
import { rateLimitResponse } from "../../../../../src/lib/rate-limit";
import { readEventMapsField, sceneEventMapsOf } from "../../../../../src/lib/scene-event-map";
import { readLayoutsField, sceneLayoutsOf } from "../../../../../src/lib/scene-layouts";
import { readSession } from "../../../../../src/lib/session";
import { newestSceneVersionFor } from "../../../../../src/lib/store-offered";
import { frameosVersionSatisfies } from "../../../../../src/lib/store-versions";

export const runtime = "nodejs";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ frameId: string }> },
) {
  const limited = await rateLimitResponse(request, "frames:scenes", {
    limit: 240,
    windowMs: 15 * 60 * 1000,
  });
  if (limited) {
    return limited;
  }
  const session = await readSession();
  if (!session?.accountId) {
    return jsonError("login_required", 401);
  }
  const { db, response } = requireDatabase();
  if (!db) {
    return response;
  }
  const { frameId } = await params;
  const frame = await frameForAccount(db, session.accountId, frameId);
  if (!frame) {
    return jsonError("invalid_frame", 404);
  }
  const rows = await db
    .select({
      declaredSettingsGroups: frameSceneAssignments.declaredSettingsGroups,
      eventMaps: frameSceneAssignments.eventMaps,
      grantedSettingsGroups: frameSceneAssignments.grantedSettingsGroups,
      layouts: frameSceneAssignments.layouts,
      // The newest version's declared minimum FrameOS (the row is the
      // latest version's listing).
      latestFrameosVersion: storeScenes.frameosVersion,
      latestVersion: storeScenes.latestVersion,
      position: frameSceneAssignments.position,
      sceneAccountId: storeScenes.accountId,
      sceneId: frameSceneAssignments.sceneId,
      sceneName: storeScenes.name,
      sceneSlug: storeScenes.slug,
      sceneStatus: storeScenes.status,
      sceneVersion: frameSceneAssignments.sceneVersion,
      visibility: storeScenes.visibility,
    })
    .from(frameSceneAssignments)
    .innerJoin(storeScenes, eq(storeScenes.id, frameSceneAssignments.sceneId))
    .where(eq(frameSceneAssignments.frameId, frame.id))
    .orderBy(asc(frameSceneAssignments.position));
  // What the frame was already running when it joined (`scenes_get`), for
  // the workspace's import banner: names and the verdict, never a scene body.
  // null when the frame reported nothing. Acted on at /device-scenes.
  // The owner's and the members' to act on: a guest is offered nothing.
  const [deviceScenes] = (await isGuestOnFrame(db, session.accountId, frame))
    ? []
    : await db
        .select()
        .from(frameDeviceScenes)
        .where(eq(frameDeviceScenes.frameId, frame.id))
        .limit(1);
  // The newest version of each scene that this frame runs: the latest, or an
  // older one when that needs a newer FrameOS (store-offered.ts).
  const runnable = await Promise.all(
    rows.map(async (row) =>
      frameosVersionSatisfies(row.latestFrameosVersion, frame.frameosVersion)
        ? row.latestVersion
        : await newestSceneVersionFor(db, row.sceneId, frame.frameosVersion),
    ),
  );
  return NextResponse.json({
    assigned_checksum: frame.assignedChecksum,
    device_scenes: deviceScenesSummary(deviceScenes),
    // How many scenes the frame holds that the cloud never sent it: what the
    // workspace says in place of "no scenes yet" (own-scenes.ts).
    own_scene_count: await ownScenesRemovedBy(db, frame, []),
    scenes: rows.map((row, index) => {
      // The version the frame was last SENT (the pin, or what "latest"
      // resolved to at that push) next to the store's newest one: the frame's
      // copy is behind exactly when the second is ahead of the first. Null on
      // a frame that predates the per-scene ledger and follows the latest —
      // nothing records what it holds, so no update is claimed.
      const assignedVersion =
        assignedSceneVersion(frame, row.sceneId) ?? row.sceneVersion ?? null;
      // Only an update the account could actually take: a scene pulled from
      // the store, or flipped private by its publisher, keeps running what
      // the frame has and offers nothing newer.
      const installable =
        row.sceneStatus === "active" &&
        (row.visibility === "public" ||
          row.sceneAccountId === session.accountId);
      const newer = assignedVersion !== null && row.latestVersion > assignedVersion;
      // What POST /scenes/update would bring: the newest version the frame
      // runs. A newer one still, that needs a newer FrameOS than the frame
      // reports, is not offered; the field says what the frame needs.
      const runs = runnable[index] ?? null;
      const updateAvailable =
        installable && assignedVersion !== null && runs !== null && runs > assignedVersion;
      return {
        assigned_version: assignedVersion,
        // The store's newest, or the one an update would bring.
        latest_version: updateAvailable ? runs : row.latestVersion,
        name: row.sceneName,
        position: row.position,
        scene_id: row.sceneId,
        scene_version: row.sceneVersion,
        // Service settings, per assignment: what the assigned version's apps
        // DECLARE (a request) and what the owner GRANTED (what the device may
        // pull). Names only. A legacy row (no grant recorded yet) reports its
        // declared list as granted, which is how it is served until the owner
        // saves the list; a row whose declaration was never computed reports
        // both as empty until the next push or pull computes it.
        declared_settings_groups:
          readServiceSettingGroups(row.declaredSettingsGroups) ?? [],
        granted_settings_groups: grantedSettingsGroupsForAssignment(row),
        // The owner's button maps for this install, by runtime scene id
        // (docs/events.md "Event map"); the workspace hydrates each scene's
        // `eventMap` from it. Absent when there is none.
        ...(sceneEventMapsOf(row.eventMaps) ? { event_maps: sceneEventMapsOf(row.eventMaps) } : {}),
        // The layout each runtime scene wears (docs/scene-layouts.md), the
        // same way: each scene's `layout`. Absent when there is none.
        ...(sceneLayoutsOf(row.layouts) ? { layouts: sceneLayoutsOf(row.layouts) } : {}),
        slug: row.sceneSlug,
        // POST /scenes/update takes the frame there.
        update_available: updateAvailable,
        ...(installable && newer && runs !== row.latestVersion
          ? { update_requires_frameos_version: row.latestFrameosVersion }
          : {}),
        visibility: row.visibility,
      };
    }),
    scenes_checksum: frame.scenesChecksum,
  });
}

// Replace the frame's scene assignments and enqueue a set_scenes push.
// Body: {"scenes": [{"scene_id": "...", "scene_version"?: N, "latest"?: true, "saved_version"?: N,
// "settings_groups"?: ["unsplash", …]}, …]} in render order.
// An unpinned scene (no scene_version) the frame already has is pushed again
// at the version the frame HOLDS: replacing the list never updates a scene as
// a side effect. `latest: true` moves that one scene to the newest version the
// frame runs (the workspace passes it for the scene it just edited, with the
// version it saved as `saved_version`: that one goes out or the push is
// refused); a scene new to the frame starts at the newest version either way.
// A push that would remove scenes the frame holds and the cloud does not is
// refused with 409 frame_has_own_scenes (`count`) unless `replace_own_scenes`
// is true: the owner was asked.
// `settings_groups` is the owner's grant of the account's service keys to
// that scene on this frame (docs/cloud-frames.md, "Service settings"):
// stored ∩ what the version declares; omitted keeps an assigned scene's
// current grant and gives a NEW assignment none.
// Safety gates, in order: the frame must be active (owner confirmed),
// every scene must be accessible to this account (own scene or public), the
// pinned version must exist, and a version carrying the store's "shell" risk
// class is refused outright — a cloud push may never carry it (the device
// refuses them independently). The risk flags checked are the PINNED
// version's, not store_scenes.risk_flags, which only mirrors the latest.
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ frameId: string }> },
) {
  const csrf = csrfResponse(request);
  if (csrf) {
    return csrf;
  }
  const limited = await rateLimitResponse(request, "frames:scenes", {
    limit: 120,
    windowMs: 15 * 60 * 1000,
  });
  if (limited) {
    return limited;
  }
  const session = await readSession();
  if (!session?.accountId) {
    return jsonError("login_required", 401);
  }
  const { db, response } = requireDatabase();
  if (!db) {
    return response;
  }
  const { frameId } = await params;
  const frame = await frameForAccount(db, session.accountId, frameId);
  if (!frame) {
    return jsonError("invalid_frame", 404);
  }
  if (frame.status !== "active") {
    return jsonError("frame_not_active", 409);
  }

  const body = await readJsonObject(request);
  if (!Array.isArray(body.scenes) || body.scenes.length > maxScenesPerFrame) {
    return jsonError("invalid_scenes", 400);
  }
  // Optional: which RUNTIME scene the push should activate — the workspace's
  // save passes the currently active scene so a deploy never yanks the
  // display to another scene. The device ignores an id that is not in the
  // payload (it then activates the first scene), so only shape is validated.
  const activeSceneId =
    typeof body.scene_id === "string" &&
    body.scene_id.length > 0 &&
    body.scene_id.length <= 256
      ? body.scene_id
      : undefined;
  // Optional public field values for that scene ("Push & activate" from the
  // scene drawer): they ride the same push, so the frame opens the scene with
  // them instead of being asked again by a second command.
  const activeState = readActiveSceneState(body.state);
  if (activeState === false || (activeState && !activeSceneId)) {
    return jsonError("invalid_state", 400);
  }
  const requested: RequestedScene[] = [];
  for (const entry of body.scenes) {
    if (!entry || typeof entry !== "object") {
      return jsonError("invalid_scenes", 400);
    }
    const sceneId = (entry as Record<string, unknown>).scene_id;
    const sceneVersion = (entry as Record<string, unknown>).scene_version;
    if (typeof sceneId !== "string" || !/^[0-9a-f-]{36}$/i.test(sceneId)) {
      return jsonError("invalid_scenes", 400);
    }
    // Versions start at 1; rejecting 0 and negatives here keeps "pinned" and
    // "unpinned" unambiguous all the way down to the payload build.
    if (
      sceneVersion !== undefined &&
      sceneVersion !== null &&
      (typeof sceneVersion !== "number" ||
        !Number.isInteger(sceneVersion) ||
        sceneVersion < 1)
    ) {
      return jsonError("invalid_scenes", 400);
    }
    if (requested.some((r) => r.sceneId === sceneId)) {
      return jsonError("duplicate_scene", 400);
    }
    const latest = (entry as Record<string, unknown>).latest;
    if (latest !== undefined && typeof latest !== "boolean") {
      return jsonError("invalid_scenes", 400);
    }
    // The version this push follows a save of: sent, or refused.
    const savedVersion = (entry as Record<string, unknown>).saved_version;
    if (
      savedVersion !== undefined &&
      (typeof savedVersion !== "number" || !Number.isInteger(savedVersion) || savedVersion < 1)
    ) {
      return jsonError("invalid_scenes", 400);
    }
    const settingsGroups = readSettingsGroupsField(
      (entry as Record<string, unknown>).settings_groups,
    );
    if (settingsGroups === false) {
      return jsonError("invalid_scenes", 400);
    }
    // Per-install button maps, by runtime scene id: omitted keeps the
    // assignment's, null (or an empty object) clears them.
    const eventMaps = readEventMapsField((entry as Record<string, unknown>).event_maps);
    if (eventMaps === false) {
      return jsonError("invalid_scenes", 400);
    }
    // Per-install layouts, the same way.
    const layouts = readLayoutsField((entry as Record<string, unknown>).layouts);
    if (layouts === false) {
      return jsonError("invalid_scenes", 400);
    }
    requested.push({
      sceneId,
      sceneVersion: typeof sceneVersion === "number" ? sceneVersion : null,
      ...(latest === true ? { latest } : {}),
      ...(typeof savedVersion === "number" ? { savedVersion } : {}),
      ...(settingsGroups ? { settingsGroups } : {}),
      ...(eventMaps !== undefined ? { eventMaps } : {}),
      ...(layouts !== undefined ? { layouts } : {}),
    });
  }

  // Everything past validation of the wire shape — the accessibility and
  // shell-risk gates, the assignment transaction, the set_scenes push, the
  // audit event — is shared with the chat agent's add_scene_to_frame tool.
  if (body.replace_own_scenes !== undefined && typeof body.replace_own_scenes !== "boolean") {
    return jsonError("invalid_scenes", 400);
  }
  const outcome = await assignScenesToFrame(db, {
    accountId: session.accountId,
    actor: {
      accountId: session.accountId,
      providerSubject: session.providerSubject,
    },
    frame,
    replaceOwnScenes: body.replace_own_scenes === true,
    requested,
    ...(activeSceneId ? { activeSceneId } : {}),
    ...(activeState ? { activeState } : {}),
  });
  if (!outcome.ok) {
    return jsonError(
      outcome.failure.code,
      outcome.failure.status,
      outcome.failure.detail,
    );
  }

  return NextResponse.json({
    assigned_checksum: outcome.result.assignedChecksum,
    command_id: outcome.result.commandId,
    // Store scene id → the groups it is granted after this save, so the
    // workspace can say which scene still lacks a key it asked for.
    granted_settings_groups: outcome.result.grantedSettingsGroups,
    status: "queued",
  });
}

