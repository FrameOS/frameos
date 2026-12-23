import { Fragment, type DragEvent } from 'react'
import { Form, Group } from 'kea-forms'
import { frameLogic } from '../../frameLogic'
import { Field } from '../../../../components/Field'
import { Button } from '../../../../components/Button'
import { Select } from '../../../../components/Select'
import { TextInput } from '../../../../components/TextInput'
import { FrameImage } from '../../../../components/FrameImage'
import { useActions, useValues } from 'kea'
import { scheduleLogic } from './scheduleLogic'
import {
  ArrowPathIcon,
  BoltIcon,
  CalendarDaysIcon,
  LightBulbIcon,
  MoonIcon,
  PowerIcon,
  SpeakerWaveIcon,
  SpeakerXMarkIcon,
} from '@heroicons/react/24/outline'
import { StateFieldEdit } from '../Scenes/StateFieldEdit'
import { FrameScene, ScheduledEvent, StateField, FrameId } from '../../../../types'
import {
  isScheduledCustomEvent,
  isScheduledDisplayEvent,
  isScheduledSettingEvent,
  isScheduledSystemEvent,
  ScheduledCustomEventGroup,
  ScheduledDisplayEventName,
  ScheduledSystemEventName,
  scheduledDisplayEvents,
  scheduledEventIsSceneChange,
  scheduledEventOptions,
  scheduledSettingEvents,
  scheduledSystemEvents,
  scheduledSystemEventLabel,
  scheduledSystemEventsMinVersion,
  scheduledVolumeChoice,
  scheduledVolumePayload,
  scheduledVolumeTitle,
  type ScheduledVolumeChoice,
} from '../../../../utils/scheduleEvents'
import { cloudFrameSupportsSettingsFrom } from '../../../../utils/cloudFrameSettings'
import { deviceSwitchesDisplay, frameDisplayDevice, workspaceMode } from '../../../workspace/workspaceSurfaces'
import { visiblePublicStateFields } from '../../../../utils/showIf'
import { REFRESH_INTERVAL_ROLE } from '../../../../utils/refreshInterval'
import { type GeoLocation, locationFieldPair } from '../../../../utils/geolocation'
import { Switch } from '../../../../components/Switch'
import clsx from 'clsx'
import { getFrameosSceneDragData, hasFrameosSceneDragData, setFrameosSceneDragData } from '../../../workspace/sceneDrag'
import { SceneDependencyConnector } from '../../../workspace/SceneDependencyConnector'
import { SceneLinkedTag } from '../../../workspace/SceneLinkedTag'
import { buildSceneDependencyEntries, buildSceneDependencyGraph } from '../../../workspace/sceneDependencyGrouping'
import { sceneChildExpansionKey, sceneChildExpansionPath, workspaceLogic } from '../../../workspace/workspaceLogic'

const weekDayOptions = [
  { value: 0, label: 'Every day' },
  { value: 8, label: 'Weekdays' },
  { value: 9, label: 'Weekends' },
  { value: 1, label: 'Mondays' },
  { value: 2, label: 'Tuesdays' },
  { value: 3, label: 'Wednesdays' },
  { value: 4, label: 'Thursdays' },
  { value: 5, label: 'Fridays' },
  { value: 6, label: 'Saturdays' },
  { value: 7, label: 'Sundays' },
]
const weekDays = Object.fromEntries(weekDayOptions.map((option) => [option.value, option.label]))

const hourOptions = [...Array(24).keys()].map((hour) => ({
  value: hour,
  label: hour < 10 ? `0${hour}` : hour.toString(),
}))
const minuteOptions = [...Array(60).keys()].map((minute) => ({
  value: minute,
  label: minute < 10 ? `0${minute}` : minute.toString(),
}))

function timeLabel(event: ScheduledEvent): string {
  return `${event.hour < 10 ? '0' : ''}${event.hour}:${event.minute < 10 ? '0' : ''}${event.minute}`
}

function sceneName(scene: FrameScene | null | undefined, fallback = 'Unspecified scene'): string {
  return scene?.name || scene?.id || fallback
}

function entryTitle(event: ScheduledEvent, scene: FrameScene | null | undefined): string {
  return isScheduledSystemEvent(event.event) || isScheduledDisplayEvent(event.event)
    ? scheduledSystemEventLabel(event.event)
    : event.event === 'setVolume'
      ? scheduledVolumeTitle(event.payload)
      : isScheduledCustomEvent(event.event)
        ? event.event
        : sceneName(scene)
}

/** A Set the volume entry's icon: the speaker, crossed out when it mutes. */
function VolumeEventIcon({ event, className }: { event: ScheduledEvent; className?: string }): JSX.Element {
  return scheduledVolumeChoice(event.payload) === 'mute' ? (
    <SpeakerXMarkIcon className={className} />
  ) : (
    <SpeakerWaveIcon className={className} />
  )
}

const volumeChoiceOptions: { value: ScheduledVolumeChoice; label: string }[] = [
  { value: 'mute', label: 'Mute' },
  { value: 'unmute', label: 'Unmute' },
  { value: 'volume', label: 'Set the volume' },
]

function SystemEventIcon({ event, className }: { event: ScheduledSystemEventName; className?: string }): JSX.Element {
  return event === 'reboot' ? <PowerIcon className={className} /> : <ArrowPathIcon className={className} />
}

/** The frame menu's icons for the same two. */
function DisplayEventIcon({ event, className }: { event: ScheduledDisplayEventName; className?: string }): JSX.Element {
  return event === 'turnOff' ? <MoonIcon className={className} /> : <LightBulbIcon className={className} />
}

function entryCountLabel(count: number): string {
  if (count === 0) {
    return 'Not scheduled'
  }
  return `${count} ${count === 1 ? 'entry' : 'entries'}`
}

interface SceneScheduleCardProps {
  frameId: FrameId
  scene: FrameScene
  eventCount: number
  layout: 'strip' | 'grid' | 'responsive'
  nested?: boolean
  linkedBy?: FrameScene[]
  childSceneCount?: number
  childrenExpanded?: boolean
  onToggleChildren?: () => void
  addEventForScene: (sceneId: string) => void
  showDropZone: () => void
  hideDropZone: () => void
}

function SceneScheduleCard({
  frameId,
  scene,
  eventCount,
  layout,
  nested,
  linkedBy,
  childSceneCount = 0,
  childrenExpanded,
  onToggleChildren,
  addEventForScene,
  showDropZone,
  hideDropZone,
}: SceneScheduleCardProps): JSX.Element {
  const hasChildScenes = childSceneCount > 0
  const sizeClassName =
    layout === 'grid'
      ? 'min-w-0'
      : layout === 'responsive'
        ? 'min-w-[8.5rem] max-w-[9.5rem] flex-none'
        : 'min-w-[8.5rem] max-w-[9.5rem] flex-none'

  return (
    <div className={clsx('relative', sizeClassName)}>
      {nested ? <SceneDependencyConnector compact /> : null}
      <div
        draggable={Boolean(scene.id)}
        onDragStart={(dragEvent) => {
          if (scene.id) {
            setFrameosSceneDragData(dragEvent.dataTransfer, scene.id)
            showDropZone()
          }
        }}
        onDragEnd={hideDropZone}
        className={clsx(
          'frameos-primary-hover-border frameos-scene-picker-card group relative z-[1] flex w-full overflow-hidden rounded-lg border border-[var(--tool-border)] bg-[var(--tool-bg-strong)] text-left shadow-sm transition hover:-translate-y-0.5 hover:shadow-lg focus-within:ring-2 focus-within:ring-blue-400',
          nested && 'frameos-scene-child-tile'
        )}
        title={`Add ${sceneName(scene)} to the schedule`}
      >
        <button type="button" onClick={() => addEventForScene(scene.id)} className="flex w-full flex-col text-left">
          <div className="relative aspect-[4/3] overflow-hidden bg-slate-200/60">
            <FrameImage
              frameId={frameId}
              sceneId={scene.id}
              thumb
              refreshable={false}
              objectFit="cover"
              className="h-full w-full rounded-none transition duration-200 group-hover:scale-[1.03]"
            />
            {!nested && linkedBy?.length ? (
              <SceneLinkedTag parents={linkedBy} className="absolute bottom-1.5 left-1.5 max-w-[calc(100%-0.75rem)]" />
            ) : null}
          </div>
          <div className="min-w-0 px-3 py-2">
            <div className="truncate text-sm font-semibold">{sceneName(scene)}</div>
            <div className="frame-tool-muted mt-0.5 text-xs">{entryCountLabel(eventCount)}</div>
          </div>
        </button>
        {hasChildScenes ? (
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
            className="frameos-scene-child-toggle frameos-scene-child-toggle--compact absolute right-2 top-2 z-20 flex h-7 min-w-7 items-center justify-center rounded-lg px-1.5 text-[11px] font-bold shadow-sm backdrop-blur-sm transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
          >
            {childrenExpanded ? '-' : '+'}
            {childSceneCount}
          </button>
        ) : null}
      </div>
    </div>
  )
}

interface ScheduleEntryCardProps {
  frameId: FrameId
  event: ScheduledEvent
  scene: FrameScene | null
  className?: string
}

interface ScheduleEntryDropTargetProps {
  index: number
  children: JSX.Element
  addEventForScene: (sceneId: string, insertIndex?: number | null) => void
  hideDropZone: () => void
  setDropIndex: (dropIndex: number | null) => void
  showDropZone: () => void
}

interface ScheduleDropSlotProps {
  index: number
  active: boolean
  addEventForScene: (sceneId: string, insertIndex?: number | null) => void
  hideDropZone: () => void
  setDropIndex: (dropIndex: number | null) => void
  showDropZone: () => void
}

function ScheduleDropSlot({
  index,
  active,
  addEventForScene,
  hideDropZone,
  setDropIndex,
  showDropZone,
}: ScheduleDropSlotProps): JSX.Element {
  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!hasFrameosSceneDragData(event.dataTransfer)) {
      return
    }
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = 'copy'
    showDropZone()
    setDropIndex(index)
  }

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    const sceneId = getFrameosSceneDragData(event.dataTransfer)
    if (!sceneId) {
      hideDropZone()
      return
    }
    event.preventDefault()
    event.stopPropagation()
    addEventForScene(sceneId, index)
  }

  return (
    <div
      onDragEnter={handleDragOver}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
      className={clsx('relative z-30 flex h-6 items-center transition-all', active ? 'h-10' : '')}
    >
      <div
        className={clsx(
          'w-full rounded-full border-2 border-dashed transition-all',
          active ? 'frameos-primary-drop-target h-8' : 'frameos-primary-drop-placeholder h-2 bg-white/55'
        )}
      />
    </div>
  )
}

function scheduleEntryDropIndex(event: DragEvent<HTMLDivElement>, index: number): number {
  const rect = event.currentTarget.getBoundingClientRect()
  const midpoint = rect.top + rect.height / 2
  return event.clientY < midpoint ? index : index + 1
}

function ScheduleEntryDropTarget({
  index,
  children,
  addEventForScene,
  hideDropZone,
  setDropIndex,
  showDropZone,
}: ScheduleEntryDropTargetProps): JSX.Element {
  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!hasFrameosSceneDragData(event.dataTransfer)) {
      return
    }
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = 'copy'
    showDropZone()
    setDropIndex(scheduleEntryDropIndex(event, index))
  }

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    const sceneId = getFrameosSceneDragData(event.dataTransfer)
    if (!sceneId) {
      hideDropZone()
      return
    }
    event.preventDefault()
    event.stopPropagation()
    addEventForScene(sceneId, scheduleEntryDropIndex(event, index))
  }

  return (
    <div onDragEnter={handleDragOver} onDragOver={handleDragOver} onDrop={handleDrop}>
      {children}
    </div>
  )
}

function ScheduleEntryCard({ frameId, event, scene, className }: ScheduleEntryCardProps): JSX.Element {
  return (
    <div
      className={clsx(
        'flex items-center gap-3 rounded-2xl border border-[var(--tool-border)] bg-[var(--tool-bg-strong)] p-2',
        className
      )}
    >
      <div className="h-16 w-20 shrink-0 overflow-hidden rounded-xl bg-slate-200/60">
        {isScheduledSystemEvent(event.event) ? (
          <div className="flex h-full w-full items-center justify-center">
            <SystemEventIcon event={event.event} className="h-7 w-7 text-slate-500" />
          </div>
        ) : isScheduledDisplayEvent(event.event) ? (
          <div className="flex h-full w-full items-center justify-center">
            <DisplayEventIcon event={event.event} className="h-7 w-7 text-slate-500" />
          </div>
        ) : isScheduledSettingEvent(event.event) ? (
          <div className="flex h-full w-full items-center justify-center">
            <VolumeEventIcon event={event} className="h-7 w-7 text-slate-500" />
          </div>
        ) : isScheduledCustomEvent(event.event) ? (
          <div className="flex h-full w-full items-center justify-center">
            <BoltIcon className="h-7 w-7 text-slate-500" />
          </div>
        ) : scene ? (
          <FrameImage
            frameId={frameId}
            sceneId={scene.id}
            thumb
            refreshable={false}
            objectFit="cover"
            className="h-full w-full rounded-none"
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center">
            <CalendarDaysIcon className="h-6 w-6 text-slate-400" />
          </div>
        )}
      </div>
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-2">
          <div className="truncate text-sm font-semibold">{entryTitle(event, scene)}</div>
          {event.disabled ? (
            <span className="shrink-0 rounded-full bg-slate-500/12 px-2 py-0.5 text-[10px] font-semibold uppercase text-slate-500">
              Disabled
            </span>
          ) : null}
        </div>
        <div className="frame-tool-muted mt-0.5 text-xs">
          {weekDays[String(event.weekday || 0)]} at {timeLabel(event)}
        </div>
      </div>
    </div>
  )
}

interface EditRowProps {
  frameId: FrameId
  event: ScheduledEvent
  scene: FrameScene | null
  eventFields: StateField[]
  /** Custom events a schedule may fire, per declaring scene (scheduleLogic). */
  customEventGroups: ScheduledCustomEventGroup[]
  /** null = system actions are not available for this frame (reason in systemEventsUnavailableReason). */
  systemEventsUnavailableReason: string | null
  /** null = the setting actions (Set the volume) are available for this frame. */
  /** Whether this frame's display can be switched off and on at all. */
  displayEventsOffered: boolean
  displayEventsUnavailableReason: string | null
  settingEventsUnavailableReason: string | null
  closeEvent: (id: string) => void
  deleteEvent: (id: string) => void
  setEventType: (id: string, eventType: string) => void
  setEventLocation: (id: string, location: GeoLocation) => void
}

function CompactScheduleField({
  label,
  children,
  className,
}: {
  label: string
  children: JSX.Element
  className?: string
}): JSX.Element {
  return (
    <div className={clsx('min-w-0 space-y-1', className)}>
      <div className="frame-tool-muted text-xs font-semibold uppercase tracking-wide">{label}</div>
      {children}
    </div>
  )
}

function EditRow({
  frameId,
  event,
  scene,
  eventFields,
  customEventGroups,
  systemEventsUnavailableReason,
  displayEventsOffered,
  displayEventsUnavailableReason,
  settingEventsUnavailableReason,
  closeEvent,
  deleteEvent,
  setEventType,
  setEventLocation,
}: EditRowProps) {
  const systemEvent = isScheduledSystemEvent(event.event)
  const displayEvent = isScheduledDisplayEvent(event.event)
  const settingEvent = isScheduledSettingEvent(event.event)
  const customEvent = isScheduledCustomEvent(event.event)
  const stateFields = visiblePublicStateFields(eventFields, event.payload?.state ?? {})
  const locationFields = locationFieldPair(stateFields)
  // An entry that already IS a system action stays editable even below the
  // firmware floor — hiding it would hide what the schedule will do. The same
  // goes for a display entry on a display that cannot be switched.
  const offeredOptions = scheduledEventOptions.filter(
    (option) => option.value === event.event || displayEventsOffered || !isScheduledDisplayEvent(option.value)
  )
  const actionOptions = [
    ...offeredOptions.map((option) => ({
      ...option,
      disabled:
        option.value !== event.event &&
        ((isScheduledSystemEvent(option.value) && systemEventsUnavailableReason !== null) ||
          (isScheduledDisplayEvent(option.value) && displayEventsUnavailableReason !== null) ||
          (isScheduledSettingEvent(option.value) && settingEventsUnavailableReason !== null)),
    })),
    ...customEventGroups,
  ]
  return (
    <div className="space-y-4">
      <button
        type="button"
        onClick={() => closeEvent(event.id)}
        className="group w-full rounded-2xl text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
      >
        <ScheduleEntryCard
          frameId={frameId}
          event={event}
          scene={scene}
          className="frameos-primary-group-hover-border transition group-hover:shadow-lg"
        />
      </button>
      <div className="grid grid-cols-2 gap-3 @md:grid-cols-[minmax(8rem,1fr)_minmax(4.5rem,5rem)_minmax(4.5rem,5rem)]">
        <CompactScheduleField label="Action" className="col-span-2 @md:col-span-3">
          <div title={systemEventsUnavailableReason ?? undefined}>
            <Select
              options={actionOptions}
              value={event.event}
              onChange={(value_) => setEventType(event.id, value_)}
              className="h-9 min-w-0"
            />
            {systemEvent ? (
              <div className="frame-tool-muted mt-1 text-xs">
                {scheduledSystemEvents.find((option) => option.value === event.event)?.description}
              </div>
            ) : null}
            {displayEvent ? (
              <div className="frame-tool-muted mt-1 text-xs">
                {displayEventsOffered
                  ? scheduledDisplayEvents.find((option) => option.value === event.event)?.description
                  : "This frame's display cannot be switched off and on, so this entry does nothing."}
              </div>
            ) : null}
            {settingEvent ? (
              <div className="frame-tool-muted mt-1 text-xs">
                {scheduledSettingEvents.find((option) => option.value === event.event)?.description}
              </div>
            ) : null}
            {customEvent ? (
              <div className="frame-tool-muted mt-1 text-xs">
                Sends "{event.event}" to the scene showing at that time. A scene receives it only if its Events panel
                lets a schedule fire it.
              </div>
            ) : null}
          </div>
        </CompactScheduleField>
        <CompactScheduleField label="Repeats" className="col-span-2 @md:col-span-1">
          <Field name="weekday" className="@md:!block">
            {({ value, onChange }) => (
              <Select
                options={weekDayOptions}
                value={value}
                onChange={(value_) => onChange(parseInt(value_))}
                className="h-9 min-w-0"
              />
            )}
          </Field>
        </CompactScheduleField>
        <CompactScheduleField label="Hour">
          <Field name="hour" className="@md:!block">
            {({ value, onChange }) => (
              <Select
                value={value}
                onChange={(value_) => onChange(parseInt(value_))}
                options={hourOptions}
                className="h-9 min-w-0 px-2"
              />
            )}
          </Field>
        </CompactScheduleField>
        <CompactScheduleField label="Minute">
          <Field name="minute" className="@md:!block">
            {({ value, onChange }) => (
              <Select
                value={value}
                onChange={(value_) => onChange(parseInt(value_))}
                options={minuteOptions}
                className="h-9 min-w-0 px-2"
              />
            )}
          </Field>
        </CompactScheduleField>
      </div>
      {event.event === 'setVolume' ? (
        <Field name="payload">
          {({ value, onChange }) => {
            const choice = scheduledVolumeChoice(value)
            return (
              <div className="mt-3 grid grid-cols-1 items-center gap-2 @md:grid-cols-[minmax(8rem,1fr)_minmax(0,2fr)]">
                <Select
                  options={volumeChoiceOptions}
                  value={choice}
                  onChange={(next) => onChange(scheduledVolumePayload(next as ScheduledVolumeChoice, value?.volume))}
                  className="h-9 min-w-0"
                />
                {choice === 'volume' ? (
                  <div className="flex items-center gap-3">
                    <input
                      type="range"
                      min={0}
                      max={100}
                      step={5}
                      value={value?.volume ?? 0}
                      onChange={(input) => onChange(scheduledVolumePayload('volume', Number(input.target.value)))}
                      aria-label="Volume"
                      className="w-full accent-blue-500"
                    />
                    <span className="w-12 shrink-0 text-right tabular-nums">{`${value?.volume ?? 0}%`}</span>
                  </div>
                ) : (
                  <span className="frame-tool-muted text-xs">
                    {choice === 'mute'
                      ? 'Nothing the frame plays is heard from this time on.'
                      : 'The frame is heard again, at its volume.'}
                  </span>
                )}
              </div>
            )
          }}
        </Field>
      ) : null}
      <Group name="payload">
        {scheduledEventIsSceneChange(event) && event.payload?.sceneId ? (
          <Group name="state">
            <div className="mt-3 space-y-3">
              <p className="frameos-muted text-xs">The scene&apos;s own settings, applied when this entry shows it.</p>
              {stateFields.map((field) => (
                <Field
                  key={field.name}
                  name={field.name}
                  label={field.label || field.name}
                  tooltip={
                    field.role === REFRESH_INTERVAL_ROLE
                      ? "The scene's refresh interval from this time on: how often it renders while it shows. The same setting as in the scene's own settings."
                      : undefined
                  }
                >
                  {({ value, onChange }) => (
                    <StateFieldEdit
                      field={field}
                      value={value}
                      onChange={onChange}
                      currentState={{}}
                      stateChanges={{}}
                      frameId={frameId}
                      onLocate={
                        field.name === locationFields?.first
                          ? (location) => setEventLocation(event.id, location)
                          : undefined
                      }
                    />
                  )}
                </Field>
              ))}
            </div>
          </Group>
        ) : null}
      </Group>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-500/20 pt-4">
        <Field name="disabled">
          {({ value, onChange }) => (
            <Switch label="Entry enabled" value={!value} onChange={(enabled) => onChange(!enabled)} />
          )}
        </Field>
        <div className="flex gap-2">
          <Button
            color="secondary"
            onClick={(event_) => {
              event_.stopPropagation()
              deleteEvent(event.id)
            }}
          >
            Delete
          </Button>
          <Button
            color="primary"
            onClick={(event_) => {
              event_.stopPropagation()
              closeEvent(event.id)
            }}
          >
            Done
          </Button>
        </div>
      </div>
    </div>
  )
}

interface ScheduleProps {
  scrollContainer?: boolean
  drawerMode?: boolean
}

export function Schedule({ scrollContainer = true, drawerMode = false }: ScheduleProps = {}) {
  const { frameId } = useValues(frameLogic)
  const {
    dropIndex,
    dropZoneVisible,
    editingEvents,
    events,
    filteredScenes,
    sceneSearch,
    sortedEvents,
    sortedScenes,
    fieldsForScene,
    customEventGroups,
    disabled,
    eventCountsByScene,
  } = useValues(scheduleLogic({ frameId }))
  const { frameAssetFolderExpansion } = useValues(workspaceLogic)
  const {
    editEvent,
    addEventForScene,
    addSystemEvent,
    setEventType,
    setEventLocation,
    closeEvent,
    deleteEvent,
    hideDropZone,
    setDropIndex,
    setSceneSearch,
    showDropZone,
  } = useActions(scheduleLogic({ frameId }))
  const { frame, frameForm } = useValues(frameLogic)
  // Cloud-managed frames: older firmware fires restart/reboot entries onto
  // the scene as a no-op, so below the floor the buttons are disabled with a
  // reason, never hidden (the settings panel's convention). Backend frames get
  // the runtime they were deployed with, so no gate there.
  const systemEventsUnavailableReason =
    workspaceMode() === 'cloud' &&
    !cloudFrameSupportsSettingsFrom(scheduledSystemEventsMinVersion, frame.frameos_version)
      ? frame.frameos_version
        ? `Scheduled restarts and reboots need FrameOS ${scheduledSystemEventsMinVersion} or newer on the frame (this one reports ${frame.frameos_version}). Update the frame to schedule them here.`
        : `Scheduled restarts and reboots need FrameOS ${scheduledSystemEventsMinVersion} or newer on the frame. It has not reported a version yet.`
      : null
  // The display's off and on, where its driver switches it (never on e-paper,
  // which holds its picture unpowered), and on their own floor.
  const displayEventsOffered = deviceSwitchesDisplay(frameForm.device ?? frameDisplayDevice(frame))
  const displayEventsMinVersion = scheduledDisplayEvents[0]?.since ?? ''
  const displayEventsUnavailableReason =
    workspaceMode() === 'cloud' &&
    displayEventsMinVersion &&
    !cloudFrameSupportsSettingsFrom(displayEventsMinVersion, frame.frameos_version)
      ? frame.frameos_version
        ? `Switching the display on a schedule needs FrameOS ${displayEventsMinVersion} or newer on the frame (this one reports ${frame.frameos_version}). Update the frame to schedule it here.`
        : `Switching the display on a schedule needs FrameOS ${displayEventsMinVersion} or newer on the frame. It has not reported a version yet.`
      : null
  // The same rule for the setting actions, each on its own floor (Set the
  // volume: the FrameOS that has a volume).
  const settingEventsMinVersion = scheduledSettingEvents[0]?.since ?? ''
  const settingEventsUnavailableReason =
    workspaceMode() === 'cloud' &&
    settingEventsMinVersion &&
    !cloudFrameSupportsSettingsFrom(settingEventsMinVersion, frame.frameos_version)
      ? frame.frameos_version
        ? `A scheduled volume needs FrameOS ${settingEventsMinVersion} or newer on the frame (this one reports ${frame.frameos_version}). Update the frame to schedule it here.`
        : `A scheduled volume needs FrameOS ${settingEventsMinVersion} or newer on the frame. It has not reported a version yet.`
      : null
  const { setFrameAssetFolderExpanded } = useActions(workspaceLogic)
  const scenesById = Object.fromEntries(sortedScenes.map((scene) => [scene.id, scene]))
  const { childrenBySceneId, parentsBySceneId, sceneById } = buildSceneDependencyGraph(sortedScenes)
  const scenePickerEntries = buildSceneDependencyEntries({
    childrenBySceneId,
    frameId,
    matchingSceneIds: sceneSearch.trim() ? new Set(filteredScenes.map((scene) => scene.id)) : null,
    sceneById,
    sceneChildExpansion: frameAssetFolderExpansion,
    scenes: sortedScenes,
  })

  const dragIsInsidePanel = (event: DragEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    return (
      event.clientX >= rect.left &&
      event.clientX <= rect.right &&
      event.clientY >= rect.top &&
      event.clientY <= rect.bottom
    )
  }

  const handleDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!hasFrameosSceneDragData(event.dataTransfer)) {
      return
    }
    event.preventDefault()
    showDropZone()
  }

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!hasFrameosSceneDragData(event.dataTransfer)) {
      return
    }
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
    showDropZone()
    setDropIndex(null)
  }

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!hasFrameosSceneDragData(event.dataTransfer) || dragIsInsidePanel(event)) {
      return
    }
    hideDropZone()
  }

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    const sceneId = getFrameosSceneDragData(event.dataTransfer)
    if (!sceneId) {
      hideDropZone()
      return
    }
    event.preventDefault()
    addEventForScene(sceneId, dropIndex ?? sortedEvents.length)
  }

  const sceneCardLayout = drawerMode ? 'strip' : 'responsive'
  const scenePicker = (
    <div className="frame-tool-card overflow-hidden rounded-[22px]">
      <div className="p-4">
        <div className="mb-3 flex items-center justify-between gap-3">
          <TextInput
            value={sceneSearch}
            onChange={setSceneSearch}
            placeholder="Find scenes..."
            className="h-9 rounded-xl"
          />
          <div className="flex shrink-0 items-center gap-2">
            <div className="frame-tool-muted text-xs">
              {filteredScenes.length}/{sortedScenes.length}
            </div>
          </div>
        </div>
        {scenePickerEntries.length ? (
          <div
            className={clsx(
              drawerMode
                ? '-mx-1 flex gap-3 overflow-x-auto px-1 pb-1'
                : '-mx-1 flex gap-3 overflow-x-auto px-1 pb-1 @5xl:mx-0 @5xl:flex-wrap @5xl:overflow-visible @5xl:px-0 @5xl:pb-0'
            )}
          >
            {scenePickerEntries.map(({ scene, key, nested }) => {
              const childSceneCount = childrenBySceneId.get(scene.id)?.length ?? 0
              const childrenExpanded = !!frameAssetFolderExpansion[sceneChildExpansionKey(frameId, scene.id)]
              return (
                <SceneScheduleCard
                  key={key}
                  frameId={frameId}
                  scene={scene}
                  eventCount={eventCountsByScene[scene.id] ?? 0}
                  layout={sceneCardLayout}
                  nested={nested}
                  linkedBy={parentsBySceneId.get(scene.id)}
                  childSceneCount={childSceneCount}
                  childrenExpanded={childrenExpanded}
                  onToggleChildren={() =>
                    setFrameAssetFolderExpanded(frameId, sceneChildExpansionPath(scene.id), !childrenExpanded)
                  }
                  addEventForScene={addEventForScene}
                  showDropZone={showDropZone}
                  hideDropZone={hideDropZone}
                />
              )
            })}
          </div>
        ) : sortedScenes.length ? (
          <div className="rounded-2xl border border-dashed border-[var(--tool-border)] px-4 py-5 text-center">
            <div className="text-sm font-semibold">No matching scenes</div>
          </div>
        ) : (
          <div className="rounded-2xl border border-dashed border-[var(--tool-border)] px-4 py-5 text-center">
            <div className="text-sm font-semibold">No scenes yet</div>
            <div className="frame-tool-muted mt-1 text-xs">Create scenes before scheduling them.</div>
          </div>
        )}
      </div>
    </div>
  )

  const maintenancePicker = (
    <div className="frame-tool-card overflow-hidden rounded-[22px]">
      <div className="p-4">
        <div className="mb-3 flex items-center justify-between gap-3">
          <div className="text-sm font-semibold">Frame actions</div>
          <div className="frame-tool-muted text-xs">No scene, just an action</div>
        </div>
        <div className="flex flex-wrap gap-2" title={systemEventsUnavailableReason ?? undefined}>
          {displayEventsOffered
            ? scheduledDisplayEvents.map((option) => (
                <Button
                  key={option.value}
                  color="secondary"
                  size="small"
                  disabled={displayEventsUnavailableReason !== null}
                  onClick={() => addSystemEvent(option.value)}
                  title={displayEventsUnavailableReason ?? option.description}
                  className="flex items-center gap-1.5"
                >
                  <DisplayEventIcon event={option.value} className="h-4 w-4" />
                  {option.label}
                </Button>
              ))
            : null}
          {scheduledSystemEvents.map((option) => (
            <Button
              key={option.value}
              color="secondary"
              size="small"
              disabled={systemEventsUnavailableReason !== null}
              onClick={() => addSystemEvent(option.value)}
              title={systemEventsUnavailableReason ?? option.description}
              className="flex items-center gap-1.5"
            >
              <SystemEventIcon event={option.value} className="h-4 w-4" />
              {option.label}
            </Button>
          ))}
          {scheduledSettingEvents.map((option) => (
            <Button
              key={option.value}
              color="secondary"
              size="small"
              disabled={settingEventsUnavailableReason !== null}
              onClick={() => addSystemEvent(option.value)}
              title={settingEventsUnavailableReason ?? option.description}
              className="flex items-center gap-1.5"
            >
              <SpeakerWaveIcon className="h-4 w-4" />
              {option.label}
            </Button>
          ))}
        </div>
        {systemEventsUnavailableReason ? (
          <div className="frame-tool-muted mt-2 text-xs">{systemEventsUnavailableReason}</div>
        ) : null}
        {displayEventsOffered && displayEventsUnavailableReason ? (
          <div className="frame-tool-muted mt-2 text-xs">{displayEventsUnavailableReason}</div>
        ) : null}
        {settingEventsUnavailableReason && settingEventsUnavailableReason !== systemEventsUnavailableReason ? (
          <div className="frame-tool-muted mt-2 text-xs">{settingEventsUnavailableReason}</div>
        ) : null}
      </div>
    </div>
  )

  const scheduleEntries = (
    <div className="space-y-2">
      {dropZoneVisible ? (
        <ScheduleDropSlot
          index={0}
          active={dropIndex === 0}
          addEventForScene={addEventForScene}
          hideDropZone={hideDropZone}
          setDropIndex={setDropIndex}
          showDropZone={showDropZone}
        />
      ) : null}
      {sortedEvents.length === 0 ? (
        <div className="frame-tool-card rounded-[22px] border-dashed p-5 text-center">
          <div className="text-sm font-semibold">Nothing scheduled. Drag a scene here, or add a frame action.</div>
        </div>
      ) : null}
      {sortedEvents.map((event, sortedIndex) => {
        const eventIndex = events.findIndex((candidate) => candidate.id === event.id)
        if (eventIndex === -1) {
          return null
        }
        const sceneId = scheduledEventIsSceneChange(event) ? (event.payload?.sceneId ?? '') : ''
        const scene = (sceneId ? scenesById[sceneId] : null) ?? null
        const inactive = event.disabled || disabled

        return (
          <Fragment key={event.id}>
            {editingEvents[event.id] ? (
              <ScheduleEntryDropTarget
                index={sortedIndex}
                addEventForScene={addEventForScene}
                hideDropZone={hideDropZone}
                setDropIndex={setDropIndex}
                showDropZone={showDropZone}
              >
                <div
                  className={clsx(
                    'frame-tool-card @container rounded-[22px] p-4 transition',
                    inactive ? 'opacity-70' : ''
                  )}
                >
                  <Group name={['schedule', 'events', eventIndex]}>
                    <EditRow
                      frameId={frameId}
                      event={event}
                      scene={scene}
                      eventFields={(sceneId ? fieldsForScene[sceneId] : undefined) ?? []}
                      customEventGroups={customEventGroups}
                      systemEventsUnavailableReason={systemEventsUnavailableReason}
                      displayEventsOffered={displayEventsOffered}
                      displayEventsUnavailableReason={displayEventsUnavailableReason}
                      settingEventsUnavailableReason={settingEventsUnavailableReason}
                      closeEvent={closeEvent}
                      deleteEvent={deleteEvent}
                      setEventType={setEventType}
                      setEventLocation={setEventLocation}
                    />
                  </Group>
                </div>
              </ScheduleEntryDropTarget>
            ) : (
              <ScheduleEntryDropTarget
                index={sortedIndex}
                addEventForScene={addEventForScene}
                hideDropZone={hideDropZone}
                setDropIndex={setDropIndex}
                showDropZone={showDropZone}
              >
                <button
                  type="button"
                  draggable={Boolean(sceneId)}
                  onDragStart={(dragEvent) => {
                    if (sceneId) {
                      setFrameosSceneDragData(dragEvent.dataTransfer, sceneId)
                      showDropZone()
                    }
                  }}
                  onDragEnd={hideDropZone}
                  onClick={() => editEvent(event.id)}
                  className={clsx(
                    'group @container w-full rounded-2xl text-left transition hover:-translate-y-0.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400',
                    inactive ? 'opacity-70' : ''
                  )}
                >
                  <ScheduleEntryCard
                    frameId={frameId}
                    event={event}
                    scene={scene}
                    className="frameos-primary-group-hover-border transition group-hover:shadow-lg"
                  />
                </button>
              </ScheduleEntryDropTarget>
            )}
            {dropZoneVisible ? (
              <ScheduleDropSlot
                index={sortedIndex + 1}
                active={dropIndex === sortedIndex + 1}
                addEventForScene={addEventForScene}
                hideDropZone={hideDropZone}
                setDropIndex={setDropIndex}
                showDropZone={showDropZone}
              />
            ) : null}
          </Fragment>
        )
      })}
    </div>
  )

  const scheduleColumn = (
    <div className="space-y-3">
      <div className="flex justify-start px-1">
        <Field name={['schedule', 'disabled']}>
          {({ value, onChange }) => (
            <Switch label="Enable schedule" value={!value} onChange={(enabled) => onChange(!enabled)} />
          )}
        </Field>
      </div>
      {scheduleEntries}
    </div>
  )

  return (
    <div
      className={clsx(
        'frame-tool-panel @container relative min-h-full',
        scrollContainer ? 'h-full overflow-y-auto pr-2' : 'overflow-visible'
      )}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {dropZoneVisible ? (
        <div className="pointer-events-none absolute right-3 top-3 z-20 rounded-full border border-[color:var(--tool-border)] bg-[var(--tool-bg-strong)] px-3 py-1.5 text-xs font-semibold text-[color:var(--tool-strong)] shadow-sm">
          Drop into schedule
        </div>
      ) : null}
      <Form logic={frameLogic} formKey="frameForm" className="space-y-4">
        <div
          className={clsx(
            drawerMode
              ? 'space-y-4'
              : 'grid gap-5 @5xl:grid-cols-[minmax(17rem,0.8fr)_minmax(24rem,1.2fr)] @5xl:items-start'
          )}
        >
          <div className="space-y-4">
            {scenePicker}
            {maintenancePicker}
          </div>
          {scheduleColumn}
        </div>
      </Form>
    </div>
  )
}
