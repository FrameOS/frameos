import {
  MakeLogicType,
  actions,
  afterMount,
  beforeUnmount,
  connect,
  kea,
  listeners,
  path,
  reducers,
  selectors,
} from 'kea'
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
import {
  type SceneAccessChanges,
  type SceneAccessFlag,
  keyFlagNamespace,
  sceneAccessChanges,
  sceneAccessFlagIsRisky,
} from '../../utils/sceneAccess'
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
  settleWithin,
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

/** How long "Update all" waits for one new scene version's content before calling it unchecked. */
const SCENE_UPDATE_CHECK_WAIT_MS = 15_000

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
  // Never one whose scenes the owner changed, or may have (utils/sceneEdits.ts),
  // unsaved in an open workspace included: those are the drawer's to offer.
  const unsaved = frameLogic.findMounted({ frameId: frame.id })?.values.frameForm?.scenes ?? []
  return backendPendingSceneUpdates(
    scenes,
    backendSceneUpdateVersions(scenes, updateRepositories),
    updateRepositories
  ).filter(
    (update) =>
      update.edits === null &&
      !unsaved.some((scene) => update.sceneIds.includes(scene.id) && scene.origin?.edited === true)
  )
}

/**
 * A scene update "Update all" would take, read before anything starts: what
 * its new version may do that the installed one could not, and (backend) what
 * it writes into the frame's saved scenes.
 */
export interface CheckedSceneUpdate {
  update: PendingSceneUpdate
  /** Null when the new version's content could not be read: such an update is never taken. */
  changes: SceneAccessChanges | null
  /** Backend: the template's new content under each installed copy's id (templateUpdatePatches). */
  patches?: Map<string, SceneUpdatePatch>
}

/** One line of the question "Update all" asks first: a scene update that gains something, or could not be checked. */
export interface FleetSceneUpdateAsk {
  frameId: FrameId
  frameName: string
  /** The update's key (sceneUpdatesLogic's PendingSceneUpdate). */
  key: string
  name: string
  /** What the new version gains, permissions and service keys (sceneAccess.ts); empty when it could not be checked. */
  gained: SceneAccessFlag[]
  checked: boolean
}

/** The question itself, open while the user decides. */
export interface FleetUpdatePermissionRequest {
  asks: FleetSceneUpdateAsk[]
  /** A gain that reaches past the frame's own data: the allow button is red. */
  risky: boolean
  /** A new version reads a service key it did not. */
  keys: boolean
}

/** "Allow and update all", "Update without these scenes", or neither. */
export type FleetUpdateAnswer = 'all' | 'without' | 'cancel'

/** The scene updates of every frame "Update all" goes to, each read once: a store version shared by frames is fetched once. */
async function checkFleetSceneUpdates(
  frames: FrameType[],
  sceneUpdatesByFrame: Record<FrameId, PendingSceneUpdate[]>,
  updateRepositories: RepositoryType[]
): Promise<Record<FrameId, CheckedSceneUpdate[]>> {
  const storeVersions = new Map<string, Promise<FrameScene[] | null>>()
  const storeVersion = (update: PendingSceneUpdate): Promise<FrameScene[] | null> => {
    const key = `${update.key}@${update.toVersion}`
    let loading = storeVersions.get(key)
    if (!loading) {
      loading = settleWithin(
        fetchStoreSceneScenesJson(update.key, Number(update.toVersion)),
        SCENE_UPDATE_CHECK_WAIT_MS
      )
      storeVersions.set(key, loading)
    }
    return loading
  }
  const checkOne = async (frame: FrameType, update: PendingSceneUpdate): Promise<CheckedSceneUpdate> => {
    const installed = frame.scenes ?? []
    if (isCloudMode()) {
      const after = await storeVersion(update)
      const before = installed.filter((scene) => update.sceneIds.includes(scene.id))
      return { update, changes: after ? sceneAccessChanges(before, after) : null }
    }
    const loaded = await settleWithin(
      loadBackendSceneUpdate(installed, update, updateRepositories),
      SCENE_UPDATE_CHECK_WAIT_MS
    )
    return loaded
      ? { update, changes: sceneAccessChanges(loaded.before, loaded.after), patches: loaded.patches }
      : { update, changes: null }
  }
  const entries = await Promise.all(
    frames.map(
      async (frame): Promise<[FrameId, CheckedSceneUpdate[]]> => [
        frame.id,
        await Promise.all((sceneUpdatesByFrame[frame.id] ?? []).map((update) => checkOne(frame, update))),
      ]
    )
  )
  return Object.fromEntries(entries)
}

/** What to ask before "Update all" starts, or null when every update was read and gains nothing. */
export function fleetUpdatePermissionRequest(
  frames: FrameType[],
  checked: Record<FrameId, CheckedSceneUpdate[]>
): FleetUpdatePermissionRequest | null {
  const asks: FleetSceneUpdateAsk[] = []
  for (const frame of frames) {
    for (const { update, changes } of checked[frame.id] ?? []) {
      if (changes && changes.gained.length === 0) {
        continue
      }
      asks.push({
        frameId: frame.id,
        frameName: frame.name || frame.frame_host || `Frame ${frame.id}`,
        key: update.key,
        name: update.name,
        gained: changes?.gained ?? [],
        checked: changes !== null,
      })
    }
  }
  if (asks.length === 0) {
    return null
  }
  const gained = asks.flatMap((ask) => ask.gained)
  return {
    asks,
    risky: gained.some(sceneAccessFlagIsRisky),
    keys: gained.some((flag) => keyFlagNamespace(flag) !== null),
  }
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
  updateAllPermissionFrames: {
    asks: FleetSceneUpdateAsk[]
    frameId: FrameId
    frameName: string
  }[]
  updateAllPermissionRequest: FleetUpdatePermissionRequest | null
  updateAllSceneCount: number
  updateAllTitle: string
  updateAllUncheckedAsks: FleetSceneUpdateAsk[]
  updateRepositories: RepositoryType[]
  updatingAll: boolean
}

// Generated by kea-typegen. Update if you're an agent, ignore if you're human.
export interface fleetUpdateLogicActions {
  answerUpdateAll: (answer: FleetUpdateAnswer) => {
    answer: FleetUpdateAnswer
  }
  askUpdateAllPermission: (request: FleetUpdatePermissionRequest) => {
    request: FleetUpdatePermissionRequest
  }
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
    updateAllPermissionFrames: (updateAllPermissionRequest: FleetUpdatePermissionRequest | null) => {
      asks: FleetSceneUpdateAsk[]
      frameId: FrameId
      frameName: string
    }[]
    updateAllUncheckedAsks: (updateAllPermissionRequest: FleetUpdatePermissionRequest | null) => FleetSceneUpdateAsk[]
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
 * as its own drawer would take them. Every new version is read first, and
 * when one gains a permission or a service key (utils/sceneAccess.ts), or
 * could not be read, nothing starts until the user answers one question that
 * lists them all (FleetUpdatePermissionModal): allow them, update without
 * those scenes, or cancel. One that could not be read is never taken. The
 * phone apps' "Update all" updates FrameOS alone for now: they have no port
 * of that permission check.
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
    askUpdateAllPermission: (request: FleetUpdatePermissionRequest) => ({ request }),
    answerUpdateAll: (answer: FleetUpdateAnswer) => ({ answer }),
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
    updateAllPermissionRequest: [
      null as FleetUpdatePermissionRequest | null,
      {
        askUpdateAllPermission: (_, { request }) => request,
        answerUpdateAll: () => null,
        finishUpdateAll: () => null,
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
    // The question's scenes that gain something, by frame, in the frames' order.
    updateAllPermissionFrames: [
      (s) => [s.updateAllPermissionRequest],
      (
        updateAllPermissionRequest: fleetUpdateLogicValues['updateAllPermissionRequest']
      ): { frameId: FrameId; frameName: string; asks: FleetSceneUpdateAsk[] }[] => {
        const frames: { frameId: FrameId; frameName: string; asks: FleetSceneUpdateAsk[] }[] = []
        for (const ask of updateAllPermissionRequest?.asks ?? []) {
          if (!ask.checked) {
            continue
          }
          const frame = frames.find((candidate) => candidate.frameId === ask.frameId)
          if (frame) {
            frame.asks.push(ask)
          } else {
            frames.push({ frameId: ask.frameId, frameName: ask.frameName, asks: [ask] })
          }
        }
        return frames
      },
    ],
    // The question's scenes whose new version could not be read: they stay as they are.
    updateAllUncheckedAsks: [
      (s) => [s.updateAllPermissionRequest],
      (updateAllPermissionRequest: fleetUpdateLogicValues['updateAllPermissionRequest']): FleetSceneUpdateAsk[] =>
        (updateAllPermissionRequest?.asks ?? []).filter((ask) => !ask.checked),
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
        // Read now: a frame the loop has asked leaves both lists.
        const frames = values.framesNeedingUpdate
        // Listed again: an edit since the button was drawn keeps its scene.
        const sceneUpdates = Object.fromEntries(
          frames.map((frame) => [frame.id, fleetSceneUpdatesForFrame(frame, values.updateRepositories)])
        )
        const checked = await checkFleetSceneUpdates(frames, sceneUpdates, values.updateRepositories)
        let takes = (scene: CheckedSceneUpdate): boolean => scene.changes !== null
        const request = fleetUpdatePermissionRequest(frames, checked)
        if (request) {
          const answer = await new Promise<FleetUpdateAnswer>((resolve) => {
            cache.answer = resolve
            actions.askUpdateAllPermission(request)
          })
          if (answer === 'cancel') {
            return
          }
          if (answer === 'without') {
            takes = (scene) => scene.changes !== null && scene.changes.gained.length === 0
          }
        }
        for (const [index, frame] of frames.entries()) {
          if (index > 0) {
            await sleep(FLEET_UPDATE_STAGGER_MS)
          }
          actions.markFrameUpdateStarted(frame.id)
          try {
            await startFrameUpdate(frame, (checked[frame.id] ?? []).filter(takes))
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
    answerUpdateAll: ({ answer }) => {
      const resolve = cache.answer as ((answer: FleetUpdateAnswer) => void) | undefined
      cache.answer = undefined
      resolve?.(answer)
    },
  })),
  beforeUnmount(({ cache }) => {
    // Nobody is left to answer: the run that asked ends.
    const resolve = cache.answer as ((answer: FleetUpdateAnswer) => void) | undefined
    cache.answer = undefined
    resolve?.('cancel')
  }),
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
async function startFrameUpdate(frame: FrameType, sceneUpdates: CheckedSceneUpdate[]): Promise<void> {
  switch (fleetUpdateVerbForFrame(frame)) {
    case 'cloudNotify':
      // Scenes first, as the frame's own firmware card sends them: the
      // update's reboot redelivers a queued push when the frame reconnects.
      await pushCloudSceneUpdates(
        frame,
        sceneUpdates.map((scene) => scene.update)
      )
      await framesModel.asyncActions.updateFrameFirmware(frame.id, { quiet: true })
      // updateFrameFirmware does not refetch: the row's pending_command_types
      // is what keeps the frame out of the list once startedFrameIds is stale.
      framesModel.actions.loadFrame(frame.id)
      return
    case 'embeddedOta':
      // Saved is enough: the board pulls its scenes by itself, and its first
      // boot on the new release records what it pulled as deployed.
      await saveBackendSceneUpdates(frame, sceneUpdates)
      await framesModel.asyncActions.applyEmbeddedFirmwareOta(frame.id, { quiet: true })
      return
    case 'deviceUpgrade': {
      // Its admin API is the only way in for scenes, and the upgrade restarts
      // what serves it: the scenes are deployed first and the upgrade waits.
      if (await saveBackendSceneUpdates(frame, sceneUpdates)) {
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
      await saveBackendSceneUpdates(frame, sceneUpdates)
      await framesModel.asyncActions.deployFrame(frame.id, false, { quiet: true })
      return
    case null:
      return
  }
}

/**
 * Cloud: the frame's scene updates in one quiet push ("Update all scenes",
 * POST /api/frames/{id}/scenes/update), the scene on screen kept.
 */
async function pushCloudSceneUpdates(frame: FrameType, sceneUpdates: PendingSceneUpdate[]): Promise<void> {
  const installed = frame.scenes ?? []
  const scenes = installed.filter((scene) => sceneUpdates.some((update) => update.sceneIds.includes(scene.id)))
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
 * templateUpdatePatches, read by the check). True when something was saved,
 * for the deploy that sends it.
 */
async function saveBackendSceneUpdates(frame: FrameType, sceneUpdates: CheckedSceneUpdate[]): Promise<boolean> {
  const patches = new Map<string, SceneUpdatePatch>()
  for (const scene of sceneUpdates) {
    scene.patches?.forEach((patch, sceneId) => patches.set(sceneId, patch))
  }
  if (patches.size === 0) {
    return false
  }
  const scenes = (frame.scenes ?? []).map((scene) => {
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
