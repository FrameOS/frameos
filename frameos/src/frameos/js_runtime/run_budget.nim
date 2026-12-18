## The budgets one scene run (a render or an event) spends against, shared by
## every host that drives the interpreter — the Pi runner, the ESP32 firmware
## and the browser preview — because they all arrive at interpreter.runEvent.
##
## Two ceilings live here; the third (the per-scene JS heap) is in burrito.nim
## next to the allocator that enforces it.
##
## * The wall-clock render deadline. The interpreter-time budget in
##   burrito.nim deliberately stops its clock while a Nim binding runs, so an
##   honest 30 s fetch is not mistaken for a runaway loop. The flip side was a
##   scene that never finished: `httpRequest` against a tarpit could hold the
##   render thread for its full 600 s ceiling, node after node, until the
##   900 s systemd watchdog shot the service (docs/security-todo.md). This
##   deadline counts everything — script, bindings, HTTP — and is read from
##   three places: the QuickJS interrupt handler (trips the script), the HTTP
##   client (caps every request's timeout to what is left), and the binding
##   wrapper (marks the trip as soon as a slow call returns).
##
##   One kind of native work is bounded by its input, not by a remote host: a
##   streamed image decode. A 60 MP camera JPEG takes an ESP32 seven minutes
##   of honest work, and the first version of this deadline let it finish and
##   then threw the picture away (2026-10-14). Such a call renews the deadline
##   while its source keeps advancing (`renewRenderDeadline`, the decoder's
##   progress hook in utils/image.nim): a stalled tarpit stops advancing and
##   still trips, a decode that is working gets the time it needs, up to a
##   hard ceiling nothing extends (`RenderDeadlineHardCeilingMs`).
##
##   A decode of what is already here (a body in memory or spilled to the
##   card, a photo on the card) has no source to stall at all: its time is
##   handed back to the deadline when it ends (`startLocalDecode` /
##   `endLocalDecode`, around utils/image.nim's decoders), up to the same
##   ceiling. Nothing reads the deadline while it runs (no script, no
##   request), so this is as good as not counting it. Until 2026.12.6 only a
##   scene's JavaScript ever stopped at the deadline, and a graph's Download
##   Image was Nim; run by the graph interpreter it is JavaScript, and an
##   ESP32's photo that took two minutes to decode was thrown away at 90 s
##   (2026-12-18).
## * The per-run dispatch budget. A dispatch node fires an event; an event
##   whose handler dispatches again is an unbounded chain — on the Pi it
##   floods the event queue and starves rendering, on the ESP32 it recurses
##   on the render task's stack. Past the budget a run's dispatches are
##   dropped, once with a log line naming the budget.
##
## Thread-local on purpose: the runner renders on its own thread and the
## budgets belong to the run in progress there; the embedded and wasm hosts
## have one task. Re-entrant: a nested run (a child scene's init event) rides
## on the outer run's budgets and does not re-arm them.
##
## The clock is milliseconds in 32 bits (`clockMs`), and every moment is
## compared by the difference of two, so its wrap every 49 days changes
## nothing. An ESP32's core is 32 bits wide: a MonoTime's nanoseconds made the
## deadline's sums 64-bit ones and its conversions divisions in a library
## call. There the clock is ESP-IDF's own in milliseconds, FreeRTOS's tick
## (10 ms).

when not defined(frameosEmbedded):
  import std/monotimes

const
  DefaultRenderDeadlineMs* = when defined(frameosEmbedded):
      90_000       # a few 30 s fetches; well under anything the firmware's own watchdogs allow to pile up
    elif defined(frameosWasm):
      60_000
    else:
      120_000      # under the 900 s systemd WatchdogSec with room for the driver's refresh
  DefaultDispatchBudget* = 64
  RenderDeadlineHardCeilingMs* = when defined(frameosEmbedded):
      900_000      # a 60 MP decode is ~7 min on an ESP32-S3; a battery frame sleeps after the render anyway
    elif defined(frameosWasm):
      300_000
    else:
      600_000      # still under the 900 s systemd WatchdogSec

var
  renderDeadlineArmed {.threadvar.}: bool
  renderDeadlineAt {.threadvar.}: uint32     ## `clockMs` when the deadline passes
  renderDeadlineHardAt {.threadvar.}: uint32 ## no renewal moves `renderDeadlineAt` past this
  renderDeadlineBudget {.threadvar.}: int
  dispatchBudgetRemaining {.threadvar.}: int
  dispatchBudgetTotal {.threadvar.}: int
  dispatchBudgetExhaustedLogged {.threadvar.}: bool
  slowestWaitLabel {.threadvar.}: string ## e.g. "api.unsplash.com", for the trip message
  slowestWaitMs {.threadvar.}: int
  localDecodeDepth {.threadvar.}: int ## decodes of what is here, nested; only the outermost counts its time

{.push overflowChecks: off, rangeChecks: off.}

when defined(frameosEmbedded):
  # (drop_nim_dead_checks.py knows it runs no Nim: no error check after it.)
  proc esp_log_timestamp(): uint32 {.importc, cdecl.}
  template clockMs(): uint32 =
    ## Milliseconds since the boot, wrapping in 32 bits.
    esp_log_timestamp()
else:
  template clockMs(): uint32 =
    ## Milliseconds since some moment, wrapping in 32 bits.
    cast[uint32](getMonoTime().ticks div 1_000_000)

template msFrom*(at, now: uint32): int32 =
  ## How far `at` lies after `now`: negative once it has passed.
  cast[int32](at - now)

template spanMs(ms: int): uint32 =
  ## A positive span as the clock counts it, no longer than the difference
  ## of two moments can say (a frame.json may set a deadline of a year).
  cast[uint32](min(ms, 1_000_000_000))

proc armRenderDeadline*(budgetMs: int, hardCeilingMs = RenderDeadlineHardCeilingMs): bool =
  ## Start the wall clock for this run. Returns true when this call armed it
  ## (so the matching disarm belongs to this caller); false when a run is
  ## already in progress on this thread or the budget disables the ceiling.
  ## `hardCeilingMs` is how far renewals may push the deadline out, counted
  ## from now; a budget above it is its own ceiling.
  if renderDeadlineArmed or budgetMs <= 0:
    return false
  renderDeadlineArmed = true
  renderDeadlineBudget = budgetMs
  slowestWaitLabel = ""
  slowestWaitMs = 0
  let now = clockMs()
  renderDeadlineAt = now + spanMs(budgetMs)
  renderDeadlineHardAt = now + spanMs(max(budgetMs, hardCeilingMs))
  true

proc renewRenderDeadline*(graceMs: int): bool =
  ## A native call that is visibly advancing (a streamed decode that just
  ## consumed more of its source) asks for `graceMs` more from now. The
  ## deadline only ever moves later, never past the hard ceiling set when the
  ## run was armed, and a deadline that has already passed is not brought
  ## back: the script is being stopped. Returns true when the deadline now
  ## lies ahead of this moment.
  if not renderDeadlineArmed or graceMs <= 0:
    return false
  let now = clockMs()
  if msFrom(renderDeadlineAt, now) <= 0:
    return false
  let wanted = now + spanMs(graceMs)
  let capped = if msFrom(renderDeadlineHardAt, wanted) > 0: wanted else: renderDeadlineHardAt
  if msFrom(capped, renderDeadlineAt) > 0:
    renderDeadlineAt = capped
  true

proc startLocalDecode*(): uint32 =
  ## A decode of a picture that is already here (memory, the card) begins:
  ## the moment, for `endLocalDecode`, or 0 where its time is not given back
  ## (no run, a deadline already passed, a decode inside another). Every call
  ## is matched by an `endLocalDecode` (a `defer`). Never around a request or
  ## a socket's decode: a server that stalls is what the deadline is for.
  inc localDecodeDepth
  if localDecodeDepth != 1 or not renderDeadlineArmed:
    return 0
  let now = clockMs()
  # (`or 1`: a moment is never 0, which says "none", a millisecond off at most.)
  if msFrom(renderDeadlineAt, now) <= 0: 0 else: now or 1

proc endLocalDecode*(started: uint32) =
  ## The decode `startLocalDecode` began has ended: the deadline moves on by
  ## the time it took, never past the hard ceiling.
  if localDecodeDepth > 0:
    dec localDecodeDepth
  if started == 0 or not renderDeadlineArmed:
    return
  let moved = renderDeadlineAt + (clockMs() - started)
  renderDeadlineAt = if msFrom(renderDeadlineHardAt, moved) > 0: moved else: renderDeadlineHardAt

proc renderDeadlineHardRemainingMs*(): int =
  ## -1 when no deadline is armed; otherwise what is left of the hard ceiling.
  if not renderDeadlineArmed:
    return -1
  let remaining = msFrom(renderDeadlineHardAt, clockMs())
  if remaining <= 0: 0 else: int(remaining)

proc disarmRenderDeadline*() =
  renderDeadlineArmed = false

proc resetRunBudgets*() =
  ## After an out-of-memory abort (single_scene_host.recoverAbortedRun). The
  ## abort is a longjmp, so the `finally` in interpreter.runEvent that disarms
  ## these never ran, and an armed deadline is never re-armed: every later run
  ## rode on the aborted run's clock and tripped as soon as it had passed.
  disarmRenderDeadline()
  slowestWaitLabel = ""
  slowestWaitMs = 0
  localDecodeDepth = 0
  dispatchBudgetTotal = 0
  dispatchBudgetRemaining = 0
  dispatchBudgetExhaustedLogged = false

proc renderDeadlineArmedNow*(): bool = renderDeadlineArmed

proc noteSlowerWait*(elapsedMs: int): bool =
  ## Whether a blocking call that took `elapsedMs` is the longest of this run
  ## so far, so the caller only builds a label when it will be kept.
  renderDeadlineArmed and elapsedMs > slowestWaitMs

proc noteNativeWait*(label: string, elapsedMs: int) =
  ## A blocking call (an HTTP request, a download) took `elapsedMs`. When the
  ## deadline trips, the longest one is named in the message: a stalled
  ## server reads very differently from a slow script.
  if noteSlowerWait(elapsedMs):
    slowestWaitMs = elapsedMs
    slowestWaitLabel = label

proc slowestNativeWait*(): tuple[label: string, ms: int] =
  (slowestWaitLabel, slowestWaitMs)

proc renderDeadlineBudgetMs*(): int =
  if renderDeadlineArmed: renderDeadlineBudget else: 0

proc renderDeadlinePassed*(): bool =
  ## Safe to call from the QuickJS interrupt handler: no allocation, no raise.
  renderDeadlineArmed and msFrom(renderDeadlineAt, clockMs()) <= 0

proc renderDeadlineRemainingMs*(): int =
  ## -1 when no deadline is armed; 0 once it has passed; otherwise what is left.
  if not renderDeadlineArmed:
    return -1
  let remaining = msFrom(renderDeadlineAt, clockMs())
  if remaining <= 0: 0 else: int(remaining)

proc capToRenderDeadline*(timeoutMs: int): int =
  ## The timeout a blocking call may use: its own, or the remainder of the
  ## render deadline when that is shorter. Never below 1 ms so a call that
  ## starts right at the deadline fails fast instead of never.
  let remaining = renderDeadlineRemainingMs()
  if remaining < 0 or timeoutMs <= remaining:
    return timeoutMs
  max(1, remaining)

{.pop.}

type
  DispatchVerdict* = enum
    dvAllowed        ## within budget
    dvRefusedFirst   ## the first dispatch over budget this run — log this one
    dvRefused        ## further dispatches over budget — drop silently

proc setDispatchBudget*(budget: int) =
  ## Called by whoever armed the render deadline; <= 0 leaves dispatch unbounded.
  dispatchBudgetTotal = budget
  dispatchBudgetRemaining = budget
  dispatchBudgetExhaustedLogged = false

proc dispatchBudgetTotalNow*(): int = dispatchBudgetTotal

proc takeDispatchBudget*(): DispatchVerdict =
  if dispatchBudgetTotal <= 0:
    return dvAllowed
  if dispatchBudgetRemaining > 0:
    dec dispatchBudgetRemaining
    return dvAllowed
  if not dispatchBudgetExhaustedLogged:
    dispatchBudgetExhaustedLogged = true
    return dvRefusedFirst
  dvRefused
