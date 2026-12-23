// Scenes a frame holds that the cloud does not know (docs/cloud-frames.md
// "Scenes a push would remove").
//
// An ESP32 keeps one set of scenes: a `set_scenes` replaces it. A frame that
// moved here from a backend, or that installed from its own store, holds
// scenes no push of the cloud ever carried, so the first one the cloud sent
// took them all away. Before a push goes, this says how many it would remove;
// the push is then refused (`frame_has_own_scenes`) unless the owner said to
// replace them (`replace_own_scenes`).
//
// A change asked on the frame's own screen (panel-scenes.ts) is never refused
// for them: it goes beside them (`beside`, scenes-patch.ts
// buildScenesBesideMessage), and only the cloud's own scenes change.
//
// A Linux frame keeps its own scenes beside the cloud's, so it loses none.
//
// Next-free: the frame hub asks the same question as it sends.

import { and, desc, eq } from "drizzle-orm";
import { createDb, frameCommands, frames } from "@frameos-cloud/db";
import { serverRenderedBoardScene } from "./cloud-rendered";
import { frameHardwareIsEsp32 } from "./frames";

type Database = Pick<ReturnType<typeof createDb>, "select">;
type FrameFacts = Pick<
  typeof frames.$inferSelect,
  "assignedChecksum" | "hardware" | "id" | "scenesChecksum"
>;

export const frameHasOwnScenes = "frame_has_own_scenes";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** What the frame says is in its scene store: how many, and their ids when it lists them. */
function reportedStore(hardware: unknown): { count: number; ids: string[] | null } {
  const storage = isRecord(hardware) && isRecord(hardware.storage) ? hardware.storage : undefined;
  // `sceneBytes` is left out of a report that is too big to keep.
  const ids = isRecord(storage?.sceneBytes)
    ? Object.keys(storage.sceneBytes).filter((id) => id !== serverRenderedBoardScene.id)
    : null;
  const count = typeof storage?.sceneCount === "number" ? storage.sceneCount : 0;
  return ids && ids.length > 0 ? { count: ids.length, ids } : { count, ids: null };
}

function pushIds(scenes: readonly unknown[]): Set<string> {
  return new Set(scenes.flatMap((scene) => (isRecord(scene) && typeof scene.id === "string" ? [scene.id] : [])));
}

/**
 * How many scenes on the frame a push of `scenes` would remove that the cloud
 * never sent there. 0 for a frame that loses nothing: a Linux one, one whose
 * set is the cloud's, one that reports no scenes, and one whose owner said to
 * replace them in a push that has not landed yet.
 */
export async function ownScenesRemovedBy(
  db: Database,
  frame: FrameFacts,
  scenes: readonly unknown[],
): Promise<number> {
  if (!frameHardwareIsEsp32(frame)) {
    return 0;
  }
  // "" is a frame saying its store is empty (resyncEmptyStore).
  if (frame.scenesChecksum === "" || (frame.scenesChecksum && frame.scenesChecksum === frame.assignedChecksum)) {
    return 0;
  }
  const held = reportedStore(frame.hardware);
  if (held.count === 0) {
    return 0;
  }
  const rows = await db
    .select({ error: frameCommands.error, payload: frameCommands.payload, status: frameCommands.status })
    .from(frameCommands)
    .where(and(eq(frameCommands.frameId, frame.id), eq(frameCommands.type, "set_scenes")))
    .orderBy(desc(frameCommands.createdAt))
    .limit(200);
  const sent = new Set<string>();
  let landed = false;
  for (const row of rows) {
    const payload = isRecord(row.payload) ? row.payload : {};
    landed ||= row.status === "acked";
    // The owner's word holds for the pushes after it until one lands: a
    // later push takes the place of the one that carried it.
    if (!landed && payload.replace_own === true && row.error !== "cancelled") {
      return 0;
    }
    const part = isRecord(payload.part) ? payload.part : undefined;
    const from = isRecord(part?.from) ? part.from : undefined;
    // The set the frame reports is one of the cloud's, whole. A push that was
    // added beside the frame's own set (`kept_beside`) is not.
    if (
      frame.scenesChecksum &&
      payload.kept_beside !== true &&
      [payload.checksum, part?.checksum, from?.checksum].includes(frame.scenesChecksum)
    ) {
      return 0;
    }
    if (row.status !== "acked") {
      continue;
    }
    for (const hashes of [payload.scene_hashes, payload.beside_hashes]) {
      for (const id of isRecord(hashes) ? Object.keys(hashes) : []) {
        sent.add(id);
      }
    }
    for (const id of Array.isArray(payload.add) ? payload.add : []) {
      if (typeof id === "string") {
        sent.add(id);
      }
    }
  }
  // A set of the cloud's from before the queue's retention: its checksum is a
  // digest, and the cloud has assigned this frame scenes.
  if (
    frame.assignedChecksum &&
    /^[0-9a-f]{64}$/.test(frame.scenesChecksum ?? "") &&
    !rows.some((row) => isRecord(row.payload) && row.payload.kept_beside === true)
  ) {
    return 0;
  }
  const pushed = pushIds(scenes);
  if (held.ids === null) {
    return Math.max(0, held.count - new Set([...pushed, ...sent]).size);
  }
  return held.ids.filter((id) => !pushed.has(id) && !sent.has(id)).length;
}

/**
 * Whether the frame has the scene with this runtime id beside scenes of its
 * own. A switch to it is a plain select then: pushing the assigned set to
 * carry the switch is what the hub refuses for the frame's own scenes.
 */
export async function heldBesideOwnScenes(
  db: Database,
  frame: FrameFacts,
  runtimeSceneId: string,
): Promise<boolean> {
  return (
    reportedStore(frame.hardware).ids?.includes(runtimeSceneId) === true &&
    (await ownScenesRemovedBy(db, frame, [])) > 0
  );
}

/** The refusal's words, for whoever shows an error as it comes. */
export function ownScenesDetail(count: number): string {
  return count === 1
    ? "This frame has a scene of its own that FrameOS Cloud does not hold, and this would remove it. Nothing was changed."
    : `This frame has ${count} scenes of its own that FrameOS Cloud does not hold, and this would remove them. Nothing was changed.`;
}
