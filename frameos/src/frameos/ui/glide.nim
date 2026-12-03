## A box that scrolls, let go: the motion after the finger (docs/jsx-ui.md
## "Scrolling and clipping", "A box let go"). Pure arithmetic, so the rules
## have tests of their own; ui/events.nim keeps the state and paces it on the
## UI's timer (`uiTimer`), which every host already ticks.
##
## On a fast panel (an LCD, a Pi's screen) a drag that ends moving goes on a
## little and eases to a stop: by how fast the finger went over its last
## moves (`follow`), for as far as `flingDistance` says, never more than
## the box shows, in `CoastMs` with an ease-out, a picture each tick. A slow
## panel (e-paper) does not glide: nothing moved under the finger there, and
## the box shows where it got to when the finger lifts, in one picture.

# Flash on an ESP32: inlined into ui/events.nim, without checks, as
# ui/events.nim and ui/layout.nim are. Nothing here can go out of range or
# overflow.
{.push boundChecks: off, overflowChecks: off, rangeChecks: off, raises: [].}

const
  StillMs* = 80
    ## A finger that has not moved for this long before it lifts had stopped.
  MinSpanMs = 8
    ## Moves closer together than this are timed together: apart they say
    ## nothing of a speed (an ESP32's coalesced reports, a test's sent all
    ## at once).
  FlingMs* = 300'f32
    ## How far a box goes on: as far as the finger would have in this long.
  MinSpeed = 0.2'f32
    ## Slower than this (pixels a millisecond) is no fling.
  CoastMs* = 350
    ## The glide, from the lift to rest.

type
  Axes* = array[2, float32] ## across, down
  Finger* = object
    ## A finger dragging a box, timed (`follow`) for the box's speed when it
    ## lifts.
    speed*: Axes ## the box's pixels a millisecond, each way
    moved: Axes  ## how far it went since it was last timed
    at*: int     ## when it was last timed: ms on the host's monotonic clock,
                 ## which on a 32-bit board wraps after 24 days (only the
                 ## difference of two is ever read)

proc follow*(f: var Finger, by: Axes, at: int) {.inline.} =
  ## The box moved `by` under the finger at `at`. Its speed is mostly that
  ## of its last moves and a little of the ones before, so a slow start
  ## does not slow a quick end.
  let ms = at - f.at
  f.moved[0] = f.moved[0] + by[0]
  f.moved[1] = f.moved[1] + by[1]
  if ms >= MinSpanMs:
    let k = 0.6'f32 / ms.float32
    f.speed[0] = f.speed[0] * 0.4'f32 + f.moved[0] * k
    f.speed[1] = f.speed[1] * 0.4'f32 + f.moved[1] * k
    f.moved[0] = 0
    f.moved[1] = 0
    f.at = at

proc flingDistance*(speed, room: float32): float32 {.inline.} =
  ## How much farther a box goes, at `speed` (pixels a millisecond, the
  ## box's way), at most `room` (what it shows that way) either way.
  if abs(speed) < MinSpeed:
    return 0
  clamp(speed * FlingMs, -room, room)

proc coastShare*(ms: int): float32 {.inline.} =
  ## The share of the way a box let go has gone `ms` after the lift: fast at
  ## first, slower to the stop, all of it at `CoastMs`.
  let u = 1 - clamp(ms.float32 * (1'f32 / CoastMs), 0, 1)
  1 - u * u

{.pop.}
