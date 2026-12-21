## The scene switcher (docs/scene-switcher.md), a system app
## (system/apps/sceneSwitcher/app.tsx): the grid it lays out, the keys that
## walk it, the taps that pick a scene, and what it hands the dispatcher, run
## as every host runs it. FRAMEOS_SWITCHER_PREVIEWS=<dir> also writes the
## pictures.

import std/[algorithm, json, math, options, os, sequtils, strutils, times, unicode]
import pixie
import frameos/channels
import frameos/types
import frameos/events_gen
import frameos/interpreter
import frameos/scene_listing
import frameos/frame_settings_hooks
import frameos/panel_shape
import frameos/ui/events
import frameos/ui/layout
import frameos/utils/dither
import frameos/js_runtime/runtime
from frameos/js_runtime/app_runtime import DynamicJsApp, windowSceneListing
import system/apps
from system/builtInUi import takesNoTaps
import frameos/utils/asset_colors
import frameos/scene_store_hooks
from frameos/layout_choice import savedLayoutState, saveLayoutState

var listed: seq[SwitcherEntry]
proc testListing(): seq[SwitcherEntry] {.nimcall, gcsafe.} =
  {.cast(gcsafe).}:
    listed
sceneSwitcherListing = testListing

proc entries(count: int): seq[SwitcherEntry] =
  const names = ["Weather", "Kitchen clock", "Family photos", "Calendar", "Bus departures",
    "Plants", "Quote of the day", "Night sky", "Solar output", "Air quality", "Recipes",
    "Birds in the garden", "Chores", "Football", "News", "Moon phase", "Tides", "Stocks",
    "Countdown", "Guestbook"]
  for i in 0 ..< count:
    result.add SwitcherEntry(id: "scene-" & $(i + 1), name: names[i mod names.len])

var sent: seq[(string, JsonNode)] ## what it asked of the dispatcher, renders aside
var renders: int ## the renders it asked for (one drain makes them one)
localEventSink = proc (scene: Option[SceneId], event: string, payload: JsonNode, origin: EventOrigin) {.gcsafe.} =
  {.cast(gcsafe).}:
    doAssert origin == eoScene, "the switcher speaks as a scene"
    if event == evRender: inc renders
    else: sent.add((event, payload))

proc config(width, height: int, device = "pimoroni.hyperpixel4sq_touch", rotate = 0): FrameConfig =
  FrameConfig(name: "switcher", mode: "rpios", width: width, height: height, device: device, rotate: rotate,
    scalingMode: "cover", settings: %*{}, saveAssets: %*false,
    assetsPath: getTempDir() / "frameos-switcher-test")

var problems: seq[string]
var logger = Logger(enabled: true)
logger.log = proc(payload: JsonNode) =
  let event = payload{"event"}.getStr()
  if "error" in event.toLowerAscii or payload{"level"}.getStr() == "error":
    problems.add($payload)
logger.enable = proc() = logger.enabled = true
logger.disable = proc() = logger.enabled = false

let appNode = mapSourceNodeId("app").int
proc target(): UiTarget = uiTarget(SceneSwitcherId, appNode)

var current: FrameScene
var lastSleep: float

proc send(scene: FrameScene, event: string, payload: JsonNode) =
  runEvent(scene, ExecutionContext(scene: scene, event: event, payload: payload, loopIndex: 0, loopKey: ".",
    nextSleep: -1))

var lcdBoard = false
  ## The next switcher is on an ESP32 with an LCD: the board says its panel's
  ## format at init (panel_shape.boardPanelFormat), as embedded_main does.

proc newSwitcher(frameConfig: FrameConfig, opener = "", home = false, keepUi = false): FrameScene =
  ## The switcher as a host opens it: its export's init, the dispatcher's
  ## `setCurrentScene` with what it was opened from, then "open". One at a
  ## time, as on a frame: the one before goes. `keepUi`: what a frame keeps
  ## of the one before (its last layout, forgetUiTarget's `keepLayout`), else
  ## nothing of it.
  if not current.isNil:
    if keepUi:
      # As single_scene_host's cleanupScene lets it go.
      forgetSceneGraph(InterpretedFrameScene(current))
    else:
      cleanupSceneJs(InterpretedFrameScene(current))
      forgetUiTarget(SceneSwitcherId, appNode)
  logger.frameConfig = frameConfig
  boardPanelFormat = if lcdBoard: PanelFormatRgb565 else: 0
  result = systemSceneExport(SceneSwitcherId).init(SceneSwitcherId.SceneId, frameConfig, logger, %*{})
  current = result
  let state = newJObject()
  if opener.len > 0: state["from"] = %opener
  if home: state["home"] = %true
  if state.len > 0:
    result.send("setCurrentScene", %*{"sceneId": SceneSwitcherId, "state": state})
  result.send("open", %*{"sceneId": SceneSwitcherId})

proc draw(scene: FrameScene, image: Image): Image =
  let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, image: image, hasImage: true,
    loopIndex: 0, loopKey: ".", nextSleep: -1)
  result = render(scene, context)
  lastSleep = context.nextSleep
  doAssert problems.len == 0, $problems

proc highlightedId(scene: FrameScene): string = scene.state{"highlight"}.getStr()
proc query(scene: FrameScene): string = scene.state{"query"}.getStr()

let previews = getEnv("FRAMEOS_SWITCHER_PREVIEWS")

proc oneBit(image: Image): Image =
  ## What a black-and-white panel shows: Floyd-Steinberg to two levels.
  var gray = newSeq[float](image.width * image.height)
  toGrayscaleFloat(image, gray)
  floydSteinberg(gray, image.width, image.height)
  result = newImage(image.width, image.height)
  for y in 0 ..< image.height:
    for x in 0 ..< image.width:
      let v = if gray[y * image.width + x] >= 0.5: 255'u8 else: 0'u8
      result.unsafe[x, y] = rgbx(v, v, v, 255)

proc preview(name: string, image: Image) =
  if previews.len > 0:
    createDir(previews)
    image.writeFile(previews / name & ".png")

# ------------------------------------------------------------ the reference
#
# What the app lays out, written again here: the numbers pin its arithmetic
# (a folder's icon view, docs/scene-switcher.md "The tiles").

type Grid = object
  cols, rows, tileW, tileH, gap, x0, y0, pad, headerH, headingH, icon, text, inner: int
  listX, listY, listW, listH, cx, cy, radius, side: int
  round, beside: bool

proc permille(v, p: int): int = (v * p + 500) div 1000

proc switcherGrid(width, height: int, round = false, unit = 0): Grid =
  let unit = min(if unit > 0: unit else: min(width, height), 480)
  let cu = min(unit, 400)
  result.pad = clamp(permille(unit, 35), 4, 24)
  result.gap = clamp(permille(cu, 10), 2, 8)
  result.headerH = clamp(permille(unit, 110), 18, 64)
  result.headingH = clamp(permille(cu, 55), 14, 36)
  result.x0 = result.pad
  result.y0 = result.headerH + clamp(permille(unit, 25), 3, 16)
  result.listY = result.headerH
  result.listW = width
  result.listH = max(height - result.headerH, 1)
  var gw = max(width - 2 * result.pad, 1)
  var gh = max(height - result.y0, 1)
  if round:
    result.round = true
    result.cx = width div 2
    result.cy = height div 2
    result.radius = max(min(width, height) div 2 - RoundInset, 8)
    result.side = max(int(floor(result.radius.float * sqrt(2.0))) - 4, 8)
    result.x0 = result.cx - result.side div 2
    result.y0 = result.cy - result.side div 2
    result.listX = result.x0
    result.listY = result.y0
    result.listW = result.side
    result.listH = result.side
    gw = result.side
    gh = result.side
  result.text = clamp(permille(cu, 30), 10, 24)
  result.inner = clamp(permille(cu, 10), 2, 8)
  result.icon = clamp(permille(cu, 100), 20, 64)
  result.tileW = min(clamp(permille(cu, 210), 56, 120), gw)
  result.tileH = 5 * result.inner + result.icon + 2 * (result.text * 5 div 4)
  if not round and width * 4 > height * 5:
    result.beside = true
    result.icon = clamp(permille(cu, 75), 18, 40)
    result.tileH = max(result.icon + 2 * result.inner, 2 * (result.text * 5 div 4)) + 2 * result.inner
    let least = min(clamp(permille(cu, 350), 104, 180), gw)
    let across = clamp((gw + result.gap) div (least + result.gap), 1, 32)
    result.tileW = (gw + result.gap) div across - result.gap
  result.cols = clamp((gw + result.gap) div (result.tileW + result.gap), 1, 32)
  result.rows = max((gh + result.gap) div (result.tileH + result.gap), 1)
  if round:
    result.x0 += max(result.side - (result.cols * (result.tileW + result.gap) - result.gap), 0) div 2

proc groupName(category: string): string =
  result = category.strip()
  if result.toLowerAscii == "other": result = ""

proc grouped(entries: seq[SwitcherEntry]): seq[SwitcherEntry] =
  ## The order the desktops' `grouped` gives (System first, the categories by
  ## name with case aside, Other last), each one's category its group's.
  var names: seq[string]
  for entry in entries:
    let name = groupName(entry.category)
    if name.len > 0 and name notin names: names.add name
  if names.len == 0: return entries
  names.sort(proc (a, b: string): int =
    let (x, y) = (unicode.toLower(a), unicode.toLower(b))
    if (x == "system") != (y == "system"): (if x == "system": -1 else: 1)
    elif x != y: cmp(x, y)
    else: cmp(a, b))
  for name in names:
    for entry in entries:
      if groupName(entry.category) == name:
        var e = entry
        e.category = name
        result.add e
  for entry in entries:
    if groupName(entry.category).len == 0:
      var e = entry
      e.category = ""
      result.add e

proc spots(order: seq[SwitcherEntry], grid: Grid): seq[(int, int)] =
  ## Every cell's [col, top] in the list, as the app places them.
  let headed = order.len > 0 and order[0].category.len > 0
  var col = 0
  var top = grid.y0 - grid.listY + (if headed: grid.headingH else: 0)
  for i in 0 ..< order.len:
    if i > 0:
      if headed and order[i].category != order[i - 1].category:
        col = 0
        top += grid.tileH + grid.gap + grid.headingH
      elif col + 1 >= grid.cols:
        col = 0
        top += grid.tileH + grid.gap
      else:
        inc col
    result.add (col, top)

proc order(): seq[SwitcherEntry] = grouped(listed)

proc highlighted(scene: FrameScene): int =
  ## The highlighted tile's index in the order shown, the count for the gear.
  let id = scene.highlightedId
  if id == "\1": return order().len
  for i, e in order():
    if e.id == id: return i
  -1

# --------------------------------------------------------------- the regions

proc listRegion(): UiRegion =
  ## The list's region: the box that scrolls (none while it all fits).
  for r in target().regions:
    if r.scrollY > 0:
      return r

proc listScroll(): float32 =
  let r = listRegion()
  if r.scrollY > 0: target().input.scrolled(r.key)[1] else: 0

proc tiles(): seq[UiRegion] =
  ## The tiles the list shows: regions that take a tap, under the header.
  for r in target().regions:
    if r.handlers[ueClick] > 0 and r.field == 0 and r.w > 40 and r.h > 40:
      result.add r

proc tileRegion(index: int, grid: Grid, entries = order()): int =
  ## The index of the region of the tile at `index`, where the list shows it
  ## (scrolled), -1 when it shows none of it.
  result = -1
  let (col, top) = spots(entries, grid)[index]
  let x = float32(grid.x0 + col * (grid.tileW + grid.gap))
  let y = float32(grid.listY + top) - listScroll()
  for i, r in target().regions:
    if r.handlers[ueClick] > 0 and abs(r.x - x) < 0.6 and abs(r.y - y) < 0.6 and
        abs(r.w - grid.tileW.float32) < 0.6:
      return i

proc shownWhole(index: int, grid: Grid): bool =
  let i = tileRegion(index, grid)
  if i >= 0:
    let r = target().regions[i]
    result = r.visible[1] == r.y and r.visible[3] == r.y + r.h

proc touchAt(x, y: float): JsonNode =
  %*{"x": x, "y": y, "pointerId": 1, "pointerType": "touch"}

proc tapRegion(scene: FrameScene, r: UiRegion, scale = 1.0) =
  scene.send("tap", touchAt((r.x + r.w / 2) * scale, (r.y + r.h / 2) * scale))

proc drag(scene: FrameScene, x, fromY, toY: float) =
  ## A finger down at (x, fromY), moved to (x, toY) in steps, and lifted.
  scene.send("pointerDown", touchAt(x, fromY))
  for i in 1 .. 8:
    scene.send("pointerMove", touchAt(x, fromY + (toY - fromY) * i.float / 8))
  scene.send("pointerUp", touchAt(x, toY))

proc closeAt(scene: FrameScene, width: int, grid: Grid): bool =
  ## Close, somewhere in the header's right end.
  for cx in countdown(width - grid.pad - 2, width - 200, 4):
    sent.setLen(0)
    scene.send("tap", %*{"x": cx, "y": grid.headerH div 2, "pointerId": 1, "pointerType": "touch"})
    if sent.len > 0 and sent[0][0] == evSceneSwitcher:
      return true

# ------------------------------------------------------------------- tests

lcdBoard = false
block it_is_a_system_app:
  listed = entries(3)
  let scene = newSwitcher(config(800, 480, "framebuffer"), opener = "scene-2")
  discard scene.draw(newImage(800, 480))
  doAssert scene.systemApp and InterpretedFrameScene(scene).jsKind == sjSystem
  doAssert systemContextsForTest() == 1
  # One app (scene.json's `app`, docs/scene-apps.md): the scene stands on it
  # alone, no graph and so no graph interpreter beside it.
  doAssert InterpretedFrameScene(scene).appNode == appNode.NodeId
  let own = InterpretedFrameScene(scene).app
  doAssert own of DynamicJsApp and DynamicJsApp(own).runtime.graph.isNil
  doAssert isBuiltInScene(SceneSwitcherId) and not isBuiltInScene("system/index")
  doAssert systemSceneExport(SceneSwitcherId).name == "Scene switcher"

lcdBoard = false
block it_opens_on_the_scene_it_was_opened_from:
  listed = entries(6)
  let scene = newSwitcher(config(720, 720), opener = "scene-4")
  doAssert scene.state{"from"}.getStr() == "scene-4"
  doAssert scene.highlightedId == "scene-4"
  # Opened from nowhere it knows (a raw setCurrentScene, a scene gone since): the first.
  let fresh = newSwitcher(config(720, 720), opener = "elsewhere")
  doAssert fresh.highlightedId == "scene-1"
  doAssert fresh.state{"from"}.getStr() == "", "a scene not on the list is forgotten: Close goes to the first"
  # Left, and opened again by name (a setCurrentScene to it, no state): it
  # knows no scene it came from, whatever it was opened from before.
  let again = newSwitcher(config(720, 720), opener = "scene-4")
  again.send("close", %*{})
  again.send("open", %*{})
  doAssert again.highlightedId == "scene-1" and again.state{"from"}.getStr() == "", $again.state

lcdBoard = false
block the_keys_walk_the_tiles_and_every_press_counts:
  listed = entries(6)
  sent.setLen(0)
  let scene = newSwitcher(config(800, 480, "waveshare.EPD_7in5_V2"), opener = "scene-2")
  scene.send("button", %*{"label": "RIGHT", "role": "next", "action": "press"})
  doAssert scene.highlightedId == "scene-3"
  scene.send("button", %*{"label": "RIGHT", "role": "next", "action": "doublePress"})
  doAssert scene.highlightedId == "scene-5"
  scene.send("button", %*{"label": "RIGHT", "role": "next", "action": "press"})
  scene.send("button", %*{"label": "RIGHT", "role": "next", "action": "press"})
  doAssert scene.highlightedId == "scene-1", "wraps around: " & scene.highlightedId
  scene.send("button", %*{"label": "LEFT", "role": "prev", "action": "press"})
  doAssert scene.highlightedId == "scene-6"
  # An arrow held, where the frame's map leaves it free (the XTEINK X4 Pro's
  # page keys), is a screenful: these six are one, to its ends.
  scene.send("button", %*{"label": "LEFT", "role": "prev", "action": "longPress"})
  doAssert scene.highlightedId == "scene-1", scene.highlightedId
  scene.send("button", %*{"label": "RIGHT", "role": "next", "action": "longPress"})
  doAssert scene.highlightedId == "scene-6", scene.highlightedId
  doAssert sent.len == 0, $sent
  scene.send("button", %*{"label": "REFRESH", "role": "refresh", "action": "press"})
  doAssert sent.len == 1 and sent[0][0] == evSetCurrentScene and sent[0][1]["sceneId"].getStr() == "scene-6", $sent
  scene.send("button", %*{"label": "D", "role": "back", "action": "press"})
  doAssert sent.len == 2 and sent[1][0] == evSceneSwitcher, "back is the dispatcher's toggle: " & $sent
  scene.send("button", %*{"label": "UP", "role": "up", "action": "press"})
  doAssert scene.highlightedId == "scene-5"
  let cols = switcherGrid(800, 480).cols
  scene.send("keyDown", %*{"code": "ArrowDown", "key": "ArrowDown"})
  let below = if 4 + cols < 6: "scene-" & $(5 + cols) elif 4 div cols < 5 div cols: "scene-6" else: "scene-1"
  doAssert scene.highlightedId == below, scene.highlightedId
  sent.setLen(0)
  scene.send("keyDown", %*{"code": "Enter", "key": "Enter"})
  doAssert sent.len == 1 and sent[0][0] == evSetCurrentScene, $sent
  # Tab walks the tiles one by one, as the buttons do.
  let at = scene.highlightedId
  scene.send("keyDown", %*{"code": "Tab", "key": "Tab"})
  scene.send("keyDown", %*{"code": "Tab", "key": "Tab", "shift": true})
  doAssert scene.highlightedId == at, scene.highlightedId
  scene.send("keyDown", %*{"code": "Tab", "key": "Tab", "shift": true})
  doAssert scene.highlightedId != at

lcdBoard = false
block a_tap_shows_the_scene_under_the_finger:
  listed = entries(5)
  sent.setLen(0)
  let scene = newSwitcher(config(800, 480, "framebuffer"), opener = "scene-1")
  let image = scene.draw(newImage(800, 480))
  doAssert lastSleep > 1 and lastSleep <= 60, $lastSleep
  preview("switcher-800x480-lcd", image)
  let grid = switcherGrid(800, 480)
  let x = grid.x0 + (grid.tileW + grid.gap) * 2 + grid.tileW div 2
  let y = grid.y0 + grid.tileH div 2
  let at = touchAt(x.float, y.float)
  renders = 0
  scene.send("pointerDown", at)
  doAssert renders == 1 and sent.len == 0, "a press shows on an LCD: " & $sent
  scene.send("pointerUp", at)
  sent.setLen(0)
  scene.send("tap", at)
  doAssert sent.len >= 1 and sent[0][0] == evSetCurrentScene and sent[0][1]["sceneId"].getStr() == "scene-3", $sent
  discard scene.draw(newImage(800, 480))
  doAssert scene.closeAt(800, grid), "Close is in the header"
  # A tap between the tiles is nothing.
  sent.setLen(0)
  scene.send("tap", touchAt(float(grid.x0 + grid.tileW + grid.gap div 2), y.float))
  doAssert sent.len == 0, $sent

lcdBoard = false
block e_paper_takes_the_tap_and_shows_no_press:
  listed = entries(6)
  sent.setLen(0)
  let scene = newSwitcher(config(800, 480, "waveshare.EPD_7in5_V2"), opener = "scene-2")
  scene.send("button", %*{"label": "RIGHT", "role": "next", "action": "press"})
  let image = scene.draw(newImage(800, 480))
  doAssert lastSleep > 60, "e-paper waits longer before it goes back: " & $lastSleep
  preview("switcher-800x480-eink-bw", oneBit(image))
  # The highlighted cell is inverted: its corner is ink, a plain cell's paper.
  let grid = switcherGrid(800, 480)
  let lit = image[grid.x0 + (grid.tileW + grid.gap) * 2 + 3, grid.y0 + grid.tileH - 3]
  let plain = image[grid.x0 + 3, grid.y0 + grid.tileH - 3]
  doAssert lit.r < 40 and plain.r > 215, $lit & " " & $plain
  let at = touchAt(float(grid.x0 + grid.tileW div 2), float(grid.y0 + grid.tileH div 2))
  renders = 0
  scene.send("pointerDown", at)
  doAssert sent.len == 0 and renders == 0, "no render for a finger going down on e-paper: " & $sent
  scene.send("tap", at)
  doAssert sent.len == 1 and sent[0][1]["sceneId"].getStr() == "scene-1", $sent

lcdBoard = false
block more_scenes_than_fit_scroll_under_a_finger:
  listed = entries(40)
  sent.setLen(0)
  lcdBoard = true
  let scene = newSwitcher(config(480, 480, "embedded"), opener = "scene-1")
  let grid = switcherGrid(480, 480)
  preview("switcher-480x480-lcd", scene.draw(newImage565(480, 480)))
  let list = listRegion()
  doAssert list.scrollY > 0, "40 scenes are more than fit: " & $list
  doAssert listScroll() == 0
  let below = grid.cols * grid.rows
  doAssert not shownWhole(below, grid)
  renders = 0
  scene.drag(240, 470, 60)
  doAssert listScroll() == list.scrollY, "dragged as far as it goes: " & $listScroll() & " " & $list
  doAssert renders > 0, "an LCD shows the list follow the finger"
  doAssert sent.len == 0, "a drag picks nothing: " & $sent
  preview("switcher-480x480-lcd-scrolled", scene.draw(newImage565(480, 480)))
  doAssert shownWhole(below, grid), "the next row in sight"
  sent.setLen(0)
  scene.tapRegion(target().regions[tileRegion(below, grid)])
  doAssert sent.len == 1 and sent[0][0] == evSetCurrentScene and
    sent[0][1]["sceneId"].getStr() == "scene-" & $(below + 1), $sent
  sent.setLen(0)
  scene.send("tap", touchAt(float(grid.x0 + grid.tileW div 2), float(grid.y0 + grid.tileH div 2)))
  doAssert sent.len == 1 and sent[0][1]["sceneId"].getStr() != "scene-1", $sent
  # A swipe across it is the list's, never a scene or a page.
  sent.setLen(0)
  scene.send("swipe", %*{"direction": "left", "x": 100, "y": 200, "startX": 300, "startY": 200,
    "pointerId": 1, "pointerType": "touch"})
  doAssert sent.len == 0, $sent

lcdBoard = false
block the_wheel_scrolls_the_list:
  listed = entries(60)
  sent.setLen(0)
  let scene = newSwitcher(config(800, 480, "framebuffer"), opener = "scene-1")
  discard scene.draw(newImage(800, 480))
  renders = 0
  scene.send("wheel", %*{"x": 400, "y": 300, "deltaX": 0, "deltaY": 1, "pointerType": "mouse"})
  doAssert listScroll() == 72, "a notch: " & $listScroll()
  doAssert renders == 1 and sent.len == 0, $sent
  scene.send("wheel", %*{"x": 400, "y": 300, "deltaX": 0, "deltaY": -3, "pointerType": "mouse"})
  doAssert listScroll() == 0

lcdBoard = false
block the_keys_scroll_the_list_to_the_highlight:
  listed = entries(50)
  sent.setLen(0)
  let grid = switcherGrid(800, 480)
  let scene = newSwitcher(config(800, 480, "waveshare.EPD_7in5_V2"), opener = "scene-1")
  discard scene.draw(newImage(800, 480))
  var scrolled = false
  for i in 1 ..< 50:
    scene.send("button", %*{"label": "RIGHT", "role": "next", "action": "press"})
    doAssert scene.highlighted() == i
    discard scene.draw(newImage(800, 480))
    doAssert shownWhole(i, grid), "tile " & $i & " in sight at " & $listScroll()
    if listScroll() > 0: scrolled = true
  doAssert scrolled
  preview("switcher-800x480-eink-scrolled", oneBit(scene.draw(newImage(800, 480))))
  scene.send("button", %*{"label": "RIGHT", "role": "next", "action": "press"})
  discard scene.draw(newImage(800, 480))
  doAssert scene.highlighted() == 0 and listScroll() == 0, "around to the first, at the top: " & $listScroll()
  scene.send("button", %*{"label": "LEFT", "role": "prev", "action": "press"})
  discard scene.draw(newImage(800, 480))
  doAssert scene.highlighted() == 49 and shownWhole(49, grid), "back to the last, at the bottom"
  # Opened again, the list starts at its top and scrolls to the scene it was
  # opened from.
  let again = newSwitcher(config(800, 480, "waveshare.EPD_7in5_V2"), opener = "scene-2")
  discard again.draw(newImage(800, 480))
  doAssert listScroll() == 0
  let deep = newSwitcher(config(800, 480, "waveshare.EPD_7in5_V2"), opener = "scene-48")
  discard deep.draw(newImage(800, 480))
  doAssert listScroll() > 0 and shownWhole(47, grid), $listScroll()
  for (event, _) in sent:
    doAssert event != evSetCurrentScene and event != evSceneSwitcher, event

lcdBoard = false
block opened_again_where_it_was_asked_to_be:
  # A system app's last layout outlives its scene, so the next opening sets no
  # text in type again; where its list was scrolled does not. Opened again from
  # the same scene, the app asks for the place it asked for last time, and the
  # list goes there, as at the first opening. On the reTerminal Sticky it stayed
  # at the top under tiles built further down: an empty list until a finger
  # scrolled it (2026-12-20).
  listed = entries(50)
  let grid = switcherGrid(800, 480)
  let first = newSwitcher(config(800, 480, "waveshare.EPD_7in5_V2"), opener = "scene-48")
  discard first.draw(newImage(800, 480))
  let asked = listScroll()
  doAssert asked > 0 and shownWhole(47, grid), $asked
  let again = newSwitcher(config(800, 480, "waveshare.EPD_7in5_V2"), opener = "scene-48", keepUi = true)
  discard again.draw(newImage(800, 480))
  doAssert listScroll() == asked and shownWhole(47, grid), "opened again: " & $listScroll() & ", asked " & $asked

lcdBoard = false
block a_finger_and_then_the_keys:
  # Scrolled by a finger, then walked by the keys back to a tile the list had
  # scrolled to before: the list goes there again.
  listed = entries(60)
  let grid = switcherGrid(800, 480)
  let scene = newSwitcher(config(800, 480, "framebuffer"), opener = "scene-1")
  discard scene.draw(newImage(800, 480))
  scene.send("button", %*{"label": "LEFT", "role": "prev", "action": "press"})
  discard scene.draw(newImage(800, 480))
  doAssert shownWhole(59, grid)
  let bottom = listScroll()
  scene.drag(400, 100, 460)
  discard scene.draw(newImage(800, 480))
  doAssert listScroll() < bottom
  scene.send("button", %*{"label": "RIGHT", "role": "next", "action": "press"})
  scene.send("button", %*{"label": "LEFT", "role": "prev", "action": "press"})
  discard scene.draw(newImage(800, 480))
  doAssert scene.highlighted() == 59 and shownWhole(59, grid), $listScroll() & " " & $bottom

lcdBoard = false
block it_opens_scrolled_to_the_scene_showing_in_a_layouts_hole:
  listed = entries(40)
  sent.setLen(0)
  let scene = newSwitcher(config(800, 480, "waveshare.EPD_7in5_V2"), opener = "scene-30")
  discard scene.draw(newImage(800, 300))
  let grid = switcherGrid(800, 300, unit = 480)
  doAssert listScroll() > 0 and shownWhole(29, grid), "the scene showing in sight at " & $listScroll()
  let list = listRegion()
  let tile = target().regions[tileRegion(29, grid)]
  doAssert abs((tile.y + tile.h / 2) - (list.y + list.h / 2)) <= tile.h,
    "in the middle of the list: " & $tile & " " & $list
  preview("switcher-800x300-eink-opened", oneBit(scene.draw(newImage(800, 300))))
  let held = listScroll()
  discard scene.draw(newImage(800, 300))
  doAssert listScroll() == held
  let near = newSwitcher(config(800, 480, "waveshare.EPD_7in5_V2"), opener = "scene-3")
  discard near.draw(newImage(800, 300))
  doAssert listScroll() == 0 and shownWhole(2, grid)

lcdBoard = false
block forward_and_back_move_a_screenful:
  listed = entries(40)
  sent.setLen(0)
  lcdBoard = true
  let scene = newSwitcher(config(480, 480, "embedded"), opener = "scene-1")
  discard scene.draw(newImage565(480, 480))
  let grid = switcherGrid(480, 480)
  let screen = grid.cols * grid.rows
  scene.send(evForward, %*{})
  doAssert scene.highlighted() == screen, $scene.highlighted()
  discard scene.draw(newImage565(480, 480))
  doAssert listScroll() > 0 and shownWhole(screen, grid)
  scene.send(evBack, %*{"direction": "prev"})
  discard scene.draw(newImage565(480, 480))
  doAssert scene.highlighted() == 0 and listScroll() == 0
  scene.send(evBack, %*{"direction": "prev"})
  doAssert scene.highlighted() == 39, "back from the first: the last"
  scene.send(evForward, %*{})
  doAssert scene.highlighted() == 0, "on from the last: the first"
  var turns = 0
  while turns < 30:
    scene.send(evForward, %*{})
    inc turns
    if scene.highlighted() == 0:
      break
  doAssert turns == (39 + screen - 1) div screen + 1, $turns
  for (event, _) in sent:
    doAssert event != evSetCurrentScene and event != evSceneSwitcher, event
  scene.send("keyDown", %*{"code": "PageDown", "key": "PageDown"})
  doAssert scene.highlighted() == screen
  scene.send("keyDown", %*{"code": "PageUp", "key": "PageUp"})
  doAssert scene.highlighted() == 0

lcdBoard = false
block back_leaves:
  listed = entries(10)
  sent.setLen(0)
  lcdBoard = true
  let scene = newSwitcher(config(480, 480, "embedded"), opener = "scene-3")
  discard scene.draw(newImage565(480, 480))
  scene.send(evBack, %*{})
  doAssert sent.len == 1 and sent[0][0] == evSceneSwitcher, $sent

lcdBoard = false
block e_paper_scrolls_where_the_finger_lifts:
  # The reTerminal E1003 (1872x1404, sixteen greys) at its automatic scale of
  # 2: no render while the finger moves, one where it lifts, and a tap after
  # that opens the tile it lands on.
  listed = entries(400)
  sent.setLen(0)
  let e1003 = config(1872, 1404, "embedded")
  e1003.panelInches = 10.3
  let scene = newSwitcher(e1003, opener = "scene-1")
  discard scene.draw(newImageGray8(1872, 1404))
  renders = 0
  scene.send("pointerDown", touchAt(900, 1200))
  for i in 1 .. 8:
    scene.send("pointerMove", touchAt(900, 1200 - 100 * i.float))
  doAssert renders == 0 and sent.len == 0, "nothing drawn while the finger moves: " & $sent
  scene.send("pointerUp", touchAt(900, 400))
  doAssert renders == 1 and sent.len == 0, "where it lifted: " & $sent
  doAssert listScroll() > 0 and listScroll() <= listRegion().scrollY, $listScroll()
  discard scene.draw(newImageGray8(1872, 1404))
  let grid = switcherGrid(936, 702, unit = 1404)
  let below = grid.cols * grid.rows
  doAssert shownWhole(below, grid)
  sent.setLen(0)
  scene.tapRegion(target().regions[tileRegion(below, grid)], scale = 2)
  doAssert sent.len == 1 and sent[0][1]["sceneId"].getStr() == "scene-" & $(below + 1), $sent
  # All of it fits: nothing scrolls, and a drag asks for nothing.
  listed = entries(3)
  let few = newSwitcher(e1003, opener = "scene-1")
  discard few.draw(newImageGray8(1872, 1404))
  doAssert listRegion().scrollY == 0
  sent.setLen(0)
  renders = 0
  few.drag(900, 1200, 400)
  doAssert sent.len == 0 and renders == 0 and listScroll() == 0, $sent

lcdBoard = false
block a_layout_hole_scrolls_by_the_grid_it_drew:
  listed = entries(400)
  let e1003 = config(1872, 1404, "embedded")
  e1003.panelInches = 10.3
  let scene = newSwitcher(e1003, opener = "scene-1")
  discard scene.draw(newImageGray8(900, 600))
  let drawn = switcherGrid(450, 300, unit = 1404)
  let whole = switcherGrid(936, 702, unit = 1404)
  doAssert drawn.cols * drawn.rows < whole.cols * whole.rows, $drawn & " " & $whole
  scene.send(evForward, %*{})
  doAssert scene.highlighted() == drawn.cols * drawn.rows, $scene.highlighted()
  discard scene.draw(newImageGray8(900, 600))
  doAssert shownWhole(drawn.cols * drawn.rows, drawn)

proc categorized(): seq[SwitcherEntry] =
  result = entries(9)
  for (i, category) in [(0, ""), (1, "Clocks"), (2, "photos"), (3, "Other"), (4, "  Clocks "), (5, "Garden"),
      (6, "Photos"), (7, "\xC3\x89clairs"), (8, "\xC3\xA9a")]:
    result[i].category = category

lcdBoard = false
block categories_head_their_scenes_and_other_comes_last:
  # As the desktops' `grouped`: the categories by name with case aside, the
  # raw name breaking a tie, trimmed, "Other" the same as none and last.
  listed = categorized()
  let ids = order().mapIt(it.id)
  doAssert ids == @["scene-2", "scene-5", "scene-6", "scene-7", "scene-3", "scene-9", "scene-8", "scene-1",
    "scene-4"], $ids
  sent.setLen(0)
  let scene = newSwitcher(config(800, 480, "framebuffer"), opener = "scene-6")
  preview("switcher-800x480-lcd-few-categories", scene.draw(newImage(800, 480)))
  doAssert scene.highlighted() == 2, "scene-6 is third, in Garden"
  # The keys walk the order shown.
  var walked = @[scene.highlightedId]
  for i in 1 ..< 9:
    scene.send("button", %*{"label": "RIGHT", "role": "next", "action": "press"})
    walked.add scene.highlightedId
  doAssert walked == ids[2 .. ^1] & ids[0 .. 1], $walked
  # Garden starts a row of its own under its heading: the first cell is the
  # first category's first scene, Garden's cell is in the first column.
  discard scene.draw(newImage(800, 480))
  let grid = switcherGrid(800, 480)
  doAssert tileRegion(2, grid) >= 0, "Garden's scene where a heading puts it"
  sent.setLen(0)
  scene.tapRegion(target().regions[tileRegion(0, grid)])
  doAssert sent.len == 1 and sent[0][1]["sceneId"].getStr() == "scene-2", $sent
  # No scene with a category: no headings, the scenes flow on in one.
  listed = entries(9)
  let plain = newSwitcher(config(800, 480, "framebuffer"), opener = "scene-1")
  discard plain.draw(newImage(800, 480))
  doAssert tileRegion(grid.cols, grid) >= 0, "the second row right under the first"
  # E-paper, with the keys on a scene under a heading further down.
  listed = categorized()
  let paper = newSwitcher(config(800, 480, "waveshare.EPD_7in5_V2"), opener = "scene-4")
  preview("switcher-800x480-eink-categories", oneBit(paper.draw(newImage(800, 480))))
  doAssert shownWhole(paper.highlighted(), grid)

lcdBoard = false
block nobody_there_goes_back:
  listed = entries(3)
  sent.setLen(0)
  let scene = newSwitcher(config(800, 480, "framebuffer"), opener = "scene-2")
  scene.state["touchedAt"] = %(epochTime() * 1000 - 61_000)
  discard scene.draw(newImage(800, 480))
  doAssert sent.len == 1 and sent[0][0] == evSceneSwitcher, $sent

lcdBoard = false
block a_press_keeps_it_open_and_its_state_as_it_was:
  # A press anywhere is somebody there, kept out of the state: a state that
  # changed made the press's render a whole get() (50 to 80 ms on an
  # ESP32-S3 at the start of every drag of the list).
  listed = entries(3)
  sent.setLen(0)
  let scene = newSwitcher(config(800, 480, "framebuffer"), opener = "scene-2")
  scene.state["touchedAt"] = %(epochTime() * 1000 - 61_000)
  let before = $scene.state
  scene.send("pointerDown", touchAt(400, 300))
  doAssert $scene.state == before, $scene.state
  discard scene.draw(newImage(800, 480))
  doAssert sent.len == 0, $sent

lcdBoard = false
block no_scenes_says_so:
  listed = @[]
  frameSettingsRead = nil
  let scene = newSwitcher(config(800, 480, "framebuffer"))
  scene.send("button", %*{"label": "RIGHT", "role": "next", "action": "press"})
  discard scene.draw(newImage(800, 480))
  doAssert tiles().len == 0

proc onTheGlass(where: string) =
  ## Every region the switcher hit-tests, where it shows, inside the circle.
  for r in target().regions:
    let v = r.visible
    for (x, y) in [(v[0], v[1]), (v[2] - 1, v[1]), (v[0], v[3] - 1), (v[2] - 1, v[3] - 1)]:
      doAssert insideRound(480, 480, int(x), int(y), RoundInset),
        where & ": a region reaches off the glass at " & $(x, y) & " " & $r

lcdBoard = false
block a_round_panel_keeps_everything_on_the_glass:
  let roundConfig = config(480, 480, "pimoroni.hyperpixel2r")
  doAssert panelIsRound(roundConfig.device)
  let grid = switcherGrid(480, 480, round = true)
  for count in [1, 5, 9, 20]:
    for headed in [false, true]:
      listed = entries(count)
      if headed:
        for i in 0 ..< count:
          listed[i].category = (if i mod 3 == 0: "Photos" elif i mod 3 == 1: "Clocks" else: "")
      let scene = newSwitcher(roundConfig, opener = "scene-1")
      for last in [0, count - 1]:
        let where = $count & " scenes, tile " & $(last + 1) & (if headed: ", categories" else: "")
        scene.state["highlight"] = %order()[last].id
        scene.send("button", %*{"label": "RIGHT", "role": "next", "action": "press"})
        scene.send("button", %*{"label": "LEFT", "role": "prev", "action": "press"})
        discard scene.draw(newImage(480, 480))
        if count == 20:
          doAssert listRegion().scrollY > 0, where & ": 20 scenes scroll on a round panel"
        let lit = scene.highlighted()
        doAssert shownWhole(lit, grid), where & ": the highlighted tile in sight at " & $listScroll()
        onTheGlass(where)
        let r = target().regions[tileRegion(lit, grid)]
        let at = touchAt(r.x + r.w / 2, r.y + r.h / 2)
        scene.send("pointerDown", at)
        let image = scene.draw(newImage(480, 480))
        let background = image[0, 0]
        var inside = 0
        for y in 0 ..< 480:
          for x in 0 ..< 480:
            if insideRound(480, 480, x, y, RoundInset):
              if image[x, y] != background:
                inc inside
            else:
              doAssert image[x, y] == background,
                where & ": drawn off the glass at " & $(x, y) & ": " & $image[x, y]
        doAssert inside > 1000, where & ": nothing drawn"
        scene.send("pointerUp", at)

lcdBoard = false
block a_round_panel_scrolls_inside_its_square:
  listed = entries(20)
  sent.setLen(0)
  let scene = newSwitcher(config(480, 480, "pimoroni.hyperpixel2r"), opener = "scene-1")
  discard scene.draw(newImage(480, 480))
  let grid = switcherGrid(480, 480, round = true)
  scene.drag(240, float(grid.y0 + grid.side - 20), float(grid.y0 + 20))
  doAssert listScroll() > 0
  preview("switcher-480x480-round", scene.draw(newImage(480, 480)))
  onTheGlass("scrolled")
  sent.setLen(0)
  scene.send("tap", touchAt(240, float(grid.y0 + grid.side + grid.gap div 2 + 10)))
  doAssert sent.len == 1 and sent[0][0] == evSceneSwitcher, "Close at 6 o'clock: " & $sent
  doAssert grid.tileW >= 80 and grid.tileH >= 64, $grid

proc clearOfCorners(width, height, radius: int, where: string) =
  ## Every element there is to press or type in, where it shows, on glass
  ## whose corners are rounded off `radius` round (panel_shape.cornerCut), but
  ## for a tile the bottom edge cuts while the list is scrolled part way.
  for r in target().regions:
    let v = r.visible
    if r.handlers[ueClick] == 0 and r.field == 0:
      continue # the list's box, which only scrolls
    if v[3] >= float32(height - 1) and r.y + r.h > v[3]:
      continue
    if r.y < 64 and r.w >= r.h:
      # The header's search, gear and Close are pills: each round end inside
      # the corner's arc.
      let half = r.h / 2
      for cx in [r.x + half, r.x + r.w - half]:
        let
          cy = r.y + half
          kx = clamp(cx, radius.float32, float32(width - radius))
          ky = clamp(cy, radius.float32, float32(height - radius))
        doAssert hypot(cx - kx, cy - ky) + half <= radius.float32 + 1,
          where & ": a pill's end reaches a corner " & $r
      continue
    for (x, y) in [(v[0], v[1]), (v[2] - 1, v[1]), (v[0], v[3] - 1), (v[2] - 1, v[3] - 1)]:
      let dx = min(int(x), width - 1 - int(x))
      let dy = min(int(y), height - 1 - int(y))
      doAssert dx >= cornerCut(radius, dy), where & ": a region reaches a corner at " & $(x, y) & " " & $r

lcdBoard = true
block glass_with_rounded_corners_keeps_the_header_and_tiles_clear_of_them:
  # The ESP-Mosaico's AMOLED (76 px corners), the CrowPanel watch's IPS
  # (66 px on 240x296) and the Waveshare 2.06" watch's AMOLED (114 px on
  # 410x502): Close and the search sit where the glass is at their
  # top, the tiles far enough in that none has a corner off the glass.
  for (device, width, height, radius) in [("amoled.co5300_480x480", 480, 480, 76),
      ("lcd.gc9309_240x296", 240, 296, 66), ("amoled.co5300_410x502", 410, 502, 114)]:
    for count in [5, 20]:
      listed = entries(count)
      let scene = newSwitcher(config(width, height, device), opener = "scene-1")
      let where = device & ", " & $count & " scenes"
      preview("switcher-" & $width & "x" & $height & "-corners-" & $count, scene.draw(newImage(width, height)))
      clearOfCorners(width, height, radius, where)
      # Scrolled to its end, the last row stands clear of the bottom corners.
      scene.state["highlight"] = %order()[count - 1].id
      scene.send("button", %*{"label": "LEFT", "role": "prev", "action": "press"})
      scene.send("button", %*{"label": "RIGHT", "role": "next", "action": "press"})
      discard scene.draw(newImage(width, height))
      clearOfCorners(width, height, radius, where & ", at the end")
      # Close is still in the header's right end.
      sent.setLen(0)
      var closed = false
      for r in target().regions:
        if r.handlers[ueClick] > 0 and r.y < 40 and r.x > float32(width div 2) and not closed:
          scene.tapRegion(r)
          closed = sent.anyIt(it[0] == evSceneSwitcher)
      doAssert closed, where & ": Close in the header"
  # A square panel's header is as it was.
  listed = entries(5)
  let square = newSwitcher(config(480, 480, "framebuffer"), opener = "scene-1")
  discard square.draw(newImage(480, 480))
  var rightmost = 0'f32
  for r in target().regions:
    if r.y < 40: rightmost = max(rightmost, r.x + r.w)
  doAssert rightmost >= 480 - 24, "square: Close at the edge, " & $rightmost

proc offered(): JsonNode {.nimcall, gcsafe, raises: [].} =
  {.cast(gcsafe).}:
    result = %*{"rotate": 0, "renderScale": 0}

proc turnedOff(): JsonNode {.nimcall, gcsafe, raises: [].} =
  nil

proc gearRegion(): int =
  ## The gear's region: a round button in the header, after the search, before Close.
  result = -1
  for i, r in target().regions:
    if r.handlers[ueClick] > 0 and r.field == 0 and r.h < 64 and r.w < 2 * r.h and r.w >= r.h:
      return i

lcdBoard = false
block the_gear_opens_the_frame_page:
  listed = entries(3)
  sent.setLen(0)
  frameSettingsRead = offered
  let lcd = newSwitcher(config(800, 480, "framebuffer"), opener = "scene-2")
  preview("switcher-800x480-lcd-gear", lcd.draw(newImage(800, 480)))
  let gear = gearRegion()
  doAssert gear >= 0, "a gear in the header"
  let r = target().regions[gear]
  doAssert r.y + r.h <= switcherGrid(800, 480).headerH.float32, $r
  # The search, the gear and Close: one line, one height.
  var beside = 0
  for other in target().regions:
    if other.y + other.h <= switcherGrid(800, 480).headerH.float32 and
        (other.field > 0 or other.handlers[ueClick] > 0):
      doAssert abs(other.y - r.y) < 1 and abs(other.h - r.h) < 1, $other & " beside the gear " & $r
      inc beside
  doAssert beside == 3, "the search, the gear and Close: " & $beside
  lcd.tapRegion(r)
  doAssert sent.len == 1 and sent[0][0] == evSceneSettings and sent[0][1] == %*{"page": "frame"}, $sent
  # With the scene's settings (fields read when it opened): the frame's still,
  # whose first row they are.
  sent.setLen(0)
  lcd.send("setCurrentScene", %*{"sceneId": SceneSwitcherId, "state": {"from": "scene-2",
    "fields": [{"name": "x", "type": "string"}], "values": {"x": "1"}}})
  lcd.send("open", %*{})
  discard lcd.draw(newImage(800, 480))
  lcd.tapRegion(target().regions[gearRegion()])
  doAssert sent.len == 1 and sent[0][1] == %*{"page": "frame"}, $sent
  # The keys: after the last tile the gear, inverted on e-paper, then the first.
  sent.setLen(0)
  let paper = newSwitcher(config(800, 480, "waveshare.EPD_7in5_V2"), opener = "scene-3")
  let plain = paper.draw(newImage(800, 480))
  let at = target().regions[gearRegion()]
  proc ink(image: Image): int =
    for y in int(at.y) ..< int(at.y + at.h):
      for x in int(at.x) ..< int(at.x + at.w):
        if image[x, y].r < 128: inc result
  paper.send("button", %*{"label": "RIGHT", "role": "next", "action": "press"})
  doAssert paper.highlighted() == 3
  let lit = paper.draw(newImage(800, 480))
  preview("switcher-800x480-eink-gear", oneBit(lit))
  doAssert lit.ink > plain.ink * 3 div 2, "the gear the keys are on is inverted: " & $lit.ink & " " & $plain.ink
  paper.send("button", %*{"label": "REFRESH", "role": "refresh", "action": "press"})
  doAssert sent.len == 1 and sent[0][0] == evSceneSettings and sent[0][1] == %*{"page": "frame"}, $sent
  paper.send("button", %*{"label": "RIGHT", "role": "next", "action": "press"})
  doAssert paper.highlightedId == "scene-1", "and on to the first: " & paper.highlightedId
  paper.send("button", %*{"label": "LEFT", "role": "prev", "action": "press"})
  doAssert paper.highlighted() == 3, "back from the first: the gear"
  # With no scenes, the gear is what the keys are on.
  listed = @[]
  let empty = newSwitcher(config(800, 480, "waveshare.EPD_7in5_V2"))
  sent.setLen(0)
  empty.send("button", %*{"label": "REFRESH", "role": "refresh", "action": "press"})
  doAssert sent.len == 1 and sent[0][0] == evSceneSettings, $sent
  # Turned off by the frame's control plane: no gear, and the keys walk the
  # tiles alone.
  frameSettingsRead = turnedOff
  listed = entries(3)
  let off = newSwitcher(config(800, 480, "waveshare.EPD_7in5_V2"), opener = "scene-3")
  discard off.draw(newImage(800, 480))
  doAssert gearRegion() < 0, "no gear while the frame page is off"
  off.send("button", %*{"label": "RIGHT", "role": "next", "action": "press"})
  doAssert off.highlightedId == "scene-1"
  # A round panel: the gear beside Close at 6 o'clock, on the glass.
  frameSettingsRead = offered
  for count in [1, 20]:
    listed = entries(count)
    let round = newSwitcher(config(480, 480, "pimoroni.hyperpixel2r"), opener = "scene-1")
    round.state["highlight"] = %"\1"
    let image = round.draw(newImage(480, 480))
    preview("switcher-480x480-round-gear-" & $count, image)
    onTheGlass("the gear, " & $count)
    let background = image[0, 0]
    for y in 0 ..< 480:
      for x in 0 ..< 480:
        if not insideRound(480, 480, x, y, RoundInset):
          doAssert image[x, y] == background, $count & ": drawn off the glass at " & $(x, y)
    var opened = false
    for r in target().regions:
      if r.handlers[ueClick] > 0 and r.y > 360:
        sent.setLen(0)
        round.tapRegion(r)
        if sent.len == 1 and sent[0][0] == evSceneSettings: opened = true
    doAssert opened, "the gear at 6 o'clock: " & $count
  frameSettingsRead = nil

lcdBoard = false
block a_scene_icon_in_its_cell:
  const Square = "M0 0h24v24H0z"
  listed = entries(6)
  let paper = config(800, 480, "waveshare.EPD_7in5_V2")
  let grid = switcherGrid(800, 480)
  proc inkIn(image: Image, slot: int, light = false): int =
    let x0 = grid.x0 + (slot mod grid.cols) * (grid.tileW + grid.gap)
    let y0 = grid.y0 + (slot div grid.cols) * (grid.tileH + grid.gap)
    for y in y0 ..< y0 + grid.tileH:
      for x in x0 ..< x0 + grid.tileW:
        if (image[x, y].r < 128) != light:
          inc result
  let plain = newSwitcher(paper, opener = "scene-2").draw(newImage(800, 480))
  listed[0].icon = Square
  let image = newSwitcher(paper, opener = "scene-2").draw(newImage(800, 480))
  preview("switcher-800x480-eink-icons", oneBit(image))
  doAssert image.inkIn(0) > plain.inkIn(0) + 400, "the square is ink on paper"
  doAssert image.inkIn(2) == plain.inkIn(2), "a scene without one is drawn as before"

lcdBoard = false
block tiles_keep_their_size_on_a_bigger_screen:
  let small = switcherGrid(800, 480)
  let large = switcherGrid(1872, 1404)
  let scaled = switcherGrid(936, 702, unit = 1404)
  doAssert large.cols * large.rows > small.cols * small.rows * 3, $large
  doAssert large.tileW < small.tileW * 5 div 4 and large.tileH < small.tileH * 5 div 4, $large & " " & $small
  doAssert scaled.cols * scaled.rows > small.cols * small.rows and scaled.tileW < small.tileW * 5 div 4, $scaled
  # The app lays out the same: the E1003 at its scale, a screenful of tiles.
  listed = entries(400)
  let e1003 = config(1872, 1404, "embedded")
  e1003.panelInches = 10.3
  let scene = newSwitcher(e1003, opener = "scene-1")
  discard scene.draw(newImageGray8(1872, 1404))
  doAssert tileRegion(scaled.cols * scaled.rows - 1, scaled) >= 0

lcdBoard = false
block a_board_of_keys_alone_has_no_buttons_to_tap:
  # The reTerminal E1001: e-paper, its frame's map binds its keys and no
  # swipe, so no finger reaches the header: no Close, no gear, no search.
  listed = entries(80)
  frameSettingsRead = offered
  var keys = config(800, 480, "embedded")
  keys.eventMap = %*[
    {"event": "button", "match": {"label": "LEFT", "action": "longPress"}, "emit": "setCurrentScene", "as": {"direction": "prev"}},
    {"event": "button", "match": {"label": "RIGHT", "action": "longPress"}, "emit": "setCurrentScene", "as": {"direction": "next"}}]
  doAssert takesNoTaps(keys, paper = true)
  doAssert not takesNoTaps(keys, paper = false), "an LCD may have a finger or a mouse"
  var touch = config(800, 480, "embedded")
  touch.eventMap = %*[
    {"event": "button", "match": {"label": "LEFT", "action": "longPress"}, "emit": "setCurrentScene", "as": {"direction": "prev"}},
    {"event": "edgeSwipe", "match": {"edge": "bottom"}, "emit": "sceneSwitcher", "as": {}}]
  doAssert not takesNoTaps(touch, paper = true), "a map with swipes is a touch screen's"
  doAssert not takesNoTaps(config(800, 480, "embedded"), paper = true), "no map: maybe a finger"
  # A display that is only handed pictures hands no tap back: a USB disk (the
  # board says so; a plane names its device) and an EMDX over the network.
  doAssert takesNoTaps(config(1440, 2560, "samsung.em32dx_usb"), paper = true)
  doAssert takesNoTaps(config(2560, 1440, "usb.disk"), paper = true)
  doAssert takesNoTaps(config(1440, 2560, "samsung.em32dx"), paper = true)
  boardPanelPaper = true
  doAssert takesNoTaps(config(1280, 720, "embedded"), paper = true), "a board that is a USB disk"
  boardPanelPaper = false
  let scene = newSwitcher(keys, opener = "scene-1")
  discard scene.draw(newImageGray8(800, 480))
  let grid = switcherGrid(800, 480)
  for r in target().regions:
    doAssert r.y >= grid.headerH.float32 or r.handlers[ueClick] == 0 and r.field == 0, "nothing in the header: " & $r
  # Its keys walk, open, and a long press of the key that opens goes back.
  sent.setLen(0)
  scene.send("button", %*{"label": "REFRESH", "role": "refresh", "action": "longPress"})
  doAssert sent.len == 1 and sent[0][0] == evSceneSwitcher, $sent
  sent.setLen(0)
  scene.send("button", %*{"label": "LEFT", "role": "prev", "action": "longPress"})
  doAssert sent.len == 0, "an arrow held moves the list, and opens or closes nothing: " & $sent
  # A board of one key: it walks, its hold opens.
  var one = config(800, 480, "embedded")
  one.gpioButtons = @[GPIOButton(pin: 1, label: "KEY", role: "primary")]
  let single = newSwitcher(one, opener = "scene-1")
  single.send("button", %*{"label": "KEY", "role": "primary", "action": "press"})
  doAssert single.highlightedId == "scene-2", single.highlightedId
  frameSettingsRead = nil

lcdBoard = false
block its_picture_is_not_fitted_into_the_panels_range:
  # The frame's automatic fit (docs/asset-color-profiles.md) is for pictures
  # drawn into a scene; the switcher is the frame's own UI in the panel's
  # colours, as the Nim screen was (75 ms of an E1002's every render of it).
  listed = entries(6)
  setAssetColorsPanelPalette(spectra6ColorPalette)
  setFrameColorSettings(parseFrameColorSettings(parseJson("""{"autoFit": "off"}""")))
  let plain = newSwitcher(config(800, 480), opener = "scene-2").draw(newImage(800, 480))
  setFrameColorSettings(parseFrameColorSettings(parseJson("""{"autoFit": "on"}""")))
  let asked = newSwitcher(config(800, 480), opener = "scene-2").draw(newImage(800, 480))
  proc samePixels(a, b: Image): bool =
    if a.width != b.width or a.height != b.height: return false
    for y in 0 ..< a.height:
      for x in 0 ..< a.width:
        if a[x, y] != b[x, y]: return false
    true
  doAssert samePixels(plain, asked), "the switcher's picture was fitted"
  # What the fit does to a picture like it, where it is not a system app's.
  let drawn = plain.copy()
  applyAutoFitToDrawn(drawn, 0, 0, drawn.width, drawn.height)
  doAssert not samePixels(drawn, plain), "a picture the fit leaves alone tests nothing"
  setFrameColorSettings(parseFrameColorSettings(parseJson("""{}""")))
  setAssetColorsPanelPalette(@[])

lcdBoard = false
block on_a_desktop_a_pick_keeps_the_list_open:
  # A scene picked opens beside the list on a desktop (app.frame.keptOpen):
  # the focus leaves it as for any window, so it stays open until closed.
  listed = entries(6)
  let grid = switcherGrid(800, 480)
  let at = touchAt(float(grid.x0 + grid.tileW div 2), float(grid.y0 + grid.tileH div 2))
  proc pick(scene: FrameScene) =
    discard scene.draw(newImage(800, 480))
    scene.send("pointerDown", at)
    scene.send("pointerUp", at)
    sent.setLen(0)
    scene.send("tap", at)
  for stay in [true, false]:
    builtInScenesStay = stay
    windowSceneListing = if stay: (proc(): JsonNode {.closure, gcsafe.} = listing()) else: nil
    builtInsAway.setLen(0)
    sent.setLen(0)
    let scene = newSwitcher(config(800, 480, "framebuffer"), opener = "scene-2")
    scene.pick()
    doAssert sent.len >= 1 and sent[0][0] == evSetCurrentScene and sent[0][1]["sceneId"].getStr() == "scene-1", $sent
    scene.send("close", %*{})
    doAssert builtInsAway.contains(SceneSwitcherId) == stay, $stay & " " & $builtInsAway
    doAssert scene.state{"away"}.getBool() == stay, $scene.state
    if stay:
      scene.send("button", %*{"label": "RIGHT", "role": "next", "action": "doublePress"})
      let lit = scene.highlightedId
      doAssert lit notin ["scene-1", "scene-2"], lit
      scene.send("open", %*{})
      doAssert scene.highlightedId == lit, scene.highlightedId & " " & lit
      scene.pick()
      scene.send("close", %*{})
      doAssert builtInsAway.contains(SceneSwitcherId)
      scene.send("open", %*{})
      discard scene.draw(newImage(800, 480))
      doAssert scene.closeAt(800, grid), "Close is in the header"
      scene.send("close", %*{})
      doAssert not builtInsAway.contains(SceneSwitcherId), "its Close ends it"
  builtInScenesStay = false
  windowSceneListing = nil
  builtInsAway.setLen(0)

lcdBoard = false
block the_header_searches_the_scenes:
  listed = entries(20)
  sent.setLen(0)
  frameSettingsRead = nil
  let scene = newSwitcher(config(800, 480, "framebuffer"), opener = "scene-1")
  discard scene.draw(newImage(800, 480))
  var field = -1
  for i, r in target().regions:
    if r.field == 1:
      field = i
  doAssert field >= 0, "a search field in the header"
  let r = target().regions[field]
  doAssert r.y + r.h <= switcherGrid(800, 480).headerH.float32, $r
  renders = 0
  scene.tapRegion(r)
  doAssert renders == 1 and sent.len == 0, $sent
  doAssert target().input.focus > 0, "the field has the keyboard"
  sent.setLen(0)
  scene.send("textInput", %*{"text": "CLOCK"})
  doAssert scene.query == "CLOCK", scene.query
  doAssert scene.highlightedId == "scene-2"
  # One scene holds it: the keys stay on it.
  scene.send("button", %*{"label": "RIGHT", "role": "next", "action": "press"})
  doAssert scene.highlightedId == "scene-2"
  discard scene.draw(newImage(800, 480))
  doAssert tiles().len == 1, $tiles().len
  # Typed arrows are the field's, not the list's.
  scene.send("keyDown", %*{"key": "ArrowLeft", "code": "ArrowLeft"})
  doAssert scene.highlightedId == "scene-2"
  scene.send("keyDown", %*{"key": "ArrowRight", "code": "ArrowRight"})
  scene.send("textInput", %*{"text": "zzz"})
  discard scene.draw(newImage(800, 480))
  doAssert tiles().len == 0
  for i in 0 ..< 3:
    scene.send("keyDown", %*{"key": "Backspace", "code": "Backspace"})
  doAssert scene.query == "CLOCK", scene.query
  sent.setLen(0)
  scene.send("keyDown", %*{"key": "Enter", "code": "Enter"})
  doAssert sent.len >= 1 and sent[^1][0] == evSetCurrentScene and sent[^1][1]{"sceneId"}.getStr() == "scene-2", $sent
  # Opened again: no search, every scene.
  scene.send("close", %*{})
  scene.send("open", %*{"sceneId": SceneSwitcherId})
  doAssert scene.query == ""
  discard scene.draw(newImage(800, 480))
  doAssert tiles().len > 1

proc hundreds(count: int): seq[SwitcherEntry] =
  const Groups = ["Clocks", "Weather", "Photos", "Art", "Games", "System", "News", "Home"]
  result = entries(count)
  for i in 0 ..< count:
    result[i].category = Groups[(i * 7 div 3) mod Groups.len]
    if i mod 3 == 0:
      result[i].icon = "M10 20v-6h4v6h5v-8h3L12 3 2 12h3v8z"

lcdBoard = false
block hundreds_of_scenes_build_only_what_shows:
  listed = hundreds(256)
  sent.setLen(0)
  frameSettingsRead = nil
  lcdBoard = true
  let scene = newSwitcher(config(480, 480, "embedded"), opener = order()[0].id)
  let grid = switcherGrid(480, 480)
  let started = epochTime()
  preview("switcher-480x480-lcd-256", scene.draw(newImage565(480, 480)))
  let built = tiles().len
  doAssert built >= grid.cols * grid.rows, "a screenful at least: " & $built
  doAssert target().regions.len <= grid.cols * (grid.rows + 4) + 16, "the tiles near what shows: " &
    $target().regions.len
  echo "  256 scenes on 480x480: ", built, " tiles shown, ", target().regions.len, " regions, ",
    int((epochTime() - started) * 1000), " ms"
  # The list scrolls as far as the last tile and the padding under it.
  let sp = spots(order(), grid)
  let ends = sp[^1][1] + grid.tileH + grid.pad - grid.listH
  doAssert abs(listRegion().scrollY - ends.float32) < 1, $listRegion().scrollY & " " & $ends
  var drags = 0
  while listScroll() < listRegion().scrollY and drags < 100:
    scene.drag(240, 470, 60)
    discard scene.draw(newImage565(480, 480))
    inc drags
  doAssert listScroll() == listRegion().scrollY, "dragged to the end: " & $listScroll()
  doAssert shownWhole(255, grid), "the last tile in sight at " & $listScroll()
  sent.setLen(0)
  scene.tapRegion(target().regions[tileRegion(255, grid)])
  doAssert sent.len == 1 and sent[0][1]["sceneId"].getStr() == order()[255].id, $sent
  # Dragged back a little: a tile keeps its key while the list scrolls.
  let before = target().regions[tileRegion(250, grid)].key
  scene.drag(240, 200, 260)
  discard scene.draw(newImage565(480, 480))
  doAssert tileRegion(250, grid) >= 0 and target().regions[tileRegion(250, grid)].key == before

lcdBoard = false
block hundreds_of_scenes_walked_by_the_keys:
  listed = hundreds(256)
  frameSettingsRead = nil
  let scene = newSwitcher(config(800, 480, "waveshare.EPD_7in5_V2"), opener = order()[0].id)
  let grid = switcherGrid(800, 480)
  discard scene.draw(newImage(800, 480))
  for i in 1 ..< 48:
    scene.send("button", %*{"label": "RIGHT", "role": "next", "action": "press"})
    doAssert scene.highlighted() == i
    discard scene.draw(newImage(800, 480))
    doAssert shownWhole(i, grid), "tile " & $i & " in sight at " & $listScroll()
  var steps = 0
  while scene.highlighted() < 255 and steps < 64:
    scene.send("forward", %*{})
    discard scene.draw(newImage(800, 480))
    doAssert shownWhole(scene.highlighted(), grid), "tile " & $scene.highlighted() & " at " & $listScroll()
    inc steps
  doAssert scene.highlighted() == 255, $scene.highlighted()
  let image = scene.draw(newImage(800, 480))
  preview("switcher-800x480-eink-256-end", oneBit(image))
  let r = target().regions[tileRegion(255, grid)]
  var ink = 0
  for y in int(r.y) ..< int(r.y + r.h):
    for x in int(r.x) ..< int(r.x + r.w):
      if image[x, y].r < 128: inc ink
  doAssert ink * 2 > int(r.w * r.h), "the highlighted tile is inverted: " & $ink
  scene.send("forward", %*{})
  discard scene.draw(newImage(800, 480))
  doAssert scene.highlighted() == 0 and listScroll() == 0

lcdBoard = false
block the_frames_home_stays:
  # Nothing to go back to: no Close, no timeout, and back stays. A pick ends it.
  listed = entries(5)
  sent.setLen(0)
  let scene = newSwitcher(config(800, 480, "framebuffer"), home = true)
  doAssert scene.state{"home"}.getBool() and scene.state{"from"}.getStr() == ""
  scene.state["touchedAt"] = %(epochTime() * 1000 - 301_000)
  discard scene.draw(newImage(800, 480))
  doAssert sent.len == 0, "home does not go back by itself: " & $sent
  doAssert lastSleep > 300, $lastSleep
  let grid = switcherGrid(800, 480)
  doAssert not scene.closeAt(800, grid), "no Close at home"
  sent.setLen(0)
  scene.send("button", %*{"label": "LEFT", "role": "back", "action": "press"})
  scene.send("keyDown", %*{"key": "Escape", "code": "Escape"})
  scene.send(evBack, %*{})
  for (event, _) in sent:
    doAssert event != evSceneSwitcher, "back stays home: " & $sent
  sent.setLen(0)
  scene.send("button", %*{"label": "REFRESH", "role": "refresh", "action": "press"})
  doAssert sent.len == 1 and sent[0][0] == evSetCurrentScene, $sent
  doAssert not scene.state{"home"}.getBool(), "a pick ends home"
  # Opened from a scene, it is the usual switcher, whatever it was before.
  scene.state["home"] = %true
  scene.send("setCurrentScene", %*{"sceneId": SceneSwitcherId, "state": {"from": "scene-2"}})
  scene.send("open", %*{"sceneId": SceneSwitcherId})
  doAssert not scene.state{"home"}.getBool()

lcdBoard = false
block the_frames_home_on_a_portrait_e_paper:
  listed = @[
    SwitcherEntry(id: "clock", name: "Clock", category: "Clocks & time"),
    SwitcherEntry(id: "scene-store", name: "Scene store", category: "System"),
    SwitcherEntry(id: "flip-clock", name: "Flip clock", category: "Clocks & time"),
    SwitcherEntry(id: "asset-browser", name: "Files", category: "System"),
    SwitcherEntry(id: "weather", name: "Weather", category: "Weather")]
  sent.setLen(0)
  let scene = newSwitcher(config(800, 480, "waveshare.EPD_7in5_V2", rotate = 90), home = true)
  doAssert scene.highlightedId == "scene-store", "System first: " & scene.highlightedId
  preview("switcher-home-480x800-eink-bw", oneBit(scene.draw(newImage(480, 800))))
  doAssert sent.len == 0, $sent

lcdBoard = false
block a_wide_room_puts_each_name_beside_its_icon:
  let wide = switcherGrid(800, 480)
  let tall = switcherGrid(480, 800)
  doAssert wide.beside and not tall.beside, $wide
  doAssert wide.tileH * 2 <= tall.tileH + 4, "half as tall: " & $wide & " " & $tall
  doAssert wide.cols == 5 and wide.rows >= 8, $wide
  doAssert not switcherGrid(720, 720).beside
  doAssert switcherGrid(792, 272).beside

lcdBoard = false
block a_name_is_never_broken_inside_a_word:
  # A word wider than its cell is set smaller, down to 9 px, rather than
  # broken: its label is laid out on one line.
  listed = @[SwitcherEntry(id: "countdown", name: "Countdown"), SwitcherEntry(id: "sketchbook", name: "Sketchbook")]
  for (w, h) in [(272, 792), (240, 296), (792, 272)]:
    let s = newSwitcher(config(w, h, "waveshare.EPD_5in79_BW"), opener = "countdown")
    preview("switcher-" & $w & "x" & $h & "-names", s.draw(newImage(w, h)))
    let grid = switcherGrid(w, h)
    doAssert tileRegion(0, grid) >= 0 and tileRegion(1, grid) >= 0, $(w, h)

lcdBoard = false
block an_opening_keeps_the_last_ones_layout:
  # The scene goes when another shows, and its interpreter with it, but what
  # its last layout set in type stays for the next opening (forgetUiTarget's
  # `keepLayout`): on an ESP32 a reopening laid every name out again, 430 ms.
  listed = entries(3)
  let first = newSwitcher(config(480, 480))
  discard first.draw(newImage(480, 480))
  let memo = target().memo
  doAssert not memo.isNil and target().regions.len > 0
  # As a host lets a scene go (single_scene_host, scenes.nim).
  forgetSceneGraph(InterpretedFrameScene(first))
  cleanupSceneJs(InterpretedFrameScene(first))
  current = nil
  let kept = uiTarget(SceneSwitcherId, appNode, create = false)
  doAssert not kept.isNil and kept.memo == memo and kept.regions.len == 0 and kept.owner.isNil
  discard newSwitcher(config(480, 480)).draw(newImage(480, 480))
  doAssert target().memo == memo and target().regions.len > 0

var storeText = "" ## frameos.store()'s facts as the host says them ("" none)
var storeAsked: seq[(string, JsonNode)] ## what frameos.storeAction asked of the host

lcdBoard = false
block a_held_tile_opens_its_menu_and_favourites_come_first:
  # A long press opens a tile's menu (docs/scene-switcher.md "A tile's menu"):
  # Add to favourites puts the scene in a group of its own at the top, kept
  # for the next opening; Update, Show in store, Edit code and Remove go to
  # the frame's store, the Scene store and the Code editor.
  sceneStoreRead = proc(asker: string): string {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}: storeText
  sceneStoreAction = proc(asker, action, args: string) {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}:
      try: storeAsked.add((action, parseJson(args)))
      except CatchableError: discard
  const WeatherStore = "00000001-0000-4000-8000-000000000001"
  let facts = %*{"url": "https://store.test", "version": "2026.12.6", "busy": "", "error": "", "done": "",
    "installed": [{"id": "weather", "store": WeatherStore, "v": 2}], "preview": nil, "removeAny": false,
    "updates": [{"store": WeatherStore, "name": "Weather", "from": 2, "to": 3}]}
  storeText = $facts
  listed = @[
    SwitcherEntry(id: "clock", name: "Clock", category: "Clocks & time"),
    SwitcherEntry(id: "scene-store", name: "Scene store", category: "System"),
    SwitcherEntry(id: "weather", name: "Weather", category: "Weather"),
    SwitcherEntry(id: "code-editor", name: "Code editor", category: "System")]
  saveLayoutState("frame-favourites", %*{"ids": []})
  let grid = switcherGrid(800, 480)
  let itemH = clamp(grid.headerH * 3 div 4, 24, 48)
  var scene = newSwitcher(config(800, 480, "framebuffer"), opener = "clock")
  discard scene.draw(newImage(800, 480))
  # Shown: System (the store, the editor), Clocks, Weather.
  doAssert order().mapIt(it.id) == @["scene-store", "code-editor", "clock", "weather"]
  let weather = target().regions[tileRegion(3, grid)]
  sent.setLen(0)
  scene.send("longPress", touchAt(weather.x + weather.w / 2, weather.y + weather.h / 2))
  doAssert scene.state{"menu"}{"id"}.getStr() == "weather" and sent.len == 0, $scene.state & " " & $sent
  preview("switcher-menu-800x480-lcd", scene.draw(newImage(800, 480)))
  # The keys walk it: Open, Add to favourites, Update, Show in store, Edit code, Remove from frame.
  for _ in 1 .. 2: scene.send("button", %*{"label": "DOWN", "role": "next", "action": "press"})
  scene.send("button", %*{"label": "OK", "role": "primary", "action": "press"})
  doAssert savedLayoutState("frame-favourites"){"ids"} == %*["weather"], $savedLayoutState("frame-favourites")
  doAssert scene.state{"menu"}.kind == JNull and sent.len == 0, $sent
  preview("switcher-favourites-800x480-lcd", scene.draw(newImage(800, 480)))
  # The favourites first, in a group of their own.
  var shown = @[SwitcherEntry(id: "weather", name: "Weather", category: "Favourites")] & order()
  scene.tapRegion(target().regions[tileRegion(0, grid, shown)])
  doAssert sent.len == 1 and sent[0][1]["sceneId"].getStr() == "weather", $sent

  # Opened again: still first. Held, its menu says Remove from favourites
  # and offers the store's update.
  scene = newSwitcher(config(800, 480, "framebuffer"), opener = "clock")
  discard scene.draw(newImage(800, 480))
  let first = target().regions[tileRegion(0, grid, shown)]
  sent.setLen(0)
  scene.send("tap", touchAt(first.x + first.w / 2, first.y + first.h / 2))
  doAssert sent.len == 1 and sent[0][1]["sceneId"].getStr() == "weather", $sent
  scene = newSwitcher(config(800, 480, "framebuffer"), opener = "clock")
  discard scene.draw(newImage(800, 480))
  sent.setLen(0)
  scene.send("longPress", touchAt(first.x + first.w / 2, first.y + first.h / 2))
  doAssert scene.state{"menu"} == %*{"id": "weather", "fav": true}, $scene.state{"menu"}
  for _ in 1 .. 3: scene.send("button", %*{"label": "DOWN", "role": "next", "action": "press"})
  storeAsked.setLen(0)
  scene.send("button", %*{"label": "OK", "role": "primary", "action": "press"})
  doAssert storeAsked.len == 1 and storeAsked[0][0] == "update" and storeAsked[0][1]["store"].getStr() == WeatherStore,
    $storeAsked
  facts["busy"] = %"update"
  storeText = $facts
  discard scene.draw(newImage(800, 480))
  doAssert scene.state{"menu"}{"id"}.getStr() == "weather", "it stays, saying how it goes"
  facts["busy"] = %""
  facts["done"] = %"update"
  facts["updates"] = %*[]
  storeText = $facts
  preview("switcher-menu-updated-800x480-lcd", scene.draw(newImage(800, 480)))
  # Show in store: the Scene store, on the scene's page.
  scene.send("button", %*{"label": "DOWN", "role": "next", "action": "press"})
  scene.send("button", %*{"label": "OK", "role": "primary", "action": "press"})
  doAssert sent.len == 1 and sent[0][0] == evSetCurrentScene and sent[0][1]["sceneId"].getStr() == "scene-store" and
    sent[0][1]["state"] == %*{"open": WeatherStore}, $sent

  # Back closes a menu and leaves the list where it is; a tap outside too.
  scene = newSwitcher(config(800, 480, "framebuffer"), opener = "clock")
  discard scene.draw(newImage(800, 480))
  sent.setLen(0)
  scene.send("longPress", touchAt(first.x + first.w / 2, first.y + first.h / 2))
  scene.send("back", %*{})
  doAssert scene.state{"menu"}.kind == JNull and sent.len == 0, $sent
  scene.send("longPress", touchAt(first.x + first.w / 2, first.y + first.h / 2))
  discard scene.draw(newImage(800, 480))
  scene.send("tap", touchAt(790, 470))
  doAssert scene.state{"menu"}.kind == JNull and sent.len == 0, $sent

  # A tap on Open in the menu of a scene the store did not bring: Open, Add
  # to favourites, Edit code, nothing to update or remove.
  shown = @[SwitcherEntry(id: "weather", name: "Weather", category: "Favourites")] & order()
  discard scene.draw(newImage(800, 480))
  let clock = target().regions[tileRegion(3, grid, shown)]
  scene.send("longPress", touchAt(clock.x + clock.w / 2, clock.y + clock.h / 2))
  discard scene.draw(newImage(800, 480))
  doAssert scene.state{"menu"}{"id"}.getStr() == "clock"
  let menuTop = clock.y + grid.tileH.float32 + grid.gap.float32 + grid.inner.float32
  scene.send("tap", touchAt(clock.x + 12, menuTop + 2.5 * itemH.float32))
  doAssert sent.len == 1 and sent[0][1]["sceneId"].getStr() == "code-editor" and sent[0][1]["state"] == %*{"open": "clock"},
    $sent

  # Remove from frame asks twice, and the scene leaves the favourites.
  scene = newSwitcher(config(800, 480, "framebuffer"), opener = "clock")
  discard scene.draw(newImage(800, 480))
  scene.send("longPress", touchAt(first.x + first.w / 2, first.y + first.h / 2))
  # Open, Remove from favourites, Show in store, Edit code, Remove from frame.
  for _ in 1 .. 5: scene.send("button", %*{"label": "DOWN", "role": "next", "action": "press"})
  storeAsked.setLen(0)
  scene.send("button", %*{"label": "OK", "role": "primary", "action": "press"})
  doAssert storeAsked.len == 0 and scene.state{"confirm"}.getStr() == "weather", $scene.state
  discard scene.draw(newImage(800, 480))
  scene.send("button", %*{"label": "OK", "role": "primary", "action": "press"})
  doAssert storeAsked.len == 1 and storeAsked[0][0] == "remove" and storeAsked[0][1] == %*{"store": WeatherStore},
    $storeAsked
  facts["done"] = %"remove"
  facts["installed"] = %*[]
  storeText = $facts
  listed = listed.filterIt(it.id != "weather")
  discard scene.draw(newImage(800, 480))
  doAssert savedLayoutState("frame-favourites"){"ids"} == %*[], $savedLayoutState("frame-favourites")
  discard scene.draw(newImage(800, 480))
  doAssert scene.state{"menu"}.kind == JNull

  # A search lists each scene once.
  saveLayoutState("frame-favourites", %*{"ids": ["clock"]})
  scene = newSwitcher(config(800, 480, "framebuffer"), opener = "clock")
  scene.state["query"] = %"clo"
  discard scene.draw(newImage(800, 480))
  doAssert tiles().len == 1, $tiles().len

  # On e-paper, on a round panel and in a tall room the menu stays inside what
  # shows; held near the bottom, it opens beside or over its tile.
  for (w, h, device) in [(800, 480, "waveshare.EPD_7in5_V2"), (480, 480, "pimoroni.hyperpixel2r"),
      (480, 800, "framebuffer")]:
    scene = newSwitcher(config(w, h, device), opener = "clock")
    discard scene.draw(newImage(w, h))
    let r = tiles()[^1]
    scene.send("longPress", touchAt(r.x + r.w / 2, r.y + r.h / 2))
    doAssert scene.state{"menu"}.kind == JObject, device
    preview("switcher-menu-" & $w & "x" & $h & "-" & device, scene.draw(newImage(w, h)))
    scene.send("back", %*{})

  saveLayoutState("frame-favourites", %*{"ids": []})
  sceneStoreRead = nil
  sceneStoreAction = nil
  storeText = ""

localEventSink = nil
echo "  the system runtime holds ", systemJsBytesForTest() div 1024, " KB at the end"
echo "scene switcher: ok"
