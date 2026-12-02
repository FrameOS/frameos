## The gestures an accelerometer makes (docs/accelerometer.md): `tilt`,
## `flick`, `shake` and `orientation`, from gravity along the picture's axes.
## A port of the ESP32's `fos_motion.c` for a host whose accelerometer lives
## outside the runtime (the Android app, drivers/androidFrame): the same
## thresholds, from the contract (`events_gen.nim`), and the same rules.
##
## Pure: readings in, events out, no clock of its own and no host. Gravity is
## already the picture's (x right, y down, z out of the glass), so the panel's
## rotation is out of it; `orientation` positions are therefore the picture's
## own (`upright` while the picture stands as it is shown), which is what a
## scene hears on every host.
##
## Gravity, not the force on the chip: the Android app sends gravity, where
## `fos_motion.c` turns a chip's reading around itself.

import std/[json, math]
import ./events_gen

const
  ## A frame that moves less than this between readings (smoothed) is still.
  StillMg = 50
  ## A rest this far from the last one is taken as the new rest only after
  ## this many restMs of stillness: a tilt held is a tilt, not a new way of
  ## holding.
  NewRestFactor = 3
  EventsMax = 2

type
  MotionKind* = enum
    mkTilt, mkFlick, mkShake, mkOrientation

  MotionEvent* = object
    kind*: MotionKind
    direction*: string   ## tilt, flick: the side that went down
    xMg*, yMg*: int      ## tilt, flick: the lean, in thousandths of g
    strengthMg*: int     ## shake: the hardest jolt
    position*: string    ## orientation
    rotate*: int         ## orientation: the rotation that stands the picture upright, -1 lying flat

  MotionDetector* = object
    primed*: bool
    g*: array[3, int]       ## gravity, smoothed (about 60 ms)
    rest*: array[3, int]    ## how it rested last: tilts are from here
    anchor*: array[3, int]  ## where it was when it last stopped moving
    stillSince*: int64
    armed*: bool            ## rested since the last gesture: the next tip counts
    tipping*: bool
    tipAt*: int64
    tipDir*: int            ## 0 left, 1 right, 2 up, 3 down
    tipX*, tipY*: int
    joltAt*: array[8, int64]
    jolts*: int
    joltPeak*: int
    joltDev*: array[3, int]
    joltHigh*: bool
    shakeArmed*: bool
    position*: int          ## index into MotionPositions, -1 unknown
    uprightRotate*: int

proc initMotionDetector*(): MotionDetector =
  result.position = -1
  result.uprightRotate = -1
  result.shakeArmed = true

proc magnitude(v: array[3, int]): int {.inline.} =
  sqrt((v[0].int64 * v[0] + v[1].int64 * v[1] + v[2].int64 * v[2]).float).int

proc distance(a, b: array[3, int]): int {.inline.} =
  magnitude([a[0] - b[0], a[1] - b[1], a[2] - b[2]])

## Which way the picture stands upright, by which of its edges points down: its
## bottom 0, its left 90, its top 180, its right 270. -1 lying flat, -2 between
## the two (keep what was).
proc standingRotate(g: array[3, int]): int =
  let mag = magnitude(g)
  if mag < 300:
    return -2 # falling, or a reading that makes no sense
  let az = abs(g[2])
  if az * 10 > mag * 8:
    return -1
  if az * 10 > mag * 6:
    return -2
  let ax = abs(g[0])
  let ay = abs(g[1])
  if ay * 2 > ax * 3:
    return (if g[1] > 0: 0 else: 180)
  if ax * 2 > ay * 3:
    return (if g[0] < 0: 90 else: 270)
  -2

proc positionOf(g: array[3, int], standing: int): int =
  if standing == -1:
    return (if g[2] < 0: 4 else: 5) # faceUp / faceDown
  if abs(g[1]) >= abs(g[0]):
    return (if g[1] > 0: 0 else: 3) # upright / upsideDown
  (if g[0] < 0: 1 else: 2) # turnedLeft / turnedRight

proc emitLean(e: var MotionEvent, kind: MotionKind, dir, x, y: int) =
  e = MotionEvent(kind: kind, direction: MotionDirections[dir], xMg: x, yMg: y,
    rotate: -1)

proc step*(m: var MotionDetector, gx, gy, gz: int, nowMs: int64): seq[MotionEvent] =
  ## One reading of gravity, in thousandths of g along the picture's axes, at
  ## `nowMs` (monotonic, milliseconds). At most two events: a shake and a tip,
  ## or a tip and a new position.
  let grav = [gx, gy, gz]
  if not m.primed:
    m.g = grav
    m.rest = grav
    m.anchor = grav
    m.stillSince = nowMs
    m.primed = true
    return
  for i in 0 .. 2:
    m.g[i] += (grav[i] - m.g[i]) div 3

  # Jolts: the reading away from gravity, which is what moving it adds.
  let dev = [grav[0] - m.g[0], grav[1] - m.g[1], grav[2] - m.g[2]]
  let jolt = magnitude(dev)
  if jolt > MotionShakeMg:
    # A new jolt: the first, or one the other way (a shake goes back and forth
    # faster than the smoothing lets the reading come down).
    let dot = dev[0].int64 * m.joltDev[0] + dev[1].int64 * m.joltDev[1] + dev[2].int64 * m.joltDev[2]
    if not m.joltHigh or dot < 0:
      m.joltHigh = true
      m.joltDev = dev
      if m.jolts < m.joltAt.len:
        m.joltAt[m.jolts] = nowMs
        inc m.jolts
    if jolt > m.joltPeak:
      m.joltPeak = jolt
  elif jolt < MotionShakeMg div 2:
    m.joltHigh = false
  var kept = 0
  for i in 0 ..< m.jolts:
    if nowMs - m.joltAt[i] <= MotionShakeMs:
      m.joltAt[kept] = m.joltAt[i]
      inc kept
  m.jolts = kept
  if m.jolts >= 2:
    m.tipping = false # a shake is no tilt
  if m.jolts >= MotionShakeCount and m.shakeArmed:
    result.add MotionEvent(kind: mkShake, strengthMg: m.joltPeak, rotate: -1)
    m.shakeArmed = false
    m.armed = false
    m.jolts = 0

  # Still: barely moving since it last stopped.
  if distance(m.g, m.anchor) > StillMg or jolt > 2 * StillMg:
    m.anchor = m.g
    m.stillSince = nowMs
  let stillMs = nowMs - m.stillSince

  var d = [m.g[0] - m.rest[0], m.g[1] - m.rest[1], m.g[2] - m.rest[2]]
  var lean = magnitude(d)
  if stillMs >= MotionRestMs and not m.tipping:
    m.shakeArmed = true
    m.joltPeak = 0
    if lean < MotionRestMg or stillMs >= NewRestFactor * MotionRestMs:
      m.rest = m.g
      m.armed = true
      lean = 0
      d = [0, 0, 0]

  # A tip, from the rest: a flick if it comes straight back, a tilt if it stays.
  if m.tipping:
    let along = if m.tipDir < 2: d[0] else: d[1]
    let peak = if m.tipDir < 2: m.tipX else: m.tipY
    if abs(along) > abs(peak):
      m.tipX = d[0]
      m.tipY = d[1]
    let held = nowMs - m.tipAt
    if lean < MotionTiltMg div 2 and held < MotionTiltHoldMs:
      if result.len < EventsMax:
        var e: MotionEvent
        e.emitLean(mkFlick, m.tipDir, m.tipX, m.tipY)
        result.add e
      m.tipping = false
    elif held >= MotionTiltHoldMs:
      if lean >= MotionTiltMg div 2 and result.len < EventsMax:
        var e: MotionEvent
        e.emitLean(mkTilt, m.tipDir, d[0], d[1])
        result.add e
      m.tipping = false
  elif m.armed and lean > MotionTiltMg:
    let ax = abs(d[0])
    let ay = abs(d[1])
    if (if ax > ay: ax else: ay) >= MotionTiltMg div 3:
      m.tipping = true
      m.armed = false
      m.tipAt = nowMs
      m.tipDir = if ax > ay: (if d[0] < 0: 0 else: 1) else: (if d[1] < 0: 2 else: 3)
      m.tipX = d[0]
      m.tipY = d[1]

  # Where it stands, once it has stood so a while.
  if stillMs >= MotionRestMs:
    let standing = standingRotate(m.g)
    if standing != -2:
      m.uprightRotate = standing
      let position = positionOf(m.g, standing)
      if position != m.position:
        if m.position != -1 and result.len < EventsMax:
          result.add MotionEvent(kind: mkOrientation,
            position: MotionPositions[position], rotate: standing)
        m.position = position

proc eventName*(e: MotionEvent): string =
  case e.kind
  of mkTilt: evTilt
  of mkFlick: evFlick
  of mkShake: evShake
  of mkOrientation: evOrientation

proc payload*(e: MotionEvent): JsonNode =
  ## The event's payload, as the contract has it: g in thousandths, not a
  ## float a rounding could drop.
  case e.kind
  of mkTilt, mkFlick:
    %*{"direction": e.direction, "x": e.xMg.float / 1000.0, "y": e.yMg.float / 1000.0}
  of mkShake:
    %*{"strength": e.strengthMg.float / 1000.0}
  of mkOrientation:
    if e.rotate >= 0:
      %*{"position": e.position, "rotate": e.rotate}
    else:
      %*{"position": e.position}
