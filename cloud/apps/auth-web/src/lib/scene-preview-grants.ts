import { and, eq, inArray } from "drizzle-orm";
import { storeScenes, type createDb } from "@frameos-cloud/db";
import { frameSupportsSettingsFrom, SCENE_KEY_GRANTS_FROM } from "./frames";
import { withSceneSettingGrants } from "./scene-origin";

// The service keys a preview push lets its scenes read. A frame holds the
// keys of all its scenes as one set, and a store scene without a list of its
// own (`origin.settings`) reads any of them, so a store scene previewed on a
// frame could read what the scenes installed there had been granted.
//
// A store scene the frame has installed keeps that install's grant. One it has
// not reads no key: installing it is where a key is granted (the same as a
// preview asked for on the frame's own screen, frames.ts). The account's own
// scenes, and scenes from no store, are the owner's and stay without a list.
//
// A GUEST's preview reads no key at all, whatever it says it is: the scene is
// what the guest wrote a moment ago, under any id, and the keys are the
// owner's (docs/cloud-frames.md "What a guest may not do"). The caller
// refuses a guest's preview on a frame too old to hold a scene to its list.

type SceneOrigin = { settings?: unknown; storeSceneId?: unknown };

function originOf(scene: unknown): SceneOrigin | undefined {
  const origin = (scene as { origin?: unknown } | null)?.origin;
  return origin && typeof origin === "object" ? (origin as SceneOrigin) : undefined;
}

function sceneIdOf(scene: unknown): unknown {
  return (scene as { id?: unknown } | null)?.id;
}

function storeSceneIdOf(scene: unknown): string | undefined {
  const id = originOf(scene)?.storeSceneId;
  return typeof id === "string" && id ? id : undefined;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `preview` as it is pushed, given the frame's `assigned` scenes as they are. */
export async function withPreviewSettingGrants(
  db: ReturnType<typeof createDb>,
  frame: { accountId: string; frameosVersion: string | null },
  assigned: readonly unknown[],
  preview: readonly unknown[],
  { guest = false }: { guest?: boolean } = {},
): Promise<unknown[]> {
  if (!frameSupportsSettingsFrom(SCENE_KEY_GRANTS_FROM, frame.frameosVersion)) {
    return [...preview];
  }
  if (guest) {
    // Written on every scene, one with no `origin` too: a scene without a
    // list is not held to one.
    return preview.map((scene) =>
      scene && typeof scene === "object" ? { ...scene, origin: { ...originOf(scene), settings: [] } } : scene,
    );
  }
  const ids = [...new Set(preview.map(storeSceneIdOf))].filter((id): id is string => !!id && uuid.test(id));
  const own = new Set(
    ids.length === 0
      ? []
      : (
          await db
            .select({ id: storeScenes.id })
            .from(storeScenes)
            .where(and(eq(storeScenes.accountId, frame.accountId), inArray(storeScenes.id, ids)))
        ).map((row) => row.id),
  );
  return preview.flatMap((scene) => {
    const storeSceneId = storeSceneIdOf(scene);
    if (!storeSceneId) {
      return [scene];
    }
    const installed = assigned.find(
      (entry) => storeSceneIdOf(entry) === storeSceneId && sceneIdOf(entry) === sceneIdOf(scene),
    );
    const granted = originOf(installed)?.settings;
    if (Array.isArray(granted)) {
      return withSceneSettingGrants([scene], granted.filter((group): group is string => typeof group === "string"));
    }
    return own.has(storeSceneId.toLowerCase()) ? [scene] : withSceneSettingGrants([scene], []);
  });
}
