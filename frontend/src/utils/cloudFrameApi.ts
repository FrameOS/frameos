import type { EventMapRule, FrameScene, FrameSchedule, FrameType, SceneLayoutRef } from '../types'
import { apiFetch } from './apiFetch'
import {
  CLOUD_FRAME_MAX_SCENES,
  ownScenesKept,
  ownScenesQuestion,
  type CloudDeviceScenes,
  type CloudDeviceScenesImportResult,
  type OwnScenesRefusal,
} from './cloudDeviceScenes'
import type { CloudFrameSceneRow } from './cloudFrameScenes'
import { confirmDialog } from './confirmDialogLogic'
import { storeSceneErrorMessage, type StoreErrorDetail } from './storeSceneErrors'
import type { VoicePermissions } from './voiceChat'
import {
  allCloudFrameSettingKeys,
  cloudFrameSettingKeys,
  cloudFrameSettingKeysForVersion,
  cloudFrameSettingsPayload,
  cloudFrameSupportsExtendedSettings,
  cloudFrameSupportsHardwareSettings,
  cloudFrameSupportsDisplayDriverSetting,
  cloudFrameSupportsEsp32ExtendedSettings,
  displayDriverCloudFrameSettingsMinVersion,
  esp32CloudFrameSettingKeysForVersion,
  picoCloudFrameSettingKeysForVersion,
  esp32ExtendedCloudFrameSettingsMinVersion,
  esp32TimeZoneCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32TimeZone,
  esp32BatteryEnablePinCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32BatteryEnablePin,
  esp32BuzzerCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32Buzzer,
  esp32TouchBeepCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32TouchBeep,
  esp32ClickSoundsCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32ClickSounds,
  esp32AutoRotateCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32AutoRotate,
  esp32BrightnessCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32Brightness,
  esp32SleepMarkCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32SleepMark,
  esp32DimRenderCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32DimRender,
  esp32PartialRefreshCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32PartialRefresh,
  esp32CpuModeCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32CpuMode,
  cpuModeCloudFrameSettingsMinVersion,
  cloudFrameSupportsCpuMode,
  soundCloudFrameSettingsMinVersion,
  cloudFrameSupportsSound,
  epaperWaveformCloudFrameSettingsMinVersion,
  cloudFrameSupportsDither,
  cloudFrameSupportsEpaperWaveform,
  esp32RenderModeCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32RenderMode,
  esp32VoiceChatCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32VoiceChat,
  esp32LedCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32Led,
  extendedCloudFrameSettingKeys,
  extendedCloudFrameSettingsMinVersion,
  hardwareCloudFrameSettingKeys,
  hardwareCloudFrameSettingsMinVersion,
  type CloudFrameSettingKey,
} from './cloudFrameSettings'
import {
  isEsp32CloudFrame,
  isPicoCloudFrame,
  workspaceMode,
  type WorkspaceMode,
} from '../scenes/workspace/workspaceSurfaces'
import type { FrameId } from './frameId'
import { withScenesAppPermissions } from './sceneAccess'
import { publicSceneId } from './systemScenes'

// FrameOS Cloud speaks a much narrower dialect than the FrameOS backend: an
// enqueued command from a short verb list, or a declarative settings push.
// There is no deploy and no shell. The canonical frame routes the SPA shares
// with the backend — POST /api/frames/{id} (rename), /restart, /reboot and
// the /event/{render,setCurrentScene,uploadScenes} shim — exist on the cloud
// as aliases onto that queue, so feature code calls them with no cloud
// branch. This module holds what has no canonical twin: the settings
// allowlist push, schedule, scene assignment, account scenes, and the
// update-notify nudge.
//
// Wire contract: cloud/apps/auth-web/app/api/frames/[frameId]/{command,settings}
// and cloud/docs/cloud-frames.md.

/** allowedFrameCommandTypes in cloud/apps/auth-web/src/lib/frames.ts. */
export type CloudFrameCommand =
  | 'notify_update_available'
  | 'reboot'
  | 'render'
  | 'restart_runtime'
  | 'set_current_scene'

// The settings allowlist and its payload builder live in the import-free
// cloudFrameSettings module (it is unit-tested from the cloud app's node
// suite); re-exported here so callers keep one import.
export {
  cloudFrameSettingKeys,
  cloudFrameSettingKeysForVersion,
  cloudFrameSettingsPayload,
  cloudFrameSupportsExtendedSettings,
  cloudFrameSupportsHardwareSettings,
  cloudFrameSupportsDisplayDriverSetting,
  cloudFrameSupportsEsp32ExtendedSettings,
  cloudFrameSupportsEsp32TimeZone,
  displayDriverCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32BatteryEnablePin,
  esp32ExtendedCloudFrameSettingsMinVersion,
  esp32TimeZoneCloudFrameSettingsMinVersion,
  esp32BatteryEnablePinCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32Buzzer,
  esp32BuzzerCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32TouchBeep,
  esp32TouchBeepCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32ClickSounds,
  esp32ClickSoundsCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32AutoRotate,
  esp32AutoRotateCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32Brightness,
  esp32BrightnessCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32SleepMark,
  esp32SleepMarkCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32DimRender,
  esp32DimRenderCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32PartialRefresh,
  esp32PartialRefreshCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32CpuMode,
  esp32CpuModeCloudFrameSettingsMinVersion,
  cloudFrameSupportsCpuMode,
  epaperWaveformCloudFrameSettingsMinVersion,
  cloudFrameSupportsEpaperWaveform,
  cpuModeCloudFrameSettingsMinVersion,
  cloudFrameSupportsSound,
  soundCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32RenderMode,
  esp32RenderModeCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32VoiceChat,
  esp32VoiceChatCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32Led,
  esp32LedCloudFrameSettingsMinVersion,
  extendedCloudFrameSettingKeys,
  extendedCloudFrameSettingsMinVersion,
  hardwareCloudFrameSettingKeys,
  hardwareCloudFrameSettingsMinVersion,
}
export type { CloudFrameSettingKey }
export type { CloudFrameSceneRow }

// Compile-time guard: every allowlisted key must be a real FrameType field, so
// a rename in the form cannot leave a dead key on the wire.
const cloudFrameSettingKeysAreFrameFields: readonly (keyof FrameType)[] = allCloudFrameSettingKeys
void cloudFrameSettingKeysAreFrameFields

async function assertOk(response: Response, fallback: string): Promise<void> {
  if (response.ok) {
    return
  }
  const detail = (await response.json().catch(() => ({}))) as StoreErrorDetail
  // The store's own wording for the refusals it has a name for (the
  // private-scene quota, a pulled scene, a rate limit…); the action plus
  // the raw code for anything else, so a new server code still says what
  // did not happen.
  throw new Error(storeSceneErrorMessage(detail, response.status, fallback))
}

export async function sendCloudFrameCommand(
  frameId: FrameId,
  type: CloudFrameCommand,
  payload: Record<string, unknown> = {}
): Promise<void> {
  const response = await apiFetch(`/api/frames/${frameId}/command`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type, ...payload }),
  })
  await assertOk(response, `Failed to send "${type}" to the frame`)
}

/**
 * The settings keys a save may send this frame: its contract profile's, at
 * the firmware it reported. A device refuses the whole push on the first key
 * it does not know, and the three profiles know different ones: the power
 * keys exist only in the ESP32 firmware's set_settings profile; the extended
 * batch is the mirror image, Pi/Linux only, and only on firmware that knows
 * it (cloudFrameSupportsExtendedSettings); a Pico thin client takes the ten
 * of the `pico` profile, the settings of a board its plane draws for.
 */
export function cloudFrameSettingKeysToSend(
  frame: Partial<FrameType>,
  mode: WorkspaceMode = workspaceMode()
): CloudFrameSettingKey[] {
  if (isPicoCloudFrame(frame, mode)) {
    return picoCloudFrameSettingKeysForVersion(frame.frameos_version)
  }
  return isEsp32CloudFrame(frame, mode)
    ? esp32CloudFrameSettingKeysForVersion(frame.frameos_version)
    : cloudFrameSettingKeysForVersion(frame.frameos_version)
}

/**
 * Push the declarative settings subset. Returns false when nothing in the
 * form maps onto a cloud setting — the caller should then not report success
 * for a request it never made.
 */
export async function pushCloudFrameSettings(frameId: FrameId, frame: Partial<FrameType>): Promise<boolean> {
  const keys = cloudFrameSettingKeysToSend(frame)
  const settings = cloudFrameSettingsPayload(frame, keys, { dither: cloudFrameSupportsDither(frame.frameos_version) })
  if (Object.keys(settings).length === 0) {
    return false
  }
  const response = await apiFetch(`/api/frames/${frameId}/settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings }),
  })
  if (!response.ok) {
    // A body of `null` parses: it is no detail either.
    const detail = ((await response.json().catch(() => null)) ?? {}) as {
      error?: string
      min_frameos_version?: string
      max_cloud_rendered_frames?: number
    }
    if (detail.error === 'cloud_rendered_frame_quota_exceeded') {
      // "Render scenes: On FrameOS Cloud" (docs/server-rendering.md) takes
      // one of the plan's cloud-rendered frames.
      const max = detail.max_cloud_rendered_frames ?? 0
      throw new Error(
        max > 0
          ? `Your plan renders ${max} frame${
              max === 1 ? '' : 's'
            } on FrameOS Cloud, and all of them are in use. Free one up or move to a larger plan.`
          : 'Your plan has no frames rendered on FrameOS Cloud. A paid plan includes them.'
      )
    }
    if (detail.error === 'settings_need_newer_firmware') {
      throw new Error(
        `Some of these settings need FrameOS ${
          detail.min_frameos_version ?? extendedCloudFrameSettingsMinVersion
        } or newer on the frame — update it first`
      )
    }
    if (detail.error === 'settings_too_large_for_device') {
      // A Pico reads one settings push into a few KB (the cloud's
      // frameSettingsRefusal): in practice a very long button map.
      throw new Error(
        'These settings are more than this board can take in one go. Shorten the button actions, or save them in smaller steps.'
      )
    }
    throw new Error(
      detail.error ? `Failed to save the frame settings (${detail.error})` : 'Failed to save the frame settings'
    )
  }
  return true
}

/**
 * The owner's switches for what the voice chat may do on this frame
 * (docs/voice-chat.md "What the voice chat may do"). Its own route, like the
 * schedule: plane-side policy the voice route reads at the next spoken
 * sentence, so nothing is queued to the device. The whole set is sent; the
 * route answers it with the defaults filled in.
 */
export async function pushCloudFrameVoicePermissions(frameId: FrameId, permissions: VoicePermissions): Promise<void> {
  const response = await apiFetch(`/api/frames/${frameId}/voice/permissions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(permissions),
  })
  await assertOk(response, 'Failed to save what the voice chat may do on this frame')
}

/**
 * The owner's per-frame switch for service-settings delivery: whether this
 * frame's link holds `settings:services`, i.e. whether the device may pull the
 * account's Unsplash/OpenAI/… keys (cloud/docs/cloud-frames.md, "Service
 * settings"). Turning it off REMOVES the scope, so the device's next pull is a
 * 403 and it drops every cloud-owned key it holds.
 */
export async function setCloudFrameServiceSettingsEnabled(frameId: FrameId, enabled: boolean): Promise<void> {
  const response = await apiFetch(`/api/frames/${frameId}/service-settings/enabled`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  })
  await assertOk(response, `Failed to ${enabled ? 'enable' : 'disable'} service settings for this frame`)
}

/**
 * The owner's per-frame switch for telemetry: whether this frame's link holds
 * `telemetry:logs` + `telemetry:metrics`, i.e. whether the device ships its
 * logs and metrics to the cloud. Scopes are pinned per connection, so the
 * cloud restarts the frame's runtime to apply the change either way.
 */
export async function setCloudFrameTelemetryEnabled(frameId: FrameId, enabled: boolean): Promise<void> {
  const response = await apiFetch(`/api/frames/${frameId}/telemetry/enabled`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  })
  await assertOk(response, `Failed to ${enabled ? 'enable' : 'disable'} log shipping for this frame`)
}

/**
 * Push the Schedule panel's edits. Schedule is its own verb (`set_schedule`),
 * not a settings key: POST /api/frames/{id}/schedule persists the full
 * schedule server-side (disabled events included, so the panel round-trips)
 * and enqueues a durable, TTL-less set_schedule with the events the device
 * should actually fire.
 */
export async function pushCloudFrameSchedule(frameId: FrameId, schedule: FrameSchedule): Promise<void> {
  const response = await apiFetch(`/api/frames/${frameId}/schedule`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      schedule,
      // Schedules match in frame-local wall-clock time, but the smallest
      // devices carry no tz database — ship the browser's current UTC offset
      // alongside (getTimezoneOffset is minutes *behind* UTC, so negate).
      utcOffsetMinutes: -new Date().getTimezoneOffset(),
    }),
  })
  await assertOk(response, 'Failed to save the frame schedule')
}

// ---------------------------------------------------------------------------
// Cloud deploy: the ad-hoc scene push.
//
// The cloud has no POST /api/frames/{id}/deploy — its deploy primitive for
// the workspace's edited (frameForm) scenes is the event shim
// POST /api/frames/{id}/event/uploadScenes, which turns {scenes, sceneId?,
// state?} into a checksummed, durable set_scenes command
// (cloud/apps/auth-web/app/api/frames/[frameId]/event/[eventName]/route.ts).
// A push deliberately does NOT touch store-scene assignments: the workspace
// showing "out of sync" afterwards is the truth about an ad-hoc scene set.

/** Mirrors the shim's maxScenesPerUpload / maxScenesPayloadBytes limits. */
export const cloudSceneUploadLimit = 20
const cloudSceneUploadPayloadLimitMb = 3

/**
 * Which scene a deploy push should activate: the frame's currently active
 * scene, so deploying updated content never yanks the display to another
 * scene (an older runtime's legacy id included: publicSceneId).
 * Activating an id that is not in the pushed set would strand the frame, so
 * fall back to "let the runtime pick" (payload sceneId or first) instead.
 */
export function cloudDeployActiveSceneId(
  activeSceneId: string | null | undefined,
  scenes: readonly { id?: string }[]
): string | undefined {
  if (!activeSceneId) {
    return undefined
  }
  const sceneId = publicSceneId(activeSceneId)
  return sceneId && scenes.some((scene) => scene.id === sceneId) ? sceneId : undefined
}

/** The shim's 4xx error codes, translated for the deploy task toast. */
export function cloudSceneDeployErrorMessage(code: string | null | undefined, status: number): string {
  switch (code) {
    case 'scenes_payload_too_large':
      return `These scenes are too large to push to a cloud frame (${cloudSceneUploadPayloadLimitMb} MB limit)`
    case 'invalid_scenes':
      return `A push sends between 1 and ${cloudSceneUploadLimit} scenes`
    case 'frame_not_active':
      return 'This frame is still pending — confirm it on its dashboard before pushing to it'
    case 'scene_not_assigned':
      return 'This scene is no longer on the frame'
    case 'invalid_scene':
    case 'scene_private':
    case 'scene_pulled':
      return 'This scene is no longer available in the store'
    case 'scene_version_missing':
      return 'The store has no published version of this scene to update to'
    case 'frame_update_required':
      return 'This scene needs a newer FrameOS than the frame runs. Update FrameOS on the frame first'
    case 'too_many_scenes':
      return `A frame can have up to ${CLOUD_FRAME_MAX_SCENES} scenes. Remove one first`
    case 'frame_has_own_scenes':
      return "This frame has scenes of its own that FrameOS Cloud does not hold, and this would remove them. Import them on the frame's page first"
    case 'guest_needs_newer_frameos':
      return 'This frame is shared with you, and its FrameOS is too old for you to put a scene on it. Update FrameOS on it first, or ask its owner to add the scene'
    case 'guest_not_allowed':
      return 'This frame is shared with you, and this is for its owner to do'
    default:
      return code ? `Failed to push the scenes (${code})` : `Failed to push the scenes (HTTP ${status})`
  }
}

/**
 * The store scenes assigned to a cloud-managed frame, in position order
 * (GET /api/frames/{frameId}/scenes). These are STORE scene ids — the runtime
 * scene JSON lives at /api/store/scenes/{scene_id}/scenes.json.
 */
export async function listCloudFrameScenes(frameId: FrameId): Promise<CloudFrameSceneRow[]> {
  return (await getCloudFrameSceneListing(frameId)).scenes
}

/**
 * The same GET, with `device_scenes`: what the frame was running on its own
 * when it joined the cloud (null when it reported nothing) — the import
 * banner's input. See utils/cloudDeviceScenes.ts.
 */
export async function getCloudFrameSceneListing(
  frameId: FrameId
): Promise<{ scenes: CloudFrameSceneRow[]; deviceScenes: CloudDeviceScenes | null; ownSceneCount: number }> {
  const response = await apiFetch(`/api/frames/${frameId}/scenes`)
  await assertOk(response, 'Failed to load the frame scene list')
  const data = (await response.json()) as {
    scenes?: CloudFrameSceneRow[]
    device_scenes?: CloudDeviceScenes | null
    own_scene_count?: number
  }
  return {
    scenes: data.scenes ?? [],
    deviceScenes: data.device_scenes ?? null,
    ownSceneCount: data.own_scene_count ?? 0,
  }
}

/** The owner was asked and kept the frame's own scenes: nothing was pushed. */
export class OwnScenesKeptError extends Error {}

/**
 * Every POST that sends a frame its scene list. One that would remove scenes
 * the frame holds and the cloud does not comes back refused
 * (`frame_has_own_scenes`): the owner is asked, and only their yes sends it
 * again with `replace_own_scenes`.
 */
async function postFrameScenes(frameId: FrameId, path: string, body: Record<string, unknown>): Promise<Response> {
  const post = (payload: Record<string, unknown>): Promise<Response> =>
    apiFetch(`/api/frames/${frameId}/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
  const response = await post(body)
  if (response.status !== 409) {
    return response
  }
  const refusal = (await response
    .clone()
    .json()
    .catch(() => ({}))) as OwnScenesRefusal & { error?: string }
  if (refusal.error !== 'frame_has_own_scenes') {
    return response
  }
  if (!(await confirmDialog({ ...ownScenesQuestion(refusal), danger: true }))) {
    throw new OwnScenesKeptError(ownScenesKept(refusal))
  }
  return post({ ...body, replace_own_scenes: true })
}

/**
 * Import the frame's own scenes into the account, or drop the frame's report
 * (POST /api/frames/{id}/device-scenes). Importing mints private drafts —
 * reusing the ones the account already has — adds them to the frame and
 * pushes the set with the scene on screen kept. When not all of them fit, the
 * owner is asked before any leave the frame.
 */
export async function importCloudFrameDeviceScenes(frameId: FrameId): Promise<CloudDeviceScenesImportResult> {
  const response = await postFrameScenes(frameId, 'device-scenes', { action: 'import' })
  await assertOk(response, 'Failed to import the scenes from this frame')
  return (await response.json()) as CloudDeviceScenesImportResult
}

export async function dismissCloudFrameDeviceScenes(frameId: FrameId): Promise<void> {
  const response = await apiFetch(`/api/frames/${frameId}/device-scenes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'dismiss' }),
  })
  await assertOk(response, 'Failed to dismiss the scenes from this frame')
}

/**
 * Replace a cloud frame's assignment list outright and push it to the device
 * (POST /api/frames/{id}/scenes enqueues the checksummed set_scenes). Pass
 * `activeSceneId` (a RUNTIME scene id) to keep the current scene on screen —
 * the device otherwise activates the first scene of the payload. `state`:
 * public field values that scene opens with, in the same push.
 */
export async function setCloudFrameScenes(
  frameId: FrameId,
  scenes: readonly CloudSceneAssignmentInput[],
  activeSceneId?: string,
  state?: Record<string, any>
): Promise<void> {
  const response = await postFrameScenes(frameId, 'scenes', {
    scenes: scenes.map(cloudSceneAssignmentEntry),
    ...(activeSceneId ? { scene_id: activeSceneId } : {}),
    ...(activeSceneId && state && Object.keys(state).length ? { state } : {}),
  })
  await assertOk(response, 'Failed to update the frame scene list')
}

/**
 * One entry of POST /api/frames/{id}/scenes. `settings_groups` is the
 * owner's GRANT of the account's service keys to this scene on this frame
 * (cloud/docs/cloud-frames.md, "Service settings"): the server stores it
 * narrowed to what the scene declares. Omitted keeps an assigned scene's
 * current grant and gives a newly added scene none — so every caller that
 * adds a scene the owner picked passes the declared groups here.
 */
export interface CloudSceneAssignmentInput {
  scene_id: string
  scene_version?: number | null
  settings_groups?: string[] | undefined
  /**
   * The owner's button maps for this install, by RUNTIME scene id
   * (docs/events.md "Event map"). Omitted keeps the assignment's; null
   * clears them. The workspace save posts the current maps every time.
   */
  event_maps?: Record<string, EventMapRule[]> | null | undefined
  /** The layout each runtime scene wears (docs/scene-layouts.md), the same way: omitted keeps, null clears. */
  layouts?: Record<string, SceneLayoutRef> | null | undefined
  /**
   * Move this UNPINNED scene to the store's newest version on this push.
   * Without it a scene the frame already has is pushed again at the version
   * the frame holds: replacing the list never updates a scene as a side
   * effect ("Update" on one scene used to update all of them).
   */
  latest?: boolean | undefined
  /** With `latest`, the version this save just made: sent, or the push is refused, never an older one instead. */
  saved_version?: number | undefined
}

function cloudSceneAssignmentEntry(scene: CloudSceneAssignmentInput): Record<string, unknown> {
  return {
    scene_id: scene.scene_id,
    ...(scene.scene_version ? { scene_version: scene.scene_version } : {}),
    ...(scene.latest ? { latest: true } : {}),
    ...(scene.saved_version ? { saved_version: scene.saved_version } : {}),
    ...(scene.settings_groups ? { settings_groups: scene.settings_groups } : {}),
    ...(scene.event_maps !== undefined ? { event_maps: scene.event_maps } : {}),
    ...(scene.layouts !== undefined ? { layouts: scene.layouts } : {}),
  }
}

/**
 * Install a store scene on a cloud frame: POST /api/frames/{id}/scenes/add,
 * which merges it into the frame's assignments on the server (no
 * read-modify-write here) and pushes the set. Installing is asking for the
 * newest version, also on a re-install; `sceneVersion` pins one instead.
 * `settingsGroups` is the grant (the service keys its apps declare, as the
 * owner saw them choosing it); `layouts` the layout each of its runtime scenes
 * wears; `activate` shows it in the same push ("Install & activate").
 */
export async function addCloudFrameStoreScene(
  frameId: FrameId,
  sceneId: string,
  options: {
    sceneVersion?: number | null
    settingsGroups?: readonly string[]
    layouts?: Record<string, SceneLayoutRef>
    activate?: boolean
  } = {}
): Promise<{ alreadyAssigned: boolean }> {
  const response = await postFrameScenes(frameId, 'scenes/add', {
    scene_id: sceneId,
    ...(options.sceneVersion ? { scene_version: options.sceneVersion } : {}),
    ...(options.settingsGroups ? { settings_groups: [...options.settingsGroups] } : {}),
    ...(options.layouts && Object.keys(options.layouts).length > 0 ? { layouts: options.layouts } : {}),
    ...(options.activate ? { activate: true } : {}),
  })
  if (!response.ok) {
    const detail = (await response.json().catch(() => ({}))) as { error?: string; detail?: string }
    throw new Error(detail.detail || cloudSceneDeployErrorMessage(detail.error, response.status))
  }
  const body = (await response.json().catch(() => ({}))) as { already_assigned?: boolean }
  return { alreadyAssigned: body.already_assigned === true }
}

/**
 * Push the frame's assigned scene list again as it stands — every row at the
 * version the frame holds, with its grant. What takes a preview (the editor's
 * "Preview on frame", the voice chat's picture; `scene_preview` on the frame)
 * off the device: a set_scenes of the assigned list is then the newest push.
 * `activeSceneId` (a RUNTIME scene id) picks the scene to show.
 */
export async function pushCloudFrameSceneList(frameId: FrameId, activeSceneId?: string): Promise<void> {
  const existing = await listCloudFrameScenes(frameId)
  await setCloudFrameScenes(
    frameId,
    existing.map((scene) => ({
      scene_id: scene.scene_id,
      scene_version: scene.scene_version ?? null,
      settings_groups: scene.granted_settings_groups,
    })),
    activeSceneId
  )
}

/**
 * Allow one assigned scene the given service-key groups on a cloud frame
 * (the scene drawer's "Allow" for a scene that asks for a key it was never
 * granted). Read-modify-write like the install: every other row keeps its
 * pin, the version the frame holds and its grant; this scene's grant becomes
 * `groups`, which the server narrows to what the scene declares.
 * `activeSceneId` (a RUNTIME scene id) keeps the current scene on screen.
 */
export async function grantCloudFrameSceneSettingsGroups(
  frameId: FrameId,
  storeSceneId: string,
  groups: readonly string[],
  activeSceneId?: string
): Promise<void> {
  const existing = await listCloudFrameScenes(frameId)
  if (!existing.some((scene) => scene.scene_id === storeSceneId)) {
    throw new Error('This scene is no longer on the frame')
  }
  await setCloudFrameScenes(
    frameId,
    existing.map((scene) => ({
      scene_id: scene.scene_id,
      scene_version: scene.scene_version ?? null,
      settings_groups: scene.scene_id === storeSceneId ? [...groups] : scene.granted_settings_groups,
    })),
    activeSceneId
  )
}

/** POST /api/frames/{frameId}/scenes/update. */
export interface CloudSceneUpdateResult {
  /** False: the frame had already been sent the newest version; nothing was pushed. */
  updated: boolean
  /** The version the frame is on after the call (the first scene's, when several were named). */
  sceneVersion: number | null
  /** Store scene id → the version the frame is on after the call. */
  sceneVersions: Record<string, number>
  /** Whether the device is online to take the push now (battery frames take it on their next wake). */
  connected: boolean
}

/**
 * "Update to latest" for the named store scenes on a cloud frame — one, or
 * several for "Update all scenes" — in ONE push: the server moves those
 * assignments to the newest published version (a pinned one is re-pinned
 * there) and pushes. Every other scene stays at the version the frame holds,
 * and the order and the service-key grants stay as they are. `activeSceneId`
 * is the RUNTIME scene the push should leave on screen.
 */
export async function updateCloudFrameStoreScene(
  frameId: FrameId,
  storeSceneId: string | readonly string[],
  activeSceneId?: string | null
): Promise<CloudSceneUpdateResult> {
  const response = await apiFetch(`/api/frames/${frameId}/scenes/update`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...(typeof storeSceneId === 'string' ? { scene_id: storeSceneId } : { scene_ids: storeSceneId }),
      ...(activeSceneId ? { active_scene_id: activeSceneId } : {}),
    }),
  })
  if (!response.ok) {
    const detail = (await response.json().catch(() => ({}))) as { error?: string; detail?: string }
    throw new Error(
      typeof detail.detail === 'string' && detail.detail
        ? detail.detail
        : cloudSceneDeployErrorMessage(detail.error, response.status)
    )
  }
  const result = (await response.json().catch(() => ({}))) as {
    status?: string
    scene_version?: number | null
    scenes?: { scene_id?: string; scene_version?: number | null }[]
    connected?: boolean
  }
  const sceneVersions: Record<string, number> = {}
  for (const scene of result.scenes ?? []) {
    if (scene.scene_id && scene.scene_version) {
      sceneVersions[scene.scene_id] = scene.scene_version
    }
  }
  if (typeof storeSceneId === 'string' && result.scene_version && !sceneVersions[storeSceneId]) {
    sceneVersions[storeSceneId] = result.scene_version
  }
  return {
    updated: result.status !== 'up_to_date',
    sceneVersion: result.scene_version ?? null,
    sceneVersions,
    connected: result.connected !== false,
  }
}

/**
 * The scenes.json body of a store scene — the exact payload the device
 * receives over set_scenes, carrying the runtime scene ids. Null when the
 * scene is unreadable (pulled, network) so callers can leave it untouched.
 */
export async function fetchStoreSceneScenesJson(
  storeSceneId: string,
  /** A specific version; omitted = the newest published one. */
  version?: number | null
): Promise<FrameScene[] | null> {
  try {
    // `app=1`: a scene that is one app as it is written (docs/scene-apps.md).
    const query = version ? `?app=1&version=${version}` : '?app=1'
    const response = await apiFetch(`/api/store/scenes/${storeSceneId}/scenes.json${query}`)
    if (!response.ok) {
      return null
    }
    const json = await response.json()
    return Array.isArray(json) && json.length > 0 ? (json as FrameScene[]) : null
  } catch {
    return null
  }
}

/**
 * Create a NEW private cloud scene from raw scenes JSON
 * (POST /api/account/scenes — cloud only). Returns the store scene id.
 */
export async function createCloudAccountScene(
  name: string,
  scenes: readonly Partial<FrameScene>[],
  description?: string,
  /**
   * Take the new scene's preview from this frame's snapshot cache — the
   * cover an uploaded zip left there, or the device's own render. Resolved
   * server-side; the image never travels through the browser. Best effort:
   * a frame with nothing cached simply yields a scene without a preview.
   */
  previewFromFrame?: { frameId: FrameId; sceneId: string }
): Promise<string> {
  const response = await apiFetch(`/api/account/scenes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name,
      // Saved the way every save leaves a scene: each JS app's permissions
      // filled from its code (utils/sceneAccess.ts).
      scenes: withScenesAppPermissions(scenes),
      ...(description ? { description } : {}),
      ...(previewFromFrame
        ? { preview_from_frame: { frame_id: String(previewFromFrame.frameId), scene_id: previewFromFrame.sceneId } }
        : {}),
    }),
  })
  await assertOk(response, `Failed to save "${name}" to your cloud scenes`)
  const data = (await response.json()) as { scene?: { id?: string } }
  if (!data.scene?.id) {
    throw new Error(`Failed to save "${name}" to your cloud scenes (no scene id returned)`)
  }
  return data.scene.id
}

/**
 * Replace a private cloud scene's contents with new scenes JSON, publishing a
 * new immutable version (POST /api/account/scenes/{id}/content). Returns the
 * new version number when the server reports one.
 */
export async function updateCloudAccountSceneContent(
  storeSceneId: string,
  scenes: readonly Partial<FrameScene>[]
): Promise<number | undefined> {
  const response = await apiFetch(`/api/account/scenes/${storeSceneId}/content`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scenes: withScenesAppPermissions(scenes) }),
  })
  await assertOk(response, 'Failed to save the scene changes to your cloud scenes')
  const data = (await response.json()) as { scene?: { version?: number } }
  return typeof data.scene?.version === 'number' ? data.scene.version : undefined
}
