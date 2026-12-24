## Catching a Defect (an index past the end, an overflow, a failed assert)
## where the build jumps out of it instead of handing it up a call at a time.
##
## The ESP32's image is built with `--panics:on`: Nim writes no error check
## after a call that can only fail by a Defect, 114 KB of flash
## (docs/esp32-image-size.md "A Defect is caught at a guard"). A Defect must
## still cost one app or one window and never the frame, so
## `src/embedded/patched_excpt.nim` hands it to the innermost guard here
## (defect/fos_defect_guard.c, a longjmp), which raises it again as an
## ordinary error, `DefectCaught`, for the `except` that was always there.
##
## The jump skips every `finally`, `defer` and destructor between the check
## and the guard. So:
##
## * a guard stands as far in as it can: below the `finally`s that matter,
##   which then run as for any error;
## * what the runtime keeps of a run under way (the app calling, the scene a
##   layout wraps, the render pass) is noted at the guard and put back by it
##   (`markRun` / `restoreRun`, interpreter.nim);
## * what the skipped calls had allocated is lost until the frame restarts. An
##   app that hits a Defect at every render runs the memory down, and the
##   out-of-memory policy then restarts the frame (fos_oom_policy.h);
## * **a jump never crosses QuickJS's own calls**: whatever QuickJS calls in
##   Nim has a guard of its own (burrito.nim's trampoline, the module loader).
##   A new callback handed to QuickJS needs one too.
##
## Everywhere else a Defect is caught as Nim does it, and `guarded` is its body.

type
  DefectCaught* = object of CatchableError
    ## A Defect a guard caught; `msg` is the Defect's own.
    ofRange*: bool ## it was a RangeDefect

  RunMark* = object
    ## What a run under way is, noted at a guard. Plain values: whatever they
    ## point at is held by the run the guard stands in.
    env*, scene*, tree*, drop*: pointer
    apps*, pass*: int
    handler*, kept*, holdsHttp*: bool

const defectsJump* = defined(frameosEmbedded) or defined(frameosDefectGuard)
  ## `frameosDefectGuard`: a host test built as the firmware is.

when defectsJump:
  type GuardedProc* = proc(env: pointer) {.cdecl.}

  when not defined(frameosEmbedded): # the firmware's CMake has it of its own
    {.compile: "defect/fos_defect_guard.c".}
  proc fosGuard(run: GuardedProc, env: pointer): pointer {.importc: "fos_guard", cdecl.}

  var
    markRun*: proc(mark: var RunMark) {.nimcall, raises: [], gcsafe.}
    restoreRun*: proc(mark: RunMark) {.nimcall, raises: [], gcsafe.}
    defectsCaught*: int
      ## Since the start. Past 0, a JavaScript runtime may hold values the
      ## jump kept from being let go of (burrito.nim freeRuntime).

  proc catchDefect*(run: GuardedProc, env: pointer): ref DefectCaught =
    ## `run(env)`, and the Defect that ended it; nil when it came back. `run`
    ## lets no other error out: C calls it.
    var mark: RunMark
    let before = getCurrentException()
    if not markRun.isNil: markRun(mark)
    let defect = cast[ref Exception](fosGuard(run, env))
    if defect.isNil:
      return nil
    inc defectsCaught
    setCurrentException(before)
    if not restoreRun.isNil: restoreRun(mark)
    result = (ref DefectCaught)(msg: defect.msg, ofRange: defect of RangeDefect)
    GC_unref(defect) # the raise's own reference, which nobody let go of

template guarded*(body: untyped) =
  ## `body`, a Defect of it raised here as a DefectCaught. No `return` in it.
  when defectsJump:
    block:
      var error: ref Exception = nil
      proc run() {.gensym.} =
        try: body
        except CatchableError as e: error = e
      var held = run
      proc call(env: pointer) {.cdecl, gensym.} = cast[ptr typeof(held)](env)[]()
      let caught = catchDefect(call, addr held)
      if not caught.isNil: raise caught
      if not error.isNil: raise error
  else:
    body
