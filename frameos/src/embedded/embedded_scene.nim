# What an ESP32 shows with no scene of its own, and while its setup hotspot is
# up: the status screen, a system app (system/apps/statusScreen/app.tsx,
# docs/system-apps.md), drawn in the system runtime as the scene switcher is.
# This module is its host. It keeps the facts the firmware pushes
# (fos_nim_set_status_info_impl before a pass with no scene,
# fos_nim_set_portal_screen_impl around the hotspot's one picture) and hands
# them to the app as `app.frame.status`; it holds the app's scene while that
# is what the panel shows, and gives it a tap. Every word and every size is
# the app's.
#
# No dispatcher opens the status screen and the scene host
# (single_scene_host.nim) never holds it: it is what is drawn where that has
# no scene, so it is in no scene list, no slot and no state file.
#
# When the app cannot draw (its bytecode refused, no system runtime, a
# render that failed or never came back), the render raises and the firmware
# draws the same facts as lines of 5x7 text (fos_status_screen.c), and goes on
# doing so until a scene has shown.
#
# Nothing here is made before the first status screen is drawn: a typeface
# parsed at init was 1.57 MB of PSRAM at every boot, whatever the frame showed.

import std/[json, strutils]
import pixie
import frameos/defect_guard
import frameos/types
import frameos/interpreter
from frameos/single_scene_host import cleanupScene
from frameos/ui/events import forgetUiTarget, uiTakesPressAt
from frameos/js_runtime/app_runtime import frameStatus
import system/apps

type
  StatusInfo* = object
    ## The facts the C side pushes (frameos_nim.h `fos_status_info_t`), as
    ## values: no JSON is written or parsed for them.
    name*, panel*, ip*, cloudUrl*, cloudState*, backendUrl*, version*: string
    cloudConnected*: bool
    setupOnScreen*: bool ## a touch LCD, set up from the settings panel, no portal

var
  statusInfo: StatusInfo
    ## The last status pushed from C: empty until the first push.
  portalScreen: tuple[on: bool, ssid, pass, ip: string]
    ## The setup hotspot's facts, while its screen is the one to draw.
  hostConfig: FrameConfig
  hostLogger: Logger
  watched: Logger
    ## The app's scene logs through this one: an error line from it is a
    ## status screen that was not drawn.
  shown: FrameScene
    ## The app's scene, while the status screen is what the panel shows.
  failed: bool
    ## The app did not draw it, or is drawing it: set before each try, so a
    ## render that never came back (an out-of-memory abort) counts as one.
  complained: bool
    ## The app's scene logged an error since its render began.

when defined(frameosEmbedded):
  {.push boundChecks: off, overflowChecks: off, rangeChecks: off.}

proc setStatusInfo*(info: StatusInfo) =
  ## Replaces the status facts.
  statusInfo = info

proc setPortalScreen*(ssid, pass, ip: string) =
  portalScreen = (true, ssid, pass, ip)

proc portalScreenOn*(): bool = portalScreen.on

proc put(node: JsonNode, key, value: string) =
  if value.len > 0:
    node[key] = newJString(value)

proc statusFacts*(): JsonNode {.nimcall.} =
  ## `app.frame.status` (docs/frameos-api.json): the frame's name, its panel,
  ## its address, who manages it (the cloud's URL and its state `pending` |
  ## `enrolled` | `error`, a backend's URL), the version, whether somebody
  ## can tap, and while the setup hotspot is up its network, passphrase and
  ## address. What is not known is left out.
  result = newJObject()
  result.put("name", if statusInfo.name.len > 0 or hostConfig.isNil: statusInfo.name else: hostConfig.name)
  result.put("device", statusInfo.panel)
  result.put("ip", statusInfo.ip)
  result.put("cloudUrl", statusInfo.cloudUrl)
  result.put("cloudState", statusInfo.cloudState)
  result.put("backendUrl", statusInfo.backendUrl)
  result.put("version", statusInfo.version)
  if statusInfo.cloudConnected: result["cloudConnected"] = newJBool(true)
  if statusInfo.setupOnScreen: result["touch"] = newJBool(true)
  if portalScreen.on:
    let hotspot = newJObject()
    hotspot.put("ssid", portalScreen.ssid)
    hotspot.put("password", portalScreen.pass)
    hotspot.put("ip", portalScreen.ip)
    result["hotspot"] = hotspot

proc letGo() =
  ## The app's scene goes, its interpreter with it and what it laid out (a
  ## hotspot's passphrase among it: a system app's layout is otherwise kept
  ## for its next opening).
  if not shown.isNil:
    let scene = shown
    shown = nil
    let node = InterpretedFrameScene(scene).appNode.int
    cleanupScene(scene)
    forgetUiTarget(StatusScreenId, node)

proc statusScreenGone*() =
  ## Another picture is the panel's: a tap there is no button's, and the app
  ## is tried again the next time there is no scene to show.
  failed = false
  letGo()

proc clearPortalScreen*() =
  portalScreen = (false, "", "", "")
  statusScreenGone()

proc hostStatusScreen*(frameConfig: FrameConfig, logger: Logger) =
  ## Once, when the runtime starts: whose frame it is and where its lines go.
  hostConfig = frameConfig
  hostLogger = logger
  frameStatus = statusFacts
  watched = Logger(frameConfig: frameConfig, enabled: true)
  watched.log = proc (payload: JsonNode) =
    if "error" in payload{"event"}.getStr():
      complained = true
    if not hostLogger.isNil and not hostLogger.log.isNil:
      hostLogger.log(payload)

type StatusScreenError* = object of ValueError
  ## The status screen's app did not draw it. The render that asked fails
  ## with no error frame (embedded_main.nim), so that the firmware puts its
  ## lines of text on the panel: an error frame says nothing of the frame,
  ## and over the setup hotspot it would hide the network and its passphrase.

proc renderStatusInto*(canvas: Image): Image =
  ## The status screen over the whole of `canvas`, returned: with
  ## setPortalScreen's facts the setup hotspot's, else what the frame says of
  ## itself. Raises StatusScreenError when the app did not draw it, and from
  ## then on without trying (statusScreenGone ends that): the firmware shows
  ## its lines of text instead.
  var why = "the status screen's app does not draw it"
  if not failed:
    # Before anything of the app runs: a render that never comes back (an
    # out-of-memory abort) is a failed one.
    failed = true
    complained = false
    try:
      var drawn: Image
      guarded:
        let exported = systemSceneExport(StatusScreenId)
        if shown.isNil:
          shown = exported.init(StatusScreenId.SceneId, hostConfig, watched, newJObject())
        drawn = exported.render(shown, ExecutionContext(scene: shown, event: "render", payload: newJObject(),
          image: canvas, hasImage: true, loopIndex: 0, loopKey: ".", nextSleep: -1))
      result = drawn
    except CatchableError, Defect:
      complained = true
      why = getCurrentExceptionMsg()
    if not complained and not result.isNil:
      failed = false
      return
  # What a failed try left of the app.
  letGo()
  raise newException(StatusScreenError, why)

when defined(testing):
  proc statusAppGivenUp*(): bool = failed
    ## Whether the app is held to have failed: also while it renders.

proc statusScreenTapped*(x, y: int): bool =
  ## A tap with no scene to take it (EventHost.tapNoScene): the app's, where
  ## it drew something to tap. What comes of it is the app's to ask of the
  ## dispatcher, as any scene does.
  result = not shown.isNil and uiTakesPressAt(StatusScreenId, x.float32, y.float32)
  if result:
    runEvent(shown, ExecutionContext(scene: shown, event: "tap", payload: %*{"x": x, "y": y}, loopIndex: 0,
      loopKey: "."))

when defined(frameosEmbedded):
  {.pop.}
