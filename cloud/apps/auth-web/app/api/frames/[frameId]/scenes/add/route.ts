import { and, eq } from "drizzle-orm";
import { frameSceneAssignments } from "@frameos-cloud/db";
import { NextRequest, NextResponse } from "next/server";
import { csrfResponse } from "../../../../../../src/lib/csrf";
import {
  jsonError,
  readJsonObject,
  requireDatabase,
} from "../../../../../../src/lib/device-flow";
import {
  assignScenesToFrame,
  currentSceneAssignments,
  maxScenesPerFrame,
  readSettingsGroupsField,
} from "../../../../../../src/lib/frame-scenes";
import {
  frameForAccount,
  frameTakesServiceSettings,
  readServiceSettingGroups,
} from "../../../../../../src/lib/frames";
import { rateLimitResponse } from "../../../../../../src/lib/rate-limit";
import { readLayoutsField } from "../../../../../../src/lib/scene-layouts";
import { readServiceKeysField } from "../../../../../../src/lib/scene-services";
import { readSession } from "../../../../../../src/lib/session";

export const runtime = "nodejs";

// Add ONE scene to the frame's assignments and push, keeping whatever is
// already there — the store's "Install on a frame" box. The sibling POST
// /scenes replaces the whole list; this is the same merge the chat agent's
// add_scene_to_frame tool does (src/lib/ai/tools.ts). Re-adding an assigned
// scene re-deploys it at the requested version (unpinned: the newest one);
// the other scenes stay at the versions the frame holds.
// Body: {"scene_id": "...", "scene_version"?: N, "settings_groups"?: [...],
// "service_keys"?: {[runtime scene id]: {service: "default" | key id | null}}}
// `settings_groups` grants the scene the named service-key groups on this
// frame (∩ what it declares); omitted, a new install is granted none and a
// re-install keeps what it had. The answer's `granted_settings_groups` /
// `declared_settings_groups` let the caller say what the scene still needs,
// and `keys_withheld` the granted groups the frame cannot get at all: its
// link does not hold `settings:services` (a frame linked through the device
// flow, or one whose owner turned "Deliver keys to this frame" off), so the
// grant is recorded and the pull is refused. Empty when the keys can go.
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
  const sceneId = body.scene_id;
  if (typeof sceneId !== "string" || !/^[0-9a-f-]{36}$/i.test(sceneId)) {
    return jsonError("invalid_scene", 400);
  }
  const sceneVersion = body.scene_version;
  if (
    sceneVersion !== undefined &&
    sceneVersion !== null &&
    (typeof sceneVersion !== "number" ||
      !Number.isInteger(sceneVersion) ||
      sceneVersion < 1)
  ) {
    return jsonError("invalid_scene", 400);
  }
  const pinned = typeof sceneVersion === "number" ? sceneVersion : null;
  const settingsGroups = readSettingsGroupsField(body.settings_groups);
  if (settingsGroups === false) {
    return jsonError("invalid_scene", 400);
  }
  // The layout each runtime scene of it wears on this frame (the frame's
  // active one, when it has one); omitted keeps an installed scene's.
  const layouts = readLayoutsField(body.layouts);
  if (layouts === false) {
    return jsonError("invalid_scene", 400);
  }
  // Which key each runtime scene of it gets per service it declares
  // (docs/service-keys.md): the install dialog's choice; omitted keeps an
  // installed scene's, and a new one goes by `settings_groups`.
  const serviceKeys = readServiceKeysField(body.service_keys);
  if (serviceKeys === false) {
    return jsonError("invalid_scene", 400);
  }
  // "Install & activate": the same push shows it (its first runtime scene),
  // never a second command racing this one.
  const activate = body.activate;
  if (activate !== undefined && typeof activate !== "boolean") {
    return jsonError("invalid_scene", 400);
  }

  const existing = await currentSceneAssignments(db, frame.id);
  const alreadyAssigned = existing.some((entry) => entry.sceneId === sceneId);
  const added = {
    sceneId,
    sceneVersion: pinned,
    // Installing IS asking for the newest version, also on a re-install.
    latest: true,
    ...(settingsGroups ? { settingsGroups } : {}),
    ...(layouts !== undefined ? { layouts } : {}),
    ...(serviceKeys !== undefined ? { serviceKeys } : {}),
  };
  const requested = alreadyAssigned
    ? existing.map((entry) =>
        entry.sceneId === sceneId
          ? { ...added, ...(settingsGroups ? {} : { settingsGroups: entry.settingsGroups }) }
          : entry,
      )
    : [...existing, added];
  if (requested.length > maxScenesPerFrame) {
    return jsonError("too_many_scenes", 409, { max: maxScenesPerFrame });
  }

  const outcome = await assignScenesToFrame(db, {
    accountId: session.accountId,
    actor: {
      accountId: session.accountId,
      providerSubject: session.providerSubject,
    },
    frame,
    requested,
    via: "store_install",
    ...(activate ? { activateStoreSceneId: sceneId } : {}),
  });
  if (!outcome.ok) {
    return jsonError(
      outcome.failure.code,
      outcome.failure.status,
      outcome.failure.detail,
    );
  }

  const [assignment] = await db
    .select({
      declaredSettingsGroups: frameSceneAssignments.declaredSettingsGroups,
    })
    .from(frameSceneAssignments)
    .where(
      and(
        eq(frameSceneAssignments.frameId, frame.id),
        eq(frameSceneAssignments.sceneId, sceneId),
      ),
    )
    .limit(1);

  const granted = outcome.result.grantedSettingsGroups[sceneId] ?? [];
  const keysWithheld =
    granted.length > 0 && !(await frameTakesServiceSettings(db, frame.id))
      ? granted
      : [];

  return NextResponse.json({
    already_assigned: alreadyAssigned,
    assigned_checksum: outcome.result.assignedChecksum,
    command_id: outcome.result.commandId,
    connected: frame.connected,
    declared_settings_groups:
      readServiceSettingGroups(assignment?.declaredSettingsGroups) ?? [],
    granted_settings_groups: granted,
    keys_withheld: keysWithheld,
    // The version it got: the pin, or the newest the frame's FrameOS runs.
    scene_version: outcome.result.sceneVersions[sceneId] ?? pinned,
    status: "queued",
  });
}
