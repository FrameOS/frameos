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
import { loaders } from 'kea-loaders'
import { CloudSceneSource, FrameScene, FrameType, FrameId } from '../types'
import { socketLogic } from '../scenes/socketLogic'
import { router } from 'kea-router'
import { frameLogic, sanitizeScene } from '../scenes/frame/frameLogic'
import { compareFrames } from '../utils/frameSort'
import { apiFetch, logApiError } from '../utils/apiFetch'
import { mergeBroadcastFrame } from '../utils/frameSecrets'
import { isCloudMode } from '../utils/cloudMode'
import { logEventIsSceneChange } from '../utils/eventsContract'
import {
  OwnScenesKeptError,
  sendCloudFrameCommand,
  dismissCloudFrameDeviceScenes,
  getCloudFrameSceneListing,
  importCloudFrameDeviceScenes,
  pushCloudFrameSceneList,
  cloudDeployActiveSceneId,
} from '../utils/cloudFrameApi'
import { renderLogRefreshesImage } from '../utils/frameImageRefresh'
import {
  activeSceneFromLastState,
  cloudSceneCacheKey,
  cloudSceneHeldVersion,
  cloudSceneStub,
  cloudSceneUpdateVersion,
  scenesFromStoreSceneJson,
} from '../utils/cloudFrameScenes'
import {
  deviceScenesImportSummary,
  type CloudDeviceScenes,
  type CloudDeviceScenesImportResult,
} from '../utils/cloudDeviceScenes'
import { entityImagesModel } from './entityImagesModel'
import { urls } from '../urls'
import { logUpdatesFrameActivity } from '../decorators/frame'
import { longRunningTasksModel } from './longRunningTasksModel'
import { getBasePath } from '../utils/getBasePath'
import { projectApiPathFromCache } from '../utils/projectApi'
import {
  embeddedUsbApiCanUse,
  embeddedUsbLinkIsUartBridge,
  embeddedUsbLogsModel,
  runEmbeddedUsbApiCommand,
  usbRestart,
} from './embeddedUsbLogsModel'
import { frameSupportsUsbSerialConsole, frameUsbConsoleHasRendererVerbs } from '../scenes/workspace/workspaceSurfaces'
import { STATUS_SCREEN_SCENE_ID, STATUS_SCREEN_SCENE_NAME } from '../utils/systemScenes'
import type { FrameEmbeddedFlashSize } from '../types'

export type RemoteTaskTransport = 'auto' | 'remote' | 'ssh'

function remoteTaskQuery(params: { recompile?: boolean; transport?: RemoteTaskTransport }): string {
  const query = new URLSearchParams()
  if (params.recompile) {
    query.set('recompile', '1')
  }
  if (params.transport) {
    query.set('transport', params.transport)
  }
  const queryString = query.toString()
  return queryString ? `?${queryString}` : ''
}

function deployTaskId(frameId: FrameId, fastDeploy: boolean): string {
  const random =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`
  return `${fastDeploy ? 'fast-deploy' : 'deploy'}:${frameId}:${random}`
}

function taskIdQuery(taskId: string): string {
  const query = new URLSearchParams()
  query.set('task_id', taskId)
  return `?${query.toString()}`
}

function sanitizeFrameForStore(frame: FrameType): FrameType {
  const lastSuccessfulDeploy = frame.last_successful_deploy
  return {
    ...frame,
    // Cloud rows report the device's current scene under last_state (the hub
    // writes it); the backend's newLog-based inference below never fires
    // there, so without this the Active badge stays dark after a reload.
    active_scene_id: frame.active_scene_id ?? activeSceneFromLastState(frame.last_state) ?? undefined,
    scenes: frame.scenes?.map((scene) => sanitizeScene(scene as FrameScene, frame)) ?? [],
    last_successful_deploy:
      lastSuccessfulDeploy && Array.isArray(lastSuccessfulDeploy.scenes)
        ? {
            ...lastSuccessfulDeploy,
            scenes: lastSuccessfulDeploy.scenes.map((scene: FrameScene) =>
              sanitizeScene(scene as FrameScene, lastSuccessfulDeploy as Partial<FrameType>)
            ),
          }
        : lastSuccessfulDeploy,
  }
}

function sortFrames(frames: FrameType[]): FrameType[] {
  // compareFrames is null-safe: cloud frames have no frame_host, and a
  // freshly enrolled one can lack a name too — sorting one used to throw
  // inside the fleet selectors and white-screen the workspace.
  return frames.sort(compareFrames)
}

function activeSceneIdFromLogLine(line: string): string | null {
  try {
    const payload = JSON.parse(line)
    // Which log lines say so is the event contract's (`logEvents.sceneChanged`),
    // the list the backend keeps its own copy of the active scene by.
    if (logEventIsSceneChange(payload?.event) && typeof payload.sceneId === 'string') {
      return payload.sceneId
    }
  } catch (error) {}
  return null
}

function apiDownloadUrl(path: string): string {
  const scopedPath = projectApiPathFromCache(path)
  if (/^https?:\/\//.test(scopedPath)) {
    return scopedPath
  }
  return `${getBasePath()}${scopedPath}`
}

function startBrowserDownload(path: string): void {
  const anchor = document.createElement('a')
  anchor.href = apiDownloadUrl(path)
  anchor.download = ''
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
}

// Cloud scene hydration. Cloud frame payloads are frameSummary rows with no
// scene JSON at all — the scene list lives server-side as store-scene
// assignments. The tiles hydrate from GET /api/frames/{id}/scenes plus each
// store scene's /api/store/scenes/{scene_id}/scenes.json (the exact payload
// the device receives over set_scenes, so the tile ids match the runtime ids
// the device reports as active_scene). scenes.json bodies are cached per
// store scene id + version so the 15s fleet poll re-checks assignments
// without refetching scene bodies; the assignment list itself is only
// re-listed once a minute per frame unless forced (install flow). A reload
// still reads every body again: the endpoint limits a signed-in account to
// 1200 per 15 min (anonymous callers 240 per address), sized for that.
const cloudSceneJsonCache = new Map<string, FrameScene[]>()
const cloudFrameSceneHydrationsInFlight = new Set<FrameId>()
const cloudFrameScenesHydratedAt = new Map<FrameId, number>()
const CLOUD_FRAME_SCENES_REFRESH_MS = 60_000
// A forced pass asked for while another was in flight. That one may have
// listed the assignments BEFORE the change the caller wants to see (an
// update, an install), so it is followed by a fresh pass instead of standing
// in for it — dropping the request left the old state up for a minute.
const cloudFrameSceneRehydrationsQueued = new Set<FrameId>()
const cloudFrameSceneHydrationWaiters = new Map<FrameId, Array<() => void>>()

/**
 * Re-list a cloud frame's scenes now and resolve once a pass that STARTED
 * after this call has finished (successfully or not) — what a flow awaits to
 * keep its spinner up until the workspace really shows the new state.
 */
export function rehydrateCloudFrameScenes(frameId: FrameId): Promise<void> {
  const model = framesModel.findMounted()
  if (!isCloudMode() || !model) {
    return Promise.resolve()
  }
  return new Promise<void>((resolve) => {
    cloudFrameSceneHydrationWaiters.set(frameId, [...(cloudFrameSceneHydrationWaiters.get(frameId) ?? []), resolve])
    model.actions.hydrateCloudFrameScenes(frameId, true)
  })
}

/**
 * Drop cached scenes.json bodies for one store scene (all pinned versions and
 * 'latest'). A content save publishes a new version, and the '@latest' cache
 * key would otherwise keep serving the pre-save body until a reload.
 */
export function clearCloudSceneJsonCache(storeSceneId: string): void {
  for (const key of [...cloudSceneJsonCache.keys()]) {
    if (key.startsWith(`${storeSceneId}@`)) {
      cloudSceneJsonCache.delete(key)
    }
  }
}

async function fetchCloudFrameScenes(frameId: FrameId): Promise<{
  scenes: FrameScene[]
  sources: Record<string, CloudSceneSource>
  deviceScenes: CloudDeviceScenes | null
  ownSceneCount: number
}> {
  const { scenes: rows, deviceScenes, ownSceneCount } = await getCloudFrameSceneListing(frameId)
  const scenes: FrameScene[] = []
  // Runtime scene id → the store-scene assignment it came from. This is the
  // only place both id spaces are visible at once, and the per-scene deploy
  // ledger (assigned_scene_state / deployed_scene_state) is keyed by store
  // scene id while the tiles are runtime scenes.
  const sources: Record<string, CloudSceneSource> = {}
  for (const row of rows) {
    const cacheKey = cloudSceneCacheKey(row)
    let sceneJson = cloudSceneJsonCache.get(cacheKey)
    if (!sceneJson) {
      try {
        // The workspace shows the version the frame was sent (the pin, or
        // what "latest" meant at the last push) — the device runs that one,
        // not the store's latest, and the difference is the "Update
        // available" banner. Only a frame with no record of it falls back to
        // the latest.
        const held = cloudSceneHeldVersion(row)
        // `app=1`: a scene that is one app as it is written (docs/scene-apps.md).
        const version = held ? `?app=1&version=${held}` : '?app=1'
        const response = await apiFetch(`/api/store/scenes/${row.scene_id}/scenes.json${version}`)
        const parsed = response.ok ? scenesFromStoreSceneJson(await response.json()) : null
        if (parsed) {
          cloudSceneJsonCache.set(cacheKey, parsed)
          sceneJson = parsed
        }
      } catch (error) {
        // Fall through to the stub. Failures are deliberately not cached, so
        // a transient error heals on the next hydration pass.
      }
    }
    // The install's button map rides the assignment row, not the store's
    // scenes.json (cached above, so never written into): each runtime scene
    // gets its own as `eventMap`, which is what the device is sent too.
    const rowScenes = (sceneJson ?? [cloudSceneStub(row)]).map((scene) => {
      const eventMap = row.event_maps?.[scene.id]
      const layout = row.layouts?.[scene.id]
      return {
        ...scene,
        ...(eventMap && eventMap.length > 0 ? { eventMap } : {}),
        ...(layout ? { layout } : {}),
      }
    })
    for (const scene of rowScenes) {
      sources[scene.id] = {
        scene_id: row.scene_id,
        scene_version: row.scene_version ?? null,
        held_version: cloudSceneHeldVersion(row),
        update_version: cloudSceneUpdateVersion(row),
        declared_settings_groups: row.declared_settings_groups ?? [],
        granted_settings_groups: row.granted_settings_groups ?? [],
      }
    }
    scenes.push(...rowScenes)
  }
  return { scenes, sources, deviceScenes, ownSceneCount }
}

/**
 * Cloud only: a frame refetch (15s fleet poll, hub broadcast) always arrives
 * without scenes; it must not blank the hydrated tiles for the seconds until
 * the next hydration lands. Backend frames carry their scenes inline, and a
 * non-empty incoming list always wins, so this never masks real data.
 */
function withStoredCloudScenes(next: FrameType, previous?: FrameType): FrameType {
  if (!isCloudMode() || next.scenes?.length || !previous?.scenes?.length) {
    return next
  }
  // cloud_scene_sources is hydration-owned client state; a frameSummary
  // refetch never carries it, so keep it alongside the scenes it describes.
  return { ...next, scenes: previous.scenes, cloud_scene_sources: previous.cloud_scene_sources }
}

function withoutFrameKey<T>(state: Record<FrameId, T>, id: FrameId): Record<FrameId, T> {
  if (!(id in state)) {
    return state
  }
  const next = { ...state }
  delete next[id]
  return next
}

const pendingSdCardImageDownloads = new Set<FrameId>()
const sdCardImageStatusPollsInFlight = new Set<FrameId>()
const sdCardImageProgressTimers = new Map<FrameId, ReturnType<typeof window.setInterval>>()

const embeddedUsbImageRefreshTimers = new Map<FrameId, ReturnType<typeof window.setTimeout>>()
const embeddedUsbImageRefreshesInFlight = new Set<FrameId>()
const embeddedUsbImageRefreshRetries = new Map<FrameId, number>()
const EMBEDDED_USB_IMAGE_REFRESH_DELAY_MS = 1500
const EMBEDDED_USB_IMAGE_REFRESH_TIMEOUT_MS = 45000
// The first render after a deploy takes minutes on e-paper; keep asking
// until a preview exists (12 x 20s covers the slowest panels)
const EMBEDDED_USB_IMAGE_RETRY_DELAY_MS = 20000
const EMBEDDED_USB_IMAGE_RETRY_LIMIT = 12
const SD_CARD_IMAGE_PROGRESS_INTERVAL_MS = 30 * 1000

// In utils/embeddedUsbUpload.ts, where the flashers (and flash.frameos.net,
// which has no frames model) reach it without importing this one.
export { embeddedUsbUploadTimeoutMs } from '../utils/embeddedUsbUpload'

async function responseErrorDetail(response: Response, fallback: string): Promise<string> {
  try {
    return (await response.json())?.detail || fallback
  } catch (error) {
    return fallback
  }
}

function usbLogLineIndicatesImageReady(line: string): boolean {
  const normalized = line.toLowerCase()
  return (
    normalized.includes('render:done') ||
    /render #\d+ done\b/.test(normalized) ||
    normalized.includes('display refresh skipped: packed image unchanged') ||
    normalized.includes('driver:waveshare:debug action="sleep:done"') ||
    normalized.includes("driver:waveshare:debug action='sleep:done'") ||
    normalized.includes('driver:waveshare:debug action="turnondisplay:done"') ||
    normalized.includes("driver:waveshare:debug action='turnondisplay:done'")
  )
}

function embeddedUsbImageSceneId(metadata?: string): string | null {
  const match = metadata?.match(/(?:^|\s)scene=([^\s]*)/)
  const sceneId = match?.[1]?.trim()
  return sceneId || null
}

// The preview is pulled over USB only where the link can carry it in
// seconds. Through a USB-UART bridge it ties up the board's console for
// minutes, so those frames' images come over the network.
function embeddedUsbCanCarryImage(frameId: FrameId): boolean {
  return embeddedUsbApiCanUse(frameId) && !embeddedUsbLinkIsUartBridge(frameId)
}

async function refreshEmbeddedUsbFrameImage(frameId: FrameId): Promise<void> {
  if (embeddedUsbImageRefreshesInFlight.has(frameId) || !embeddedUsbCanCarryImage(frameId)) {
    return
  }
  embeddedUsbImageRefreshesInFlight.add(frameId)
  try {
    const result = await runEmbeddedUsbApiCommand(frameId, 'image', {
      timeoutMs: EMBEDDED_USB_IMAGE_REFRESH_TIMEOUT_MS,
    })
    if (!result.bytes?.byteLength) {
      throw new Error('USB image command returned no image bytes')
    }
    const sceneId = embeddedUsbImageSceneId(result.metadata)
    const query = sceneId ? `?scene_id=${encodeURIComponent(sceneId)}` : ''
    const imageBuffer = result.bytes.buffer.slice(
      result.bytes.byteOffset,
      result.bytes.byteOffset + result.bytes.byteLength
    ) as ArrayBuffer
    const response = await apiFetch(`/api/frames/${frameId}/image${query}`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/bmp' },
      body: new Blob([imageBuffer], { type: 'image/bmp' }),
    })
    if (!response.ok) {
      throw new Error(await responseErrorDetail(response, 'Failed to update frame image from USB'))
    }
    entityImagesModel.actions.updateEntityImage(`frames/${frameId}`, 'image')
    if (sceneId) {
      entityImagesModel.actions.updateEntityImage(`frames/${frameId}`, `scene_images/${sceneId}`)
    }
    socketLogic.actions.frameRendered(frameId)
    embeddedUsbImageRefreshRetries.delete(frameId)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    const retryable =
      // Expected right after a deploy: the first render is still in progress.
      /no preview rendered yet|preview snapshot was not retained/i.test(detail) ||
      // Expected under load: a console log line interleaved with the serial
      // payload dump (UsbPayloadCorruptedError). The next transfer usually
      // lands in a quiet window.
      (error instanceof Error && error.name === 'UsbPayloadCorruptedError')
    if (retryable) {
      const attempts = (embeddedUsbImageRefreshRetries.get(frameId) ?? 0) + 1
      if (attempts <= EMBEDDED_USB_IMAGE_RETRY_LIMIT) {
        embeddedUsbImageRefreshRetries.set(frameId, attempts)
        scheduleEmbeddedUsbFrameImageRefresh(frameId, EMBEDDED_USB_IMAGE_RETRY_DELAY_MS)
      } else {
        embeddedUsbImageRefreshRetries.delete(frameId)
      }
    } else {
      console.warn('Failed to update frame image over USB', error)
    }
  } finally {
    embeddedUsbImageRefreshesInFlight.delete(frameId)
  }
}

/**
 * Restart/Reboot fallback for embedded frames: when the network path fails
 * but a USB serial session is connected, reboot the board over the console.
 * Returns true when the USB restart succeeded.
 */
async function restartEmbeddedFrameOverUsb(frameId: FrameId, frame?: FrameType): Promise<boolean> {
  const isEmbedded = (frame?.mode ?? 'rpios') === 'embedded' || frameSupportsUsbSerialConsole(frame)
  if (!isEmbedded || !embeddedUsbApiCanUse(frameId)) {
    return false
  }
  try {
    await usbRestart(frameId)
    return true
  } catch (error) {
    // Stale/busy USB port — let the caller surface the original network error.
    return false
  }
}

export function scheduleEmbeddedUsbFrameImageRefresh(
  frameId: FrameId,
  delayMs: number = EMBEDDED_USB_IMAGE_REFRESH_DELAY_MS
): void {
  if (!embeddedUsbCanCarryImage(frameId) || typeof window === 'undefined') {
    return
  }
  const existingTimer = embeddedUsbImageRefreshTimers.get(frameId)
  if (existingTimer !== undefined) {
    window.clearTimeout(existingTimer)
  }
  embeddedUsbImageRefreshTimers.set(
    frameId,
    window.setTimeout(() => {
      embeddedUsbImageRefreshTimers.delete(frameId)
      void refreshEmbeddedUsbFrameImage(frameId)
    }, delayMs)
  )
}

function sdCardImageProgressDetail(startedAt: number): string {
  const elapsedSeconds = Math.max(1, Math.round((Date.now() - startedAt) / 1000))
  const elapsedMinutes = Math.floor(elapsedSeconds / 60)
  if (elapsedMinutes > 0) {
    return `Still preparing SD card image (${elapsedMinutes} min elapsed)`
  }
  return 'Still preparing SD card image'
}

function stopSdCardImageProgress(frameId: FrameId): void {
  const timer = sdCardImageProgressTimers.get(frameId)
  if (timer === undefined || typeof window === 'undefined') {
    return
  }
  window.clearInterval(timer)
  sdCardImageProgressTimers.delete(frameId)
}

async function pollSdCardImageStatus(frameId: FrameId, downloadUrl?: string): Promise<void> {
  if (!pendingSdCardImageDownloads.has(frameId) || sdCardImageStatusPollsInFlight.has(frameId)) {
    return
  }
  sdCardImageStatusPollsInFlight.add(frameId)
  try {
    const response = await apiFetch(`/api/frames/${frameId}/buildroot/sd_image`)
    if (!response.ok) {
      return
    }
    const data = await response.json()
    const sdImage = data?.sdImage as NonNullable<NonNullable<FrameType['buildroot']>['sdImage']> | undefined
    if (!sdImage || !pendingSdCardImageDownloads.has(frameId)) {
      return
    }
    if (sdImage.status === 'ready') {
      pendingSdCardImageDownloads.delete(frameId)
      stopSdCardImageProgress(frameId)
      startBrowserDownload(sdImage.downloadUrl || downloadUrl || `/api/frames/${frameId}/buildroot/sd_image/download`)
      framesModel.actions.loadFrame(frameId)
      longRunningTasksModel.actions.finishTask({
        frameId,
        kind: 'buildrootImage',
        status: 'success',
        detail: 'SD card image ready',
      })
    } else if (sdImage.status === 'error' || sdImage.status === 'missing' || sdImage.status === 'stale') {
      pendingSdCardImageDownloads.delete(frameId)
      stopSdCardImageProgress(frameId)
      framesModel.actions.loadFrame(frameId)
      longRunningTasksModel.actions.taskFailed({
        frameId,
        kind: 'buildrootImage',
        detail: sdImage.error || 'SD card image generation failed',
      })
    }
  } finally {
    sdCardImageStatusPollsInFlight.delete(frameId)
  }
}

function startSdCardImageProgress(frameId: FrameId): void {
  stopSdCardImageProgress(frameId)
  if (typeof window === 'undefined') {
    return
  }
  const startedAt = Date.now()
  const updateProgressDetail = (): void => {
    if (!pendingSdCardImageDownloads.has(frameId)) {
      stopSdCardImageProgress(frameId)
      return
    }
    longRunningTasksModel.actions.updateTaskProgress({
      frameId,
      kind: 'buildrootImage',
      progressCurrent: null,
      progressTotal: null,
      detail: sdCardImageProgressDetail(startedAt),
    })
    void pollSdCardImageStatus(frameId)
  }
  sdCardImageProgressTimers.set(frameId, window.setInterval(updateProgressDetail, SD_CARD_IMAGE_PROGRESS_INTERVAL_MS))
}

// Generated by kea-typegen. Update if you're an agent, ignore if you're human.
export interface framesModelValues {
  activeFramesList: FrameType[]
  archivedFramesExpanded: boolean
  archivedFramesList: FrameType[]
  cloudDeviceScenes: Record<FrameId, CloudDeviceScenes | null>
  cloudDeviceScenesBusy: Record<FrameId, string>
  cloudDeviceScenesNotices: Record<
    FrameId,
    {
      error: boolean
      lines: string[]
    }
  >
  cloudFrameConfirmErrors: Record<FrameId, string>
  cloudFrameScenesLoaded: Record<FrameId, boolean>
  cloudFramesConfirming: Record<FrameId, boolean>
  cloudOwnSceneCounts: Record<FrameId, number>
  frames: Record<FrameId, FrameType>
  framesEverLoaded: boolean
  framesList: FrameType[]
  framesLoaded: boolean
  framesLoading: boolean
  inactiveFramesExpanded: boolean
}

// Generated by kea-typegen. Update if you're an agent, ignore if you're human.
export interface framesModelActions {
  addFrame: (frame: FrameType) => {
    frame: FrameType
  }
  applyEmbeddedFirmwareOta: (
    id: FrameId,
    options?: {
      quiet?: boolean
    }
  ) => {
    id: FrameId
    quiet: boolean
  }
  cancelDeploy: (id: FrameId) => {
    id: FrameId
  }
  clearCloudDeviceScenesNotice: (id: FrameId) => {
    id: FrameId
  }
  cloudDeviceScenesFailure: (
    id: FrameId,
    error: string,
    kept?: boolean
  ) => {
    error: string
    id: FrameId
    kept: boolean
  }
  cloudFrameScenesSettled: (id: FrameId) => {
    id: FrameId
  }
  confirmCloudFrame: (id: FrameId) => {
    id: FrameId
  }
  confirmCloudFrameFailure: (
    id: FrameId,
    error: string
  ) => {
    error: string
    id: FrameId
  }
  deleteFrame: (id: FrameId) => {
    id: FrameId
  }
  deployFrame: (
    id: FrameId,
    fastDeploy?: boolean,
    options?: {
      quiet?: boolean
      sceneId?: string
      title?: string
    }
  ) => {
    fastDeploy: boolean
    id: FrameId
    quiet: boolean
    sceneId: string | null
    title: string | null
  }
  deployRemote: (
    id: FrameId,
    recompile?: boolean,
    transport?: RemoteTaskTransport
  ) => {
    id: FrameId
    recompile: boolean
    transport: RemoteTaskTransport
  }
  dismissCloudDeviceScenes: (id: FrameId) => {
    id: FrameId
  }
  downloadSdCardImage: (id: FrameId) => {
    id: FrameId
  }
  hydrateCloudFrameScenes: (
    id: FrameId,
    force?: boolean
  ) => {
    force: boolean
    id: FrameId
  }
  importCloudDeviceScenes: (id: FrameId) => {
    id: FrameId
  }
  importCloudDeviceScenesSuccess: (
    id: FrameId,
    result: CloudDeviceScenesImportResult
  ) => {
    id: FrameId
    result: CloudDeviceScenesImportResult
  }
  loadFrame: (id: FrameId) => {
    id: FrameId
  }
  loadFrameFailure: (
    error: string,
    errorObject?: any
  ) => {
    error: string
    errorObject?: any
  }
  loadFrameSuccess: (
    frames: Record<FrameId, FrameType>,
    payload?: {
      id: FrameId
    }
  ) => {
    frames: Record<FrameId, FrameType>
    payload?: {
      id: FrameId
    }
  }
  loadFrames: () => any
  loadFramesFailure: (
    error: string,
    errorObject?: any
  ) => {
    error: string
    errorObject?: any
  }
  loadFramesSuccess: (
    frames: Record<FrameId, FrameType>,
    payload?: any
  ) => {
    frames: Record<FrameId, FrameType>
    payload?: any
  }
  rebootFrame: (id: FrameId) => {
    id: FrameId
  }
  renameFrame: (
    id: FrameId,
    name: string
  ) => {
    id: FrameId
    name: string
  }
  renderFrame: (id: FrameId) => {
    id: FrameId
  }
  renderStatusScreen: (id: FrameId) => {
    id: FrameId
  }
  restartFrame: (id: FrameId) => {
    id: FrameId
  }
  restartRemote: (
    id: FrameId,
    transport?: RemoteTaskTransport
  ) => {
    id: FrameId
    transport: RemoteTaskTransport
  }
  setCloudDeviceScenes: (
    id: FrameId,
    deviceScenes: CloudDeviceScenes | null
  ) => {
    deviceScenes: CloudDeviceScenes | null
    id: FrameId
  }
  setCloudFrameScenes: (
    id: FrameId,
    scenes: FrameScene[],
    sources?: Record<string, CloudSceneSource>
  ) => {
    id: FrameId
    scenes: FrameScene[]
    sources: Record<string, CloudSceneSource> | undefined
  }
  setCloudOwnSceneCount: (
    id: FrameId,
    count: number
  ) => {
    count: number
    id: FrameId
  }
  setDeployWithAgent: (
    id: FrameId,
    deployWithAgent: boolean
  ) => {
    deployWithAgent: boolean
    id: FrameId
  }
  setDisplayPower: (
    id: FrameId,
    on: boolean
  ) => {
    id: FrameId
    on: boolean
  }
  setFrameArchived: (
    id: FrameId,
    archived: boolean
  ) => {
    archived: boolean
    id: FrameId
  }
  setFrameLanAccess: (
    id: FrameId,
    lanAccess: boolean
  ) => {
    id: FrameId
    lanAccess: boolean
  }
  stopFrame: (id: FrameId) => {
    id: FrameId
  }
  toggleArchivedFramesExpanded: () => {
    value: true
  }
  toggleInactiveFramesExpanded: () => {
    value: true
  }
  updateFrameFirmware: (
    id: FrameId,
    options?: {
      quiet?: boolean
    }
  ) => {
    id: FrameId
    quiet: boolean
  }
}

// Generated by kea-typegen. Update if you're an agent, ignore if you're human.
export interface framesModelMeta {
  __keaTypeGenInternalSelectorTypes: {
    framesList: (frames: Record<FrameId, FrameType>) => FrameType[]
    activeFramesList: (frames: Record<FrameId, FrameType>) => FrameType[]
    archivedFramesList: (frames: Record<FrameId, FrameType>) => FrameType[]
    framesLoaded: (frames: Record<FrameId, FrameType>) => boolean
  }
}

export type framesModelType = MakeLogicType<framesModelValues, framesModelActions, Record<string, any>> &
  framesModelMeta

/** The server's own reason for a refused frame action, else the fallback. */
async function frameActionErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const payload = (await response.clone().json()) as { detail?: unknown; error?: unknown }
    const detail = typeof payload?.detail === 'string' ? payload.detail : payload?.error
    if (typeof detail === 'string' && detail) {
      return `${fallback}: ${detail}`
    }
  } catch {
    // not JSON
  }
  return `${fallback} (${response.status})`
}

export const framesModel = kea<framesModelType>([
  connect(() => ({ logic: [socketLogic, entityImagesModel, longRunningTasksModel] })),
  path(['src', 'models', 'framesModel']),
  actions({
    addFrame: (frame: FrameType) => ({ frame }),
    loadFrame: (id: FrameId) => ({ id }),
    // `quiet`: no toast unless it fails ("Update all", whose sidebar rows draw the progress).
    // `title` and `sceneId`: a scene drawer push (scenesLogic.pushScene), named as one.
    deployFrame: (
      id: FrameId,
      fastDeploy?: boolean,
      options?: { quiet?: boolean; title?: string; sceneId?: string }
    ) => ({
      id,
      fastDeploy: fastDeploy || false,
      quiet: options?.quiet || false,
      title: options?.title ?? null,
      sceneId: options?.sceneId ?? null,
    }),
    cancelDeploy: (id: FrameId) => ({ id }),
    stopFrame: (id: FrameId) => ({ id }),
    restartFrame: (id: FrameId) => ({ id }),
    rebootFrame: (id: FrameId) => ({ id }),
    renderFrame: (id: FrameId) => ({ id }),
    renderStatusScreen: (id: FrameId) => ({ id }),
    setDisplayPower: (id: FrameId, on: boolean) => ({ id, on }),
    deleteFrame: (id: FrameId) => ({ id }),
    renameFrame: (id: FrameId, name: string) => ({ id, name }),
    // Cloud only: a freshly enrolled frame is `pending` until its owner
    // confirms it, and the control plane refuses scene/settings pushes with
    // frame_not_active until then (POST /api/frames/{id}/confirm).
    confirmCloudFrame: (id: FrameId) => ({ id }),
    confirmCloudFrameFailure: (id: FrameId, error: string) => ({ id, error }),
    // Cloud only: pull the frame's store-scene assignments + scene JSON into
    // frame.scenes so the tiles survive a reload. `force` skips the
    // once-a-minute throttle (used right after an install).
    hydrateCloudFrameScenes: (id: FrameId, force?: boolean) => ({ id, force: force || false }),
    // One hydration attempt for this frame has finished, successfully or not.
    // Until the first one does, an empty scene list means "not fetched yet",
    // not "this frame has none".
    cloudFrameScenesSettled: (id: FrameId) => ({ id }),
    // Cloud only: what the frame was running on its own when it joined
    // (utils/cloudDeviceScenes.ts). Arrives with the scene hydration; the
    // dashboard's banner imports it into the account or dismisses it.
    setCloudDeviceScenes: (id: FrameId, deviceScenes: CloudDeviceScenes | null) => ({ id, deviceScenes }),
    // How many scenes the frame holds that the cloud does not (0: none).
    setCloudOwnSceneCount: (id: FrameId, count: number) => ({ id, count }),
    importCloudDeviceScenes: (id: FrameId) => ({ id }),
    importCloudDeviceScenesSuccess: (id: FrameId, result: CloudDeviceScenesImportResult) => ({ id, result }),
    dismissCloudDeviceScenes: (id: FrameId) => ({ id }),
    cloudDeviceScenesFailure: (id: FrameId, error: string, kept: boolean = false) => ({ id, error, kept }),
    clearCloudDeviceScenesNotice: (id: FrameId) => ({ id }),
    setCloudFrameScenes: (id: FrameId, scenes: FrameScene[], sources?: Record<string, CloudSceneSource>) => ({
      id,
      scenes,
      sources,
    }),
    deployRemote: (id: FrameId, recompile?: boolean, transport: RemoteTaskTransport = 'auto') => ({
      id,
      recompile: recompile || false,
      transport,
    }),
    restartRemote: (id: FrameId, transport: RemoteTaskTransport = 'auto') => ({ id, transport }),
    downloadSdCardImage: (id: FrameId) => ({ id }),
    applyEmbeddedFirmwareOta: (id: FrameId, options?: { quiet?: boolean }) => ({ id, quiet: options?.quiet || false }),
    // Cloud only: enqueue the advisory notify_update_available verb. The
    // device fetches the signed OTA manifest and installs on its own
    // schedule (docs/cloud-frames.md "Signed OTA") — nothing to track here.
    updateFrameFirmware: (id: FrameId, options?: { quiet?: boolean }) => ({ id, quiet: options?.quiet || false }),
    setDeployWithAgent: (id: FrameId, deployWithAgent: boolean) => ({ id, deployWithAgent }),
    setFrameArchived: (id: FrameId, archived: boolean) => ({ id, archived }),
    // The local network access switch is not a form field: it changes on the device
    // first (lanAccessLogic), and the frame row only mirrors the result.
    setFrameLanAccess: (id: FrameId, lanAccess: boolean) => ({ id, lanAccess }),
    toggleArchivedFramesExpanded: true,
    toggleInactiveFramesExpanded: true,
  }),
  loaders(({ values }) => ({
    frames: [
      {} as Record<FrameId, FrameType>,
      {
        loadFrame: async ({ id }) => {
          try {
            const response = await apiFetch(`/api/frames/${id}`)
            if (!response.ok) {
              throw new Error('Failed to fetch frame')
            }
            const data = await response.json()
            const frame = data.frame as FrameType
            return {
              ...values.frames,
              [frame.id]: withStoredCloudScenes(sanitizeFrameForStore(frame), values.frames[frame.id]),
            }
          } catch (error) {
            console.error(error)
            return values.frames
          }
        },
        loadFrames: async () => {
          try {
            const response = await apiFetch('/api/frames')
            if (!response.ok) {
              throw new Error('Failed to fetch frames')
            }
            const data = await response.json()
            const framesDict = Object.fromEntries(
              (data.frames as FrameType[]).map((frame) => [
                frame.id,
                withStoredCloudScenes(sanitizeFrameForStore(frame), values.frames[frame.id]),
              ])
            )
            return framesDict
          } catch (error) {
            logApiError(error)
            return values.frames
          }
        },
      },
    ],
  })),
  reducers(() => ({
    // Whether the frame list has come back at least once — NOT whether it
    // contains anything. `framesLoaded` below means "has at least one frame",
    // which reads the same at a glance and is what gates the cloud workspace:
    // an account with no frames yet sat on "Loading..." forever, which is
    // exactly what a brand-new account sees. The loader swallows its own
    // errors, so success is the only outcome to listen for.
    framesEverLoaded: [
      false,
      {
        loadFramesSuccess: () => true,
      },
    ],
    // Per-frame confirm-in-flight flags and errors for the cloud's pending
    // banner. Keyed by String(id) — reducers index with the raw FrameId.
    cloudFramesConfirming: [
      {} as Record<FrameId, boolean>,
      {
        confirmCloudFrame: (state, { id }) => ({ ...state, [id]: true }),
        confirmCloudFrameFailure: (state, { id }) => ({ ...state, [id]: false }),
        loadFrameSuccess: (state) => (Object.keys(state).length > 0 ? {} : state),
      },
    ],
    // Which frames have had their cloud scenes fetched at least once. A frame
    // that is still fetching has an empty `scenes` for the same reason a frame
    // with none does, and the dashboard must not confuse the two.
    cloudFrameScenesLoaded: [
      {} as Record<FrameId, boolean>,
      {
        cloudFrameScenesSettled: (state, { id }) => (state[id] ? state : { ...state, [id]: true }),
      },
    ],
    cloudDeviceScenes: [
      {} as Record<FrameId, CloudDeviceScenes | null>,
      {
        setCloudDeviceScenes: (state, { id, deviceScenes }) => ({ ...state, [id]: deviceScenes }),
      },
    ],
    cloudOwnSceneCounts: [
      {} as Record<FrameId, number>,
      {
        setCloudOwnSceneCount: (state, { id, count }) => ({ ...state, [id]: count }),
      },
    ],
    // 'importing' | 'dismissing' while the banner's request is in flight.
    cloudDeviceScenesBusy: [
      {} as Record<FrameId, string>,
      {
        importCloudDeviceScenes: (state, { id }) => ({ ...state, [id]: 'importing' }),
        dismissCloudDeviceScenes: (state, { id }) => ({ ...state, [id]: 'dismissing' }),
        importCloudDeviceScenesSuccess: (state, { id }) => withoutFrameKey(state, id),
        cloudDeviceScenesFailure: (state, { id }) => withoutFrameKey(state, id),
        setCloudDeviceScenes: (state, { id }) => (state[id] === 'dismissing' ? withoutFrameKey(state, id) : state),
      },
    ],
    // What the last import did, as the lines the banner shows until closed.
    cloudDeviceScenesNotices: [
      {} as Record<FrameId, { lines: string[]; error: boolean }>,
      {
        importCloudDeviceScenes: (state, { id }) => withoutFrameKey(state, id),
        dismissCloudDeviceScenes: (state, { id }) => withoutFrameKey(state, id),
        clearCloudDeviceScenesNotice: (state, { id }) => withoutFrameKey(state, id),
        importCloudDeviceScenesSuccess: (state, { id, result }) => ({
          ...state,
          [id]: { lines: deviceScenesImportSummary(result), error: false },
        }),
        cloudDeviceScenesFailure: (state, { id, error, kept }) => ({
          ...state,
          [id]: { lines: [error], error: !kept },
        }),
      },
    ],
    cloudFrameConfirmErrors: [
      {} as Record<FrameId, string>,
      {
        confirmCloudFrame: (state, { id }) => {
          if (!(id in state)) {
            return state
          }
          const next = { ...state }
          delete next[id]
          return next
        },
        confirmCloudFrameFailure: (state, { id, error }) => ({ ...state, [id]: error }),
      },
    ],
    frames: [
      {} as Record<FrameId, FrameType>,
      {
        addFrame: (state, { frame }) => ({
          ...state,
          [frame.id]: sanitizeFrameForStore(frame),
        }),
        setCloudFrameScenes: (state, { id, scenes, sources }) => {
          const frame = state[id]
          if (!frame) return state
          return {
            ...state,
            [id]: sanitizeFrameForStore({
              ...frame,
              scenes,
              ...(sources ? { cloud_scene_sources: sources } : {}),
            }),
          }
        },
        setDeployWithAgent: (state, { id, deployWithAgent }) => {
          const frame = state[id]
          if (!frame) return state
          return {
            ...state,
            [id]: {
              ...frame,
              agent: { ...frame.agent, deployWithAgent },
            },
          }
        },
        setFrameArchived: (state, { id, archived }) => {
          const frame = state[id]
          if (!frame) return state
          return {
            ...state,
            [id]: {
              ...frame,
              archived,
            },
          }
        },
        setFrameLanAccess: (state, { id, lanAccess }) => {
          const frame = state[id]
          if (!frame) return state
          return { ...state, [id]: { ...frame, lan_access: lanAccess } }
        },
        renameFrame: (state, { id, name }) => {
          const frame = state[id]
          if (!frame) return state
          return {
            ...state,
            [id]: {
              ...frame,
              name,
            },
          }
        },
        [socketLogic.actionTypes.newFrame]: (state, { frame }) => ({
          ...state,
          // Cloud hub broadcasts are scene-less frameSummary rows too; keep
          // the hydrated tiles instead of blanking them until the next poll.
          [frame.id]: withStoredCloudScenes(sanitizeFrameForStore(frame), state[frame.id]),
        }),
        [socketLogic.actionTypes.updateFrame]: (state, { frame }) => ({
          ...state,
          [frame.id]: withStoredCloudScenes(
            sanitizeFrameForStore({
              // Secret leaves the broadcast strips from a block it sends
              // (agent, network, …) keep the browser's copy.
              ...mergeBroadcastFrame(state[frame.id], frame),
              // The socket broadcast carries the stored row; the derived
              // flash/memory layout only rides the REST read, so keep it.
              embedded:
                frame.embedded && state[frame.id]?.embedded?.layout && !frame.embedded.layout
                  ? { ...frame.embedded, layout: state[frame.id]?.embedded?.layout }
                  : (frame.embedded ?? state[frame.id]?.embedded),
            }),
            state[frame.id]
          ),
        }),
        [socketLogic.actionTypes.newLog]: (state, { log }) => {
          const frame = state[log.frame_id]
          if (!frame) {
            return state
          }
          const activeSceneId = activeSceneIdFromLogLine(log.line)
          if (!logUpdatesFrameActivity(log) && !activeSceneId) {
            return state
          }
          const currentLastLogAt = frame.last_log_at ? Date.parse(frame.last_log_at) : NaN
          const nextLastLogAt = Date.parse(log.timestamp)
          const shouldUpdateLastLogAt =
            Number.isFinite(nextLastLogAt) && (!Number.isFinite(currentLastLogAt) || currentLastLogAt < nextLastLogAt)
          if (!shouldUpdateLastLogAt && !activeSceneId) {
            return state
          }
          return {
            ...state,
            [log.frame_id]: {
              ...frame,
              ...(shouldUpdateLastLogAt ? { last_log_at: log.timestamp } : {}),
              ...(activeSceneId ? { active_scene_id: activeSceneId } : {}),
            },
          }
        },
        [socketLogic.actionTypes.deleteFrame]: (state, { id }) => {
          const newState = { ...state }
          delete newState[id]
          return newState
        },
      },
    ],
    archivedFramesExpanded: [
      false,
      { persist: true, storageKey: 'framesModel.archivedFramesExpanded' },
      {
        toggleArchivedFramesExpanded: (state) => !state,
      },
    ],
    inactiveFramesExpanded: [
      true,
      { persist: true, storageKey: 'framesModel.inactiveFramesExpanded' },
      {
        toggleInactiveFramesExpanded: (state) => !state,
      },
    ],
  })),
  selectors({
    framesList: [
      (s) => [s.frames],
      (frames: framesModelValues['frames']) => sortFrames(Object.values(frames)) as FrameType[],
    ],
    activeFramesList: [
      (s) => [s.frames],
      (frames: framesModelValues['frames']) =>
        sortFrames(Object.values(frames).filter((frame) => !frame.archived)) as FrameType[],
    ],
    archivedFramesList: [
      (s) => [s.frames],
      (frames: framesModelValues['frames']) =>
        sortFrames(Object.values(frames).filter((frame) => frame.archived)) as FrameType[],
    ],
    framesLoaded: [(s) => [s.frames], (frames: framesModelValues['frames']) => Object.keys(frames).length > 0],
  }),
  afterMount(({ actions, cache }) => {
    actions.loadFrames()
    // Cloud fleets change behind the SPA's back: enrollment is an HTTP call
    // into auth-web, and the hub only broadcasts a frame once it connects its
    // WebSocket — which a pending frame flashed from an SD image may not do
    // for minutes (or, unreachable, ever). Without a refresh the list stayed
    // frozen until a manual reload. A slow, tab-visible-only poll keeps it
    // honest; the websocket still delivers the fast-path updates. Backend
    // mode keeps its pure event-sourcing — its server owns every mutation.
    if (isCloudMode() && typeof window !== 'undefined') {
      cache.cloudFleetRefreshInterval = window.setInterval(() => {
        if (typeof document === 'undefined' || document.visibilityState === 'visible') {
          actions.loadFrames()
        }
      }, 15_000)
    }
  }),
  beforeUnmount(({ cache }) => {
    if (cache.cloudFleetRefreshInterval) {
      window.clearInterval(cache.cloudFleetRefreshInterval)
      cache.cloudFleetRefreshInterval = undefined
    }
  }),
  listeners(({ actions, values, cache }) => ({
    renderFrame: async ({ id }) => {
      longRunningTasksModel.actions.startTask({
        frameId: id,
        kind: 'render',
        title: 'Rendering frame',
        detail: 'Render request sent',
      })
      try {
        const frame = values.frames[id]
        let usbSucceeded = false
        if ((frame?.mode ?? 'rpios') === 'embedded' && embeddedUsbApiCanUse(id)) {
          try {
            await runEmbeddedUsbApiCommand(id, 'render', { timeoutMs: 10000 })
            usbSucceeded = true
          } catch (error) {
            // Stale/busy USB port — fall through to the HTTP event.
          }
        }
        if (!usbSucceeded) {
          // One canonical route on every control plane: the backend forwards
          // the event to the frame; the cloud's event shim maps it onto the
          // queued `render` verb.
          const response = await apiFetch(`/api/frames/${id}/event/render`, { method: 'POST' })
          if (!response.ok) {
            throw new Error('Failed to send render event')
          }
        }
      } catch (error) {
        longRunningTasksModel.actions.taskFailed({
          frameId: id,
          kind: 'render',
          detail: error instanceof Error ? error.message : 'Failed to render frame',
        })
        throw error
      }
    },
    // The built-in status screen is not in scenes.json, so it has no tile to
    // click — the frame's actions menu asks for it here. Activating it is the
    // same `setCurrentScene` event a scene tile sends (the cloud's shim maps
    // it onto the set_current_scene verb; an id nothing is assigned to stays a
    // plain select). It lives in this model rather than in controlLogic so the
    // frames home does not have to mount a per-frame logic, which would fetch
    // every frame's state — see FrameSceneTile.
    renderStatusScreen: async ({ id }) => {
      longRunningTasksModel.actions.startTask({
        frameId: id,
        kind: 'activate',
        sceneId: STATUS_SCREEN_SCENE_ID,
        title: 'Activating scene',
        detail: STATUS_SCREEN_SCENE_NAME,
      })
      try {
        const response = await apiFetch(`/api/frames/${id}/event/setCurrentScene`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sceneId: STATUS_SCREEN_SCENE_ID }),
        })
        if (!response.ok) {
          throw new Error('Failed to send scene activation event')
        }
        socketLogic.actions.updateFrame({ id, active_scene_id: STATUS_SCREEN_SCENE_ID } as FrameType)
        longRunningTasksModel.actions.finishTask({
          frameId: id,
          kind: 'activate',
          sceneId: STATUS_SCREEN_SCENE_ID,
          status: 'success',
          detail: STATUS_SCREEN_SCENE_NAME,
        })
      } catch (error) {
        longRunningTasksModel.actions.taskFailed({
          frameId: id,
          kind: 'activate',
          sceneId: STATUS_SCREEN_SCENE_ID,
          detail: error instanceof Error ? error.message : 'Failed to show the status screen',
        })
        throw error
      }
    },
    // Turn the panel itself off or back on, for the displays whose driver can
    // (workspaceSurfaces.displayPowerDevices). One POST of the runtime's own
    // `turnOff` / `turnOn` event — the same route every other event takes, so
    // the backend forwards it, the on-device admin API hands it to the event
    // channel, and the cloud's event shim maps it onto the queued
    // set_display_power verb. The device reports no display-power state back,
    // so this is fire-and-tell rather than a toggle showing which way it is.
    setDisplayPower: async ({ id, on }) => {
      const title = on ? 'Turning the display on' : 'Turning the display off'
      const taskId = `displayPower:${id}:${Date.now()}`
      longRunningTasksModel.actions.startTask({
        id: taskId,
        frameId: id,
        kind: 'displayPower',
        title,
        detail: 'Request sent',
      })
      try {
        const response = await apiFetch(`/api/frames/${id}/event/${on ? 'turnOn' : 'turnOff'}`, { method: 'POST' })
        if (!response.ok) {
          throw new Error(
            await frameActionErrorMessage(
              response,
              on ? 'Failed to turn the display on' : 'Failed to turn the display off'
            )
          )
        }
        longRunningTasksModel.actions.finishTask({
          taskId,
          frameId: id,
          kind: 'displayPower',
          // On the cloud the event becomes a queued set_display_power verb,
          // which a sleeping frame applies when it next dials in — saying
          // "display turned off" there would be a claim about a device this
          // request never reached.
          detail: isCloudMode()
            ? on
              ? 'Turn-on queued for the frame'
              : 'Turn-off queued for the frame'
            : on
              ? 'Display turned on'
              : 'Display turned off',
        })
      } catch (error) {
        longRunningTasksModel.actions.taskFailed({
          taskId,
          frameId: id,
          kind: 'displayPower',
          detail: error instanceof Error ? error.message : title,
        })
      }
    },
    deployFrame: async ({ id, fastDeploy, quiet, title, sceneId }) => {
      // Cloud: there is no /deploy or /fast_deploy (both 404). A cloud
      // frame's scenes are its assignments, so this pushes the assigned list
      // again as it stands (one set_scenes; the hub sends the frame what
      // changed), keeping the scene it shows. Never an uploadScenes of the
      // form: the cloud records that as a preview of the whole list, outside
      // the ledger. Edited scenes are saved and pushed by Save & Deploy
      // (frameLogic's cloudSaveAndDeploy). Fast and full are one thing here.
      if (isCloudMode()) {
        const taskId = deployTaskId(id, false)
        longRunningTasksModel.actions.startTask({
          id: taskId,
          frameId: id,
          kind: 'deploy',
          title: 'Pushing scenes',
          detail: 'Sending scenes to the frame',
          quiet,
        })
        try {
          const frame = values.frames[id]
          await pushCloudFrameSceneList(id, cloudDeployActiveSceneId(frame?.active_scene_id, frame?.scenes ?? []))
          longRunningTasksModel.actions.finishTask({
            taskId,
            frameId: id,
            kind: 'deploy',
            status: 'success',
            detail: 'Pushed. The frame applies the scenes as soon as it syncs.',
          })
        } catch (error) {
          // No rethrow: deployFrame is dispatched, never awaited, so a throw
          // here is only an unhandled rejection; the task toast is the
          // user-facing surfacing.
          longRunningTasksModel.actions.taskFailed({
            taskId,
            frameId: id,
            kind: 'deploy',
            detail: error instanceof Error ? error.message : 'Failed to push scenes',
          })
        }
        return
      }
      const taskId = deployTaskId(id, fastDeploy)
      longRunningTasksModel.actions.startTask({
        id: taskId,
        frameId: id,
        kind: 'deploy',
        title: title ?? (fastDeploy ? 'Deploying scenes & settings' : 'Deploying frame'),
        detail: title ? null : 'Deploy request sent',
        sceneId,
        quiet,
      })
      try {
        const response = fastDeploy
          ? await apiFetch(`/api/frames/${id}/fast_deploy${taskIdQuery(taskId)}`, { method: 'POST' })
          : await apiFetch(`/api/frames/${id}/deploy${taskIdQuery(taskId)}`, { method: 'POST' })
        if (!response.ok) {
          throw new Error(fastDeploy ? 'Failed to start the scenes & settings deploy' : 'Failed to start deploy')
        }
      } catch (error) {
        longRunningTasksModel.actions.taskFailed({
          taskId,
          frameId: id,
          kind: 'deploy',
          detail: error instanceof Error ? error.message : 'Failed to deploy frame',
        })
        throw error
      }
    },
    cancelDeploy: async ({ id }) => {
      const response = await apiFetch(`/api/frames/${id}/cancel_deploy`, { method: 'POST' })
      if (!response.ok) {
        throw new Error('Failed to cancel deploy')
      }
      longRunningTasksModel.actions.taskFailed({
        frameId: id,
        kind: 'deploy',
        detail: 'Deploy cancelled',
      })
    },
    // Stop, restart and reboot used to run with no outcome at all: stop
    // ignored the response and the other two threw out of a listener, which
    // is an unhandled rejection nobody sees. Each is a task toast now.
    stopFrame: async ({ id }) => {
      const taskId = `stop:${id}:${Date.now()}`
      longRunningTasksModel.actions.startTask({
        id: taskId,
        frameId: id,
        kind: 'stop',
        title: 'Stopping FrameOS',
        detail: 'Stop request sent',
      })
      try {
        const response = await apiFetch(`/api/frames/${id}/stop`, { method: 'POST' })
        if (!response.ok) {
          throw new Error(await frameActionErrorMessage(response, 'Failed to stop frame'))
        }
        longRunningTasksModel.actions.finishTask({ taskId, frameId: id, kind: 'stop', detail: 'FrameOS stopped' })
      } catch (error) {
        longRunningTasksModel.actions.taskFailed({
          taskId,
          frameId: id,
          kind: 'stop',
          detail: error instanceof Error ? error.message : 'Failed to stop frame',
        })
      }
    },
    restartFrame: async ({ id }) => {
      const taskId = `restart:${id}:${Date.now()}`
      longRunningTasksModel.actions.startTask({
        id: taskId,
        frameId: id,
        kind: 'restart',
        title: 'Restarting FrameOS',
        detail: 'Restart request sent',
      })
      try {
        try {
          // Canonical on both control planes; the cloud maps it onto the
          // queued `restart_runtime` verb.
          const response = await apiFetch(`/api/frames/${id}/restart`, { method: 'POST' })
          if (!response.ok) {
            throw new Error(await frameActionErrorMessage(response, 'Failed to restart frame'))
          }
        } catch (error) {
          // An embedded board that never joined Wi-Fi (or joined the wrong
          // network) has no reachable network path, but a connected USB serial
          // session can still reboot it.
          if (!(await restartEmbeddedFrameOverUsb(id, values.frames[id]))) {
            throw error
          }
        }
        longRunningTasksModel.actions.finishTask({
          taskId,
          frameId: id,
          kind: 'restart',
          detail: isCloudMode() ? 'Restart queued for the frame' : 'FrameOS restarting',
        })
      } catch (error) {
        longRunningTasksModel.actions.taskFailed({
          taskId,
          frameId: id,
          kind: 'restart',
          detail: error instanceof Error ? error.message : 'Failed to restart frame',
        })
      }
    },
    rebootFrame: async ({ id }) => {
      const taskId = `reboot:${id}:${Date.now()}`
      longRunningTasksModel.actions.startTask({
        id: taskId,
        frameId: id,
        kind: 'reboot',
        title: 'Rebooting device',
        detail: 'Reboot request sent',
      })
      try {
        try {
          // Canonical on both control planes; the cloud maps it onto the
          // queued `reboot` verb.
          const response = await apiFetch(`/api/frames/${id}/reboot`, { method: 'POST' })
          if (!response.ok) {
            throw new Error(await frameActionErrorMessage(response, 'Failed to reboot frame'))
          }
        } catch (error) {
          // On embedded frames restart and reboot are the same esp_restart().
          if (!(await restartEmbeddedFrameOverUsb(id, values.frames[id]))) {
            throw error
          }
        }
        longRunningTasksModel.actions.finishTask({
          taskId,
          frameId: id,
          kind: 'reboot',
          detail: isCloudMode() ? 'Reboot queued for the frame' : 'Device rebooting',
        })
      } catch (error) {
        longRunningTasksModel.actions.taskFailed({
          taskId,
          frameId: id,
          kind: 'reboot',
          detail: error instanceof Error ? error.message : 'Failed to reboot frame',
        })
      }
    },
    deployRemote: async ({ id, recompile, transport }) => {
      longRunningTasksModel.actions.startTask({
        frameId: id,
        kind: 'remoteDeploy',
        title: recompile ? 'Recompiling and deploying FrameOS Remote' : 'Deploying FrameOS Remote',
        detail: 'Remote deploy request sent',
      })
      try {
        const response = await apiFetch(`/api/frames/${id}/deploy_remote${remoteTaskQuery({ recompile, transport })}`, {
          method: 'POST',
        })
        if (!response.ok) {
          throw new Error('Failed to start remote deploy')
        }
      } catch (error) {
        longRunningTasksModel.actions.taskFailed({
          frameId: id,
          kind: 'remoteDeploy',
          detail: error instanceof Error ? error.message : 'Failed to deploy remote',
        })
        throw error
      }
    },
    restartRemote: async ({ id, transport }) => {
      longRunningTasksModel.actions.startTask({
        frameId: id,
        kind: 'remoteRestart',
        title: 'Restarting FrameOS Remote',
        detail: 'Remote restart request sent',
      })
      try {
        const response = await apiFetch(`/api/frames/${id}/restart_remote${remoteTaskQuery({ transport })}`, {
          method: 'POST',
        })
        if (!response.ok) {
          throw new Error('Failed to start remote restart')
        }
      } catch (error) {
        longRunningTasksModel.actions.taskFailed({
          frameId: id,
          kind: 'remoteRestart',
          detail: error instanceof Error ? error.message : 'Failed to restart remote',
        })
        throw error
      }
    },
    downloadSdCardImage: async ({ id }) => {
      const frame = values.frames[id]
      const sdImage = frame?.buildroot?.sdImage
      const downloadUrl = sdImage?.downloadUrl || `/api/frames/${id}/buildroot/sd_image/download`

      pendingSdCardImageDownloads.add(id)
      startSdCardImageProgress(id)
      longRunningTasksModel.actions.startTask({
        frameId: id,
        kind: 'buildrootImage',
        title: 'Preparing SD card image',
        detail:
          sdImage?.status === 'building' || sdImage?.status === 'queued'
            ? 'Checking image build status'
            : 'Image preparation started',
      })

      try {
        const response = await apiFetch(`/api/frames/${id}/buildroot/sd_image`, {
          method: 'POST',
        })
        if (!response.ok) {
          throw new Error('Failed to start SD card image generation')
        }
        const data = await response.json()
        if (data?.sdImage?.status === 'ready') {
          pendingSdCardImageDownloads.delete(id)
          stopSdCardImageProgress(id)
          startBrowserDownload(data.sdImage.downloadUrl || downloadUrl)
          longRunningTasksModel.actions.finishTask({
            frameId: id,
            kind: 'buildrootImage',
            status: 'success',
            detail: 'SD card image ready',
          })
          return
        }
        void pollSdCardImageStatus(id, downloadUrl)
      } catch (error) {
        pendingSdCardImageDownloads.delete(id)
        stopSdCardImageProgress(id)
        longRunningTasksModel.actions.taskFailed({
          frameId: id,
          kind: 'buildrootImage',
          detail: error instanceof Error ? error.message : 'Failed to build SD card image',
        })
        throw error
      }
    },
    applyEmbeddedFirmwareOta: async ({ id, quiet }) => {
      // The board pulls this backend's relay of the release manifest and
      // installs the signed release image for its flash layout if it runs an
      // older version; the request itself only reboots it into its updater.
      // Progress arrives as ota:backend log lines, which the backend folds
      // into the row's firmware_update: the status word, the tile and the
      // OTA card spin from it once the loadFrame below has refreshed the
      // queued verb.
      longRunningTasksModel.actions.startTask({
        frameId: id,
        kind: 'embeddedOta',
        title: 'Updating firmware over the air',
        detail: 'Asking the frame to check for a release',
        quiet,
      })

      try {
        const response = await apiFetch(`/api/frames/${id}/embedded/firmware/ota`, { method: 'POST' })
        if (!response.ok) {
          throw new Error(await responseErrorDetail(response, 'Failed to request the firmware update'))
        }
        const data = await response.json()
        longRunningTasksModel.actions.finishTask({
          frameId: id,
          kind: 'embeddedOta',
          status: 'success',
          detail: data?.message || 'Firmware update requested',
        })
        actions.loadFrame(id)
      } catch (error) {
        longRunningTasksModel.actions.taskFailed({
          frameId: id,
          kind: 'embeddedOta',
          detail: error instanceof Error ? error.message : 'Failed to request the firmware update',
        })
        actions.loadFrame(id)
        throw error
      }
    },
    updateFrameFirmware: async ({ id, quiet }) => {
      // The "Update firmware" menu entry, offered only for esp32 cloud
      // frames (FrameActionsMenu). One durable notify_update_available in
      // the queue; the device does the manifest fetch, signature check and
      // slot switch itself, so the toast finishes immediately — progress, if
      // any, arrives later as ota:cloud log lines.
      longRunningTasksModel.actions.startTask({
        frameId: id,
        kind: 'embeddedOta',
        title: 'Requesting firmware update',
        detail: 'Queueing the update notification',
        quiet,
      })
      try {
        await sendCloudFrameCommand(id, 'notify_update_available')
        longRunningTasksModel.actions.finishTask({
          frameId: id,
          kind: 'embeddedOta',
          status: 'success',
          detail: 'Update requested — the frame will check for new firmware and install it in the background',
        })
      } catch (error) {
        longRunningTasksModel.actions.taskFailed({
          frameId: id,
          kind: 'embeddedOta',
          detail: error instanceof Error ? error.message : 'Failed to request the firmware update',
        })
      }
    },
    [socketLogic.actionTypes.socketReconnected]: () => {
      // Frame state is event-sourced over the websocket; anything that
      // happened while disconnected (backend deploys drop the socket at
      // exactly the moment statuses change) was missed, so refetch.
      actions.loadFrames()
    },
    [longRunningTasksModel.actionTypes.finishTask]: ({ task }) => {
      // A backend deploy ends with the row's new baseline (frameos_version,
      // the Remote version once it reconnects) — but the update_frame that
      // carries it is the largest broadcast there is (scenes twice) and a
      // slow socket drops it. The "deploy completed" log line arrives after
      // the baseline is recorded, so re-read the row; the cloud deploy path
      // refetches on its own.
      if (task.kind === 'deploy' && task.status === 'success' && task.frameId && !isCloudMode()) {
        actions.loadFrame(task.frameId)
      }
    },
    [socketLogic.actionTypes.updateFrame]: ({ frame }) => {
      const sdImage = frame.buildroot?.sdImage
      if (sdImage && pendingSdCardImageDownloads.has(frame.id)) {
        if (sdImage.status === 'ready') {
          pendingSdCardImageDownloads.delete(frame.id)
          stopSdCardImageProgress(frame.id)
          startBrowserDownload(sdImage.downloadUrl || `/api/frames/${frame.id}/buildroot/sd_image/download`)
        } else if (sdImage.status === 'error' || sdImage.status === 'missing' || sdImage.status === 'stale') {
          pendingSdCardImageDownloads.delete(frame.id)
          stopSdCardImageProgress(frame.id)
          // A build can fail within a second of starting; this broadcast then
          // races the first status poll (which bails once the pending flag is
          // gone), so the failure must be surfaced here or nothing shows it.
          longRunningTasksModel.actions.taskFailed({
            frameId: frame.id,
            kind: 'buildrootImage',
            detail: sdImage.error || 'SD card image generation failed',
          })
        }
      }
    },
    setDeployWithAgent: async ({ id, deployWithAgent }) => {
      const frame = values.frames[id]
      if (!frame) return
      await apiFetch(`/api/frames/${id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agent: { ...frame?.agent, deployWithAgent } }),
      })
    },
    setFrameArchived: async ({ id, archived }) => {
      try {
        const response = await apiFetch(`/api/frames/${id}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ archived }),
        })
        if (!response.ok) {
          throw new Error('Failed to update frame archive status')
        }
      } catch (error) {
        console.error(error)
        actions.loadFrame(id)
      }
    },
    deleteFrame: async ({ id }) => {
      const response = await apiFetch(`/api/frames/${id}`, { method: 'DELETE' })
      // The cloud gates deletion behind a recent proof of credentials, like
      // revoking: send the user through /login/reauth and back to this page,
      // where they repeat the action with a fresh session.
      if (response.status === 403 && isCloudMode()) {
        const detail = (await response
          .clone()
          .json()
          .catch(() => ({}))) as { error?: string; reauth?: { path?: string } }
        if (detail.error === 'reauth_required') {
          const path = detail.reauth?.path ?? '/login/reauth'
          window.location.assign(`${path}?return_to=${encodeURIComponent(window.location.href)}`)
          return
        }
      }
      if (!response.ok) {
        // Navigating away regardless used to make a refused delete look
        // like it worked, with the frame still in the list a second later.
        const detail = (await response.json().catch(() => ({}))) as { detail?: string; error?: string }
        const taskId = `delete-frame:${id}:${Date.now()}`
        longRunningTasksModel.actions.startTask({ id: taskId, frameId: id, kind: 'save', title: 'Deleting frame' })
        longRunningTasksModel.actions.taskFailed({
          taskId,
          frameId: id,
          kind: 'save',
          detail: detail.detail ?? detail.error ?? `Failed to delete frame (${response.status})`,
        })
        return
      }
      // Exact segment match: '/frames/1' must not match '/frames/10'.
      if (new RegExp(`^/frames/${String(id)}(/|$)`).test(router.values.location.pathname)) {
        router.actions.push(urls.frames())
      }
      // The backend announces the deletion over its websocket (the reducer
      // listens for socketLogic.deleteFrame); the cloud has no such event, so
      // re-list to drop the row now instead of on the next 15 s poll.
      if (isCloudMode()) {
        actions.loadFrames()
      }
    },
    confirmCloudFrame: async ({ id }) => {
      try {
        const response = await apiFetch(`/api/frames/${id}/confirm`, { method: 'POST' })
        if (!response.ok) {
          const detail = (await response.json().catch(() => ({}))) as { error?: string }
          throw new Error(detail.error ?? `error_${response.status}`)
        }
        // The row flips to active server-side; refetch so the banner drops
        // and Save/scene pushes stop being refused with frame_not_active.
        actions.loadFrame(id)
      } catch (error) {
        console.error(error)
        actions.confirmCloudFrameFailure(id, error instanceof Error ? error.message : 'Failed to confirm the frame')
      }
    },
    importCloudDeviceScenes: async ({ id }) => {
      try {
        const result = await importCloudFrameDeviceScenes(id)
        actions.importCloudDeviceScenesSuccess(id, result)
      } catch (error) {
        console.error(error)
        actions.cloudDeviceScenesFailure(
          id,
          error instanceof Error ? error.message : 'Failed to import the scenes from this frame',
          error instanceof OwnScenesKeptError
        )
      }
      // Either way the listing is the truth now: the new assignments, and the
      // report's own status (a request that timed out may still have landed).
      actions.hydrateCloudFrameScenes(id, true)
    },
    dismissCloudDeviceScenes: async ({ id }) => {
      try {
        await dismissCloudFrameDeviceScenes(id)
        actions.setCloudDeviceScenes(id, null)
      } catch (error) {
        console.error(error)
        actions.cloudDeviceScenesFailure(
          id,
          error instanceof Error ? error.message : 'Failed to dismiss the scenes from this frame'
        )
      }
    },
    hydrateCloudFrameScenes: async ({ id, force }) => {
      if (!isCloudMode()) {
        return
      }
      if (cloudFrameSceneHydrationsInFlight.has(id)) {
        if (force) {
          cloudFrameSceneRehydrationsQueued.add(id)
        }
        return
      }
      const hydratedAt = cloudFrameScenesHydratedAt.get(id) ?? 0
      if (!force && Date.now() - hydratedAt < CLOUD_FRAME_SCENES_REFRESH_MS) {
        // Already fetched recently. The throttle map outlives a logic remount
        // while the reducer does not, so say so again rather than leave the
        // dashboard waiting for a hydration that will never run.
        actions.cloudFrameScenesSettled(id)
        return
      }
      cloudFrameSceneHydrationsInFlight.add(id)
      // Only those already waiting: whoever asks mid-pass gets the next one.
      const waiters = cloudFrameSceneHydrationWaiters.get(id) ?? []
      cloudFrameSceneHydrationWaiters.delete(id)
      try {
        const { scenes, sources, deviceScenes, ownSceneCount } = await fetchCloudFrameScenes(id)
        cloudFrameScenesHydratedAt.set(id, Date.now())
        const frame = values.frames[id]
        if (!frame) {
          return
        }
        if (JSON.stringify(values.cloudDeviceScenes[id] ?? null) !== JSON.stringify(deviceScenes)) {
          actions.setCloudDeviceScenes(id, deviceScenes)
        }
        if ((values.cloudOwnSceneCounts[id] ?? 0) !== ownSceneCount) {
          actions.setCloudOwnSceneCount(id, ownSceneCount)
        }
        // Only dispatch real changes: every write replaces the frame object,
        // which cascades into frameLogic's `frame` subscription (frame form
        // reset) and re-renders every tile — needless churn on a poll where
        // nothing moved.
        const sanitized = scenes.map((scene) => sanitizeScene(scene, frame))
        if (
          JSON.stringify(frame.scenes ?? []) !== JSON.stringify(sanitized) ||
          JSON.stringify(frame.cloud_scene_sources ?? {}) !== JSON.stringify(sources)
        ) {
          actions.setCloudFrameScenes(id, scenes, sources)
        }
      } catch (error) {
        console.error(error)
      } finally {
        cloudFrameSceneHydrationsInFlight.delete(id)
        actions.cloudFrameScenesSettled(id)
        waiters.forEach((resolve) => resolve())
        if (cloudFrameSceneRehydrationsQueued.delete(id)) {
          actions.hydrateCloudFrameScenes(id, true)
        }
      }
    },
    loadFrameSuccess: ({ frames }) => {
      if (isCloudMode()) {
        Object.values(frames).forEach((frame) => actions.hydrateCloudFrameScenes(frame.id))
      }
    },
    loadFramesSuccess: ({ frames }) => {
      if (isCloudMode()) {
        Object.values(frames).forEach((frame) => actions.hydrateCloudFrameScenes(frame.id))
      }
    },
    renameFrame: async ({ id, name }) => {
      try {
        // Canonical on both control planes: the backend updates the row; the
        // cloud updates frames.name and pushes set_settings {name} to
        // devices that accept it.
        const response = await apiFetch(`/api/frames/${id}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name }),
        })
        if (!response.ok) {
          throw new Error('Failed to rename frame')
        }
      } catch (error) {
        console.error(error)
        actions.loadFrame(id)
      }
    },
    [socketLogic.actionTypes.newLog]: ({ log }) => {
      if (log.type === 'webhook') {
        let parsed: any
        try {
          parsed = JSON.parse(log.line)
        } catch {
          // A malformed webhook line must not throw out of the listener (which
          // would skip the rest of the newLog listener chain for this action).
          return
        }
        const device = values.frames[log.frame_id]?.device ?? ''
        const dithered: Record<string, string> = cache.ditheredOnDevice ?? (cache.ditheredOnDevice = {})
        if (parsed.event === 'render:dither') {
          dithered[String(log.frame_id)] = device
        }
        if (renderLogRefreshesImage(parsed.event, device, dithered[String(log.frame_id)])) {
          entityImagesModel.actions.updateEntityImage(`frames/${log.frame_id}`, 'image')
        }
      }
    },
    [embeddedUsbLogsModel.actionTypes.appendUsbLog]: ({ log }) => {
      // A Pico thin client has no `usb_api image` to read the panel back with;
      // its picture is the backend's own render.
      if (!frameUsbConsoleHasRendererVerbs(values.frames[log.frame_id])) {
        return
      }
      if (log.type === 'usb' && usbLogLineIndicatesImageReady(log.line)) {
        scheduleEmbeddedUsbFrameImageRefresh(log.frame_id)
      }
    },
  })),
])
