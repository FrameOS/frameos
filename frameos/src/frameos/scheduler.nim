import chrono
import json
import frameos/hal/clock
import times
import strformat, strutils
import frameos/types
import frameos/channels
import frameos/events
import frameos/event_log
from frameos/scenes import knowsSceneFields, secretStateFieldNames
import frameos/utils/local_time
import sequtils
import os

# When an entry is due is one C rule, the ESP32's too (docs/schedule.md).
const scheduleDir = currentSourcePath().parentDir / "schedule"
{.passC: "-I" & scheduleDir.}
{.compile: "schedule/fos_schedule_due.c".}

type ScheduleWhen {.importc: "fos_schedule_when_t", header: "fos_schedule_due.h".} = object
  every, at: int32
  minute, hour, weekday: int8
  shows: bool

proc fos_schedule_entry_due(entries: ptr ScheduleWhen, count, index, now: cint): bool {.importc, cdecl.}

var thread: Thread[FrameOS]

# Returns the weekday as 1=Monday..7=Sunday
proc weekdayMonSun(dt: DateTime): int =
  return dt.weekday.ord + 1

# Checks if `ScheduledEvent`'s weekday matches today
proc weekdayMatches(eventWeekday: int, dt: DateTime): bool =
  # 0 = every day
  # 1..7 = mon..sun
  # 8 = every weekday (Mon-Fri)
  # 9 = every weekend (Sat-Sun)
  let today = weekdayMonSun(dt) # 1..7
  case eventWeekday
  of 0:
    return true # runs every day
  of 1..7:
    return eventWeekday == today
  of 8:
    # Monday=1..Friday=5
    return today >= 1 and today <= 5
  of 9:
    # Saturday=6..Sunday=7
    return today >= 6 and today <= 7
  else:
    # If for some reason out of range, just ignore
    return false

proc dueEvents*(schedule: FrameSchedule, dt: DateTime): seq[ScheduledEvent] =
  ## The entries that fire in the minute of `dt`, in the schedule's order.
  var whens: seq[ScheduleWhen]
  var events: seq[ScheduledEvent]
  for ev in schedule.events:
    if ev.disabled or ev.minute notin 0 .. 59 or ev.hour notin 0 .. 23 or ev.weekday notin 0 .. 9:
      continue
    events.add(ev)
    whens.add(ScheduleWhen(
      every: clamp(ev.every, 0, int32.high.int).int32, at: clamp(ev.at, -1, int32.high.int).int32,
      minute: ev.minute.int8, hour: ev.hour.int8, weekday: ev.weekday.int8,
      shows: ev.event == "setCurrentScene"))
  let now = (dt.weekday.ord * 24 + dt.hour) * 60 + dt.minute
  for i in 0 ..< events.len:
    if fos_schedule_entry_due(addr whens[0], whens.len.cint, i.cint, now.cint):
      result.add(events[i])

proc nextDueDescription*(schedule: FrameSchedule, dt: DateTime): string =
  ## "Mon 01:02 reboot" for the entry that fires soonest after `dt`; "" when
  ## there is none. Weekday sets (0/8/9) resolve to the next matching day.
  var best = -1
  var bestEvent = ""
  let nowMinutes = dt.hour * 60 + dt.minute
  if schedule.disabled:
    return ""
  for ev in schedule.events:
    if ev.disabled:
      continue
    for dayOffset in 0 .. 7:
      let candidate = dt + initDuration(days = dayOffset)
      if not weekdayMatches(ev.weekday, candidate):
        continue
      let minutes = ev.hour * 60 + ev.minute
      if dayOffset == 0 and minutes <= nowMinutes:
        continue
      let total = dayOffset * 24 * 60 + minutes
      if best < 0 or total < best:
        best = total
        bestEvent = &"{candidate.format(\"ddd\")} {ev.hour:02}:{ev.minute:02} {ev.event}"
      break
  bestEvent

proc logScheduleSummary*(self: Scheduler, dt: DateTime) =
  ## On start and after every schedule change: how many entries there are and
  ## which one is next, in the frame's zone — so "did it schedule?" has an
  ## answer in the logs before the entry fires.
  let schedule = self.frameConfig.schedule
  let count = if schedule == nil: 0 else: schedule.events.len
  let off = if schedule == nil: 0 else: schedule.events.countIt(it.disabled)
  var payload = %*{
    "event": "scheduler:loaded",
    "entries": count,
    "disabled": schedule != nil and schedule.disabled,
    "entriesOff": off,
    "timeZone": self.frameConfig.timeZone,
    "localTime": dt.format("yyyy-MM-dd HH:mm"),
  }
  if count > 0:
    payload["nextDue"] = %nextDueDescription(schedule, dt)
  log(payload)

proc minuteKey(dt: DateTime): int64 =
  dt.toTime().toUnix() div 60

# A scheduled reboot/restart persists the minute it fired in. The runtime is
# back well within a minute on a fast Pi, still inside that minute, and the
# in-memory marker is gone with the old process — the entry would fire again
# (the ESP32 did exactly that on 2026-09-04; uus2w escaped by three seconds).
# Only a marker from the last few minutes is honoured on start.
const SCHEDULER_FIRED_MARKER_PATH* = "./state/scheduler-last-fired"
const schedulerFiredMarkerMaxAgeMinutes = 3'i64
var schedulerFiredMarkerPath* = SCHEDULER_FIRED_MARKER_PATH

proc persistFiredMinute*(minute: int64, path = schedulerFiredMarkerPath) =
  try:
    createDir(parentDir(path))
    writeFile(path, $minute)
  except CatchableError:
    discard

proc resumeLastFiredMinute*(nowMinute: int64, path = schedulerFiredMarkerPath): int64 =
  ## The persisted marker when it is from the current or a very recent minute
  ## (a reboot the schedule itself caused), else int64.low: never fired.
  result = int64.low
  try:
    if fileExists(path):
      let stored = parseBiggestInt(readFile(path).strip())
      if nowMinute >= stored and nowMinute - stored <= schedulerFiredMarkerMaxAgeMinutes:
        result = stored
  except CatchableError:
    discard

proc handleSchedule*(self: Scheduler, dt: DateTime) =
  # do everything except sleeping or looping
  # Read through the config every minute: a reload swaps the schedule object
  # under us (config.nim updateFrameConfigFrom), and a stale copy would keep
  # firing yesterday's events.
  let schedule = self.frameConfig.schedule
  if schedule == nil:
    return
  # The panel's "Enable schedule", and its switch on each entry: off keeps
  # the entries (they are what the panel edits) and only stops them firing.
  # Both flags lived in frame.json as fields the runtime did not know, so a
  # frame with the switch off went on switching scenes every five minutes.
  if schedule.disabled:
    return
  let matched = schedule.dueEvents(dt)

  if self.frameConfig.debug and len(matched) > 0:
    log(%*{
      "event": "scheduler:debug",
      "hour": dt.hour,
      "minute": dt.minute,
      "weekday": ord(dt.weekday),
      "matched": len(matched)
    })

  for ev in matched:
    # A schedule is data — it arrives from frame.json, the backend, or the
    # cloud's set_schedule verb, none of which validates the event name. What
    # it may fire is the contract's (docs/events-contract.json, the `schedule`
    # origin): it may switch, render, power and reboot; it may not rewrite what
    # is installed (`uploadScenes`) or fake a lifecycle event. The dispatcher
    # would refuse those too — this is the log line that names the entry. A
    # custom event is queued, and the dispatcher delivers it when the scene
    # showing declares it with `origins: ["schedule"]` (frameos/event_loop).
    if not originMayQueue(eoSchedule, ev.event):
      log(%*{
        "event": "scheduler:refused",
        "id": ev.id,
        "action": ev.event,
        "reason": "runtime-only event is not schedulable"
      })
      continue
    log(%*{
      "event": "scheduler:fire",
      "id": ev.id,
      "action": ev.event,
      "localTime": dt.format("yyyy-MM-dd HH:mm"),
      "timeZone": self.frameConfig.timeZone,
      "payload": loggedPayload(ev.payload, secretStateFieldNames(),
        unknownScene = not knowsSceneFields(ev.payload{"sceneId"}.getStr())),
    })
    if eventPolicy(ev.event).endsRuntime:
      {.gcsafe.}:
        persistFiredMinute(minuteKey(dt))
    sendEvent(ev.event, ev.payload, eoSchedule)

proc start*(self: Scheduler) =
  # NTP step corrections (routine on RTC-less Pis) can replay or repeat a
  # wall-clock minute. Track the last fired minute so events never fire twice;
  # a step backwards of more than two minutes is accepted as a clock
  # correction and scheduling resumes from the new time.
  var lastFiredMinute = int64.low
  {.gcsafe.}:
    lastFiredMinute = resumeLastFiredMinute(minuteKey(frameLocalNow(self.frameConfig.timeZone)))
  var lastSchedule: FrameSchedule = nil
  while true:
    let dt = frameLocalNow(self.frameConfig.timeZone)
    # A config reload swaps the schedule object; say what the new one holds.
    if self.frameConfig.schedule != lastSchedule:
      lastSchedule = self.frameConfig.schedule
      self.logScheduleSummary(dt)
    let minute = minuteKey(dt)
    if minute > lastFiredMinute or minute < lastFiredMinute - 2:
      self.handleSchedule(dt)
      lastFiredMinute = minute
    # Sleep until next minute
    let now2 = frameLocalNow(self.frameConfig.timeZone)
    if now2.minute == dt.minute:
      let secondsToSleep = 60 - now2.second
      sleepMs(secondsToSleep * 1000)
    else:
      sleepMs(200) # the clock moved mid-iteration; re-check soon without spinning

proc createThreadRunner(frameOS: FrameOS) {.thread.} =
  var scheduler = Scheduler(
    frameConfig: frameOS.frameConfig,
    logger: frameOS.logger,
  )
  scheduler.start()

proc startScheduler*(frameOS: FrameOS) =
  createThread(thread, createThreadRunner, frameOS)
