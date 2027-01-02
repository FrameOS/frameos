// Cloud-managed frames: enrollment, command queue, settings allowlist, log
// retention. Wire contract: docs/cloud-frames.md at the repo root; design:
// cloud/docs/cloud-frames.md. Free of Next-request imports so the frame hub
// (apps/frame-hub) can share the pure helpers via direct source import.

import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNull, lt, notInArray, or, sql, type SQL } from "drizzle-orm";
import {
  createDb,
  frameAssetFiles,
  frameAssets,
  frameCommands,
  frameEnrollmentTokens,
  frameLogs,
  frameMetrics,
  frames,
  frameSceneAssignments,
  linkedClients,
  storeScenes,
  storeSceneVersions,
  virtualFrames,
} from "@frameos-cloud/db";
import { linkedClientScopes } from "./backend-auth";
import { frameIsCloudRendered } from "./cloud-rendered";
import { accountsUsingFrame, isFrameId, usableFrame } from "./frame-access";
import { holdServerRenderVerb } from "./server-render-state";
import {
  deleteBlobIfUnreferenced,
  frameCacheNamespace,
  readBlob,
  storeBlob,
} from "./blobs";
import { isDeliverableGroup } from "./frame-service-settings";
import { frameLanAccess } from "./frame-lan-access";
import { frameOwningBackend } from "./frame-backend-owner";
import { readVoicePermissions } from "./voice-permissions";
import { commandTtlForFrame } from "./frame-sleep";
import { deployProgressKindForCommand, startDeployProgress } from "./deploy-progress";
import { requiredSettingsForScenes } from "../../../../../frontend/src/sceneWorkspace/lib/preview-settings";
import { scenesForFrame } from "./retired-apps";
import { withKeptPreviewGrants, withSceneSettingGrants, withStoreSceneOrigin } from "./scene-origin";
import { sceneEventMapsOf, withSceneEventMaps } from "./scene-event-map";
import { sceneLayoutsOf, versionIsLayout, withSceneLayouts } from "./scene-layouts";
import { nimSceneNames } from "./store";
import { maxSceneZipUncompressedBytes } from "./store";
import { readSceneZipScenes } from "./scene-zip";
import { esp32TakesScenesInParts, sceneHashes } from "./scenes-patch";
import { newestSceneVersionFor } from "./store-offered";
import { frameosVersionSatisfies } from "./store-versions";
import {
  allContractSettingKeys,
  contractSettingKeys,
  contractSettingKeysSince,
  contractSettingRule,
  contractProfileServes,
  contractSettingSince,
  checkContractSettings,
  validateContractSetting,
  type ContractProfile,
} from "./cloud-frames-contract";
import {
  customEventMaxNameLength,
  scheduleRefusedEvents,
} from "./events-contract.gen";
import { fetchTzSlice } from "./tz-slice";
import { logWarn, reportError } from "./log";
// usage.ts only type-imports from this module, so no runtime cycle.
import {
  cullFrameLogsForFrameOverBudget,
  cullFrameLogsOverBudget,
} from "./usage";

type Database = ReturnType<typeof createDb>;

// drizzle hands a transaction callback a PgTransaction, not the database
// object, and the two are structurally different types. Helpers that must
// work both standalone and inside a transaction take this union so callers
// never have to cast.
export type FramesDatabase =
  | Database
  | Parameters<Parameters<Database["transaction"]>[0]>[0];

export const claimTokenPrefix = "FRCT";
// Base scope for a cloud-managed frame; telemetry scopes are opt-in.
export const frameManagedScope = "frame:managed";
export const frameTelemetryLogsScope = "telemetry:logs";
export const frameTelemetryMetricsScope = "telemetry:metrics";
// Lets the frame PULL the account's service API keys (Unsplash, OpenAI, Home
// Assistant, …) from GET /api/frames/{id}/service-settings. Never a push: see
// enqueueServiceSettingsRefresh below for why the keys stay off the queue.
export const frameServiceSettingsScope = "settings:services";

// Deployment-tunable limits. A self-hoster with 60 frames, or a developer
// re-opening "Add frame" all afternoon, should not have to patch the source.
// Read once at module load: they are used as plain values throughout, and a
// limit that changes mid-process would be worse than one that needs a restart.
function limitFromEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    // Don't fail the boot over a typo'd limit, but don't silently run with a
    // nonsense one either.
    logWarn("frames.invalid_limit_env", {
      fallback,
      name,
      value: raw,
    });
    return fallback;
  }
  return parsed;
}

// The frame quota is part of the free tier, so it is defined with the rest of
// it in usage.ts and re-exported here for the many callers that already import
// it from this module.
export { maxFramesPerAccount } from "./usage";
// Outstanding unused claim codes. This bounds how many enrollment secrets can
// be live at once; it is not a product limit, so when an account reaches it we
// evict its oldest unused single-use code rather than refuse (see
// makeRoomForClaimToken) — the bound holds either way.
export const maxClaimTokensPerAccount = limitFromEnv(
  "FRAMEOS_CLOUD_MAX_CLAIM_TOKENS_PER_ACCOUNT",
  50,
);
export const claimTokenTtlMs =
  limitFromEnv("FRAMEOS_CLOUD_CLAIM_TOKEN_TTL_HOURS", 24) * 60 * 60 * 1000;
// Hard per-frame log retention cap. Retained bytes count toward the
// account's storage usage; db-cleanup.sh prunes by age as well.
export const maxLogsPerFrame = 5000;
export const maxLogBatch = 200;
export const maxLogLineBytes = 8 * 1024;

// Cap on the assembled set_scenes payload. The hub ships it to the device in
// ONE WebSocket frame and the device (a Pi Zero, sometimes an ESP32) caps its
// inbound message size at 4 MiB — stay comfortably below that so the JSON
// envelope, checksum and framing overhead still fit. Assignment fails with
// scenes_payload_too_large rather than queueing a push the device will drop.
export const maxScenesPayloadBytes = 3 * 1024 * 1024;

// The same cap for an ESP32 that takes its set in parts (scenes-patch.ts
// nextScenesPart): no message carries the set whole, so what bounds it is
// what the cloud builds, queues and hashes at once. Its room for scene files
// is the board's to say.
export const maxScenesPartsPayloadBytes = 12 * 1024 * 1024;

/** The most bytes of scenes a push to this frame may carry. */
export function maxScenesPayloadBytesFor(frame: {
  frameosVersion: string | null;
  hardware: unknown;
  settings: unknown;
}): number {
  // A board the cloud renders for is sent none of them, and the renderer
  // loads the whole set at every picture.
  return frameHardwareIsEsp32(frame) &&
    esp32TakesScenesInParts(frame.frameosVersion) &&
    !frameIsCloudRendered(frame)
    ? maxScenesPartsPayloadBytes
    : maxScenesPayloadBytes;
}

// Scene files read from the object store at once while a push is built: a
// set of 250 read one after another is many seconds, and a store zip may be
// 8 MiB.
const sceneFilesAtOnce = 8;

// The declarative settings a set_settings push may carry, and their value
// rules, come from the verb contract (docs/cloud-frames-contract.json →
// cloud-frames-contract.gen.ts, walked by cloud-frames-contract.ts). The
// Linux runtime and the ESP32 firmware validate against the same document
// and docs/cloud-frames-fixtures.json pins all three to one verdict — the
// device refuses the WHOLE verb when it sees a key it does not know, so a
// list declared three times was a push silently dropped waiting to happen.
//
// A Map, not a plain object: `allowedFrameSettings["toString"]` on an object
// resolves through Object.prototype to a truthy, callable function that
// returns a truthy string, so a prototype key would pass validation — and
// "__proto__" / "valueOf" would throw a TypeError instead.
//
// Each check is "acceptable on SOME profile"; the settings route applies the
// exact profile once it knows the device (checkContractSettings). Companion
// keys (the ESP32's tzdata slice) are not here: the cloud attaches them
// itself in frameSettingsDevicePayload, a client never sends them.
export const allowedFrameSettings = new Map<
  string,
  (value: unknown) => boolean
>(allContractSettingKeys().map((key) => [key, (value) => validateContractSetting(key, value)]));

function ruleBound(key: string, profile: ContractProfile, bound: "min" | "max"): number {
  const value = contractSettingRule(key, profile)?.[bound];
  if (value === undefined) throw new Error(`contract: ${key} has no ${bound} on ${profile}`);
  return value;
}

// Bounds shared with the device (the contract's max_http_response_bytes rule):
// the ceiling is the runtime's own default (64 MiB), so a push can lower a Pi
// Zero's per-request memory bound but never raise it.
export const minMaxHttpResponseBytes = ruleBound("max_http_response_bytes", "linux", "min");
export const maxMaxHttpResponseBytes = ruleBound("max_http_response_bytes", "linux", "max");

// The batches the Linux runtime learned keys in, by firmware floor (the
// contract's `since`). Every one of them must ALSO be in allowedFrameSettings
// (it is — same table); the settings route refuses them for frames whose
// reported firmware predates the batch (and for esp32 frames, whose firmware
// has no consumer for any of them).
export const extendedFrameSettingsMinVersion = "2026.8.30";
export const extendedFrameSettingKeys = new Set(contractSettingKeysSince("linux", extendedFrameSettingsMinVersion));

/**
 * Does a frame reporting `frameosVersion` understand the extended settings
 * batch? Three answers, mirrored by the SPA's cloudFrameSupportsExtendedSettings
 * (frontend/src/utils/cloudFrameSettings.ts) — the two must agree or the SPA
 * offers fields the route refuses:
 *  - a parseable version compares against extendedFrameSettingsMinVersion;
 *  - a non-empty but unparseable one ("unknown", a dev build) is trusted —
 *    dev builds carry the newest code, and refusing them would make the
 *    batch untestable against a locally built frame;
 *  - null/empty (the frame never reported one, i.e. never connected) is NOT:
 *    nothing is known about the firmware, and a push that sits queued until
 *    a first connect that then refuses it helps nobody.
 */
export function frameSupportsExtendedSettings(
  frameosVersion: string | null | undefined,
): boolean {
  return frameSupportsSettingsFrom(extendedFrameSettingsMinVersion, frameosVersion);
}

// The 2026.8.31 hardware batch: keys the display driver reads at init.
export const hardwareFrameSettingsMinVersion = "2026.8.31";
export const hardwareFrameSettingKeys = new Set(contractSettingKeysSince("linux", hardwareFrameSettingsMinVersion));

export function frameSupportsHardwareSettings(
  frameosVersion: string | null | undefined,
): boolean {
  return frameSupportsSettingsFrom(hardwareFrameSettingsMinVersion, frameosVersion);
}

// The 2026.9.23 input batch: `input_settings` (keyboard layout + grab), and
// the release that taught `gpio_buttons` items an optional `role`. The key
// itself is older (2026.8.31), so its contract `since` cannot carry the
// sub-key's floor; frameSettingsRefusal gates a `role` on this one by hand,
// mirrored by the SPA (cloudFrameSettingsPayload strips roles below it).
export const inputFrameSettingsMinVersion = "2026.9.23";
export const inputFrameSettingKeys = new Set(contractSettingKeysSince("linux", inputFrameSettingsMinVersion));
export const gpioButtonRolesMinVersion = inputFrameSettingsMinVersion;

export function frameSupportsInputSettings(
  frameosVersion: string | null | undefined,
): boolean {
  return frameSupportsSettingsFrom(inputFrameSettingsMinVersion, frameosVersion);
}

// The 2026.10.2 colours batch: `colors` (the automatic fit of drawn images
// into the panel's range, and a frame-wide correction), read on every
// render, no restart. Pi/Linux only for now: the ESP32 fits by default but
// has no settings slot for the block yet.
export const colorsFrameSettingsMinVersion = "2026.10.2";
export const colorsFrameSettingKeys = new Set(contractSettingKeysSince("linux", colorsFrameSettingsMinVersion));

// FrameOS Neutral or FrameOS Warm (`colors.dither`): a key inside a block
// older than it, gated by hand like a button's `role`.
export const ditherMinVersion = "2026.12.8";

// The 2026.10.20 event map: `event_map`, what the frame's buttons do whatever
// scene shows (docs/events.md "Event map"; "Button actions" in Settings),
// applied live. Both profiles learned it in the same release.
export const eventMapFrameSettingsMinVersion = "2026.10.20";
export const eventMapFrameSettingKeys = new Set(contractSettingKeysSince("linux", eventMapFrameSettingsMinVersion));

export function frameSupportsEventMapSettings(
  frameosVersion: string | null | undefined,
): boolean {
  return frameSupportsSettingsFrom(eventMapFrameSettingsMinVersion, frameosVersion);
}

// 2026.10.22: `render_scale`, what a UI from a .tsx/.jsx app is laid out for
// (frame.json `renderScale`, 0 = automatic), applied on the next render. Both
// profiles learned it in the same release; the SPA's floor is
// renderScaleCloudFrameSettingsMinVersion.
export const renderScaleFrameSettingsMinVersion = "2026.10.22";
export const renderScaleFrameSettingKeys = new Set<string>(
  [...contractSettingKeysSince("linux", renderScaleFrameSettingsMinVersion)].filter((key) => key === "render_scale"),
);
export const esp32RenderScaleFrameSettingKeys = new Set<string>(
  [...contractSettingKeysSince("esp32", renderScaleFrameSettingsMinVersion)].filter((key) => key === "render_scale"),
);

export function frameSupportsRenderScaleSettings(
  frameosVersion: string | null | undefined,
): boolean {
  return frameSupportsSettingsFrom(renderScaleFrameSettingsMinVersion, frameosVersion);
}

// 2026.11.5: `frame_settings_on_screen`, whether the settings on the frame's
// own screen offer the frame page behind the gear (docs/scene-settings.md
// "The frame page"). Both profiles learned it in the same release; the SPA's
// floor is frameSettingsOnScreenCloudFrameSettingsMinVersion.
export const frameSettingsOnScreenFrameSettingsMinVersion = "2026.11.5";
export const frameSettingsOnScreenFrameSettingKeys = new Set<string>(
  [...contractSettingKeysSince("linux", frameSettingsOnScreenFrameSettingsMinVersion)].filter(
    (key) => key === "frame_settings_on_screen",
  ),
);
export const esp32FrameSettingsOnScreenFrameSettingKeys = new Set<string>(
  [...contractSettingKeysSince("esp32", frameSettingsOnScreenFrameSettingsMinVersion)].filter(
    (key) => key === "frame_settings_on_screen",
  ),
);

export function frameSupportsFrameSettingsOnScreen(
  frameosVersion: string | null | undefined,
): boolean {
  return frameSupportsSettingsFrom(frameSettingsOnScreenFrameSettingsMinVersion, frameosVersion);
}

export function frameSupportsColorsSettings(
  frameosVersion: string | null | undefined,
): boolean {
  return frameSupportsSettingsFrom(colorsFrameSettingsMinVersion, frameosVersion);
}

function gpioButtonsCarryRoles(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.some((button) => Boolean(button) && typeof button === "object" && "role" in (button as object))
  );
}

/**
 * Whether the frame's enrollment hardware report says esp32 (any variant —
 * "esp32-s3" etc). The chip's firmware speaks a narrower set_settings
 * profile than the Pi runtime, so both the settings route and the rename
 * route branch on this.
 */
export function frameHardwareIsEsp32(frame: {
  hardware: unknown;
}): boolean {
  const platform = (frame.hardware as { platform?: unknown } | null)
    ?.platform;
  return (
    typeof platform === "string" && platform.toLowerCase().startsWith("esp32")
  );
}

/**
 * A device's hardware report as a plane keeps it: whole within `maxBytes`
 * (the frame hub's maxHardwareBytes, and an enrollment's the same), else
 * without the one part that grows with the scenes, an ESP32's size of each
 * scene on its state partition (`storage.sceneBytes`: up to 256 of them from
 * firmware 2026.11.17, some 12 KB of ids), else nothing. A report over the
 * cap used to be dropped whole, its platform with it. Never cut otherwise:
 * what is kept is what the device said.
 */
export function hardwareReport(value: unknown, maxBytes: number): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const fits = (report: unknown) => {
    try {
      return Buffer.byteLength(JSON.stringify(report) ?? "null", "utf8") <= maxBytes;
    } catch {
      return false;
    }
  };
  const report = value as Record<string, unknown>;
  if (fits(report)) {
    return report;
  }
  const storage = report.storage;
  if (storage && typeof storage === "object" && !Array.isArray(storage) && "sceneBytes" in storage) {
    const { sceneBytes: _sizes, ...rest } = storage as Record<string, unknown>;
    const lighter = { ...report, storage: rest };
    if (fits(lighter)) {
      return lighter;
    }
  }
  return null;
}

/**
 * Whether the frame's hardware report says Pico ("pico-w", "pico-2w"): the
 * thin client, which the cloud always draws for (cloud-rendered.ts) and which
 * takes the contract's `pico` profile, a handful of settings and verbs.
 */
export function frameHardwareIsPico(frame: { hardware: unknown }): boolean {
  const platform = (frame.hardware as { platform?: unknown } | null)?.platform;
  return typeof platform === "string" && platform.toLowerCase().startsWith("pico");
}

/**
 * The longest message a Pico keeps of what the cloud sends
 * (PK_CLOUD_MESSAGE_MAX in embedded/pico/src/pk_cloud_session.h: the buffer
 * is in its RAM beside one TLS session); a longer one it answers
 * `message_too_large`. The settings of one push have this less the message
 * around them (its id and type).
 */
export const picoMaxMessageBytes = 6144;
export const picoSettingsMaxBytes = picoMaxMessageBytes - 256;

/** The contract profile a frame validates against. */
export function frameContractProfile(frame: { hardware: unknown }): ContractProfile {
  return frameHardwareIsEsp32(frame) ? "esp32" : frameHardwareIsPico(frame) ? "pico" : "linux";
}

/**
 * Whether this frame's device serves `verb` at all. A frame is still sent a
 * verb it does not serve when somebody asks for it by name, and answers
 * `unsupported_verb`; this is for what the cloud would queue by itself.
 */
export function frameServesVerb(frame: { hardware: unknown }, verb: string): boolean {
  return contractProfileServes(frameContractProfile(frame), verb);
}

// The first FrameOS that gives a JavaScript app exactly its config.json
// `permissions` (and an app with no list nothing): JsAssetGrant in
// frameos/src/frameos/js_runtime/app_runtime.nim.
export const APP_PERMISSIONS_FROM = "2026.10.16";

// The first FrameOS whose `frameos.storeAction` is for an app that asks for
// the "store" permission (app_runtime.nim `storeGrant`). An older one runs
// it for any app, so the list a push writes for an app that has none
// (scene-origin.ts) names "store" from here on only: the payload changes
// when the firmware crosses it, and the hub pushes the frame's scenes again
// (frame-hub, the firmware-change resync) instead of leaving the Scene store
// on the frame without the permission it now needs.
export const STORE_PERMISSION_FROM = "2026.11.15";

// The first FrameOS that holds a scene to the service keys it was granted
// (`origin.settings`, scene-origin.ts `withSceneSettingGrants`). The lists are
// written for it and newer alone, so the hub's firmware-change resync brings
// them to a frame that updates.
export const SCENE_KEY_GRANTS_FROM = "2026.12.8";

// On a FrameOS from before that, every scene reads every key the frame holds,
// so a guest puts no code on one (docs/cloud-frames.md "What a guest may not
// do"): the owner's keys would be the guest's scene's to read.
export const guestNeedsNewerFrameos = "guest_needs_newer_frameos";
export const guestNeedsNewerFrameosDetail = `This frame is shared with you, and its FrameOS is older than ${SCENE_KEY_GRANTS_FROM}. Update it first, or ask its owner to put the scene on it.`;

/** Whether this frame's FrameOS holds a scene to the keys it was granted. */
export function frameHoldsScenesToGrants(frame: { frameosVersion: string | null }): boolean {
  return frameSupportsSettingsFrom(SCENE_KEY_GRANTS_FROM, frame.frameosVersion);
}

/** The three-way answer above, for any floor. */
export function frameSupportsSettingsFrom(
  minVersion: string,
  frameosVersion: string | null | undefined,
): boolean {
  if (typeof frameosVersion !== "string" || frameosVersion.trim().length === 0) {
    return false;
  }
  return frameosVersionSatisfies(minVersion, frameosVersion);
}

/**
 * Why a device of `frame`'s profile and firmware would refuse `settings`,
 * before anything is queued: a key its profile does not take
 * (settings_not_supported_by_device), a key its firmware is too old for
 * (settings_need_newer_firmware, with the lowest floor that would do), or a
 * value outside the profile's rules (invalid_settings — e.g. nine GPIO
 * buttons for a chip whose table holds eight). null when the push would be
 * accepted. Every answer is the contract's, so this and the device agree.
 */
export function frameSettingsRefusal(
  frame: { frameosVersion: string | null | undefined; hardware: unknown },
  settings: Record<string, unknown>,
): { error: string; minFrameosVersion?: string } | null {
  const profile = frameContractProfile(frame);
  const keys = Object.keys(settings);
  if (keys.some((key) => contractSettingSince(key, profile) === undefined)) {
    return { error: "settings_not_supported_by_device" };
  }
  const floors = keys
    .map((key) => contractSettingSince(key, profile))
    .filter((since): since is string => typeof since === "string" && !frameSupportsSettingsFrom(since, frame.frameosVersion))
    .sort((a, b) => (frameosVersionSatisfies(a, b) ? 1 : -1));
  const lowestFloor = floors[0];
  if (lowestFloor !== undefined) {
    return { error: "settings_need_newer_firmware", minFrameosVersion: lowestFloor };
  }
  if (checkContractSettings(settings, profile) !== null) {
    return { error: "invalid_settings" };
  }
  // A Pico reads one message into a buffer of a few KB. Each value may be
  // within its rule and the push still be longer than that (a long button
  // map with a palette and the colors): refused here, where the owner hears
  // it, and never queued for a board that would answer `message_too_large`
  // after the cloud had already taken the settings as its own.
  if (profile === "pico" && Buffer.byteLength(JSON.stringify(settings), "utf8") > picoSettingsMaxBytes) {
    return { error: "settings_too_large_for_device" };
  }
  // A button `role` is a sub-key of a key older than it: Linux firmware
  // between 2026.8.31 and the input batch refuses the whole push on it.
  if (
    profile === "linux" &&
    gpioButtonsCarryRoles(settings.gpio_buttons) &&
    !frameSupportsSettingsFrom(gpioButtonRolesMinVersion, frame.frameosVersion)
  ) {
    return { error: "settings_need_newer_firmware", minFrameosVersion: gpioButtonRolesMinVersion };
  }
  const colors = settings.colors;
  if (
    typeof colors === "object" && colors !== null && "dither" in colors &&
    !frameSupportsSettingsFrom(ditherMinVersion, frame.frameosVersion)
  ) {
    return { error: "settings_need_newer_firmware", minFrameosVersion: ditherMinVersion };
  }
  // The triple press is a value inside a key older than it: a runtime before
  // it never makes a `triplePress`, and an ESP32 before it keeps eight rules
  // of a map at most (its compiled contract refuses the whole push on a ninth).
  const eventMap = Array.isArray(settings.event_map) ? settings.event_map : null;
  if (
    eventMap &&
    !frameSupportsSettingsFrom(triplePressMinVersion, frame.frameosVersion) &&
    (eventMapBindsTriplePress(eventMap) || (profile === "esp32" && eventMap.length > esp32EventMapRulesBeforeTriplePress))
  ) {
    return { error: "settings_need_newer_firmware", minFrameosVersion: triplePressMinVersion };
  }
  // The screen lock is a value inside a key older than it too: an ESP32
  // before it refuses the whole push (its compiled contract's emits), and an
  // older runtime never locks.
  if (eventMap && eventMapEmits(eventMap, "screenLock") && !frameSupportsSettingsFrom(screenLockMinVersion, frame.frameosVersion)) {
    return { error: "settings_need_newer_firmware", minFrameosVersion: screenLockMinVersion };
  }
  // And so is the light on and off.
  if (eventMap && eventMapEmits(eventMap, "toggleLight") && !frameSupportsSettingsFrom(toggleLightMinVersion, frame.frameosVersion)) {
    return { error: "settings_need_newer_firmware", minFrameosVersion: toggleLightMinVersion };
  }
  return null;
}

// 2026.11.17: `screenLock` (docs/buttons.md "The screen lock"), emitted by a
// rule of `event_map` (the reTerminal Sticky's UP and DOWN held). The events
// contract's `screenLock.since`.
export const screenLockMinVersion = "2026.11.17";

// 2026.12.5: `toggleLight` (docs/buttons.md "The light"), emitted by a rule of
// `event_map` (the XTEINK X4 Pro's LEFT and RIGHT pressed together). The
// events contract's `toggleLight.since`.
export const toggleLightMinVersion = "2026.12.5";

/** Whether a rule of `rules` emits `emit`. */
export function eventMapEmits(rules: readonly unknown[], emit: string): boolean {
  return rules.some((rule) => !!rule && typeof rule === "object" && (rule as { emit?: unknown }).emit === emit);
}

// 2026.11.15: a button's `triplePress` (docs/events.md "Buttons"), bound by a
// rule of `event_map`; the same release lets an ESP32 keep twelve rules
// where it kept eight (the reTerminal Sticky's preset is nine). The events
// contract's `buttons.triplePressSince`.
export const triplePressMinVersion = "2026.11.15";
export const esp32EventMapRulesBeforeTriplePress = 8;

/** Whether a rule of the map matches a `triplePress` (what it does with it is the rule's). */
export function eventMapBindsTriplePress(rules: readonly unknown[]): boolean {
  return rules.some((rule) => {
    const match = rule && typeof rule === "object" ? (rule as { match?: unknown }).match : undefined;
    return !!match && typeof match === "object" && (match as { action?: unknown }).action === "triplePress";
  });
}

// Palette / partial-refresh / GPIO bounds, from the contract's rules.
function ruleNumber(value: number | undefined, what: string): number {
  if (value === undefined) throw new Error(`contract: ${what} is not in the table`);
  return value;
}
export const maxPaletteColors = ruleNumber(
  contractSettingRule("palette", "linux")?.keys?.colors?.maxItems, "palette.colors.maxItems");
export const maxPartialRefreshesBeforeFull = ruleNumber(
  contractSettingRule("device_config", "linux")?.keys?.partialMaxRefreshesBeforeFull?.max,
  "device_config.partialMaxRefreshesBeforeFull.max");
export const maxGpioButtons = ruleNumber(contractSettingRule("gpio_buttons", "linux")?.maxItems, "gpio_buttons.maxItems");
export const maxGpioButtonPin = ruleNumber(
  contractSettingRule("gpio_buttons", "linux")?.items?.keys?.pin?.max, "gpio_buttons.items.pin.max");

export const allowedFrameCommandTypes = new Set([
  "get_metrics",
  // Advisory only: the device fetches the manifest and verifies the image
  // signature itself (docs/cloud-frames.md "Signed OTA") — the queue can
  // only suggest, never install.
  "notify_update_available",
  "reboot",
  // Zero-payload nudge: "your service settings changed, re-pull them".
  // Carries no keys — see enqueueServiceSettingsRefresh.
  "refresh_service_settings",
  "render",
  "restart_runtime",
  // An event for the scene the frame is showing ({name, payload?}): `button`,
  // `setSceneState`, or a custom event the scene declares with the `cloud`
  // origin. Never a device command — those are the verbs around it — and only
  // for a frame whose FrameOS knows the verb; the command route asks both
  // (sceneEventCommand, the event contract's `since`).
  "scene_event",
  "set_current_scene",
  // Powers the panel itself down or up ({on: bool}) — a driver capability
  // only some displays have, which is why the workspace offers it per device
  // rather than per plane. Linux only: e-paper holds its image unpowered.
  "set_display_power",
  "set_schedule",
]);

/**
 * Settings a frame had once and has no more: `interval` (a frame renders on
 * its scenes' refresh intervals). An app or a script from before still sends
 * them; they are dropped, never refused, so its other keys still go.
 */
export const retiredFrameSettings: readonly string[] = ["interval"];

/** `value` without the retired keys; `value` itself when it is no object. */
export function withoutRetiredFrameSettings(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter(([key]) => !retiredFrameSettings.includes(key)),
  );
}

export function validateFrameSettings(
  value: unknown,
  profile?: ContractProfile,
): { settings?: Record<string, unknown>; error?: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { error: "invalid_settings" };
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) {
    return { error: "invalid_settings" };
  }
  if (profile) {
    // The device's exact verdict (the same one it would ack).
    const error = checkContractSettings(Object.fromEntries(entries), profile);
    return error ? { error } : { settings: Object.fromEntries(entries) };
  }
  for (const [key, entryValue] of entries) {
    const check = allowedFrameSettings.get(key);
    // One disallowed key refuses the whole payload — a partial apply would
    // make the device and the control plane disagree about what was set.
    if (!check || !check(entryValue)) {
      return { error: "setting_not_allowed" };
    }
  }
  return { settings: Object.fromEntries(entries) };
}

// The settings a claim token may seed its frames with (the claim-tokens
// route's `settings`): what the flasher's pick of a USB disk device says
// (docs/usb-disk.md, `usbDiskDeviceSettings` in the SPA), every value as an
// ESP32 takes it. Nothing else rides a token: a frame's other settings are
// pushed by its owner, to a device that acks them.
export const claimTokenSeedSettingKeys: ReadonlySet<string> = new Set([
  "usb_folder",
  "usb_file",
  "usb_replug_ms",
  "usb_inks",
  "usb_width",
  "usb_height",
  "render_mode",
  // How the pictures go and the display's network standby; never its PIN,
  // which the flasher sets on the board's console alone.
  "picture_via",
  "emdx_host",
  "emdx_standby",
]);

export function claimTokenSeedSettings(
  value: unknown,
): { settings: Record<string, unknown> | null; error?: undefined } | { error: string } {
  if (value === undefined || value === null) {
    return { settings: null };
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    return { error: "invalid_settings" };
  }
  const settings = { ...(value as Record<string, unknown>) };
  if (Object.keys(settings).length === 0) {
    return { settings: null };
  }
  if (Object.keys(settings).some((key) => !claimTokenSeedSettingKeys.has(key))) {
    return { error: "setting_not_allowed" };
  }
  const error = checkContractSettings(settings, "esp32");
  return error ? { error } : { settings };
}

// The ESP32 firmware's profile of set_settings, from the contract: the keys
// that map onto its NVS config and no other. Everything else has no
// on-device consumer, so the firmware refuses the WHOLE verb on them and the
// route refuses them up front instead of half-applying a push. The keys only
// the chip knows (the power management block) are refused up front for
// non-esp32 frames for the same reason.
export const esp32SettableKeys = new Set(contractSettingKeys("esp32"));
export const esp32OnlySettableKeys = new Set(
  contractSettingKeys("esp32").filter((key) => contractSettingSince(key, "linux") === undefined),
);

// The floors at which the firmware learned keys (the contract's `since`);
// older firmware refuses the whole verb on them, so the route gates each on
// the reported version, like the Linux batches.
export const esp32ExtendedFrameSettingsMinVersion = "2026.8.31";
export const esp32ExtendedFrameSettingKeys = new Set(contractSettingKeysSince("esp32", esp32ExtendedFrameSettingsMinVersion));
export const esp32MaxGpioButtons = ruleNumber(contractSettingRule("gpio_buttons", "esp32")?.maxItems, "gpio_buttons.maxItems (esp32)");

export const esp32TimeZoneFrameSettingsMinVersion = "2026.8.34";
export const esp32TimeZoneFrameSettingKeys = new Set(contractSettingKeysSince("esp32", esp32TimeZoneFrameSettingsMinVersion));

export const esp32ColorsFrameSettingsMinVersion = "2026.10.2";
export const esp32ColorsFrameSettingKeys = new Set(contractSettingKeysSince("esp32", esp32ColorsFrameSettingsMinVersion));

// 2026.10.4: `palette`, the colour list the ESP32 packer dithers to (the
// names stay in the cloud). Live on the next render, no reboot.
export const esp32PaletteFrameSettingsMinVersion = "2026.10.4";
export const esp32PaletteFrameSettingKeys = new Set(contractSettingKeysSince("esp32", esp32PaletteFrameSettingsMinVersion));

export const esp32BatteryEnablePinFrameSettingsMinVersion = "2026.8.39";
export const esp32BatteryEnablePinFrameSettingKeys = new Set(
  contractSettingKeysSince("esp32", esp32BatteryEnablePinFrameSettingsMinVersion),
);

// 2026.10.12: `buzzer_pin`, the buzzer a GPIO button press sounds (-1 =
// silent), and `buzzer_tone_hz`, its pitch. Live, no reboot.
export const esp32BuzzerFrameSettingsMinVersion = "2026.10.12";
export const esp32BuzzerFrameSettingKeys = new Set(contractSettingKeysSince("esp32", esp32BuzzerFrameSettingsMinVersion));

// 2026.10.20: `event_map`, the frame's button actions (the same floor as the
// Linux runtime's: eventMapFrameSettingsMinVersion), and `voice_chat`, the
// microphone switch of the voice chat (docs/voice-chat.md; which key talks is
// a rule of `event_map`). Both live, no reboot. One firmware floor, two
// features: each set names its own key, so a caller gating on one does not
// carry the other.
export const esp32EventMapFrameSettingKeys = new Set<string>(
  [...contractSettingKeysSince("esp32", eventMapFrameSettingsMinVersion)].filter((key) => key === "event_map"),
);
export const esp32VoiceChatFrameSettingsMinVersion = "2026.10.20";
export const esp32VoiceChatFrameSettingKeys = new Set<string>(
  [...contractSettingKeysSince("esp32", esp32VoiceChatFrameSettingsMinVersion)].filter((key) => key === "voice_chat"),
);
// The microphone's pins (`mic_clk_pin`, `mic_data_pin`, `mic_pwr_pin`, -1 =
// none), on the same floor: the firmware reads them at every voice session's
// start, so live, no reboot.
export const esp32MicrophoneFrameSettingKeys = new Set<string>(
  [...contractSettingKeysSince("esp32", esp32VoiceChatFrameSettingsMinVersion)].filter((key) => key.startsWith("mic_")),
);
// The status LED (`led_pin`, -1 = none; `led_type`: gpio, gpio_inverted,
// ws2812), the same floor again: it follows the buzzer's notes (fos_led.c),
// read at every note, so live, no reboot.
export const esp32LedFrameSettingKeys = new Set<string>(
  [...contractSettingKeysSince("esp32", esp32VoiceChatFrameSettingsMinVersion)].filter((key) => key.startsWith("led_")),
);
// 2026.11.6: `touch_beep`, the click of a press on the glass and the chirps of
// a load someone asked for on e-paper. Live, no reboot.
export const esp32TouchBeepFrameSettingsMinVersion = "2026.11.6";
export const esp32TouchBeepFrameSettingKeys = new Set(
  contractSettingKeysSince("esp32", esp32TouchBeepFrameSettingsMinVersion),
);
// 2026.11.7: `cpu_mode`, the chip's clock (160 MHz battery, 240 performance,
// auto by the board). Read at boot: the device reboots to take it.
export const esp32CpuModeFrameSettingsMinVersion = "2026.11.7";
export const esp32CpuModeFrameSettingKeys = new Set(
  contractSettingKeysSince("esp32", esp32CpuModeFrameSettingsMinVersion),
);
// 2026.11.15: `cpu_mode` on a Pi/Linux frame too, its kernel's CPU governor
// (battery powersave, performance performance, auto ondemand;
// frameos/src/frameos/cpu_governor.nim). Live, no restart. The SPA's floor is
// cpuModeCloudFrameSettingsMinVersion.
export const cpuModeFrameSettingsMinVersion = "2026.11.15";
export const cpuModeFrameSettingKeys = new Set<string>(
  [...contractSettingKeysSince("linux", cpuModeFrameSettingsMinVersion)].filter((key) => key === "cpu_mode"),
);
// 2026.12.6: `epaper_waveform`, the experimental e-paper waveform
// (docs/epaper-waveforms.md), on a Pi and an ESP32 in the same release, and
// beside it `epaper_waveform_options`, that waveform's options: text the
// frame alone reads (`name=value` pairs), held here to the contract's length
// and never read for its pairs. The panel driver takes both at init: the
// frame restarts for them.
export const epaperWaveformFrameSettingsMinVersion = "2026.12.6";
const epaperWaveformKeys: ReadonlySet<string> = new Set(["epaper_waveform", "epaper_waveform_options"]);
export const epaperWaveformFrameSettingKeys = new Set<string>(
  [...contractSettingKeysSince("linux", epaperWaveformFrameSettingsMinVersion)].filter((key) => epaperWaveformKeys.has(key)),
);
export const esp32EpaperWaveformFrameSettingKeys = new Set<string>(
  [...contractSettingKeysSince("esp32", epaperWaveformFrameSettingsMinVersion)].filter((key) => epaperWaveformKeys.has(key)),
);
// 2026.11.7 too: `render_mode`, where the scenes run (docs/server-rendering.md).
// Live: the next render pass pulls its picture from the cloud, or renders.
export const esp32RenderModeFrameSettingsMinVersion = "2026.11.7";
export const esp32RenderModeFrameSettingKeys = new Set<string>(
  [...contractSettingKeysSince("esp32", esp32RenderModeFrameSettingsMinVersion)].filter((key) => key === "render_mode"),
);
// 2026.11.15: `click_sounds`, the sounds of a tap and a press (silent or the
// buzzer's own). Live, no reboot; set on the frame page too, and adopted.
export const esp32ClickSoundsFrameSettingsMinVersion = "2026.11.15";
export const esp32ClickSoundsFrameSettingKeys = new Set<string>(
  contractSettingKeysSince("esp32", esp32ClickSoundsFrameSettingsMinVersion),
);
// 2026.11.16: `brightness`, `dim_after_seconds`, `dim_brightness`: the glass's
// brightness and its dim after idle, where the display can set it (the round
// AMOLED, the CrowPanel watch). Live, no reboot.
export const esp32BrightnessFrameSettingsMinVersion = "2026.11.16";
export const esp32BrightnessFrameSettingKeys = new Set<string>(
  contractSettingKeysSince("esp32", esp32BrightnessFrameSettingsMinVersion),
);
// 2026.11.17: `auto_rotate`, the picture turned upright as the frame is
// turned, by its accelerometer (docs/accelerometer.md). Live; set on the frame
// page too, and adopted.
export const esp32AutoRotateFrameSettingsMinVersion = "2026.11.17";
export const esp32AutoRotateFrameSettingKeys = new Set<string>(
  contractSettingKeysSince("esp32", esp32AutoRotateFrameSettingsMinVersion),
);
// 2026.12.2: the USB disk (a board reporting the USB_DISK panel,
// docs/usb-disk.md): `usb_folder`, `usb_file`, `usb_replug_ms`, `usb_inks`
// live from the next picture, `usb_width`, `usb_height` at a restart. The device does not
// report them back (no frame page of its own), so they are not adopted.
export const esp32UsbDiskFrameSettingsMinVersion = "2026.12.2";
export const esp32UsbDiskFrameSettingKeys = new Set<string>(
  [...contractSettingKeysSince("esp32", esp32UsbDiskFrameSettingsMinVersion)].filter((key) => key.startsWith("usb_")),
);
// 2026.12.8: `dim_render_seconds`, how often a dimmed glass is drawn (on the
// clock's whole ones: 60 is on the minute). Live.
export const esp32DimRenderFrameSettingsMinVersion = "2026.12.8";
export const esp32DimRenderFrameSettingKeys = new Set<string>(
  [...contractSettingKeysSince("esp32", esp32DimRenderFrameSettingsMinVersion)].filter(
    (key) => key === "dim_render_seconds",
  ),
);
// 2026.12.3: `sleep_mark`, the moon a deep-sleeping e-paper frame draws over
// its picture. Live: switched off, the next wake renders over it.
export const esp32SleepMarkFrameSettingsMinVersion = "2026.12.3";
export const esp32SleepMarkFrameSettingKeys = new Set<string>(
  contractSettingKeysSince("esp32", esp32SleepMarkFrameSettingsMinVersion),
);
// 2026.12.10: `partial_refresh`, the 7.5" B's quick black-and-white refresh.
// Live: the next picture goes by it.
export const esp32PartialRefreshFrameSettingsMinVersion = "2026.12.10";
export const esp32PartialRefreshFrameSettingKeys = new Set<string>(
  [...contractSettingKeysSince("esp32", esp32PartialRefreshFrameSettingsMinVersion)].filter(
    (key) => key === "partial_refresh",
  ),
);
// 2026.12.7: a USB disk board's Samsung EMDX on the network
// (docs/usb-disk.md "The display on the network"): `emdx_host`, `emdx_pin`
// and `emdx_standby` live (read again at once), `picture_via` at a restart.
export const esp32EmdxFrameSettingsMinVersion = "2026.12.7";
export const esp32EmdxFrameSettingKeys = new Set<string>(
  [...contractSettingKeysSince("esp32", esp32EmdxFrameSettingsMinVersion)].filter(
    (key) => key.startsWith("emdx_") || key === "picture_via",
  ),
);
// 2026.12.7: the frame's volume and mute (docs/audio.md), live: the next
// sound is at the new level; and the microphone's switch and gain.
export const esp32SoundFrameSettingsMinVersion = "2026.12.7";
export const esp32SoundFrameSettingKeys = new Set<string>(
  [...contractSettingKeysSince("esp32", esp32SoundFrameSettingsMinVersion)].filter(
    (key) => key === "volume" || key === "muted" || key === "microphone_off" || key === "input_gain",
  ),
);

// An IANA zone name as the device console and fos_tz accept it
// ("Europe/Brussels", "UTC", "America/Argentina/Buenos_Aires"); the tzdata
// slice lookup is what rejects unknown-but-well-formed names later.
export function isValidTimeZoneName(value: unknown): value is string {
  return validateContractSetting("timezone", value);
}

/**
 * Can this frame be sent the `timezone` setting? Every Pi/Linux runtime
 * takes it (base six); an ESP32 only from 2026.8.34 (fos_tz.c), and one
 * that never reported a version is refused like the other gated tails —
 * firmware below the floor refuses the WHOLE set_settings push on it.
 */
export function frameSupportsTimeZoneSetting(frame: {
  frameosVersion: string | null | undefined;
  hardware: unknown;
}): boolean {
  return (
    !frameHardwareIsEsp32(frame) ||
    frameSupportsSettingsFrom(
      esp32TimeZoneFrameSettingsMinVersion,
      frame.frameosVersion,
    )
  );
}

/**
 * The set_settings payload the device receives for a validated push. An
 * ESP32 has no tz database, so its zone rides with the tzdata slice
 * (`timezone_data`, fos_tz.h) — command payload only, never mirrored into
 * frames.settings. A slice lookup that fails just omits the key; the device
 * then fetches the slice itself, at the cost of one round trip.
 */
export async function frameSettingsDevicePayload(
  frame: { hardware: unknown },
  settings: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (
    frameHardwareIsEsp32(frame) &&
    typeof settings.timezone === "string" &&
    settings.timezone.trim()
  ) {
    const slice = await fetchTzSlice(settings.timezone);
    if (slice) {
      return { ...settings, timezone_data: slice };
    }
  }
  return settings;
}

/**
 * Queue a validated settings push toward the device, superseding any
 * undelivered one (a newer set_settings makes the older pointless). The one
 * path for PATCH /api/frames/{id}/settings and the enrollment time-zone
 * seed, so both build the same device payload. Callers gate the keys on the
 * frame's firmware first (frameSupportsTimeZoneSetting and friends).
 */
export async function enqueueFrameSettingsPush(
  db: Database,
  frame: { hardware: unknown; id: string },
  settings: Record<string, unknown>,
  options: { createdByAccountId?: string } = {},
) {
  const payload = await frameSettingsDevicePayload(frame, settings);
  await supersedePendingCommands(db, frame.id, "set_settings");
  return enqueueFrameCommand(db, {
    ...(options.createdByAccountId
      ? { createdByAccountId: options.createdByAccountId }
      : {}),
    frameId: frame.id,
    payload: { settings: payload },
    type: "set_settings",
  });
}

// The settings frames.settings mirrors, in the device's spelling. `name` is
// excluded on purpose: frames.name is the authoritative display name, and a
// second copy here could disagree with it.
function persistableSettings(
  settings: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(settings).filter(([key]) => key !== "name"),
  );
}

// Merge a validated push onto whatever was stored before, so a push carrying
// only `rotate` does not blank out a previously pushed `scaling_mode`. Returns
// undefined when the push has nothing to mirror (a name-only rename).
export function mergeFrameSettings(
  stored: unknown,
  pushed: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const incoming = persistableSettings(pushed);
  if (Object.keys(incoming).length === 0) {
    return undefined;
  }
  return { ...readFrameSettings(stored), ...incoming };
}

// The settings a frame reports in its hello and `state` `hardware` (what it
// has now: changed on its own screen, docs/scene-settings.md "What a control
// plane learns", or set before it was linked), by the mirror's key, with the
// device's default. A plane that leaves the page on adopts what the person at
// the frame chose.
const reportedFrameSettings: ReadonlyArray<readonly [string, string, unknown]> = [
  ["rotate", "rotate", 0],
  ["renderScale", "render_scale", 0],
  // The sounds of a tap and a press (2026.11.15), set on the frame page too.
  ["clickSounds", "click_sounds", "normal"],
  // How long a tap keeps a deep-sleeping ESP32 up, set on the frame page too
  // (the firmware's default, 300 s).
  ["awakeAfterInputSeconds", "awake_after_input_seconds", 300],
  // The moon over a sleeping frame's picture (2026.12.3), set on the frame
  // page too.
  ["sleepMark", "sleep_mark", true],
  // The glass's brightness (2026.11.16), set on the frame page too.
  ["brightness", "brightness", 100],
  // Auto-rotate (2026.11.17), set on the frame page too.
  ["autoRotate", "auto_rotate", false],
  // The experimental e-paper waveform (2026.12.6, docs/epaper-waveforms.md),
  // set on the frame page too.
  ["epaperWaveform", "epaper_waveform", "stock"],
  // That waveform's options as text, set on the frame page too. "" is the
  // waveform's own values.
  ["epaperWaveformOptions", "epaper_waveform_options", ""],
  // The frame's sound (2026.12.7, docs/audio.md): a volume key, a schedule or
  // the frame page moves it at the frame. Where each kind of sound goes is a
  // Pi's ("" automatic); the outputs it chooses from stay in `hardware`
  // (`soundOutputs`), a report and never a setting.
  ["volume", "volume", 100],
  ["muted", "muted", false],
  ["soundRoute", "sound_route", { media: "", feedback: "", record: "", voice: "" }],
  // The microphone's switch and gain (2026.12.7, docs/audio.md "Inputs"),
  // set on the frame page too.
  ["microphoneOff", "microphone_off", false],
  ["inputGain", "input_gain", 0],
];

// Two values of a setting are the same: a number, a word or a bool as they
// are, an object of them (sound_route) key by key whatever their order, a key
// one leaves out being "" (automatic: a frame reports only the kinds chosen).
function sameSettingValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) || Array.isArray(b)) {
    return false;
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...keys].every((key) => (left[key] ?? "") === (right[key] ?? ""));
}

// The stored settings with what the frame reports, or undefined when there is
// nothing to change. The mirror follows the device: without this the Settings
// panel showed a rotation the frame no longer had, and the next save pushed it
// back. A key the mirror never had is the device's default and stays
// unwritten while the device reports that. The hub leaves the mirror alone while
// a push is on its way.
export function settingsWithReported(
  stored: unknown,
  hardware: unknown,
): Record<string, unknown> | undefined {
  if (!hardware || typeof hardware !== "object") {
    return undefined;
  }
  const settings = readFrameSettings(stored);
  const next: Record<string, unknown> = { ...settings };
  let changed = false;
  for (const [reported, key, fallback] of reportedFrameSettings) {
    const value = (hardware as Record<string, unknown>)[reported];
    if (value === undefined || !allowedFrameSettings.get(key)!(value)) {
      continue;
    }
    if (sameSettingValue(settings[key], value) || (settings[key] === undefined && sameSettingValue(value, fallback))) {
      continue;
    }
    next[key] = value;
    changed = true;
  }
  return changed ? next : undefined;
}

// The settings that open something other than the frame: the PIN of the
// Samsung display a USB disk board drives (the contract: "nothing a plane
// reads back"). The owner may set one; whoever reads the frame (an API token,
// a read-only one included, the MCP tools, the scene AI, an export) gets the
// mask in its place, and a push that brings the mask back means "as it was"
// (withoutMaskedFrameSettings).
export const secretFrameSettingKeys: readonly string[] = ["emdx_pin"];
export const maskedFrameSetting = "••••••";

export function maskedFrameSettings(settings: Record<string, unknown>): Record<string, unknown> {
  const out = { ...settings };
  for (const key of secretFrameSettingKeys) {
    if (typeof out[key] === "string" && out[key]) {
      out[key] = maskedFrameSetting;
    }
  }
  return out;
}

/** A settings push as sent, without the secrets that came back masked. */
export function withoutMaskedFrameSettings(settings: unknown): unknown {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    return settings;
  }
  return Object.fromEntries(
    Object.entries(settings).filter(
      ([key, value]) => !(secretFrameSettingKeys.includes(key) && value === maskedFrameSetting),
    ),
  );
}

// Read the stored jsonb back through the allowlist. It is written through
// validateFrameSettings, but it is still jsonb from a previous release's
// (or a future release's) allowlist — screening it here keeps a retired key
// from reappearing in the summary and, from there, in the next push.
/**
 * The frame's own render scale (its `render_scale` setting: what a UI from a
 * .tsx/.jsx app is laid out for), or null when it is automatic (0 or never
 * set). Server renders for the frame pass it on; null leaves the runtime to
 * work it out from the render's size.
 */
export function frameRenderScale(frame: { settings: unknown }): number | null {
  const value = readFrameSettings(frame.settings).render_scale;
  return typeof value === "number" && value > 0 ? value : null;
}

export function readFrameSettings(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const stored = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, check] of allowedFrameSettings) {
    if (key === "name") continue;
    if (Object.hasOwn(stored, key) && check(stored[key])) {
      out[key] = stored[key];
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Scene schedule (docs/cloud-frames.md `set_schedule`)
// ---------------------------------------------------------------------------

// Caps sized to the smallest schedule engine in the fleet — the ESP32's
// (embedded/esp32/main/fos_schedule.c): SCHEDULE_MAX_EVENTS 64 and
// SCHEDULE_MAX_BYTES 32 KiB, enforced here so a push the device would refuse
// (or silently truncate) is refused up front instead. The per-event payload
// cap is server-side prudence for a jsonb column the SPA replays; note the
// ESP32 additionally drops any single event whose payload serializes past
// its own 512-byte SCHEDULE_PAYLOAD_LEN.
export const maxScheduleEvents = 64;
export const maxScheduleEventPayloadBytes = 4 * 1024;
export const maxScheduleBytes = 32 * 1024;
// A loop's round: all 64 entries a day each.
export const maxScheduleLoopMinutes = 64 * 24 * 60;
// UTC offsets of real zones span -12:00 (Etc/GMT+12) to +14:00 (Kiritimati).
export const minScheduleUtcOffsetMinutes = -12 * 60;
export const maxScheduleUtcOffsetMinutes = 14 * 60;

export interface FrameScheduleEvent {
  id: string;
  minute: number;
  hour: number;
  weekday: number;
  event: string;
  payload: Record<string, unknown>;
  disabled?: boolean;
  // A turn of a loop (docs/schedule.md): minutes from one turn to its next,
  // from the loop's start to its first, and which entries are one loop.
  every?: number;
  at?: number;
  loop?: string;
}

export interface FrameSchedule {
  events: FrameScheduleEvent[];
  disabled?: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// Validate and rebuild a schedule from the SPA's Schedule panel. Sanitize by
// reconstruction (the parseAssetEntries doctrine — this jsonb is persisted
// and replayed to every browser and to devices), but refuse the WHOLE
// schedule on any invalid event: an edit that silently dropped events is
// exactly the bug this write path exists to fix. Shape per
// embedded/esp32/main/fos_schedule.h and the Pi's config.nim loadSchedule:
// {events: [{id, minute 0-59, hour 0-23, weekday 0-9, event, payload,
// disabled?, every?, at?, loop?}], disabled?}.
export function validateFrameSchedule(
  value: unknown,
): { schedule?: FrameSchedule; error?: string } {
  if (!isPlainObject(value) || !Array.isArray(value.events)) {
    return { error: "invalid_schedule" };
  }
  if (value.events.length > maxScheduleEvents) {
    return { error: "schedule_too_large" };
  }
  const events: FrameScheduleEvent[] = [];
  for (const item of value.events) {
    if (!isPlainObject(item)) {
      return { error: "invalid_schedule" };
    }
    const { id, minute, hour, weekday, event, payload, disabled, every, at, loop } = item;
    if (
      typeof id !== "string" ||
      id.length === 0 ||
      id.length > 64 ||
      !Number.isInteger(minute) ||
      (minute as number) < 0 ||
      (minute as number) > 59 ||
      !Number.isInteger(hour) ||
      (hour as number) < 0 ||
      (hour as number) > 23 ||
      // 0 daily, 1-7 mon-sun, 8 weekdays, 9 weekends; absent = daily.
      (weekday !== undefined &&
        weekday !== null &&
        (!Number.isInteger(weekday) ||
          (weekday as number) < 0 ||
          (weekday as number) > 9)) ||
      typeof event !== "string" ||
      event.length === 0 ||
      // The contract's name limit (docs/events-contract.json): the ESP32
      // stores the name in a 64-byte buffer, NUL included.
      event.length > customEventMaxNameLength ||
      // What the `schedule` origin may not emit (`uploadScenes`): the device
      // refuses it when the minute comes, so refuse it here, where the person
      // who wrote it can still see why.
      scheduleRefusedEvents.includes(event) ||
      (payload !== undefined && !isPlainObject(payload)) ||
      // A turn of a loop (docs/schedule.md) has both numbers, shows a scene,
      // and its place is inside the round.
      (every === undefined
        ? at !== undefined || loop !== undefined
        : event !== "setCurrentScene" ||
          !Number.isInteger(every) ||
          (every as number) < 1 ||
          (every as number) > maxScheduleLoopMinutes ||
          !Number.isInteger(at) ||
          (at as number) < 0 ||
          (at as number) >= (every as number) ||
          (loop !== undefined && (typeof loop !== "string" || loop.length === 0 || loop.length > 64))) ||
      (disabled !== undefined && typeof disabled !== "boolean")
    ) {
      return { error: "invalid_schedule" };
    }
    const eventPayload = isPlainObject(payload) ? payload : {};
    if (
      Buffer.byteLength(JSON.stringify(eventPayload), "utf8") >
      maxScheduleEventPayloadBytes
    ) {
      return { error: "schedule_too_large" };
    }
    events.push({
      // weekday/payload always materialized: the Pi runtime parses frame.json
      // into a concrete object and the ESP32 defaults absent fields the same
      // way — explicit beats relying on two parsers' defaults agreeing.
      event,
      hour: hour as number,
      id,
      minute: minute as number,
      payload: eventPayload,
      weekday: (weekday ?? 0) as number,
      ...(every === undefined ? {} : { every: every as number, at: at as number }),
      ...(loop === undefined ? {} : { loop: loop as string }),
      ...(disabled === true ? { disabled: true } : {}),
    });
  }
  const schedule: FrameSchedule = {
    events,
    ...(value.disabled === true ? { disabled: true } : {}),
  };
  if (Buffer.byteLength(JSON.stringify(schedule), "utf8") > maxScheduleBytes) {
    return { error: "schedule_too_large" };
  }
  return { schedule };
}

// The schedule object a set_schedule push carries. Devices fire every event
// they are given — the backend's embedded_device.py strips disabled events
// before serving frame.json for exactly this reason — so the disabled flags
// are resolved here and never reach the wire. A fully disabled schedule
// ships as zero events, NOT as null: the Pi's set_schedule handler
// (hub_client.nim handleSetSchedule) refuses a non-object schedule.
export function scheduleDevicePayload(schedule: FrameSchedule): {
  events: Omit<FrameScheduleEvent, "disabled">[];
} {
  if (schedule.disabled) {
    return { events: [] };
  }
  return {
    events: schedule.events
      .filter((event) => !event.disabled)
      .map(({ disabled: _disabled, ...event }) => event),
  };
}

export function isValidEd25519PublicKey(publicKeyBase64: unknown): boolean {
  if (typeof publicKeyBase64 !== "string") {
    return false;
  }
  try {
    const raw = Buffer.from(publicKeyBase64, "base64");
    if (raw.length !== 32) {
      return false;
    }
    ed25519KeyFromRaw(raw);
    return true;
  } catch {
    return false;
  }
}

// RFC 8410 SubjectPublicKeyInfo wrapper for a raw Ed25519 public key, so
// node:crypto can consume the 32 raw bytes the device sends.
function ed25519KeyFromRaw(raw: Buffer) {
  const prefix = Buffer.from("302a300506032b6570032100", "hex");
  return createPublicKey({
    format: "der",
    key: Buffer.concat([prefix, raw]),
    type: "spki",
  });
}

export function verifyFrameSignature(
  publicKeyBase64: string,
  message: Buffer,
  signatureBase64: string,
): boolean {
  try {
    const raw = Buffer.from(publicKeyBase64, "base64");
    const signature = Buffer.from(signatureBase64, "base64");
    if (raw.length !== 32 || signature.length !== 64) {
      return false;
    }
    return cryptoVerify(null, message, ed25519KeyFromRaw(raw), signature);
  } catch {
    return false;
  }
}

export function frameSummary(
  frame: typeof frames.$inferSelect,
  // The frame's linked client, when the caller already holds it. Its scope
  // list is the ONLY record of "does this frame receive the account's service
  // keys" — the owner's per-frame switch grants or revokes
  // `settings:services` on the link itself (see the enabled route) — so
  // `service_settings_enabled` is OMITTED, not false, when the caller cannot
  // answer. The SPA merges update_frame events over the row it already has,
  // so an omitted field keeps its last known value instead of flickering off.
  linkedClient?: { providerClientMetadata: unknown },
) {
  return {
    // The last-pushed settings round-trip as TOP-LEVEL fields in the
    // device's own spelling (interval, rotate, …) because that is how the
    // shared SPA's frameForm reads them — see cloudFrameSettingKeys in
    // frontend/src/utils/cloudFrameSettings.ts. Without this the Settings
    // panel rendered blanks after every reload. Spread first so the
    // provider-owned fields below always win, `name` above all.
    ...maskedFrameSettings(readFrameSettings(frame.settings)),
    assigned_checksum: frame.assignedChecksum,
    // Per-scene deploy ledger ({storeSceneId: {version, checksum}}): what
    // the last assignment push contained vs what the device has acked. NULL
    // on frames that predate the columns — the SPA then falls back to the
    // all-or-nothing checksum comparison.
    assigned_scene_state: frame.assignedSceneState,
    connected: frame.connected,
    created_at: frame.createdAt,
    frameos_version: frame.frameosVersion,
    hardware: frame.hardware,
    id: frame.id,
    deployed_scene_state: frame.deployedSceneState,
    // The frame-level local network access switch as the device last reported it
    // (`hardware.lanAccess` in hello / state; the cloud keeps no copy of its
    // own). null: the firmware does not report it, so the cloud cannot
    // manage it until the frame is updated (the lan_access routes say so).
    lan_access: frameLanAccess(frame.hardware),
    // The self-hosted backend that holds this frame's content as the device
    // last reported it (`hardware.backend`): while set, the frame refuses
    // the cloud's scenes, settings and schedule. null: none.
    owning_backend: frameOwningBackend(frame.hardware),
    last_seen_at: frame.lastSeenAt,
    // The device's deep-sleep forecast (hub handleSleep): when it redials
    // next, when the panel refreshes next, and why it sleeps. null while
    // connected and on firmware without the `sleep` message — the SPA then
    // estimates from the power settings above.
    next_wake_at: frame.nextWakeAt,
    next_render_at: frame.nextRenderAt,
    sleep_reason: frame.sleepReason,
    // The device's last ota:<plane> line (hub recordFirmwareUpdate): what
    // the frames list shows as "updating firmware 42%" while it runs.
    firmware_update: frame.firmwareUpdate,
    // The deploy / update / restart in flight (or the last one), in the
    // vocabulary of docs/deploy-progress-contract.json: the workspace's bar.
    deploy_progress: frame.deployProgress,
    linked_client_id: frame.linkedClientId,
    name: frame.name,
    // The folder the frame is in (docs/cloud-frames.md "Projects and
    // sharing"). The list and detail routes say beside it as what the caller
    // uses the frame (`access`); the workspace files a guest's frames under
    // "Shared with me" by that, whatever project they are in.
    project_id: frame.projectId,
    scenes_checksum: frame.scenesChecksum,
    schedule: frame.schedule,
    // Which service-settings groups the owner has GRANTED to this frame's
    // assigned scenes (the union over the frame's assignments; what the
    // device pull ships) — group NAMES only, never a field or a value. `[]`
    // covers both "nothing granted" and the NULL column of a frame assigned
    // scenes before the column existed; the device pull backfills that on
    // its next poll. What each scene DECLARES is per assignment, on
    // GET /api/frames/{id}/scenes.
    service_setting_groups: readServiceSettingGroups(frame.serviceSettingGroups) ?? [],
    // What the voice chat may do on this frame (docs/voice-chat.md "What the
    // voice chat may do"): the owner's three switches, defaults filled in, so
    // the Settings panel draws them in a known position. Written by
    // POST /api/frames/{id}/voice/permissions; never pushed to the device.
    voice_permissions: readVoicePermissions(frame.voicePermissions),
    ...(linkedClient
      ? {
          service_settings_enabled: linkedClientScopes(linkedClient).includes(
            frameServiceSettingsScope,
          ),
          // Same contract: the owner's per-frame telemetry switch
          // (telemetry/enabled route). Pre-2026-08-03 enrollments report
          // false here — that is the empty-Logs-panel case, now named.
          telemetry_enabled: linkedClientScopes(linkedClient).includes(
            frameTelemetryLogsScope,
          ),
        }
      : {}),
    status: frame.status,
  };
}

// Screening a frame id's shape, and who may use a frame, live in
// frame-access.ts (the hub reads them too).
export { isFrameId };

// The frame, if this account may USE it: its owner, a member of its
// organization, or a guest it was shared with (frame-access.ts). The name is
// from when a frame had one account; `frame.accountId` on the row is still
// the owner, so a caller that goes on to count a quota or read service keys
// takes it from the frame, never from the session.
export async function frameForAccount(
  db: ReturnType<typeof createDb>,
  accountId: string,
  frameId: string,
) {
  return usableFrame(db, accountId, frameId);
}

// The link behind a frame, for callers that need its scopes (frameSummary's
// `service_settings_enabled`). Undefined if the row is gone.
export async function linkedClientForFrame(
  db: ReturnType<typeof createDb>,
  frame: { linkedClientId: string },
) {
  const [linkedClient] = await db
    .select()
    .from(linkedClients)
    .where(eq(linkedClients.id, frame.linkedClientId))
    .limit(1);
  return linkedClient;
}

export async function frameForLinkedClient(
  db: ReturnType<typeof createDb>,
  linkedClientId: string,
) {
  const [frame] = await db
    .select()
    .from(frames)
    .where(eq(frames.linkedClientId, linkedClientId))
    .limit(1);
  return frame;
}

// Postgres NOTIFY channel the hub listens on; payload is the frame id. The
// queue itself is durable (frame_commands) — the notify is only a wake-up.
export const frameCommandsNotifyChannel = "frameos_frame_commands";

export async function enqueueFrameCommand(
  db: ReturnType<typeof createDb>,
  input: {
    frameId: string;
    type: string;
    payload?: unknown;
    createdByAccountId?: string;
    // Commands that only make sense "now" (render, reboot) expire quickly;
    // state-carrying commands (set_scenes) wait for the next connect. The
    // lifetime is measured from the frame's announced wake, not from now
    // (commandTtlForFrame): a frame asleep for fifteen minutes cannot see a
    // five-minute command, so every "activate this scene" sent to a battery
    // E1004 expired unseen (2026-10-12). Same rule as the self-hosted
    // backend's command_ttl_for_frame.
    ttlMs?: number;
  },
) {
  let expiresAt: Date | null = null;
  const now = new Date();
  const [row] = await db
    .select({ hardware: frames.hardware, nextWakeAt: frames.nextWakeAt, settings: frames.settings })
    .from(frames)
    .where(eq(frames.id, input.frameId))
    .limit(1);
  // Answered here, never queued: the row a device's own refusal leaves.
  const refuse = async (error: string) => {
    const [refused] = await db
      .insert(frameCommands)
      .values({
        createdByAccountId: input.createdByAccountId ?? null,
        error,
        frameId: input.frameId,
        payload: input.payload ?? null,
        status: "failed",
        type: input.type,
      })
      .returning();
    return refused;
  };
  // A verb the frame's profile does not serve (a Pico has no schedule, keeps
  // no files and takes no update over the air: docs/cloud-frames.md "Device
  // profiles"). Its firmware would answer `unsupported_verb` at its next
  // check-in, a minute or a sleep away; the contract says so now.
  if (row && !frameServesVerb(row, input.type)) {
    return refuse("unsupported_verb");
  }
  // A hardware frame the cloud renders for (docs/server-rendering.md "State
  // and events"): the plane is its scenes' memory, so what a verb says to the
  // scene is kept here before the device hears of it, and a scene event waits
  // for the pull that runs it while the device is only asked to pull. A
  // virtual frame's device (the hub's) keeps its own.
  if (row && frameIsCloudRendered(row) && !(await frameIsVirtual(db, input.frameId))) {
    const held = await holdServerRenderVerb(db, input.frameId, input.type, input.payload);
    if (held.type === "refused") {
      // A frame that cannot render must not collect events forever: the
      // command is answered as the virtual device answers it, never queued.
      return refuse(held.error);
    }
    if (held.type === "render_instead") {
      input = { ...input, payload: {}, type: "render" };
    }
  }
  if (input.ttlMs) {
    expiresAt = new Date(
      now.getTime() +
        commandTtlForFrame({ nextWakeAt: row?.nextWakeAt ?? null }, input.ttlMs, now.getTime()),
    );
  }
  let payload = input.payload;
  // A scene push without a preview of its own carries the frame's standing
  // preview along (docs/scene-previews.md "A preview rides along"): the
  // previewed scene joins the bundle, so the frame keeps showing the id it
  // holds through an assignment, a push of the list, a reboot. The push
  // that holds a scene of that id (Install, a saved scene pushed over its
  // preview), or a Discard before it, ends the preview instead.
  if (input.type === "set_scenes" && isSceneBundlePayload(payload) && payload.preview === undefined) {
    const carried = await carriedScenePreview(db, input.frameId, payload.scenes);
    if (carried) {
      payload = { ...payload, preview: carried.preview, scenes: [...payload.scenes, carried.scene] };
    }
  }
  // What this set holds, per scene, kept on the row after its scenes are
  // spent: the next push to this frame is a difference from it (scenes-patch.ts).
  if (input.type === "set_scenes" && isSceneBundlePayload(payload)) {
    const hashes = sceneHashes(payload.scenes);
    if (hashes) {
      payload = { ...payload, scene_hashes: hashes };
    }
  }
  const [command] = await db
    .insert(frameCommands)
    .values({
      createdByAccountId: input.createdByAccountId ?? null,
      expiresAt,
      frameId: input.frameId,
      payload: payload ?? null,
      type: input.type,
    })
    .returning();
  // The verbs that are a deploy, an update, a restart or a reboot start the
  // frame's deploy_progress record here, as `queued` — every route, the MCP
  // tool and the fleet update go through this one function, so the
  // workspace's bar appears with the click wherever it came from. The hub
  // moves it from there (docs/deploy-progress-contract.json).
  const kind =
    row && command
      ? deployProgressKindForCommand(input.type, frameContractProfile({ hardware: row.hardware }))
      : undefined;
  if (kind && command) {
    await db
      .update(frames)
      .set({
        deployProgress: startDeployProgress(kind, {
          id: command.id,
          now,
          version: deployProgressVersionForCommand(input.payload),
        }),
        updatedAt: now,
      })
      .where(eq(frames.id, input.frameId));
  }
  // A scene push makes the previous preview's kept scene (payload.preview
  // .scene, the body behind the preview row's "Install") history: only the
  // newest set_scenes row keeps one, so previews never stack their bundles.
  if (input.type === "set_scenes" && command) {
    await db
      .update(frameCommands)
      .set({ payload: sql`${frameCommands.payload} #- '{preview,scene}'` })
      .where(
        and(
          eq(frameCommands.frameId, input.frameId),
          eq(frameCommands.type, "set_scenes"),
          sql`${frameCommands.id} <> ${command.id}`,
          sql`${frameCommands.payload} #> '{preview,scene}' is not null`,
        ),
      );
  }
  await db.execute(
    sql`select pg_notify(${frameCommandsNotifyChannel}, ${input.frameId})`,
  );
  return command;
}

async function frameIsVirtual(db: FramesDatabase, frameId: string): Promise<boolean> {
  const [virtual] = await db
    .select({ frameId: virtualFrames.frameId })
    .from(virtualFrames)
    .where(eq(virtualFrames.frameId, frameId))
    .limit(1);
  return virtual !== undefined;
}

/** The release a notify_update_available payload names, when it names one. */
function deployProgressVersionForCommand(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  const version = (payload as Record<string, unknown>).version;
  return typeof version === "string" && version ? version : null;
}

// The payload a command keeps once it is finished (acked, failed or expired).
// The row outlives the command by the retention window for the queue view,
// but four things in it were only ever meant for the device: an asset
// write's base64 body (up to the WS frame cap per row, every chunk of every
// upload), the code a lan_access_set carries off the panel, which is spent
// once the device has answered, the display's PIN in a set_settings push
// (secretFrameSettingKeys), and a set_scenes push's scene bundle (an
// assignment, the editor's preview, the voice chat's show_image — tens of
// KB each, and a frame spoken to all day would stack hundreds; the checksum
// and scene_id stay for the queue view and the deploy record; `part`, how far
// a set sent in parts got, is the hub's and only while the row is going out).
// Every update that moves a command out of pending/sent sets
// `payload: spentCommandPayload`.
export const spentCommandPayload = sql`case
  when jsonb_typeof(${frameCommands.payload}) is distinct from 'object' then ${frameCommands.payload}
  when ${frameCommands.type} = 'lan_access_set' then ${frameCommands.payload} - 'code'
  when ${frameCommands.type} in ('asset_put', 'asset_put_chunk') then ${frameCommands.payload} - 'data'
  when ${frameCommands.type} = 'set_scenes' then ${frameCommands.payload} - 'scenes' - 'part'
  when ${frameCommands.type} = 'set_settings' then ${frameCommands.payload} #- '{settings,emdx_pin}'
  else ${frameCommands.payload} end`;

// Supersede undelivered commands of the same type: a newer set_scenes or
// set_settings makes the older one pointless (and applying both in order would
// be wasted work on a slow device). "sent" counts as undelivered — the hub
// redelivers unacked sent rows after a grace period (redeliverSentCommands in
// apps/frame-hub/src/hub.ts), so leaving them alone would resurrect a command
// this one replaces.
export async function supersedePendingCommands(
  db: ReturnType<typeof createDb>,
  frameId: string,
  type: string,
  // Narrows which of them go (an assets_list of one storage leaves the
  // other storage's alone: commandAssetStorageIs).
  where?: SQL,
) {
  await db
    .update(frameCommands)
    .set({ error: "superseded", payload: spentCommandPayload, status: "expired" })
    .where(
      and(
        eq(frameCommands.frameId, frameId),
        eq(frameCommands.type, type),
        inArray(frameCommands.status, ["pending", "sent"]),
        where,
      ),
    );
}

// ---------------------------------------------------------------------------
// Queue observability (GET/DELETE /api/frames/{id}/commands)
// ---------------------------------------------------------------------------

// What a queued command looks like to its owner. Deliberately NOT the raw
// row: `payload` can carry a scene bundle (set_scenes), a settings object or
// the local network access code the owner typed (lan_access_set), and the queue view is
// a list of intentions, not a data dump. Only the
// scene-id payload of set_current_scene is small and meaningful enough to
// echo, and it is a public store id the owner already sees in the workspace.
export interface PendingFrameCommand {
  id: string;
  type: string;
  status: string;
  created_at: string;
  expires_at: string | null;
  sent_at: string | null;
  scene_id?: string;
}

function pendingCommandView(
  row: typeof frameCommands.$inferSelect,
): PendingFrameCommand {
  const payload = row.payload;
  const sceneId =
    row.type === "set_current_scene" &&
    payload &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    typeof (payload as Record<string, unknown>).scene_id === "string"
      ? ((payload as Record<string, unknown>).scene_id as string)
      : undefined;
  return {
    created_at: row.createdAt.toISOString(),
    expires_at: row.expiresAt ? row.expiresAt.toISOString() : null,
    id: row.id,
    sent_at: row.sentAt ? row.sentAt.toISOString() : null,
    status: row.status,
    type: row.type,
    ...(sceneId ? { scene_id: sceneId } : {}),
  };
}

// Commands still waiting for the device, oldest first — the same order the
// hub drains them in (drainCommands). Already-expired rows are filtered here
// rather than swept: the sweep belongs to the hub and to db-cleanup.sh, and a
// read-only view must not be the thing that mutates the queue.
//
// "sent" counts as waiting. It means the hub wrote the command to a socket
// and the device has not acked it, which for a frame that went back to sleep
// mid-delivery is indistinguishable from pending — and the hub will redeliver
// it (redeliverSentCommands), so the owner can still meaningfully cancel it.
/**
 * Which verbs are still waiting on each of `frameIds`, for the frames list
 * (one query for the whole account, not one per card). The SPA uses it to
 * say "upgrade queued" on a sleeping frame whose notify_update_available is
 * already in the queue, instead of offering the upgrade a second time.
 */
/** The scene a frame shows for now without holding it in its assigned list:
 * the editor's "Preview on frame" or the voice chat's show_image, both a
 * set_scenes push whose payload carries `preview` ({scene_id, name, source}),
 * which survives the bundle being spent on ack. Reported while that push is
 * the newest set_scenes the frame was sent (an assignment push after it is
 * what takes the preview off the frame), so the workspace can draw a preview
 * row — the one place such a scene is otherwise invisible. The same shape as
 * the backend's `scene_preview` (frame_commands.scene_preview_info). */
export type ScenePreview = {
  scene_id: string | null;
  name: string;
  // Who pushed it: the editor, the voice chat, or the frame's own store page
  // (panel-scenes.ts).
  source: "editor" | "voice" | "panel";
  at: string;
};

/** The previewed scene itself (runtime JSON, app bundle included), for the
 * preview row's "Install": kept on the newest set_scenes push only. */
export async function scenePreviewScene(
  db: ReturnType<typeof createDb>,
  frameId: string,
): Promise<{ by: string | undefined; preview: ScenePreview; scene: Record<string, unknown> } | null> {
  const preview = (await scenePreviewsByFrame(db, [frameId])).get(frameId);
  if (!preview) {
    return null;
  }
  const [row] = await db
    .select({ payload: frameCommands.payload })
    .from(frameCommands)
    .where(
      and(
        eq(frameCommands.frameId, frameId),
        eq(frameCommands.type, "set_scenes"),
        inArray(frameCommands.status, ["pending", "sent", "acked"]),
      ),
    )
    .orderBy(desc(frameCommands.createdAt), desc(frameCommands.id))
    .limit(1);
  const payload = row?.payload;
  const meta =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>).preview
      : undefined;
  const scene =
    meta && typeof meta === "object" && !Array.isArray(meta) ? (meta as Record<string, unknown>).scene : undefined;
  if (!scene || typeof scene !== "object" || Array.isArray(scene)) {
    return null;
  }
  const by = (meta as Record<string, unknown>).by;
  return { by: typeof by === "string" ? by : undefined, preview, scene: scene as Record<string, unknown> };
}

function isSceneBundlePayload(
  payload: unknown,
): payload is Record<string, unknown> & { scenes: Record<string, unknown>[] } {
  return (
    !!payload &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    Array.isArray((payload as Record<string, unknown>).scenes)
  );
}

function previewSource(source: unknown): ScenePreview["source"] {
  return source === "voice" || source === "panel" ? source : "editor";
}

/** The preview the next scene push carries, with the scene to append to its
 * bundle: the newest scene push's kept preview scene (the row may already be
 * superseded by the caller's push — only a cancelled or failed one is not
 * looked at), unless it was discarded or `scenes` already holds that id.
 * The backend's twin is frame_commands.carried_preview. */
export async function carriedScenePreview(
  db: ReturnType<typeof createDb>,
  frameId: string,
  scenes: Record<string, unknown>[],
): Promise<{ preview: Record<string, unknown>; scene: Record<string, unknown> } | null> {
  const [row] = await db
    .select({ payload: frameCommands.payload })
    .from(frameCommands)
    .where(
      and(
        eq(frameCommands.frameId, frameId),
        eq(frameCommands.type, "set_scenes"),
        notInArray(frameCommands.status, ["cancelled", "failed"]),
      ),
    )
    .orderBy(desc(frameCommands.createdAt), desc(frameCommands.id))
    .limit(1);
  const payload = row?.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const meta = (payload as Record<string, unknown>).preview;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return null;
  }
  const record = meta as Record<string, unknown>;
  const scene = record.scene;
  if (record.discarded === true || !scene || typeof scene !== "object" || Array.isArray(scene)) {
    return null;
  }
  const sceneId = (scene as Record<string, unknown>).id;
  if (typeof sceneId !== "string" || !sceneId || scenes.some((candidate) => candidate.id === sceneId)) {
    return null;
  }
  return {
    preview: {
      carried: true,
      ...(typeof record.by === "string" ? { by: record.by } : {}),
      name: typeof record.name === "string" && record.name ? record.name : "Preview",
      scene,
      scene_id: sceneId,
      ...(Array.isArray(record.settings) ? { settings: record.settings } : {}),
      source: previewSource(record.source),
    },
    // Sent again held to the keys it was first sent with.
    scene: withKeptPreviewGrants(scene as Record<string, unknown>, record.settings),
  };
}

/** The preview row's "Discard": marks the frame's standing preview over, so
 * the next scene push (the workspace pushes the list right after) carries
 * nothing. The row keeps the preview's name for the queue view and loses the
 * kept scene. False when the frame shows no preview. */
export async function discardScenePreview(
  db: ReturnType<typeof createDb>,
  frameId: string,
): Promise<boolean> {
  const preview = (await scenePreviewsByFrame(db, [frameId])).get(frameId);
  if (!preview) {
    return false;
  }
  const [row] = await db
    .select({ id: frameCommands.id })
    .from(frameCommands)
    .where(
      and(
        eq(frameCommands.frameId, frameId),
        eq(frameCommands.type, "set_scenes"),
        inArray(frameCommands.status, ["pending", "sent", "acked"]),
      ),
    )
    .orderBy(desc(frameCommands.createdAt), desc(frameCommands.id))
    .limit(1);
  if (!row) {
    return false;
  }
  await db
    .update(frameCommands)
    .set({
      payload: sql`jsonb_set(${frameCommands.payload} #- '{preview,scene}', '{preview,discarded}', 'true'::jsonb)`,
    })
    .where(eq(frameCommands.id, row.id));
  return true;
}

export async function scenePreviewsByFrame(
  db: ReturnType<typeof createDb>,
  frameIds: string[],
): Promise<Map<string, ScenePreview>> {
  const byFrame = new Map<string, ScenePreview>();
  if (frameIds.length === 0) {
    return byFrame;
  }
  // The newest standing set_scenes row per frame; a cancelled or superseded
  // one does not count, as on the backend (previewed_scenes).
  const rows = await db
    .selectDistinctOn([frameCommands.frameId], {
      createdAt: frameCommands.createdAt,
      frameId: frameCommands.frameId,
      payload: frameCommands.payload,
    })
    .from(frameCommands)
    .where(
      and(
        inArray(frameCommands.frameId, frameIds),
        eq(frameCommands.type, "set_scenes"),
        inArray(frameCommands.status, ["pending", "sent", "acked"]),
      ),
    )
    .orderBy(asc(frameCommands.frameId), desc(frameCommands.createdAt), desc(frameCommands.id));
  for (const row of rows) {
    const payload = row.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      continue;
    }
    const preview = (payload as Record<string, unknown>).preview;
    if (!preview || typeof preview !== "object" || Array.isArray(preview)) {
      continue;
    }
    const record = preview as Record<string, unknown>;
    if (record.discarded === true) {
      // The owner's Discard: the row stands, the preview is over.
      continue;
    }
    byFrame.set(row.frameId, {
      at: row.createdAt.toISOString(),
      name: typeof record.name === "string" && record.name ? record.name : "Preview",
      scene_id: typeof record.scene_id === "string" ? record.scene_id : null,
      source: previewSource(record.source),
    });
  }
  return byFrame;
}

export async function pendingCommandTypesByFrame(
  db: ReturnType<typeof createDb>,
  frameIds: string[],
): Promise<Map<string, string[]>> {
  const byFrame = new Map<string, string[]>();
  if (frameIds.length === 0) {
    return byFrame;
  }
  const rows = await db
    .selectDistinct({ frameId: frameCommands.frameId, type: frameCommands.type })
    .from(frameCommands)
    .where(
      and(
        inArray(frameCommands.frameId, frameIds),
        inArray(frameCommands.status, ["pending", "sent"]),
        or(
          isNull(frameCommands.expiresAt),
          gt(frameCommands.expiresAt, new Date()),
        ),
      ),
    )
    .orderBy(asc(frameCommands.frameId), asc(frameCommands.type));
  for (const row of rows) {
    const types = byFrame.get(row.frameId) ?? [];
    types.push(row.type);
    byFrame.set(row.frameId, types);
  }
  return byFrame;
}

export async function listPendingFrameCommands(
  db: ReturnType<typeof createDb>,
  frameId: string,
  limit = 50,
): Promise<PendingFrameCommand[]> {
  const rows = await db
    .select()
    .from(frameCommands)
    .where(
      and(
        eq(frameCommands.frameId, frameId),
        inArray(frameCommands.status, ["pending", "sent"]),
        or(
          isNull(frameCommands.expiresAt),
          gt(frameCommands.expiresAt, new Date()),
        ),
      ),
    )
    .orderBy(asc(frameCommands.createdAt), asc(frameCommands.id))
    .limit(limit);
  return rows.map(pendingCommandView);
}

/**
 * Drop one queued command on the owner's say-so.
 *
 * Same terminal state supersedePendingCommands uses (`expired`, with a reason
 * in `error`) rather than a DELETE: the row is the audit trail of what was
 * asked for, and the hub's drain already ignores anything not `pending`.
 *
 * "sent" is cancellable for the same reason it is listed: the hub requeues
 * unacked sent rows, so leaving one alone would let a cancelled reboot land
 * on the next reconnect. What cancelling cannot do is recall a command the
 * device already received and acted on — the queue is the only thing under
 * our control, which is exactly why fast-expiring "now" commands exist.
 *
 * Returns false when nothing matched: an unknown id, another frame's command,
 * or one that finished (or expired) between the list and the click.
 */
export async function cancelFrameCommand(
  db: ReturnType<typeof createDb>,
  frameId: string,
  commandId: string,
): Promise<boolean> {
  const cancelled = await db
    .update(frameCommands)
    .set({ error: "cancelled", payload: spentCommandPayload, status: "expired" })
    .where(
      and(
        eq(frameCommands.id, commandId),
        eq(frameCommands.frameId, frameId),
        inArray(frameCommands.status, ["pending", "sent"]),
      ),
    )
    .returning({ id: frameCommands.id });
  return cancelled.length > 0;
}

// ---------------------------------------------------------------------------
// Service settings (docs/cloud-frames.md "Service settings")
// ---------------------------------------------------------------------------

// The nudge is advisory, so it expires quickly: a frame that was offline when
// the owner saved a key re-pulls on its own at `ready` anyway (and on every
// render pass that needs a key), so a stale nudge redelivered days later buys
// nothing and only costs a wake-up on a battery frame.
export const serviceSettingsRefreshTtlMs = 5 * 60 * 1000;

/**
 * Tell a frame its service settings changed. The payload is EMPTY, always.
 *
 * The keys themselves travel over the device-authed HTTPS pull
 * (GET /api/frames/{id}/service-settings), never over this queue:
 *
 *  - `frame_commands` rows are never deleted, so a pushed secret would sit in
 *    Postgres — and in every backup — forever, long after the owner deleted
 *    the key from their account;
 *  - the payload passes through the hub, whose log redaction matches
 *    token/secret/password/authorization/cookie/signature (apps/frame-hub/
 *    src/log.ts) and would NOT match `apiKey` or `accessKey`;
 *  - delivery is at-least-once, so a queued key could be redelivered to a
 *    device after the owner revoked it.
 *
 * A pull has none of those properties: it is computed fresh per request,
 * answered `Cache-Control: no-store`, and stops the moment the scope is
 * revoked.
 */
export async function enqueueServiceSettingsRefresh(
  db: ReturnType<typeof createDb>,
  frameId: string,
) {
  // N saves while a frame is offline are one re-pull, not N wake-ups.
  await supersedePendingCommands(db, frameId, "refresh_service_settings");
  return enqueueFrameCommand(db, {
    frameId,
    payload: {},
    ttlMs: serviceSettingsRefreshTtlMs,
    type: "refresh_service_settings",
  });
}

// Nudge ONE frame, if it can actually act on it: an inactive frame or a
// linked client without `settings:services` gets a 403 from the pull, so
// waking it would spend a battery frame's radio on nothing. Mirrors the
// per-account fan-out in app/api/settings/route.ts (nudgeManagedFrames).
// Failures are swallowed for the same reason they are there: the caller's
// real work (a scene assignment, a settings save) is already committed, and
// an un-nudged frame re-pulls at its next `ready` anyway.
export async function enqueueServiceSettingsRefreshIfScoped(
  db: ReturnType<typeof createDb>,
  frameId: string,
) {
  try {
    if (!(await frameTakesServiceSettings(db, frameId))) {
      return;
    }
    await enqueueServiceSettingsRefresh(db, frameId);
  } catch (error) {
    reportError("frames.service_settings_nudge_failed", error, { frameId });
  }
}

// Whether the keys this frame's scenes are granted can reach it at all: an
// active frame on a live link that holds `settings:services` (the owner's
// per-frame switch, service-settings/enabled). A claim-token enrollment holds
// it from the start; a link made through the device flow (the frame's own
// "Link to cloud", the setup portal, its admin page) holds what that flow
// asked for, which so far is not it. A grant on a frame that answers false
// here reaches nothing: the pull is refused.
export async function frameTakesServiceSettings(
  db: FramesDatabase,
  frameId: string,
): Promise<boolean> {
  const [row] = await db
    .select({
      providerClientMetadata: linkedClients.providerClientMetadata,
      status: frames.status,
    })
    .from(frames)
    .innerJoin(linkedClients, eq(linkedClients.id, frames.linkedClientId))
    .where(and(eq(frames.id, frameId), isNull(linkedClients.revokedAt)))
    .limit(1);
  return (
    row?.status === "active" &&
    linkedClientScopes(row).includes(frameServiceSettingsScope)
  );
}

// Read a jsonb list of service-settings group names — frames.service_setting_groups
// (the granted union) or either per-assignment column. `undefined` means
// "never computed" (a NULL column, or garbage from a hand-edited row) and,
// on the frame row, tells the pull route to compute and backfill it; an
// empty array means "computed, nothing" and is NOT recomputed. Screened
// through isDeliverableGroup so a group retired from the deliverable
// list can never reappear from an old row, and de-duplicated.
export function readServiceSettingGroups(
  value: unknown,
): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return [
    ...new Set(
      value.filter(
        (entry): entry is string =>
          typeof entry === "string" && isDeliverableGroup(entry),
      ),
    ),
  ];
}

// The groups a set of interpreted scenes declare, in the shape the column
// stores. Pure: callers that already hold the assembled scenes (the scene
// assignment route) pass them straight in rather than re-reading anything.
// A declaration is a REQUEST — the owner's per-assignment grant decides
// what the device receives (grantedSettingsGroupsForAssignment).
export function declaredServiceSettingGroups(scenes: unknown[]): string[] {
  return requiredSettingsForScenes(scenes as Record<string, unknown>[])
    .map((group) => group.key)
    .filter(isDeliverableGroup);
}

// What ONE assignment's scene may actually receive: the owner's grant,
// narrowed to what the (current) version declares. A NULL grant is a row
// from before grants existed (migration 0048) and reads as "everything it
// declares" — the behaviour those frames were assigned under — until the
// owner next saves the scene list and it becomes explicit. Pure.
export function grantedSettingsGroupsForAssignment(assignment: {
  declaredSettingsGroups: unknown;
  grantedSettingsGroups: unknown;
}): string[] {
  const declared = readServiceSettingGroups(assignment.declaredSettingsGroups) ?? [];
  const granted = readServiceSettingGroups(assignment.grantedSettingsGroups);
  if (granted === undefined) {
    return declared;
  }
  return granted.filter((group) => declared.includes(group));
}

// The union of the granted groups across a frame's assignments, in
// assignment order and de-duplicated: what frames.service_setting_groups
// holds and what the device pull answers with.
export function grantedServiceSettingGroupsUnion(
  assignments: readonly {
    declaredSettingsGroups: unknown;
    grantedSettingsGroups: unknown;
  }[],
): string[] {
  const union: string[] = [];
  for (const assignment of assignments) {
    for (const group of grantedSettingsGroupsForAssignment(assignment)) {
      if (!union.includes(group)) {
        union.push(group);
      }
    }
  }
  return union;
}

// Compute the granted groups from the frame's CURRENT assignments and
// persist them: each assignment's declared list (so a legacy row learns
// what its scene asks for; its NULL grant stays NULL and keeps reading as
// "all of it") and the frame row's granted union. Only the backfill path
// (a NULL column on an old frame) pays for this: it unzips every assigned
// scene, which is exactly why the column exists. Returns [] when the scenes
// cannot be assembled at all (a pulled scene, a yanked version) and persists
// nothing in that case, so the next request retries instead of freezing
// "nothing" into the row.
export async function computeAndStoreServiceSettingGroups(
  db: ReturnType<typeof createDb>,
  frameId: string,
): Promise<string[]> {
  const built = await buildScenesPayloadForFrame(db, frameId);
  if ("error" in built) {
    return [];
  }
  return storeDeclaredSettingsGroups(db, frameId, built.assignments);
}

// Persist what a freshly assembled payload says each assignment declares
// (grants untouched) and the frame row's granted union; returns the union.
// Shared by the backfill above and by the re-push of the current assignments
// (where a yanked held version may have fallen through to a newer one).
export async function storeDeclaredSettingsGroups(
  db: FramesDatabase,
  frameId: string,
  assignments: readonly AssignmentSettingsGroups[],
): Promise<string[]> {
  for (const assignment of assignments) {
    await db
      .update(frameSceneAssignments)
      .set({
        declaredSettingsGroups: assignment.declaredSettingsGroups,
        updatedAt: new Date(),
      })
      .where(eq(frameSceneAssignments.id, assignment.id));
  }
  const groups = grantedServiceSettingGroupsUnion(assignments);
  await storeServiceSettingGroups(db, frameId, groups);
  return groups;
}

export async function storeServiceSettingGroups(
  db: FramesDatabase,
  frameId: string,
  groups: string[],
) {
  await db
    .update(frames)
    .set({ serviceSettingGroups: groups, updatedAt: new Date() })
    .where(eq(frames.id, frameId));
}

// Pull scenes.json out of a published template zip: the file its checks read
// when it was published (scene-zip.ts, the one rule for which file that is;
// a frame must never be sent another). The zip is untrusted input (an old
// version row, a future publish path), so it gets the same entry-count and
// uncompressed-size caps validateSceneZip enforces at publish time — zip-bomb
// defence in depth. `bytes` is the raw scenes.json length, used to bound the
// assembled payload before it is re-serialized.
export function extractScenesJson(
  zip: Buffer,
): { bytes: number; scenes: unknown[] } | undefined {
  const extracted = readSceneZipScenes(zip);
  return extracted && extracted.bytes <= maxSceneZipUncompressedBytes ? extracted : undefined;
}

// Resolve the store_scene_versions row an assignment actually pins: the
// requested version when pinned, otherwise the newest non-yanked one.
//
// The per-version risk flags live here. store_scenes.risk_flags is a
// denormalized copy of the LATEST version's flags (store-publish.ts
// overwrites it on every publish), so it says nothing about an older pinned
// version — checking it would let "publish shell v1, publish clean v2, pin
// v1" push shell-flagged bytes.
export async function pinnedSceneVersion(
  db: FramesDatabase,
  sceneId: string,
  sceneVersion: number | null | undefined,
) {
  const [row] = await db
    .select({
      // The version's declared minimum FrameOS (its template.json's
      // frameosVersion): checkScenesAssignable refuses to send it to a frame
      // that reports an older one.
      frameosVersion: storeSceneVersions.frameosVersion,
      riskFlags: storeSceneVersions.riskFlags,
      version: storeSceneVersions.version,
    })
    .from(storeSceneVersions)
    .where(
      and(
        eq(storeSceneVersions.sceneId, sceneId),
        isNull(storeSceneVersions.yankedAt),
        ...(sceneVersion === null || sceneVersion === undefined
          ? []
          : [eq(storeSceneVersions.version, sceneVersion)]),
      ),
    )
    .orderBy(desc(storeSceneVersions.version))
    .limit(1);
  return row;
}

// The version a frame gets of a scene it is to have the newest of: the newest
// one its FrameOS runs, which is the one the store's listing offers it
// (store-offered.ts). When it runs none of them, the newest there is, whose
// minimum is what the refusal names.
export async function newestVersionForFrame(
  db: FramesDatabase,
  sceneId: string,
  frameosVersion: string | null | undefined,
) {
  return pinnedSceneVersion(
    db,
    sceneId,
    await newestSceneVersionFor(db, sceneId, frameosVersion),
  );
}

// The version of a store scene the LAST assignment push to this frame carried
// (frames.assigned_scene_state, written by every push). For a pinned
// assignment that is the pin; for an unpinned one it is the version it was
// installed or last updated at — the only record of which version the frame
// was actually sent. Undefined on frames that predate the per-scene ledger.
export function assignedSceneVersion(
  frame: { assignedSceneState: unknown },
  sceneId: string,
): number | undefined {
  const state = frame.assignedSceneState;
  if (!state || typeof state !== "object") {
    return undefined;
  }
  const version = (state as Record<string, { version?: unknown } | undefined>)[
    sceneId
  ]?.version;
  return typeof version === "number" && Number.isInteger(version) && version > 0
    ? version
    : undefined;
}

// Which version of an assignment a push asks the store for: the pin; else,
// for a scene that is not being moved to the latest, the version the frame
// was last sent; else null — the newest one (a new install, an explicit
// update, a frame from before the per-scene ledger), which is the newest one
// the frame runs (newestVersionForFrame).
export function assignmentVersionToSend(
  frame: { assignedSceneState: unknown },
  assignment: { sceneId: string; sceneVersion: number | null | undefined },
  latestSceneIds?: ReadonlySet<string> | undefined,
): number | null {
  if (assignment.sceneVersion !== null && assignment.sceneVersion !== undefined) {
    return assignment.sceneVersion;
  }
  if (latestSceneIds?.has(assignment.sceneId)) {
    return null;
  }
  return assignedSceneVersion(frame, assignment.sceneId) ?? null;
}

// One store scene's slice of an assignment push: the version that produced
// the bytes and the checksum of just that scene's runtime scenes. Stored on
// the frame as assigned_scene_state / deployed_scene_state so sync state can
// be answered per scene, not only for the set as a whole.
export type SceneDeployState = { version: number; checksum: string };

// One assignment's service-settings picture, as the payload build saw it:
// what the version it assembled declares, and the grant the row carries
// (raw jsonb — NULL for a legacy row; grantedSettingsGroupsForAssignment
// resolves it).
export type AssignmentSettingsGroups = {
  id: string;
  sceneId: string;
  declaredSettingsGroups: string[];
  isLayout: boolean;
  grantedSettingsGroups: unknown;
};

// Build the interpreted-scene payload for a frame from its assignments. The
// payload shape matches the device's uploaded-scenes path ({"scenes": […]});
// the checksum lets the device and the fleet UI agree on sync state, and
// sceneStates carries the same information per store scene. `assignments`
// carries, per assignment, the settings groups the assembled version
// declares — computed here because this is the one place the scene bytes
// are already open.
export async function buildScenesPayloadForFrame(
  db: FramesDatabase,
  frameId: string,
  {
    latestSceneIds,
    runtimeVersion,
  }: {
    // Store scene ids whose UNPINNED assignment moves to the newest version
    // the frame runs on this build (an explicit update, a re-install, the workspace saving
    // its own edit). Every other unpinned assignment holds the version the
    // frame was last sent.
    latestSceneIds?: ReadonlySet<string> | undefined;
    // Build for this firmware instead of the one the frame last reported —
    // the hub compares two builds to tell whether a firmware update changes
    // what the frame must be sent (retired-apps.ts).
    runtimeVersion?: string | null | undefined;
  } = {},
): Promise<
  | {
      scenes: unknown[];
      checksum: string;
      sceneNames: string[];
      sceneStates: Record<string, SceneDeployState>;
      assignments: AssignmentSettingsGroups[];
    }
  | { error: string }
> {
  const [frameRow] = await db
    .select({
      accountId: frames.accountId,
      assignedSceneState: frames.assignedSceneState,
      frameosVersion: frames.frameosVersion,
      hardware: frames.hardware,
      settings: frames.settings,
    })
    .from(frames)
    .where(eq(frames.id, frameId))
    .limit(1);
  if (!frameRow) {
    return { error: "invalid_frame" };
  }
  const maxBytes = maxScenesPayloadBytesFor(frameRow);
  const assignments = await db
    .select({
      eventMaps: frameSceneAssignments.eventMaps,
      grantedSettingsGroups: frameSceneAssignments.grantedSettingsGroups,
      id: frameSceneAssignments.id,
      layouts: frameSceneAssignments.layouts,
      placedByAuthor: frameSceneAssignments.placedByAuthor,
      sceneAccountId: storeScenes.accountId,
      sceneId: frameSceneAssignments.sceneId,
      sceneName: storeScenes.name,
      sceneSlug: storeScenes.slug,
      sceneStatus: storeScenes.status,
      sceneVersion: frameSceneAssignments.sceneVersion,
      sceneVisibility: storeScenes.visibility,
    })
    .from(frameSceneAssignments)
    .innerJoin(storeScenes, eq(storeScenes.id, frameSceneAssignments.sceneId))
    .where(eq(frameSceneAssignments.frameId, frameId))
    .orderBy(asc(frameSceneAssignments.position));

  const scenes: unknown[] = [];
  const sceneNames: string[] = [];
  const sceneStates: Record<string, SceneDeployState> = {};
  const assignmentGroups: AssignmentSettingsGroups[] = [];
  let rawBytes = 0;
  const targetVersion = runtimeVersion !== undefined ? runtimeVersion : frameRow.frameosVersion;
  // Who may use the frame, read once and only for a frame that holds
  // somebody else's private scene.
  let users: Promise<Set<string>> | undefined;
  const frameUsers = () =>
    (users ??= accountsUsingFrame(db, frameId).then((ids) => new Set(ids)));
  // The version an assignment is sent at, or why it cannot be.
  const versionToSend = async (assignment: (typeof assignments)[number]) => {
    if (assignment.sceneStatus !== "active") {
      return { error: "scene_pulled" };
    }
    // Visibility is decided here, on the path that produces the bytes, not
    // only at assignment: a scene flipped private after a stranger installed
    // it must stop streaming its future versions to that frame — the
    // assignment re-push and the hub's empty-store resync both come through
    // here, while every HTTP surface already refused the same scene.
    //
    // Somebody else's private scene goes to a frame only where its own
    // author put it (placedByAuthor: a guest's or a member's scene on a
    // frame they use, docs/cloud-frames.md "Projects and sharing"). While
    // the author still uses the frame it moves like any scene; once they do
    // not, the frame keeps the version it was sent and gets nothing newer.
    const othersPrivate =
      assignment.sceneVisibility !== "public" &&
      assignment.sceneAccountId !== frameRow.accountId;
    if (othersPrivate && !assignment.placedByAuthor) {
      return { error: "scene_private" };
    }
    const versionRowAt = async (version: number | null) => {
      const [row] = await db
        .select({
          content: storeSceneVersions.content,
          objectKey: storeSceneVersions.objectKey,
          riskFlags: storeSceneVersions.riskFlags,
          version: storeSceneVersions.version,
        })
        .from(storeSceneVersions)
        .where(
          and(
            eq(storeSceneVersions.sceneId, assignment.sceneId),
            isNull(storeSceneVersions.yankedAt),
            ...(version === null
              ? []
              : [eq(storeSceneVersions.version, version)]),
          ),
        )
        .orderBy(desc(storeSceneVersions.version))
        .limit(1);
      return row;
    };
    // An unpinned assignment is NOT "whatever is newest at this push": every
    // push carries the whole set, so that moved every scene with a pending
    // update whenever any one of them was updated, activated or saved. It
    // holds what the frame was last sent; only a scene named in
    // latestSceneIds moves. A held version that was yanked since falls
    // through to the newest one.
    const newestRow = async () =>
      versionRowAt(await newestSceneVersionFor(db, assignment.sceneId, targetVersion));
    const wanted = assignmentVersionToSend(frameRow, assignment, latestSceneIds);
    const versionRow =
      wanted === null
        ? await newestRow()
        : ((await versionRowAt(wanted)) ??
          (assignment.sceneVersion === null ? await newestRow() : undefined));
    if (!versionRow) {
      return { error: "scene_version_missing" };
    }
    // Last line of defence on the path that actually produces the bytes: the
    // risk flags of the pinned version, not the scene's denormalized copy of
    // the latest version's flags.
    if (versionRow.riskFlags?.includes("shell")) {
      return { error: "scene_not_allowed" };
    }
    if (
      othersPrivate &&
      versionRow.version !== assignedSceneVersion(frameRow, assignment.sceneId) &&
      !(await frameUsers()).has(assignment.sceneAccountId)
    ) {
      return { error: "scene_private" };
    }
    return { assignment, versionRow };
  };
  type Sent = Exclude<Awaited<ReturnType<typeof versionToSend>>, { error: string }>;
  type Opened = { error: string } | (Sent & { error?: never; versionContent: Buffer | undefined });
  const opened = async function* (): AsyncGenerator<Opened> {
    for (let start = 0; start < assignments.length; start += sceneFilesAtOnce) {
      const batch: Sent[] = [];
      for (const assignment of assignments.slice(start, start + sceneFilesAtOnce)) {
        const sent = await versionToSend(assignment);
        if (sent.error !== undefined) {
          yield { error: sent.error };
          return;
        }
        batch.push(sent);
      }
      const contents = await Promise.all(batch.map(({ versionRow }) => readBlob(versionRow)));
      for (const [index, sent] of batch.entries()) {
        yield { ...sent, versionContent: contents[index] };
      }
    }
  };
  for await (const next of opened()) {
    if (next.error !== undefined) {
      return { error: next.error };
    }
    const { assignment, versionContent, versionRow } = next;
    if (!versionContent) {
      return { error: "scene_version_missing" };
    }
    const extracted = extractScenesJson(versionContent);
    if (!extracted) {
      return { error: "invalid_scene_payload" };
    }
    // Nothing runs Nim (compiled scenes were removed in FrameOS 2026.12.0):
    // a scene that carries some would run without it. Refuse here, before
    // anything is committed, and count it. The wire code stays the old one.
    if (nimSceneNames(extracted.scenes).length > 0) {
      logWarn("frames.assign.refused_nim_scene", {
        frameId,
        sceneId: assignment.sceneId,
      });
      return { error: "scene_requires_compilation" };
    }
    // Running bound on the raw scenes.json bytes, so 250 scenes at the store's
    // per-zip ceiling can never all be held at once. The exact check on
    // the serialized payload follows.
    rawBytes += extracted.bytes;
    if (rawBytes > maxBytes) {
      return { error: "scenes_payload_too_large" };
    }
    // Every pushed scene says where it came from (`origin`: store page,
    // scene uuid, the version these bytes are) — the frame's copy is the
    // record of its install, and the workspace reads it back from there.
    // ...and arrives in the form its runtime reads: a firmware older than a
    // retired Nim app's replacement gets the Nim keyword (data/immich), every
    // other one the JavaScript app (retired-apps.ts). The checksums below are
    // of this form, so a firmware update that changes it shows — and the hub
    // redeploys on it (frame-hub, firmware version change).
    // ...and an ESP32 without the apps' test files, which it never runs and
    // has no room for.
    // ...and, for a firmware that reads them, with every JavaScript app's
    // config.json `permissions` (scene-origin.ts): a firmware update across
    // APP_PERMISSIONS_FROM changes the payload, which is what makes the hub
    // send the lists the moment the frame starts enforcing them.
    // ...and with the owner's button maps for THIS install written on as
    // `eventMap` (scene-event-map.ts): the installed copy's, kept on the
    // assignment row across versions, never part of the published bytes.
    // ...and the layout that install wears, written on as `layout` the same
    // way (scene-layouts.ts).
    const lowered = scenesForFrame(
      withSceneLayouts(
        withSceneEventMaps(
          withStoreSceneOrigin(
            extracted.scenes,
            {
              id: assignment.sceneId,
              slug: assignment.sceneSlug,
              version: versionRow.version,
            },
            {
              appPermissions: frameSupportsSettingsFrom(APP_PERMISSIONS_FROM, targetVersion),
              storePermission: frameSupportsSettingsFrom(STORE_PERMISSION_FROM, targetVersion),
            },
          ),
          sceneEventMapsOf(assignment.eventMaps),
        ),
        sceneLayoutsOf(assignment.layouts),
      ),
      targetVersion,
    );
    // ...and with the service keys this install was granted.
    const declaredSettingsGroups = declaredServiceSettingGroups(lowered);
    const stamped = frameSupportsSettingsFrom(SCENE_KEY_GRANTS_FROM, targetVersion)
      ? withSceneSettingGrants(
          lowered,
          grantedSettingsGroupsForAssignment({
            declaredSettingsGroups,
            grantedSettingsGroups: assignment.grantedSettingsGroups,
          }),
        )
      : lowered;
    scenes.push(...stamped);
    sceneNames.push(assignment.sceneName);
    assignmentGroups.push({
      declaredSettingsGroups,
      grantedSettingsGroups: assignment.grantedSettingsGroups,
      id: assignment.id,
      isLayout: versionIsLayout(stamped),
      sceneId: assignment.sceneId,
    });
    // The digest of just this assignment's slice of the payload. Comparing
    // it against the copy stored at the last device-acked push is what lets
    // the workspace flag the one edited scene instead of all of them.
    sceneStates[assignment.sceneId] = {
      checksum: createHash("sha256")
        .update(JSON.stringify(stamped))
        .digest("hex"),
      version: versionRow.version,
    };
  }

  const serialized = JSON.stringify(scenes);
  if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
    return { error: "scenes_payload_too_large" };
  }
  const checksum = createHash("sha256").update(serialized).digest("hex");
  return {
    assignments: assignmentGroups,
    checksum,
    sceneNames,
    sceneStates,
    scenes,
  };
}

// A PUBLIC store scene's newest version this frame runs, as a push carries it:
// stamped with its origin, in the frame's runtime form, refused where
// buildScenesPayloadForFrame refuses an assignment (pulled, shell, compiled,
// too big) and where checkScenesAssignable would (no version the frame's
// FrameOS runs). For a store scene the frame previews from its own screen
// (panel-scenes.ts), which has no assignment row and no maps of its own.
export async function publicStoreSceneForFrame(
  db: FramesDatabase,
  frame: { frameosVersion: string | null; hardware: unknown },
  storeSceneId: string,
): Promise<{ name: string; scenes: Record<string, unknown>[]; version: number } | { error: string }> {
  const [scene] = await db
    .select({ name: storeScenes.name, slug: storeScenes.slug, status: storeScenes.status, visibility: storeScenes.visibility })
    .from(storeScenes)
    .where(eq(storeScenes.id, storeSceneId))
    .limit(1);
  if (!scene || scene.status !== "active" || scene.visibility !== "public") {
    return { error: "invalid_scene" };
  }
  const runs = await newestSceneVersionFor(db, storeSceneId, frame.frameosVersion);
  const [versionRow] = await db
    .select({
      content: storeSceneVersions.content,
      frameosVersion: storeSceneVersions.frameosVersion,
      objectKey: storeSceneVersions.objectKey,
      riskFlags: storeSceneVersions.riskFlags,
      version: storeSceneVersions.version,
    })
    .from(storeSceneVersions)
    .where(
      and(
        eq(storeSceneVersions.sceneId, storeSceneId),
        isNull(storeSceneVersions.yankedAt),
        ...(runs === null ? [] : [eq(storeSceneVersions.version, runs)]),
      ),
    )
    .orderBy(desc(storeSceneVersions.version))
    .limit(1);
  if (!versionRow) {
    return { error: "scene_version_missing" };
  }
  if (versionRow.riskFlags?.includes("shell")) {
    return { error: "scene_not_allowed" };
  }
  if (!frameosVersionSatisfies(versionRow.frameosVersion, frame.frameosVersion)) {
    return { error: "frame_update_required" };
  }
  const content = await readBlob(versionRow);
  const extracted = content ? extractScenesJson(content) : undefined;
  if (!extracted) {
    return { error: "invalid_scene_payload" };
  }
  if (nimSceneNames(extracted.scenes).length > 0) {
    return { error: "scene_requires_compilation" };
  }
  if (extracted.bytes > maxScenesPayloadBytes) {
    return { error: "scenes_payload_too_large" };
  }
  // Nobody has granted it a key yet: a preview from the frame's own screen
  // reads none, whatever the frame's other scenes were given.
  const lowered = scenesForFrame(
    withStoreSceneOrigin(
      extracted.scenes,
      { id: storeSceneId, slug: scene.slug, version: versionRow.version },
      {
        appPermissions: frameSupportsSettingsFrom(APP_PERMISSIONS_FROM, frame.frameosVersion),
        storePermission: frameSupportsSettingsFrom(STORE_PERMISSION_FROM, frame.frameosVersion),
      },
    ),
    frame.frameosVersion,
  );
  const scenes = (
    frameSupportsSettingsFrom(SCENE_KEY_GRANTS_FROM, frame.frameosVersion) ? withSceneSettingGrants(lowered, []) : lowered
  ).filter(
    (entry): entry is Record<string, unknown> =>
      !!entry && typeof entry === "object" && !Array.isArray(entry) && typeof (entry as { id?: unknown }).id === "string",
  );
  if (scenes.length === 0) {
    return { error: "invalid_scene_payload" };
  }
  return { name: scene.name, scenes, version: versionRow.version };
}

// Store one batch of shipped logs, enforcing the per-frame retention cap in
// the same transaction so a chatty device cannot grow unbounded.
export interface StoredFrameLogRow {
  id: number;
  payload: unknown;
  timestamp: Date;
}

// Returns the rows of this batch that are still in the table when the
// transaction commits — inserted, then survived the per-frame cap and the
// account byte budget. The hub broadcasts exactly these: it used to
// re-select the newest N rows by count, which after a cull that deleted
// part of the batch handed back OLDER lines (already broadcast) in their
// place.
export async function storeFrameLogs(
  db: FramesDatabase,
  frameId: string,
  logs: { timestamp: Date; payload: unknown }[],
  // The frame's owning account, for the account-wide byte budget. Optional
  // so older callers/tests keep working; without it only the per-frame row
  // cap applies.
  accountId?: string,
): Promise<StoredFrameLogRow[]> {
  const batch = logs.slice(0, maxLogBatch).flatMap((entry) => {
    const serialized = JSON.stringify(entry.payload ?? null);
    if (Buffer.byteLength(serialized, "utf8") > maxLogLineBytes) {
      return [];
    }
    return [
      {
        frameId,
        payload: entry.payload,
        sizeBytes: Buffer.byteLength(serialized, "utf8"),
        timestamp: entry.timestamp,
      },
    ];
  });
  if (batch.length === 0) {
    return [];
  }
  return db.transaction(async (tx) => {
    const inserted = await tx.insert(frameLogs).values(batch).returning({
      id: frameLogs.id,
      payload: frameLogs.payload,
      timestamp: frameLogs.timestamp,
    });
    // Prune beyond the cap: cheap because frame_logs_frame_idx is
    // (frame_id, id).
    const [cutoff] = await tx
      .select({ id: frameLogs.id })
      .from(frameLogs)
      .where(eq(frameLogs.frameId, frameId))
      .orderBy(desc(frameLogs.id))
      .offset(maxLogsPerFrame)
      .limit(1);
    if (cutoff) {
      await tx
        .delete(frameLogs)
        .where(
          and(eq(frameLogs.frameId, frameId), lt(frameLogs.id, cutoff.id + 1)),
        );
    }
    // Account byte budget: logs are telemetry, so over budget old lines are
    // culled — never refused (a frame must not learn its logs bounced;
    // usage.ts owns the budget). The frame that overflowed loses its own
    // oldest lines first; the account-wide cull is the fallback.
    if (accountId) {
      const stillOver = await cullFrameLogsForFrameOverBudget(
        tx,
        accountId,
        frameId,
      );
      if (stillOver) {
        await cullFrameLogsOverBudget(tx, accountId);
      }
    }
    // Which of the batch survived the culls, read inside the same
    // transaction so nothing can have moved between.
    const firstId = Math.min(...inserted.map((row) => row.id));
    const survivors = new Set(
      (
        await tx
          .select({ id: frameLogs.id })
          .from(frameLogs)
          .where(and(eq(frameLogs.frameId, frameId), gt(frameLogs.id, firstId - 1)))
      ).map((row) => row.id),
    );
    return inserted.filter((row) => survivors.has(row.id));
  });
}

// ---------------------------------------------------------------------------
// Asset browsing (docs/cloud-frames.md `assets_list` / `asset_get`)
// ---------------------------------------------------------------------------

// A listing bigger than this is rejected, never truncated (the device already
// bounds itself and says `truncated: true` when it does — see the protocol's
// reject-don't-truncate doctrine in apps/frame-hub/src/protocol.ts).
export const maxAssetListingBytes = 256 * 1024;
// Per cached file; matches the device-side HubMaxAssetFileBytes refusal.
export const maxAssetFileBytes = 8 * 1024 * 1024;
export const maxAssetPathChars = 1024;
// Where image_get replies live in the frame_asset_files cache. A dot-path on
// purpose: devices never include dotfiles in assets_list, so no real asset
// can collide with (or shadow) the current-image slot.
export const frameImageAssetPath = ".frame/image";
// Per-frame blob-cache LRU bounds. Thumbnails dominate (a few tens of KiB
// each); the byte bound is what really matters for full-size downloads.
export const maxAssetFilesPerFrame = 64;
export const maxAssetCacheBytesPerFrame = 24 * 1024 * 1024;

// --- Preview viewer presence ------------------------------------------------
//
// The fleet-preview doctrine (docs/cloud-frames.md, "Previews"): the cloud
// never renders a frame's scenes and never runs a screenshot service. What it
// may do is keep a copy of the snapshot the DEVICE already writes for itself —
// and only while a person is actually looking, because the alternative is
// scraping every frame in every account forever for images nobody opened.
//
// "Looking" is one timestamp per frame, stamped by the surfaces that render a
// frame's images and by an attached browser socket. Everything else reads it.

// How long after the last stamp a frame still counts as watched. Long enough
// to cover a tab left open between renders, short enough that a closed laptop
// stops costing the device anything within minutes.
export const previewWatchWindowMs = 3 * 60 * 1000;
// The stamp is a write on a hot read path (every tile, every poll), so it is
// only refreshed this often. Losing one costs a preview that refreshes on the
// next page load instead of instantly.
const previewWatchThrottleMs = 30 * 1000;

const lastPreviewWatchWrite = new Map<string, number>();

/**
 * Record that someone is looking at this frame's images. Cheap by design:
 * in-process throttle first, then one UPDATE.
 */
export async function markFramePreviewWatched(
  db: FramesDatabase,
  frameId: string,
): Promise<void> {
  const now = Date.now();
  const previous = lastPreviewWatchWrite.get(frameId) ?? 0;
  if (now - previous < previewWatchThrottleMs) {
    return;
  }
  lastPreviewWatchWrite.set(frameId, now);
  // Bounded: a fleet larger than this just loses throttling, not correctness.
  if (lastPreviewWatchWrite.size > 10_000) {
    lastPreviewWatchWrite.clear();
  }
  try {
    await db
      .update(frames)
      .set({ previewWatchedAt: new Date(now) })
      .where(eq(frames.id, frameId));
  } catch (error) {
    // Presence is an optimisation; a failed stamp must never fail the request
    // that was actually asked for.
    logWarn("frames.preview_watch_failed", { error: String(error), frameId });
  }
}

// `graceMs` stretches the window for a frame that was asleep: a deep-sleep
// frame renders once per sleep, so "looked at it within the last sleep" is
// what makes its next render worth fetching (previewWatchGraceMs in
// frame-sleep.ts; the hub remembers each frame's last announced sleep).
export function framePreviewIsWatched(
  frame: { previewWatchedAt: Date | null },
  now = Date.now(),
  graceMs = 0,
): boolean {
  return (
    frame.previewWatchedAt !== null &&
    now - frame.previewWatchedAt.getTime() <= previewWatchWindowMs + graceMs
  );
}

export function resetFramePreviewWatchThrottleForTests() {
  lastPreviewWatchWrite.clear();
}

export interface FrameAssetEntry {
  path: string;
  size: number;
  mtime: number;
  is_dir?: boolean;
}

// Sanitize a device-reported listing: keep only the wire contract's fields
// (a compromised device must not get arbitrary jsonb persisted and replayed
// to every browser), require relative paths, drop malformed entries.
export function parseAssetEntries(value: unknown): FrameAssetEntry[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const entries: FrameAssetEntry[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const record = item as Record<string, unknown>;
    const path = typeof record.path === "string" ? record.path : "";
    if (
      path.length === 0 ||
      path.length > maxAssetPathChars ||
      path.startsWith("/") ||
      path.split("/").includes("..")
    ) {
      continue;
    }
    const size = typeof record.size === "number" && Number.isFinite(record.size) ? record.size : 0;
    const mtime =
      typeof record.mtime === "number" && Number.isFinite(record.mtime) ? record.mtime : 0;
    entries.push({
      ...(record.is_dir === true ? { is_dir: true } : {}),
      mtime,
      path,
      size,
    });
  }
  return entries;
}

// One storage's listing (docs/cloud-frames.md "Asset storages"), stored
// with the `storages` the device sent beside it (null: it sent none).
export async function storeFrameAssetListing(
  db: ReturnType<typeof createDb>,
  frameId: string,
  entries: FrameAssetEntry[],
  truncated: boolean,
  options: { storage?: string; storages?: { id: string; name: string }[] | null } = {},
) {
  const sizeBytes = Buffer.byteLength(JSON.stringify(entries), "utf8");
  if (sizeBytes > maxAssetListingBytes) {
    return false;
  }
  const now = new Date();
  const storage = options.storage ?? "assets";
  const storages = options.storages ?? null;
  await db
    .insert(frameAssets)
    .values({
      frameId,
      payload: entries,
      sizeBytes,
      storage,
      storages,
      truncated,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      set: { payload: entries, sizeBytes, storages, truncated, updatedAt: now },
      target: [frameAssets.frameId, frameAssets.storage],
    });
  return true;
}

// Upsert one fetched file into the per-frame LRU cache, pruning past the
// count/byte caps in the same transaction (the storeFrameLogs pattern).
export async function storeFrameAssetFile(
  db: ReturnType<typeof createDb>,
  frameId: string,
  file: {
    path: string;
    thumb: boolean;
    contentType: string;
    content: Buffer;
    // The device storage it came from (docs/cloud-frames.md "Asset
    // storages"); the assets folder when absent.
    storage?: string;
  },
) {
  const storage = file.storage ?? "assets";
  if (file.content.length > maxAssetFileBytes) {
    return false;
  }
  const now = new Date();
  // The bytes go to object storage before the row does, and outside the
  // transaction: a snapshot upload is a network call, and holding a Postgres
  // connection open across it is how a busy fleet exhausts the pool. An
  // object with no row is inert — the key is its digest, so the next write of
  // the same bytes finds it and uploads nothing.
  const stored = await storeBlob(
    frameCacheNamespace(frameId),
    file.content,
    file.contentType,
  );
  const evicted: string[] = [];
  const replaced: string[] = [];
  await db.transaction(async (tx) => {
    const [previous] = await tx
      .select({ objectKey: frameAssetFiles.objectKey })
      .from(frameAssetFiles)
      .where(
        and(
          eq(frameAssetFiles.frameId, frameId),
          eq(frameAssetFiles.storage, storage),
          eq(frameAssetFiles.path, file.path),
          eq(frameAssetFiles.thumb, file.thumb),
        ),
      )
      .limit(1);
    if (previous?.objectKey && previous.objectKey !== stored.objectKey) {
      replaced.push(previous.objectKey);
    }
    await tx
      .insert(frameAssetFiles)
      .values({
        contentType: file.contentType,
        frameId,
        objectKey: stored.objectKey,
        path: file.path,
        sizeBytes: stored.sizeBytes,
        storage,
        thumb: file.thumb,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        set: {
          content: null,
          contentType: file.contentType,
          objectKey: stored.objectKey,
          sizeBytes: stored.sizeBytes,
          updatedAt: now,
        },
        target: [
          frameAssetFiles.frameId,
          frameAssetFiles.storage,
          frameAssetFiles.path,
          frameAssetFiles.thumb,
        ],
      });
    // LRU prune: walk newest-first, keep rows while under both caps, delete
    // the rest. One frame's cache is at most a few dozen small rows, so
    // selecting the metadata (never the bytes) stays cheap.
    const rows = await tx
      .select({
        id: frameAssetFiles.id,
        objectKey: frameAssetFiles.objectKey,
        sizeBytes: frameAssetFiles.sizeBytes,
      })
      .from(frameAssetFiles)
      .where(eq(frameAssetFiles.frameId, frameId))
      .orderBy(desc(frameAssetFiles.updatedAt), desc(frameAssetFiles.id));
    let total = 0;
    const evict: number[] = [];
    rows.forEach((row, index) => {
      total += row.sizeBytes;
      if (index >= maxAssetFilesPerFrame || total > maxAssetCacheBytesPerFrame) {
        evict.push(row.id);
        if (row.objectKey) {
          evicted.push(row.objectKey);
        }
      }
    });
    if (evict.length > 0) {
      await tx.delete(frameAssetFiles).where(inArray(frameAssetFiles.id, evict));
    }
  });
  // After the commit, and only for keys nothing points at any more: two rows
  // of one frame can hold identical bytes (a thumb of an unchanged scene, the
  // same cover copied onto several scenes), and they share the object.
  for (const objectKey of [...evicted, ...replaced]) {
    await deleteBlobIfUnreferenced(objectKey, async () => {
      const [remaining] = await db
        .select({ id: frameAssetFiles.id })
        .from(frameAssetFiles)
        .where(eq(frameAssetFiles.objectKey, objectKey))
        .limit(1);
      return Boolean(remaining);
    });
  }
  return true;
}

// Revoking a frame revokes the underlying linked client (the device sees a
// 401 and demotes itself to standalone) and marks the frame row.
export async function revokeFrame(
  db: ReturnType<typeof createDb>,
  frame: { id: string; linkedClientId: string },
) {
  const now = new Date();
  await db
    .update(linkedClients)
    .set({ revokedAt: now, updatedAt: now })
    .where(
      and(
        eq(linkedClients.id, frame.linkedClientId),
        isNull(linkedClients.revokedAt),
      ),
    );
  await markFrameRevoked(db, frame.id, now);
}

// The frame half of a revocation: status, connectivity, the command queue
// (nothing pending may be drained to a device that is no longer ours) and the
// NOTIFY that makes the hub close a live socket with 4401. Shared by
// revokeFrame and by the two routes that revoke a linked client directly —
// /api/device/revoke (the owner) and /api/backends/unlink (the client
// itself): a frame's linked client IS the frame's credential, so revoking
// it through either door must leave the frame row saying so, not `active`.
export async function markFrameRevoked(
  db: ReturnType<typeof createDb>,
  frameId: string,
  now = new Date(),
) {
  await db
    .update(frames)
    .set({ connected: false, status: "revoked", updatedAt: now })
    .where(eq(frames.id, frameId));
  await db
    .update(frameCommands)
    .set({ error: "frame_revoked", payload: spentCommandPayload, status: "expired" })
    .where(
      and(
        eq(frameCommands.frameId, frameId),
        inArray(frameCommands.status, ["pending", "sent"]),
      ),
    );
  await db.execute(
    sql`select pg_notify(${frameCommandsNotifyChannel}, ${frameId})`,
  );
}

// Revoke a linked client of any kind. When it is a frame's credential, the
// frame follows (see markFrameRevoked); a backend link has no frame row.
export async function revokeLinkedClient(
  db: ReturnType<typeof createDb>,
  linkedClientId: string,
) {
  const now = new Date();
  await db
    .update(linkedClients)
    .set({ revokedAt: now, updatedAt: now })
    .where(
      and(eq(linkedClients.id, linkedClientId), isNull(linkedClients.revokedAt)),
    );
  const frame = await frameForLinkedClient(db, linkedClientId);
  if (frame && frame.status !== "revoked") {
    await markFrameRevoked(db, frame.id, now);
  }
  return frame;
}

// An undelivered command of this type still on the queue, if any: the
// dedupe behind the "ask the device once, not once per page load" verbs
// (get_state, get_logs — same shape as outstandingAssetGet).
export async function outstandingFrameCommand(
  db: FramesDatabase,
  frameId: string,
  type: string,
) {
  const [row] = await db
    .select({ id: frameCommands.id })
    .from(frameCommands)
    .where(
      and(
        eq(frameCommands.frameId, frameId),
        eq(frameCommands.type, type),
        inArray(frameCommands.status, ["pending", "sent"]),
        or(isNull(frameCommands.expiresAt), gt(frameCommands.expiresAt, new Date())),
      ),
    )
    .limit(1);
  return row;
}

// How long a "tell me now" verb waits for a socket before it is dropped.
export const deviceQueryCommandTtlMs = 60 * 1000;

// The cloud's per-scene state for a frame: what the device last reported
// (`last_state` is the hello/state payload's `states` map plus
// `active_scene`), in the {sceneId, states} shape the SPA's control drawer
// reads from the backend's /states. When the frame is on a socket, a
// `get_state` verb is queued (once — outstanding ones dedupe) so the copy is
// refreshed; the reply lands in last_state through the hub's state handler
// and the SPA re-syncs after `cache.retry_after`.
export async function frameStatesRecord(
  db: ReturnType<typeof createDb>,
  frame: { id: string; accountId: string; connected: boolean; lastState: unknown },
) {
  const lastState =
    frame.lastState && typeof frame.lastState === "object" && !Array.isArray(frame.lastState)
      ? (frame.lastState as Record<string, unknown>)
      : {};
  const { active_scene: activeScene, ...rest } = lastState;
  const states: Record<string, Record<string, unknown>> = {};
  for (const [sceneId, state] of Object.entries(rest)) {
    if (state && typeof state === "object" && !Array.isArray(state)) {
      states[sceneId] = state as Record<string, unknown>;
    }
  }
  let refreshing = false;
  if (frame.connected) {
    refreshing = true;
    if (!(await outstandingFrameCommand(db, frame.id, "get_state"))) {
      await enqueueFrameCommand(db, {
        createdByAccountId: frame.accountId,
        frameId: frame.id,
        ttlMs: deviceQueryCommandTtlMs,
        type: "get_state",
      });
    }
  }
  return {
    sceneId: typeof activeScene === "string" ? activeScene : "",
    states,
    cache: { cached: true, refreshing, retry_after: 3 },
  };
}

// Ask a connected frame for its on-device log ring once, when the cloud
// holds nothing for it: a frame enrolled before its telemetry grant has
// been logging into that ring the whole time and never shipped a line. The
// reply is stored by the hub (log_batch or the Linux runtime's inline ack)
// and reaches the open Logs panel as new_log events. Returns the command
// when one was queued.
export async function requestDeviceLogRingIfEmpty(
  db: ReturnType<typeof createDb>,
  frame: { id: string; accountId: string; connected: boolean; linkedClientId: string; hardware?: unknown },
) {
  // A Pico sends its log with every check-in and answers no `get_logs`.
  if (!frame.connected || !frameServesVerb({ hardware: frame.hardware }, "get_logs")) {
    return undefined;
  }
  const linkedClient = await linkedClientForFrame(db, frame);
  if (!linkedClient || !linkedClientScopes(linkedClient).includes(frameTelemetryLogsScope)) {
    return undefined;
  }
  const [stored] = await db
    .select({ id: frameLogs.id })
    .from(frameLogs)
    .where(eq(frameLogs.frameId, frame.id))
    .limit(1);
  if (stored || (await outstandingFrameCommand(db, frame.id, "get_logs"))) {
    return undefined;
  }
  return enqueueFrameCommand(db, {
    createdByAccountId: frame.accountId,
    frameId: frame.id,
    payload: { limit: maxLogBatch },
    ttlMs: deviceQueryCommandTtlMs,
    type: "get_logs",
  });
}

export function claimTokenExpiry(now = new Date()) {
  return new Date(now.getTime() + claimTokenTtlMs);
}

// The most a frame-bound (re-enrollment) token may live: it re-keys an
// existing frame, so it is minted for one flash-and-boot — the ordinary day
// by default, a week at the outside, never a year or "forever" like an
// ordinary multi-use code can be.
export const boundClaimTokenMaxTtlMs = 7 * 24 * 60 * 60 * 1000;

// Spend one use of a claim token, atomically: concurrent enrollments race on
// use_count < max_uses, so a budget of N admits exactly N frames. used_at is
// stamped when the budget is spent (single-use tokens: on their only use).
// Whether an enrollment with this claim token is born `active` (no Confirm
// click): only a single-use code that a person minted in the browser. Every
// card off a multi-use code, and every code a personal API token minted, lands
// `pending` and gets no scenes and no service keys until the owner confirms.
export function claimTokenEnrollsActive(token: {
  maxUses: number;
  mintedByApiToken: boolean;
}) {
  return token.maxUses === 1 && !token.mintedByApiToken;
}

export async function redeemClaimToken(
  db: FramesDatabase,
  claimToken: string,
  tokenHashFn: (secret: string) => string,
) {
  const [token] = await db
    .update(frameEnrollmentTokens)
    .set({
      useCount: sql`${frameEnrollmentTokens.useCount} + 1`,
      usedAt: sql`case when ${frameEnrollmentTokens.useCount} + 1 >= ${frameEnrollmentTokens.maxUses} then now() else ${frameEnrollmentTokens.usedAt} end`,
    })
    .where(
      and(
        eq(frameEnrollmentTokens.tokenHash, tokenHashFn(claimToken)),
        lt(frameEnrollmentTokens.useCount, frameEnrollmentTokens.maxUses),
        gt(frameEnrollmentTokens.expiresAt, new Date()),
      ),
    )
    .returning();
  return token;
}

export async function sweepExpiredClaimTokens(
  db: ReturnType<typeof createDb>,
  accountId: string,
) {
  await db
    .delete(frameEnrollmentTokens)
    .where(
      and(
        eq(frameEnrollmentTokens.accountId, accountId),
        lt(frameEnrollmentTokens.useCount, frameEnrollmentTokens.maxUses),
        lt(frameEnrollmentTokens.expiresAt, new Date()),
      ),
    );
}

// Make room for one more claim code when the account is at its cap, by
// deleting the oldest never-used single-use codes.
//
// Codes are stored only as hashes, so an outstanding one can never be shown
// again — "reuse the code you already have" is impossible by construction, and
// every visit to "Add frame" that mints one is a code nobody can retrieve.
// Refusing at the cap therefore locks the account out for a full TTL over
// codes that were already unusable. Evicting keeps the same bound on live
// secrets and only invalidates the code least likely to be in flight.
//
// Multi-use codes are never evicted: those back SD-card images that may have
// been flashed to hardware already, where the code IS the enrollment path.
// Neither are frame-bound (re-enrollment) codes, for the same reason — a
// rescue card carrying one may already be in a slot, and evicting it turns a
// planned re-key into a dead frame. Returns the number of codes freed.
export async function evictOldestUnusedClaimTokens(
  db: ReturnType<typeof createDb>,
  accountId: string,
  wanted: number,
) {
  if (wanted < 1) {
    return 0;
  }
  const evictable = await db
    .select({ id: frameEnrollmentTokens.id })
    .from(frameEnrollmentTokens)
    .where(
      and(
        eq(frameEnrollmentTokens.accountId, accountId),
        eq(frameEnrollmentTokens.maxUses, 1),
        eq(frameEnrollmentTokens.useCount, 0),
        isNull(frameEnrollmentTokens.boundFrameId),
        gt(frameEnrollmentTokens.expiresAt, new Date()),
      ),
    )
    .orderBy(asc(frameEnrollmentTokens.createdAt))
    .limit(wanted);
  if (evictable.length === 0) {
    return 0;
  }
  await db.delete(frameEnrollmentTokens).where(
    inArray(
      frameEnrollmentTokens.id,
      evictable.map((row) => row.id),
    ),
  );
  return evictable.length;
}

export async function countActiveClaimTokens(
  db: ReturnType<typeof createDb>,
  accountId: string,
) {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(frameEnrollmentTokens)
    .where(
      and(
        eq(frameEnrollmentTokens.accountId, accountId),
        lt(frameEnrollmentTokens.useCount, frameEnrollmentTokens.maxUses),
        gt(frameEnrollmentTokens.expiresAt, new Date()),
      ),
    );
  return row?.count ?? 0;
}

// Both live with the rest of the free tier in usage.ts, so the number the
// account page displays and the number enrollment refuses on cannot drift.
// Re-exported here for the callers that already import them from this module.
export { countFramesForAccount, revokedFrameQuotaGraceMs } from "./usage";

// ---------------------------------------------------------------------------
// Metrics retention (scope telemetry:metrics)
// ---------------------------------------------------------------------------

// Hard per-frame retention cap for stored metrics samples, mirroring the
// backend's METRICS_RETAINED_PER_FRAME so the SPA's Metrics panel sees the
// same depth of history in cloud mode.
export const maxMetricsPerFrame = 1000;
// Per-sample size ceiling. Must match the hub's maxMetricsBytes
// (apps/frame-hub/src/protocol.ts) — the hub rejects oversized samples before
// they get here; this re-check keeps the helper safe for any other caller.
export const maxMetricsSampleBytes = 16 * 1024;

// Store one metrics sample, enforcing the per-frame retention cap in the same
// transaction (the storeFrameLogs pattern). Returns the inserted row's id (so
// the hub can broadcast a new_metrics event carrying the same id/timestamp the
// /metrics routes will later serve), or null when the sample is oversized.
export async function storeFrameMetrics(
  db: FramesDatabase,
  frameId: string,
  metrics: unknown,
  timestamp: Date,
): Promise<number | null> {
  const serialized = JSON.stringify(metrics ?? null);
  const sizeBytes = Buffer.byteLength(serialized, "utf8");
  if (sizeBytes > maxMetricsSampleBytes) {
    return null;
  }
  let insertedId: number | null = null;
  await db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(frameMetrics)
      .values({ frameId, payload: metrics, sizeBytes, timestamp })
      .returning({ id: frameMetrics.id });
    insertedId = inserted?.id ?? null;
    // Prune beyond the cap: cheap because frame_metrics_frame_idx is
    // (frame_id, id).
    const [cutoff] = await tx
      .select({ id: frameMetrics.id })
      .from(frameMetrics)
      .where(eq(frameMetrics.frameId, frameId))
      .orderBy(desc(frameMetrics.id))
      .offset(maxMetricsPerFrame)
      .limit(1);
    if (cutoff) {
      await tx
        .delete(frameMetrics)
        .where(
          and(
            eq(frameMetrics.frameId, frameId),
            lt(frameMetrics.id, cutoff.id + 1),
          ),
        );
    }
  });
  return insertedId;
}

export type RedeployOutcome =
  | { ok: true; checksum: string; commandId: string | undefined }
  | { ok: false; error: string };

// Push the frame's CURRENT assignments again, with `activeSceneId` (a runtime
// id from the deployed scenes.json) as the payload's active scene: what
// "Activate" means for a scene the device does not hold yet. Same payload,
// checksum and ledger bookkeeping as assignScenesToFrame, minus the
// assignment rewrite; the hub promotes assigned_scene_state on ack as usual.
export async function redeployAssignedScenesToFrame(
  db: Database,
  {
    accountId,
    activeSceneId,
    besideOwnScenes,
    frame,
    state,
  }: {
    accountId: string;
    // Asked on the frame itself: as assignScenesToFrame's.
    besideOwnScenes?: boolean | undefined;
    // A runtime id from the deployed scenes.json; omitted, the device
    // activates the first scene of the push (the hub's empty-store resync
    // has no better answer — the device remembers nothing).
    activeSceneId?: string | undefined;
    frame: typeof frames.$inferSelect;
    state?: Record<string, unknown> | undefined;
  },
): Promise<RedeployOutcome> {
  const built = await buildScenesPayloadForFrame(db, frame.id);
  if ("error" in built) {
    return { ok: false, error: built.error };
  }
  // A re-push moves no scene: an unpinned assignment is sent at the version
  // the frame already holds (only a held version that was yanked since falls
  // through to a newer one). What that declares is refreshed; what it was
  // granted is not widened — a version that starts asking for a new key does
  // not get it until the owner says so.
  const serviceSettingGroups = await storeDeclaredSettingsGroups(
    db,
    frame.id,
    built.assignments,
  );
  const previous = readServiceSettingGroups(frame.serviceSettingGroups) ?? [];
  const groupsChanged =
    previous.length !== serviceSettingGroups.length ||
    !serviceSettingGroups.every((group) => previous.includes(group));
  await db
    .update(frames)
    .set({
      assignedChecksum: built.checksum,
      assignedSceneState: built.sceneStates,
      updatedAt: new Date(),
    })
    .where(eq(frames.id, frame.id));
  await supersedePendingCommands(db, frame.id, "set_scenes");
  const command = await enqueueFrameCommand(db, {
    createdByAccountId: accountId,
    frameId: frame.id,
    payload: {
      checksum: built.checksum,
      scenes: built.scenes,
      ...(activeSceneId ? { scene_id: activeSceneId } : {}),
      ...(state ? { state } : {}),
      ...(besideOwnScenes ? { beside: true } : {}),
    },
    type: "set_scenes",
  });
  if (groupsChanged) {
    await enqueueServiceSettingsRefreshIfScoped(db, frame.id);
  }
  return { ok: true, checksum: built.checksum, commandId: command?.id };
}
