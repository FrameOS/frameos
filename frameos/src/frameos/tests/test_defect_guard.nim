import std/[json, math, strutils, tables]
import pixie
import ../defect_guard
import ../interpreter
import ../channels
import ../scene_rhythm
import ../single_scene_host
import ../types
import ../js_runtime/app_runtime
import ../utils/http_client

# A Defect on the ESP32 jumps to a guard (defect_guard.nim): it costs the app or
# the window it is in, as it does where Nim hands it up, and what the runtime
# keeps of a run under way is as it was. This file is built as the image is
# (test_defect_guard.nims); a Defect no guard waits for ends the test.

doAssert defectsJump

proc at(s: seq[int], i: int): int {.noinline.} = s[i]
proc plus(a, b: int): int {.noinline.} = a + b
proc small(a: int): range[0 .. 9] {.noinline.} = a

proc failing(which: int) =
  case which
  of 0: discard at(@[1, 2, 3], 7)
  of 1: discard plus(high(int), 1)
  of 2: discard small(30)
  of 3: raise newException(AssertionDefect, "raised")
  of 4: raise newException(ValueError, "plain")
  else: discard

block: # each kind of failed check, and an error that is none
  for which in 0 .. 5:
    var said = ""
    try:
      guarded: failing(which)
    except DefectCaught as e:
      said = "defect"
      doAssert e.msg.len > 0
      doAssert e.ofRange == (which == 2)
    except ValueError as e:
      said = e.msg
    doAssert said == ["defect", "defect", "defect", "defect", "plain", ""][which], $which & ": " & said
    doAssert getCurrentException().isNil

block: # the innermost guard's; the error being handled stays the one it was
  var log: seq[string]
  try:
    guarded:
      try:
        raise newException(IOError, "outer")
      except IOError:
        try:
          guarded: failing(0)
        except CatchableError:
          log.add "inner"
        log.add getCurrentExceptionMsg()
      failing(1)
  except CatchableError:
    log.add "last"
  doAssert log == @["inner", "outer", "last"], $log

# ------------------------------------------------------------------- scenes

proc appScene(id, source: string): JsonNode =
  let app = %*{"name": "app", "category": "data", "version": "1.0.0", "fields": [],
    "output": [{"name": "image", "type": "image"}], "sources": {"app.tsx": source,
      "config.json": $(%*{"name": "app", "category": "data", "output": [{"name": "image", "type": "image"}],
        "fields": []})}}
  %*{"id": id, "name": id, "settings": {"execution": "interpreted", "refreshInterval": 600},
    "fields": [], "apps": {"app": app}, "app": "app"}

proc seen(hook: proc(which: int) {.nimcall, raises: [Exception].}, which: int): bool =
  ## Whether an ordinary error comes out of a call through a proc type
  ## (embedded/esp32/tools/check_nim_raises.py: without its `raises`, not).
  try:
    hook(which)
  except ValueError:
    return true

doAssert seen(failing, 4) and not seen(failing, 5)

const
  Healthy = "export function get() { return <div className=\"w-full h-full bg-[#00ff00]\" /> }"
  Caught = """
export function get() {
  let said = ''
  try { frameos.httpRequest('http://x.test/') } catch (e) { said = String(e) }
  const after = [1, 2, 3].map((n) => n * 2).join()
  let plain = ''
  try { btoa('\u65e5') } catch (e) { plain = e.name }
  frameos.log(said + '|' + after + '|' + plain)
  return <div className="w-full h-full bg-[#0000ff]" />
}
"""
  Both = """
export function get() {
  return <div className="w-full h-full flex"><Scene id="broken" className="w-1/2 h-full" />
    <Scene id="healthy" className="w-1/2 h-full" /></div>
}
"""

let scenes = %*[appScene("healthy", Healthy), appScene("broken", "/* broken */ " & Healthy), appScene("caught", Caught),
  appScene("both", Both)]
replaceInterpretedScenesCache(buildInterpretedScenes(parseInterpretedSceneInputs($scenes)))

let config = FrameConfig(width: 40, height: 20, rotate: 0, scalingMode: "cover", saveAssets: %*false)
var lines: seq[string]
var logger = Logger(frameConfig: config, enabled: true)
logger.log = proc(payload: JsonNode) = lines.add $payload
logger.enable = proc() = discard
logger.disable = proc() = discard

let host = SingleSceneHost(frameConfig: config, logger: logger)
host.start()

proc render(id: string): Image =
  lines.setLen(0)
  host.makeCurrent(id.SceneId)
  doAssert host.ensureScene()
  let context = ExecutionContext(scene: host.scene, event: "render", payload: %*{}, image: newImage(40, 20),
    hasImage: true, loopIndex: 0, loopKey: ".", nextSleep: -1)
  rhythmRequestFreshPass()
  result = host.scene.render(context)
  doAssert rhythmDepth() == 0, "a render pass left open"

proc isGreen(image: Image, x, y: int): bool =
  let c = image[x, y]
  c.g > 200 and c.r < 60 and c.b < 60

block: # in a native a script called: an error the script catches, and it runs on
  jsHttpRequestHook = proc(url, httpMethod, body: string,
      headers: seq[SimpleHttpHeader]): tuple[code: int, body: string] =
    failing(0)
  for round in 0 .. 2:
    let image = render("caught")
    doAssert lines.join("\n").contains("Nim Error: index 7 not in 0 .. 2|2,4,6|TypeError"), lines.join("\n")
    doAssert image[5, 5].b > 200
  jsHttpRequestHook = nil

block: # in a scene's layout, outside any script: its window alone, every time
  let clock = motionClock
  var left {.global.} = 0
  motionClock = proc(): float64 {.nimcall, raises: [].} =
    # The layout's own scene draws first, then its scenes: "broken" is the first.
    inc left
    if left == 2:
      {.cast(raises: []).}: failing(0)
    0.0
  for round in 0 .. 2:
    left = 0
    let image = render("both")
    doAssert left >= 3, "the scene after the broken one ran: " & $left
    doAssert not image.isGreen(5, 10), "the broken half shows its error"
    doAssert image.isGreen(30, 10), "the other half is drawn: " & $image[30, 10] & " " & lines.join("\n")
    doAssert lines.join("\n").contains("index 7 not in 0 .. 2"), lines.join("\n")
  motionClock = clock
  let image = render("both")
  doAssert image.isGreen(5, 10) and image.isGreen(30, 10), "and it draws again once it can"

echo "defect guard: ok"
