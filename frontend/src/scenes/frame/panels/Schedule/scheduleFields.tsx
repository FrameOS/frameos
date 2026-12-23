// What an entry's form and a loop's have in common (Schedule.tsx, ScheduleLoop.tsx).
import clsx from 'clsx'
import { Group } from 'kea-forms'
import { Field } from '../../../../components/Field'
import type { FrameId, FrameScene, ScheduledEvent, StateField } from '../../../../types'
import { type GeoLocation, locationFieldPair } from '../../../../utils/geolocation'
import { REFRESH_INTERVAL_ROLE } from '../../../../utils/refreshInterval'
import { visiblePublicStateFields } from '../../../../utils/showIf'
import { StateFieldEdit } from '../Scenes/StateFieldEdit'

export const weekDayOptions = [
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
export const weekDays = Object.fromEntries(weekDayOptions.map((option) => [option.value, option.label]))

export const hourOptions = [...Array(24).keys()].map((hour) => ({
  value: hour,
  label: hour < 10 ? `0${hour}` : hour.toString(),
}))
export const minuteOptions = [...Array(60).keys()].map((minute) => ({
  value: minute,
  label: minute < 10 ? `0${minute}` : minute.toString(),
}))

export function timeLabel(event: ScheduledEvent): string {
  return `${event.hour < 10 ? '0' : ''}${event.hour}:${event.minute < 10 ? '0' : ''}${event.minute}`
}

export function sceneName(scene: FrameScene | null | undefined, fallback = 'Unspecified scene'): string {
  return scene?.name || scene?.id || fallback
}

export function CompactScheduleField({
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

/** The scene's own settings an entry shows it with, inside the Group of the entry's payload. */
export function SceneStateFields({
  frameId,
  event,
  eventFields,
  setEventLocation,
}: {
  frameId: FrameId
  event: ScheduledEvent
  eventFields: StateField[]
  setEventLocation: (id: string, location: GeoLocation) => void
}): JSX.Element {
  const stateFields = visiblePublicStateFields(eventFields, event.payload?.state ?? {})
  const locationFields = locationFieldPair(stateFields)
  return (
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
                  field.name === locationFields?.first ? (location) => setEventLocation(event.id, location) : undefined
                }
              />
            )}
          </Field>
        ))}
      </div>
    </Group>
  )
}
