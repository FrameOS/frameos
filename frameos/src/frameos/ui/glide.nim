## A box that scrolls, let go: the motion after the finger (docs/jsx-ui.md
## "Scrolling and clipping", "A box let go"). The arithmetic is C
## (fos_ui_glide.h, a header of inline functions that fos_ui_events.c paces on
## the UI's timer; docs/greenfield.md step 5.5): this module hands it to its
## tests, and its `Finger` to ui/events.nim's state.

import std/strutils

const uiDir = currentSourcePath().rsplit({'/', '\\'}, 1)[0]
{.passC: "-I" & uiDir.}

const
  StillMs* = 80
    ## A finger that has not moved for this long before it lifts had stopped.
  FlingMs* = 300'f32
    ## How far a box goes on: as far as the finger would have in this long.

type
  Axes* = array[2, float32] ## across, down
  Finger* {.importc: "fos_ui_finger_t", header: "fos_ui_glide.h".} = object
    ## A finger dragging a box, timed (`follow`) for the box's speed when it
    ## lifts.
    speed*: Axes ## the box's pixels a millisecond, each way
    moved: Axes  ## how far it went since it was last timed
    at*: int     ## when it was last timed: ms on the host's monotonic clock,
                 ## which on a 32-bit board wraps after 24 days (only the
                 ## difference of two is ever read)

{.emit: "/*INCLUDESECTION*/\n#include \"fos_ui_glide.h\"\n".}
{.emit: "_Static_assert(FOS_UI_STILL_MS == 80 && FOS_UI_FLING_MS == 300.0f, \"ui/glide.nim and ui/fos_ui_glide.h say different things\");".}

{.push header: "fos_ui_glide.h".}
proc follow*(f: var Finger, by: Axes, at: int) {.importc: "fos_ui_follow".}
  ## The box moved `by` under the finger at `at`.
proc flingDistance*(speed, room: float32): float32 {.importc: "fos_ui_fling_distance".}
  ## How much farther a box goes, at `speed`, at most `room` either way.
proc stopAt*(at, way, most: float32): float32 {.importc: "fos_ui_stop_at".}
  ## Where a box at `at` let go stops, `way` on: on a whole pixel.
proc coastMs*(way, speed: float32): float32 {.importc: "fos_ui_coast_ms".}
  ## How long a box let go takes to go `way` from `speed`.
proc coastShare*(ms, coast: float32): float32 {.importc: "fos_ui_coast_share".}
  ## The share of its way a box let go has gone `ms` after the lift.
proc glideAt*(start, stop, share: float32): float32 {.importc: "fos_ui_glide_at".}
  ## Where a box let go from `start` towards `stop` is, `share` of the way.
{.pop.}
