## The gestures an accelerometer makes (docs/accelerometer.md): `tilt`,
## `flick`, `shake` and `orientation`, for a host whose accelerometer lives
## outside the runtime (the Android app, drivers/androidFrame). It is the
## ESP32's `fos_motion.c` itself, compiled in from frameos/motion: one
## implementation of the rules for every host, never a port. A new gesture is
## a case there and a test in embedded/esp32/main/tests/test_fos_motion.c.
##
## A reading is the panel's force, as a chip reports it: x towards the
## unrotated panel's right, y towards its bottom, z out of the glass, in
## thousandths of g (lying face up it reads z = +1000). `fos_motion.c` keeps
## gravity, turns it into the picture's axes by the rotation the picture is
## drawn at, and names positions from it.
##
## Plain values only: the state is a C struct, and the driver keeps one on its
## input thread.

import std/[json, os]

const motionDir = currentSourcePath().parentDir / "motion"
# The header beside the C file. A cross build copies both into its build
# directory (the deployer's external compile sources), where the include
# finds them without this path.
{.passC: "-I" & motionDir.}
{.compile: "motion/fos_motion.c".}

const MotionEventsMax = 2 ## FOS_MOTION_EVENTS_MAX

type
  MotionState {.importc: "fos_motion_t", header: "fos_motion.h".} = object
  MotionEventC {.importc: "fos_motion_event_t", header: "fos_motion.h".} = object
    kind: cint
  Mg = array[3, cint]
  MotionEvents = array[MotionEventsMax, MotionEventC]

  MotionDetector* = object
    state: MotionState

  MotionEvent* = object
    name*: string
    payload*: JsonNode

proc fos_motion_init(m: ptr MotionState) {.importc, header: "fos_motion.h".}
proc fos_motion_step(m: ptr MotionState, reading: ptr cint, nowMs: uint32, rotate, baseRotate: cint,
                     events: ptr MotionEventC): cint {.importc, header: "fos_motion.h".}
proc fos_motion_gravity(m: ptr MotionState, rotate: cint, outMg: ptr cint): bool {.importc, header: "fos_motion.h".}
proc fos_motion_payload(e: ptr MotionEventC, buf: cstring, len: cint): cint {.importc, header: "fos_motion.h".}
proc fos_motion_event_name(kind: cint): cstring {.importc, header: "fos_motion.h".}

proc initMotionDetector*(): MotionDetector =
  fos_motion_init(addr result.state)

proc step*(detector: var MotionDetector, forceMg: array[3, int], nowMs: int64, rotate: int): seq[MotionEvent] =
  ## One reading at `nowMs` (any monotonic clock; it wraps as the ESP32's does).
  ## `rotate` is the rotation the picture is drawn at now. Positions are named
  ## from it too: on Android the app turns the frame's rotation itself as the
  ## frame is turned (its auto-rotate), so a quarter turn it follows is no
  ## `orientation` change, and with a fixed rotation it names the physical turn.
  var reading: Mg = [forceMg[0].cint, forceMg[1].cint, forceMg[2].cint]
  var events: MotionEvents
  let count = fos_motion_step(addr detector.state, addr reading[0], cast[uint32](nowMs),
    rotate.cint, rotate.cint, addr events[0])
  var buf: array[160, char]
  for i in 0 ..< min(count.int, MotionEventsMax):
    let written = fos_motion_payload(addr events[i], cast[cstring](addr buf[0]), buf.len.cint)
    var payload = newJObject()
    if written > 0 and written < buf.len:
      try:
        payload = parseJson($cast[cstring](addr buf[0]))
      except CatchableError:
        discard
    result.add MotionEvent(name: $fos_motion_event_name(events[i].kind), payload: payload)

proc gravityMg*(detector: var MotionDetector, rotate: int, gravity: var array[3, int]): bool =
  ## Gravity along the picture's axes at `rotate`, smoothed (about 60 ms): what
  ## `frameos.accelerometer()` answers. False before the first reading.
  var mg: Mg
  result = fos_motion_gravity(addr detector.state, rotate.cint, addr mg[0])
  if result:
    gravity = [mg[0].int, mg[1].int, mg[2].int]
