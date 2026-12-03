## A box that scrolls, let go: the motion after the finger (docs/jsx-ui.md
## "Scrolling and clipping", "A box let go"). Pure arithmetic, so the rules
## have tests of their own; ui/events.nim keeps the state and paces it on the
## UI's timer (`uiTimer`), which every host already ticks.
##
## On a fast panel (an LCD, a Pi's screen) a drag that ends moving goes on a
## little and slows to a stop: from how fast the finger went over its last
## moves (`follow`), for as far as `flingDistance` says, never more than
## the box shows. It leaves the finger at the finger's own speed and slows
## evenly (`coastMs`, `coastShare`), so the lift is no jolt: a glide that
## set off faster than the finger went, or a picture that stood still at the
## lift, showed as a jerk where it should flow on. Each of its pictures is
## a whole pixel on from the last (`glideAt`, `stopAt`): everything in the
## box keeps the fraction of a pixel it had, and pixie draws a shape or a
## letter it drew at that fraction before from what it kept. At a new
## fraction every picture, the Scene switcher's tiles and their names were
## drawn afresh each one, 300-400 ms a picture on the ESP-Mosaico where
## the drag's took 100 (2026-12-03). A slow panel (e-paper)
## does not glide: nothing moved under the finger there, and the box shows
## where it got to when the finger lifts, in one picture.

import std/math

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

proc stopAt*(at, way, most: float32): float32 {.inline.} =
  ## Where a box at `at` (scrolled that way, 0 to `most`) let go stops,
  ## `way` (`flingDistance`) on: on a whole pixel, unless an end of the box
  ## stops it first. No way, it stays where it is.
  if way == 0:
    return at
  let to = at + way
  if to <= 0:
    return 0
  if to >= most:
    return most
  clamp(round(to), 0, most)

proc coastMs*(way, speed: float32): float32 {.inline.} =
  ## How long a box let go takes to go `way` (pixels, `flingDistance` as far
  ## as the box lets it) from `speed` (pixels a millisecond, the same way):
  ## slowing evenly from the finger's speed to none takes twice as long as
  ## the way at that speed. Uncapped, `FlingMs`'s way is twice `FlingMs`; a
  ## box that stops it sooner (its end, what it shows) slows harder, so it
  ## still leaves the finger at the finger's speed.
  if way == 0 or speed == 0:
    return 0
  max(2 * way / speed, 0)

proc coastShare*(ms, coast: float32): float32 {.inline.} =
  ## The share of its way a box let go has gone `ms` after the lift, the
  ## glide `coast` ms long (`coastMs`): at the finger's speed at first,
  ## slower evenly to the stop, all of it at `coast`.
  if coast <= 0 or ms >= coast:
    return 1
  let u = 1 - max(ms, 0) / coast
  1 - u * u

proc glideAt*(start, stop, share: float32): float32 {.inline.} =
  ## Where a box let go from `start` towards `stop` (`stopAt`) is, `share`
  ## of the way there (`coastShare`): on a whole pixel, never back past
  ## `start` or on past `stop`, and at `stop` at the end.
  if share >= 1:
    return stop
  clamp(round(start + (stop - start) * share), min(start, stop), max(start, stop))

{.pop.}
