import { activeFrameLayout, layoutScenes, scenesWithoutLayouts } from '../../utils/sceneLayouts'
import { useActions, useValues } from 'kea'
import { A } from 'kea-router'
import clsx from 'clsx'
import { useState } from 'react'
import type { CSSProperties, DragEvent } from 'react'
import {
  AdjustmentsHorizontalIcon,
  ArrowPathIcon,
  CalendarDaysIcon,
  ChartBarIcon,
  CheckCircleIcon,
  CheckIcon,
  CircleStackIcon,
  CommandLineIcon,
  DocumentTextIcon,
  PlayIcon,
  PlusIcon,
  SignalIcon,
  SparklesIcon,
  TrashIcon,
} from '@heroicons/react/24/outline'
import { HourglassIcon } from '../../components/HourglassIcon'

import { FrameConnectionDot } from '../../components/FrameConnectionDot'
import { FrameImage } from '../../components/FrameImage'
import {
  frameDeployProgress,
  frameFirmwareUpdateProgress,
  frameHost,
  frameIsHealthy,
  frameStatus,
  frameUpgradeIsQueued,
} from '../../decorators/frame'
import { framesModel } from '../../models/framesModel'
import { urls } from '../../urls'
import type { FrameScene, FrameType, ScheduledEvent } from '../../types'
import { scheduleRowTitle } from '../../utils/scheduleEvents'
import { scheduleRows } from '../../utils/scheduleLoops'
import { DeployProgressBar } from '../../components/DeployProgressBar'
import { frameLogic } from '../frame/frameLogic'
import { onlyAwaitingDeviceAck } from '../frame/frameDeployUtils'
import { HeaderMetrics } from '../frame/panels/Metrics/HeaderMetrics'
import { NimSceneTag } from '../frame/panels/Scenes/NimSceneTag'
import { NimScenesBanner } from '../frame/panels/Scenes/NimScenesBanner'
import { sceneCarriesNim } from '../../utils/sceneApps'
import { AiPromptBox } from './AiPromptBox'
import { sceneUpdatesLogic } from '../frame/panels/Scenes/sceneUpdatesLogic'
import { SceneUpdateBanner } from './SceneUpdateBanner'
import { ownScenesHint } from '../../utils/cloudDeviceScenes'
import { CloudDeviceScenesBanner } from './CloudDeviceScenesBanner'
import { CloudBackendOwnerBanner } from './CloudBackendOwnerBanner'
import { templatesLogic } from '../frame/panels/Templates/templatesLogic'
import { newFrameForm } from '../frames/newFrameForm'
import { FrameActionsMenu } from './FrameActionsMenu'
import { FrameImageOverlayControls } from './FrameImageOverlayControls'
import { DeployToFrameIcon, FrameChangeStatusIcon } from './FrameChangeStatusIcon'
import { FrameLocalDeployMenu } from './FrameLocalDeployMenu'
import { FrameMetricAlertIndicator } from './FrameMetricAlertIndicator'
import { WorkspaceSceneDropDown } from './WorkspaceSceneDropDown'
import { ScenePreviewRow } from './ScenePreviewRow'
import {
  FRAMEOS_TEMPLATE_DRAG_TYPE,
  getFrameosSceneDragData,
  getFrameosTemplateDragData,
  hasFrameosSceneListDragData,
  setFrameosSceneDragData,
} from './sceneDrag'
import { sceneTileSummaryLabel } from './sceneTileLabels'
import { frameSceneStorage, sceneSizeLabel } from '../../utils/frameSceneStorage'
import { SceneDependencyConnector } from './SceneDependencyConnector'
import { SceneLinkedTag } from './SceneLinkedTag'
import {
  LAYOUTS_GROUP_EXPANSION_PATH,
  layoutsGroupExpansionKey,
  sceneChildExpansionKey,
  sceneChildExpansionPath,
  workspaceLogic,
} from './workspaceLogic'
import { closeSplitGenerator } from './splitScreenLayoutLogic'
import { isInFrameAdminMode } from '../../utils/frameAdmin'
import { STATUS_SCREEN_SCENE_ID, STATUS_SCREEN_SCENE_NAME, sceneIdsRefer } from '../../utils/systemScenes'
import {
  frameChangeDrawerKind,
  frameMenuActionIsAllowed,
  sceneToolPanelDisabledReason,
  sceneToolPanelIsAllowed,
  workspaceMode,
} from './workspaceSurfaces'
import { buildSceneDependencyEntries, buildSceneDependencyGraph } from './sceneDependencyGrouping'
import { sortScenesAlphabetically } from '../../utils/sortScenes'
import { sceneIconOf } from '../../utils/sceneIcon'
import { confirmDialog } from '../../utils/confirmDialogLogic'

/** Scene drawer selection for "whatever the frame is showing", used while the active scene is unknown. */
export const livePreviewSceneId = '__live_preview__'
const activeSurfaceClassName = 'frameos-active-surface'
const selectedSurfaceClassName = 'frameos-selected-surface'
const sceneTileWidthRem = 9
const sceneTileGapRem = 1
const framePreviewMaxHeightRem = 32
const framePreviewMaxWidthRem = sceneTileWidthRem * 2 + sceneTileGapRem
const sceneToolButtons = [
  { label: 'Settings', panel: 'settings', icon: AdjustmentsHorizontalIcon },
  { label: 'Schedule', panel: 'schedule', icon: CalendarDaysIcon },
  { label: 'Logs', panel: 'logs', icon: DocumentTextIcon },
  { label: 'Metrics', panel: 'metrics', icon: ChartBarIcon },
  { label: 'Files', panel: 'assets', icon: CircleStackIcon },
  { label: 'Terminal', panel: 'terminal', icon: CommandLineIcon },
  { label: 'Ping', panel: 'ping', icon: SignalIcon },
] as const

interface FrameDashboardSurfaceProps {
  frame: FrameType
  scenes: FrameScene[]
  totalScenes?: number
  archived?: boolean
  frameMatchesSearch?: boolean
  sectionId?: string
  showSceneMenus?: boolean
  /** The AI box at the top of the page, above the frame's header (a
   * frame's own page; the frames home has it in the shell's top bar). */
  showAiBox?: boolean
}

export function sceneIsActive(scene: FrameScene, currentSceneId: string | null | undefined): boolean {
  return sceneIdIsActive(scene.id, currentSceneId)
}

function sceneIdIsActive(sceneId: string, currentSceneId: string | null | undefined): boolean {
  return sceneIdsRefer(sceneId, currentSceneId)
}

function frameDisplayDimensions(frame: FrameType): { width: number; height: number } | null {
  if (!frame.width || !frame.height) {
    return null
  }
  return frame.rotate === 90 || frame.rotate === 270
    ? { width: frame.height, height: frame.width }
    : { width: frame.width, height: frame.height }
}

function framePreviewSizing(frame: FrameType): { imageStyle: CSSProperties; cardStyle: CSSProperties } | null {
  const dimensions = frameDisplayDimensions(frame)
  if (!dimensions || dimensions.width <= 0 || dimensions.height <= 0) {
    return null
  }

  const ratio = dimensions.width / dimensions.height
  const maxWidth = Math.min(framePreviewMaxWidthRem, framePreviewMaxHeightRem * ratio)

  return {
    imageStyle: { aspectRatio: `${dimensions.width} / ${dimensions.height}` },
    cardStyle: { maxWidth: `${maxWidth.toFixed(3)}rem` },
  }
}

function sceneDisplayName(scene: FrameScene | null | undefined, fallback = 'Untitled scene'): string {
  return scene?.name || fallback
}

function scheduleTimeLabel(event: ScheduledEvent): string {
  return `${String(event.hour).padStart(2, '0')}:${String(event.minute).padStart(2, '0')}`
}

function eventRunsOnDate(event: ScheduledEvent, date: Date): boolean {
  const weekday = event.weekday || 0
  const jsDay = date.getDay()
  const mondayBasedDay = jsDay === 0 ? 7 : jsDay

  if (!weekday) {
    return true
  }
  if (weekday === 8) {
    return mondayBasedDay >= 1 && mondayBasedDay <= 5
  }
  if (weekday === 9) {
    return mondayBasedDay === 6 || mondayBasedDay === 7
  }
  return weekday === mondayBasedDay
}

function nextScheduledEvent(
  schedule: FrameType['schedule'],
  now = new Date()
): { event: ScheduledEvent; date: Date } | null {
  if (!schedule || schedule.disabled) {
    return null
  }

  let next: { event: ScheduledEvent; date: Date } | null = null
  const enabledEvents = (schedule.events ?? []).filter((event) => !event.disabled)

  for (let dayOffset = 0; dayOffset < 14; dayOffset++) {
    const day = new Date(now)
    day.setHours(0, 0, 0, 0)
    day.setDate(day.getDate() + dayOffset)

    for (const event of enabledEvents) {
      if (!eventRunsOnDate(event, day)) {
        continue
      }

      const hour = Number(event.hour)
      const minute = Number(event.minute)
      if (!Number.isFinite(hour) || !Number.isFinite(minute)) {
        continue
      }

      const date = new Date(day)
      date.setHours(hour, minute, 0, 0)
      if (date.getTime() <= now.getTime()) {
        continue
      }
      if (!next || date.getTime() < next.date.getTime()) {
        next = { event, date }
      }
    }
  }

  return next
}

function scheduleDatePrefix(date: Date, now = new Date()): string {
  const today = new Date(now)
  today.setHours(0, 0, 0, 0)
  const target = new Date(date)
  target.setHours(0, 0, 0, 0)
  const daysAway = Math.round((target.getTime() - today.getTime()) / 86400000)

  if (daysAway === 0) {
    return 'scheduled at'
  }
  if (daysAway === 1) {
    return 'scheduled tomorrow at'
  }
  return `scheduled ${target.toLocaleDateString(undefined, { weekday: 'long' })} at`
}

function FramePreviewPanel({ frame, scenes }: { frame: FrameType; scenes: FrameScene[] }): JSX.Element {
  const { sceneControlSelection } = useValues(workspaceLogic)
  const { openLiveSceneControl } = useActions(workspaceLogic)
  const previewSizing = framePreviewSizing(frame)
  const activeSceneId = frame.active_scene_id || null
  const liveSceneControlId = activeSceneId || livePreviewSceneId
  const activeScene = scenes.find((scene) => sceneIsActive(scene, activeSceneId))
  const previewSelected =
    sceneControlSelection?.frameId === frame.id &&
    // A drawer opened before the active scene was known keeps the
    // placeholder id after the scene resolves: still this card's selection.
    (sceneControlSelection.sceneId === livePreviewSceneId ||
      (!!activeSceneId && sceneIdIsActive(sceneControlSelection.sceneId, activeSceneId))) &&
    sceneControlSelection.source === 'preview'
  const nextSchedule = nextScheduledEvent(frame.schedule)
  const nextScheduleTitle = nextSchedule
    ? scheduleRowTitle(
        scheduleRows(frame.schedule?.events ?? []).find(
          ({ first, loop }) => first === nextSchedule.event || loop?.includes(nextSchedule.event)
        ) ?? { id: nextSchedule.event.id, first: nextSchedule.event, loop: null },
        (sceneId) => scenes.find((scene) => scene.id === sceneId)?.name
      )
    : null
  const openLivePreview = (): void => {
    openLiveSceneControl(frame.id, liveSceneControlId)
  }

  return (
    <div
      className={clsx(
        'frameos-card group relative w-full min-w-0 justify-self-start overflow-hidden rounded-lg border bg-white text-left transition hover:-translate-y-0.5',
        previewSelected
          ? selectedSurfaceClassName
          : 'border-white/90 shadow-xl shadow-slate-300/35 hover:shadow-2xl hover:shadow-slate-300/45'
      )}
      style={previewSizing?.cardStyle ?? { maxWidth: `${framePreviewMaxWidthRem}rem` }}
    >
      <div
        className={clsx(
          'frameos-card-media relative flex w-full min-h-0 items-center justify-center bg-slate-100',
          !previewSizing && 'h-64 max-h-[32rem]'
        )}
        style={previewSizing?.imageStyle}
      >
        <FrameImage
          frameId={frame.id}
          refreshable={false}
          objectFit="contain"
          className="h-full w-full rounded-none"
          wasmFallback={activeScene ? { sceneId: activeScene.id } : undefined}
        />
        <button
          type="button"
          aria-label="Open scene preview"
          onClick={openLivePreview}
          className="absolute inset-0 z-[1] focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
        />
        <FrameImageOverlayControls frame={frame} />
      </div>
      <div className="frameos-divider border-t border-slate-200/80 px-3 py-3">
        <div className="min-w-0 text-sm">
          <div className="frameos-strong truncate font-semibold text-slate-800">
            {activeScene
              ? sceneDisplayName(activeScene)
              : activeSceneId === STATUS_SCREEN_SCENE_ID
                ? STATUS_SCREEN_SCENE_NAME
                : 'current image'}
          </div>
          {nextSchedule ? (
            <div className="frameos-muted mt-1 truncate text-xs text-slate-500">
              {`${scheduleDatePrefix(nextSchedule.date)} ${scheduleTimeLabel(
                nextSchedule.event
              )}: ${nextScheduleTitle}`}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}

// The header's right side: the metric chips alone, flush right.
function FrameHeaderActions({ frame }: { frame: FrameType }): JSX.Element {
  return (
    <div className="frame-header-actions ml-auto flex min-w-0 max-w-full items-center justify-end">
      <HeaderMetrics frameId={frame.id} />
    </div>
  )
}

// The frame's own actions at the head of the scenes row, the size of the
// panel shortcuts after them: re-render what shows, then the "…" menu.
const sceneRowIconButtonClassName =
  'frameos-secondary-button inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white/80 !px-0 !py-0 text-slate-700 shadow-sm transition hover:bg-white focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400'

/** A checkbox drawn as an icon: an empty box, ticked while `checked`. */
function CheckboxIcon({ checked, className }: { checked: boolean; className?: string }): JSX.Element {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      className={className}
      aria-hidden="true"
    >
      <rect x="3.75" y="3.75" width="16.5" height="16.5" rx="3" />
      {checked ? (
        <path d="M7.5 12.25l3 3 6-6.5" strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.25} />
      ) : null}
    </svg>
  )
}

function FrameSceneRowActions({ frame, archived }: { frame: FrameType; archived?: boolean }): JSX.Element {
  const { renderFrame } = useActions(framesModel)
  // Same gate as the "…" menu's Re-render entry (workspaceSurfaces): the
  // verb exists on every control plane but not for a virtual frame.
  const canRender = frameMenuActionIsAllowed(workspaceMode(), 'render', frame)

  return (
    <>
      {canRender ? (
        <button
          type="button"
          title="Re-render the current scene"
          aria-label="Re-render the current scene"
          onClick={() => renderFrame(frame.id)}
          className={sceneRowIconButtonClassName}
        >
          <PlayIcon className="h-4 w-4" />
        </button>
      ) : null}
      <FrameActionsMenu frame={frame} archived={archived} buttonColor="none" className={sceneRowIconButtonClassName} />
    </>
  )
}

function FrameDashboardHeader({ frame, archived }: { frame: FrameType; archived?: boolean }): JSX.Element {
  const healthy = frameIsHealthy(frame)
  const connected = (frame.active_connections ?? 0) > 0
  const inFrameAdminMode = isInFrameAdminMode()

  return (
    <div className="frame-dashboard-header mb-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <div className="group flex min-w-[14rem] flex-1 items-center gap-3">
        {inFrameAdminMode ? (
          <FrameLocalDeployMenu
            frameId={frame.id}
            buttonTitle="Frame actions"
            buttonClassName="frameos-icon-tile flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-white/70 !px-0 !py-0 text-slate-700 shadow-sm transition"
            buttonContent={<DeployToFrameIcon className="h-7 w-7" />}
          />
        ) : !frameMenuActionIsAllowed(workspaceMode(), 'deploy', frame) ? null : (
          <FrameChangeStatusIcon frameId={frame.id} variant="dashboard" />
        )}
        <div className="min-w-0">
          <div className="flex min-w-0 items-center gap-2">
            <A
              href={urls.frame(frame.id, 'overview')}
              className="min-w-0 rounded-xl transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
            >
              <h2
                data-workspace-frame-title={frame.id}
                className="frameos-strong truncate text-2xl font-bold tracking-normal text-slate-950"
              >
                {frame.name || frameHost(frame)}
              </h2>
            </A>
            <FrameMetricAlertIndicator frame={frame} className="h-5 w-5" />
            {(frame.nim_scene_count ?? 0) > 0 ? (
              <NimSceneTag count={frame.nim_scene_count} className="!px-2 !py-0.5 !text-[11px] normal-case" />
            ) : null}
            {archived ? (
              <span className="rounded-full bg-slate-200 px-2 py-0.5 text-xs font-semibold text-slate-500">
                Archived
              </span>
            ) : null}
            {frame.access === 'guest' ? (
              // Somebody else's frame (the cloud's sharing): say whose.
              <span
                title="This frame is shared with you. You can change its scenes and settings; deleting and sharing it are its owner's."
                className="shrink-0 rounded-full bg-sky-100 px-2 py-0.5 text-xs font-semibold text-sky-700"
              >
                {frame.shared_by?.name ? `Shared by ${frame.shared_by.name}` : 'Shared with you'}
              </span>
            ) : null}
            {connected ? (
              <FrameConnectionDot
                title={healthy ? 'Frame is healthy and FrameOS Remote connected' : 'FrameOS Remote connected'}
              />
            ) : healthy ? (
              <span title="Frame is healthy" className="h-2.5 w-2.5 rounded-full bg-emerald-400" />
            ) : null}
          </div>
          <FrameDashboardStatusLine frame={frame} />
        </div>
      </div>
      <FrameHeaderActions frame={frame} />
    </div>
  )
}

// The small "waiting" clock in the bottom-right corner of the status word.
function QueuedMarker(): JSX.Element {
  return (
    <HourglassIcon
      className="pointer-events-none absolute -bottom-0.5 right-0 h-3 w-3 text-amber-500"
      aria-label="queued"
    />
  )
}

// The spinner after "updating firmware 42%": the device is downloading or
// rebooting into an update right now, and the word alone read like one more
// static state next to "waiting to sync".
function UpdatingMarker(): JSX.Element {
  return (
    <ArrowPathIcon
      className="pointer-events-none ml-1 inline h-3.5 w-3.5 animate-spin align-[-2px] text-amber-500"
      aria-label="updating"
    />
  )
}

function FrameDashboardStatusLine({ frame }: { frame: FrameType }): JSX.Element {
  const { undeployedChangeDetails, undeployedChanges, unsavedChanges } = useValues(frameLogic({ frameId: frame.id }))
  const { openFrameChangeDrawer } = useActions(workspaceLogic)
  const onlyFrameosUpgrade =
    !unsavedChanges &&
    undeployedChangeDetails.length > 0 &&
    undeployedChangeDetails.every((change) => change.frameosVersionChange || change.remoteVersionChange)
  // On the cloud, undeployed changes mean the last push is queued and still
  // unacked by the device — it applies by itself when the frame syncs, so
  // "deploy now" would ask for a click that changes nothing.
  //
  // "upgrade queued": the owner already asked for the upgrade and the
  // notify_update_available verb is waiting for a frame that is asleep (or
  // off) — offering "upgrade" again reads as if the first click was lost.
  const upgradeQueued = onlyFrameosUpgrade && frameUpgradeIsQueued(frame)
  // The last push is queued and unacked, and nothing else is pending: the
  // same hourglass as a queued upgrade, since both mean "the frame will".
  const awaitingAck = !unsavedChanges && onlyAwaitingDeviceAck(undeployedChangeDetails)
  const queued = upgradeQueued || awaitingAck
  // The device's own word while a firmware update runs (hub-folded ota
  // lines): a download in progress is the one thing happening on this
  // frame, so it outranks "upgrade queued" and "waiting to sync".
  const firmwareProgress = frameFirmwareUpdateProgress(frame)
  const firmwareUpdating = firmwareProgress?.kind === 'running'
  // The deploy / update / restart in flight replaces the status word and
  // its "last seen" with the bar (same view as the sidebar row).
  const deployProgress = frameDeployProgress(frame)
  const changeLabel = unsavedChanges
    ? 'unsaved'
    : firmwareProgress
      ? firmwareProgress.label
      : upgradeQueued
        ? 'upgrade queued'
        : onlyFrameosUpgrade
          ? 'upgrade'
          : undeployedChanges
            ? workspaceMode() === 'cloud'
              ? 'waiting to sync'
              : 'deploy now'
            : 'up to date'
  const frameIsUpToDate = !unsavedChanges && !undeployedChanges
  // Same predicate as the deploy tile above and the "…" menu: this link is
  // one more way into the deploy dialog, so it exists exactly where that
  // dialog does. Unsaved changes open that dialog too (listed at its top);
  // only a plane without it falls back to the standalone unsaved drawer.
  const drawerKind = frameChangeDrawerKind(frame, unsavedChanges)
  const canOpenDrawer = drawerKind === 'unsaved' || frameMenuActionIsAllowed(workspaceMode(), 'deploy', frame)

  return (
    <div className="frameos-muted truncate text-sm text-slate-500">
      {canOpenDrawer ? (
        <button
          type="button"
          onClick={() => openFrameChangeDrawer(frame.id, drawerKind)}
          className={clsx(
            'frameos-change-status-link relative rounded font-medium hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400',
            frameIsUpToDate ? 'frameos-change-status-link--up-to-date' : null,
            queued && !firmwareUpdating ? 'pr-3' : null
          )}
          title={
            firmwareProgress
              ? firmwareProgress.title
              : upgradeQueued
                ? 'The upgrade is queued and applies when the frame next wakes'
                : awaitingAck
                  ? 'The last push is queued and applies when the frame next syncs'
                  : undefined
          }
        >
          {changeLabel}
          {firmwareUpdating ? <UpdatingMarker /> : queued ? <QueuedMarker /> : null}
        </button>
      ) : (
        <span className={clsx('relative font-medium', queued && !firmwareUpdating ? 'pr-3' : null)}>
          {changeLabel}
          {firmwareUpdating ? <UpdatingMarker /> : queued ? <QueuedMarker /> : null}
        </span>
      )}
      <span> - </span>
      {deployProgress ? (
        <span className="inline-flex max-w-[16rem] items-center gap-2 align-middle">
          <DeployProgressBar progress={deployProgress} className="min-w-[8rem] flex-1" />
        </span>
      ) : (
        frameStatus(frame)
      )}
    </div>
  )
}

function FrameSceneTile({
  frame,
  scene,
  scenes,
  active,
  highlighted,
  showMenu,
  childSceneCount,
  childrenExpanded,
  nested,
  linkedBy,
  onToggleChildren,
  multiSelectEnabled,
  multiSelected,
  onToggleMultiSelected,
}: {
  frame: FrameType
  scene: FrameScene
  scenes: FrameScene[]
  active: boolean
  highlighted: boolean
  showMenu?: boolean
  childSceneCount?: number
  childrenExpanded?: boolean
  nested?: boolean
  /** The scenes that show this one (a split's panels): marked on the tile. */
  linkedBy?: FrameScene[]
  onToggleChildren?: () => void
  multiSelectEnabled?: boolean
  multiSelected?: boolean
  onToggleMultiSelected?: () => void
}): JSX.Element {
  const { openSceneControl } = useActions(workspaceLogic)
  const { hideForm } = useActions(newFrameForm)
  // sceneUpdatesLogic and not scenesLogic: these tiles render on the frames
  // home, and scenesLogic would mount controlLogic, which fetches frame state.
  const { sceneUpdateVersions, updatingSceneIds } = useValues(sceneUpdatesLogic({ frameId: frame.id }))
  const carriesNim = sceneCarriesNim(scene)
  // Also while the update runs: the banner is what spins until it has landed.
  const updateVersion = sceneUpdateVersions[scene.id] || updatingSceneIds[scene.id]
  const hasChildScenes = (childSceneCount ?? 0) > 0
  const linked = !nested && (linkedBy?.length ?? 0) > 0

  const handleTileClick = (): void => {
    if (multiSelectEnabled) {
      onToggleMultiSelected?.()
      return
    }
    handleOpenSceneControl()
  }

  const handleOpenSceneControl = (): void => {
    hideForm()
    openSceneControl(frame.id, scene.id)
  }

  const buttonContent = (
    <>
      <div className="frameos-card-media relative flex min-h-0 flex-1 items-center justify-center bg-slate-100">
        <FrameImage
          frameId={frame.id}
          sceneId={scene.id}
          thumb
          refreshable={false}
          objectFit="cover"
          className="h-full w-full rounded-none"
          wasmFallback={{ sceneId: scene.id }}
          placeholderIcon={sceneIconOf(scene)}
        />
      </div>
      <div className="w-full px-3 py-2">
        <div className="frameos-strong truncate text-sm font-semibold text-slate-900">
          {scene.name || 'Untitled scene'}
        </div>
        <div className="frameos-muted mt-0.5 flex min-w-0 gap-2 text-xs text-slate-500">
          <span className="min-w-0 truncate">{sceneTileSummaryLabel(scene)}</span>
          {/* Its own slot: a long summary truncates, the size never does. */}
          {frameSceneStorage(frame) ? (
            <span className="ml-auto shrink-0 tabular-nums">{sceneSizeLabel(scene, frame)}</span>
          ) : null}
        </div>
      </div>
    </>
  )

  const tile = (
    <div
      draggable={!multiSelectEnabled}
      data-workspace-scene-tile={scene.id}
      data-workspace-scene-tile-frame={frame.id}
      onDragStart={(event) => setFrameosSceneDragData(event.dataTransfer, scene.id)}
      className={clsx(
        'frameos-card group relative z-[1] h-36 w-36 shrink-0 overflow-hidden rounded-lg border bg-white text-left transition hover:-translate-y-0.5 focus-within:ring-2 focus-within:ring-blue-400',
        nested && 'frameos-scene-child-tile',
        highlighted || (multiSelectEnabled && multiSelected)
          ? selectedSurfaceClassName
          : 'border-white/90 shadow-lg shadow-slate-300/35 hover:shadow-xl hover:shadow-slate-300/50'
      )}
    >
      <button type="button" onClick={handleTileClick} className="flex h-full w-full flex-col">
        {buttonContent}
      </button>
      {multiSelectEnabled ? (
        <div className="pointer-events-none absolute right-2 top-2 z-20">
          <div
            className={clsx(
              'flex h-6 w-6 items-center justify-center rounded-md border-2 shadow-sm backdrop-blur-sm transition',
              multiSelected
                ? 'frameos-primary-fill border-transparent text-white'
                : 'border-slate-400 bg-white/80 text-transparent'
            )}
          >
            <CheckIcon className="h-4 w-4" />
          </div>
        </div>
      ) : null}
      {carriesNim || active || updateVersion || linked ? (
        <div className="pointer-events-none absolute left-1 top-1 z-10 flex max-w-[calc(100%-2.75rem)] flex-col items-start gap-1">
          {/* First: the one flag here that asks for something. */}
          {updateVersion && !multiSelectEnabled ? (
            <SceneUpdateBanner frameId={frame.id} sceneId={scene.id} size="small" />
          ) : null}
          {carriesNim ? (
            <div className="pointer-events-auto">
              <NimSceneTag
                frameId={frame.id}
                sceneId={scene.id}
                className="!bg-white/95 !border-slate-500/45 !px-1.5 !py-0 !text-[9px] !font-semibold !leading-4 !text-slate-700 shadow-sm backdrop-blur-sm"
              />
            </div>
          ) : null}
          {active ? (
            <div className="frameos-primary-fill rounded-full px-2 py-0.5 text-[11px] font-semibold text-white shadow-sm">
              Active
            </div>
          ) : null}
          {linked ? <SceneLinkedTag parents={linkedBy ?? []} className="pointer-events-auto" /> : null}
        </div>
      ) : null}
      {hasChildScenes && !multiSelectEnabled ? (
        <button
          type="button"
          aria-label={`${childrenExpanded ? 'Hide' : 'Show'} ${childSceneCount} nested ${
            childSceneCount === 1 ? 'scene' : 'scenes'
          }`}
          aria-expanded={childrenExpanded}
          onClick={(event) => {
            event.stopPropagation()
            onToggleChildren?.()
          }}
          className="frameos-scene-child-toggle absolute right-0 top-0 z-20 flex h-8 min-w-8 items-center justify-center rounded-lg px-2 text-xs font-bold shadow-sm backdrop-blur-sm transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
        >
          {childrenExpanded ? '-' : '+'}
          {childSceneCount}
        </button>
      ) : null}
      {showMenu && !multiSelectEnabled ? (
        <WorkspaceSceneDropDown
          frame={frame}
          scene={scene}
          scenes={scenes}
          horizontal
          buttonColor="none"
          className={clsx(
            'absolute right-0 z-10 flex h-8 w-8 items-center justify-center rounded-lg bg-white/70 !px-0 !py-0 text-slate-500/80 shadow-sm backdrop-blur-sm transition hover:bg-white/95 hover:text-slate-700',
            hasChildScenes ? 'top-9' : 'top-0'
          )}
        />
      ) : null}
    </div>
  )

  if (!nested) {
    return tile
  }

  return (
    <div className="relative h-36 w-36 shrink-0">
      <SceneDependencyConnector />
      {tile}
    </div>
  )
}

export function FrameAddSceneTile({
  frame,
  compact = false,
  newLayout = false,
}: {
  frame: FrameType
  compact?: boolean
  /** The Layouts group's tile: straight to the starters. */
  newLayout?: boolean
}): JSX.Element {
  const { templateDrawerFrameId, templateDrawerPage } = useValues(workspaceLogic)
  const { hideForm } = useActions(newFrameForm)
  const { closeSceneControl, openTemplateDrawer } = useActions(workspaceLogic)
  const active = templateDrawerFrameId === frame.id && newLayout === (templateDrawerPage === 'layouts')

  return (
    <button
      type="button"
      {...(newLayout
        ? { 'data-workspace-new-layout-tile': frame.id }
        : { 'data-workspace-add-scene-tile': frame.id, 'data-workspace-add-scene-tile-frame': frame.id })}
      onClick={() => {
        hideForm()
        closeSceneControl()
        closeSplitGenerator(frame.id)
        openTemplateDrawer(frame.id, newLayout ? 'layouts' : 'actions')
      }}
      className={clsx(
        'frameos-primary-hover-text frameos-add-scene-hover frameos-card group flex shrink-0 flex-col items-center justify-center gap-3 rounded-lg border border-dashed bg-white/55 text-center text-slate-500 shadow-sm transition hover:-translate-y-0.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400',
        'frameos-add-scene-tile',
        active ? activeSurfaceClassName : 'border-slate-300 hover:shadow-lg hover:shadow-slate-300/35',
        compact ? 'h-36 w-36' : 'min-h-36 w-full max-w-40 min-w-0'
      )}
    >
      <span className="frameos-primary-hover-text frameos-icon-tile flex h-12 w-12 items-center justify-center rounded-full bg-white/80 text-slate-400 shadow-sm transition">
        <PlusIcon className="h-7 w-7" />
      </span>
      <span className="frameos-strong text-center text-sm font-semibold text-slate-700">
        {newLayout ? 'New layout' : 'Add scene'}
      </span>
    </button>
  )
}

/**
 * Cloud frames arrive from /api/frames without their scenes; those are fetched
 * per frame straight after (framesModel's hydrateCloudFrameScenes). In between,
 * `scenes` is empty for the same reason it is empty on a frame that genuinely
 * has none — and the blank-frame hint told everyone their frames were empty
 * every time the page loaded. This holds the space until the fetch settles.
 */
function LoadingFrameScenesHint(): JSX.Element {
  return (
    <div className="frameos-empty flex h-40 min-w-64 items-center justify-center rounded-lg border border-dashed border-slate-300 bg-white/45 px-6 text-center text-sm font-medium text-slate-500">
      Loading scenes…
    </div>
  )
}

function BlankFrameSceneHint({ frame }: { frame: FrameType }): JSX.Element {
  const { cloudDeviceScenes, cloudOwnSceneCounts } = useValues(framesModel)
  const ownScenes = cloudOwnSceneCounts[frame.id] ?? 0
  const className =
    'frameos-blank-frame-scene-hint mb-4 rounded-lg border border-amber-200 bg-amber-100 px-4 py-3 text-sm font-medium leading-5 text-amber-950 shadow-sm'
  if (ownScenes > 0) {
    return <div className={className}>{ownScenesHint(ownScenes, cloudDeviceScenes[frame.id])}</div>
  }
  return (
    <div className={className}>
      This frame has no scenes yet. Click <span className="font-bold">Add scene</span> to choose a template or create a
      scene, then save it. After adding scenes, deploy the changes to the frame so they appear on the display.
    </div>
  )
}

function FrameScenesBlock({
  frame,
  scenes,
  totalScenes,
  frameMatchesSearch,
  showSceneMenus,
  archived,
}: {
  frame: FrameType
  scenes: FrameScene[]
  totalScenes: number
  frameMatchesSearch?: boolean
  showSceneMenus?: boolean
  archived?: boolean
}): JSX.Element {
  const { frameAssetFolderExpansion, sceneControlSelection, search } = useValues(workspaceLogic)
  const { openChatDrawer, openSceneControl, setFrameAssetFolderExpanded } = useActions(workspaceLogic)
  // `frameLogic.scenes` is `frameForm.scenes ?? frame.scenes ?? []` — unsaved
  // edits first, then the saved frame (which is what cloud mode hydrates), so
  // an empty/absent form never blanks the list.
  const { scenes: liveScenes } = useValues(frameLogic({ frameId: frame.id }))
  const { cloudFrameScenesLoaded } = useValues(framesModel)
  const { setFrameFormValues } = useActions(frameLogic({ frameId: frame.id }))
  const { applyRemoteToFrame, installTemplate } = useActions(templatesLogic({ frameId: frame.id }))
  const [multiSelectEnabled, setMultiSelectEnabled] = useState(false)
  const [selectedSceneIds, setSelectedSceneIds] = useState<Set<string>>(() => new Set())

  const setMultiSelect = (enabled: boolean): void => {
    setMultiSelectEnabled(enabled)
    if (!enabled) {
      setSelectedSceneIds(new Set())
    }
  }

  const toggleSceneSelected = (sceneId: string): void => {
    setSelectedSceneIds((prev) => {
      const next = new Set(prev)
      if (next.has(sceneId)) {
        next.delete(sceneId)
      } else {
        next.add(sceneId)
      }
      return next
    })
  }

  const deleteSelectedScenes = async (): Promise<void> => {
    if (selectedSceneIds.size === 0) {
      return
    }
    const noun = selectedSceneIds.size === 1 ? 'scene' : 'scenes'
    if (
      !(await confirmDialog({
        title: `Delete ${selectedSceneIds.size} ${noun}?`,
        message: 'The scenes are removed from this frame on the next save. This cannot be undone.',
        confirmLabel: `Delete ${noun}`,
        danger: true,
      }))
    ) {
      return
    }
    setFrameFormValues({ scenes: liveScenes.filter((candidate) => !selectedSceneIds.has(candidate.id)) })
    setMultiSelect(false)
  }
  const searchIsActive = search.trim().length > 0
  // While searching, `scenes` is only the matching subset; dependency grouping
  // needs the full (live) list so parents of a match still render.
  // Alphabetical: this list is how you find a scene, and a new one (a
  // converted copy, say) appended at the end is where nobody looks.
  const allScenes = sortScenesAlphabetically(searchIsActive ? scenesWithoutLayouts(liveScenes) : scenes)
  const frameLayouts = sortScenesAlphabetically(layoutScenes(liveScenes))
  const activeLayoutId = activeFrameLayout(liveScenes)?.sceneId ?? null
  const activeLayoutName = frameLayouts.find((layout) => layout.id === activeLayoutId)?.name
  const { childrenBySceneId, parentsBySceneId, sceneById } = buildSceneDependencyGraph(allScenes)
  const matchingSceneIds = searchIsActive ? new Set(scenes.map((scene) => scene.id)) : null
  // Every scene is a tile of its own; one another scene shows (a split's
  // panel) is marked linked, and expanding the scene that shows it lists it
  // again under that one.
  const sceneOverviewEntries = buildSceneDependencyEntries({
    childrenBySceneId,
    frameId: frame.id,
    matchingSceneIds,
    sceneById,
    sceneChildExpansion: frameAssetFolderExpansion,
    scenes: allScenes,
  })
  // Allow-list per control plane — see workspaceSurfaces.ts. The frame's
  // device profile never removes a shortcut; it disables it with a tooltip
  // (an esp32 cloud frame keeps Logs — pushed to the cloud and read back —
  // while Schedule/Settings/Metrics show why they cannot work). Virtual
  // frames are the exception: shortcuts whose concepts don't exist for them
  // (terminal, ping, assets, metrics) are hidden outright.
  const visibleSceneToolButtons = sceneToolButtons
    .filter(({ panel }) => sceneToolPanelIsAllowed(workspaceMode(), panel, frame))
    .map((button) => ({
      ...button,
      disabledReason: sceneToolPanelDisabledReason(workspaceMode(), button.panel, frame),
    }))

  const handleScenesDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!hasFrameosSceneListDragData(event.dataTransfer)) {
      return
    }
    event.preventDefault()
    event.dataTransfer.dropEffect = getFrameosTemplateDragData(event.dataTransfer) ? 'copy' : 'move'
  }

  const handleScenesDrop = (event: DragEvent<HTMLDivElement>) => {
    const templateDragData = getFrameosTemplateDragData(event.dataTransfer)
    if (templateDragData) {
      event.preventDefault()
      event.stopPropagation()
      if (templateDragData.repository) {
        applyRemoteToFrame(templateDragData.repository, templateDragData.template)
      } else {
        installTemplate(templateDragData.template)
      }
      return
    }

    const sceneId = getFrameosSceneDragData(event.dataTransfer)
    if (!sceneId || !liveScenes.some((scene) => scene.id === sceneId)) {
      return
    }
    event.preventDefault()
    event.stopPropagation()
    openSceneControl(frame.id, sceneId)
  }

  return (
    <div className="min-w-0" onDragOver={handleScenesDragOver} onDrop={handleScenesDrop}>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <FrameSceneRowActions frame={frame} archived={archived} />
        {visibleSceneToolButtons.map(({ label, panel, icon: Icon, disabledReason }) =>
          disabledReason ? (
            <span
              key={panel}
              aria-disabled
              title={disabledReason}
              className="frameos-secondary-button inline-flex h-8 cursor-not-allowed items-center gap-1.5 rounded-lg bg-white/80 px-2.5 text-xs font-semibold text-slate-700 opacity-50 shadow-sm"
            >
              <Icon className="h-4 w-4" />
              {label}
            </span>
          ) : (
            <A
              key={panel}
              href={urls.frame(frame.id, panel)}
              className="frameos-secondary-button inline-flex h-8 items-center gap-1.5 rounded-lg bg-white/80 px-2.5 text-xs font-semibold text-slate-700 shadow-sm transition hover:bg-white focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
            >
              <Icon className="h-4 w-4" />
              {label}
            </A>
          )
        )}
        <button
          type="button"
          title="Open AI chat"
          aria-label="Open AI chat"
          onClick={() => openChatDrawer(frame.id, null)}
          className={sceneRowIconButtonClassName}
        >
          <SparklesIcon className="h-4 w-4" />
        </button>
        <button
          type="button"
          role="switch"
          aria-checked={multiSelectEnabled}
          title={multiSelectEnabled ? 'Stop selecting scenes' : 'Select multiple scenes'}
          aria-label="Select multiple scenes"
          onClick={() => setMultiSelect(!multiSelectEnabled)}
          className={sceneRowIconButtonClassName}
        >
          <CheckboxIcon checked={multiSelectEnabled} className="h-4 w-4" />
        </button>
        {multiSelectEnabled ? (
          <>
            <button
              type="button"
              onClick={deleteSelectedScenes}
              disabled={selectedSceneIds.size === 0}
              className="frameos-secondary-button inline-flex h-8 items-center gap-1.5 rounded-lg bg-white/80 px-2.5 text-xs font-semibold text-red-600 shadow-sm transition hover:bg-white focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <TrashIcon className="h-4 w-4" />
              {selectedSceneIds.size > 0 ? `Delete (${selectedSceneIds.size})` : 'Delete'}
            </button>
            <button
              type="button"
              onClick={() => setMultiSelect(false)}
              className="frameos-secondary-button inline-flex h-8 items-center gap-1.5 rounded-lg bg-white/80 px-2.5 text-xs font-semibold text-slate-700 shadow-sm transition hover:bg-white focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
            >
              Done
            </button>
          </>
        ) : null}
      </div>
      <ScenePreviewRow frame={frame} />
      {!archived ? <NimScenesBanner frameId={frame.id} /> : null}
      {sceneOverviewEntries.length > 0 ? (
        <div className="flex flex-wrap gap-4">
          {sceneOverviewEntries.map(({ scene, key, nested }) => {
            const active = sceneIsActive(scene, frame.active_scene_id)
            const selected =
              sceneControlSelection?.frameId === frame.id &&
              sceneControlSelection.sceneId === scene.id &&
              sceneControlSelection.source !== 'preview'
            const childSceneCount = childrenBySceneId.get(scene.id)?.length ?? 0
            const childrenExpanded = !!frameAssetFolderExpansion[sceneChildExpansionKey(frame.id, scene.id)]
            return (
              <FrameSceneTile
                key={key}
                frame={frame}
                scene={scene}
                scenes={allScenes}
                active={active}
                highlighted={selected}
                showMenu={showSceneMenus}
                childSceneCount={childSceneCount}
                childrenExpanded={childrenExpanded}
                nested={nested}
                linkedBy={parentsBySceneId.get(scene.id)}
                onToggleChildren={() =>
                  setFrameAssetFolderExpanded(frame.id, sceneChildExpansionPath(scene.id), !childrenExpanded)
                }
                multiSelectEnabled={multiSelectEnabled}
                multiSelected={selectedSceneIds.has(scene.id)}
                onToggleMultiSelected={() => toggleSceneSelected(scene.id)}
              />
            )
          })}
          <FrameAddSceneTile frame={frame} compact />
        </div>
      ) : search.trim() && frameMatchesSearch ? (
        <div className="frameos-empty flex h-40 min-w-64 items-center justify-center rounded-lg border border-dashed border-slate-300 bg-white/45 px-6 text-center text-sm font-medium text-slate-500">
          Frame matched. No scenes match this search.
        </div>
      ) : search.trim() && totalScenes > 0 ? (
        <div className="frameos-empty flex h-40 min-w-64 items-center justify-center rounded-lg border border-dashed border-slate-300 bg-white/45 px-6 text-center text-sm font-medium text-slate-500">
          No scenes match this search.
        </div>
      ) : workspaceMode() === 'cloud' && !cloudFrameScenesLoaded[frame.id] ? (
        <LoadingFrameScenesHint />
      ) : (
        <div>
          <BlankFrameSceneHint frame={frame} />
          <div className="flex flex-wrap gap-4">
            <FrameAddSceneTile frame={frame} compact />
          </div>
        </div>
      )}
      {frameLayouts.length > 0 ? (
        // Out of the way, not out of reach: a layout is edited like any scene
        // (docs/scene-layouts.md).
        <details
          className="mt-4"
          data-workspace-layouts={frame.id}
          open={!!frameAssetFolderExpansion[layoutsGroupExpansionKey(frame.id)]}
          onToggle={(event) =>
            setFrameAssetFolderExpanded(frame.id, LAYOUTS_GROUP_EXPANSION_PATH, event.currentTarget.open)
          }
        >
          <summary className="frameos-muted cursor-pointer text-xs font-semibold uppercase tracking-wide">
            Layouts ({frameLayouts.length})
            {activeLayoutId ? (
              <span className="frameos-primary-fill ml-2 rounded-full px-2 py-0.5 text-[11px] font-semibold normal-case tracking-normal text-white">
                {activeLayoutName || 'Untitled layout'} active
              </span>
            ) : null}
          </summary>
          <div className="mt-3 flex flex-wrap gap-4">
            {frameLayouts.map((layout) => (
              <FrameSceneTile
                key={layout.id}
                frame={frame}
                scene={layout}
                scenes={allScenes}
                active={layout.id === activeLayoutId}
                highlighted={sceneControlSelection?.frameId === frame.id && sceneControlSelection.sceneId === layout.id}
                showMenu={showSceneMenus}
              />
            ))}
            <FrameAddSceneTile frame={frame} compact newLayout />
          </div>
        </details>
      ) : null}
    </div>
  )
}

/**
 * A cloud frame that enrolled (claim code, SD image, ESP32 flash) sits in
 * `pending` until its owner confirms it, and the control plane refuses every
 * scene/settings push with `frame_not_active` until then. This used to be
 * confirmable only from the old /account/frames page; the workspace showed
 * the frame but no way to activate it — and Save silently failed. The banner
 * is that missing step.
 */
function CloudPendingFrameBanner({ frame }: { frame: FrameType }): JSX.Element | null {
  const { cloudFramesConfirming, cloudFrameConfirmErrors } = useValues(framesModel)
  const { confirmCloudFrame } = useActions(framesModel)

  if (workspaceMode() !== 'cloud' || frame.status !== 'pending') {
    return null
  }

  const confirming = Boolean(cloudFramesConfirming[frame.id])
  const error = cloudFrameConfirmErrors[frame.id]

  return (
    <div className="frameos-blank-frame-scene-hint mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-100 px-4 py-3 text-sm font-medium leading-5 text-amber-950 shadow-sm">
      <span className="min-w-0">
        This frame has enrolled and is waiting for you. Confirm it to activate it — until then it cannot receive scenes
        or settings.
        {error ? <span className="block font-semibold">Could not confirm the frame ({error}) — try again.</span> : null}
      </span>
      <button
        type="button"
        disabled={confirming}
        onClick={() => confirmCloudFrame(frame.id)}
        className="frameos-primary-action inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold text-white transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <CheckCircleIcon aria-hidden className="h-4 w-4" />
        {confirming ? 'Confirming…' : 'Confirm frame'}
      </button>
    </div>
  )
}

export function FrameDashboardSurface({
  frame,
  scenes,
  totalScenes = scenes.length,
  archived,
  frameMatchesSearch,
  sectionId,
  showSceneMenus = false,
  showAiBox = false,
}: FrameDashboardSurfaceProps): JSX.Element {
  const { applyRemoteToFrame, installTemplate } = useActions(templatesLogic({ frameId: frame.id }))

  const handleFrameDragOver = (event: DragEvent<HTMLElement>) => {
    if (!Array.from(event.dataTransfer.types).includes(FRAMEOS_TEMPLATE_DRAG_TYPE)) {
      return
    }
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
  }

  const handleFrameDrop = (event: DragEvent<HTMLElement>) => {
    const templateDragData = getFrameosTemplateDragData(event.dataTransfer)
    if (!templateDragData) {
      return
    }

    event.preventDefault()
    event.stopPropagation()
    if (templateDragData.repository) {
      applyRemoteToFrame(templateDragData.repository, templateDragData.template)
    } else {
      installTemplate(templateDragData.template)
    }
  }

  return (
    <section
      id={sectionId}
      data-workspace-frame-section={frame.id}
      onDragOver={handleFrameDragOver}
      onDrop={handleFrameDrop}
      className={clsx('group @container scroll-mt-6', archived && 'opacity-80')}
    >
      {showAiBox ? (
        // Where the frames home has it: the shell's top bar row (FrameosShell).
        <div className="mb-8 flex flex-row items-center gap-3">
          <AiPromptBox frameId={frame.id} className="@md:max-w-xl" />
        </div>
      ) : null}
      <FrameDashboardHeader frame={frame} archived={archived} />
      <CloudPendingFrameBanner frame={frame} />
      <CloudBackendOwnerBanner frame={frame} />
      <CloudDeviceScenesBanner frame={frame} />
      <div className="grid gap-5 @2xl:grid-cols-[minmax(0,19rem)_minmax(19rem,1fr)] @2xl:items-start">
        <FramePreviewPanel frame={frame} scenes={scenes} />
        <FrameScenesBlock
          frame={frame}
          scenes={scenes}
          totalScenes={totalScenes}
          frameMatchesSearch={frameMatchesSearch}
          showSceneMenus={showSceneMenus}
          archived={archived}
        />
      </div>
    </section>
  )
}
