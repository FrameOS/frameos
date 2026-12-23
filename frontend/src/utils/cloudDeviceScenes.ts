// The scenes a frame was ALREADY running when it joined the cloud
// (docs/cloud-frames.md, `scenes_get`). The cloud models a frame's scenes as
// store-scene assignments, so a frame that ran standalone first would list
// none while it keeps rendering its own. The hub asks such a frame what it
// holds; the workspace offers to import the answer (the banner in
// FrameDashboardSurface), and the cloud mints private drafts, assigns them and
// pushes them back — after which it is an ordinary cloud frame.
//
// Import-free on purpose: the cloud app's node test suite exercises these
// helpers directly.

/** `device_scenes` of GET /api/frames/{frameId}/scenes — names only, never a scene body. */
export interface CloudDeviceScenes {
  /** ready: waiting for the owner · importing · imported · dismissed */
  status: string
  scene_count: number
  scenes: { id: string; name: string }[]
  /** Compiled scenes the frame counted and could not send. */
  skipped_compiled: number
  received_at?: string
  /** The last import's outcome, when there was one (a `partial` import leaves the report `ready`). */
  result?: CloudDeviceScenesImportResult | null
}

export interface CloudDeviceSceneOutcome {
  device_scene_id: string
  name: string
  scene_id: string
  version: number
  assigned: boolean
  not_assigned_reason?: string
  /** Service-key groups the scene declares. An import grants NONE of them — what a scene declares is the device's say. */
  needs_settings_groups?: string[]
}

/** POST /api/frames/{frameId}/device-scenes. */
export interface CloudDeviceScenesImportResult {
  status: 'imported' | 'partial'
  assigned: number
  imported: CloudDeviceSceneOutcome[]
  reused: CloudDeviceSceneOutcome[]
  skipped: { device_scene_id: string; name: string; reason: string }[]
  skipped_compiled: number
  command_id?: string | null
  connected?: boolean
}

/** Whether the workspace should offer the import for this report. */
export function deviceScenesImportable(deviceScenes: CloudDeviceScenes | null | undefined): boolean {
  return !!deviceScenes && deviceScenes.status === 'ready' && deviceScenes.scene_count > 0
}

function quoted(names: string[], limit = 3): string {
  const shown = names.slice(0, limit).map((name) => `“${name}”`)
  const rest = names.length - shown.length
  return rest > 0 ? `${shown.join(', ')} and ${rest} more` : shown.join(shown.length === 2 ? ' and ' : ', ')
}

/** "This frame is running 3 scenes of its own: “Clock”, “Photos” and 1 more." */
export function deviceScenesOffer(deviceScenes: CloudDeviceScenes): string {
  const count = deviceScenes.scene_count
  const names = deviceScenes.scenes.map((scene) => scene.name)
  const listed = names.length > 0 ? `: ${quoted(names)}` : ''
  return `This frame is running ${count === 1 ? 'a scene' : `${count} scenes`} of its own${listed}.`
}

/** Mirrors maxScenesPerFrame (cloud/apps/auth-web/src/lib/frame-scenes.ts). */
export const CLOUD_FRAME_MAX_SCENES = 250

/** What the offer says happens to the scenes. */
export function deviceScenesOfferDetail(deviceScenes: CloudDeviceScenes): string {
  const sentBack =
    deviceScenes.scene_count > CLOUD_FRAME_MAX_SCENES
      ? `A frame can have ${CLOUD_FRAME_MAX_SCENES} scenes here, so you are asked before any leave the frame.`
      : 'They are sent back to the frame, and the scene on its screen stays on.'
  return `Import them to see, edit and schedule them here. They become private scenes in your account. ${sentBack} None of your service keys are shared with it.`
}

/** The refusal of a push that would remove scenes the cloud does not hold (409 frame_has_own_scenes). */
export interface OwnScenesRefusal {
  /** How many would leave the frame. */
  count: number
  /** An import's: how many go onto the frame, are in the account now, and could not be saved. */
  fits?: number
  /** The most scenes this frame can have. */
  max?: number
  saved?: number
  unsaved?: number
}

function sceneCount(count: number): string {
  return count === 1 ? '1 scene' : `${count} scenes`
}

/** What the owner is asked before such a push goes. */
export function ownScenesQuestion(refusal: OwnScenesRefusal): {
  title: string
  message: string
  confirmLabel: string
  cancelLabel: string
} {
  const { count, fits, max, saved, unsaved } = refusal
  const labels = { cancelLabel: 'Keep them', confirmLabel: `Remove ${sceneCount(count)}` }
  if (fits === undefined) {
    return {
      ...labels,
      title: "Remove the frame's own scenes?",
      message:
        `This frame has ${sceneCount(count)} of its own that FrameOS Cloud does not hold. Going on removes ${
          count === 1 ? 'it' : 'them'
        } from the frame, and there is no copy here to bring back.\n\n` +
        `To keep ${count === 1 ? 'it' : 'them'}, import the frame's scenes on its page first.`,
    }
  }
  return {
    ...labels,
    title: 'Some of them would leave the frame',
    message:
      `${sceneCount(saved ?? 0)} ${saved === 1 ? 'is' : 'are'} saved in your account now. ` +
      `${fits} would stay on the frame, the one on its screen among them, and ${count} would be removed from it.` +
      (max !== undefined && (saved ?? 0) > fits ? ` This frame can have ${max} scenes here.` : '') +
      (unsaved
        ? `\n\n${sceneCount(unsaved)} could not be saved. ${
            unsaved === 1 ? 'It has' : 'They have'
          } no copy in your account and would be lost. Keep them on the frame to import the rest later.`
        : ''),
  }
}

/** Said when the owner kept them. */
export function ownScenesKept(refusal: OwnScenesRefusal): string {
  return refusal.saved === undefined
    ? 'Nothing was changed: the frame keeps its own scenes.'
    : `${sceneCount(refusal.saved)} ${
        refusal.saved === 1 ? 'is' : 'are'
      } saved in your account. The frame keeps all of its own.`
}

/** In place of "no scenes yet", for a frame whose own scenes are not in the cloud. */
export function ownScenesHint(count: number, deviceScenes: CloudDeviceScenes | null | undefined): string {
  const has = `This frame has ${sceneCount(count)} of its own. FrameOS Cloud does not hold ${
    count === 1 ? 'it' : 'them'
  }, so ${count === 1 ? 'it is' : 'they are'} not listed here. Nothing is removed from the frame without asking you.`
  // Reported already (the banner above has the offer), or turned down.
  if (deviceScenes) {
    return has
  }
  return `${has} You can import ${
    count === 1 ? 'it' : 'them'
  } here once the frame has sent a copy, which can need the newest FrameOS on the frame.`
}

/** Why a scene was left out, in the owner's words. Unknown codes are shown as they are. */
export function deviceSceneSkipReason(reason: string): string {
  switch (reason) {
    case 'scene_requires_compilation':
      return 'it carries Nim, which FrameOS no longer runs — convert it with the Nim converter first'
    case 'daily_scene_limit_exceeded':
      return "today's limit for new scenes is reached — import the rest tomorrow"
    case 'scene_quota_exceeded':
      return 'your account is at its scene limit'
    case 'storage_quota_exceeded':
      return 'your account is out of private scene storage'
    case 'moderation_unavailable':
      return 'the content check is unavailable right now — try again in a minute'
    case 'content_rejected':
      return 'its name or description was refused by the content check'
    case 'scene_too_large':
      return 'it is too large for the scene store'
    case 'scene_not_allowed':
      return 'it runs shell commands, which a cloud frame never receives — it is saved as a draft only'
    case 'frame_full':
      return 'the frame has as many scenes as it can, so it is saved as a draft only'
    default:
      return reason.replace(/_/g, ' ')
  }
}

function byReason(scenes: readonly { name: string; reason: string }[]): Map<string, string[]> {
  const names = new Map<string, string[]>()
  for (const { name, reason } of scenes) {
    names.set(reason, [...(names.get(reason) ?? []), name])
  }
  return names
}

/**
 * What an import did, as the lines the banner shows afterwards. The first
 * line is always the headline; the rest name what did not make it and why.
 */
export function deviceScenesImportSummary(result: CloudDeviceScenesImportResult): string[] {
  const lines: string[] = []
  const landed = result.imported.length + result.reused.length
  if (landed === 0) {
    lines.push('No scenes could be imported.')
  } else {
    const parts: string[] = []
    if (result.imported.length > 0) {
      parts.push(`${result.imported.length} imported as private drafts`)
    }
    if (result.reused.length > 0) {
      parts.push(`${result.reused.length} already in your scenes`)
    }
    const where =
      result.assigned === 0
        ? ''
        : result.connected === false
          ? ' The frame takes them over when it next connects.'
          : ' The frame is taking them over now.'
    lines.push(`${parts.join(', ')}.${where}`)
  }
  const notOnFrame = [...result.imported, ...result.reused].flatMap((scene) =>
    !scene.assigned && scene.not_assigned_reason ? [{ name: scene.name, reason: scene.not_assigned_reason }] : []
  )
  for (const [reason, names] of byReason(notOnFrame)) {
    if (reason === 'frame_full' && names.length > 3) {
      lines.push(
        `${names.length} scenes are not on the frame, which has as many as it can. They are saved in your account.`
      )
      continue
    }
    for (const name of names) {
      lines.push(`“${name}” is not on the frame: ${deviceSceneSkipReason(reason)}.`)
    }
  }
  const needsKeys = [...result.imported, ...result.reused].filter(
    (scene) => scene.assigned && (scene.needs_settings_groups?.length ?? 0) > 0
  )
  if (needsKeys.length > 0) {
    const groups = [...new Set(needsKeys.flatMap((scene) => scene.needs_settings_groups ?? []))].sort()
    lines.push(
      `${quoted(needsKeys.map((scene) => scene.name))} ${needsKeys.length === 1 ? 'uses' : 'use'} your ${groups.join(
        ', '
      )} ${
        groups.length === 1 ? 'key' : 'keys'
      }. Importing shares no keys with a frame: allow them per scene in the frame's settings, under Service settings.`
    )
  }
  for (const [reason, names] of byReason(result.skipped)) {
    if (names.length > 3) {
      lines.push(`${quoted(names)} were left out: ${deviceSceneSkipReason(reason).replace(/^it is /, 'they are ')}.`)
      continue
    }
    for (const name of names) {
      lines.push(`“${name}” was left out: ${deviceSceneSkipReason(reason)}.`)
    }
  }
  if (result.skipped_compiled > 0) {
    lines.push(
      `${
        result.skipped_compiled === 1 ? 'One compiled scene' : `${result.skipped_compiled} compiled scenes`
      } stayed on the frame: compiled scenes were removed in FrameOS 2026.12.0. Convert them with the Nim converter first.`
    )
  }
  return lines
}
