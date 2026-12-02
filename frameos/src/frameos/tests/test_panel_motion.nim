## panel_motion.nim: the ESP32's motion gestures (fos_motion.c, docs/
## accelerometer.md) made from gravity along the picture's axes, as the
## Android app sends it. The cases are the C suite's (test_fos_motion.c).

import std/[json, math, unittest]
import ../panel_motion

const StepMs = 20

type
  Rig = object
    m: MotionDetector
    now: int64
    seen: seq[MotionEvent]

proc feed(r: var Rig, gx, gy, gz, ms: int) =
  for _ in countup(0, ms - StepMs, StepMs):
    for e in r.m.step(gx, gy, gz, r.now):
      r.seen.add e
    r.now += StepMs

proc flatTipped(r: var Rig, deg: float, towardsX, towardsY, ms: int) =
  let a = deg * PI / 180.0
  let inPlane = int(1000 * sin(a))
  r.feed(towardsX * inPlane, towardsY * inPlane, -int(1000 * cos(a)), ms)

proc count(r: Rig, kind: MotionKind): int =
  for e in r.seen:
    if e.kind == kind: inc result

proc first(r: Rig, kind: MotionKind): MotionEvent =
  for e in r.seen:
    if e.kind == kind: return e

suite "the motion gestures":
  test "a frame lying still says nothing":
    var r: Rig
    r.m = initMotionDetector()
    r.now = 1000
    r.feed(0, 0, -1000, 3000)
    check r.seen.len == 0

  test "a tip held to the left is one tilt":
    var r: Rig
    r.m = initMotionDetector()
    r.now = 1000
    r.feed(0, 0, -1000, 1000)
    r.flatTipped(30, -1, 0, 800)
    check r.count(mkTilt) == 1
    check r.count(mkFlick) == 0
    let e = r.first(mkTilt)
    check e.direction == "left"
    check e.xMg < -300
    # Held longer: nothing more. Back to level: no tilt the other way.
    r.flatTipped(30, -1, 0, 1000)
    r.feed(0, 0, -1000, 1500)
    check r.count(mkTilt) == 1
    # A rested frame tilts again.
    r.flatTipped(30, 0, 1, 800)
    check r.count(mkTilt) == 2
    check r.seen[^1].direction == "down"

  test "ten degrees is no tilt":
    var r: Rig
    r.m = initMotionDetector()
    r.now = 1000
    r.feed(0, 0, -1000, 1000)
    r.flatTipped(10, 1, 0, 1500)
    check r.count(mkTilt) + r.count(mkFlick) == 0

  test "a quick tip right and back is a flick":
    var r: Rig
    r.m = initMotionDetector()
    r.now = 1000
    r.feed(0, 0, -1000, 1000)
    r.flatTipped(35, 1, 0, 160)
    r.feed(0, 0, -1000, 800)
    check r.count(mkFlick) == 1
    check r.count(mkTilt) == 0
    check r.first(mkFlick).direction == "right"
    r.flatTipped(35, -1, 0, 160)
    r.feed(0, 0, -1000, 800)
    check r.count(mkFlick) == 2

  test "a shake is one shake, and no tilt":
    var r: Rig
    r.m = initMotionDetector()
    r.now = 1000
    r.feed(0, 0, -1000, 1000)
    for _ in 0 ..< 4:
      r.feed(1800, 0, -1000, 60)
      r.feed(-1800, 0, -1000, 60)
    r.feed(0, 0, -1000, 1200)
    check r.count(mkShake) == 1
    check r.count(mkTilt) + r.count(mkFlick) == 0
    check r.first(mkShake).strengthMg > 800
    # One knock is no shake.
    r.feed(1800, 0, -1000, 40)
    r.feed(0, 0, -1000, 1200)
    check r.count(mkShake) == 1
    # Shaken again once rested.
    for _ in 0 ..< 4:
      r.feed(0, 1800, -1000, 60)
      r.feed(0, -1800, -1000, 60)
    check r.count(mkShake) == 2

  test "a new position is one orientation, the first learnt quietly":
    var r: Rig
    r.m = initMotionDetector()
    r.now = 1000
    r.feed(0, 1000, 0, 1500) # upright: learnt, no event
    check r.count(mkOrientation) == 0
    check r.m.uprightRotate == 0
    r.feed(-1000, 0, 0, 1500) # its left side down
    check r.count(mkOrientation) == 1
    check r.first(mkOrientation).position == "turnedLeft"
    check r.first(mkOrientation).rotate == 90
    r.feed(0, 0, 1000, 1500) # face down
    check r.seen[^1].kind == mkOrientation
    check r.seen[^1].position == "faceDown"
    check r.m.uprightRotate == -1

  test "payloads name the event and carry g":
    var e = MotionEvent(kind: mkTilt, direction: "left", xMg: -412, yMg: 7, rotate: -1)
    check e.eventName() == "tilt"
    check $e.payload() == "{\"direction\":\"left\",\"x\":-0.412,\"y\":0.007}"
    e = MotionEvent(kind: mkOrientation, position: "faceDown", rotate: -1)
    check $e.payload() == "{\"position\":\"faceDown\"}"
