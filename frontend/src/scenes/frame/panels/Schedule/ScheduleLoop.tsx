import type { DragEvent } from 'react'
import clsx from 'clsx'
import { Group } from 'kea-forms'
import { useActions, useValues } from 'kea'
import { ArrowPathRoundedSquareIcon, ChevronDownIcon, ChevronUpIcon, XMarkIcon } from '@heroicons/react/24/outline'
import { Button } from '../../../../components/Button'
import { FrameImage } from '../../../../components/FrameImage'
import { Select } from '../../../../components/Select'
import { Switch } from '../../../../components/Switch'
import type { FrameId, FrameScene, ScheduledEvent } from '../../../../types'
import {
  scheduleLoopMinuteChoices,
  scheduleLoopMinutes,
  scheduleLoopRun,
  scheduleMinutesLabel,
  type ScheduleRow,
} from '../../../../utils/scheduleLoops'
import { getFrameosSceneDragData, hasFrameosSceneDragData } from '../../../workspace/sceneDrag'
import { scheduleLogic } from './scheduleLogic'
import {
  CompactScheduleField,
  hourOptions,
  minuteOptions,
  SceneStateFields,
  sceneName,
  timeLabel,
  weekDayOptions,
  weekDays,
} from './scheduleFields'

interface ScheduleLoopProps {
  frameId: FrameId
  row: ScheduleRow<ScheduledEvent>
  /** Off by its own switch or the schedule's. */
  inactive: boolean
}

function LoopSceneImage({
  frameId,
  scene,
  className,
}: {
  frameId: FrameId
  scene: FrameScene | undefined
  className: string
}): JSX.Element {
  return (
    <div className={clsx('shrink-0 overflow-hidden rounded-lg bg-slate-200/60', className)}>
      {scene ? (
        <FrameImage
          frameId={frameId}
          sceneId={scene.id}
          thumb
          refreshable={false}
          objectFit="cover"
          className="h-full w-full rounded-none"
        />
      ) : null}
    </div>
  )
}

/** A loop on the schedule: a container that scenes are dropped into (docs/schedule.md). */
export function ScheduleLoop({ frameId, row, inactive }: ScheduleLoopProps): JSX.Element {
  const { dropLoop, editingEvents, events, fieldsForScene, sortedScenes } = useValues(scheduleLogic({ frameId }))
  const {
    addSceneToLoop,
    changeLoop,
    closeEvent,
    deleteLoop,
    editEvent,
    hideDropZone,
    moveLoopScene,
    removeLoopScene,
    setDropLoop,
    setEventLocation,
    showDropZone,
  } = useActions(scheduleLogic({ frameId }))

  const over = dropLoop === row.id
  const open = !!editingEvents[row.id]
  const { first } = row
  const turns = (row.loop ?? []).filter((turn) => turn.payload?.sceneId)
  const minutes = scheduleLoopMinutes(row.loop ?? [])
  const scenesById = new Map(sortedScenes.map((scene) => [scene.id, scene]))
  const nameOf = (turn: ScheduledEvent): string => sceneName(scenesById.get(turn.payload?.sceneId ?? ''))
  const run = scheduleLoopRun(events, turns)
  const unseen = turns.filter((turn) => (turn.at ?? 0) >= run)
  const paceOptions = [...new Set([...scheduleLoopMinuteChoices, minutes])]
    .sort((a, b) => a - b)
    .map((value) => ({ value, label: scheduleMinutesLabel(value) }))

  const handleDragOver = (event: DragEvent<HTMLDivElement>): void => {
    if (!hasFrameosSceneDragData(event.dataTransfer)) {
      return
    }
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = 'copy'
    showDropZone()
    setDropLoop(row.id)
  }
  // Going from the loop onto something inside it is no leaving.
  const handleDragLeave = (event: DragEvent<HTMLDivElement>): void => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setDropLoop(null)
    }
  }
  const handleDrop = (event: DragEvent<HTMLDivElement>): void => {
    const sceneId = getFrameosSceneDragData(event.dataTransfer)
    if (!sceneId) {
      hideDropZone()
      return
    }
    event.preventDefault()
    event.stopPropagation()
    addSceneToLoop(row.id, sceneId)
  }

  const header = (
    <button
      type="button"
      aria-expanded={open}
      onClick={() => (open ? closeEvent(row.id) : editEvent(row.id))}
      className="flex w-full items-center gap-3 rounded-2xl text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
    >
      <div className="flex h-16 w-20 shrink-0 items-center justify-center rounded-xl bg-slate-200/60">
        <ArrowPathRoundedSquareIcon className="h-7 w-7 text-slate-500" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <div className="truncate text-sm font-semibold">
            {turns.length === 0
              ? 'Empty loop'
              : `Loop of ${turns.length} ${turns.length === 1 ? 'scene' : 'scenes'}, ${scheduleMinutesLabel(minutes)} each`}
          </div>
          {first.disabled ? (
            <span className="shrink-0 rounded-full bg-slate-500/12 px-2 py-0.5 text-[10px] font-semibold uppercase text-slate-500">
              Disabled
            </span>
          ) : null}
        </div>
        <div className="frame-tool-muted mt-0.5 text-xs">
          {weekDays[String(first.weekday || 0)]} from {timeLabel(first)}, until the next scene
        </div>
      </div>
    </button>
  )

  return (
    <div
      data-schedule-loop={row.id}
      onDragEnter={handleDragOver}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={clsx(
        '@container space-y-3 border transition',
        open ? 'rounded-[22px] p-4' : 'rounded-2xl p-2',
        over
          ? 'frameos-primary-drop-target border-dashed'
          : open
            ? 'frame-tool-card'
            : 'border-[var(--tool-border)] bg-[var(--tool-bg-strong)]',
        inactive && 'opacity-70'
      )}
    >
      {header}
      {!open && turns.length > 0 ? (
        <div className="flex gap-2 overflow-x-auto pl-1">
          {turns.map((turn) => (
            <div key={turn.id} className="w-16 shrink-0" title={nameOf(turn)}>
              <LoopSceneImage
                frameId={frameId}
                scene={scenesById.get(turn.payload?.sceneId ?? '')}
                className="h-11 w-16"
              />
              <div className="frame-tool-muted mt-1 truncate text-[11px]">{nameOf(turn)}</div>
            </div>
          ))}
        </div>
      ) : null}
      {open ? (
        <>
          <div className="grid grid-cols-2 gap-3 @md:grid-cols-[minmax(7rem,1fr)_minmax(4.5rem,5rem)_minmax(4.5rem,5rem)_minmax(6rem,7rem)]">
            <CompactScheduleField label="Repeats" className="col-span-2 @md:col-span-1">
              <Select
                options={weekDayOptions}
                value={first.weekday || 0}
                onChange={(value) => changeLoop(row.id, { weekday: parseInt(value) })}
                className="h-9 min-w-0"
              />
            </CompactScheduleField>
            <CompactScheduleField label="Hour">
              <Select
                options={hourOptions}
                value={first.hour}
                onChange={(value) => changeLoop(row.id, { hour: parseInt(value) })}
                className="h-9 min-w-0 px-2"
              />
            </CompactScheduleField>
            <CompactScheduleField label="Minute">
              <Select
                options={minuteOptions}
                value={first.minute}
                onChange={(value) => changeLoop(row.id, { minute: parseInt(value) })}
                className="h-9 min-w-0 px-2"
              />
            </CompactScheduleField>
            <CompactScheduleField label="Each scene" className="col-span-2 @md:col-span-1">
              <Select
                options={paceOptions}
                value={minutes}
                onChange={(value) => changeLoop(row.id, { minutes: parseInt(value) })}
                className="h-9 min-w-0 px-2"
              />
            </CompactScheduleField>
          </div>
          <div className="space-y-2">
            {turns.map((turn, index) => {
              const sceneId = turn.payload?.sceneId ?? ''
              const fields = fieldsForScene[sceneId] ?? []
              const settingsOpen = !!editingEvents[turn.id]
              return (
                <div key={turn.id} className="rounded-xl border border-[var(--tool-border)] p-2">
                  <div className="flex items-center gap-2">
                    <LoopSceneImage frameId={frameId} scene={scenesById.get(sceneId)} className="h-10 w-14" />
                    <button
                      type="button"
                      disabled={fields.length === 0}
                      aria-expanded={settingsOpen}
                      onClick={() => (settingsOpen ? closeEvent(turn.id) : editEvent(turn.id))}
                      className="min-w-0 flex-1 text-left"
                    >
                      <div className="truncate text-sm font-semibold">{nameOf(turn)}</div>
                      <div className="frame-tool-muted text-xs">
                        {unseen.includes(turn)
                          ? 'Never shown: the next scene starts before its turn'
                          : fields.length > 0
                            ? settingsOpen
                              ? 'Hide settings'
                              : 'Settings'
                            : null}
                      </div>
                    </button>
                    <Button
                      color="secondary"
                      size="small"
                      disabled={index === 0}
                      title="Earlier"
                      aria-label={`Move ${nameOf(turn)} earlier`}
                      onClick={() => moveLoopScene(row.id, turn.id, -1)}
                    >
                      <ChevronUpIcon className="h-4 w-4" />
                    </Button>
                    <Button
                      color="secondary"
                      size="small"
                      disabled={index === turns.length - 1}
                      title="Later"
                      aria-label={`Move ${nameOf(turn)} later`}
                      onClick={() => moveLoopScene(row.id, turn.id, 1)}
                    >
                      <ChevronDownIcon className="h-4 w-4" />
                    </Button>
                    <Button
                      color="secondary"
                      size="small"
                      title="Remove from the loop"
                      aria-label={`Remove ${nameOf(turn)} from the loop`}
                      onClick={() => removeLoopScene(row.id, turn.id)}
                    >
                      <XMarkIcon className="h-4 w-4" />
                    </Button>
                  </div>
                  {settingsOpen ? (
                    <Group name={['schedule', 'events', events.findIndex((event) => event.id === turn.id), 'payload']}>
                      <SceneStateFields
                        frameId={frameId}
                        event={turn}
                        eventFields={fields}
                        setEventLocation={setEventLocation}
                      />
                    </Group>
                  ) : null}
                </div>
              )
            })}
            <div className="flex items-center gap-3 rounded-xl border border-dashed border-[var(--tool-border)] p-3">
              <div className="frame-tool-muted min-w-0 flex-1 text-xs">Drag scenes here, or pick one.</div>
              <div className="w-44 shrink-0">
                <Select
                  options={[
                    { value: '', label: 'Add a scene…' },
                    ...sortedScenes.map((scene) => ({ value: scene.id, label: sceneName(scene) })),
                  ]}
                  value=""
                  onChange={(sceneId) => sceneId && addSceneToLoop(row.id, sceneId)}
                  className="h-9 min-w-0"
                />
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-500/20 pt-4">
            <Switch
              label="Loop enabled"
              value={!first.disabled}
              onChange={(enabled) => changeLoop(row.id, { disabled: !enabled })}
            />
            <div className="flex gap-2">
              <Button color="secondary" onClick={() => deleteLoop(row.id)}>
                Delete
              </Button>
              <Button color="primary" onClick={() => closeEvent(row.id)}>
                Done
              </Button>
            </div>
          </div>
        </>
      ) : null}
    </div>
  )
}
