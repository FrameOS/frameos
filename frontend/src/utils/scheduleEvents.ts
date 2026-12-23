// What a schedule entry can do, shared by the Schedule panel, the workspace
// cards and the dashboard so a non-scene entry never renders as "Unknown
// scene". Deliberately free of the types barrel: the shape below is the
// subset of ScheduledEvent these helpers need.
//
// Which events the panel offers, under which label, is the event contract's
// `schedule` block (docs/events-contract.json): `setCurrentScene` is handled
// by the runner, `restart` exits the runtime (systemd brings it back),
// `reboot` runs the device's privileged reboot. On the ESP32 the last two are
// the same esp_restart(). `turnOff` / `turnOn` switch the display, offered
// only on a frame whose driver can (`deviceSwitchesDisplay`). `setVolume` sets the frame's volume or its mute
// (docs/audio.md "Commands"): two entries of it are quiet hours. What a
// device *accepts* from a schedule is wider —
// every event whose `origins` list "schedule" — so this is still a UI list,
// only no longer a second one.
//
// A scene's custom event is schedulable when its declaration opts in
// (`customEvents: [{name, origins: ["schedule"]}]`, the Events panel's
// checkbox): the panel offers those per scene, and the device refuses the rest.

import { isContractEvent, schedulableContractEvents } from './eventsContract'
import { CUSTOM_EVENT_MAX_NAME_LENGTH } from './eventsContract.gen'
import type { ScheduleRow } from './scheduleLoops'

export type ScheduledEventName = 'setCurrentScene' | ScheduledDisplayEventName | 'restart' | 'reboot' | 'setVolume'
export type ScheduledSystemEventName = 'restart' | 'reboot'
/** The display off and on: two entries of them are a dark night. */
export type ScheduledDisplayEventName = 'turnOff' | 'turnOn'
/** A schedulable device command that changes a setting of the frame and leaves the scene be. */
export type ScheduledSettingEventName = 'setVolume'

/** What the panel adds without a scene. */
export type ScheduledActionEventName = ScheduledSystemEventName | ScheduledDisplayEventName | ScheduledSettingEventName

export interface ScheduledEventLike {
  event: string
  payload?: { sceneId?: string | null; volume?: number | null; muted?: boolean | null } | null
}

/** Schedulable events that are not a scene change: they end the runtime. */
export const scheduledSystemEvents: { value: ScheduledSystemEventName; label: string; description: string }[] =
  schedulableContractEvents()
    .filter(({ spec }) => spec.schedule?.endsRuntime)
    .map(({ name, spec }) => ({
      value: name as ScheduledSystemEventName,
      label: spec.schedule?.label ?? name,
      description: spec.schedule?.description ?? '',
    }))

const displayEventNames: readonly string[] = ['turnOff', 'turnOn'] satisfies ScheduledDisplayEventName[]

/** Schedulable events that switch the display, off first. They carry no payload. */
export const scheduledDisplayEvents: {
  value: ScheduledDisplayEventName
  label: string
  description: string
  since: string
}[] = schedulableContractEvents()
  .filter(({ name }) => displayEventNames.includes(name))
  .map(({ name, spec }) => ({
    value: name as ScheduledDisplayEventName,
    label: spec.schedule?.label ?? name,
    description: spec.schedule?.description ?? '',
    since: spec.schedule?.since ?? spec.since ?? '',
  }))
  .sort((a, b) => displayEventNames.indexOf(a.value) - displayEventNames.indexOf(b.value))

/**
 * Schedulable events that change a setting of the frame and leave the scene
 * be: the contract's schedulable device commands that do not end the runtime
 * (`setVolume`, docs/audio.md). Each carries its payload.
 */
export const scheduledSettingEvents: {
  value: ScheduledSettingEventName
  label: string
  description: string
  since: string
}[] = schedulableContractEvents()
  .filter(
    ({ name, spec }) => name !== 'setCurrentScene' && !displayEventNames.includes(name) && !spec.schedule?.endsRuntime
  )
  .map(({ name, spec }) => ({
    value: name as ScheduledSettingEventName,
    label: spec.schedule?.label ?? name,
    description: spec.schedule?.description ?? '',
    since: spec.schedule?.since ?? spec.since ?? '',
  }))

/** Every action an entry can have: the scene change first, then the display, then the rest in contract order. */
export const scheduledEventOptions: { value: ScheduledEventName; label: string }[] = [
  ...schedulableContractEvents()
    .filter(({ name }) => name === 'setCurrentScene')
    .map(({ name, spec }) => ({ value: name as ScheduledEventName, label: spec.schedule?.label ?? name })),
  ...[...scheduledDisplayEvents, ...scheduledSystemEvents, ...scheduledSettingEvents].map(({ value, label }) => ({
    value,
    label,
  })),
]

/**
 * Cloud-managed frames: firmware from here on runs scheduled `restart` and
 * `reboot` entries (Pi: runner.nim `reboot` arm; ESP32: fos_schedule.c).
 * Older firmware fires them onto the scene as a silent no-op rather than
 * refusing the push, so the panel disables the buttons below the floor with
 * a reason instead of hiding them — the same convention as the settings
 * batches in cloudFrameSettings.ts.
 */
export const scheduledSystemEventsMinVersion =
  schedulableContractEvents().find(({ spec }) => spec.schedule?.endsRuntime)?.spec.schedule?.since ?? ''

export function isScheduledSystemEvent(event: string | null | undefined): event is ScheduledSystemEventName {
  return scheduledSystemEvents.some((option) => option.value === event)
}

export function isScheduledDisplayEvent(event: string | null | undefined): event is ScheduledDisplayEventName {
  return scheduledDisplayEvents.some((option) => option.value === event)
}

export function isScheduledSettingEvent(event: string | null | undefined): event is ScheduledSettingEventName {
  return scheduledSettingEvents.some((option) => option.value === event)
}

/** What a Set the volume entry does, as its select shows it. */
export type ScheduledVolumeChoice = 'mute' | 'unmute' | 'volume'

/** The volume a new Set the volume entry sets when it sets one. */
export const scheduledVolumeDefault = 50

/** A Set the volume entry's choice, read from its payload: a volume wins, then the mute, else Mute. */
export function scheduledVolumeChoice(payload: ScheduledEventLike['payload']): ScheduledVolumeChoice {
  if (typeof payload?.volume === 'number') {
    return 'volume'
  }
  return payload?.muted === false ? 'unmute' : 'mute'
}

/**
 * The payload of a Set the volume entry: Mute and Unmute set the mute alone,
 * a volume sets the volume and unmutes (a volume that is heard is what a
 * morning entry means).
 */
export function scheduledVolumePayload(
  choice: ScheduledVolumeChoice,
  volume: number = scheduledVolumeDefault
): { volume?: number; muted: boolean } {
  if (choice === 'volume') {
    const level = Number.isFinite(volume) ? Math.max(0, Math.min(100, Math.round(volume))) : scheduledVolumeDefault
    return { volume: level, muted: false }
  }
  return { muted: choice === 'mute' }
}

/** A Set the volume entry's title: "Mute", "Unmute" or "Volume 30%". */
export function scheduledVolumeTitle(payload: ScheduledEventLike['payload']): string {
  const choice = scheduledVolumeChoice(payload)
  return choice === 'volume' ? `Volume ${payload?.volume}%` : choice === 'mute' ? 'Mute' : 'Unmute'
}

/** An entry that fires a scene's custom event: any name that is not the contract's. */
export function isScheduledCustomEvent(event: string | null | undefined): boolean {
  return !!event && !isContractEvent(event)
}

export function scheduledEventIsSceneChange(event: ScheduledEventLike): boolean {
  return (
    !isScheduledSystemEvent(event.event) &&
    !isScheduledDisplayEvent(event.event) &&
    !isScheduledSettingEvent(event.event) &&
    !isScheduledCustomEvent(event.event)
  )
}

export interface SceneCustomEventsLike {
  id?: string
  name?: string
  customEvents?: readonly { name?: string; origins?: readonly string[] }[] | null
}

export interface ScheduledCustomEventGroup {
  /** The declaring scene's name. */
  label: string
  options: { value: string; label: string }[]
}

/**
 * The custom events a schedule may fire, grouped by the scene that declares
 * them with the `schedule` origin — the device's reading of the same array
 * (`declaredCustomEventOrigins`, frameos/events.nim). The entry fires
 * `{event: <name>, payload: {}}` at whichever scene is showing.
 */
export function schedulableCustomEventGroups(
  scenes: readonly SceneCustomEventsLike[] | null | undefined
): ScheduledCustomEventGroup[] {
  const groups: ScheduledCustomEventGroup[] = []
  for (const scene of scenes ?? []) {
    const names = new Set<string>()
    for (const event of scene.customEvents ?? []) {
      const name = String(event?.name ?? '').trim()
      if (
        name &&
        new TextEncoder().encode(name).length <= CUSTOM_EVENT_MAX_NAME_LENGTH &&
        !isContractEvent(name) &&
        Array.isArray(event.origins) &&
        event.origins.includes('schedule')
      ) {
        names.add(name)
      }
    }
    if (names.size > 0) {
      groups.push({
        label: scene.name || scene.id || 'Unnamed scene',
        options: [...names].map((name) => ({ value: name, label: name })),
      })
    }
  }
  return groups
}

/** The label of an entry that is an action of the frame's: maintenance, or the display. */
export function scheduledSystemEventLabel(event: string | null | undefined): string {
  return (
    [...scheduledSystemEvents, ...scheduledDisplayEvents].find((option) => option.value === event)?.label ??
    (event || 'Unknown action')
  )
}

/**
 * The one-line title of an entry: the scene's name for a scene change
 * (`sceneName` resolves it; `fallback` when the scene is gone), the action's
 * label for a maintenance entry, the event's name for a custom event.
 */
export function scheduledEventTitle(
  event: ScheduledEventLike,
  sceneName: (sceneId: string) => string | null | undefined,
  fallback = 'Unknown scene'
): string {
  if (isScheduledSystemEvent(event.event) || isScheduledDisplayEvent(event.event)) {
    return scheduledSystemEventLabel(event.event)
  }
  if (event.event === 'setVolume') {
    return scheduledVolumeTitle(event.payload)
  }
  if (isScheduledCustomEvent(event.event)) {
    return event.event
  }
  const sceneId = event.payload?.sceneId
  return (sceneId ? sceneName(sceneId) : null) || fallback
}

/** The title of one line of the schedule (scheduleRows): a loop names its scenes in their order. */
export function scheduleRowTitle(
  row: ScheduleRow,
  sceneName: (sceneId: string) => string | null | undefined,
  fallback = 'Unknown scene'
): string {
  if (!row.loop) {
    return scheduledEventTitle(row.first, sceneName, fallback)
  }
  const scenes = row.loop.filter((turn) => turn.payload?.sceneId)
  return scenes.length > 0
    ? `Loop: ${scenes.map((turn) => scheduledEventTitle(turn, sceneName, fallback)).join(', ')}`
    : 'Empty loop'
}
