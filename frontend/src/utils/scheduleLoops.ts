// Loops on a frame's schedule (docs/schedule.md). A loop is no entry of its
// own kind: it is one setCurrentScene entry a scene, all with the loop's
// start, the same `loop` id, `every` (the whole round, in minutes) and `at`
// (this scene's place in it). Whatever reads a schedule entry by entry goes on
// working, and a frame needs the two numbers alone.
//
// The rule of when an entry is due is a port of the devices'
// (frameos/src/frameos/schedule/fos_schedule_due.h); docs/schedule-fixtures.json
// holds the two together. Free of the types barrel: the cloud imports it too.

export interface ScheduleEntryLike {
  id: string
  hour: number
  minute: number
  weekday?: number | null
  event: string
  payload?: { sceneId?: string | null } | null
  disabled?: boolean
  /** Minutes from one turn of this entry to its next: it is part of a loop. */
  every?: number
  /** Minutes from the loop's start to this entry's first turn. */
  at?: number
  /** Which entries are one loop. */
  loop?: string
}

/** The first FrameOS that runs a loop: an older one shows its last scene at the start and stays there. */
export const scheduleLoopMinVersion = '2026.12.8'

export const scheduleLoopDefaultMinutes = 10
export const scheduleLoopMinuteChoices = [1, 2, 3, 5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240, 360, 480, 720, 1440]

const dayMinutes = 24 * 60
const weekMinutes = 7 * dayMinutes

/** Whether an entry's weekday (0 daily, 1-7 Mon-Sun, 8 weekdays, 9 weekends) covers `weekday` (1-7). */
export function scheduleWeekdayMatches(entry: number, weekday: number): boolean {
  return entry === 0 || entry === weekday || entry === (weekday <= 5 ? 8 : 9)
}

/** Minutes since the entry last started, `now` being the minute of the week from Monday 00:00; null for never. */
export function scheduleEntryAge(entry: ScheduleEntryLike, now: number): number | null {
  const today = Math.floor(now / dayMinutes)
  for (let back = 0; back <= 7; back++) {
    const age = (now % dayMinutes) - (entry.hour * 60 + entry.minute) + back * dayMinutes
    if (age >= 0 && scheduleWeekdayMatches(entry.weekday || 0, ((today - back + 7) % 7) + 1)) {
      return age
    }
  }
  return null
}

function showsScene(entry: ScheduleEntryLike): boolean {
  return !entry.disabled && entry.event === 'setCurrentScene'
}

/** The entries that fire in the minute `now` of the week, in the schedule's order. */
export function dueScheduleEntries<T extends ScheduleEntryLike>(entries: readonly T[], now: number): T[] {
  return entries.filter((entry) => {
    const age = entry.disabled ? null : scheduleEntryAge(entry, now)
    if (age === null || !entry.every || entry.every <= 0) {
      return age === 0
    }
    return (
      age % entry.every === (entry.at ?? 0) &&
      !entries.some((other) => showsScene(other) && (scheduleEntryAge(other, now) ?? weekMinutes * 2) < age)
    )
  })
}

/** One line of the schedule: an entry of its own, or a loop with its scenes in their order. */
export interface ScheduleRow<T extends ScheduleEntryLike = ScheduleEntryLike> {
  /** The loop's id, or the entry's. */
  id: string
  /** The entry, or the loop's first: its start, its days and its switch are the loop's. */
  first: T
  /** null for an entry of its own. */
  loop: T[] | null
}

/** The schedule as it is shown: each loop one row, where its first entry stands. */
export function scheduleRows<T extends ScheduleEntryLike>(entries: readonly T[]): ScheduleRow<T>[] {
  const rows: ScheduleRow<T>[] = []
  const loops = new Map<string, T[]>()
  for (const entry of entries) {
    const turns = entry.loop ? loops.get(entry.loop) : undefined
    if (turns) {
      turns.push(entry)
    } else if (entry.loop) {
      const loop = [entry]
      loops.set(entry.loop, loop)
      rows.push({ id: entry.loop, first: entry, loop })
    } else {
      rows.push({ id: entry.id, first: entry, loop: null })
    }
  }
  for (const row of rows) {
    if (row.loop) {
      row.loop.sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
      row.first = row.loop[0] ?? row.first
    }
  }
  return rows
}

/** How long each scene of a loop stays, in minutes. */
export function scheduleLoopMinutes(turns: readonly ScheduleEntryLike[]): number {
  return Math.max(1, Math.round((turns[0]?.every ?? 0) / Math.max(1, turns.length)))
}

/** The turns of a loop numbered again: one round of `minutes` a scene, in the order given, all of the first's start. */
export function numberedLoop<T extends ScheduleEntryLike>(turns: readonly T[], minutes: number): T[] {
  const [first] = turns
  return first
    ? turns.map((turn, index) => ({
        ...turn,
        hour: first.hour,
        minute: first.minute,
        weekday: first.weekday,
        every: minutes * turns.length,
        at: minutes * index,
      }))
    : []
}

/** The entries with a loop's turns replaced (none: the loop removed), where its first stood. */
export function withLoop<T extends ScheduleEntryLike>(entries: readonly T[], loop: string, turns: readonly T[]): T[] {
  const place = entries.findIndex((entry) => entry.loop === loop)
  const rest = entries.filter((entry) => entry.loop !== loop)
  rest.splice(place < 0 ? rest.length : place, 0, ...turns)
  return rest
}

/**
 * The shortest a loop runs, in minutes: from a start to the next entry that
 * shows a scene, itself (it starts over) included. A scene whose turn is
 * later than that never shows.
 */
export function scheduleLoopRun(entries: readonly ScheduleEntryLike[], turns: readonly ScheduleEntryLike[]): number {
  const [first] = turns
  let shortest = weekMinutes
  for (let day = 0; first && day < 7; day++) {
    if (!scheduleWeekdayMatches(first.weekday || 0, day + 1)) {
      continue
    }
    const start = day * dayMinutes + first.hour * 60 + first.minute
    for (const other of [first, ...entries.filter(showsScene)]) {
      for (let next = 0; next < 7; next++) {
        if (scheduleWeekdayMatches(other.weekday || 0, next + 1)) {
          const gap = (next * dayMinutes + other.hour * 60 + other.minute - start + weekMinutes) % weekMinutes
          // 0 is this start itself: a week on, when nothing comes sooner.
          shortest = Math.min(shortest, gap || weekMinutes)
        }
      }
    }
  }
  return shortest
}

export function scheduleMinutesLabel(minutes: number): string {
  if (minutes % 60 !== 0) {
    return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`
  }
  return minutes === 60 ? '1 hour' : `${minutes / 60} hours`
}
