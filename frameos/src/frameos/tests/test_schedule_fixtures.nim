## docs/schedule-fixtures.json through the scheduler: the rule itself is
## schedule/fos_schedule_due.h, which the ESP32 firmware compiles too.
import std/[json, os, strutils, times, unittest]
import ../scheduler
import ../types

const corpusPath = currentSourcePath().parentDir / ".." / ".." / ".." / ".." / "docs" / "schedule-fixtures.json"

suite "the schedule's corpus":
  for item in parseFile(corpusPath)["cases"]:
    test item["name"].getStr():
      let schedule = FrameSchedule(events: @[])
      for ev in item["events"]:
        schedule.events.add(ScheduledEvent(
          id: ev["id"].getStr(), hour: ev["hour"].getInt(), minute: ev["minute"].getInt(),
          weekday: ev["weekday"].getInt(), event: ev["event"].getStr(), payload: %*{},
          every: ev{"every"}.getInt(), at: ev{"at"}.getInt(), disabled: ev{"disabled"}.getBool()))
      for at, ids in item["expect"]:
        # 2024-01-01 was a Monday.
        let clock = at[2 .. ^1].split(":")
        let dt = dateTime(2024, mJan, parseInt(at[0 .. 0]), parseInt(clock[0]), parseInt(clock[1]), 0, 0, utc())
        var due = newJArray()
        for ev in schedule.dueEvents(dt):
          due.add(%ev.id)
        checkpoint(at)
        check due == ids

  test "an entry that names no time of any week never fires":
    let schedule = FrameSchedule(events: @[
      ScheduledEvent(id: "weekday", weekday: 12, event: "setCurrentScene"),
      ScheduledEvent(id: "hour", hour: 24, event: "setCurrentScene")])
    check schedule.dueEvents(dateTime(2024, mJan, 1, 0, 0, 0, 0, utc())).len == 0
