import { MakeLogicType, actions, afterMount, connect, kea, listeners, path, reducers, selectors } from 'kea'
import { framesModel } from '../../models/framesModel'
import { longRunningTasksModel, reportTaskOutcome } from '../../models/longRunningTasksModel'
import type { LongRunningTask } from '../../models/longRunningTasksModel'
import { publishedReleaseModel } from '../../models/publishedReleaseModel'
import { repositoriesModel } from '../../models/repositoriesModel'
import {
  frameDeployProgressIsRunning,
  frameFirmwareUpdateIsRunning,
  frameStatusWithSpinner,
  frameUpgradeIsQueued,
} from '../../decorators/frame'
import type { FrameId, FrameScene, FrameType, RepositoryType, TemplateType } from '../../types'
import { apiFetch } from '../../utils/apiFetch'
import { isCloudMode } from '../../utils/cloudMode'
import { fetchStoreSceneScenesJson } from '../../utils/cloudFrameApi'
import { describeGainedAccess, sceneAccessChanges } from '../../utils/sceneAccess'
import type { SceneUpdatePatch } from '../../utils/sceneTemplateUpdate'
import { deviceUpgradeInFlight, frameLogic, pendingFrameosUpgrade, sanitizeScene } from '../frame/frameLogic'
import { cloudDriveLogic } from '../frame/panels/Templates/cloudDriveLogic'
import {
  type PendingSceneUpdate,
  backendPendingSceneUpdates,
  backendSceneUpdateVersions,
  cloudPendingSceneUpdates,
  loadBackendSceneUpdate,
  sceneUpdateRepositories,
  updateCloudScenes,
} from '../frame/panels/Scenes/sceneUpdatesLogic'
import { embeddedOtaSupported, frameAdminLoginIsOnlyAccess } from '../frame/frameDeployUtils'
import { EMBEDDED_VIRTUAL } from '../../devices'
import { workspaceLogic } from './workspaceLogic'
import {
  frameMenuActionDisabledReason,
  frameMenuActionIsAllowed,
  isAndroidFrame,
  isEsp32CloudFrame,
  workspaceMode,
} from './workspaceSurfaces'
import { upgradeStopsBetween, type UpgradeStop } from '../../utils/upgradeStops'

/**
 * How one frame is asked to update itself — the verb behind the single-frame
 * "Update" affordance on each control plane, so "Update all" does per frame
 * exactly what its own drawer would:
 * - `cloudNotify`: every cloud-managed frame, Pi or esp32, gets the durable
 *   notify_update_available nudge (framesModel.updateFrameFirmware).
 * - `embeddedOta`: a backend esp32 board with two app slots pulls the signed
 *   release through the backend's relay (framesModel.applyEmbeddedFirmwareOta).
 * - `deviceUpgrade`: a Buildroot card the backend only reaches through its
 *   admin login runs frameos/upgrade.nim itself (frameLogic.startDeviceUpgrade).
 * - `fullDeploy`: a Pi the backend has a shell on gets the FrameOS this
 *   backend was built with over SSH (framesModel.deployFrame, the deploy
 *   drawer's "Full deploy"); there is no release upgrade over SSH.
 */
export type FleetUpdateVerb = 'cloudNotify' | 'embeddedOta' | 'deviceUpgrade' | 'fullDeploy'

/** The verb that updates this frame from here, or null when none does (a virtual or Pico frame, a cloud frame listed by a backend). */
export function fleetUpdateVerbForFrame(frame: FrameType): FleetUpdateVerb | null {
  if (isCloudMode()) {
    const mode = workspaceMode()
    return frameMenuActionIsAllowed(mode, 'updateFirmware', frame) &&
      !frameMenuActionDisabledReason(mode, 'updateFirmware', frame)
      ? 'cloudNotify'
      : null
  }
  if (frame.managed_by === 'cloud') {
    return null
  }
  // A new FrameOS is a new APK on the device (docs/android-frame.md).
  if (isAndroidFrame(frame)) {
    return null
  }
  if ((frame.mode ?? 'rpios') === 'embedded') {
    const platform = frame.embedded?.platform ?? ''
    return platform !== EMBEDDED_VIRTUAL && !platform.startsWith('pico') && embeddedOtaSupported(frame)
      ? 'embeddedOta'
      : null
  }
  return frameAdminLoginIsOnlyAccess(frame) ? 'deviceUpgrade' : 'fullDeploy'
}

/** An update this UI already asked for and that has not settled: never ask again on top of it. */
export function fleetUpdateInFlight(frame: FrameType, runningTasks: LongRunningTask[]): boolean {
  // A cloud frame mid-download (the hub folds its ota / cloud:upgrade lines
  // into the row) is updating already: a second nudge would only queue
  // behind the reboot.
  if (
    frameUpgradeIsQueued(frame) ||
    frameFirmwareUpdateIsRunning(frame) ||
    frameDeployProgressIsRunning(frame) ||
    frameStatusWithSpinner.includes(frame.status)
  ) {
    return true
  }
  if (
    runningTasks.some((task) => task.frameId === frame.id && (task.kind === 'deploy' || task.kind === 'embeddedOta'))
  ) {
    return true
  }
  return deviceUpgradeInFlight(frameLogic.findMounted({ frameId: frame.id })?.values.deviceUpgradeStatus)
}

/** The pause between two frames' update requests: one at a time, never a burst at the backend or the hub. */
export const FLEET_UPDATE_STAGGER_MS = 1500

/** How long an admin-only card's scene deploy may take before its upgrade starts anyway. */
export const FLEET_SCENE_DEPLOY_WAIT_MS = 3 * 60 * 1000

// How the catalogs are kept fresh for the backend's scene updates (sceneUpdatesLogic's age).
const CATALOG_MAX_AGE_MS = 15 * 60 * 1000

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * The scene updates "Update all" takes along to a frame it updates, as the
 * frame's own deploy drawer lists them: one per store scene on the cloud
 * (the server's `update_version`, hydrated onto the frame), one per template
 * on a backend (the frame's SAVED scenes against the catalogs).
 */
export function fleetSceneUpdatesForFrame(
  frame: FrameType,
  updateRepositories: RepositoryType[]
): PendingSceneUpdate[] {
  const scenes = frame.scenes ?? []
  if (isCloudMode()) {
    return cloudPendingSceneUpdates(scenes, frame.cloud_scene_sources ?? {})
  }
  return backendPendingSceneUpdates(scenes, backendSceneUpdateVersions(scenes, updateRepositories), updateRepositories)
}

// Generated by kea-typegen. Update if you're an agent, ignore if you're human.
export interface fleetUpdateLogicValues {
  driveRepository: RepositoryType // cloudDriveLogic
  driveTemplates: TemplateType[] // cloudDriveLogic
  runningTasks: LongRunningTask[] // longRunningTasksModel
  latestPublishedRelease: string | null // publishedReleaseModel
  publishedUpgradeStops: UpgradeStop[] // publishedReleaseModel
  repositories: RepositoryType[] // repositoriesModel
  homeActiveFramesList: FrameType[] // workspaceLogic
  framesNeedingUpdate: FrameType[]
  sceneUpdatesByFrame: Record<FrameId, PendingSceneUpdate[]>
  startedFrameIds: Record<FrameId, number>
  updateAllButtonTitle: string
  updateAllSceneCount: number
  updateAllTitle: string
  updateRepositories: RepositoryType[]
  updatingAll: boolean
}

// Generated by kea-typegen. Update if you're an agent, ignore if you're human.
export interface fleetUpdateLogicActions {
  finishUpdateAll: () => {
    value: true
  }
  markFrameUpdateStarted: (frameId: FrameId) => {
    frameId: FrameId
  }
  updateAllFrames: () => {
    value: true
  }
}

// Generated by kea-typegen. Update if you're an agent, ignore if you're human.
export interface fleetUpdateLogicMeta {
  __keaTypeGenInternalSelectorTypes: {
    framesNeedingUpdate: (
      homeActiveFramesList: FrameType[],
      latestPublishedRelease: string | null,
      runningTasks: LongRunningTask[],
      startedFrameIds: Record<FrameId, number>
    ) => FrameType[]
    updateAllTitle: (
      framesNeedingUpdate: FrameType[],
      latestPublishedRelease: string | null,
      publishedUpgradeStops: UpgradeStop[]
    ) => string
    updateRepositories: (
      repositories: RepositoryType[],
      driveRepository: RepositoryType,
      driveTemplates: TemplateType[]
    ) => RepositoryType[]
    sceneUpdatesByFrame: (
      framesNeedingUpdate: FrameType[],
      updateRepositories: RepositoryType[]
    ) => Record<FrameId, PendingSceneUpdate[]>
    updateAllSceneCount: (sceneUpdatesByFrame: Record<FrameId, PendingSceneUpdate[]>) => number
    updateAllButtonTitle: (updateAllTitle: string, updateAllSceneCount: number) => string
  }
}

export type fleetUpdateLogicType = MakeLogicType<fleetUpdateLogicValues, fleetUpdateLogicActions, Record<string, any>> &
  fleetUpdateLogicMeta

/**
 * "Update all" in the frames sidebar: the active frames a FrameOS release
 * behind (pendingFrameosUpgrade; other undeployed changes ride along) that
 * have no update queued or running, updated one after another with a pause
 * in between. One run at a time: a second click while the loop runs is a no-op,
 * and every frame the loop has asked leaves the list until the next fleet
 * refresh shows the request landed (queued) or the frame moved on.
 *
 * Each frame's scenes with a newer version go along (sceneUpdatesByFrame),
 * as its own drawer would take them: but never one whose new version gains a
 * permission (utils/sceneAccess.ts), which stays for the frame's own Update
 * dialog, where the gain is shown. The phone apps' "Update all" updates
 * FrameOS alone for now: they have no port of that permission check.
 */
export const fleetUpdateLogic = kea<fleetUpdateLogicType>([
  path(['src', 'scenes', 'workspace', 'fleetUpdateLogic']),
  connect({
    values: [
      publishedReleaseModel,
      ['latestPublishedRelease', 'publishedUpgradeStops'],
      longRunningTasksModel,
      ['runningTasks'],
      workspaceLogic,
      ['homeActiveFramesList'],
      repositoriesModel,
      ['repositories'],
      cloudDriveLogic,
      ['driveRepository', 'driveTemplates'],
    ],
  }),
  actions({
    updateAllFrames: true,
    markFrameUpdateStarted: (frameId: FrameId) => ({ frameId }),
    finishUpdateAll: true,
  }),
  reducers({
    updatingAll: [
      false,
      {
        updateAllFrames: () => true,
        finishUpdateAll: () => false,
      },
    ],
    startedFrameIds: [
      {} as Record<FrameId, number>,
      {
        markFrameUpdateStarted: (state, { frameId }) => ({ ...state, [frameId]: Date.now() }),
      },
    ],
  }),
  selectors({
    framesNeedingUpdate: [
      (s) => [s.homeActiveFramesList, s.latestPublishedRelease, s.runningTasks, s.startedFrameIds],
      (
        homeActiveFramesList: fleetUpdateLogicValues['homeActiveFramesList'],
        latestPublishedRelease: fleetUpdateLogicValues['latestPublishedRelease'],
        runningTasks: fleetUpdateLogicValues['runningTasks'],
        startedFrameIds: fleetUpdateLogicValues['startedFrameIds']
      ): FrameType[] =>
        homeActiveFramesList.filter(
          (frame) =>
            !startedFrameIds[frame.id] &&
            !!pendingFrameosUpgrade(frame, latestPublishedRelease) &&
            !!fleetUpdateVerbForFrame(frame) &&
            !fleetUpdateInFlight(frame, runningTasks)
        ),
    ],
    updateAllTitle: [
      (s) => [s.framesNeedingUpdate, s.latestPublishedRelease, s.publishedUpgradeStops],
      (
        framesNeedingUpdate: fleetUpdateLogicValues['framesNeedingUpdate'],
        latestPublishedRelease: fleetUpdateLogicValues['latestPublishedRelease'],
        publishedUpgradeStops: fleetUpdateLogicValues['publishedUpgradeStops']
      ): string => {
        const count = framesNeedingUpdate.length
        const version = framesNeedingUpdate
          .map((frame) => pendingFrameosUpgrade(frame, latestPublishedRelease)?.currentVersion)
          .find((candidate): candidate is string => !!candidate)
        const title = `Update ${count} active ${count === 1 ? 'frame' : 'frames'}${version ? ` to FrameOS ${version}` : ''}`
        // Below a required upgrade stop (docs/upgrade-stops.md) an update
        // installs the stop, not the latest: say so.
        const firstStops = framesNeedingUpdate.flatMap((frame) => {
          const stop = upgradeStopsBetween(
            frame.frameos_version,
            latestPublishedRelease,
            isEsp32CloudFrame(frame) ? 'esp32' : 'linux',
            publishedUpgradeStops
          )[0]
          return stop ? [stop.version] : []
        })
        if (firstStops.length === 0) {
          return title
        }
        const stops = [...new Set(firstStops)]
        const target = stops.length === 1 ? `FrameOS ${stops[0]}` : 'a required release'
        return `${title} (${firstStops.length === count ? 'all' : firstStops.length} to ${target} first)`
      },
    ],
    updateRepositories: [
      (s) => [s.repositories, s.driveRepository, s.driveTemplates],
      (
        repositories: fleetUpdateLogicValues['repositories'],
        driveRepository: fleetUpdateLogicValues['driveRepository'],
        driveTemplates: fleetUpdateLogicValues['driveTemplates']
      ): RepositoryType[] => sceneUpdateRepositories(repositories, driveRepository, driveTemplates),
    ],
    sceneUpdatesByFrame: [
      (s) => [s.framesNeedingUpdate, s.updateRepositories],
      (
        framesNeedingUpdate: fleetUpdateLogicValues['framesNeedingUpdate'],
        updateRepositories: fleetUpdateLogicValues['updateRepositories']
      ): Record<FrameId, PendingSceneUpdate[]> => {
        const byFrame: Record<FrameId, PendingSceneUpdate[]> = {}
        for (const frame of framesNeedingUpdate) {
          const updates = fleetSceneUpdatesForFrame(frame, updateRepositories)
          if (updates.length > 0) {
            byFrame[frame.id] = updates
          }
        }
        return byFrame
      },
    ],
    // The installed scenes those updates replace: what the tiles flag.
    updateAllSceneCount: [
      (s) => [s.sceneUpdatesByFrame],
      (sceneUpdatesByFrame: fleetUpdateLogicValues['sceneUpdatesByFrame']): number =>
        Object.values(sceneUpdatesByFrame)
          .flat()
          .reduce((count, update) => count + update.sceneIds.length, 0),
    ],
    updateAllButtonTitle: [
      (s) => [s.updateAllTitle, s.updateAllSceneCount],
      (updateAllTitle: string, updateAllSceneCount: number): string =>
        updateAllSceneCount > 0
          ? `${updateAllTitle}, and ${updateAllSceneCount} ${updateAllSceneCount === 1 ? 'scene' : 'scenes'} to the latest version`
          : updateAllTitle,
    ],
  }),
  listeners(({ actions, values, cache }) => ({
    updateAllFrames: async () => {
      // The reducer flipped `updatingAll` for the spinner; this flag is what
      // keeps a second click from starting a second loop next to the first.
      if (cache.updatingAll) {
        return
      }
      cache.updatingAll = true
      try {
        const frames = values.framesNeedingUpdate
        // Read now: a frame the loop has asked leaves both lists.
        const sceneUpdatesByFrame = values.sceneUpdatesByFrame
        const updateRepositories = values.updateRepositories
        for (const [index, frame] of frames.entries()) {
          if (index > 0) {
            await sleep(FLEET_UPDATE_STAGGER_MS)
          }
          actions.markFrameUpdateStarted(frame.id)
          try {
            await startFrameUpdate(frame, sceneUpdatesByFrame[frame.id] ?? [], updateRepositories)
          } catch (error) {
            // The per-verb listener already reported the failure as a task
            // toast; the loop moves on to the next frame.
            console.error(`Update all: could not start the update of frame ${frame.id}`, error)
          }
        }
      } finally {
        cache.updatingAll = false
        actions.finishUpdateAll()
      }
    },
  })),
  afterMount(() => {
    // A backend finds scene updates in the catalogs (sceneUpdatesLogic does
    // the same for one frame); the cloud's come with each frame's scene list.
    if (isCloudMode()) {
      return
    }
    repositoriesModel.actions.loadRepositoriesIfStale(CATALOG_MAX_AGE_MS)
    cloudDriveLogic.actions.loadDriveIfStale(CATALOG_MAX_AGE_MS)
  }),
])

/**
 * Ask one frame to update, the way its own drawer would, its scene updates
 * with it, and wait for the requests to be sent. Quietly: the sidebar row
 * draws each frame's progress, so only a failure gets a toast.
 */
async function startFrameUpdate(
  frame: FrameType,
  sceneUpdates: PendingSceneUpdate[],
  updateRepositories: RepositoryType[]
): Promise<void> {
  switch (fleetUpdateVerbForFrame(frame)) {
    case 'cloudNotify':
      // Scenes first, as the frame's own firmware card sends them: the
      // update's reboot redelivers a queued push when the frame reconnects.
      await pushCloudSceneUpdates(frame, sceneUpdates)
      await framesModel.asyncActions.updateFrameFirmware(frame.id, { quiet: true })
      // updateFrameFirmware does not refetch: the row's pending_command_types
      // is what keeps the frame out of the list once startedFrameIds is stale.
      framesModel.actions.loadFrame(frame.id)
      return
    case 'embeddedOta':
      // Saved is enough: the board pulls its scenes by itself, and its first
      // boot on the new release records what it pulled as deployed.
      await saveBackendSceneUpdates(frame, sceneUpdates, updateRepositories)
      await framesModel.asyncActions.applyEmbeddedFirmwareOta(frame.id, { quiet: true })
      return
    case 'deviceUpgrade': {
      // Its admin API is the only way in for scenes, and the upgrade restarts
      // what serves it: the scenes are deployed first and the upgrade waits.
      if (await saveBackendSceneUpdates(frame, sceneUpdates, updateRepositories)) {
        await framesModel.asyncActions.deployFrame(frame.id, true, { quiet: true })
        await deployToSettle(frame.id, FLEET_SCENE_DEPLOY_WAIT_MS)
      }
      // The sidebar row keeps a frameLogic mounted for every listed frame; an
      // extra mount for the call's duration covers a row that is not.
      const logic = frameLogic({ frameId: frame.id })
      const unmount = logic.mount()
      try {
        await logic.asyncActions.startDeviceUpgrade()
      } finally {
        unmount()
      }
      return
    }
    case 'fullDeploy':
      // The full deploy sends the saved scenes along with FrameOS.
      await saveBackendSceneUpdates(frame, sceneUpdates, updateRepositories)
      await framesModel.asyncActions.deployFrame(frame.id, false, { quiet: true })
      return
    case null:
      return
  }
}

/** An update "Update all" leaves for the frame's own dialog, and why. */
interface HeldSceneUpdate {
  update: PendingSceneUpdate
  /** What the new version gains (describeGainedAccess), or null when its content could not be read. */
  gain: string | null
}

/** What a new version gains over the installed scenes it replaces, "" for nothing. */
function gainedAccess(before: readonly FrameScene[], after: readonly FrameScene[]): string {
  return describeGainedAccess(sceneAccessChanges(before, after))
}

/**
 * Say once per frame which updates stay on its tiles, so "Update all" leaving
 * them is not a mystery. Its own kind: a task of a frame's kind replaces the
 * one before it, and the update goes on with a deploy, a scene push or an OTA.
 */
function reportHeldSceneUpdates(frameId: FrameId, held: HeldSceneUpdate[]): void {
  if (held.length === 0) {
    return
  }
  const reasons = held.map(({ update, gain }) =>
    gain ? `"${update.name}" would gain ${gain}` : `"${update.name}" could not be checked`
  )
  reportTaskOutcome('success', {
    frameId,
    kind: 'save',
    title: held.length === 1 ? 'One scene update left for you' : `${held.length} scene updates left for you`,
    detail: `${reasons.join('; ')}. Update ${held.length === 1 ? 'it' : 'them'} from the frame to see what changes.`,
  })
}

/**
 * Cloud: the frame's scene updates in one quiet push ("Update all scenes",
 * POST /api/frames/{id}/scenes/update), but for one whose new version gains
 * a permission, read from the version's own content.
 */
async function pushCloudSceneUpdates(frame: FrameType, sceneUpdates: PendingSceneUpdate[]): Promise<void> {
  if (sceneUpdates.length === 0) {
    return
  }
  const installed = frame.scenes ?? []
  const held: HeldSceneUpdate[] = []
  const take: PendingSceneUpdate[] = []
  for (const update of sceneUpdates) {
    const after = await fetchStoreSceneScenesJson(update.key, Number(update.toVersion))
    const before = installed.filter((scene) => update.sceneIds.includes(scene.id))
    const gain = after ? gainedAccess(before, after) : null
    if (gain === '') {
      take.push(update)
    } else {
      held.push({ update, gain })
    }
  }
  reportHeldSceneUpdates(frame.id, held)
  const scenes = installed.filter((scene) => take.some((update) => update.sceneIds.includes(scene.id)))
  if (scenes.length === 0) {
    return
  }
  // A frame open with unsaved edits keeps its own copy of every scene: the
  // updated ones are replaced there too, or a later save would undo them.
  const mounted = frameLogic.findMounted({ frameId: frame.id })
  const editedFormScenes = mounted?.values.unsavedChanges ? (mounted.values.frameForm.scenes ?? null) : null
  await updateCloudScenes(
    frame.id,
    scenes,
    frame,
    editedFormScenes,
    (formScenes) => mounted?.actions.setFrameFormValues({ scenes: formScenes }),
    { quiet: true }
  )
}

/**
 * Backend: write the frame's scene updates into its SAVED scenes (the
 * template's new content under each copy's id, its field values kept:
 * templateUpdatePatches), but for one whose new version gains a permission.
 * True when something was saved, for the deploy that sends it.
 */
async function saveBackendSceneUpdates(
  frame: FrameType,
  sceneUpdates: PendingSceneUpdate[],
  updateRepositories: RepositoryType[]
): Promise<boolean> {
  if (sceneUpdates.length === 0) {
    return false
  }
  const installed = frame.scenes ?? []
  const held: HeldSceneUpdate[] = []
  const patches = new Map<string, SceneUpdatePatch>()
  for (const update of sceneUpdates) {
    try {
      const loaded = await loadBackendSceneUpdate(installed, update, updateRepositories)
      const gain = gainedAccess(loaded.before, loaded.after)
      if (gain) {
        held.push({ update, gain })
        continue
      }
      loaded.patches.forEach((patch, sceneId) => patches.set(sceneId, patch))
    } catch (error) {
      console.error(error)
      held.push({ update, gain: null })
    }
  }
  if (patches.size === 0) {
    reportHeldSceneUpdates(frame.id, held)
    return false
  }
  const scenes = installed.map((scene) => {
    const patch = patches.get(scene.id)
    return patch ? sanitizeScene({ ...scene, ...patch } as FrameScene, frame) : scene
  })
  try {
    const response = await apiFetch(`/api/frames/${frame.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scenes }),
    })
    if (!response.ok) {
      throw new Error(`Could not save the newer scene versions (${response.status})`)
    }
  } catch (error) {
    reportTaskOutcome('error', {
      frameId: frame.id,
      kind: 'save',
      title: 'Updating scenes',
      detail: `${error instanceof Error ? error.message : String(error)}. Updating FrameOS without them.`,
    })
    return false
  }
  reportHeldSceneUpdates(frame.id, held)
  // A frame open with unsaved edits keeps its own copy of every scene: the
  // updates go into it too, or its next save would undo them.
  const mounted = frameLogic.findMounted({ frameId: frame.id })
  if (mounted?.values.unsavedChanges) {
    patches.forEach((patch, sceneId) => mounted.actions.updateScene(sceneId, patch))
  }
  return true
}

/** Until this UI has no deploy of the frame running, or `ms` has passed. */
async function deployToSettle(frameId: FrameId, ms: number): Promise<void> {
  const deadline = Date.now() + ms
  while (
    Date.now() < deadline &&
    longRunningTasksModel.values.runningTasks.some((task) => task.frameId === frameId && task.kind === 'deploy')
  ) {
    await sleep(1000)
  }
}
