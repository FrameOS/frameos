## A box that scrolls, let go: the motion after the finger (docs/jsx-ui.md
## "Scrolling and clipping", "A box let go"). Pure arithmetic, so the rules
## have tests of their own; ui/events.nim keeps the state and paces it on the
## UI's timer (`uiTimer`), which every host already ticks.
##
## A drag that ends moving goes on a little and eases to a stop: by how fast
## the finger went over its last moves (`releaseVelocity`), for as far as
## `flingDistance` says, never more than the box shows. On a fast panel (an
## LCD, a Pi's screen) the box already followed the finger, and what is left
## is timed: `CoastMs` with an ease-out, a picture each tick. On a slow panel
## (e-paper, a few pictures a second at best) the box did not move under the
## finger at all, so the whole way, from where it showed to where it comes
## to rest, is a few steps (`glideSteps`), each one picture, each shorter
## than the one before (`easeOut`): a short drag is still one jump.

const
  GlideSamples* = 4
    ## The finger's last moves kept for its speed.
  VelocityWindowMs = 100
    ## How far back the moves the speed is measured over go.
  StillMs = 80
    ## A finger that has not moved for this long before it lifts had stopped.
  MinSpanMs = 8
    ## Moves closer together than this in time say nothing of a speed (an
    ## ESP32's coalesced reports, a test that sends them all at once).
  FlingMs* = 300'f32
    ## How far a box goes on: as far as the finger would have in this long.
  MinSpeed = 0.2'f32
    ## Slower than this (pixels a millisecond) is no fling.
  CoastMs* = 350
    ## A fast panel's glide, from the lift to rest.
  StepPx = 48'f32
    ## A slow panel's way shorter than this is one jump, under four times it
    ## two steps, else three.

type
  Axes* = array[2, float32] ## across, down
  GlideSample* = object
    at*: int64     ## ms on the host's monotonic clock
    p*: Axes       ## where the finger was

proc releaseVelocity*(samples: openArray[GlideSample], count: int, at: int64, p: Axes): Axes =
  ## Pixels a millisecond, each way, of a finger that lifted at `p` at `at`,
  ## from the first `count` of its last moves (oldest first). Nothing when it
  ## had stopped or there is too little to tell.
  if count <= 0 or at - samples[count - 1].at > StillMs:
    return
  for i in 0 ..< count:
    let span = at - samples[i].at
    if span <= VelocityWindowMs:
      if span >= MinSpanMs:
        for a in 0 .. 1:
          result[a] = (p[a] - samples[i].p[a]) / span.float32
      return

proc flingDistance*(speed, room: float32): float32 =
  ## How much farther a box goes, at `speed` (pixels a millisecond, the
  ## box's way), at most `room` (what it shows that way) either way.
  if abs(speed) < MinSpeed:
    return 0
  clamp(speed * FlingMs, -room, room)

proc glideSteps*(travel: float32): int =
  ## A slow panel's pictures for a way `travel` pixels long.
  let t = abs(travel)
  if t < StepPx: 1
  elif t < 4 * StepPx: 2
  else: 3

proc easeOut*(t: float32): float32 =
  ## The share of the way gone at `t` (0 to 1) of the time or the steps: fast
  ## at first, slower to the stop (a step of three goes 56%, 89%, 100%).
  let u = 1 - clamp(t, 0, 1)
  1 - u * u
