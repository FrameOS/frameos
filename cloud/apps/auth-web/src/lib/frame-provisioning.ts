// "Start this frame with the scenes from <that frame>", chosen while building
// the SD image or flashing the board and carried on the frame row
// (frames.scene_source_frame_id), and the scenes picked one by one in the
// flasher (frames.starter_scene_ids): the same intent, installed after them.
//
// Runs when the frame turns active: at the owner's Confirm click for every
// multi-use-token enrollment (an SD image can be copied, so its first
// redeemer proves nothing), and at enrollment itself for single-use tokens
// (which are born active — the mint was the owner's deliberate act, and a
// single-use budget means only one device can ever redeem it). In both
// cases the source frame is the token minter's, re-checked at use time, and
// the copy goes through the same assignScenesToFrame gates a workspace
// deploy does — accessibility, pinned version, shell-risk refusal.
//
// Best effort, and the intent is cleared either way: the activation itself
// has already committed, the frame is usable without its scenes, and a copy
// that retried on every subsequent call would fight the owner's own edits.
// Failures are reported, never raised.

import { and, eq, inArray, or } from "drizzle-orm";
import { type createDb, frames, storeScenes } from "@frameos-cloud/db";
import {
  assignScenesToFrame,
  currentSceneAssignments,
  maxScenesForFrame,
  maxScenesPerFrame,
  type RequestedScene,
} from "./frame-scenes";
import { frameForAccount } from "./frames";
import { logWarn, reportError } from "./log";
import { frameHasOwnScenes } from "./own-scenes";

/** `scene_ids` of a claim-token request: null for none, false for what is not a list of store scenes. */
export function readStarterSceneIds(value: unknown): string[] | null | false {
  if (value === undefined || value === null) {
    return null;
  }
  if (
    !Array.isArray(value) ||
    value.length > maxScenesPerFrame ||
    value.some((id) => typeof id !== "string" || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))
  ) {
    return false;
  }
  const ids = (value as string[]).map((id) => id.toLowerCase());
  if (new Set(ids).size !== ids.length) {
    return false;
  }
  return ids.length > 0 ? ids : null;
}

/** Whether the account may install every one of them: its own, or public, and not pulled. */
export async function scenesInstallable(
  db: ReturnType<typeof createDb>,
  accountId: string,
  sceneIds: string[],
): Promise<boolean> {
  const rows = await db
    .select({ id: storeScenes.id })
    .from(storeScenes)
    .where(
      and(
        inArray(storeScenes.id, sceneIds),
        eq(storeScenes.status, "active"),
        or(eq(storeScenes.visibility, "public"), eq(storeScenes.accountId, accountId)),
      ),
    );
  return rows.length === sceneIds.length;
}

export async function applyProvisioningScenes(
  db: ReturnType<typeof createDb>,
  input: {
    accountId: string;
    actor: unknown;
    frame: typeof frames.$inferSelect;
  },
) {
  const sourceFrameId = input.frame.sceneSourceFrameId;
  const starters = readStarterSceneIds(input.frame.starterSceneIds) || [];
  if (!sourceFrameId && starters.length === 0) {
    return;
  }
  try {
    await db
      .update(frames)
      .set({ sceneSourceFrameId: null, starterSceneIds: null })
      .where(eq(frames.id, input.frame.id));
    // Re-check ownership at use time, not just at mint time: the source frame
    // may have been deleted, or the account may have changed hands, in the
    // days between building the card and booting it.
    const source = sourceFrameId
      ? await frameForAccount(db, input.accountId, sourceFrameId)
      : undefined;
    let requested: RequestedScene[] =
      source && source.id !== input.frame.id ? await currentSceneAssignments(db, source.id) : [];
    const copied = new Set(requested.map((scene) => scene.sceneId));
    requested = [
      ...requested,
      ...starters.filter((sceneId) => !copied.has(sceneId)).map((sceneId) => ({ sceneId, sceneVersion: null })),
    ].slice(0, maxScenesForFrame(input.frame));
    const assign = () =>
      assignScenesToFrame(db, {
        accountId: input.accountId,
        actor: input.actor,
        frame: input.frame,
        requested,
        via: "provisioning",
      });
    if (requested.length === 0) {
      return;
    }
    let outcome = await assign();
    // A picked scene that cannot be installed after all (pulled since, or it
    // needs a newer FrameOS than the board runs) does not take the others
    // with it. A deploy is all or nothing because its owner reads the answer;
    // nobody reads this one.
    while (!outcome.ok && requested.length > 1) {
      const refused = outcome.failure.detail?.scene_id;
      if (typeof refused !== "string" || copied.has(refused) || !starters.includes(refused)) {
        break;
      }
      requested = requested.filter((scene) => scene.sceneId !== refused);
      outcome = await assign();
    }
    if (!outcome.ok && outcome.failure.code === frameHasOwnScenes) {
      // As designed (own-scenes.ts): nobody is here to say its own scenes may
      // go, so it keeps them, and the workspace offers to import them.
      logWarn("frames.provisioning_scenes_left_out", {
        frameId: input.frame.id,
        ownScenes: outcome.failure.detail?.count,
      });
    } else if (!outcome.ok) {
      reportError(
        "frames.provisioning_scene_copy_refused",
        new Error(outcome.failure.code),
      );
    }
  } catch (error) {
    reportError("frames.provisioning_scene_copy_failed", error);
  }
}
