# The schedule

A frame's schedule is `{"events": [...], "disabled"?}`, the same on both
control planes, in `frame.json` and on the wire. An entry is
`{id, hour, minute, weekday, event, payload, disabled?}` in the frame's local
time: `weekday` 0 is every day, 1 to 7 Monday to Sunday, 8 weekdays, 9
weekends. What an entry may send is the events contract's `schedule` origin
(`docs/events.md`).

## Loops

A loop cycles through a few scenes, each for as long as the loop says, from
its start until the next entry that shows a scene.

**It is not a new kind of entry.** A loop of N scenes, M minutes each, is N
`setCurrentScene` entries with the loop's `hour`, `minute` and `weekday`, and

| Key | |
| --- | --- |
| `every` | the whole round in minutes: N × M |
| `at` | this scene's place in the round: 0, M, 2 × M, … |
| `loop` | an id the entries share, by which a panel shows them as one. No device reads it |

so everything that reads a schedule entry by entry (the scene ids the cloud
translates for the device, a scene's count of entries, a payload's `state`)
reads a loop's too. Three scenes, ten minutes each, from 08:00 to 18:00:

```json
{"events": [
  {"id": "1", "hour": 8, "minute": 0, "weekday": 0, "event": "setCurrentScene", "payload": {"sceneId": "weather"}, "every": 30, "at": 0, "loop": "day"},
  {"id": "2", "hour": 8, "minute": 0, "weekday": 0, "event": "setCurrentScene", "payload": {"sceneId": "calendar"}, "every": 30, "at": 10, "loop": "day"},
  {"id": "3", "hour": 8, "minute": 0, "weekday": 0, "event": "setCurrentScene", "payload": {"sceneId": "photos"}, "every": 30, "at": 20, "loop": "day"},
  {"id": "4", "hour": 18, "minute": 0, "weekday": 0, "event": "setCurrentScene", "payload": {"sceneId": "evening"}}
]}
```

**When an entry is due.** Its age is the minutes since it last started.
Without `every` it is due at age 0. With it, when `age % every == at` and no
entry that shows a scene (one of another loop included) has started since. So:

- Nothing is remembered between turns. A reboot, a new schedule or a clock
  set right carries on with the scene whose turn comes next.
- A loop's own next start is a start: every day's loop begins with its first
  scene each day. One that should go on through the week starts once a week.
- A restart, a volume, the display's off and on or a custom event ends no
  loop: behind a dark display it goes on, and lights nothing. Neither does a scene
  somebody switched to by hand: the loop goes on at its next turn.
- A frame that slept through turns (an ESP32's deep sleep, a slow e-paper
  refresh) shows the last of them, not each. The schedule wakes no frame that
  sleeps, for a loop as for any entry.

The rule is `fos_schedule_due.h` (`frameos/src/frameos/schedule/`), compiled
by the Linux runtime and the ESP32 firmware, and its port
`frontend/src/utils/scheduleLoops.ts`, which the cloud's virtual frames run.
`docs/schedule-fixtures.json` holds them together: a changed rule is changed
in both, with a case there.

**The panel** (`frontend/src/scenes/frame/panels/Schedule/`) shows the
entries of one `loop` as one container (`scheduleRows`), and writes them all
again at each change (`numberedLoop`): never change one entry's `every`, `at`
or start alone. An empty loop is one entry that names no scene. The phone apps
list a loop as one row, to switch or delete; they build none.

A FrameOS from before 2026.12.8 reads no `every`: it runs a loop's entries at
the start, one after the other, and stays on the last. The cloud's panel offers
no loop below that version. The limits are the schedule's: 64 entries, each
scene of a loop one of them.
