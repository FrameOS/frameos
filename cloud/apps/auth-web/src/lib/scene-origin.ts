import { strToU8, zipSync } from "fflate";
import { withAppPermissions } from "../../../../../frontend/src/utils/sceneAccess";
import { expandSceneApps } from "../../../../../frontend/src/utils/sceneApp";
import { getScenesBaseUrl } from "./env";
import { readSceneZip } from "./scene-zip";

// Where an installed scene came from — the `origin` field on every scene
// object that leaves the store. The frameos workspace reads it to say
// "installed from …, version N" and to offer an update when the store moves
// on; the self-hosted backend has carried the same field for repository
// templates since before the store existed (frontend/src/utils/sceneOrigin.ts).
//
// The stamp is written at the EGRESS points (device push, scenes.json, zip
// download) from the version row that actually produced the bytes, never at
// publish time: the stored zip stays exactly what was uploaded (object keys
// are content digests, so identical uploads keep deduplicating), old versions
// pick the stamp up without a backfill, and whatever `origin` a publisher's
// own workspace copy carried — their install bookkeeping, or a fork's source
// — is replaced rather than shipped on.
export type StoreSceneOriginSource = {
  id: string;
  slug: string;
  version: number;
};

export type StoreSceneOrigin = {
  /** The scene's public page: `https://scenes.frameos.net/s/<slug>`. */
  href: string;
  /** Store scene uuid — what the assignment and every /api/store route key on. */
  storeSceneId: string;
  /** The store version those bytes came from, as a string like every other origin version. */
  version: string;
  /** The scene's own id inside the published scenes.json (re-links scenes on update). */
  sceneId?: string;
};

export function storeSceneHref(slug: string): string {
  return new URL(`/s/${slug}`, getScenesBaseUrl()).toString();
}

export function storeSceneOrigin(
  source: StoreSceneOriginSource,
): Omit<StoreSceneOrigin, "sceneId"> {
  return {
    href: storeSceneHref(source.slug),
    storeSceneId: source.id,
    version: String(source.version),
  };
}

/**
 * Every scene object of a scenes.json array with its `origin` replaced by
 * this source, and every JavaScript app that has no config.json
 * `permissions` given the list its code calls for (withAppPermissions,
 * frontend/src/utils/sceneAccess.ts). A frame from 2026.10.16 gives an app
 * exactly its list and an app with none nothing, and store versions are
 * immutable zips, many published before the lists existed: this is where
 * they get one. A list the publisher wrote is left as it is: it is what the
 * store's tags show.
 *
 * `appPermissions: false` leaves the apps alone: the device push for a
 * firmware that predates the lists, so the payload changes exactly when the
 * firmware starts reading them and the hub's firmware-change resync
 * (frame-hub, `fromVersion`) delivers them. `storePermission: false` leaves
 * "store" out of a list written here, for the same reason: the push for a
 * firmware from before `frameos.storeAction` asked for it
 * (STORE_PERMISSION_FROM), so a Scene store copy published without a list
 * gets it the moment its frame starts to ask.
 */
export function withStoreSceneOrigin<T>(
  scenes: readonly T[],
  source: StoreSceneOriginSource,
  options: { appPermissions?: boolean; storePermission?: boolean } = {},
): T[] {
  const appPermissions = options.appPermissions !== false;
  const without = options.storePermission === false ? (["store"] as const) : [];
  const origin = storeSceneOrigin(source);
  return scenes.map((scene) => {
    if (!scene || typeof scene !== "object" || Array.isArray(scene)) {
      return scene;
    }
    const id = (scene as { id?: unknown }).id;
    const stamped = {
      ...scene,
      origin: { ...origin, ...(typeof id === "string" ? { sceneId: id } : {}) },
    } as T;
    return appPermissions ? withAppPermissions(stamped, { onlyMissing: true, without }) : stamped;
  });
}

/**
 * Every stamped scene with the service key groups its install was granted, as
 * `origin.settings`. The keys reach a frame as one set, every scene's together
 * (grantedServiceSettingGroupsUnion), so the runtime needs each scene's own
 * list to keep one from reading what another was given (`settingGrants`,
 * frameos/src/frameos/js_runtime/app_runtime.nim).
 */
export function withSceneSettingGrants<T>(scenes: readonly T[], granted: readonly string[]): T[] {
  return scenes.map((scene) => {
    const origin = (scene as { origin?: object } | null)?.origin;
    return origin ? { ...scene, origin: { ...origin, settings: [...granted].sort() } } : scene;
  });
}

function previewOriginOf(scene: unknown): { settings?: unknown } | undefined {
  const origin = (scene as { origin?: unknown } | null)?.origin;
  return origin && typeof origin === "object" ? (origin as { settings?: unknown }) : undefined;
}

/** The list a pushed preview scene was held to, if it was held to one: kept
 *  beside the scene on its command row (`preview.settings`), because the
 *  scene kept there is the one that was asked for, without it. */
export function previewGrantsOf(scene: unknown): string[] | undefined {
  const settings = previewOriginOf(scene)?.settings;
  return Array.isArray(settings)
    ? settings.filter((group): group is string => typeof group === "string")
    : undefined;
}

/** A kept preview scene as it is sent again with a later push
 *  (frames.ts carriedScenePreview): held to the list it was first sent with.
 *  Without this a scene previewed with no keys had them all from the next
 *  push of anything on. */
export function withKeptPreviewGrants<T extends Record<string, unknown>>(scene: T, settings: unknown): T {
  if (!Array.isArray(settings)) {
    return scene;
  }
  const granted = settings.filter((group): group is string => typeof group === "string").sort();
  return { ...scene, origin: { ...previewOriginOf(scene), settings: granted } };
}

// The template interchange zip with every scene in scenes.json stamped. Only
// the three files frameos reads survive (same as the other rebuildZip*
// helpers in store.ts); the manifest and image bytes are copied through.
//
// A scene that is one app (docs/scene-apps.md) leaves as the graph it stands
// for unless `sceneApps` says the reader takes it as it is written: a zip is
// downloaded by hand and imported anywhere, an older backend included, which
// would read such a scene as empty.
export function rebuildZipWithSceneOrigins(
  zipBytes: Buffer,
  source: StoreSceneOriginSource,
  options: { sceneApps?: boolean } = {},
): Buffer | undefined {
  try {
    const files = readSceneZip(zipBytes);
    if (!files?.scenes) {
      return undefined;
    }
    const { folder, manifestPath } = files;
    const scenesBytes = files.scenes;
    const manifestBytes = files.manifest;
    const scenes: unknown = JSON.parse(Buffer.from(scenesBytes).toString("utf8"));
    if (!Array.isArray(scenes)) {
      return undefined;
    }
    const next: Record<string, Uint8Array> = {
      [manifestPath]: manifestBytes,
      [`${folder}scenes.json`]: strToU8(
        JSON.stringify(
          withStoreSceneOrigin(options.sceneApps ? scenes : expandSceneApps(scenes), source),
          null,
          2,
        ),
      ),
    };
    if (files.image) {
      next[`${folder}image.jpg`] = files.image;
    }
    return Buffer.from(zipSync(next));
  } catch {
    return undefined;
  }
}
