## The status screen (docs/system-apps.md), a system app
## (system/apps/statusScreen/app.tsx): what an ESP32 shows with no scene of its
## own and while its setup hotspot is up, run as the firmware's runtime runs
## it (embedded/embedded_scene.nim): the facts the firmware pushes, the one
## render, a tap, and what happens when the app cannot draw (the firmware
## then draws its lines of text, fos_status_screen.c). The app's words, state
## by state, are its own test file's (statusScreen/app.test.tsx), run here.
##
## FRAMEOS_STATUS_SHOTS=<dir> writes each screen as a PNG to look at.

import std/[json, math, options, os, strutils, unittest]
import pixie
import frameos/channels
import frameos/types
import frameos/events_gen
import frameos/frame_settings_hooks
import frameos/interpreter
import frameos/panel_shape
import frameos/scene_listing
import frameos/utils/qr
import frameos/ui/events
import frameos/js_runtime/runtime
import frameos/js_runtime/app_tests
from frameos/js_runtime/app_runtime import frameStatus
import system/apps
import embedded/embedded_scene

const
  Ssid = "FrameOS-1A2B"
  Pass = "abcdefghjk"
  Paper = 1 # FOS_PIXEL_1BPP
  AppFolder = currentSourcePath().parentDir().parentDir() / "statusScreen"

var sent: seq[(string, JsonNode)] ## what the app asked of the dispatcher, renders aside
localEventSink = proc (scene: Option[SceneId], event: string, payload: JsonNode, origin: EventOrigin) {.gcsafe.} =
  {.cast(gcsafe).}:
    doAssert origin == eoScene, "the status screen speaks as a scene"
    if event != evRender: sent.add((event, payload))

var lines: seq[JsonNode] ## what the frame's log got
var logger = Logger(enabled: true)
logger.log = proc(payload: JsonNode) = lines.add(payload)
logger.enable = proc() = logger.enabled = true
logger.disable = proc() = logger.enabled = false

proc problems(): seq[string] =
  for line in lines:
    if "error" in line{"event"}.getStr().toLowerAscii:
      result.add($line)

let frameConfig = FrameConfig(name: "kitchen", mode: "embedded", width: 800, height: 480, device: "embedded",
  rotate: 0, scalingMode: "cover", settings: %*{}, saveAssets: %*false,
  assetsPath: getTempDir() / "frameos-status-test")
logger.frameConfig = frameConfig
hostStatusScreen(frameConfig, logger)

proc offered(): JsonNode {.nimcall.} = %*{}
proc panel(lcd = false, round = false, page = true) =
  ## The board the next screen is drawn on, as embedded_main says it at init.
  boardPanelFormat = if lcd: PanelFormatRgb565 else: Paper
  boardPanelRound = round
  frameSettingsRead = if page: offered else: nil

proc status(touch = true, ip = "", cloudUrl = "", cloudState = "", backendUrl = "", connected = false,
    name = "frame", panel = "LCD", version = "") =
  setStatusInfo(StatusInfo(name: name, panel: panel, ip: ip, cloudUrl: cloudUrl, cloudState: cloudState,
    backendUrl: backendUrl, version: version, cloudConnected: connected, setupOnScreen: touch))

proc ink(canvas: Image; x, y: int): bool = canvas.data[canvas.dataIndex(x, y)].r < 128

proc shot(canvas: Image; name: string) =
  let shots = getEnv("FRAMEOS_STATUS_SHOTS")
  if shots.len > 0:
    createDir(shots)
    canvas.writeFile(shots / (name & ".png"))

let appNode = mapSourceNodeId("app").int

proc drawStatus(w, h: int): Image =
  lines.setLen(0)
  result = renderStatusInto(newImage(w, h))
  check problems().len == 0

proc drawPortal(w, h: int; pass = Pass; ssid = Ssid): Image =
  ## As fos_client.c's show_portal_screen: the facts, one render, the facts
  ## gone and the app's scene with them.
  lines.setLen(0)
  setPortalScreen(ssid, pass, "192.168.4.1")
  check portalScreenOn()
  result = renderStatusInto(newImage(w, h))
  clearPortalScreen()
  check not portalScreenOn()
  check problems().len == 0

# ------------------------------------------------------------ the reference
#
# What the app decides for the hotspot's screen, written again here: the
# numbers pin its arithmetic (app.tsx `joinCode`, `plan`).

type PortalPlan = object
  w, h: int   ## what it is drawn in: the panel less its margins, or a rectangle inside a round one's circle
  pad: int    ## the margin, and the gap between its parts
  text: int   ## the words' size
  mark: int   ## the header's height; 0: none
  wide: bool  ## the code beside its words; else over them
  code: int   ## the code's side, its quiet zone included; 0: none fits, the words alone

proc wifiJoinCode(ssid, pass: string): string =
  proc esc(text: string): string =
    for c in text:
      if c in {'\\', ';', ',', ':', '"'}: result.add '\\'
      result.add c
  if pass.len == 0: "WIFI:T:nopass;S:" & esc(ssid) & ";;"
  else: "WIFI:T:WPA;S:" & esc(ssid) & ";P:" & esc(pass) & ";;"

proc planPortal(width, height, modules, lines: int; round: bool): PortalPlan =
  var small = min(width, height)
  let across = small - 2 * RoundInset
  if round:
    small = across * 70 div 99
  result.pad = max(2, small div 20)
  result.text = clamp(small * 45 div 1000, 8, 44)
  result.wide = not round and width * 20 >= height * 23
  if small >= 240:
    result.mark = clamp(small div 10, 24, 140)
  result.w = width - 2 * result.pad
  result.h = height - 2 * result.pad
  var rest = if result.mark > 0: result.mark + result.pad else: 0
  if not result.wide:
    rest += lines * (result.text * 5 div 4) + result.pad
  var side = if result.wide: min(result.h - rest, result.w * 55 div 100) else: min(result.w, result.h - rest)
  if round:
    side = (int(sqrt(float(max(2 * across * across - rest * rest, 0)))) - rest) div 2
    result.w = side
    result.h = side + rest
  let unit = min(side, 512) div (modules + 4)
  if unit >= 2:
    result.code = unit * (modules + 4)
    if result.wide:
      result.text = clamp((result.w - result.code - result.pad) div 12, 8, 44)

proc codeFor(w, h: int; pass = Pass; round = false; ssid = Ssid): (PortalPlan, Image, int) =
  ## The plan for a panel, the code as the screen must show it there, and
  ## its pixels a module.
  let qr = qrEncode(wifiJoinCode(ssid, pass))
  let plan = planPortal(w, h, qr.size, (if pass.len > 0: 3 else: 2), round)
  (plan, (if plan.code > 0: qr.qrImage(plan.code, padding = 2) else: nil), plan.code div (qr.size + 4))

proc findCode(canvas, code: Image; unit: int): seq[(int, int)] =
  ## Where `code` is on the canvas pixel for pixel: unscaled, on whole
  ## pixels, nothing drawn over it.
  for y in 0 .. canvas.height - code.height:
    for x in 0 .. canvas.width - code.width:
      # A finder pattern's corner (dark) just inside the quiet zone (light).
      if not canvas.ink(x + 2 * unit, y + 2 * unit) or canvas.ink(x + 2 * unit - 1, y + 2 * unit - 1):
        continue
      var same = true
      for cy in 0 ..< code.height:
        for cx in 0 ..< code.width:
          let a = canvas.data[canvas.dataIndex(x + cx, y + cy)]
          let b = code.data[code.dataIndex(cx, cy)]
          if a.r != b.r or a.g != b.g or a.b != b.b:
            same = false
            break
        if not same: break
      if same: result.add((x, y))

proc same(a, b: Image): bool =
  a.width == b.width and a.height == b.height and equalMem(addr a.data[0], addr b.data[0], a.width * a.height * 4)

# A system app's files as the image hands them over, or a test's own main
# file in their place: one no engine reads.
var broken = ""
var imageSources: proc (sceneId, keyword: string): JsonNode {.nimcall, raises: [Exception].}
proc testSources(sceneId, keyword: string): JsonNode {.nimcall.} =
  result = imageSources(sceneId, keyword)
  if broken.len > 0 and sceneId == StatusScreenId:
    result["app.tsx"] = %broken
registerSystemApps()
imageSources = systemAppSources
systemAppSources = testSources

var factsForTest: JsonNode
var givenUpMidRender = false
proc testFacts(): JsonNode {.nimcall.} =
  givenUpMidRender = statusAppGivenUp()
  factsForTest

suite "the status screen":
  test "a touch board with no scene opens the frame's settings from a button":
    for (w, h, round) in [(480, 480, false), (466, 466, true), (800, 480, false)]:
      for (touch, page) in [(true, true), (false, true), (true, false)]:
        panel(lcd = true, round = round, page = page)
        status(touch = touch)
        sent.setLen(0)
        let canvas = drawStatus(w, h)
        if touch and page:
          canvas.shot("status_" & $w & "x" & $h & (if round: "_round" else: ""))
        var hits = 0
        for y in countup(0, h - 1, 6):
          for x in countup(0, w - 1, 6):
            if statusScreenTapped(x, y):
              inc hits
              if round: check insideRound(w, h, x, y)
              check sent.len == hits and sent[^1][0] == "sceneSettings" and sent[^1][1] == %*{"page": "frame"}
        check (hits > 20) == (touch and page)
        check sent.len == hits
        # Another picture on the panel: no button there, and nothing of the
        # app stays.
        statusScreenGone()
        check not statusScreenTapped(w div 4, h - h div 8)
        check uiTarget(StatusScreenId, appNode, create = false).isNil
        check systemContextsForTest() == 0

  test "black on white on every panel, nothing against the edge":
    for (w, h, lcd, round) in [(800, 480, false, false), (800, 480, true, false), (480, 800, false, false),
        (1200, 1600, false, false), (1600, 1200, false, false), (400, 300, false, false), (296, 128, false, false),
        (128, 296, false, false), (240, 240, true, false), (200, 200, false, false), (466, 466, true, true),
        (360, 360, true, true)]:
      panel(lcd = lcd, round = round)
      status()
      let canvas = drawStatus(w, h)
      let name = "status_" & $w & "x" & $h & (if round: "_round" else: "") & (if lcd and not round: "_lcd" else: "")
      canvas.shot(name)
      checkpoint(name)
      var inked, outside = 0
      for y in 0 ..< h:
        for x in 0 ..< w:
          if canvas.ink(x, y):
            inc inked
            if x == 0 or y == 0 or x == w - 1 or y == h - 1: inc outside
            # A round panel: inside its circle.
            elif round and not insideRound(w, h, x, y): inc outside
      check inked > 200 and inked < w * h div 4
      check outside == 0
      check canvas.data[0].r == 255 and canvas.data[0].a == 255
      statusScreenGone()

  test "the same facts are the same picture, new facts a new one":
    # No clock and no counter in it: an e-paper frame with nothing to show
    # hashes the same picture at every pass and leaves its panel alone.
    panel()
    status(touch = false)
    let first = drawStatus(800, 480)
    check same(first, drawStatus(800, 480))
    status(touch = false, ip = "10.0.0.5", backendUrl = "http://10.0.0.2:8989", version = "2026.12.6")
    let joined = drawStatus(800, 480)
    joined.shot("status_800x480_backend")
    check not same(first, joined)
    status(touch = false, name = "Kitchen frame by the window", panel = "EPD_13in3e", ip = "192.168.100.123",
      cloudUrl = "https://cloud.frameos.net/", cloudState = "enrolled", connected = true, version = "2026.12.6")
    for (w, h) in [(800, 480), (480, 800), (1200, 1600), (400, 300), (296, 128)]:
      drawStatus(w, h).shot("status_" & $w & "x" & $h & "_cloud")
    status(touch = false, panel = "EPD_7in5_V2", cloudUrl = "https://cloud.frameos.net", cloudState = "error")
    drawStatus(800, 480).shot("status_800x480_cloud_error")
    statusScreenGone()

  test "the frame's name where the firmware pushed none":
    panel()
    setStatusInfo(StatusInfo())
    check statusFacts() == %*{"name": "kitchen"}
    status(touch = true, ip = "10.0.0.5", cloudUrl = "https://c", cloudState = "pending", backendUrl = "http://b",
      connected = true, version = "1")
    check statusFacts() == %*{"name": "frame", "device": "LCD", "ip": "10.0.0.5", "cloudUrl": "https://c",
      "cloudState": "pending", "backendUrl": "http://b", "version": "1", "cloudConnected": true, "touch": true}
    setPortalScreen(Ssid, Pass, "192.168.4.1")
    check statusFacts(){"hotspot"} == %*{"ssid": Ssid, "password": Pass, "ip": "192.168.4.1"}
    clearPortalScreen()
    check not statusFacts().hasKey("hotspot")

suite "the setup hotspot's screen":
  test "the code on every panel, pixel for pixel, on the right background":
    for (w, h) in [(800, 480), (480, 800), (1200, 1600), (1600, 1200), (480, 480), (720, 720),
                   (400, 300), (296, 128), (250, 122), (122, 250), (200, 200)]:
      for dark in [false, true]:
        panel(lcd = dark)
        let canvas = drawPortal(w, h)
        canvas.shot("portal_" & $w & "x" & $h & (if dark: "_lcd" else: "_epaper"))
        let (plan, code, unit) = codeFor(w, h)
        checkpoint($w & "x" & $h & (if dark: " dark" else: " light") & " " & $plan)
        # A phone reads it: three pixels a module or more.
        check unit >= 3
        check not code.isNil and code.width == plan.code
        check plan.code <= 512
        let found = canvas.findCode(code, unit)
        check found.len == 1
        if found.len != 1: continue
        let (x, y) = found[0]
        # White on e-paper, black on an LCD, and nothing against the edge:
        # what did not fit would be cut there.
        var atEdge = 0
        for ex in 0 ..< w:
          for ey in [0, h - 1]:
            if canvas.ink(ex, ey) != dark: inc atEdge
        for ey in 0 ..< h:
          for ex in [0, w - 1]:
            if canvas.ink(ex, ey) != dark: inc atEdge
        check atEdge == 0
        # Beside its words on a wide panel, over them on a tall one.
        check plan.wide == (w * 20 >= h * 23)
        if plan.wide: check x + code.width div 2 < w div 2
        else: check y + code.height div 2 < h * 6 div 10 and abs(2 * x + code.width - w) <= 1
        # A header where the panel has the room.
        check (plan.mark > 0) == (min(w, h) >= 240)

  test "a round panel keeps everything inside its circle":
    for side in [466, 480, 720]:
      for dark in [false, true]:
        panel(lcd = dark, round = true)
        let canvas = drawPortal(side, side)
        canvas.shot("portal_round_" & $side & (if dark: "_lcd" else: "_epaper"))
        let (_, code, unit) = codeFor(side, side, round = true)
        check unit >= 3
        check canvas.findCode(code, unit).len == 1
        # Every pixel that is not the background lies inside the circle,
        # clear of the bezel (RoundInset, less a pixel of antialiasing).
        var outside = 0
        for y in 0 ..< side:
          for x in 0 ..< side:
            if not insideRound(side, side, x, y, RoundInset - 2) and canvas.ink(x, y) != dark:
              inc outside
        check outside == 0

  test "glass with rounded corners keeps the screens clear of them":
    # The CrowPanel 2.01" watch (66 px corners on 240x296) and the
    # ESP-Mosaico (76 px on 480x480): no ink where the glass is cut away.
    for (w, h, radius) in [(240, 296, 66), (480, 480, 76)]:
      panel(lcd = true)
      boardPanelCorners = radius
      # The panel's whole canvas, as on the board: the corners are its glass's.
      frameConfig.width = w
      frameConfig.height = h
      status(ip = "192.168.1.20", version = "2026.12.7")
      for portal in [false, true]:
        let canvas = if portal: drawPortal(w, h) else: drawStatus(w, h)
        let name = (if portal: "portal_" else: "status_") & $w & "x" & $h & "_corners"
        canvas.shot(name)
        checkpoint(name)
        var cut = 0
        for y in 0 ..< h:
          for x in 0 ..< w:
            # The status screen is black on white; the hotspot's, on an LCD,
            # white on black.
            let drawn = if portal: not canvas.ink(x, y) else: canvas.ink(x, y)
            if drawn and min(x, w - 1 - x) < cornerCut(radius, min(y, h - 1 - y)):
              inc cut
        check cut == 0
        if not portal: statusScreenGone()
      boardPanelCorners = 0
    frameConfig.width = 800
    frameConfig.height = 480

  test "a panel too small for a code gets the facts as text":
    let (plan, code, _) = codeFor(72, 40)
    check plan.code == 0 and code.isNil
    panel()
    let canvas = drawPortal(72, 40)
    canvas.shot("portal_72x40_epaper")
    var inked = 0
    for y in 0 ..< 40:
      for x in 0 ..< 72:
        if canvas.ink(x, y): inc inked
    check inked > 40

  test "an open hotspot, and a name and a password the code has to escape":
    panel()
    for (ssid, pass) in [(Ssid, ""), ("a,b;c", "p:q\"r\\s"), ("FrameOS-23D0", "kq7v;x2m")]:
      let canvas = drawPortal(800, 480, pass = pass, ssid = ssid)
      let (plan, code, unit) = codeFor(800, 480, pass = pass, ssid = ssid)
      check plan.code > 0
      check canvas.findCode(code, unit).len == 1

  test "nothing of it stays: no layout, no interpreter, no button, no log line of the passphrase":
    panel(lcd = true)
    status()
    lines.setLen(0)
    discard drawPortal(480, 480)
    check uiTarget(StatusScreenId, appNode, create = false).isNil
    check systemContextsForTest() == 0
    check not statusScreenTapped(240, 240)
    for line in lines: check Pass notin $line
    # And the status screen after it is the status screen.
    check not statusFacts().hasKey("hotspot")
    let canvas = drawStatus(480, 480)
    let (_, code, unit) = codeFor(480, 480)
    check canvas.findCode(code, unit).len == 0
    statusScreenGone()

suite "the status screen's own tests":
  test "its words, state by state (statusScreen/app.test.tsx)":
    let sources = %*{
      "config.json": readFile(AppFolder / "config.json"),
      "app.tsx": readFile(AppFolder / "app.tsx"),
      "app.test.tsx": readFile(AppFolder / "app.test.tsx"),
    }
    let report = runAllJsAppTests(sources, frameConfig)
    if not report{"ok"}.getBool(false): echo report.pretty
    check report{"ok"}.getBool(false)
    check report{"files"}.len == 1
    check report{"files"}[0]{"counts", "passed"}.getInt() >= 13
    check report{"files"}[0]{"counts", "failed"}.getInt() == 0

suite "when the app cannot draw the status screen":
  # The firmware then draws its lines of text (fos_client.c show_plain_status,
  # fos_status_screen.c): what it needs of the runtime is that the render
  # fails, and goes on failing without trying, until a scene has shown.

  proc fails(w = 480, h = 480): bool =
    try:
      discard renderStatusInto(newImage(w, h))
    except ValueError:
      result = true

  test "an app that throws":
    panel()
    status()
    discard drawStatus(480, 480)
    frameStatus = testFacts
    # A network name that is no text: its join code cannot be written.
    factsForTest = %*{"hotspot": {"ssid": 5}}
    lines.setLen(0)
    check fails()
    check problems().len >= 1
    check systemContextsForTest() == 0
    check uiTarget(StatusScreenId, appNode, create = false).isNil
    # From then on without trying, whatever the facts.
    frameStatus = statusFacts
    lines.setLen(0)
    check fails()
    check fails()
    check lines.len == 0 and systemContextsForTest() == 0
    check not statusScreenTapped(100, 400)
    # A scene showed: the next time there is none, the app is tried again.
    statusScreenGone()
    discard drawStatus(480, 480)
    statusScreenGone()

  test "a main file the engine refuses":
    panel()
    status()
    for text in ["export function get(app, context) { return <div> }", "\x43\x00\x00not bytecode", "export const x = 1"]:
      broken = text
      lines.setLen(0)
      check fails()
      check problems().len >= 1
      check fails()
      check systemContextsForTest() == 0
      statusScreenGone()
    broken = ""
    discard drawStatus(480, 480)
    statusScreenGone()

  test "the hotspot's screen fails the same way, and the next status screen is tried afresh":
    panel(lcd = true)
    status()
    broken = "export function get() { throw new Error('no') }"
    setPortalScreen(Ssid, Pass, "192.168.4.1")
    check fails()
    clearPortalScreen()
    broken = ""
    discard drawStatus(480, 480)
    statusScreenGone()

  test "a render that never came back is a failed one":
    # An out-of-memory abort leaves the render where it was (the ESP32's
    # allocator jumps out of it): the app is held to have failed from before
    # it starts until it has drawn.
    panel()
    status()
    check not statusAppGivenUp()
    frameStatus = testFacts
    factsForTest = %*{"name": "kitchen"}
    givenUpMidRender = false
    discard drawStatus(480, 480)
    check givenUpMidRender
    check not statusAppGivenUp()
    frameStatus = statusFacts
    statusScreenGone()

suite "what the status screen needs":
  test "of the system runtime's heap: less than the scene switcher":
    # The ESP32's arena is 256 KB (FOS_SYSTEM_HEAP_BYTES) and the switcher
    # with four scenes fits it with 35 KB to spare (docs/system-apps.md "What
    # it costs"); most of either is the context and its two preludes. A host's
    # bytes are a 64-bit build's, so they are held to each other.
    panel(lcd = true)
    status()
    check systemContextsForTest() == 0
    let idle = systemJsBytesForTest()
    discard drawStatus(800, 480)
    let shown = systemJsBytesForTest()
    statusScreenGone()
    setPortalScreen(Ssid, Pass, "192.168.4.1")
    discard renderStatusInto(newImage(800, 480))
    let hotspot = systemJsBytesForTest()
    clearPortalScreen()
    # What an interpreter leaves when it goes is the runtime's own.
    check systemJsBytesForTest() <= idle + 16 * 1024

    sceneSwitcherListing = proc (): seq[SwitcherEntry] {.nimcall, gcsafe.} =
      for name in ["Weather", "Kitchen clock", "Family photos", "Calendar"]:
        result.add SwitcherEntry(id: name, name: name)
    let exported = systemSceneExport(SceneSwitcherId)
    let scene = exported.init(SceneSwitcherId.SceneId, frameConfig, logger, %*{})
    runEvent(scene, ExecutionContext(scene: scene, event: "open", payload: %*{"sceneId": SceneSwitcherId},
      loopIndex: 0, loopKey: ".", nextSleep: -1))
    discard exported.render(scene, ExecutionContext(scene: scene, event: "render", payload: %*{},
      image: newImage(800, 480), hasImage: true, loopIndex: 0, loopKey: ".", nextSleep: -1))
    let switcher = systemJsBytesForTest()
    forgetSceneGraph(InterpretedFrameScene(scene))
    echo "    system runtime: ", idle, " B idle, ", shown, " B with the status screen, ", hotspot,
      " B with the hotspot's, ", switcher, " B with the scene switcher"
    check shown < switcher and hotspot < switcher
