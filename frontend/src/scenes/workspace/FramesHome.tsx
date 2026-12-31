import { isLayoutScene, layoutScenes, scenesWithoutLayouts } from '../../utils/sceneLayouts'
import { LAYOUT_STARTER_GROUPS, frameLayoutsLogic } from '../frame/panels/FrameSettings/frameLayoutsLogic'
import { BindLogic, useActions, useMountedLogic, useValues } from 'kea'
import { A, router } from 'kea-router'
import clsx from 'clsx'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent, MouseEvent } from 'react'
import {
  ArchiveBoxIcon,
  ArrowDownTrayIcon,
  ArrowUpTrayIcon,
  ArrowLeftIcon,
  ArrowUturnLeftIcon,
  BookmarkSquareIcon,
  BuildingStorefrontIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  KeyIcon,
  PhotoIcon,
  PencilSquareIcon,
  RectangleGroupIcon,
  PlusIcon,
  SparklesIcon,
  Squares2X2Icon,
  StarIcon,
  XMarkIcon,
} from '@heroicons/react/24/outline'
import { CheckIcon, PlayIcon } from '@heroicons/react/24/solid'
import { framesModel } from '../../models/framesModel'
import { DropdownMenu } from '../../components/DropdownMenu'
import { H6 } from '../../components/H6'
import { DeployProgressBar } from '../../components/DeployProgressBar'
import { FrameConnectionDot } from '../../components/FrameConnectionDot'
import { AiElsewhereNote } from './AiElsewhereNote'
import { FrameSidebarBattery, frameLastBatteryPercent } from './FrameBatteryIndicator'
import { FrameImage } from '../../components/FrameImage'
import { Modal } from '../../components/Modal'
import { Spinner } from '../../components/Spinner'
import { TextInput } from '../../components/TextInput'
import {
  frameActivityDescription,
  frameCheckin,
  frameDeployProgress,
  frameHost,
  frameIsHealthy,
  frameIsStale,
  frameStatusDescription,
} from '../../decorators/frame'
import { urls } from '../../urls'
import { FrameScene, FrameType, FrameId, SceneOrigin } from '../../types'
import { shortSceneVersion } from '../../utils/sceneOrigin'
import { FrameosShell } from './FrameosShell'
import { isMobileWorkspaceViewport, sceneMatchesSearch, workspaceLogic } from './workspaceLogic'
import type { AddScenePage, OverviewFrameSection, WorkspaceUtilityPanel } from './workspaceLogic'
import { registeredAddFramePanel, registeredFirstRunPanel } from './addFramePanelRegistry'
import { ProjectSwitcher } from './sharing/ProjectSwitcher'
import { frameToolDefinitionsForMode } from './frameToolDefinitions'
import { addFrameFlows, addSceneActionIsAllowed, workspaceMode } from './workspaceSurfaces'
import { isInFrameAdminMode } from '../../utils/frameAdmin'
import { isCloudMode } from '../../utils/cloudMode'
import { sceneControlNoticeContent } from './sceneControlNotice'
import { NewFrame } from '../frames/NewFrame'
import { InstallPhotoScenes } from '../photos/InstallPhotoScenes'
import { newFrameForm } from '../frames/newFrameForm'
import { frameLogic } from '../frame/frameLogic'
import { frameEditorsLogic } from '../frame/frameEditorsLogic'
import { fleetUpdateLogic } from './fleetUpdateLogic'
import { FleetUpdatePermissionModal } from './FleetUpdatePermissionModal'
import { NimSceneTag } from '../frame/panels/Scenes/NimSceneTag'
import { sceneCarriesNim } from '../../utils/sceneApps'
import { SceneAccessTags } from '../frame/panels/Scenes/SceneAccessTags'
import { controlLogic } from '../frame/panels/Scenes/controlLogic'
import { settingsDetails } from '../frame/panels/secretSettings'
import { missingSettingsGroups, withheldSettingsGroups } from '../../utils/cloudFrameScenes'
import { ExpandedScene } from '../frame/panels/Scenes/ExpandedScene'
import { scenesLogic } from '../frame/panels/Scenes/scenesLogic'
import { EditTemplateModal } from '../frame/panels/Templates/EditTemplateModal'
import { StarredTemplates, Templates } from '../frame/panels/Templates/Templates'
import { templatesLogic } from '../frame/panels/Templates/templatesLogic'
import { cloudDriveLogic } from '../frame/panels/Templates/cloudDriveLogic'
import { repositoriesModel } from '../../models/repositoriesModel'
import { templatesModel } from '../../models/templatesModel'
import { FrameDashboardSurface, livePreviewSceneId } from './FrameDashboardSurface'
import { FrameDashboardLoadingSkeleton } from './FrameDashboardLoadingSkeleton'
import { FrameImageOverlayControls } from './FrameImageOverlayControls'
import { SceneUpdateBanner } from './SceneUpdateBanner'
import { framesHomeLogic } from './framesHomeLogic'
import { FrameChangeStatusIcon } from './FrameChangeStatusIcon'
import { FrameMetricAlertIndicator } from './FrameMetricAlertIndicator'
import { sceneTileSummaryLabel } from './sceneTileLabels'
import { setFrameosSceneDragData } from './sceneDrag'
import { SplitScreenLayoutDrawer } from './SplitScreenLayoutDrawer'
import { closeSplitGenerator, splitScreenLayoutLogic } from './splitScreenLayoutLogic'
import { WorkspaceSceneDropDown } from './WorkspaceSceneDropDown'
import { normalizeSplitScreenSceneLayout } from '../../utils/splitScreenLayouts'
import { STATUS_SCREEN_SCENE_ID, STATUS_SCREEN_SCENE_NAME, sceneIdsRefer } from '../../utils/systemScenes'
import { sceneIsActivating } from '../../utils/sceneActivation'

const activeSurfaceClassName = 'frameos-active-surface'

const frameSectionToolLinks = [
  { label: 'Overview', panel: 'overview' },
  { label: 'Logs', panel: 'logs' },
  { label: 'Metrics', panel: 'metrics' },
  { label: 'Settings', panel: 'settings' },
] as const satisfies readonly { label: string; panel: WorkspaceUtilityPanel }[]

function sceneIsActive(scene: FrameScene, currentSceneId: string | null | undefined): boolean {
  return sceneIdsRefer(scene.id, currentSceneId)
}

// The line under the frame's name: the deploy's progress bar while one is
// under way (and believed — a stale record is back to "last seen"), the
// check-in / last-seen text otherwise.
function FrameActivityLine({ frame }: { frame: FrameType }): JSX.Element {
  const deploy = frameDeployProgress(frame)
  if (deploy) {
    return <DeployProgressBar progress={deploy} className="mt-0.5" />
  }
  return <span className="block truncate text-xs text-slate-400">{frameActivityDescription(frame)}</span>
}

function SidebarStatusDots({ frame, inactive }: { frame: FrameType; inactive?: boolean }): JSX.Element {
  const stale = frameIsStale(frame)
  // Backend frames say "ready" (or that they are rendering or deploying, which
  // is no less up: frameIsHealthy); a cloud frame's status is its enrollment
  // state, and the hub's `connected` flag is the live one.
  const ready = (frameIsHealthy(frame) || frame.connected === true) && !stale
  const connected = (frame.active_connections ?? 0) > 0
  const checkin = frameCheckin(frame)
  const statusDescription = frameStatusDescription(frame)

  if (connected) {
    return <FrameConnectionDot title={statusDescription} />
  }

  return (
    <span
      title={statusDescription}
      className={clsx(
        'h-2.5 w-2.5 shrink-0 rounded-full',
        inactive
          ? 'bg-white shadow-sm ring-1 ring-slate-300/80'
          : checkin?.kind === 'sleeping'
            ? 'bg-sky-400'
            : stale || checkin?.kind === 'overdue'
              ? 'bg-amber-400'
              : ready
                ? 'bg-emerald-400'
                : 'bg-slate-300'
      )}
    />
  )
}

function FrameTree(): JSX.Element {
  const { archivedFramesExpanded, inactiveFramesExpanded, framesLoading } = useValues(framesModel)
  const { toggleArchivedFramesExpanded, toggleInactiveFramesExpanded } = useActions(framesModel)
  const {
    frameChangeDrawerSelection,
    homeActiveFramesList: activeFramesList,
    homeInactiveFramesList: inactiveFramesList,
    orderedArchivedFramesList: archivedFramesList,
    selectedFrameId,
  } = useValues(workspaceLogic)
  const { closeSecondarySidebar, focusFrame, openFrameChangeDrawer, openFrameTool, selectFrame } =
    useActions(workspaceLogic)
  // The frame whose tool links are unfolded under its row. One at a time;
  // the selected frame starts open, a click on the open row folds it, and a
  // selection made elsewhere (a drawer link focusing its frame) unfolds the
  // new row. The click handler below changes the selection itself, so this
  // never fires for a fold.
  const [expandedFrameId, setExpandedFrameId] = useState<FrameId | null>(selectedFrameId ?? null)
  useEffect(() => {
    if (selectedFrameId) {
      setExpandedFrameId(selectedFrameId)
    }
  }, [selectedFrameId])

  const focusFrameAfterDrawerUpdate = (frameId: FrameId): void => {
    focusFrame(frameId)
    if (typeof window === 'undefined') {
      return
    }
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => focusFrame(frameId))
      })
    })
  }

  const handleFrameClick = (event: MouseEvent<HTMLButtonElement>, frameId: FrameId): void => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return
    }

    event.preventDefault()
    setExpandedFrameId((current) => (current === frameId && selectedFrameId === frameId ? null : frameId))
    selectFrame(frameId)
    if (isMobileWorkspaceViewport()) {
      closeSecondarySidebar()
    }
    if (frameChangeDrawerSelection?.kind === 'deploy' && frameChangeDrawerSelection.frameId !== frameId) {
      openFrameChangeDrawer(frameId, 'deploy')
      focusFrameAfterDrawerUpdate(frameId)
    } else {
      focusFrame(frameId)
    }
  }

  const handleFrameDoubleClick = (event: MouseEvent<HTMLButtonElement>, frameId: FrameId): void => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return
    }

    event.preventDefault()
    if (isMobileWorkspaceViewport()) {
      closeSecondarySidebar()
    }
    openFrameTool(frameId, 'overview')
  }

  return (
    <div className="space-y-5">
      <FleetUpdatePermissionModal />
      <ProjectSwitcher />
      {framesLoading && activeFramesList.length + inactiveFramesList.length + archivedFramesList.length === 0 ? (
        <FrameTreeLoadingPlaceholder />
      ) : (
        <>
          <FrameTreeGroup
            title="Active"
            frames={activeFramesList}
            selectedFrameId={selectedFrameId}
            expandedFrameId={expandedFrameId}
            onSelect={handleFrameClick}
            onOpen={handleFrameDoubleClick}
            action={
              <>
                <SidebarUpdateAllButton />
                <SidebarAddFrameButton />
              </>
            }
          />
          <FrameTreeGroup
            title="Inactive"
            frames={inactiveFramesList}
            selectedFrameId={selectedFrameId}
            expandedFrameId={expandedFrameId}
            onSelect={handleFrameClick}
            onOpen={handleFrameDoubleClick}
            expanded={inactiveFramesExpanded}
            onToggle={toggleInactiveFramesExpanded}
            inactive
          />
        </>
      )}
      {archivedFramesList.length > 0 ? (
        <div>
          <button
            type="button"
            onClick={toggleArchivedFramesExpanded}
            aria-expanded={archivedFramesExpanded}
            className="frameos-icon-button mb-2 flex w-full items-center gap-2 rounded-xl px-2 py-2 text-left text-xs font-semibold uppercase tracking-wide text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
          >
            {archivedFramesExpanded ? (
              <ChevronDownIcon className="h-4 w-4" />
            ) : (
              <ChevronRightIcon className="h-4 w-4" />
            )}
            <ArchiveBoxIcon className="h-4 w-4" />
            <span className="flex-1">Archived</span>
            <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-500">
              {archivedFramesList.length}
            </span>
          </button>
          {archivedFramesExpanded ? (
            <div className="space-y-1">
              {archivedFramesList.map((frame) => (
                <FrameTreeRow
                  key={frame.id}
                  frame={frame}
                  selected={selectedFrameId === frame.id}
                  expanded={expandedFrameId === frame.id}
                  archived
                  onSelect={handleFrameClick}
                  onOpen={handleFrameDoubleClick}
                />
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

function FrameTreeRow({
  frame,
  selected,
  expanded = false,
  archived = false,
  inactive = false,
  onSelect,
  onOpen,
}: {
  frame: FrameType
  selected: boolean
  expanded?: boolean
  archived?: boolean
  inactive?: boolean
  onSelect: (event: MouseEvent<HTMLButtonElement>, frameId: FrameId) => void
  onOpen: (event: MouseEvent<HTMLButtonElement>, frameId: FrameId) => void
}): JSX.Element {
  const frameName = frame.name || frameHost(frame)

  return (
    <div>
      <div
        className={clsx(
          'frameos-frame-row flex w-full min-w-0 items-center gap-2 rounded-xl px-2.5 py-2 text-left transition',
          archived && 'frameos-frame-row-archived',
          selected
            ? 'frameos-frame-row-selected'
            : archived
              ? 'text-slate-500 hover:bg-slate-100'
              : 'text-slate-700 hover:bg-slate-100'
        )}
      >
        <FrameChangeStatusIcon frameId={frame.id} quiet={inactive} />
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <button
            type="button"
            title={`Scroll to ${frameName}. Click again to fold the tool links; double-click to open.`}
            aria-expanded={expanded}
            onClick={(event: MouseEvent<HTMLButtonElement>) => onSelect(event, frame.id)}
            onDoubleClick={(event: MouseEvent<HTMLButtonElement>) => onOpen(event, frame.id)}
            className="min-w-0 flex-1 rounded-lg text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <span className={clsx('block min-w-0 truncate', !archived && 'text-base font-medium')}>
                {frameName}
                {(frame.nim_scene_count ?? 0) > 0 ? (
                  <span
                    className="ml-1.5 align-middle text-[10px] font-semibold text-amber-600"
                    title={`${frame.nim_scene_count} scene${
                      frame.nim_scene_count === 1 ? ' carries' : 's carry'
                    } Nim that FrameOS no longer runs. Convert to JavaScript.`}
                  >
                    ⚠ {frame.nim_scene_count}
                  </span>
                ) : null}
              </span>
            </span>
            <FrameActivityLine frame={frame} />
          </button>
          <FrameMetricAlertIndicator frame={frame} />
          {frameLastBatteryPercent(frame) !== null ? (
            // A battery-powered frame's charge stands in for the status dot:
            // the row already says "asleep · wakes in 10 min" underneath.
            <FrameSidebarBattery frame={frame} />
          ) : (
            <SidebarStatusDots frame={frame} inactive={inactive} />
          )}
        </div>
      </div>
      {expanded ? <FrameToolLinks frame={frame} /> : null}
    </div>
  )
}

/**
 * The frame's tools (/frames/<id>/<tool>) as two columns of tiny links under
 * its sidebar row — the same shape as the settings-section links under the
 * Settings tool in the frame workspace (FrameSettingsSectionLinks there).
 */
function FrameToolLinks({ frame }: { frame: FrameType }): JSX.Element {
  const { closeSecondarySidebar } = useActions(workspaceLogic)
  const definitions = frameToolDefinitionsForMode(workspaceMode(), frame).filter(
    (definition) => !definition.disabledReason
  )
  const splitIndex = Math.ceil(definitions.length / 2)
  const columns = [definitions.slice(0, splitIndex), definitions.slice(splitIndex)]

  return (
    <div
      data-testid="sidebar-frame-tool-links"
      className="frameos-frame-tool-subnav mb-1 ml-10 grid grid-cols-2 gap-x-1 border-l border-slate-200/70 pl-3"
    >
      {columns.map((tools, columnIndex) => (
        <div key={columnIndex} className="grid gap-0.5">
          {tools.map((definition) => (
            <A
              key={definition.panel}
              href={urls.frame(frame.id, definition.panel)}
              onClick={() => {
                if (isMobileWorkspaceViewport()) {
                  closeSecondarySidebar()
                }
              }}
              className="frameos-frame-tool-subrow min-w-0 rounded-lg px-2 py-1 text-left text-xs font-semibold text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
            >
              <span className="block truncate">{definition.label}</span>
            </A>
          ))}
        </div>
      ))}
    </div>
  )
}

function FrameTreeLoadingPlaceholder(): JSX.Element {
  return (
    <div>
      <div className="mb-2 px-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Loading</div>
      <div className="space-y-1.5">
        {[0, 1, 2, 3].map((index) => (
          <div key={index} className="flex w-full items-center gap-1.5">
            <div className="frameos-skeleton-surface flex min-w-0 flex-1 items-center gap-3 rounded-xl px-3 py-2.5">
              <div className="frameos-skeleton-media h-5 w-5 shrink-0 animate-pulse rounded-md" />
              <div className="min-w-0 flex-1 space-y-2">
                <div className="frameos-skeleton-line h-3 w-28 max-w-full animate-pulse rounded-full" />
                <div className="frameos-skeleton-line h-2 w-20 max-w-full animate-pulse rounded-full opacity-70" />
              </div>
              <div className="frameos-skeleton-line h-2.5 w-7 shrink-0 animate-pulse rounded-full" />
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

/**
 * A small "add frame" affordance for the frame tree's group header, rendered
 * between the group title and its count. It is the same action as the
 * shell's primary "Add frame" button — the sidebar is where the frame list
 * lives, so the shortcut belongs there too.
 *
 * Hidden in the on-device admin bundle: that panel manages the one frame it
 * runs on and cannot create another (workspaceSurfaces' addFrameFlows keeps
 * the backend form there only because FramesHome is shared code).
 */
function SidebarAddFrameButton(): JSX.Element | null {
  const { showForm } = useActions(newFrameForm)
  const { closeSceneControl, closeTemplateDrawer } = useActions(workspaceLogic)

  if (workspaceMode() === 'frameAdmin') {
    return null
  }

  return (
    <button
      type="button"
      title="Add frame"
      aria-label="Add frame"
      data-testid="sidebar-add-frame"
      onClick={() => {
        closeSceneControl()
        closeTemplateDrawer()
        showForm()
      }}
      className="frameos-icon-button flex h-5 w-5 items-center justify-center rounded-md text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
    >
      <PlusIcon className="h-3.5 w-3.5" />
    </button>
  )
}

/**
 * "Update all", between the Active title and the "+": shown while one or
 * more active frames are a FrameOS release behind with nothing queued for
 * them yet, it asks each of them to update in turn, their scene updates
 * along (fleetUpdateLogic), and spins until the last request went out. A
 * click while it spins does nothing.
 */
function SidebarUpdateAllButton(): JSX.Element | null {
  const { framesNeedingUpdate, updatingAll, updateAllButtonTitle } = useValues(fleetUpdateLogic)
  const { updateAllFrames } = useActions(fleetUpdateLogic)

  if (workspaceMode() === 'frameAdmin' || (framesNeedingUpdate.length === 0 && !updatingAll)) {
    return null
  }

  const title = updatingAll ? 'Starting the updates, one frame at a time' : updateAllButtonTitle
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-busy={updatingAll}
      data-testid="sidebar-update-all"
      disabled={updatingAll}
      onClick={updateAllFrames}
      className="frameos-icon-button flex h-5 items-center gap-1 rounded-md px-1.5 text-[10px] font-semibold uppercase tracking-wide text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:cursor-default disabled:hover:bg-transparent"
    >
      {updatingAll ? <Spinner className="h-3.5 w-3.5" /> : <ArrowDownTrayIcon className="h-3.5 w-3.5" />}
      <span>Update all</span>
    </button>
  )
}

function FrameTreeGroup({
  title,
  frames,
  selectedFrameId,
  expandedFrameId,
  onSelect,
  onOpen,
  expanded,
  onToggle,
  inactive,
  action,
}: {
  title: string
  frames: FrameType[]
  selectedFrameId: FrameId | null
  expandedFrameId: FrameId | null
  onSelect: (event: MouseEvent<HTMLButtonElement>, frameId: FrameId) => void
  onOpen: (event: MouseEvent<HTMLButtonElement>, frameId: FrameId) => void
  expanded?: boolean
  onToggle?: () => void
  inactive?: boolean
  // Rendered between the title and the count. Only honoured on the
  // non-collapsible header — the collapsible one IS a button, and a button
  // inside a button is invalid HTML the browser silently unnests.
  action?: JSX.Element | null
}): JSX.Element | null {
  if (frames.length === 0) {
    return null
  }

  const isExpanded = expanded ?? true

  return (
    <div>
      {onToggle ? (
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={isExpanded}
          className="frameos-icon-button mb-2 flex w-full items-center gap-2 rounded-xl px-2 py-2 text-left text-xs font-semibold uppercase tracking-wide text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
        >
          {isExpanded ? <ChevronDownIcon className="h-4 w-4" /> : <ChevronRightIcon className="h-4 w-4" />}
          <span className="flex-1">{title}</span>
          <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-500">
            {frames.length}
          </span>
        </button>
      ) : (
        <div className="mb-2 flex w-full items-center gap-2 px-2 py-2 text-xs font-semibold uppercase tracking-wide text-slate-400">
          <span className="flex-1">{title}</span>
          {action}
          <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-500">
            {frames.length}
          </span>
        </div>
      )}
      {isExpanded ? (
        <div className="space-y-1">
          {frames.map((frame) => (
            <FrameTreeRow
              key={frame.id}
              frame={frame}
              selected={selectedFrameId === frame.id}
              expanded={expandedFrameId === frame.id}
              inactive={inactive}
              onSelect={onSelect}
              onOpen={onOpen}
            />
          ))}
        </div>
      ) : null}
    </div>
  )
}

function SceneTile({ frame, scene, active }: { frame: FrameType; scene: FrameScene; active: boolean }): JSX.Element {
  const { openSceneControl } = useActions(workspaceLogic)
  const { hideForm } = useActions(newFrameForm)

  return (
    <button
      type="button"
      draggable
      data-workspace-scene-tile={scene.id}
      data-workspace-scene-tile-frame={frame.id}
      onDragStart={(event) => setFrameosSceneDragData(event.dataTransfer, scene.id)}
      onClick={() => {
        hideForm()
        openSceneControl(frame.id, scene.id)
      }}
      className={clsx(
        'frameos-card group flex min-h-36 w-full max-w-40 min-w-0 flex-col overflow-hidden rounded-2xl border bg-white text-left transition hover:-translate-y-0.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400',
        active
          ? activeSurfaceClassName
          : 'border-white/90 shadow-lg shadow-slate-300/35 hover:shadow-xl hover:shadow-slate-300/50'
      )}
    >
      <div className="frameos-card-media relative flex min-h-0 flex-1 items-center justify-center bg-slate-100">
        <FrameImage
          frameId={frame.id}
          sceneId={scene.id}
          thumb
          refreshable={false}
          objectFit="cover"
          className="h-full w-full rounded-none"
          wasmFallback={{ sceneId: scene.id }}
        />
        {active ? (
          <div className="frameos-primary-fill absolute left-2 top-2 rounded-full px-2 py-0.5 text-[11px] font-semibold text-white shadow-sm">
            Active
          </div>
        ) : null}
      </div>
      <div className="w-full px-3 py-2">
        <div className="frameos-strong truncate text-sm font-semibold text-slate-900">
          {scene.name || 'Untitled scene'}
        </div>
        <div className="frameos-muted mt-0.5 truncate text-xs text-slate-500">{sceneTileSummaryLabel(scene)}</div>
      </div>
    </button>
  )
}

export function AddSceneTile({ frame, compact = false }: { frame: FrameType; compact?: boolean }): JSX.Element {
  const { hideForm } = useActions(newFrameForm)
  const { closeSceneControl, openTemplateDrawer } = useActions(workspaceLogic)
  const { templateDrawerFrameId } = useValues(workspaceLogic)
  const active = templateDrawerFrameId === frame.id

  return (
    <button
      type="button"
      data-workspace-add-scene-tile={frame.id}
      data-workspace-add-scene-tile-frame={frame.id}
      onClick={() => {
        hideForm()
        closeSceneControl()
        closeSplitGenerator(frame.id)
        openTemplateDrawer(frame.id)
      }}
      className={clsx(
        'frameos-primary-hover-text frameos-add-scene-hover frameos-card group flex shrink-0 flex-col items-center justify-center gap-3 rounded-2xl border border-dashed bg-white/55 text-center text-slate-500 shadow-sm transition hover:-translate-y-0.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400',
        'frameos-add-scene-tile',
        active ? activeSurfaceClassName : 'border-slate-300 hover:shadow-lg hover:shadow-slate-300/35',
        compact ? 'h-36 w-36' : 'min-h-36 w-full max-w-40 min-w-0'
      )}
    >
      <span className="frameos-primary-hover-text frameos-icon-tile flex h-12 w-12 items-center justify-center rounded-full bg-white/80 text-slate-400 shadow-sm transition">
        <PlusIcon className="h-7 w-7" />
      </span>
      <span className="frameos-strong text-sm font-semibold text-slate-700">Add scene</span>
    </button>
  )
}

const ADD_SCENE_PAGE_TITLES: Record<AddScenePage, string> = {
  actions: 'Add scene',
  store: 'Scene store',
  saved: 'Private scenes',
  starred: 'Starred scenes',
  photos: 'Photos',
  layouts: 'New layout',
}

// A list fetched within the last minute is fresh enough to reuse when the
// drawer reopens; anything older is fetched again. Cheap on every control
// plane (the catalogs are cached server-side), and it is what keeps a tab
// left open for days — Home Assistant's ingress panel — from showing the
// store it loaded at mount for ever.
const ADD_SCENE_LISTS_MAX_AGE_MS = 60_000

export function TemplateDrawer(): JSX.Element | null {
  const { templateDrawerFrameId } = useValues(workspaceLogic)
  const { frames } = useValues(framesModel)

  if (!templateDrawerFrameId) {
    return null
  }

  const frame = frames[templateDrawerFrameId]
  if (!frame) {
    return null
  }

  // Keyed so switching frames remounts the drawer: fresh page state, fresh
  // list refresh. Mounted only while open, so the list logics it mounts
  // (the cloud drive among them) are not mounted by every frames page.
  return <OpenTemplateDrawer key={frame.id} frame={frame} />
}

function OpenTemplateDrawer({ frame }: { frame: FrameType }): JSX.Element {
  const { closeTemplateDrawer, setTemplateDrawerPage, openSceneControl } = useActions(workspaceLogic)
  // The page lives in workspaceLogic and the URL (?drawerPage=store|saved),
  // so a reload reopens the same list.
  const { templateDrawerPage: page } = useValues(workspaceLogic)
  const setPage = setTemplateDrawerPage
  const splitLogic = splitScreenLayoutLogic({ frameId: frame.id })
  const { editingSceneId, generatorOpen } = useValues(splitLogic)
  const { closeGenerator } = useActions(splitLogic)
  const { loadRepositoriesIfStale } = useActions(repositoriesModel)
  const { loadTemplatesIfStale } = useActions(templatesModel)
  const { loadDriveIfStale } = useActions(cloudDriveLogic)
  const { search } = useValues(templatesLogic({ frameId: frame.id }))
  const { setSearch } = useActions(templatesLogic({ frameId: frame.id }))

  useEffect(() => {
    // Every open refreshes the lists behind the two list buttons, so their
    // counts and contents are current.
    loadRepositoriesIfStale(ADD_SCENE_LISTS_MAX_AGE_MS)
    loadTemplatesIfStale(ADD_SCENE_LISTS_MAX_AGE_MS)
    loadDriveIfStale(ADD_SCENE_LISTS_MAX_AGE_MS)
    // A reload (or a shared link) with ?q= restores the scene search.
    const urlSearch = router.values.searchParams.q
    if (typeof urlSearch === 'string' && urlSearch !== '') {
      setSearch(urlSearch)
    }
    // Kea actions are stable references; this runs once per open.
  }, [])

  useEffect(() => {
    // Keep ?q= in step with the search box while a list page is open. A
    // replace, not a push: typing is not history. The actions page carries
    // no search (its URL has no q, see setTemplateDrawerPage).
    if (page === 'actions') {
      return
    }
    const params = { ...router.values.searchParams }
    const current = typeof params.q === 'string' ? params.q : ''
    if (current === search) {
      return
    }
    if (search) {
      params.q = search
    } else {
      delete params.q
    }
    router.actions.replace(router.values.location.pathname, params, router.values.hashParams)
  }, [search, page])

  const frameLogicProps = { frameId: frame.id }
  const drawerTitle = generatorOpen ? (editingSceneId ? 'Edit split' : 'Split screen') : ADD_SCENE_PAGE_TITLES[page]
  // One back arrow for every sub-view, in the header like the chat drawer's:
  // a list page goes back to the actions; the split editor closes, and when
  // it was editing an installed split it returns to that scene.
  const showBack = generatorOpen || page !== 'actions'
  const backLabel = generatorOpen && editingSceneId ? 'Back to scene' : 'Back to Add scene'
  const goBack = (): void => {
    if (generatorOpen) {
      closeGenerator()
      if (editingSceneId) {
        openSceneControl(frame.id, editingSceneId)
      }
      return
    }
    setPage('actions')
  }

  return (
    <div
      className={clsx(
        'workspace-drawer frameos-drawer fixed bottom-5 right-5 top-5 z-40 overflow-hidden rounded-[24px] border border-white/80 bg-white/95 shadow-2xl shadow-slate-500/30 backdrop-blur-xl',
        generatorOpen ? 'w-[620px] max-w-[calc(100vw-2.5rem)]' : 'w-[430px] max-w-[calc(100vw-2.5rem)]'
      )}
    >
      <BindLogic logic={frameLogic} props={frameLogicProps}>
        <BindLogic logic={frameEditorsLogic} props={frameLogicProps}>
          <div className="flex h-full flex-col">
            <div className="frameos-divider flex items-start justify-between gap-3 border-b border-slate-200/80 px-5 py-4">
              {showBack ? (
                <button
                  type="button"
                  title={backLabel}
                  aria-label={backLabel}
                  onClick={goBack}
                  className="frameos-icon-button flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
                >
                  <ArrowLeftIcon className="h-5 w-5" />
                </button>
              ) : null}
              <div className="min-w-0 flex-1">
                <div className="frameos-muted text-xs font-semibold uppercase tracking-wide text-slate-400">
                  {frame.name || frameHost(frame)}
                </div>
                <h2 className="frameos-strong truncate text-xl font-bold tracking-normal text-slate-950">
                  {drawerTitle}
                </h2>
              </div>
              <button
                type="button"
                aria-label="Close"
                onClick={closeTemplateDrawer}
                className="frameos-icon-button flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
              >
                <XMarkIcon className="h-6 w-6" />
              </button>
            </div>
            {generatorOpen ? (
              <SplitScreenLayoutDrawer frame={frame} />
            ) : (
              <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-5 py-4">
                {page === 'actions' ? (
                  <AddSceneDrawerActions frame={frame} onOpenPage={setPage} />
                ) : page === 'photos' ? (
                  <InstallPhotoScenes frame={frame} />
                ) : page === 'layouts' ? (
                  <NewLayoutStarters frame={frame} />
                ) : page === 'starred' ? (
                  <StarredTemplates />
                ) : (
                  <Templates section={page} />
                )}
              </div>
            )}
            <EditTemplateModal />
          </div>
        </BindLogic>
      </BindLogic>
    </div>
  )
}

/** The layouts a frame can start from: a click adds one to the frame, unsaved
 * like any added scene. The list stays open for the next one; the ones on the
 * frame are ticked, and one of them is the default, worn by every scene. */
function NewLayoutStarters({ frame }: { frame: FrameType }): JSX.Element {
  const { addStarterLayout, chooseLayoutForEveryScene } = useActions(frameLayoutsLogic({ frameId: frame.id }))
  const { addedStarterLayoutIds, commonLayoutId, contentScenes } = useValues(frameLayoutsLogic({ frameId: frame.id }))
  return (
    <div className="mb-4 space-y-5" data-layout-starter-list>
      {LAYOUT_STARTER_GROUPS.map((group) => (
        <section key={group.kind} className="space-y-3" data-layout-starter-group={group.kind}>
          <div>
            <H6>{group.kind === 'desktops' ? 'Multi app layouts' : 'Single app layouts'}</H6>
            <div className="frameos-muted text-xs">
              {group.kind === 'desktops'
                ? "Run the frame's scenes side by side, in windows or tiles."
                : 'Drawn around the one scene that is showing.'}
            </div>
          </div>
          <div className="grid gap-3">
            {group.items.map((starter) => {
              const layoutId = addedStarterLayoutIds.get(starter.name)
              const added = layoutId !== undefined
              return (
                <div
                  key={starter.name}
                  className={clsx(
                    'frameos-card group rounded-2xl border border-white/70 transition',
                    added ? '' : 'hover:-translate-y-0.5 hover:shadow-lg'
                  )}
                  data-layout-starter-added={added ? 'true' : undefined}
                >
                  <button
                    type="button"
                    aria-pressed={added}
                    title={added ? 'Added to this frame' : `Add ${starter.name} to this frame`}
                    onClick={() => {
                      if (!added) {
                        addStarterLayout(starter.name)
                      }
                    }}
                    className={clsx(
                      'frameos-template-action-button flex w-full items-center gap-3 rounded-2xl p-3 text-left',
                      added && 'cursor-default'
                    )}
                  >
                    <img src={starter.image} alt="" className="h-[66px] w-[110px] shrink-0 rounded-lg object-cover" />
                    <span className="min-w-0 flex-1">
                      <span className="frameos-strong block truncate text-sm font-semibold">{starter.name}</span>
                      <span className="frameos-muted line-clamp-3 text-xs">{starter.description}</span>
                    </span>
                    <span
                      aria-hidden
                      className={clsx(
                        'flex h-6 w-6 shrink-0 items-center justify-center rounded-md border transition',
                        added ? 'frameos-primary-action border-transparent' : 'border-slate-400/50'
                      )}
                    >
                      {added ? <CheckIcon className="h-4 w-4" /> : null}
                    </span>
                  </button>
                  {added && contentScenes.length > 0 ? (
                    <label className="frameos-strong flex cursor-pointer items-center gap-2 px-3 pb-3 text-xs font-semibold">
                      <input
                        type="radio"
                        name={`default-layout-${frame.id}`}
                        aria-label={`Make ${starter.name} the default layout`}
                        checked={commonLayoutId === layoutId}
                        onChange={() => chooseLayoutForEveryScene(layoutId)}
                      />
                      Default layout
                    </label>
                  ) : null}
                </div>
              )
            })}
          </div>
        </section>
      ))}
    </div>
  )
}

function NewBlankSceneModal({
  onClose,
  onCreate,
}: {
  onClose: () => void
  onCreate: (name: string) => void
}): JSX.Element {
  const [name, setName] = useState('New blank scene')
  const nameInputRef = useRef<HTMLInputElement>(null)
  const canCreate = name.trim().length > 0

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (!canCreate) {
      return
    }
    onCreate(name.trim())
  }

  return (
    <Modal open onClose={onClose} title="New blank scene" initialFocus={nameInputRef}>
      <form onSubmit={handleSubmit} className="space-y-4 p-5">
        <label className="block">
          <span className="frameos-muted mb-2 block text-sm font-semibold">Scene name</span>
          <TextInput ref={nameInputRef} value={name} onChange={setName} onFocus={(event) => event.target.select()} />
        </label>
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="frameos-secondary-button rounded-lg px-4 py-2 text-sm font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!canCreate}
            className="frameos-primary-action rounded-lg px-4 py-2 text-sm font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:cursor-not-allowed disabled:opacity-40"
          >
            Create
          </button>
        </div>
      </form>
    </Modal>
  )
}

/**
 * What "Generate scene" does on the device: says where the generator lives
 * (AiElsewhereNote) rather than being missing entirely.
 */
function GenerateElsewhereModal({
  onClose,
  onOpenCloudSettings,
}: {
  onClose: () => void
  onOpenCloudSettings: () => void
}): JSX.Element {
  return (
    <Modal open onClose={onClose} title="Generate a scene with AI">
      <div className="space-y-4 p-5 text-sm">
        <AiElsewhereNote />
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onOpenCloudSettings}
            className="frameos-secondary-button rounded-lg px-4 py-2 text-sm font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
          >
            Connect to cloud
          </button>
          <button
            type="button"
            onClick={onClose}
            className="frameos-primary-action rounded-lg px-4 py-2 text-sm font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
          >
            Close
          </button>
        </div>
      </div>
    </Modal>
  )
}

function AddSceneCount({ count, loading }: { count: number; loading: boolean }): JSX.Element | null {
  if (loading && count === 0) {
    return <Spinner className="h-4 w-4 shrink-0" />
  }
  if (count === 0) {
    return null
  }
  return (
    <span className="frameos-tag shrink-0 rounded-full px-2 py-0.5 text-xs font-semibold tabular-nums">{count}</span>
  )
}

function AddSceneDrawerActions({
  frame,
  onOpenPage,
}: {
  frame: FrameType
  onOpenPage: (page: Exclude<AddScenePage, 'actions'>) => void
}): JSX.Element {
  const cloudMode = isCloudMode()
  const { createBlankScene } = useActions(frameLogic({ frameId: frame.id }))
  const { scenes: liveScenes } = useValues(frameLogic({ frameId: frame.id }))
  const [newBlankSceneModalOpen, setNewBlankSceneModalOpen] = useState(false)
  const [generateElsewhereOpen, setGenerateElsewhereOpen] = useState(false)
  const { openGenerator } = useActions(splitScreenLayoutLogic({ frameId: frame.id }))
  const { openFrameTool, closeTemplateDrawer, openChatDrawer } = useActions(workspaceLogic)
  const generatesElsewhere = isInFrameAdminMode()
  const { uploadSceneFile } = useActions(templatesLogic({ frameId: frame.id }))
  const {
    favouriteTemplates,
    installableFavouriteTemplates,
    storeSceneCount,
    storeScenesLoading,
    savedSceneCount,
    savedScenesLoading,
  } = useValues(templatesLogic({ frameId: frame.id }))
  const uploadSceneInputRef = useRef<HTMLInputElement>(null)
  // The frame's own admin panel has no private scenes to show: no local
  // backend library, and the private cloud drive is a backend feature.
  const hasSavedScenesPage = !generatesElsewhere
  const storeSubtitle = cloudMode ? 'Public scenes on FrameOS Cloud' : 'Public scenes from FrameOS Cloud'
  const savedSubtitle = cloudMode
    ? 'Your own scenes on FrameOS Cloud'
    : 'Your private cloud scenes, local scenes and repositories'
  // Live list, so "Split screen" unlocks as soon as the first scene is added.
  const hasScenes = liveScenes.length > 0
  // A frame with a layout has "New layout" in its Layouts group instead.
  const offersFirstLayout = layoutScenes(liveScenes).length === 0 && addSceneActionIsAllowed(workspaceMode(), 'layout')
  const favouriteTemplateCount = favouriteTemplates.length
  const installableFavouriteTemplateCount = installableFavouriteTemplates.length

  return (
    <div className="mb-4 grid gap-3">
      <button
        type="button"
        onClick={() => onOpenPage('store')}
        className="frameos-template-action-button frameos-card group flex items-center gap-3 rounded-2xl border border-white/90 bg-white/80 px-4 py-3 text-left shadow-sm transition hover:-translate-y-0.5 hover:bg-white hover:shadow-lg hover:shadow-slate-300/30 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
      >
        <span className="frameos-primary-hover-bg frameos-primary-hover-text frameos-icon-tile flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-slate-100 text-slate-500 transition">
          <BuildingStorefrontIcon className="h-6 w-6" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="frameos-strong block truncate text-sm font-semibold">Scene store</span>
          <span className="frameos-muted block text-xs">{storeSubtitle}</span>
        </span>
        <AddSceneCount count={storeSceneCount} loading={storeScenesLoading} />
        <ChevronRightIcon className="frameos-muted h-5 w-5 shrink-0 text-slate-400" />
      </button>
      {hasSavedScenesPage ? (
        <button
          type="button"
          onClick={() => onOpenPage('saved')}
          className="frameos-template-action-button frameos-card group flex items-center gap-3 rounded-2xl border border-white/90 bg-white/80 px-4 py-3 text-left shadow-sm transition hover:-translate-y-0.5 hover:bg-white hover:shadow-lg hover:shadow-slate-300/30 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
        >
          <span className="frameos-primary-hover-bg frameos-primary-hover-text frameos-icon-tile flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-slate-100 text-slate-500 transition">
            <BookmarkSquareIcon className="h-6 w-6" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="frameos-strong block truncate text-sm font-semibold">Private scenes</span>
            <span className="frameos-muted block text-xs">{savedSubtitle}</span>
          </span>
          <AddSceneCount count={savedSceneCount} loading={savedScenesLoading} />
          <ChevronRightIcon className="frameos-muted h-5 w-5 shrink-0 text-slate-400" />
        </button>
      ) : null}
      {addSceneActionIsAllowed(workspaceMode(), 'starred') ? (
        <button
          type="button"
          onClick={() => onOpenPage('starred')}
          className="frameos-template-action-button frameos-card group flex items-center gap-3 rounded-2xl border border-white/90 bg-white/80 px-4 py-3 text-left shadow-sm transition hover:-translate-y-0.5 hover:bg-white hover:shadow-lg hover:shadow-slate-300/30 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
        >
          <span className="frameos-primary-hover-bg frameos-primary-hover-text frameos-icon-tile flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-slate-100 text-slate-500 transition">
            <StarIcon className="h-6 w-6" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="frameos-strong block truncate text-sm font-semibold">Starred scenes</span>
            <span className="frameos-muted block text-xs">
              {favouriteTemplateCount === 0
                ? 'Star scenes in the store to keep them here'
                : installableFavouriteTemplateCount !== favouriteTemplateCount
                  ? `Your starred scenes, ${installableFavouriteTemplateCount} supported here`
                  : 'Your starred scenes, ready to install'}
            </span>
          </span>
          <AddSceneCount count={favouriteTemplateCount} loading={false} />
          <ChevronRightIcon className="frameos-muted h-5 w-5 shrink-0 text-slate-400" />
        </button>
      ) : null}
      {addSceneActionIsAllowed(workspaceMode(), 'photos') ? (
        <button
          type="button"
          onClick={() => onOpenPage('photos')}
          className="frameos-template-action-button frameos-card group flex items-center gap-3 rounded-2xl border border-white/90 bg-white/80 px-4 py-3 text-left shadow-sm transition hover:-translate-y-0.5 hover:bg-white hover:shadow-lg hover:shadow-slate-300/30 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
        >
          <span className="frameos-primary-hover-bg frameos-primary-hover-text frameos-icon-tile flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-slate-100 text-slate-500 transition">
            <PhotoIcon className="h-6 w-6" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="frameos-strong block truncate text-sm font-semibold">Photos</span>
            <span className="frameos-muted block text-xs">Play albums from your photo library</span>
          </span>
          <ChevronRightIcon className="frameos-muted h-5 w-5 shrink-0 text-slate-400" />
        </button>
      ) : null}
      <button
        type="button"
        onClick={() => {
          setNewBlankSceneModalOpen(true)
        }}
        className="frameos-template-action-button frameos-card group flex items-center gap-3 rounded-2xl border border-white/90 bg-white/80 px-4 py-3 text-left shadow-sm transition hover:-translate-y-0.5 hover:bg-white hover:shadow-lg hover:shadow-slate-300/30 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
      >
        <span className="frameos-primary-hover-bg frameos-primary-hover-text frameos-icon-tile flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-slate-100 text-slate-500 transition">
          <PlusIcon className="h-6 w-6" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="frameos-strong block truncate text-sm font-semibold">New blank scene</span>
          <span className="frameos-muted block text-xs">Start with a render event</span>
        </span>
      </button>
      <button
        type="button"
        disabled={!hasScenes}
        title={hasScenes ? 'Split screen' : 'Add at least one scene before creating a split screen'}
        onClick={() => {
          openGenerator()
        }}
        className="frameos-template-action-button frameos-card group flex items-center gap-3 rounded-2xl border border-white/90 bg-white/80 px-4 py-3 text-left shadow-sm transition hover:-translate-y-0.5 hover:bg-white hover:shadow-lg hover:shadow-slate-300/30 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:translate-y-0 disabled:hover:bg-white/80 disabled:hover:shadow-sm"
      >
        <span className="frameos-primary-hover-bg frameos-primary-hover-text frameos-icon-tile flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-slate-100 text-slate-500 transition">
          <Squares2X2Icon className="h-6 w-6" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="frameos-strong block truncate text-sm font-semibold">Split screen</span>
          <span className="frameos-muted block text-xs">Split the screen between multiple scenes</span>
        </span>
      </button>
      {addSceneActionIsAllowed(workspaceMode(), 'generate') ? (
        <button
          type="button"
          onClick={() => {
            if (generatesElsewhere) {
              setGenerateElsewhereOpen(true)
              return
            }
            // Through the logic, so the chat drawer knows it came from here
            // and its header offers "Back to Add scene".
            openChatDrawer(frame.id, null, null, 'templates')
          }}
          className="frameos-template-action-button frameos-card group flex items-center gap-3 rounded-2xl border border-white/90 bg-white/80 px-4 py-3 text-left shadow-sm transition hover:-translate-y-0.5 hover:bg-white hover:shadow-lg hover:shadow-slate-300/30 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
        >
          <span className="frameos-primary-hover-bg frameos-primary-hover-text frameos-icon-tile flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-slate-100 text-slate-500 transition">
            <SparklesIcon className="h-6 w-6" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="frameos-strong block truncate text-sm font-semibold">Generate scene</span>
            <span className="frameos-muted block text-xs">
              {generatesElsewhere ? 'Build one with AI at scenes.frameos.net' : 'Open AI chat for this frame'}
            </span>
          </span>
        </button>
      ) : null}
      <button
        type="button"
        onClick={() => {
          uploadSceneInputRef.current?.click()
        }}
        className="frameos-template-action-button frameos-card group flex items-center gap-3 rounded-2xl border border-white/90 bg-white/80 px-4 py-3 text-left shadow-sm transition hover:-translate-y-0.5 hover:bg-white hover:shadow-lg hover:shadow-slate-300/30 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
      >
        <span className="frameos-primary-hover-bg frameos-primary-hover-text frameos-icon-tile flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-slate-100 text-slate-500 transition">
          <ArrowUpTrayIcon className="h-6 w-6" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="frameos-strong block truncate text-sm font-semibold">Upload scene</span>
          <span className="frameos-muted block text-xs">Upload a template .zip or a scenes .json</span>
        </span>
      </button>
      <input
        ref={uploadSceneInputRef}
        type="file"
        accept=".zip,.json,application/zip,application/json"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0]
          // Reset so picking the same file again re-fires onChange.
          event.target.value = ''
          if (file) {
            uploadSceneFile(file)
          }
        }}
      />
      {offersFirstLayout ? (
        <button
          type="button"
          onClick={() => onOpenPage('layouts')}
          className="frameos-template-action-button frameos-card group flex items-center gap-3 rounded-2xl border border-white/70 p-3 text-left transition hover:-translate-y-0.5 hover:shadow-lg"
        >
          <span className="frameos-primary-hover-bg frameos-primary-hover-text frameos-icon-tile flex h-11 w-11 shrink-0 items-center justify-center rounded-xl">
            <RectangleGroupIcon className="h-6 w-6" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="frameos-strong block truncate text-sm font-semibold">Add layout</span>
            <span className="frameos-muted block text-xs">A bar or a rail drawn around your scenes</span>
          </span>
          <ChevronRightIcon className="frameos-muted h-5 w-5 shrink-0 text-slate-400" />
        </button>
      ) : null}
      {newBlankSceneModalOpen ? (
        <NewBlankSceneModal
          onClose={() => setNewBlankSceneModalOpen(false)}
          onCreate={(name) => {
            setNewBlankSceneModalOpen(false)
            createBlankScene(name, false, true)
          }}
        />
      ) : null}
      {generateElsewhereOpen ? (
        <GenerateElsewhereModal
          onClose={() => setGenerateElsewhereOpen(false)}
          onOpenCloudSettings={() => {
            setGenerateElsewhereOpen(false)
            closeTemplateDrawer()
            // The on-device settings page opens with the FrameOS Cloud box.
            openFrameTool(frame.id, 'settings')
          }}
        />
      ) : null}
    </div>
  )
}

function CurrentSnapshotCard({ frame, active }: { frame: FrameType; active: boolean }): JSX.Element {
  const { openFrameTool } = useActions(workspaceLogic)
  const { hideForm } = useActions(newFrameForm)
  const activeScene = frame.scenes?.find((scene) => sceneIsActive(scene, frame.active_scene_id))
  const openPreview = (): void => {
    hideForm()
    openFrameTool(frame.id, 'preview')
  }

  return (
    <div
      className={clsx(
        'frameos-card group relative w-80 max-w-full shrink-0 overflow-hidden rounded-[22px] border bg-white text-left transition hover:-translate-y-0.5 focus-within:ring-2 focus-within:ring-blue-400',
        active
          ? activeSurfaceClassName
          : 'border-white/90 shadow-xl shadow-slate-300/35 hover:shadow-2xl hover:shadow-slate-300/45'
      )}
    >
      <div className="frameos-card-media relative flex h-[24rem] max-h-[75vh] min-h-0 items-center justify-center overflow-hidden bg-slate-100">
        <FrameImage
          frameId={frame.id}
          refreshable={false}
          objectFit="contain"
          className="h-full w-full rounded-none"
          wasmFallback={activeScene ? { sceneId: activeScene.id } : undefined}
        />
        <button
          type="button"
          aria-label="Open preview"
          onClick={openPreview}
          className="absolute inset-0 z-[1] focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
        />
        <FrameImageOverlayControls frame={frame} />
      </div>
      <button type="button" onClick={openPreview} className="block w-full px-4 py-3 text-left focus:outline-none">
        <div className="frameos-muted text-xs text-slate-500">
          Last rendered image from {frame.name || frameHost(frame)}
        </div>
      </button>
    </div>
  )
}

function FrameSectionToolLinks({ frame }: { frame: FrameType }): JSX.Element {
  return (
    <div className="flex min-w-0 max-w-full flex-wrap items-center justify-start gap-1.5 @4xl:justify-end">
      {frameSectionToolLinks.map(({ label, panel }) => (
        <A
          key={panel}
          href={urls.frame(frame.id, panel)}
          className="frameos-secondary-button rounded-lg bg-white/80 px-3 py-1.5 text-sm font-semibold text-slate-700 shadow-sm transition hover:bg-white focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
        >
          {label}
        </A>
      ))}
    </div>
  )
}

function FrameSection({ section }: { section: OverviewFrameSection }): JSX.Element {
  const { frame, archived, frameMatchesSearch } = section
  // `section.scenes` comes from framesModel's *saved* frame, so a scene added,
  // renamed or deleted here (all of which only touch `frameForm.scenes`) would
  // not show until "Save changes". A kea selector in workspaceLogic cannot read
  // a keyed frameLogic reactively, so the live list is read here instead —
  // frameLogic is already mounted for every rendered frame by
  // FrameDashboardSurface, so this adds no extra logic mount.
  const { scenes: liveScenes } = useValues(frameLogic({ frameId: frame.id }))
  const { search } = useValues(workspaceLogic)
  const normalizedSearch = search.trim().toLowerCase()
  const visibleScenes = useMemo(() => {
    const listed = scenesWithoutLayouts(liveScenes)
    return normalizedSearch ? listed.filter((scene) => sceneMatchesSearch(scene, normalizedSearch)) : listed
  }, [liveScenes, normalizedSearch])

  return (
    <FrameDashboardSurface
      frame={frame}
      scenes={visibleScenes}
      totalScenes={scenesWithoutLayouts(liveScenes).length}
      archived={archived}
      frameMatchesSearch={frameMatchesSearch}
      sectionId={`workspace-frame-${frame.id}`}
      showSceneMenus
    />
  )
}

function FrameSectionGroup({
  title,
  sections,
  expanded,
  onToggle,
}: {
  title: string
  sections: OverviewFrameSection[]
  expanded?: boolean
  onToggle?: () => void
}): JSX.Element | null {
  if (sections.length === 0) {
    return null
  }

  const isExpanded = expanded ?? true

  return (
    <div className="space-y-8">
      {onToggle ? (
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={isExpanded}
          className="frameos-icon-button frameos-muted flex w-full items-center gap-2 rounded-xl px-2 py-2 text-left text-sm font-semibold uppercase tracking-wide text-slate-500 transition hover:bg-white/55 hover:text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
        >
          {isExpanded ? <ChevronDownIcon className="h-5 w-5" /> : <ChevronRightIcon className="h-5 w-5" />}
          <span className="flex-1">{title}</span>
          <span className="rounded-full bg-slate-200 px-2 py-0.5 text-xs font-semibold text-slate-500">
            {sections.length}
          </span>
        </button>
      ) : (
        <div className="frameos-muted flex items-center gap-3 text-sm font-semibold uppercase tracking-wide text-slate-500">
          <span>{title}</span>
          <span className="rounded-full bg-slate-200 px-2 py-0.5 text-xs font-semibold text-slate-500">
            {sections.length}
          </span>
        </div>
      )}
      {isExpanded ? sections.map((section) => <FrameSection key={section.frame.id} section={section} />) : null}
    </div>
  )
}

export function SceneControlPanel(): JSX.Element | null {
  const { sceneControlSelection } = useValues(workspaceLogic)

  if (!sceneControlSelection) {
    return null
  }

  return <SceneControlPanelContent sceneControlSelection={sceneControlSelection} />
}

function resolveSceneControlSelection(
  savedFrame: FrameType,
  editingFrame: Partial<FrameType>,
  sceneId: string,
  uploadedScenes: FrameScene[]
): { scene: FrameScene | null; sceneId: string; saved: boolean } {
  const findScene = (scenes: FrameScene[] | undefined): FrameScene | null =>
    scenes?.find((candidate) => sceneIdsRefer(candidate.id, sceneId)) ?? null

  const savedScene = findScene(savedFrame.scenes)
  // The editing frame wins: it is the saved frame with the form's unsaved
  // edits on top, so the drawer shows what the editor shows — a scene just
  // converted stops claiming to carry Nim here too.
  // `saved` still means "this scene exists in the saved frame", which is what
  // the unsaved/undeployed chips below ask about.
  const scene = findScene(editingFrame.scenes) ?? savedScene
  if (scene) {
    return { scene, sceneId: scene.id, saved: !!savedScene }
  }

  const uploadedScene = findScene(uploadedScenes)

  return { scene: uploadedScene, sceneId, saved: false }
}

/** "Installed from scenes.frameos.net/s/… · v4": the scene's origin stamp, when it has one. */
function SceneOriginLine({ origin }: { origin: SceneOrigin }): JSX.Element | null {
  // The stamp comes from the scene zip's own metadata: only an http(s) URL
  // becomes a link, so a scene cannot plant a javascript: or data: href.
  const href = /^https?:\/\/[^\s]+$/i.test(origin.href ?? '') ? origin.href : undefined
  const label = href
    ? href.replace(/^https?:\/\//, '')
    : origin.templateName || origin.templateId || (origin.storeSceneId ? 'FrameOS Cloud store' : '')
  if (!label) {
    return null
  }
  return (
    <div className="frameos-muted mb-4 truncate text-xs text-slate-500" title={href}>
      Installed from{' '}
      {href ? (
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          className="underline decoration-slate-300 underline-offset-2 hover:text-slate-800"
        >
          {label}
        </a>
      ) : (
        label
      )}
      {origin.version ? ` · v${shortSceneVersion(origin.version)}` : null}
    </div>
  )
}

/**
 * A cloud scene that asks for a service key the owner never allowed it on
 * this frame. The device is served the grant alone, so the scene renders
 * without the key and says so in the log ("Please provide an Unsplash API
 * key") while the account may well hold one — the drawer is where the owner
 * is looking when that happens, so the fix is a button here, not a hunt
 * through Settings. Allowing re-posts the scene list with the grant and
 * shows the scene again when it is the one on screen.
 *
 * The same goes for a grant the frame cannot get at all: a frame linked from
 * its own screen is not allowed the account's keys (its link holds no
 * `settings:services`), so a scene installed with its key still renders
 * "Please provide an OpenAI API key" (2026-11-25). Delivering turns on the
 * frame Settings' "Deliver keys to this frame" from here.
 */
function SceneKeysNotice({
  frame,
  scene,
  sceneIsActive,
}: {
  frame: FrameType
  scene: FrameScene
  sceneIsActive: boolean
}): JSX.Element | null {
  const { grantingSettingsSceneId, grantSettingsError, deliveringServiceSettings, deliverServiceSettingsError } =
    useValues(controlLogic({ frameId: frame.id }))
  const { grantSceneSettingsGroups, deliverServiceSettings } = useActions(controlLogic({ frameId: frame.id }))
  const source = frame.cloud_scene_sources?.[scene.id]
  const missing = source ? missingSettingsGroups(source) : []
  const withheld = source ? withheldSettingsGroups(source, frame.service_settings_enabled) : []
  if (!source || (missing.length === 0 && withheld.length === 0)) {
    return null
  }
  if (frame.access === 'guest') {
    // The keys are the frame owner's, and so is the say over which code gets
    // them (the cloud keeps a guest's push from widening it).
    const names = [...missing, ...withheld].map((group) => settingsDetails[group]?.title ?? group)
    const owner = frame.shared_by?.name ?? "the frame's owner"
    return (
      <div className="mb-4 rounded-lg border border-amber-300/70 bg-amber-50/80 px-3 py-2 text-xs text-amber-900">
        <div className="font-semibold">
          Uses {names.join(' and ')} {names.length === 1 ? 'key' : 'keys'} this frame does not give it
        </div>
        <div className="mt-1 leading-5">
          The frame renders this scene without {names.length === 1 ? 'it' : 'them'}. The keys on a shared frame are{' '}
          {owner}&apos;s: ask them to allow {names.length === 1 ? 'it' : 'them'} for this scene.
        </div>
      </div>
    )
  }
  if (missing.length === 0) {
    const withheldNames = withheld.map((group) => settingsDetails[group]?.title ?? group)
    return (
      <div className="mb-4 rounded-lg border border-amber-300/70 bg-amber-50/80 px-3 py-2 text-xs text-amber-900">
        <div className="font-semibold">
          Uses your {withheldNames.join(' and ')} {withheld.length === 1 ? 'key' : 'keys'}, which this frame does not
          get
        </div>
        <div className="mt-1 leading-5">
          This frame is not allowed your account&apos;s API keys, so it renders this scene without{' '}
          {withheld.length === 1 ? 'it' : 'them'}. Deliver keys to send {withheld.length === 1 ? 'it' : 'them'} to the
          frame. You can turn this off again in the frame&apos;s settings.
        </div>
        {deliverServiceSettingsError ? <div className="mt-1 text-red-700">{deliverServiceSettingsError}</div> : null}
        <button
          type="button"
          disabled={deliveringServiceSettings}
          aria-busy={deliveringServiceSettings || undefined}
          onClick={() => deliverServiceSettings()}
          className="frameos-secondary-button mt-2 inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:cursor-wait disabled:opacity-70"
        >
          {deliveringServiceSettings ? (
            <Spinner className="h-3 w-3 shrink-0" />
          ) : (
            <KeyIcon className="h-3.5 w-3.5 shrink-0" />
          )}
          {deliveringServiceSettings ? 'Delivering…' : 'Deliver keys'}
        </button>
      </div>
    )
  }
  const names = missing.map((group) => settingsDetails[group]?.title ?? group)
  const granting = grantingSettingsSceneId === source.scene_id
  return (
    <div className="mb-4 rounded-lg border border-amber-300/70 bg-amber-50/80 px-3 py-2 text-xs text-amber-900">
      <div className="font-semibold">
        Uses your {names.join(' and ')} {missing.length === 1 ? 'key' : 'keys'}, not allowed on this frame
      </div>
      <div className="mt-1 leading-5">
        The frame renders this scene without {missing.length === 1 ? 'it' : 'them'}. Allow the{' '}
        {missing.length === 1 ? 'key' : 'keys'} to send {missing.length === 1 ? 'it' : 'them'} to the frame
        {sceneIsActive ? ' and show the scene again' : ''}.
      </div>
      {grantSettingsError ? <div className="mt-1 text-red-700">{grantSettingsError}</div> : null}
      <button
        type="button"
        disabled={granting}
        aria-busy={granting || undefined}
        onClick={() =>
          grantSceneSettingsGroups(
            source.scene_id,
            [...(source.granted_settings_groups ?? []), ...missing],
            sceneIsActive ? scene.id : null
          )
        }
        className="frameos-secondary-button mt-2 inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:cursor-wait disabled:opacity-70"
      >
        {granting ? <Spinner className="h-3 w-3 shrink-0" /> : <KeyIcon className="h-3.5 w-3.5 shrink-0" />}
        {granting ? 'Allowing…' : `Allow ${names.join(' and ')}`}
      </button>
    </div>
  )
}

function SceneControlPanelContent({
  sceneControlSelection,
}: {
  sceneControlSelection: { frameId: FrameId; sceneId: string }
}): JSX.Element | null {
  const { frames } = useValues(framesModel)
  const { closeSceneControl, openTemplateDrawer } = useActions(workspaceLogic)
  const frame = frames[sceneControlSelection.frameId]
  const {
    sceneId: currentSceneId,
    stateRecord,
    stateRecordLoading,
    uploadedScenes,
    uploadedScenesLoading,
  } = useValues(controlLogic({ frameId: sceneControlSelection.frameId }))
  const frameLogicProps = { frameId: sceneControlSelection.frameId }
  const { frameForm, isFrameFormSubmitting } = useValues(frameLogic(frameLogicProps))
  const { saveFrame } = useActions(frameLogic(frameLogicProps))
  const { undeployedSceneIds, unsavedSceneIds, sceneAccessFlagsById } = useValues(scenesLogic(frameLogicProps))
  const { pushScene } = useActions(scenesLogic(frameLogicProps))
  const { openGenerator } = useActions(splitScreenLayoutLogic(frameLogicProps))
  // The drawer's footer, where ExpandedScene puts the scene's actions.
  const [actionsFooter, setActionsFooter] = useState<HTMLDivElement | null>(null)

  if (!frame) {
    return null
  }

  // The preview card opens the drawer on "whatever is showing" when the frame
  // row does not name a scene. Mounting controlLogic above already asked
  // /states (the one request this costs, and only on a click), so follow it.
  const selectedSceneId =
    sceneControlSelection.sceneId === livePreviewSceneId
      ? frame.active_scene_id || currentSceneId || livePreviewSceneId
      : sceneControlSelection.sceneId
  const activeSceneLoading =
    selectedSceneId === livePreviewSceneId &&
    // Same condition controlLogic re-syncs on: an answer is still coming.
    (stateRecordLoading || (!!stateRecord?.cache?.refreshing && !stateRecord.cache.cached))

  if (selectedSceneId === STATUS_SCREEN_SCENE_ID) {
    return <StatusScreenControlPanel frame={frame} currentSceneId={currentSceneId} onClose={closeSceneControl} />
  }

  const editingFrame = { ...frame, ...(frameForm ?? {}) } as Partial<FrameType>
  const { scene, sceneId, saved } = resolveSceneControlSelection(frame, editingFrame, selectedSceneId, uploadedScenes)

  if (!scene) {
    return (
      <div className="workspace-drawer frameos-drawer fixed bottom-5 right-5 top-5 z-40 w-[390px] overflow-hidden rounded-[24px] border border-white/80 bg-white/95 shadow-2xl shadow-slate-500/30 backdrop-blur-xl">
        <div className="flex h-full flex-col">
          <div className="frameos-divider flex items-start justify-between gap-3 border-b border-slate-200/80 px-5 py-4">
            <div className="min-w-0">
              <div className="frameos-muted text-xs font-semibold uppercase tracking-wide text-slate-400">
                {frame.name || frameHost(frame)}
              </div>
              <h2 className="frameos-strong truncate text-xl font-bold tracking-normal text-slate-950">Active scene</h2>
            </div>
            <button
              type="button"
              aria-label="Close"
              onClick={closeSceneControl}
              className="frameos-icon-button flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
            >
              <XMarkIcon className="h-6 w-6" />
            </button>
          </div>
          <div className="frameos-muted px-5 py-4 text-sm">
            {uploadedScenesLoading || activeSceneLoading
              ? 'Loading active scene...'
              : 'The active scene is not available.'}
          </div>
        </div>
      </div>
    )
  }

  const selectedSceneIsActive = sceneIsActive(scene, currentSceneId)
  const sceneIsEditable = Boolean(editingFrame.scenes?.some((candidate) => candidate.id === sceneId))
  const sceneIsUnsaved = sceneIsEditable && (!saved || unsavedSceneIds.has(sceneId))
  const sceneIsUndeployed = sceneIsEditable && (!saved || undeployedSceneIds.has(sceneId))
  const splitLayout = normalizeSplitScreenSceneLayout(scene.settings?.splitScreenLayout)
  const sceneIsALayout = isLayoutScene(scene)

  const handleEditSplit = (): void => {
    if (!splitLayout) {
      return
    }
    openTemplateDrawer(frame.id)
    openGenerator(scene.id, splitLayout)
  }

  return (
    <div className="workspace-drawer frameos-drawer fixed bottom-5 right-5 top-5 z-40 w-[390px] overflow-hidden rounded-[24px] border border-white/80 bg-white/95 shadow-2xl shadow-slate-500/30 backdrop-blur-xl">
      <BindLogic logic={frameLogic} props={frameLogicProps}>
        <BindLogic logic={frameEditorsLogic} props={frameLogicProps}>
          <div className="flex h-full flex-col">
            <div className="frameos-divider flex items-start justify-between gap-3 border-b border-slate-200/80 px-5 py-4">
              <div className="min-w-0">
                <div className="frameos-muted text-xs font-semibold uppercase tracking-wide text-slate-400">
                  {frame.name || frameHost(frame)}
                </div>
                <div className="flex min-w-0 items-center gap-2">
                  <h2 className="frameos-strong truncate text-xl font-bold tracking-normal text-slate-950">
                    {scene.name || (sceneIsALayout ? 'Layout' : 'Active scene')}
                  </h2>
                  {sceneIsALayout ? (
                    <span
                      data-scene-control-layout-tag
                      className="frameos-icon-tile shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold"
                    >
                      Layout
                    </span>
                  ) : null}
                </div>
              </div>
              <button
                type="button"
                aria-label="Close"
                onClick={closeSceneControl}
                className="frameos-icon-button flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
              >
                <XMarkIcon className="h-6 w-6" />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
              <div
                className="frameos-card-media frameos-skeleton-surface relative mb-4 flex w-full items-center justify-center overflow-hidden rounded-lg bg-slate-100"
                style={{ aspectRatio: '16 / 9' }}
              >
                <FrameImage
                  frameId={frame.id}
                  sceneId={scene.id}
                  thumb
                  refreshable={false}
                  objectFit="contain"
                  hideWhileLoading
                  loadFullSizeAfterThumb
                  className="h-full w-full"
                  imageClassName="h-full w-full rounded-md object-contain"
                  wasmFallback={{ sceneId: scene.id }}
                />
                {selectedSceneIsActive ? <FrameImageOverlayControls frame={frame} sceneId={scene.id} /> : null}
                {sceneCarriesNim(scene) ? (
                  <div className="absolute left-2 top-10 z-10">
                    <NimSceneTag
                      frameId={frame.id}
                      sceneId={scene.id}
                      className="!bg-white/95 !border-slate-500/45 !text-slate-700 shadow-sm backdrop-blur-sm"
                    />
                  </div>
                ) : null}
                {!saved ? (
                  <div className="absolute left-2 top-2 z-10 rounded-full bg-orange-500 px-2 py-0.5 text-[11px] font-semibold text-white shadow-sm">
                    Not saved
                  </div>
                ) : null}
                {saved ? (
                  <SceneUpdateBanner frameId={frame.id} sceneId={scene.id} className="absolute bottom-2 left-2 z-10" />
                ) : null}
              </div>
              {saved || sceneIsEditable ? (
                // `saved || sceneIsEditable`, not `saved` alone: a scene that
                // only exists in the frame form (a fresh blank scene — and on
                // the cloud EVERY edited scene, since the cloud's save is a
                // settings push that never persists scene graphs) would
                // otherwise have no way into the editor at all.
                <div className="mb-4 flex flex-wrap gap-2">
                  <WorkspaceSceneDropDown
                    frame={frame}
                    scene={scene}
                    scenes={editingFrame.scenes ?? frame.scenes ?? [scene]}
                    horizontal
                    buttonColor="none"
                    className="frameos-secondary-button flex h-8 w-8 shrink-0 items-center justify-center rounded-lg !px-0 !py-0 text-slate-600 shadow-sm transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
                  />
                  <A
                    href={urls.scenes(frame.id, scene.id)}
                    className="frameos-secondary-button inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg px-3 text-xs font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
                  >
                    <PencilSquareIcon className="h-4 w-4" />
                    Open editor
                  </A>
                  {splitLayout ? (
                    <button
                      type="button"
                      onClick={handleEditSplit}
                      className="frameos-secondary-button inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg px-3 text-xs font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
                    >
                      <Squares2X2Icon className="h-4 w-4" />
                      Edit split
                    </button>
                  ) : null}
                </div>
              ) : null}
              {scene.origin ? <SceneOriginLine origin={scene.origin} /> : null}
              <SceneAccessTags flags={sceneAccessFlagsById[scene.id] ?? []} className="mb-4" />
              {isCloudMode() ? (
                <SceneKeysNotice frame={frame} scene={scene} sceneIsActive={selectedSceneIsActive} />
              ) : null}
              <SceneControlPanelModeTitle layout={sceneIsALayout} />
              <SceneControlChangeNotice
                layout={sceneIsALayout}
                busy={isFrameFormSubmitting}
                sceneIsActive={selectedSceneIsActive}
                sceneIsUndeployed={sceneIsUndeployed}
                sceneIsUnsaved={sceneIsUnsaved}
                onPush={() => pushScene(sceneId, false)}
                onSave={saveFrame}
              />
              <ExpandedScene
                frameId={frame.id}
                sceneId={sceneId}
                scene={scene}
                isUndeployed={sceneIsUndeployed}
                isUnsaved={sceneIsUnsaved}
                actionsContainer={actionsFooter}
              />
            </div>
            {/* A fixed footer under the scrolling fields: Activate and Reset stay
                in reach however many fields a scene has. */}
            <div
              ref={setActionsFooter}
              className="frameos-divider border-t border-slate-200/80 px-5 py-3 empty:hidden"
            />
          </div>
        </BindLogic>
      </BindLogic>
    </div>
  )
}

/**
 * The drawer for the built-in status screen (`system/index`): a picture of
 * it as it would render now, and Activate. No editor, no fields, no delete —
 * the screen lives in the runtime binary, so there is nothing to edit or
 * remove. No tile opens this any more — the frame's actions menu renders the
 * status screen outright (framesModel.renderStatusScreen); this is what a
 * restored `?drawer=scene&sceneId=system/index` still lands on.
 */
function StatusScreenControlPanel({
  frame,
  currentSceneId,
  onClose,
}: {
  frame: FrameType
  currentSceneId: string
  onClose: () => void
}): JSX.Element {
  const { activatingSceneId } = useValues(controlLogic({ frameId: frame.id }))
  const { setCurrentScene } = useActions(controlLogic({ frameId: frame.id }))
  const active = currentSceneId === STATUS_SCREEN_SCENE_ID
  const activating = sceneIsActivating(activatingSceneId, STATUS_SCREEN_SCENE_ID)

  return (
    <div className="workspace-drawer frameos-drawer fixed bottom-5 right-5 top-5 z-40 w-[390px] overflow-hidden rounded-[24px] border border-white/80 bg-white/95 shadow-2xl shadow-slate-500/30 backdrop-blur-xl">
      <div className="flex h-full flex-col">
        <div className="frameos-divider flex items-start justify-between gap-3 border-b border-slate-200/80 px-5 py-4">
          <div className="min-w-0">
            <div className="frameos-muted text-xs font-semibold uppercase tracking-wide text-slate-400">
              {frame.name || frameHost(frame)}
            </div>
            <h2 className="frameos-strong truncate text-xl font-bold tracking-normal text-slate-950">
              {STATUS_SCREEN_SCENE_NAME}
            </h2>
          </div>
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="frameos-icon-button flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
          >
            <XMarkIcon className="h-6 w-6" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <div
            className="frameos-card-media frameos-skeleton-surface relative mb-4 flex w-full items-center justify-center overflow-hidden rounded-lg bg-slate-100"
            style={{ aspectRatio: '16 / 9' }}
          >
            <FrameImage
              frameId={frame.id}
              sceneId={STATUS_SCREEN_SCENE_ID}
              thumb
              refreshable={false}
              objectFit="contain"
              hideWhileLoading
              loadFullSizeAfterThumb
              className="h-full w-full"
              imageClassName="h-full w-full rounded-md object-contain"
            />
            {active ? <FrameImageOverlayControls frame={frame} sceneId={STATUS_SCREEN_SCENE_ID} /> : null}
          </div>
          <p className="frameos-muted mb-4 text-sm leading-6 text-slate-600">
            Every frame has this screen. It shows the frame&apos;s name, address, installed scenes and cloud link code.
            You can activate it to check the frame is alive, but you cannot remove it.
          </p>
          <SceneControlPanelModeTitle />
          <button
            type="button"
            onClick={() => setCurrentScene(STATUS_SCREEN_SCENE_ID)}
            disabled={activating}
            aria-busy={activating || undefined}
            className="frameos-primary-action inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold shadow-sm transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:cursor-wait disabled:opacity-70"
          >
            {activating ? <Spinner color="white" className="shrink-0" /> : <PlayIcon className="h-4 w-4 shrink-0" />}
            {activating ? 'Activating…' : active ? 'Show again' : 'Activate scene'}
          </button>
        </div>
      </div>
    </div>
  )
}

function SceneControlPanelModeTitle({ layout = false }: { layout?: boolean }): JSX.Element {
  return (
    <div className="frameos-divider mb-4 border-t border-slate-200/80 pt-4">
      <div className="frameos-muted text-xs font-semibold uppercase tracking-wide">
        {layout ? 'Layout control' : 'Scene control'}
      </div>
      {layout ? (
        <p className="frameos-muted mt-1 text-sm">This is a layout. It wraps your scenes and never shows on its own.</p>
      ) : null}
    </div>
  )
}

function SceneControlChangeNotice({
  layout,
  busy,
  sceneIsActive,
  sceneIsUndeployed,
  sceneIsUnsaved,
  onPush,
  onSave,
}: {
  layout: boolean
  // A save is seconds of network on the cloud with nothing to look at;
  // without this the button just sat there and people clicked it again.
  busy: boolean
  sceneIsActive: boolean
  sceneIsUndeployed: boolean
  sceneIsUnsaved: boolean
  onPush: () => void
  onSave: () => void
}): JSX.Element | null {
  // Copy and buttons per control plane live in sceneControlNotice.ts (pure,
  // pinned by the cloud test suite): the cloud has no scene "save", only the
  // push, so it shows one "Push to frame" action.
  const content = sceneControlNoticeContent({
    mode: workspaceMode(),
    sceneIsUnsaved,
    sceneIsUndeployed,
    sceneIsActive,
    noun: layout ? 'layout' : 'scene',
  })
  if (!content) {
    return null
  }

  return (
    <div className="frameos-warning-button mb-4 rounded-xl border px-3 py-3 shadow-sm">
      <div className="text-sm font-semibold">{content.statusText}</div>
      {content.showSaveButton || content.pushLabel ? (
        <div className="mt-2 flex flex-wrap gap-2">
          {content.showSaveButton ? (
            <button
              type="button"
              disabled={busy}
              onClick={onSave}
              className="frameos-secondary-button inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:opacity-60"
            >
              {busy ? <Spinner /> : null}
              {busy ? 'Saving…' : 'Save changes'}
            </button>
          ) : null}
          {content.pushLabel ? (
            <button
              type="button"
              disabled={busy}
              onClick={onPush}
              className="frameos-primary-action inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold text-white transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:opacity-60"
            >
              {busy ? <Spinner color="white" /> : <ArrowUpTrayIcon className="h-4 w-4" />}
              {busy ? 'Working…' : content.pushLabel}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

// The "Add frame" drawer for this control plane: the self-hosted creation
// form, or — in the cloud bundle — the enrollment panel it registered at
// startup (claim codes, SD images, ESP32 flashing). See workspaceSurfaces'
// addFrameFlows and addFramePanelRegistry.
function AddFramePanel(): JSX.Element | null {
  const { formVisible } = useValues(newFrameForm)
  const { hideForm } = useActions(newFrameForm)
  const RegisteredPanel = addFrameFlows[workspaceMode()] === 'cloudPanel' ? registeredAddFramePanel() : null

  if (!formVisible) {
    return null
  }

  if (RegisteredPanel) {
    return <RegisteredPanel />
  }

  // A cloud bundle that somehow registered nothing shows no drawer at all:
  // the backend form below posts to /api/frames/new, which the cloud does not
  // implement (405 on submit).
  if (addFrameFlows[workspaceMode()] !== 'backendForm') {
    return null
  }

  return (
    <div className="workspace-drawer frameos-drawer fixed bottom-5 right-5 top-5 z-40 w-[390px] overflow-y-auto rounded-[24px] border border-white/80 bg-white/95 p-5 text-slate-900 shadow-2xl shadow-slate-500/30 backdrop-blur-xl">
      <NewFrame
        headerAction={
          <button
            type="button"
            aria-label="Close"
            onClick={hideForm}
            className="frameos-icon-button flex h-10 w-10 items-center justify-center rounded-xl text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
          >
            <XMarkIcon className="h-6 w-6" />
          </button>
        }
      />
    </div>
  )
}

function FramesLoadingPlaceholder(): JSX.Element {
  return <FrameDashboardLoadingSkeleton />
}

export function FramesHome(): JSX.Element {
  useMountedLogic(framesHomeLogic)

  const { overviewActiveFrameSections, overviewInactiveFrameSections, overviewArchivedFrameSections } =
    useValues(workspaceLogic)
  const { showForm } = useActions(newFrameForm)
  const { formVisible } = useValues(newFrameForm)
  const { closeSceneControl, closeTemplateDrawer } = useActions(workspaceLogic)
  const { sceneControlSelection, templateDrawerFrameId } = useValues(workspaceLogic)
  const { archivedFramesExpanded, frames, framesEverLoaded, inactiveFramesExpanded, framesLoading } =
    useValues(framesModel)
  const { toggleArchivedFramesExpanded, toggleInactiveFramesExpanded } = useActions(framesModel)
  const hasFrameSections =
    overviewActiveFrameSections.length + overviewInactiveFrameSections.length + overviewArchivedFrameSections.length > 0
  // The self-hosted form is a narrow 390px drawer; the cloud enrollment panel
  // is a full-width one, like the template and scene control drawers.
  const addFramePanelIsCompact = formVisible && addFrameFlows[workspaceMode()] === 'backendForm'
  // First run: the list has arrived and it is empty (never "no frames" on
  // its own — during the first load `frames` is legitimately empty, and the
  // panel would flash at every visitor). A control plane that registered a
  // first-run panel gets it in the middle of the page, with the rail and the
  // (empty) frame tree around it; the panel IS the add-frame flow, so the
  // "+" button and its drawer step aside until a frame exists. The moment
  // one does — a freshly enrolled frame arriving over the websocket — the
  // normal list takes over, live.
  const FirstRunPanel = framesEverLoaded && Object.keys(frames).length === 0 ? registeredFirstRunPanel() : null

  return (
    <FrameosShell
      mode="frames"
      title="Frames"
      browserTitle={null}
      tree={FirstRunPanel ? null : <FrameTree />}
      // Nothing to ask about while the fleet is empty.
      topBar={FirstRunPanel ? null : undefined}
      // The AI box where the search was: "update the kitchen frame".
      topBarInput={isInFrameAdminMode() ? 'search' : 'ai'}
      primaryActionLabel={FirstRunPanel ? undefined : 'Add frame'}
      onPrimaryAction={
        FirstRunPanel
          ? undefined
          : () => {
              closeSceneControl()
              closeTemplateDrawer()
              showForm()
            }
      }
      rightPanel={
        formVisible && !FirstRunPanel ? (
          <AddFramePanel />
        ) : templateDrawerFrameId ? (
          <TemplateDrawer />
        ) : sceneControlSelection ? (
          <SceneControlPanel />
        ) : null
      }
      rightPanelSize={addFramePanelIsCompact ? 'compact' : 'normal'}
    >
      <div className="space-y-12 pb-12">
        {FirstRunPanel ? (
          <FirstRunPanel />
        ) : hasFrameSections ? (
          <>
            <FrameSectionGroup title="Active" sections={overviewActiveFrameSections} />
            <FrameSectionGroup
              title="Inactive"
              sections={overviewInactiveFrameSections}
              expanded={inactiveFramesExpanded}
              onToggle={toggleInactiveFramesExpanded}
            />
            {overviewArchivedFrameSections.length > 0 ? (
              <div className="space-y-8 pt-2">
                <button
                  type="button"
                  onClick={toggleArchivedFramesExpanded}
                  aria-expanded={archivedFramesExpanded}
                  className="frameos-icon-button frameos-muted flex w-full items-center gap-2 rounded-xl px-2 py-2 text-left text-sm font-semibold uppercase tracking-wide text-slate-500 transition hover:bg-white/55 hover:text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
                >
                  {archivedFramesExpanded ? (
                    <ChevronDownIcon className="h-5 w-5" />
                  ) : (
                    <ChevronRightIcon className="h-5 w-5" />
                  )}
                  <ArchiveBoxIcon className="h-5 w-5" />
                  <span className="flex-1">Archived</span>
                  <span className="rounded-full bg-slate-200 px-2 py-0.5 text-xs font-semibold text-slate-500">
                    {overviewArchivedFrameSections.length}
                  </span>
                </button>
                {archivedFramesExpanded
                  ? overviewArchivedFrameSections.map((section) => (
                      <FrameSection key={section.frame.id} section={section} />
                    ))
                  : null}
              </div>
            ) : null}
          </>
        ) : framesLoading ? (
          <FramesLoadingPlaceholder />
        ) : (
          <div className="frameos-muted flex h-[50vh] items-center justify-center">
            <div className="text-center">
              <PhotoIcon className="mx-auto mb-3 h-10 w-10 text-slate-300" />
              <div className="text-base font-semibold">No frames found</div>
              <div className="mt-1 text-sm">Add a frame or clear the search.</div>
            </div>
          </div>
        )}
      </div>
    </FrameosShell>
  )
}

export default FramesHome
