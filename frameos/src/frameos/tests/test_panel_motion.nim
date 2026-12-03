## panel_motion.nim: the ESP32's fos_motion.c compiled into the runtime for the
## Android frame's driver. The rules themselves are tested once, in C
## (embedded/esp32/main/tests/test_fos_motion.c); this is the Nim side of the
## bridge: a reading in, the contract's names and payloads and the picture's
## gravity out.

import std/[json, unittest]
import ../panel_motion

const StepMs = 20

type
  Rig = object
    m: MotionDetector
    now: int64
    rotate: int
    seen: seq[MotionEvent]

proc rig(rotate = 0): Rig =
  Rig(m: initMotionDetector(), now: 1000, rotate: rotate)

proc feedGravity(r: var Rig, gx, gy, gz, ms: int) =
  ## The sensor's reading is a force, the opposite of gravity.
  for _ in countup(0, ms - StepMs, StepMs):
    for e in r.m.step([-gx, -gy, -gz], r.now, r.rotate):
      r.seen.add e
    r.now += StepMs

proc named(r: Rig, name: string): seq[MotionEvent] =
  for e in r.seen:
    if e.name == name: result.add e

suite "the motion gestures, through fos_motion.c":
  test "a frame lying still says nothing, and its gravity is down through the glass":
    var r = rig()
    r.feedGravity(0, 0, -1000, 2000)
    check r.named("tilt").len == 0
    check r.named("shake").len == 0
    var g: array[3, int]
    check r.m.gravityMg(0, g)
    check g == [0, 0, -1000]

  test "no reading is no gravity":
    var m = initMotionDetector()
    var g: array[3, int]
    check not m.gravityMg(0, g)

  test "a shake is one shake event with the contract's payload":
    var r = rig()
    r.feedGravity(0, 0, -1000, 1000)
    for _ in 0 ..< 4:
      r.feedGravity(1800, 0, -1000, 60)
      r.feedGravity(-1800, 0, -1000, 60)
    r.feedGravity(0, 0, -1000, 1200)
    let shakes = r.named("shake")
    check shakes.len == 1
    check shakes[0].payload{"strength"}.getFloat() > 0.8

  test "gravity is the picture's: standing on its bottom edge, drawn at 90":
    var r = rig(rotate = 90)
    r.feedGravity(0, 1000, 0, 1000)
    var g: array[3, int]
    check r.m.gravityMg(90, g)
    # fos_motion_to_picture at 90: the picture's x is the panel's y.
    check g == [1000, 0, 0]
    check r.m.gravityMg(0, g)
    check g == [0, 1000, 0]

  test "a tilt held names the side that went down":
    var r = rig()
    r.feedGravity(0, 0, -1000, 1500)
    # Tipped about 30 degrees towards the panel's right, and held.
    r.feedGravity(500, 0, -866, 1500)
    let tilts = r.named("tilt")
    check tilts.len >= 1
    check tilts[0].payload{"direction"}.getStr() == "right"
