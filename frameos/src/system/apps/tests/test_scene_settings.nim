## The scene settings (docs/scene-settings.md), a system app
## (system/apps/sceneSettings/app.tsx): the form it builds of a scene's
## fields, a text typed on the keyboard on the screen, a switch and a choice,
## what Save hands the dispatcher, Cancel and the frame's back, and the frame
## page with its sections, run as every host runs it.
## FRAMEOS_SETTINGS_PREVIEWS=<dir> also writes the pictures.

import std/[json, math, options, os, sequtils, strutils, times]
import pixie
import pixie/fileformats/svg
import frameos/channels
import frameos/types
import frameos/events_gen
import frameos/interpreter
import frameos/panel_shape
import frameos/ui/events
import frameos/ui/keyboard
import frameos/ui/layout
import frameos/scene_listing
import frameos/layout_choice
import frameos/app_settings
import frameos/frame_settings_hooks
import frameos/frame_page
import frameos/scene_store_hooks
import frameos/frame_service_keys
import frameos/js_runtime/runtime
import frameos/ui/theme
from frameos/events import settingsWindowId
from frameos/epaper_waveforms_gen import EpaperWaveformRisk
import system/apps

var
  sent: seq[(string, JsonNode)]
  panelSent: seq[string] # what the frame page's buttons said, origin `panel`
  sentTo: seq[Option[SceneId]] # the scene each of `sent` was aimed at, none for the one in front
localEventSink = proc (scene: Option[SceneId], event: string, payload: JsonNode, origin: EventOrigin) {.gcsafe.} =
  {.cast(gcsafe).}:
    if origin == eoPanel:
      doAssert event in [evRender, evRestart, evReboot], "the frame page's buttons alone speak as the panel"
      panelSent.add event
    else:
      doAssert origin == eoScene, "the panel speaks as a scene"
      sent.add((event, payload))
      sentTo.add scene

sceneSwitcherListing = proc (): seq[SwitcherEntry] {.nimcall, gcsafe.} =
  @[SwitcherEntry(id: "scenes/weather", name: "Weather")]

var problems: seq[string]
var logged: seq[JsonNode]
var logger = Logger(enabled: true)
logger.log = proc(payload: JsonNode) =
  let event = payload{"event"}.getStr()
  logged.add payload
  if "error" in event.toLowerAscii or payload{"level"}.getStr() == "error":
    problems.add($payload)
logger.enable = proc() = logger.enabled = true
logger.disable = proc() = logger.enabled = false

let frameConfig = FrameConfig(width: 480, height: 480, device: "pimoroni.hyperpixel4sq_touch",
  scalingMode: "cover", settings: %*{}, saveAssets: %*false)

const AppSource = staticRead("../sceneSettings/app.tsx")
let appNode = mapSourceNodeId("app").int
var shownId = SceneSettingsId ## the settings the helpers look at: the panel's, or a scene's own window's
proc target(): UiTarget = uiTarget(shownId, appNode, create = false)

var current: FrameScene ## the settings last drawn or sent to: its state says which fields its rows are
var made: seq[FrameScene] ## the settings a case made: let go when it ends

proc send(scene: FrameScene, event: string, payload: JsonNode) =
  current = scene
  runEvent(scene, ExecutionContext(scene: scene, event: event, payload: payload, loopIndex: 0, loopKey: ".",
    nextSleep: -1))

var lastSleep: float
proc drawSized(scene: FrameScene, w, h: int): Image =
  current = scene
  let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, image: newImage(w, h),
    hasImage: true, loopIndex: 0, loopKey: ".", nextSleep: -1)
  result = render(scene, context)
  lastSleep = context.nextSleep
  doAssert problems.len == 0, $problems

proc draw(scene: FrameScene): Image = scene.drawSized(480, 480)


proc newSettings(config: FrameConfig, id = SceneSettingsId): FrameScene =
  ## The settings as a host starts them: the export's init. Nothing of the
  ## one before stays, as on a frame that let that one go.
  shownId = id
  forgetUiTarget(id, appNode)
  logger.frameConfig = config
  result = systemSceneExport(id).init(id.SceneId, config, logger, %*{})
  current = result
  made.add result

proc letGo() =
  ## As a host lets a scene go: its interpreter and what its UI kept.
  for scene in made:
    cleanupSceneJs(InterpretedFrameScene(scene))
    forgetUiTarget(scene.id.string, appNode)
  made.setLen(0)
  current = nil

let previews = getEnv("FRAMEOS_SETTINGS_PREVIEWS")
proc preview(image: Image, name: string) =
  if previews.len > 0:
    createDir(previews)
    image.writeFile(previews / name & ".png")

proc tapAt(x, y: float32): JsonNode = %*{"x": x, "y": y, "pointerId": 1, "pointerType": "touch"}

# ------------------------------------------------------ the page drawn last
#
# The app's tree as the layout was built from it, each element with the key
# the layout gives it (ui/layout.nim `build`): a region is found by what the
# element it belongs to says.

const
  GearPath = "M20 9L21 3"
  CodePath = "M29.2 33.2"
  RefreshPath = "M24 8a16"
  MinusPath = "M10 21h28"
  PlusPath = "M21 10h6"
  EyePath = "M2 24Q24"
  Sections = ["Wi-Fi", "Bluetooth", "Display", "Layout", "Sounds", "Power", "Date and time", "Updates",
    "Managed by", "Service keys", "Local API", "About"]
  Unedited = ["node", "scene", "image"]

type El = object
  node: SvgNode
  key, parent: int

proc pageTree(): SvgNode =
  let t = target()
  if t.isNil or t.memo.isNil: nil else: t.memo.source

proc walk(els: var seq[El], node: SvgNode, key, parent: int) =
  els.add El(node: node, key: key, parent: parent)
  let me = els.high
  if node.tag == "select":
    return
  for i, child in node.children:
    if child.tag.len > 0:
      walk(els, child, (key * 31 + i + 1) and 0x3fff_ffff, me)

proc elements(): seq[El] =
  let tree = pageTree()
  if not tree.isNil:
    walk(result, tree, 0, -1)

proc attrOf(node: SvgNode, name: string): string =
  for (key, value) in node.attrs:
    if key == name: return value

proc ownText(node: SvgNode): string =
  for child in node.children:
    if child.tag.len == 0: result.add child.text

proc inside(els: seq[El], i, ancestor: int): bool =
  var at = i
  while at >= 0:
    if at == ancestor: return true
    at = els[at].parent

proc regionAt(els: seq[El], i: int): Option[UiRegion] =
  ## The region a tap on element `i` lands in: its own, else that of the
  ## nearest element around it that takes one.
  var at = i
  while at >= 0:
    for r in target().regions:
      if r.key == els[at].key and (r.handlers[ueClick] > 0 or r.handlers[uePointerDown] > 0 or r.field > 0):
        return some(r)
    at = els[at].parent

proc withText(text: string, nth = 0, within = -1): UiRegion =
  ## What a tap on the `nth` element saying `text` presses.
  let els = elements()
  var seen = 0
  for i, el in els:
    if ownText(el.node) == text and (within < 0 or els.inside(i, within)):
      let r = els.regionAt(i)
      if r.isSome:
        if seen == nth: return r.get()
        inc seen
  raise newException(ValueError, "nothing to press says " & text)

proc withIcon(path: string, nth = 0, within = -1): UiRegion =
  let els = elements()
  var seen = 0
  for i, el in els:
    if el.node.tag == "path" and attrOf(el.node, "d").startsWith(path) and (within < 0 or els.inside(i, within)):
      let r = els.regionAt(i)
      if r.isSome:
        if seen == nth: return r.get()
        inc seen
  raise newException(ValueError, "no icon " & path)

proc isField(node: SvgNode): bool = node.tag in ["input", "textarea", "select"]

proc holdsField(node: SvgNode): bool =
  ## A field's row: its box is its own child, or sits on a line with a button.
  for child in node.children:
    if child.isField: return true
    if child.tag == "div" and child.children.len > 0 and child.children[0].tag == "div" and
        child.children[0].children.len > 0 and child.children[0].children[0].isField:
      return true

proc rows(els: seq[El]): seq[int] =
  ## The fields' rows in the order drawn: a switch's, or a label over its box.
  for i, el in els:
    if el.node.tag != "div": continue
    let c = attrOf(el.node, "class")
    if "justify-between" in c or (c.startsWith("flex flex-col") and holdsField(el.node)):
      result.add i

proc picksScene(els: seq[El], row: int): bool =
  ## The select at the top of a scene's form, of the scene the form is of: no
  ## field of the scene's.
  let n = els[row].node
  n.children.len >= 2 and n.children[0].tag == "span" and ownText(n.children[0]) == "Scene" and
    n.children[1].tag == "select"

proc rowOf(els: seq[El], field: int): int =
  ## The row of the page's field number `field` (a scene's fields are numbered
  ## as the dispatcher handed them over, those it cannot edit included).
  var at = field
  let page = current.state{"page"}.getStr()
  let all = els.rows()
  if page != "frame":
    let fields = if page == "keys": current.state{"pageForm", "fields"} else: current.state{"fields"}
    at = 0
    for i in 0 ..< field:
      if fields[i].kind == JObject and fields[i]{"type"}.getStr() notin Unedited: inc at
    if page != "keys" and all.len > 0 and els.picksScene(all[0]): inc at
  if at >= all.len:
    raise newException(ValueError, "no field " & $field)
  all[at]

proc pressed(label: string, nth = 0): UiRegion =
  ## A button by what it says, or "Tap again" once it asked.
  try: withText(label, nth) except ValueError: withText("Tap again")

proc barRow(els: seq[El], bar: int): int =
  const Says = ["Brightness ", "Light ", "Light color ", "Volume "]
  for i, el in els:
    let said = ownText(el.node)
    if el.node.tag == "span" and said.startsWith(Says[bar]) and
        (said.len > Says[bar].len and (said[Says[bar].len].isDigit or said.endsWith("off"))):
      return el.parent
  raise newException(ValueError, "no bar " & $bar)

proc regionWith(handler: int): UiRegion =
  ## The region the Nim scene numbered `handler` (its H and A constants), on
  ## the page the app drew.
  let els = elements()
  case handler
  of 0: (try: withText("Back") except ValueError: withText("Cancel"))
  of 1: withText("Save")
  of 2: withIcon(GearPath)
  of 3: withIcon(CodePath)
  of 1000 .. 1999:
    let row = els.rowOf(handler - 1000)
    for i, el in els:
      if el.node.tag in ["input", "textarea"] and els.inside(i, row):
        return els.regionAt(i).get()
    raise newException(ValueError, "no text field " & $handler)
  of 2000 .. 2999:
    let r = els.regionAt(els.rowOf(handler - 2000))
    if r.isNone: raise newException(ValueError, "no switch " & $handler)
    r.get()
  of 3000 .. 3999: withIcon(EyePath, within = els.rowOf(handler - 3000))
  of 20000: withIcon(RefreshPath)
  of 20001: withText("Render again")
  of 20002: pressed("Restart FrameOS")
  of 20003: pressed("Reboot")
  of 20005: withText("Check for updates")
  of 20006: pressed("Install update")
  of 20007: pressed("Update scenes")
  of 20008: (try: withText("Link to cloud") except ValueError: withText("Try again"))
  of 20009: withText("Link to backend")
  of 20010, 20014: withText("Cancel")
  of 20011: withText("Change address")
  of 20012: withText("Unlink")
  of 20013: pressed("Unlink")
  of 20015: withText("Current scene")
  of 20018: withText("Pair a keyboard or mouse")
  of 20019: withText("Stop")
  of 20020: withText("App settings")
  of 20021 .. 20026:
    let step = handler - 20021
    withIcon(if step mod 2 == 1: PlusPath else: MinusPath, within = els.barRow(step div 2))
  of 20030 .. 20041: withText(Sections[handler - 20030])
  of 20100 .. 20199:
    var seen = 0
    for i, el in els:
      if ownText(el.node) in ["Forget", "Tap again"]:
        if seen == handler - 20100: return els.regionAt(i).get()
        inc seen
    raise newException(ValueError, "no device " & $handler)
  of 20200 .. 20299: withText("Pair", handler - 20200)
  else:
    # The layout's own: a key of the keyboard, an option of an open list.
    for r in target().regions:
      if r.handlers[ueClick] == handler + 1 or r.handlers[ueChange] == handler + 1:
        return r
    raise newException(ValueError, "no region for handler " & $handler)

proc has(handler: int): bool =
  try: (discard regionWith(handler); true) except ValueError: false

proc hasGear(): bool = has(2)

proc tap(scene: FrameScene, r: UiRegion) =
  scene.send("tap", tapAt(r.x + r.w / 2, r.y + r.h / 2))

proc selects(): seq[UiRegion] = target().regions.filterIt(it.field == 4)

proc key(code: int): UiRegion =
  ## A key of the keyboard on the screen.
  for r in target().regions:
    if r.handlers[ueClick] == KeyBase + code + 1: return r
  raise newException(ValueError, "no key " & $code)

proc scrollTo(scene: FrameScene, y: float32, w = 480, h = 480) =
  ## The list that scrolls, at `y` (clamped to its end), as a finger would leave it.
  for r in target().regions:
    if r.scrollY > 0:
      target().input.scrollTo(r.key, 0, min(y, r.scrollY.float32))
  discard scene.drawSized(w, h)

proc scrollToEnd(scene: FrameScene) = scene.scrollTo(10000)

const
  SWifi = 0
  SBluetooth = 1
  SDisplay = 2
  SLayout = 3
  SSounds = 4
  SPower = 5
  SClock = 6
  SUpdates = 7
  SPlane = 8
  SKeys = 9
  SLocalApi = 10
  SAbout = 11
  RowOf = 20000 + 30
  CurrentScene = 20000 + 15

proc shown(handler: int): bool =
  ## Whether a region with `handler` is there and its middle is in sight.
  try:
    let r = regionWith(handler)
    let cy = r.y + r.h / 2
    r.visible[1] <= cy and cy < r.visible[3]
  except ValueError: false

proc openSection(scene: FrameScene, section: int, w = 480, h = 480) =
  ## A section of the frame page, from its row on the list, scrolled to where
  ## the row shows.
  discard scene.drawSized(w, h)
  doAssert scene.state{"section"}.getInt(-1) == -1, "not on the list: " & $scene.state{"section"}
  var y = 0'f32
  while not shown(RowOf + section) and y < 4000:
    scene.scrollTo(y, w, h)
    y += 100
  scene.tap(regionWith(RowOf + section))
  discard scene.drawSized(w, h)
  doAssert scene.state{"section"}.getInt(-1) == section, "section " & $section & " did not open"

proc texts(node: SvgNode): string =
  ## Every text the page's tree holds, a line each, one after the other.
  if node.isNil: return
  if node.text.len > 0:
    result.add node.text & "\n"
  for child in node.children:
    result.add texts(child)

proc words(scene: FrameScene, w = 480, h = 480): string =
  ## The page as it is now, drawn on `w` x `h`: every text of it.
  discard scene.drawSized(w, h)
  texts(pageTree())

proc opened(config: FrameConfig, state: JsonNode, id = SceneSettingsId): FrameScene =
  ## The settings as the dispatcher opens them: the switch with what it read
  ## off the scene they were opened from, then "open".
  result = newSettings(config, id)
  current = result
  result.send("setCurrentScene", %*{"sceneId": id, "state": state})
  result.send("open", %*{"sceneId": id})


proc tree(scene: FrameScene, w, h: int, paper: bool, name: string, info: JsonNode = nil): SvgNode =
  ## The page as it is now on `w` x `h`: the tree the layout was built from.
  discard scene.drawSized(w, h)
  pageTree()

proc barRegion(bar: int): UiRegion =
  ## The bar a finger drags: the brightness, the light, its color.
  let els = elements()
  let row = els.barRow(bar)
  for i, el in els:
    if attrOf(el.node, "look") == "field" and els.inside(i, row):
      return els.regionAt(i).get()
  raise newException(ValueError, "no bar " & $bar)

proc hasBar(bar: int): bool =
  try: (discard barRegion(bar); true) except ValueError: false

proc firstSwitch(): int =
  ## The first switch of the page, as the number its row has.
  let els = elements()
  for at, row in els.rows():
    if "justify-between" in attrOf(els[row].node, "class"): return 2000 + at
  raise newException(ValueError, "no switch")

var failures: seq[string]
let only = getEnv("FRAMEOS_SETTINGS_ONLY") ## the cases to run, by a part of their names, a comma apart
template check(name: string, body: untyped) =
  ## A case: what fails in it is told at the end, and the next one runs.
  block:
    try:
      if only.len == 0 or only.split(',').anyIt(it in name):
        body
    except Exception as e:
      failures.add name & ": " & e.msg.splitLines()[0 .. min(3, e.msg.splitLines().high)].join(" | ")
      echo "FAILED ", failures[^1][0 .. min(1500, failures[^1].high)]
      problems.setLen(0)
      sent.setLen(0)
      frameSettingsRead = nil
      frameSettingsApply = nil
      frameSettingsAction = nil
    finally:
      letGo()

check "the_form":
  # What the dispatcher hands it: the scene's public fields, their values.
  let scene = opened(frameConfig, %*{
    "from": "scenes/weather",
    "fields": [
      {"name": "city", "label": "City", "type": "string", "placeholder": "Where?", "secret": false},
      {"name": "days", "label": "Days", "type": "integer", "placeholder": "", "secret": false},
      {"name": "metric", "label": "Metric units", "type": "boolean", "placeholder": "", "secret": false},
      {"name": "theme", "label": "Theme", "type": "string", "placeholder": "", "secret": false,
        "options": [{"value": "dark", "label": "Dark"}, {"value": "light", "label": "Light"}]},
      {"name": "picture", "label": "Picture", "type": "image", "placeholder": "", "secret": false},
      {"name": "apiKey", "label": "API key", "type": "string", "placeholder": "", "secret": true}],
    "values": {"city": "Oslo", "days": 3, "metric": true, "theme": "dark", "apiKey": "k"}})
  var image = scene.draw()
  image.preview("settings")
  # A field per editable field (an image is not one), a switch, a select box,
  # Cancel and Save.
  var fields = 0
  for r in target().regions:
    if r.field in 1'u8 .. 3'u8: inc fields
  doAssert fields == 3, $fields # city, days, the API key
  doAssert regionWith(1000 + 1).field == 3 # days: a number pad
  discard regionWith(2000 + 2) # the switch
  doAssert selects().len == 1 # the theme
  # Type into the city: a tap on it, the keyboard up, then "s".
  scene.tap(regionWith(1000))
  image = scene.draw()
  doAssert target().input.keyboard
  image.preview("settings-keyboard")
  sent.setLen(0)
  scene.tap(key(ord('s')))
  doAssert scene.state["values"]["city"].getStr() == "Oslos", $scene.state["values"]
  doAssert sent.len == 1 and sent[0][0] == "render", $sent
  discard scene.draw()
  # Enter: the keyboard goes; the switch and a choice.
  scene.tap(key(ord(kEnter)))
  discard scene.draw()
  doAssert not target().input.keyboard
  scene.tap(regionWith(2000 + 2))
  discard scene.draw()
  scene.tap(selects()[0])
  discard scene.draw()
  scene.tap(regionWith(OptionBase + 1)) # "Light"
  image = scene.draw()
  image.preview("settings-changed")
  # Save: back to the scene with every value as its state holds it.
  sent.setLen(0)
  scene.tap(regionWith(1))
  doAssert sent.len >= 1 and sent[0][0] == evSetCurrentScene, $sent
  let saved = sent[0][1]
  doAssert saved["sceneId"].getStr() == "scenes/weather"
  doAssert saved["state"] == %*{"city": "Oslos", "days": 3, "metric": false, "theme": "light", "apiKey": "k"},
    $saved["state"]
  # Cancel: back without them.
  sent.setLen(0)
  scene.tap(regionWith(0))
  doAssert sent.len >= 1 and sent[0][0] == evSceneSettings and sent[0][1].len == 0, $sent
  # Closed and opened again by name: it knows nothing, and says so; no field
  # has the keyboard and the list is at its top.
  scene.tap(regionWith(1000))
  discard scene.draw()
  doAssert target().input.keyboard
  scene.send("close", %*{})
  doAssert scene.state{"from"}.getStr() == "" and scene.state{"fields"}.getElems().len == 0, $scene.state
  doAssert "No scene is showing." in scene.words()
  doAssert not target().input.keyboard and target().input.focus == 0

var scenesRead: seq[string] ## the scenes the form asked for, other than the one it was opened over
proc sceneUnworn(id: string): FrameScene {.nimcall, gcsafe.} =
  ## types.layoutToWear, as the interpreter's for a scene the frame does not
  ## show: its public fields, seeded and with what it saved over them.
  {.cast(gcsafe).}:
    scenesRead.add id
    if id == "scenes/photos":
      result = InterpretedFrameScene(id: id.SceneId, state: %*{"album": "Summer", "shuffle": true},
        publicStateFields: @[StateField(name: "album", label: "Album", fieldType: "string"),
          StateField(name: "shuffle", label: "Shuffle", fieldType: "boolean")])
    elif id == "scenes/clock":
      result = InterpretedFrameScene(id: id.SceneId, state: %*{}, publicStateFields: @[])

proc saveLit(): bool =
  ## Whether Save says there is something to save: lit, on an LCD.
  for el in elements():
    if ownText(el.node) == "Save": return "bg-sky-600" in attrOf(el.node, "class")

check "the_form_picks_the_scene":
  # docs/scene-settings.md "Another scene": the scene's form has the scene it
  # is of at its top where the frame has more than one, to pick another. Its
  # fields come in place of the last one's with what it would start with, and
  # Save goes there with what was edited of them; the scene it was opened
  # over gets its own back as they were left.
  frameSettingsRead = nil
  layoutToWear = sceneUnworn
  scenesRead.setLen(0)
  sceneSwitcherListing = proc (): seq[SwitcherEntry] {.nimcall, gcsafe.} =
    @[SwitcherEntry(id: "scenes/weather", name: "Weather"), SwitcherEntry(id: "scenes/photos", name: "Photos"),
      SwitcherEntry(id: "scenes/clock", name: "Clock"), SwitcherEntry(id: "my-editor", name: "Code editor")]
  let handed = %*{
    "from": "scenes/weather",
    "fields": [{"name": "city", "label": "City", "type": "string", "placeholder": "Where?", "secret": false}],
    "values": {"city": "Oslo"}}
  proc pick(scene: FrameScene, row: int) =
    ## The scene select's list open, and its option `row` (from 0) tapped.
    discard scene.draw()
    scene.tap(selects()[0])
    discard scene.draw()
    scene.tap(regionWith(OptionBase + row))
    discard scene.draw()
  try:
    let scene = opened(frameConfig, handed)
    var image = scene.draw()
    image.preview("settings-scene-picker")
    # The select first, holding the scene it was opened over; its fields under it.
    doAssert selects().len == 1 and selects()[0].y + selects()[0].h <= regionWith(1000).y
    doAssert "Weather\nSave\nScene\n" in texts(pageTree()), texts(pageTree())
    doAssert not saveLit() and scenesRead.len == 0
    # An edit, then another scene picked: its fields in place of these, with
    # what it would start with, the header its name, and Save lit, as Save
    # goes there.
    scene.tap(regionWith(1000))
    discard scene.draw()
    scene.tap(key(ord('s')))
    scene.tap(key(ord(kEnter)))
    scene.pick(1)
    doAssert scene.state{"picked"}.getStr() == "scenes/photos" and scenesRead == @["scenes/photos"], $scene.state
    doAssert scene.state["values"] == %*{"album": "Summer", "shuffle": true}, $scene.state["values"]
    let words = scene.words()
    doAssert "Photos\nSave\nScene\n" in words and "Album" in words and "Shuffle" in words and "City" notin words,
      words
    doAssert saveLit()
    image = scene.draw()
    image.preview("settings-scene-picked")
    # The code button opens the picked scene's code.
    sent.setLen(0)
    scene.tap(regionWith(3))
    doAssert sent.len >= 1 and sent[0][1] == %*{"sceneId": "my-editor", "state": {"open": "scenes/photos"}}, $sent
    scene.state["wentBack"] = newJNull()
    # Save: to that scene, with what was edited of its fields alone.
    discard scene.draw()
    scene.tap(regionWith(2000 + 1))
    discard scene.draw()
    sent.setLen(0)
    scene.tap(regionWith(1))
    doAssert sent.len >= 1 and sent[0][0] == evSetCurrentScene, $sent
    doAssert sent[0][1] == %*{"sceneId": "scenes/photos", "state": {"shuffle": false}}, $sent[0][1]
    # The scene it was opened over picked again: its own back, the edit too,
    # and Save is its own again, every value.
    let again = opened(frameConfig, handed)
    discard again.draw()
    again.tap(regionWith(1000))
    discard again.draw()
    again.tap(key(ord('s')))
    again.tap(key(ord(kEnter)))
    again.pick(1)
    again.pick(0)
    doAssert again.state{"picked"}.kind == JNull and again.state{"stash"}.kind == JNull, $again.state
    doAssert again.state["values"] == %*{"city": "Oslos"} and again.state["edited"] == %*{"city": true},
      $again.state
    doAssert "Weather\nSave\nScene\n" in again.words() and saveLit()
    sent.setLen(0)
    again.tap(regionWith(1))
    doAssert sent.len >= 1 and sent[0][1] == %*{"sceneId": "scenes/weather", "state": {"city": "Oslos"}}, $sent
    # A scene with no settings says so under the select, and Save goes there.
    let none = opened(frameConfig, handed)
    none.pick(2)
    doAssert "This scene has no settings." in none.words() and saveLit()
    sent.setLen(0)
    none.tap(regionWith(1))
    doAssert sent.len >= 1 and sent[0][1] == %*{"sceneId": "scenes/clock", "state": {}}, $sent
    # Cancel goes back to the scene it was opened over, nothing saved.
    let cancel = opened(frameConfig, handed)
    cancel.pick(1)
    sent.setLen(0)
    cancel.tap(regionWith(0))
    doAssert sent.len >= 1 and sent[0][0] == evSceneSettings and sent[0][1].len == 0, $sent
    # Closed and opened again: the scene it is opened over, nothing picked.
    cancel.send("close", %*{})
    doAssert cancel.state{"picked"}.isNil or cancel.state{"picked"}.kind == JNull, $cancel.state
    letGo()
    # On a desktop a scene's settings are a window of their own: no select.
    builtInScenesStay = true
    let window = opened(frameConfig, handed, settingsWindowId("scenes/weather"))
    discard window.draw()
    doAssert selects().len == 0
    builtInScenesStay = false
    letGo()
    # A frame with one scene has nothing to pick.
    sceneSwitcherListing = proc (): seq[SwitcherEntry] {.nimcall, gcsafe.} =
      @[SwitcherEntry(id: "scenes/weather", name: "Weather")]
    let one = opened(frameConfig, handed)
    discard one.draw()
    doAssert selects().len == 0 and "Scene\n" notin texts(pageTree())
    sent.setLen(0)
    echo "picking the scene ok"
  finally:
    builtInScenesStay = false
    layoutToWear = nil
    sceneSwitcherListing = proc (): seq[SwitcherEntry] {.nimcall, gcsafe.} =
      @[SwitcherEntry(id: "scenes/weather", name: "Weather")]
    letGo()

check "a_press_on_a_button_is_that_buttons_too":
  # The settings hear every press, to know somebody is there, so the whole of
  # them takes one. A board that runs its own scene is still told each
  # button's own box before that, which it lights under the finger before any
  # render (the Nim form's map said them, 2026-12-17). The map a plane sends
  # has no word for an element and stays the one entry.
  let scene = opened(frameConfig, %*{
    "from": "scenes/weather",
    "fields": [
      {"name": "metric", "label": "Metric units", "type": "boolean", "placeholder": "", "secret": false},
      {"name": "city", "label": "City", "type": "string", "placeholder": "", "secret": false}],
    "values": {"metric": true, "city": "Oslo"}})
  discard scene.draw()
  let whole = [0'f32, 0, 480, 480]
  let sent = pressMap(scene, 480, 480)
  doAssert sent.len == 1 and sent[0].taken and not sent[0].element and sent[0].box == whole, $sent
  let map = pressMap(scene, 480, 480, elements = true)
  doAssert map.len >= 4, $map # the switch, the field, Cancel and Save at least, then the whole
  doAssert map[^1].taken and not map[^1].element and map[^1].box == whole, $map[^1]
  for entry in map[0 ..< map.high]:
    doAssert entry.taken and entry.element, $entry
  let save = withText("Save")
  var lit = false
  for entry in map:
    if save.x + save.w / 2 >= entry.box[0] and save.y + save.h / 2 >= entry.box[1] and
        save.x + save.w / 2 < entry.box[2] and save.y + save.h / 2 < entry.box[3]:
      # The first entry a press lands in answers: Save's own box, not the page.
      lit = entry.element and entry.box[2] - entry.box[0] < 480
      break
  doAssert lit, $map
  # Cut short, it loses buttons' boxes and never the entry behind them: a
  # press on one left out is still taken.
  let cut = panelPressMap(scene, 480, 480, 0, "", 3, elements = true)
  doAssert cut.len == 3 and cut[0].element and cut[1].element, $cut
  doAssert cut[2].taken and not cut[2].element and cut[2].x1 - cut[2].x0 == 480 and cut[2].y1 - cut[2].y0 == 480, $cut

check "a_secret_field_has_an_eye":
  # A password typed blind on a frame's keyboard: the eye on its line shows
  # what is typed, and hides it again. The Wi-Fi password on the frame page
  # is one.
  let scene = opened(frameConfig, %*{
    "from": "scenes/weather",
    "fields": [
      {"name": "city", "label": "City", "type": "string", "placeholder": "", "secret": false},
      {"name": "apiKey", "label": "API key", "type": "string", "placeholder": "", "secret": true}],
    "values": {"city": "Oslo", "apiKey": "k"}})
  discard scene.draw()
  doAssert not has(3000 + 0), "no eye on a plain field"
  scene.tap(regionWith(1000 + 1))
  discard scene.draw()
  doAssert target().input.secret, "typed blind first"
  scene.tap(regionWith(3000 + 1))
  doAssert scene.state{"shown"}.getStr() == "apiKey", $scene.state
  var image = scene.draw()
  image.preview("settings-secret-shown")
  scene.tap(regionWith(1000 + 1))
  discard scene.draw()
  doAssert not target().input.secret, "shown"
  scene.tap(regionWith(3000 + 1))
  doAssert scene.state{"shown"}.getStr() == "", $scene.state
  scene.tap(regionWith(1000 + 1))
  discard scene.draw()
  doAssert target().input.secret, "hidden again"
  scene.send("close", %*{})

check "a_number_that_is_no_number_is_not_saved":
  let scene = opened(frameConfig, %*{"from": "scenes/weather",
    "fields": [{"name": "days", "label": "Days", "type": "float"}], "values": {"days": "three"}})
  discard scene.draw()
  sent.setLen(0)
  scene.tap(regionWith(1))
  doAssert sent[0][1]["state"] == newJObject(), $sent[0][1]

check "a_key_held_shows_its_accents":
  # A key held on the keyboard on the screen (the dispatcher's longPress,
  # while the finger is down) shows its symbol and accented forms above it;
  # a tap on one types it into the field (docs/jsx-ui.md "Fields and the keyboard").
  let scene = opened(frameConfig, %*{
    "from": "scenes/weather",
    "fields": [{"name": "city", "label": "City", "type": "string", "placeholder": "", "secret": false}],
    "values": {"city": "Oslo"}})
  discard scene.draw()
  scene.tap(regionWith(1000))
  discard scene.draw()
  let held = key(ord('e'))
  scene.send("longPress", tapAt(held.x + held.w / 2, held.y + held.h / 2))
  doAssert target().input.accents == ord('e')
  let image = scene.draw()
  image.preview("settings-accents")
  var forms: seq[UiRegion]
  for r in target().regions:
    if r.handlers[ueClick] - 1 >= AccentBase and r.handlers[ueClick] - 1 < OptionBase: forms.add r
  doAssert forms.len == 8, $forms.len # its symbol, 3, then è é ê ë ē ė ę
  doAssert forms[0].y + forms[0].h < held.y
  scene.tap(forms[2])
  doAssert scene.state["values"]["city"].getStr() == "Osloé", $scene.state["values"]
  doAssert target().input.accents == 0
  discard scene.draw()

check "back_takes_the_keyboard_away_then_the_form":
  # The frame's `back` (a swipe in from the left), as on a phone: with a
  # field's keyboard up it puts that away and stays; then it closes, unsaved.
  let scene = opened(frameConfig, %*{"from": "scenes/weather",
    "fields": [{"name": "city", "label": "City", "type": "string"}], "values": {"city": "Oslo"}})
  discard scene.draw()
  scene.tap(regionWith(1000))
  discard scene.draw()
  doAssert target().input.keyboard
  sent.setLen(0)
  scene.send(evBack, %*{})
  doAssert not target().input.keyboard
  doAssert sent.len == 1 and sent[0][0] == evRender, $sent
  discard scene.draw()
  sent.setLen(0)
  scene.send(evBack, %*{})
  doAssert sent.len == 1 and sent[0][0] == evSceneSettings and sent[0][1].len == 0, $sent
  scene.send("close", %*{})

check "options_are_a_select_box":
  # A scene's field with options is a select box, its options strings as well
  # as {value, label}.
  let scene = opened(frameConfig, %*{"from": "scenes/weather",
    "fields": [{"name": "city", "label": "City", "type": "select",
      "options": ["Oslo", "Riga", "Kyiv", "Lima", "Bern", "Baku"]}],
    "values": {"city": "Riga"}})
  var image = scene.draw()
  image.preview("settings-select")
  scene.tap(selects()[0])
  image = scene.draw()
  image.preview("settings-select-open")
  scene.tap(regionWith(OptionBase + 2))
  image = scene.draw()
  image.preview("settings-select-picked")
  sent.setLen(0)
  scene.tap(regionWith(1))
  doAssert sent[0][1]["state"] == %*{"city": "Kyiv"}, $sent
  scene.send("close", %*{})

check "a_long_list_stays_on_the_screen":
  # Fifty-eight options under four fields: the list opens above the select,
  # on the screen, and scrolls. `back` closes it and leaves the panel up.
  var fields = %*[{"name": "a", "label": "A", "type": "string"}, {"name": "b", "label": "B", "type": "string"},
    {"name": "c", "label": "C", "type": "string"}]
  var names = newJArray()
  for i in 1 .. 58:
    names.add %("Network " & $i)
  fields.add %*{"name": "wifi", "label": "Network", "type": "select", "options": names,
    "placeholder": "Choose a network"}
  let scene = opened(frameConfig, %*{"from": "scenes/weather", "fields": fields, "values": {"wifi": "Network 40"}})
  discard scene.draw()
  let select = selects()[0]
  scene.tap(select)
  var image = scene.draw()
  image.preview("settings-select-many")
  let options = target().regions.filterIt(it.handlers[ueClick] > OptionBase)
  doAssert options.len > 0
  for r in options:
    doAssert r.visible[1] >= 8 and r.visible[3] <= 472, $r.visible
    doAssert r.visible[3] <= select.visible[1], "above the select"
  doAssert options.anyIt(it.handlers[ueClick] == OptionBase + 39 + 1), "what it holds is in sight"
  sent.setLen(0)
  scene.send(evBack, %*{})
  discard scene.draw()
  doAssert target().input.open == 0
  doAssert sent.allIt(it[0] != evSceneSettings), "the panel stays up: " & $sent
  scene.send("close", %*{})

check "e_paper_black_on_white":
  let paper = FrameConfig(width: 480, height: 480, device: "pimoroni.inky_impression_7", scalingMode: "cover",
    settings: %*{}, saveAssets: %*false)
  let scene = opened(paper, %*{"from": "scenes/weather",
    "fields": [{"name": "city", "label": "City", "type": "select", "options": ["Oslo", "Riga", "Kyiv"]}],
    "values": {"city": "Riga"}})
  discard scene.draw()
  scene.tap(selects()[0])
  let image = scene.draw()
  image.preview("settings-select-paper")
  doAssert target().input.open > 0
  scene.send("close", %*{})

check "a_string_option_shows_itself":
  proc drawn(held: string): Image =
    let scene = opened(frameConfig, %*{"from": "scenes/weather",
      "fields": [{"name": "city", "label": "City", "type": "select", "options": ["Oslo", "Riga"]}],
      "values": {"city": held}})
    result = scene.draw()
    scene.send("close", %*{})
  doAssert drawn("Riga").data != drawn("none of them").data, "the select box shows the option it holds"

check "a_few_options_as_a_select_box_too":
  # Whatever the count, and without a label an option shows its value.
  let scene = opened(frameConfig, %*{"from": "scenes/weather",
    "fields": [{"name": "city", "label": "City", "type": "select",
      "options": [{"value": "oslo"}, {"value": "riga", "label": "Riga"}]}],
    "values": {"city": "riga"}})
  discard scene.draw()
  scene.tap(selects()[0])
  discard scene.draw()
  scene.tap(regionWith(OptionBase + 0))
  discard scene.draw()
  sent.setLen(0)
  scene.tap(regionWith(1))
  doAssert sent[0][1]["state"] == %*{"city": "oslo"}, $sent
  scene.send("close", %*{})

check "nothing_to_set":
  let scene = opened(frameConfig, %*{"from": "scenes/weather", "fields": [], "values": {}})
  let image = scene.draw()
  image.preview("settings-empty")
  doAssert "This scene has no settings." in texts(pageTree())

check "glass_with_rounded_corners_keeps_the_form_and_the_keyboard_clear_of_them":
  # The ESP-Mosaico's AMOLED (76 px corners), the CrowPanel watch's IPS
  # (66 px on 240x296) and the Waveshare 2.06" watch's AMOLED (114 px on
  # 410x502): Cancel and Save where the glass is at their top, the
  # rows and the keyboard's keys clear of the corners, the end of the list too.
  for (device, w, h, radius) in [("amoled.co5300_480x480", 480, 480, 76), ("lcd.gc9309_240x296", 240, 296, 66),
      ("amoled.co5300_410x502", 410, 502, 114)]:
    let config = FrameConfig(width: w, height: h, device: device, scalingMode: "cover", settings: %*{},
      saveAssets: %*false)
    var fields = newJArray()
    var values = newJObject()
    for i in 0 ..< 12:
      fields.add %*{"name": "f" & $i, "label": "Field " & $i, "type": "string", "placeholder": "", "secret": false}
      values["f" & $i] = %("value " & $i)
    let scene = opened(config, %*{"from": "scenes/weather", "fields": fields, "values": values})
    proc clear(where: string) =
      for r in target().regions:
        if r.handlers[ueClick] - 1 == KeyBase or r.visible[0] >= r.visible[2] or r.visible[1] >= r.visible[3]:
          continue # the keyboard's own box (a tap between its keys), or scrolled out of sight
        if r.handlers[ueClick] == 0 and r.field == 0 and r.handlers[uePointerDown] == 0:
          continue # nothing a touch does anything to
        if r.visible[3] >= float32(h - 1) and r.y + r.h > r.visible[3]:
          continue # cut by the bottom edge while the list is scrolled part way
        if r.y < float32(h div 6) and r.w >= r.h:
          # The header's buttons are pills: each round end inside the arc.
          let half = r.h / 2
          for cx in [r.x + half, r.x + r.w - half]:
            let kx = clamp(cx, radius.float32, float32(w - radius))
            let ky = clamp(r.y + half, radius.float32, float32(h - radius))
            doAssert hypot(cx - kx, r.y + half - ky) + half <= radius.float32 + 1,
              where & ": a button's end reaches a corner " & $r
          continue
        for (x, y) in [(r.visible[0], r.visible[1]), (r.visible[2] - 1, r.visible[1]),
            (r.visible[0], r.visible[3] - 1), (r.visible[2] - 1, r.visible[3] - 1)]:
          let dx = min(int(x), w - 1 - int(x))
          let dy = min(int(y), h - 1 - int(y))
          doAssert dx >= cornerCut(radius, dy), where & ": a region reaches a corner at " & $(x, y) & " " & $r
    var image = scene.drawSized(w, h)
    image.preview("settings-corners-" & $w & "x" & $h)
    clear(device & ": the form")
    scene.scrollTo(10000, w, h)
    image = scene.drawSized(w, h)
    image.preview("settings-corners-" & $w & "x" & $h & "-end")
    clear(device & ": the end of the form")
    scene.scrollTo(0, w, h)
    discard scene.drawSized(w, h)
    scene.tap(regionWith(1000))
    image = scene.drawSized(w, h)
    doAssert target().input.keyboard
    image.preview("settings-corners-" & $w & "x" & $h & "-keyboard")
    clear(device & ": the keyboard")
    letGo()

check "a_round_panel_keeps_the_form_and_the_keyboard_on_the_glass":
  # The HyperPixel 2.1" Round: only the circle inscribed in its 480x480 shows
  # and takes a touch. Every region the form hit-tests and every pixel it
  # draws stays RoundInset in from the rim, with the keyboard down and up.
  let roundConfig = FrameConfig(width: 480, height: 480, device: "pimoroni.hyperpixel2r",
    scalingMode: "cover", settings: %*{}, saveAssets: %*false)
  let scene = opened(roundConfig, %*{
    "from": "scenes/weather",
    "fields": [
      {"name": "city", "label": "City", "type": "string", "placeholder": "Where?", "secret": false},
      {"name": "metric", "label": "Metric units", "type": "boolean", "placeholder": "", "secret": false},
      {"name": "theme", "label": "Theme", "type": "string", "placeholder": "", "secret": false,
        "options": [{"value": "dark", "label": "Dark"}, {"value": "light", "label": "Light"}]},
      {"name": "notes", "label": "Notes", "type": "text", "placeholder": "", "secret": false}],
    "values": {"city": "Oslo", "metric": true, "theme": "dark", "notes": ""}})
  proc onTheGlass(image: Image, where: string) =
    for r in target().regions:
      if r.handlers[ueClick] - 1 == KeyBase or r.visible[0] >= r.visible[2] or r.visible[1] >= r.visible[3]:
        continue # the keyboard's own box (a tap between its keys), or scrolled out of sight
      if r.handlers[ueClick] == 0 and r.field == 0 and r.handlers[uePointerDown] == 0:
        continue # nothing a touch does anything to
      for (x, y) in [(r.visible[0], r.visible[1]), (r.visible[2] - 1, r.visible[1]),
          (r.visible[0], r.visible[3] - 1), (r.visible[2] - 1, r.visible[3] - 1)]:
        doAssert insideRound(480, 480, int(x), int(y), RoundInset),
          where & ": a region reaches off the glass at " & $(x, y) & " " & $r
    let background = image[0, 0]
    for y in 0 ..< 480:
      for x in 0 ..< 480:
        if not insideRound(480, 480, x, y, RoundInset):
          doAssert image[x, y] == background, where & ": drawn off the glass at " & $(x, y)
  var image = scene.draw()
  image.preview("settings-round")
  image.onTheGlass("the form")
  # The city gets the keyboard: it sits on the circle's lower half, and the
  # list ends above it.
  scene.tap(regionWith(1000))
  image = scene.draw()
  doAssert target().input.keyboard
  image.preview("settings-round-keyboard")
  image.onTheGlass("the keyboard")
  var keys = 0
  for r in target().regions:
    if r.handlers[ueClick] - 1 > KeyBase: inc keys
  doAssert keys >= 30, $keys
  sent.setLen(0)
  scene.tap(key(ord('s')))
  doAssert scene.state["values"]["city"].getStr() == "Oslos", $scene.state["values"]
  # The numbers too.
  scene.tap(key(ord(kSymbols)))
  image = scene.draw()
  image.onTheGlass("the symbols")
  # Save is still there with the keyboard up.
  sent.setLen(0)
  scene.tap(regionWith(1))
  doAssert sent.len >= 1 and sent[0][0] == evSetCurrentScene, $sent

check "a_field_may_be_called_anything":
  let scene = opened(frameConfig, %*{"from": "scenes/weather",
    "fields": [
      {"name": "typing", "label": "Typing", "type": "string"},
      {"name": "city", "label": "City", "type": "select",
        "options": ["Oslo", "Riga", "Kyiv", "Lima", "Bern", "Baku"]}],
    "values": {"typing": "kept", "city": "Riga"}})
  discard scene.draw()
  scene.tap(selects()[0])
  discard scene.draw()
  scene.tap(regionWith(OptionBase + 2))
  discard scene.draw()
  sent.setLen(0)
  scene.tap(regionWith(1))
  doAssert sent[0][1]["state"] == %*{"typing": "kept", "city": "Kyiv"}, $sent

check "the_page_follows_the_frames_scale":
  # The frame's render scale, as its scenes have it: at 1.5 the page is laid
  # out on 320 px and drawn half as large again; the pointer is divided back.
  # It stops at 3/4 and at a layout of 160 px: every step offered draws larger.
  proc atScale(scale: float): FrameScene =
    let config = FrameConfig(width: 480, height: 480, device: "pimoroni.hyperpixel4sq_touch",
      scalingMode: "cover", settings: %*{}, saveAssets: %*false, renderScale: scale)
    opened(config, %*{"from": "scenes/weather",
      "fields": [{"name": "city", "label": "City", "type": "string"}], "values": {"city": "Oslo"}})
  let sky = rgbx(0x02, 0x84, 0xc7, 255)
  var scene = atScale(1.5)
  var image = scene.draw()
  image.preview("settings-scaled")
  doAssert abs(target().scale - 1.5) < 0.01
  let save = regionWith(1)
  # Nothing changed yet: Save is not lit.
  doAssert image[int((save.x + 4) * 1.5), int((save.y + save.h / 2) * 1.5)] != sky
  # A tap where Save is drawn, its box times the scale, saves.
  sent.setLen(0)
  scene.send("tap", tapAt((save.x + save.w / 2) * 1.5, (save.y + save.h / 2) * 1.5))
  doAssert sent.len >= 1 and sent[0][0] == evSetCurrentScene, $sent
  scene.send("close", %*{})
  # An edit lights it.
  scene = atScale(1.0)
  discard scene.draw()
  scene.send("textInput", %*{"text": "x"}) # nothing focused: no edit
  scene.tap(regionWith(1000 + 0))
  discard scene.draw()
  scene.tap(key(ord('x')))
  image = scene.draw()
  let lit = regionWith(1)
  doAssert image[int(lit.x + 4), int(lit.y + lit.h / 2)] == sky
  scene.send("close", %*{})
  for (asked, drawn) in [(0.25, 0.75), (2.0, 2.0), (3.0, 3.0), (4.0, 3.0)]:
    scene = atScale(asked)
    discard scene.draw()
    doAssert abs(target().scale - drawn) < 0.01, $asked & " drew at " & $target().scale
    scene.send("close", %*{})
  # A 800x480 panel both ways up: Back, Save and the Scale field are on it at
  # every step, so the page can always set the scale back.
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}: %*{"rotate": 0, "renderScale": 0, "version": "2026.12.8"}
  for (w, h) in [(800, 480), (480, 800)]:
    for asked in [1.5, 2.0, 2.5, 3.0]:
      let at = $asked & " on " & $w & "x" & $h
      let config = FrameConfig(width: w, height: h, device: "waveshare.EPD_3in97", scalingMode: "cover",
        settings: %*{}, saveAssets: %*false, renderScale: asked)
      scene = opened(config, %*{"from": "scenes/weather", "opened": "frame"})
      scene.state["section"] = %SDisplay
      discard scene.drawSized(w, h)
      doAssert abs(target().scale - asked) < 0.02, at & " drew at " & $target().scale
      for r in [regionWith(0), regionWith(1), target().regions.filterIt(it.field == 4)[0]]:
        doAssert r.x >= 0 and (r.x + r.w) * target().scale <= w.float + 1 and r.y * target().scale < h.float,
          at & ": " & $r.x & " + " & $r.w
      scene.send("close", %*{})
      letGo() # one page at a time, as on a frame
  frameSettingsRead = nil

var appSettingsAsked = 0
proc countAppSettings() {.nimcall, gcsafe, raises: [].} =
  {.cast(gcsafe).}: inc appSettingsAsked

check "in_an_app_the_frame_page_opens_the_apps_settings":
  # An Android frame (docs/android-frame.md): App settings where every other
  # frame has Reboot, which an app cannot do.
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    %*{"rotate": 0, "renderScale": 0, "actions": ["restart"], "version": "2026.12.5"}
  let config = FrameConfig(width: 1280, height: 800, device: "android.frame", scalingMode: "cover", saveAssets: %*false)
  let page = newSettings(config)
  page.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": ""}})
  proc words(): string = texts(page.tree(1280, 800, false, "", info = frameSettingsRead()))
  doAssert "Reboot" in words() and "App settings" notin words()
  openAppSettingsHook = countAppSettings
  doAssert "App settings" in words() and "Reboot" notin words()
  let image = page.draw()
  image.preview("settings-frame-in-app")
  page.tap(regionWith(20000 + 20))
  doAssert appSettingsAsked == 1, $appSettingsAsked
  openAppSettingsHook = nil
  frameSettingsRead = nil

check "a_round_panel_has_the_frame_page_inside_its_circle":
  # The Waveshare 1.75" AMOLED's frame page (where a touch board joins
  # Wi-Fi): the square panel's page in the square inside the circle, every
  # region on the glass, and the form's gear on the way there.
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    %*{"rotate": 0, "renderScale": 0, "actions": ["restart"],
      "wifi": {"ssid": "home", "connected": true, "networks": []}}
  let roundConfig = FrameConfig(width: 480, height: 480, device: "amoled.co5300_466x466",
    scalingMode: "cover", saveAssets: %*false)
  proc allOnTheGlass(where: string) =
    var regions = 0
    for r in target().regions:
      if r.visible[0] >= r.visible[2] or r.visible[1] >= r.visible[3]:
        continue
      inc regions
      for (x, y) in [(r.visible[0], r.visible[1]), (r.visible[2] - 1, r.visible[3] - 1)]:
        doAssert insideRound(480, 480, int(x), int(y)), where & ": a region reaches off the glass at " & $(x, y) & " " & $r
    doAssert regions > 0, where & ": nothing to press"
  let page = newSettings(roundConfig)
  page.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": ""}})
  doAssert page.state["page"].getStr() == "frame"
  var image = page.draw()
  image.preview("settings-round-frame")
  doAssert page.state["page"].getStr() == "frame", "a round panel kept its frame page"
  allOnTheGlass("the frame page")
  # Its Wi-Fi section: the network and its password inside the circle too,
  # and Back there goes to the list.
  page.openSection(SWifi)
  image = page.draw()
  image.preview("settings-round-wifi")
  allOnTheGlass("the Wi-Fi section")
  doAssert target().regions.anyIt(it.field == 4), "no network select"
  page.tap(regionWith(0))
  doAssert page.state["section"].getInt() == -1
  # A scene's form on the same panel: the gear is there.
  let form = newSettings(roundConfig)
  form.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather",
    "fields": [{"name": "city", "label": "City", "type": "string", "placeholder": "", "secret": false}],
    "values": {"city": "Oslo"}}})
  image = form.draw()
  allOnTheGlass("the form")
  # The gear's handler is 2 (scene.nim HGear): it is there, and opens the page.
  form.tap(regionWith(2))
  discard form.draw()
  doAssert form.state["page"].getStr() == "frame", "the round form's gear opens the frame page"
  allOnTheGlass("the frame page from the form")
  frameSettingsRead = nil

check "the_gear_is_only_on_the_way_in":
  # The gear opens the frame's settings from a scene's, opened straight over
  # that scene (a Home key held). Nothing under the frame's settings has one:
  # not its list, a section, the service keys, nor the scene's form its
  # "Current scene" row opens, where Back is the list.
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    %*{"rotate": 0, "renderScale": 0, "version": "2026.12.5", "actions": ["restart"],
      "wifi": {"ssid": "home", "connected": true, "networks": []}}
  let state = %*{"from": "scenes/weather", "fields": [{"name": "city", "label": "City", "type": "string"}],
    "values": {"city": "Oslo"}}
  for (round, config) in [(false, frameConfig), (true, FrameConfig(width: 480, height: 480,
      device: "amoled.co5300_466x466", scalingMode: "cover", saveAssets: %*false))]:
    let where = if round: "round" else: "square"
    # A swipe down: the frame's list, a section, the keys, the scene's form.
    let scene = newSettings(config)
    let opened = copy(state)
    opened["opened"] = %"frame"
    scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": opened})
    discard scene.draw()
    doAssert scene.state["page"].getStr() == "frame" and not hasGear(), where & ": the list"
    for section in [SWifi, SDisplay, SAbout]:
      scene.openSection(section)
      discard scene.draw()
      doAssert not hasGear(), where & ": section " & $section
      scene.tap(regionWith(0))
    discard scene.draw()
    scene.tap(regionWith(20015)) # Current scene
    doAssert scene.state["page"].getStr() == "scene"
    let form = scene.draw()
    if previews.len > 0: form.writeFile(previews / ("settings-current-scene-" & where & ".png"))
    doAssert not hasGear(), where & ": the scene's form the list opened"
    scene.tap(regionWith(0))
    doAssert scene.state["page"].getStr() == "frame", where & ": Back is the list"
    scene.send("close", %*{})
    # Over the scene itself: the gear, and from there on the frame's list is
    # what its Current scene row goes back to.
    let direct = newSettings(config)
    direct.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": copy(state)})
    discard direct.draw()
    doAssert direct.state{"page"}.getStr() != "frame" and hasGear(), where & ": straight over its scene"
    direct.tap(regionWith(2))
    discard direct.draw()
    doAssert direct.state["page"].getStr() == "frame" and not hasGear(), where
    direct.tap(regionWith(0))
    discard direct.draw()
    doAssert direct.state["page"].getStr() == "scene" and hasGear(), where & ": Back is where it came from"
    direct.tap(regionWith(2))
    discard direct.draw()
    direct.tap(regionWith(20015))
    discard direct.draw()
    doAssert direct.state["page"].getStr() == "scene" and not hasGear(), where
    direct.tap(regionWith(0))
    doAssert direct.state["page"].getStr() == "frame", where
    direct.send("close", %*{})
  frameSettingsRead = nil
  echo "the gear is only on the way in ok"

check "the_about_card":
  # docs/scene-settings.md "About": what the frame is, the host's facts in the
  # page's words, a row each, last on the frame page. On the 2.01" watch
  # (240x296) and a round panel every word stays on the glass: a value that
  # does not fit beside its name goes under it, wrapped rather than cut.
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    %*{"rotate": 0, "renderScale": 0, "actions": [], "version": "2026.11.26",
      "about": {"chip": "esp32-s3", "cores": 2, "mhz": 240, "board": "elecrow_crowpanel_watch_2in01",
        "display": "LCD_GC9309_240x296", "psram": [8388608, 5452595], "memory": [393216, 98304],
        "flash": 16777216, "storage": [4194304, 3040870], "card": 31914983424, "uptime": 273900,
        "mac": "68:ee:8f:5c:c7:54", "hostname": "watch", "frameId": "9",
        "server": "http://192.168.1.10:8989", "build": "1a2b3c4d"}}
  proc texts(node: SvgNode, into: var seq[string]) =
    if node.text.len > 0: into.add node.text
    for child in node.children: texts(child, into)
  proc drawAt(scene: FrameScene, width, height: int): Image =
    scene.drawSized(width, height)
  let watch = FrameConfig(width: 240, height: 296, device: "embedded", scalingMode: "cover", saveAssets: %*false)
  let scene = newSettings(watch)
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": ""}})
  doAssert scene.state["page"].getStr() == "frame"
  var words: seq[string]
  # On the list, its row says the version; the rows are the section's.
  texts(scene.tree(240, 296, false, "", info = frameSettingsRead()), words)
  doAssert "About" in words and words[words.find("About") + 1] == "2026.11.26", $words
  doAssert "Chip" notin words, $words
  scene.openSection(SAbout, 240, 296)
  words.setLen(0)
  texts(scene.tree(240, 296, false, "", info = frameSettingsRead()), words)
  for (label, text) in [("Version", "2026.11.26"), ("Chip", "ESP32-S3 \xc2\xb7 2 cores \xc2\xb7 240 MHz"), ("Board", "elecrow_crowpanel_watch_2in01"),
      ("Display", "LCD_GC9309_240x296 \xc2\xb7 240\xc3\x97296"), ("PSRAM", "5.2 MB free of 8 MB"),
      ("Memory", "96 KB free of 384 KB"), ("Flash", "16 MB"), ("Storage", "2.9 MB free of 4 MB"),
      ("SD card", "30 GB"), ("Uptime", "3 d 4:05"), ("MAC address", "68:ee:8f:5c:c7:54"),
      ("Host name", "watch"), ("Frame ID", "9"), ("Server", "http://192.168.1.10:8989"), ("Build", "1a2b3c4d")]:
    let at = words.find(label)
    doAssert at >= 0 and at + 1 < words.len and words[at + 1] == text, label & ": " & $words
  doAssert "About" in words
  # On the watch: scrolled to the end, nothing drawn in the page's margins
  # (an unwrapped value would run past the scroll bar into the right one).
  var image = scene.drawAt(240, 296)
  let target = target()
  for r in target.regions:
    if r.scrollY > 0:
      target.input.scrollTo(r.key, 0, r.scrollY.float32)
  image = scene.drawAt(240, 296)
  image.preview("settings-about-watch")
  let background = image[0, 295]
  for y in 60 ..< 296:
    for x in [0, 1, 2, 3, 238, 239]:
      doAssert image[x, y] == background, "the watch's About reaches its margin at " & $(x, y)
  # A Linux frame's: its driver from the frame's own config, its SoC before
  # its machine, and what a host does not say left out.
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    %*{"rotate": 0, "renderScale": 0, "actions": [], "about": {"chip": "aarch64", "soc": "bcm2711",
      "cores": 4, "mhz": 1500, "board": "Raspberry Pi 4 Model B Rev 1.4", "system": "Debian GNU/Linux 12 (bookworm)",
      "memory": [3977236480, 3111292928], "storage": [31268536320, 21474836480], "uptime": 300}}
  let pi = newSettings(frameConfig)
  pi.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": ""}})
  pi.openSection(SAbout)
  words.setLen(0)
  texts(pi.tree(480, 480, false, "", info = frameSettingsRead()), words)
  for (label, text) in [("Chip", "BCM2711 \xc2\xb7 ARM 64-bit \xc2\xb7 4 cores \xc2\xb7 1500 MHz"),
      ("Board", "Raspberry Pi 4 Model B Rev 1.4"), ("System", "Debian GNU/Linux 12 (bookworm)"),
      ("Display", "pimoroni.hyperpixel4sq_touch \xc2\xb7 480\xc3\x97480"), ("Memory", "2.9 GB free of 3.7 GB"),
      ("Storage", "20 GB free of 29 GB"), ("Uptime", "0:05")]:
    let at = words.find(label)
    doAssert at >= 0 and at + 1 < words.len and words[at + 1] == text, label & ": " & $words
  for label in ["PSRAM", "Flash", "SD card", "MAC address", "Frame ID", "Build"]:
    doAssert label notin words, label
  image = pi.draw()
  pi.scrollToEnd()
  image = pi.draw()
  image.preview("settings-about-pi")
  # A round panel (the 1.75" AMOLED): the card in the list inside the circle.
  let round = FrameConfig(width: 480, height: 480, device: "amoled.co5300_466x466", scalingMode: "cover",
    saveAssets: %*false)
  let disc = newSettings(round)
  disc.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": ""}})
  disc.openSection(SAbout)
  image = disc.draw()
  disc.scrollToEnd()
  image = disc.draw()
  image.preview("settings-about-round")
  let rim = image[0, 0]
  for y in 0 ..< 480:
    for x in 0 ..< 480:
      if not insideRound(480, 480, x, y, RoundInset):
        doAssert image[x, y] == rim, "the round About drawn off the glass at " & $(x, y)
  frameSettingsRead = nil

var
  brightnessHeld = 60
  brightnessApplied: seq[JsonNode]

check "the_brightness":
  # docs/scene-settings.md "Brightness": a host that can dim hands its level
  # over; the page draws a bar to drag and a step down and up beside it, and
  # hands each level to the host as it moves (`live`), saved when the finger
  # lifts and at each step. No level, no bar.
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}:
      %*{"rotate": 0, "renderScale": 0, "actions": [], "version": "2026.11.26", "brightness": brightnessHeld}
  frameSettingsApply = proc (changes: JsonNode) {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}:
      brightnessApplied.add changes.copy()
      brightnessHeld = changes{"brightness"}.getInt(brightnessHeld)
  proc bar(): UiRegion = barRegion(0)
  proc finger(x, y: float32): JsonNode = %*{"x": x, "y": y, "pointerId": 1, "pointerType": "touch"}
  let scene = newSettings(frameConfig)
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": ""}})
  # On Display, over its fields: no list to scroll to it.
  scene.openSection(SDisplay)
  var words: seq[string]
  proc texts(node: SvgNode, into: var seq[string]) =
    if node.text.len > 0: into.add node.text
    for child in node.children: texts(child, into)
  texts(scene.tree(480, 480, false, "", info = frameSettingsRead()), words)
  doAssert "Brightness 60%" in words, $words
  # Dragged: down at a quarter of the way, moved to 80 %, lifted there.
  var b = bar()
  scene.send("pointerDown", finger(b.x + b.w * 0.25, b.y + b.h / 2))
  scene.send("pointerMove", finger(b.x + b.w * 0.8, b.y + b.h / 2))
  scene.send("pointerUp", finger(b.x + b.w * 0.8, b.y + b.h / 2))
  doAssert brightnessApplied.len == 3, $brightnessApplied
  doAssert brightnessApplied[0] == %*{"brightness": 25, "live": true}, $brightnessApplied
  doAssert brightnessApplied[1] == %*{"brightness": 80, "live": true}, $brightnessApplied
  doAssert brightnessApplied[2] == %*{"brightness": 80}, $brightnessApplied
  # At its start 5 % (never dark), and a finger slid off its end 100: the bar
  # keeps the press wherever it goes.
  b = bar()
  scene.send("pointerDown", finger(b.x + 1, b.y + b.h / 2))
  scene.send("pointerUp", finger(b.x + b.w + 20, b.y + b.h / 2))
  doAssert brightnessApplied[^2] == %*{"brightness": 5, "live": true} and brightnessApplied[^1] == %*{"brightness": 100}
  # The steps, which the keys reach (a click each): 10 % down and up, saved.
  discard scene.draw()
  brightnessHeld = 95
  scene.tap(regionWith(20000 + 21)) # HAction + ABarStep
  doAssert brightnessApplied[^1] == %*{"brightness": 90}
  scene.tap(regionWith(20000 + 22)) # and up
  doAssert brightnessApplied[^1] == %*{"brightness": 100}
  brightnessHeld = 10
  scene.tap(regionWith(20000 + 21))
  doAssert brightnessApplied[^1] == %*{"brightness": 5}
  # On the 2.01" watch and a round panel: on the glass, its margins clear.
  let watch = FrameConfig(width: 240, height: 296, device: "embedded", scalingMode: "cover", saveAssets: %*false)
  let small = newSettings(watch)
  small.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": ""}})
  small.openSection(SDisplay, 240, 296)
  var image = small.drawSized(240, 296)
  image.preview("settings-brightness-watch")
  b = bar()
  doAssert b.x >= 4 and b.x + b.w <= 236 and b.w >= 60, "the watch's bar: " & $(b.x, b.w)
  let background = image[0, 295]
  for y in 60 ..< 296:
    for x in [0, 1, 2, 3, 238, 239]:
      doAssert image[x, y] == background, "the watch's brightness reaches its margin at " & $(x, y)
  let round = FrameConfig(width: 480, height: 480, device: "amoled.co5300_466x466", scalingMode: "cover",
    saveAssets: %*false)
  let disc = newSettings(round)
  disc.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": ""}})
  disc.openSection(SDisplay)
  image = disc.draw()
  image.preview("settings-brightness-round")
  let rim = image[0, 0]
  for y in 0 ..< 480:
    for x in 0 ..< 480:
      if not insideRound(480, 480, x, y, RoundInset):
        doAssert image[x, y] == rim, "the round brightness drawn off the glass at " & $(x, y)
  # A host that cannot dim says nothing of it: no bar.
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    %*{"rotate": 0, "renderScale": 0, "actions": []}
  discard scene.draw()
  doAssert not hasBar(0), "a bar without a level"
  frameSettingsRead = nil
  frameSettingsApply = nil

check "it_opens_on_the_frame_page_with_no_scene_showing":
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    %*{"rotate": 0, "renderScale": 0, "actions": []}
  let scene = newSettings(frameConfig)
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": ""}})
  doAssert scene.state["page"].getStr() == "frame"
  # A scene without fields is still the scene's form.
  let plain = newSettings(frameConfig)
  plain.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "fields": []}})
  doAssert plain.state{"page"}.getStr() != "frame"
  frameSettingsRead = nil

check "no_gear_without_a_page":
  # No host page, or one the frame's control plane turned off (the host's
  # read answers nil): the scene's form alone, no gear.
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} = nil
  let scene = newSettings(frameConfig)
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather",
    "fields": [{"name": "city", "label": "City", "type": "string"}], "values": {"city": "Oslo"}}})
  discard scene.draw()
  doAssert not has(2), "a gear"
  # With no scene showing either, it stays on the form.
  let empty = newSettings(frameConfig)
  empty.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": ""}})
  doAssert empty.state{"page"}.getStr() != "frame"
  scene.send("close", %*{})
  frameSettingsRead = nil

check "the_code_button":
  # docs/code-editor.md: a Code button in the header where the frame holds the
  # code editor, which it opens on the scene (its public field `open`); none
  # without one, and none on the editor's own settings.
  frameSettingsRead = nil
  let scene = newSettings(frameConfig)
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather",
    "fields": [], "values": {}}})
  discard scene.draw()
  doAssert not has(3), "a code button without the editor"
  sceneSwitcherListing = proc (): seq[SwitcherEntry] {.nimcall, gcsafe.} =
    @[SwitcherEntry(id: "scenes/weather", name: "Weather"), SwitcherEntry(id: "my-editor", name: "Code editor")]
  let image = scene.draw()
  image.preview("settings-code")
  doAssert regionWith(3).x < regionWith(1).x
  sent.setLen(0)
  scene.tap(regionWith(3))
  doAssert sent.len >= 1 and sent[0][0] == evSetCurrentScene, $sent
  doAssert sent[0][1] == %*{"sceneId": "my-editor", "state": {"open": "scenes/weather"}}, $sent[0][1]
  # The editor's own settings: it is open on its code already.
  let own = newSettings(frameConfig)
  own.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "my-editor", "fields": [], "values": {}}})
  discard own.draw()
  doAssert not has(3), "a code button on the editor's own settings"
  sceneSwitcherListing = proc (): seq[SwitcherEntry] {.nimcall, gcsafe.} =
    @[SwitcherEntry(id: "scenes/weather", name: "Weather")]
  sent.setLen(0)

check "the_frame_page":
  # A host with a page (an ESP32, a Pi): a gear left of Save opens it. The
  # page shows the host's facts in words, the network as a select box of the
  # ones in range, the rotation and the scale, and its buttons; Save hands
  # the host what changed and the page stays up.
  var
    applied: seq[JsonNode]
    actions: seq[string]
    online = false
    crowded = false
    locked = false
    battery = -1
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}:
      if locked:
        return nil
      var networks = %*["Home", "Cafe"]
      if crowded:
        for i in 0 ..< 60:
          networks.add(%("Network " & $i))
        networks.add(%"A very long network name of 32 b")
      result = %*{
        "wifi": {"state": if online: "connected" else: "notFound", "ssid": "Home", "rssi": -61,
          "ip": if online: "192.168.1.20" else: "", "networks": networks, "scanning": false, "password": true},
        "rotate": 0, "renderScale": 0, "managedBy": "FrameOS Cloud", "version": "2026.11.5",
        "actions": ["restart"]}
      if battery >= 0:
        result["battery"] = %*{"percent": battery}
  frameSettingsApply =proc (values: JsonNode) {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}: applied.add values
  frameSettingsAction = proc (action: string) {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}: actions.add action
  # Off Wi-Fi too the panel opens on the scene's form; the frame page is the
  # gear away, and the host hears it come up.
  let scene = newSettings(frameConfig)
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather",
    "fields": [{"name": "city", "label": "City", "type": "string"}], "values": {"city": "Oslo"}}})
  doAssert scene.state{"page"}.getStr() != "frame"
  doAssert actions.len == 0, $actions
  var image = scene.draw()
  image.preview("settings-gear")
  block gear_left_of_save:
    let gear = regionWith(2)
    let save = regionWith(1)
    doAssert gear.x + gear.w <= save.x and abs(gear.y - save.y) < 8, $gear & " " & $save
  scene.tap(regionWith(2))
  doAssert scene.state["page"].getStr() == "frame"
  doAssert actions == @["open"], $actions
  image = scene.draw()
  image.preview("settings-frame")
  # The frame page is a list: the buttons that act on the frame, then a row
  # for each section the host has, saying how it stands. Nothing to save
  # there, so no Save; nothing to change, so no field.
  block the_list:
    let page = scene
    let words = texts(page.tree(480, 480, false, "", info = frameSettingsRead()))
    for (label, summary) in [("Wi-Fi", "Can't find \xe2\x80\x9cHome\xe2\x80\x9d"),
        ("Display", "0\xc2\xb0 \xc2\xb7 Automatic (1\xc3\x97)"), ("Managed by", "FrameOS Cloud"),
        ("About", "2026.11.5")]:
      doAssert (label & "\n" & summary & "\n") in words, label & ": " & words
    for absent in ["Wi-Fi network", "Rotation", "Sounds", "Power", "Date and time", "Updates", "Layout"]:
      doAssert absent notin words, absent & ": " & words
    doAssert not has(1), "Save"
    doAssert not target().regions.anyIt(it.field == 4), "a field"
  # Wi-Fi: how it is doing, the network to join and its password. The host
  # hears nothing new: the frame page is up, whichever section shows.
  scene.openSection(SWifi)
  doAssert actions == @["open"], $actions
  doAssert scene.shownName == "Frame settings"
  doAssert "Wi-Fi\nCan't find" in texts(scene.tree(480, 480, false, "", info = frameSettingsRead()))
  image = scene.draw()
  image.preview("settings-frame-wifi")
  # The select box opens its list, all there is to touch while it is up; the
  # network is picked from it.
  doAssert target().regions.anyIt(it.field == 4)
  scene.tap(target().regions.filterIt(it.field == 4)[0])
  image = scene.draw()
  image.preview("settings-frame-select")
  doAssert target().regions.allIt(it.field != 4)
  scene.tap(regionWith(OptionBase + 1)) # "Cafe"
  doAssert target().input.open == 0
  discard scene.draw()
  # Past the panel's size it scrolls, on the screen, with what it holds in sight.
  crowded = true
  discard scene.draw()
  scene.tap(target().regions.filterIt(it.field == 4)[0])
  image = scene.draw()
  image.preview("settings-frame-select-many")
  block crowd:
    let regions = target().regions
    doAssert regions.anyIt(it.scrollY > 0), "the list scrolls"
    for r in regions.filterIt(it.scrollY > 0):
      doAssert r.y >= 8 and r.y + r.h <= 472, $r
  scene.send("tap", tapAt(470, 5)) # beside it: it closes, nothing else happens
  doAssert target().input.open == 0
  doAssert sent.len == 0 or sent[^1][0] == evRender, $sent
  discard scene.draw()
  crowded = false
  discard scene.draw()
  # "Other network…": an input to type a name that is not in the list.
  scene.tap(target().regions.filterIt(it.field == 4)[0])
  discard scene.draw()
  scene.tap(regionWith(OptionBase + 2))
  doAssert scene.state["frameValues"]["typing"].getBool()
  image = scene.draw()
  image.preview("settings-frame-other")
  doAssert regionWith(1000).field == 1
  scene.tap(target().regions.filterIt(it.field == 4)[0])
  discard scene.draw()
  scene.tap(regionWith(OptionBase + 1)) # back to "Cafe"
  doAssert not scene.state["frameValues"]["typing"].getBool()
  discard scene.draw()
  scene.tap(regionWith(1000 + 1)) # the password
  image = scene.draw()
  image.preview("settings-frame-keyboard")
  var key: UiRegion
  for r in target().regions:
    if r.handlers[ueClick] == KeyBase + ord('x') + 1: key = r
  scene.tap(key)
  discard scene.draw()
  for r in target().regions:
    if r.handlers[ueClick] == KeyBase + ord(kEnter) + 1: key = r
  scene.tap(key)
  discard scene.draw()
  # Scanning goes to the host.
  scene.scrollTo(0)
  scene.tap(regionWith(20000 + 0))
  doAssert actions == @["open", "scan"], $actions
  discard scene.draw()
  # Save: this section's changes alone, as their fields hold them, and the
  # section stays up so what it did shows.
  sent.setLen(0)
  scene.tap(regionWith(1))
  doAssert applied.len == 1 and applied[0] == %*{"wifiSsid": "Cafe", "wifiPassword": "x"}, $applied
  doAssert sent.len == 0 or sent[0][0] == evRender, $sent
  doAssert scene.state["frameValues"].len == 0
  doAssert scene.state["page"].getStr() == "frame" and scene.state["section"].getInt() == SWifi
  online = true
  image = scene.draw()
  image.preview("settings-frame-online")
  doAssert "Connected to \xe2\x80\x9cHome\xe2\x80\x9d\nSignal\n-61 dBm\nAddress\n192.168.1.20" in
    texts(scene.tree(480, 480, false, "", info = frameSettingsRead()))
  # Back: the list, the frame page still up for the host.
  scene.tap(regionWith(0))
  doAssert scene.state["page"].getStr() == "frame" and scene.state["section"].getInt() == -1
  doAssert actions == @["open", "scan"], $actions
  # Display: Scale first, then Rotation, its two select boxes: 90° and 1.5×.
  scene.openSection(SDisplay)
  image = scene.draw()
  image.preview("settings-frame-display")
  scene.tap(target().regions.filterIt(it.field == 4)[1])
  discard scene.draw()
  scene.tap(regionWith(OptionBase + 1))
  discard scene.draw()
  scene.scrollTo(0)
  scene.tap(target().regions.filterIt(it.field == 4)[0])
  image = scene.draw()
  image.preview("settings-frame-scale")
  # Every scale the control plane offers, on 480 px too: Automatic, 0.25,
  # 0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, in a list that scrolls to the last.
  doAssert target().regions.anyIt(it.scrollY > 0), "the list scrolls"
  scene.scrollToEnd()
  let scales = target().regions
  for option in 7 .. 9: # 2, 2.5, 3
    doAssert scales.anyIt(it.handlers[ueClick] == OptionBase + option + 1), "no option " & $option
  proc labels(node: SvgNode): seq[string] =
    if node.isNil: return
    result.add node.text
    for child in node.children: result.add labels(child)
  doAssert "3\xc3\x97" in labels(scene.tree(480, 480, false, "", info = frameSettingsRead()))
  scene.tap(regionWith(OptionBase + 6))
  image = scene.draw()
  image.preview("settings-frame-changed")
  scene.tap(regionWith(1))
  doAssert applied.len == 2 and applied[1] == %*{"rotate": 90, "renderScale": 1.5}, $applied
  doAssert scene.state["frameValues"].len == 0
  # A new rotation restarts the frame: the page says so until it does, on
  # the section and on the list.
  doAssert scene.state{"restarting"}.getBool()
  doAssert "Restarting to turn the screen" in texts(scene.tree(480, 480, false, "",
    info = frameSettingsRead()))
  discard scene.draw()
  # Save hands over what was picked, as it is too: the host applies what
  # differs from what it has (fos_frame_settings.c, frame_settings_linux.nim).
  scene.scrollTo(0)
  let boxes = target().regions.filterIt(it.field == 4)
  scene.tap(boxes[0]) # the scale, the first select box
  discard scene.draw()
  scene.tap(regionWith(OptionBase + 0)) # Automatic, as it is
  discard scene.draw()
  scene.tap(regionWith(1))
  doAssert applied.len == 3 and applied[2].len == 1 and applied[2]["renderScale"].getFloat(-1) == 0.0, $applied
  discard scene.draw()
  # An edit Back leaves is let go: nothing saved, nothing kept for later.
  scene.scrollTo(0)
  scene.tap(target().regions.filterIt(it.field == 4)[1])
  discard scene.draw()
  scene.tap(regionWith(OptionBase + 2)) # 180°
  doAssert scene.state["frameValues"]{"rotate"}.getStr() == "180", $scene.state["frameValues"]
  discard scene.draw()
  scene.send(evBack, %*{})
  doAssert scene.state["section"].getInt() == -1 and applied.len == 3, $applied
  doAssert "Restarting to turn the screen" in texts(scene.tree(480, 480, false, "",
    info = frameSettingsRead()))
  scene.openSection(SDisplay)
  doAssert scene.state{"frameValues"}.isNil or scene.state["frameValues"].len == 0, $scene.state
  scene.tap(regionWith(0))
  # The battery: on the list, Power's row says it, and its section has it.
  battery = 78
  discard scene.draw()
  var words = texts(scene.tree(480, 480, false, "", info = frameSettingsRead()))
  doAssert "Power\n78%\n" in words, words
  scene.openSection(SPower)
  words = texts(scene.tree(480, 480, false, "", info = frameSettingsRead()))
  doAssert "Battery\n78%\n" in words and "Power\n" in words, words
  doAssert not has(1),
    "a section with nothing to change has no Save"
  scene.tap(regionWith(0))
  battery = -1
  discard scene.draw()
  # Render again at once; Restart and Reboot only on a second tap. The
  # buttons sit at the top of the list, above its rows.
  scene.scrollTo(0)
  block buttons_above_the_rows:
    doAssert regionWith(20000 + 3).y < regionWith(RowOf + SWifi).y, $regionWith(20000 + 3) & " " & $regionWith(RowOf)
  scene.tap(regionWith(20000 + 1))
  doAssert panelSent == @[evRender], $panelSent
  discard scene.draw()
  scene.tap(regionWith(20000 + 3))
  doAssert panelSent == @[evRender], $panelSent
  image = scene.draw()
  image.preview("settings-frame-reboot")
  scene.tap(regionWith(20000 + 3))
  doAssert panelSent == @[evRender, evReboot], $panelSent
  discard scene.draw()
  scene.tap(regionWith(20000 + 2))
  discard scene.draw()
  scene.tap(regionWith(20000 + 1)) # anything else in between asks again
  discard scene.draw()
  scene.tap(regionWith(20000 + 2))
  doAssert panelSent == @[evRender, evReboot, evRender], $panelSent
  discard scene.draw()
  scene.tap(regionWith(20000 + 2))
  doAssert panelSent == @[evRender, evReboot, evRender, evRestart], $panelSent
  discard scene.draw()
  # No gear on the frame's pages: Back and the frame's back are the way, to
  # the scene's form this was opened from, never away.
  doAssert not hasGear()
  scene.tap(regionWith(0))
  doAssert scene.state["page"].getStr() == "scene"
  discard scene.draw()
  scene.tap(regionWith(2))
  discard scene.draw()
  sent.setLen(0)
  scene.send(evBack, %*{})
  doAssert scene.state["page"].getStr() == "scene"
  doAssert sent.allIt(it[0] == evRender), $sent
  image = scene.draw()
  image.preview("settings-scene")
  # The scene's Save is the scene's.
  sent.setLen(0)
  scene.tap(regionWith(1))
  doAssert sent.len >= 1 and sent[0][0] == evSetCurrentScene and sent[0][1]["state"] == %*{"city": "Oslo"}, $sent
  # On e-paper, black on white.
  block on_paper:
    let paper = FrameConfig(width: 480, height: 480, device: "pimoroni.inky_impression_7", scalingMode: "cover",
      saveAssets: %*false)
    let page = newSettings(paper)
    page.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": ""}})
    let image = page.draw()
    image.preview("settings-frame-paper")
    doAssert page.state["page"].getStr() == "frame"
    page.send("close", %*{})
  discard scene.draw()
  # Turned off while the page shows: back on the scene's form.
  discard scene.draw()
  scene.tap(regionWith(2))
  doAssert scene.state["page"].getStr() == "frame"
  locked = true
  discard scene.draw()
  doAssert scene.state["page"].getStr() == "scene"
  locked = false
  scene.send("close", %*{})
  # Opened again: the scene's form first.
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather",
    "fields": [{"name": "city", "label": "City", "type": "string"}], "values": {"city": "Oslo"}}})
  doAssert scene.state{"page"}.getStr() != "frame"
  scene.send("close", %*{})
  frameSettingsRead = nil
  frameSettingsApply = nil
  frameSettingsAction = nil

check "the_frame_page_links_a_control_plane":
  # One way to a control plane (docs/scene-settings.md "Connecting the
  # frame"): "Managed by: Nobody" and, where the host offers one, a button
  # for each plane beside the others, and for either the same page: its code,
  # a QR code of what to share, where it goes, Cancel.
  var
    actions: seq[string]
    facts = %*{"wifi": {"state": "connected", "ssid": "Home", "ip": "192.168.1.20", "rssi": -52, "networks": [], "scanning": false, "password": true}, "rotate": 0, "renderScale": 0, "version": "2026.11.5",
      "actions": ["linkCloud", "adopt"]}
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}: copy(facts)
  frameSettingsAction = proc (action: string) {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}: actions.add action
  proc qrIn(node: SvgNode): SvgNode =
    ## The QR code: frameos.qr's path in its own svg, two modules of white around it.
    if node.isNil: return nil
    if node.tag == "svg" and attrOf(node, "viewBox").startsWith("-2 -2 "): return node
    for child in node.children:
      result = qrIn(child)
      if not result.isNil: return
  let scene = newSettings(frameConfig)
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "", "opened": "frame"}})
  doAssert scene.state["page"].getStr() == "frame"
  var image = scene.draw()
  image.preview("settings-frame-connect-offered")
  let page = scene
  var words = texts(page.tree(480, 480, false, "", info = facts))
  doAssert "Managed by\nNobody\n" in words, words
  doAssert "Link to cloud" notin words, "the list only says who manages it: " & words
  # Its row opens the section that says it again and links it.
  scene.openSection(SPlane)
  words = texts(page.tree(480, 480, false, "", info = facts))
  doAssert "Managed by\nNobody\n" in words and "Link it to manage it" in words, words
  doAssert "Link to cloud" in words and "Link to backend" in words, words
  image = scene.draw()
  image.preview("settings-frame-plane")
  scene.tap(regionWith(20000 + 8))
  doAssert actions[^1] == "linkCloud", $actions
  discard scene.draw()
  scene.tap(regionWith(20000 + 9))
  doAssert actions[^1] == "adopt", $actions
  # Only the plane the host offers; none, and the card says who manages it.
  facts["actions"] = %*["adopt"]
  words = texts(page.tree(480, 480, false, "", info = facts))
  doAssert "Link to backend" in words and "Link to cloud" notin words, words
  facts["actions"] = %*[]
  facts["managedBy"] = %"FrameOS Cloud"
  words = texts(page.tree(480, 480, false, "", info = facts))
  doAssert "Nobody" notin words and "Link to backend" notin words and "FrameOS Cloud" in words, words
  doAssert "Link it to manage it" notin words, words
  # Managed: Unlink where the link buttons were, asked on a page of its own
  # and again on its button.
  facts["actions"] = %*["unlink"]
  words = texts(page.tree(480, 480, false, "", info = facts))
  doAssert "Unlink" in words and "Link to cloud" notin words, words
  discard scene.draw()
  scene.tap(regionWith(20000 + 12))
  words = texts(page.tree(480, 480, false, "", info = facts))
  doAssert "Unlink from FrameOS Cloud?" in words and "keeps its scenes" in words and "Wi-Fi network" notin words, words
  image = scene.draw()
  image.preview("settings-frame-unlink")
  scene.tap(regionWith(20000 + 13))
  doAssert "unlink" notin actions, $actions
  doAssert "Tap again" in texts(page.tree(480, 480, false, "", info = facts))
  discard scene.draw()
  scene.tap(regionWith(20000 + 13))
  doAssert actions[^1] == "unlink", $actions
  words = texts(page.tree(480, 480, false, "", info = facts))
  doAssert "Unlink from" notin words and "Managed by\nFrameOS Cloud" in words, words
  # Cancel and Back go back to the frame page, nothing done.
  actions.setLen(0)
  discard scene.draw()
  scene.tap(regionWith(20000 + 12))
  discard scene.draw()
  scene.tap(regionWith(20000 + 14))
  doAssert "Unlink from" notin texts(page.tree(480, 480, false, "", info = facts))
  discard scene.draw()
  scene.tap(regionWith(20000 + 12))
  discard scene.draw()
  scene.tap(regionWith(0))
  doAssert scene.state["page"].getStr() == "frame" and actions.len == 0, $actions
  doAssert scene.state["section"].getInt() == SPlane, "Back from asking is to its section"
  doAssert "Unlink from" notin texts(page.tree(480, 480, false, "", info = facts))
  # The cloud, asked and not answered yet.
  facts = %*{"rotate": 0, "renderScale": 0, "actions": [], "link": {"to": "cloud", "code": ""}}
  words = texts(page.tree(480, 480, false, "", info = facts))
  doAssert "Waiting for FrameOS Cloud" in words and "Cancel" in words, words
  doAssert qrIn(page.tree(480, 480, false, "", info = facts)).isNil
  # A cloud code: the code, where it goes, a QR code of the page with the
  # code in it, and Cancel.
  facts = %*{"rotate": 0, "renderScale": 0, "actions": [], "link": {"to": "cloud", "code": "ABCD-1234",
    "where": "cloud.frameos.net/device", "qr": "https://cloud.frameos.net/device?user_code=ABCD-1234"}}
  image = scene.draw()
  image.preview("settings-frame-cloud-code")
  var tree = page.tree(480, 480, false, "", info = facts)
  words = texts(tree)
  doAssert "ABCD-1234" in words and "cloud.frameos.net/device" in words, words
  doAssert "Scan the QR code" in words and "Connect" in words, words
  doAssert "Cloud address" notin words, "the address that gave the code is not changed under it"
  doAssert not qrIn(tree).isNil, "a QR code where there is room"
  scene.tap(regionWith(20000 + 10))
  doAssert actions[^1] == "cancelLink", $actions
  # Where the cloud link goes, on its page and changed there: Save hands the
  # address to the host, which starts the link over against it.
  var applied: seq[JsonNode]
  frameSettingsApply = proc (changes: JsonNode) {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}: applied.add copy(changes)
  facts = %*{"rotate": 0, "renderScale": 0, "actions": [], "link": {"to": "cloud", "code": "",
    "server": "https://cloud.example.com"}}
  words = texts(page.tree(480, 480, false, "", info = facts))
  # Waiting for the first answer is a moment: no field to type in yet.
  doAssert "Waiting for FrameOS Cloud" in words and "Cloud address" notin words, words
  # It answered with a code, from a cloud the person did not mean: Change
  # address brings the field up beside the code, and its Save starts over.
  facts["link"]["code"] = %"ABCD-1234"
  facts["link"]["where"] = %"cloud.example.com/device"
  facts["link"]["qr"] = %"https://cloud.example.com/device?user_code=ABCD-1234"
  words = texts(page.tree(480, 480, false, "", info = facts))
  doAssert "Change address" in words and "Cloud address" notin words, words
  # Its buttons and the code are on the panel whole, whatever the size: held
  # upright the words go under the QR code, not beside it.
  for (w, h) in [(480, 800), (384, 640), (320, 533), (800, 480), (533, 320),
                 (480, 480), (1200, 1600)]:
    let picture = page.drawSized(w, h)
    picture.preview("settings-frame-cloud-code-" & $w & "x" & $h)
    for label in ["Cancel", "Change address"]:
      let box = withText(label)
      doAssert box.x >= 0 and box.x + box.w <= w.float32, label & " at " & $w & "x" & $h & ": " & $box.x & "+" & $box.w
  discard scene.draw()
  scene.tap(regionWith(20000 + 11))
  words = texts(page.tree(480, 480, false, "", info = facts))
  doAssert "Cloud address" in words and "ABCD-1234" in words and "Change address" notin words, words
  image = scene.draw()
  image.preview("settings-frame-cloud-address")
  scene.state["frameValues"] = %*{"cloudUrl": "frames.example.org"}
  discard scene.draw()
  scene.tap(regionWith(1))
  doAssert applied.len == 1 and applied[0]{"cloudUrl"}.getStr() == "frames.example.org", $applied
  doAssert "Cloud address" notin texts(page.tree(480, 480, false, "", info = facts))
  facts["link"]["code"] = %""
  # Stopped: the page stays, says why and offers Try again.
  facts["link"]["failed"] = %"reach"
  facts["link"]["detail"] = %"HTTP 404"
  facts["note"] = %"The address must be an http(s) URL"
  words = texts(page.tree(480, 480, false, "", info = facts))
  doAssert "No FrameOS Cloud answered there" in words and "HTTP 404" in words, words
  doAssert "Try again" in words and "Cancel" in words and "must be an http(s) URL" in words, words
  image = scene.draw()
  image.preview("settings-frame-cloud-failed")
  scene.tap(regionWith(20000 + 8))
  doAssert actions[^1] == "linkCloud", $actions
  # Back from connecting is to the frame page: the link ends there.
  discard scene.draw()
  scene.tap(regionWith(0))
  doAssert actions[^1] == "cancelLink" and scene.state["page"].getStr() == "frame", $actions
  doAssert scene.state["section"].getInt() == SPlane, "Back from connecting is to its section"
  frameSettingsApply = nil
  facts = %*{"rotate": 0, "renderScale": 0, "actions": [], "link": {"to": "cloud", "code": "ABCD-1234",
    "where": "cloud.frameos.net/device", "qr": "https://cloud.frameos.net/device?user_code=ABCD-1234"}}
  # No room for a QR code that scans: the words alone, and they say so.
  tree = page.tree(150, 150, false, "", info = facts)
  doAssert qrIn(tree).isNil
  doAssert "Scan" notin texts(tree) and "Open the page above" in texts(tree), texts(tree)
  # A backend: the same page, the frame's address and its code.
  facts = %*{"rotate": 0, "renderScale": 0, "actions": [], "link": {"to": "backend", "code": "123456",
    "where": "192.168.1.20:8787", "qr": "192.168.1.20:8787 123456"}}
  image = scene.draw()
  image.preview("settings-frame-backend-code")
  tree = page.tree(480, 480, false, "", info = facts)
  words = texts(tree)
  doAssert "Your FrameOS backend" in words and "123456" in words and "192.168.1.20:8787" in words, words
  doAssert "Adopt frame" in words and "Cancel" in words, words
  doAssert "Cloud address" notin words, words
  doAssert not qrIn(tree).isNil
  # Tall: the QR code over the words.
  if previews.len > 0:
    let tall = scene.tree(480, 800, false, "", info = facts)
    doAssert not qrIn(tall).isNil
  scene.send("close", %*{})
  # The same page on e-paper, black and white and in color, landscape.
  if previews.len > 0:
    for (device, name) in [("waveshare.EPD_7in5_V2", "bw"), ("waveshare.EPD_7in3e", "color")]:
      let paperConfig = FrameConfig(width: 800, height: 480, device: device, scalingMode: "cover",
        saveAssets: %*false)
      let paperScene = newSettings(paperConfig)
      paperScene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "", "opened": "frame"}})
      facts = %*{"wifi": {"state": "connected", "ssid": "Home", "ip": "192.168.1.20", "rssi": -52, "networks": [],
        "scanning": false, "password": true}, "rotate": 0, "renderScale": 0, "version": "2026.11.5",
        "actions": ["linkCloud", "adopt"]}
      paperScene.drawSized(800, 480).writeFile(previews / ("settings-frame-list-" & name & ".png"))
      paperScene.openSection(SPlane, 800, 480)
      for (to, code, where, qr) in [("offered", "", "", ""), ("cloud", "ABCD-1234", "cloud.frameos.net/device",
          "https://cloud.frameos.net/device?user_code=ABCD-1234"),
          ("backend", "123456", "192.168.1.20:8787", "192.168.1.20:8787 123456")]:
        facts = if code.len == 0: %*{"wifi": {"state": "connected", "ssid": "Home", "ip": "192.168.1.20", "rssi": -52, "networks": [], "scanning": false, "password": true}, "rotate": 0, "renderScale": 0, "version": "2026.11.5",
            "actions": ["linkCloud", "adopt"]}
          else: %*{"rotate": 0, "renderScale": 0, "actions": [], "link": {"to": to, "code": code,
            "where": where, "qr": qr}}
        let shot = paperScene.drawSized(800, 480)
        shot.writeFile(previews / ("settings-frame-" & to & "-" & name & ".png"))
      paperScene.send("close", %*{})
  frameSettingsRead = nil
  frameSettingsAction = nil

# The layouts a frame holds, as scenes the interpreter can put around the page
# (a built-in scene wears the layout of the scene it was opened from, and is
# drawn through it): each a bare <yield /> with the settings the page shows.
proc layoutScene(id: string, fields: JsonNode): JsonNode =
  let config = %*{"name": "ui", "category": "data", "output": [{"name": "image", "type": "image"}], "fields": []}
  %*{"id": id, "name": id, "settings": {"execution": "interpreted", "refreshInterval": 300, "isLayout": true,
      "backgroundColor": "#000000"},
    "fields": fields,
    "apps": {"jsxUi": {"origin": "jsxUi", "name": "ui", "category": "data", "version": "1.0.0", "fields": [],
      "output": [{"name": "image", "type": "image"}], "sources": {
        "app.tsx": "export function get() { return <div className=\"flex flex-col w-full h-full\"><yield /></div> }",
        "config.json": $config}}},
    "nodes": [{"id": "1", "type": "event", "data": {"keyword": "render"}},
      {"id": "2", "type": "app", "data": {"keyword": "jsxUi", "config": {}}},
      {"id": "3", "type": "app", "data": {"keyword": "render/image", "config": {"placement": "stretch"}}}],
    "edges": [{"id": "1", "source": "1", "sourceHandle": "next", "target": "3", "targetHandle": "prev"},
      {"id": "2", "source": "2", "sourceHandle": "fieldOutput", "target": "3", "targetHandle": "fieldInput/image"}]}

setUploadedInterpretedScenes(parseInterpretedScenes($(%*[
  layoutScene("layouts/bar", %*[
    {"name": "side", "label": "Side", "type": "string", "value": "top", "access": "public", "persist": "memory"},
    {"name": "seconds", "label": "Show seconds", "type": "boolean", "value": "false", "access": "public",
      "persist": "memory"}]),
  layoutScene("layouts/desk", %*[
    {"name": "clock", "label": "Clock", "type": "boolean", "value": "true", "access": "public", "persist": "memory"},
    {"name": "photo", "label": "Photo", "type": "image", "value": "", "access": "public", "persist": "memory"},
    {"name": "layout", "label": "", "type": "string", "value": "wide", "access": "public", "persist": "memory"}])])))
resetInterpretedScenes()

proc settings(layout: FrameScene): JsonNode =
  ## A layout's own settings: its state without the interval every scene has.
  result = layout.state.copy()
  result.delete("refreshInterval")

var aroundFocus: FrameScene
var layoutsRead: seq[string] # what the page asked of layouts the frame does not wear
proc layoutUnworn(id: string): FrameScene {.nimcall, gcsafe.} =
  ## types.layoutToWear, as the interpreter's: a layout with a switch, a field
  ## called as the page's own select is, and one the panel cannot edit.
  {.cast(gcsafe).}:
    layoutsRead.add id
    if id == "layouts/desk":
      result = InterpretedFrameScene(id: id.SceneId, state: %*{"clock": true, "layout": "wide", "photo": {"a": 1}},
        publicStateFields: @[StateField(name: "clock", label: "Clock", fieldType: "boolean"),
          StateField(name: "photo", label: "Photo", fieldType: "image"),
          StateField(name: "layout", label: "", fieldType: "string")])

proc layoutAroundFocus(): FrameScene {.nimcall, gcsafe.} =
  {.cast(gcsafe).}:
    aroundFocus

check "the_frame_page_has_the_layout_and_scans_on_the_network_line":
  var actions: seq[string]
  layoutListing = proc (): seq[LayoutEntry] {.nimcall, gcsafe.} =
    @[LayoutEntry(id: "layouts/bar", name: "Bar"), LayoutEntry(id: "layouts/desk", name: "Desk"),
      LayoutEntry(id: "layouts/gone", name: "Gone")]
  layoutToWear = layoutUnworn
  var applied: seq[JsonNode]
  frameSettingsApply = proc (changes: JsonNode) {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}: applied.add changes
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}:
      result = %*{"wifi": {"state": "connected", "ssid": "Home", "rssi": -61, "ip": "192.168.1.20",
        "networks": ["Home", "Cafe"], "scanning": false, "password": true},
        "rotate": 0, "renderScale": 0, "version": "2026.11.5"}
  frameSettingsAction = proc (action: string) {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}: actions.add action
  let scene = newSettings(frameConfig)
  # Opened on the frame page by name: that is what it says it is. The
  # dispatcher hands it the layout of the scene it was opened from.
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame",
    "layout": {"sceneId": "layouts/bar"}}})
  doAssert scene.state["page"].getStr() == "frame"
  doAssert scene.shownName == "Frame settings", scene.shownName
  doAssert scene.heldLayout(layoutListing()) == "layouts/bar"
  # The layout goes on at the first pass after the switch (the interpreter's
  # ensureBuiltInLayout), and the page's name is its taskbar's to show.
  var image = scene.draw()
  doAssert not scene.wornLayout.isNil and scene.wornLayout.id.string == "layouts/bar"
  doAssert scene.wornLayout.shownName == "Frame settings"
  doAssert scene.wornLayout.settings == %*{"side": "top", "seconds": false}, $scene.wornLayout.settings
  # On the list, Layout's row names the layout the frame shows its scenes in.
  doAssert "Layout\nBar\n" in texts(scene.tree(480, 480, false, "", info = frameSettingsRead())), texts(pageTree())
  # Scan is a button on the network select's own line.
  scene.openSection(SWifi)
  let network = target().regions.filterIt(it.field == 4)[0]
  let scan = regionWith(20000)
  doAssert scan.x >= network.x + network.w and abs((scan.y + scan.h / 2) - (network.y + network.h / 2)) < 4,
    $scan & " " & $network
  scene.tap(scan)
  doAssert "scan" in actions, $actions
  # The layout's own settings, under its select, with what they hold.
  discard scene.draw()
  scene.tap(regionWith(0))
  scene.openSection(SLayout)
  image = scene.draw()
  image.preview("settings-frame-layout")
  let
    select = target().regions.filterIt(it.field == 4)[0]
    side = regionWith(1001)
    seconds = regionWith(2002)
  doAssert select.y + select.h <= side.y and side.y + side.h <= seconds.y, $[select.y, side.y, seconds.y]
  proc section(): string = texts(scene.tree(480, 480, false, "", info = frameSettingsRead()))
  proc edits(): JsonNode =
    ## What is edited and not saved; nil for nothing (the app empties a key of its state with null).
    result = scene.state{"frameValues"}
    if not result.isNil and result.kind == JNull: result = nil
  doAssert "Layout\nNo layout\nBar\nDesk\nGone\nSide\nShow seconds" in section(), section()
  doAssert layoutsRead.len == 0, "the layout worn is read as it runs"
  # Save keeps what was changed there on the frame, under the layout's id, and
  # puts it on the layout at once: the rest stays the install's to say, and
  # nothing of it is the host's.
  scene.tap(seconds)
  discard scene.draw()
  scene.tap(regionWith(1))
  doAssert scene.wornLayout.settings == %*{"side": "top", "seconds": true}, $scene.wornLayout.settings
  doAssert savedLayoutState("layouts/bar") == %*{"seconds": true}, $savedLayoutState("layouts/bar")
  doAssert chosenLayout() == "" and applied.len == 0 and edits().isNil
  doAssert scene.state["section"].getInt() == -1, "a layout saved is done with: the list"
  # And back to what the install says: saved as well, on the layout at once.
  for on in [false, true]:
    scene.openSection(SLayout)
    discard scene.draw()
    scene.tap(regionWith(2002))
    discard scene.draw()
    scene.tap(regionWith(1))
    doAssert scene.wornLayout.settings == %*{"side": "top", "seconds": on}, $scene.wornLayout.settings
    doAssert savedLayoutState("layouts/bar") == %*{"seconds": on}, $savedLayoutState("layouts/bar")
  scene.openSection(SLayout)
  # Another layout picked: its settings in their place before anything is
  # saved, what was changed of the last one's let go. A field may be called as
  # the select is, and one the panel cannot edit is left out.
  discard scene.draw()
  scene.tap(regionWith(2002))
  doAssert edits().len == 1
  proc pick(row: int) =
    ## The select's list open, and its option `row` (from 0) tapped.
    discard scene.draw()
    scene.tap(target().regions.filterIt(it.field == 4)[0])
    discard scene.draw()
    scene.tap(regionWith(OptionBase + row))
  pick(2)
  doAssert edits() == %*{"layout": "layouts/desk"}, $edits()
  doAssert "Gone\nClock\nlayout" in section() and "Side" notin section() and "Photo" notin section(), section()
  doAssert chosenLayout() == "" and layoutsRead.len > 0
  image = scene.draw()
  image.preview("settings-frame-layout-picked")
  # Save: both, at once.
  scene.tap(regionWith(2001))
  discard scene.draw()
  scene.tap(regionWith(1))
  doAssert chosenLayout() == "layouts/desk"
  doAssert savedLayoutState("layouts/desk") == %*{"clock": false}, $savedLayoutState("layouts/desk")
  doAssert scene.wornLayout.settings == %*{"side": "top", "seconds": true}, "not the one it wore"
  doAssert applied.len == 0 and scene.state["section"].getInt() == -1
  # With nothing to save, Save leaves the page the same.
  scene.openSection(SLayout)
  discard scene.draw()
  scene.tap(regionWith(1))
  doAssert scene.state["section"].getInt() == -1 and chosenLayout() == "layouts/desk"
  scene.openSection(SLayout)
  # One that cannot be read, no layout and each scene's own have none.
  # (Chosen on the frame now, "As each scene says" is the list's first.)
  for row in [4, 1, 0]:
    pick(row)
    doAssert section().strip().endsWith("Gone"), section()
  # Where the frame holds the code editor, Layout has a code button that opens
  # the layout's code; no other page of the frame's has one.
  pick(2)
  sceneSwitcherListing = proc (): seq[SwitcherEntry] {.nimcall, gcsafe.} =
    @[SwitcherEntry(id: "scenes/weather", name: "Weather"), SwitcherEntry(id: "my-editor", name: "Code editor")]
  image = scene.draw()
  image.preview("settings-frame-layout-code")
  let codeButton = regionWith(3)
  doAssert not hasGear() and codeButton.x + codeButton.w <= regionWith(1).x
  doAssert codeButton.w > codeButton.h, "wider than tall: " & $codeButton
  sent.setLen(0)
  scene.tap(regionWith(3))
  doAssert sent.len >= 1 and sent[0][1] == %*{"sceneId": "my-editor", "state": {"open": "layouts/bar"}}, $sent
  sent.setLen(0)
  # Back goes to the list, and what was picked and not saved with it.
  discard scene.draw()
  scene.tap(regionWith(0))
  doAssert scene.state["page"].getStr() == "frame" and scene.state["section"].getInt() == -1
  doAssert edits().isNil and chosenLayout() == "layouts/desk"
  doAssert scene.shownName == "Frame settings"
  discard scene.draw()
  doAssert not has(3), "a code button on the frame page's list"
  sceneSwitcherListing = proc (): seq[SwitcherEntry] {.nimcall, gcsafe.} =
    @[SwitcherEntry(id: "scenes/weather", name: "Weather")]
  chooseLayout("")
  scene.openSection(SLayout)
  # In a window beside the scene with the focus (a desktop) the page wears no
  # layout itself: the one instance went along with the focus. It still holds
  # the frame's, and its settings are that instance's (types.frameLayoutShown).
  aroundFocus = scene.wornLayout
  scene.wornLayout = nil
  frameLayoutShown = layoutAroundFocus
  doAssert scene.heldLayout(layoutListing()) == "layouts/bar"
  layoutsRead.setLen(0)
  discard scene.draw()
  discard regionWith(2002)
  doAssert layoutsRead.len == 0
  frameLayoutShown = nil
  aroundFocus = nil
  # Safe mode (docs/scene-layouts.md): no layout around it, on Layout, as a
  # layout is what it is for; Back goes to the list, and then to the scene.
  let safe = newSettings(frameConfig)
  safe.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame",
    "noLayout": true}})
  doAssert safe.state["page"].getStr() == "frame" and safe.state["section"].getInt() == SLayout, $safe.state
  discard safe.draw()
  safe.tap(regionWith(0))
  doAssert safe.state["section"].getInt() == -1
  discard safe.draw()
  sent.setLen(0)
  safe.tap(regionWith(0))
  doAssert sent.len >= 1 and sent[0][0] == evSceneSettings, "back to the scene: " & $sent
  safe.send("close", %*{})
  # Opened straight on Layout (`{page: "layout"}`, the Contents' title): Back
  # and Save there leave for where it was opened from, not the page's list.
  for button in [0, 1]:
    let straight = newSettings(frameConfig)
    straight.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather",
      "opened": "layout"}})
    doAssert straight.state["page"].getStr() == "frame" and straight.state["section"].getInt() == SLayout, $straight.state
    discard straight.draw()
    sent.setLen(0)
    straight.tap(regionWith(button))
    doAssert sent.len >= 1 and sent[0][0] == evSceneSettings, $button & " leaves: " & $sent
    straight.send("close", %*{})
  frameSettingsRead = nil
  frameSettingsAction = nil
  frameSettingsApply = nil
  layoutListing = nil
  layoutToWear = nil
  chooseLayout("")
  echo "layout row ok"

proc categorized(): seq[LayoutEntry] {.nimcall, gcsafe.} =
  ## As a Pi lists them, in its tables' order: categories as the scenes have
  ## them, and two layouts without one.
  @[LayoutEntry(id: "tiling", name: "Tiling", desktop: true, category: " Desktop layouts "),
    LayoutEntry(id: "bar", name: "Bottom bar", category: "Single app layouts"),
    LayoutEntry(id: "wall", name: "Gallery wall", category: "Photos"),
    LayoutEntry(id: "w98", name: "Windows 98", desktop: true),
    LayoutEntry(id: "polaroid", name: "Polaroid"),
    LayoutEntry(id: "mac", name: "macOS", desktop: true, category: "Multi app layouts")]

check "the_layouts_go_by_category_each_by_name":
  # The page groups the layouts by category, the groups by name and each by
  # name, under a heading each; a heading picks nothing. A layout without a
  # category joins the store's shelf for its kind (Multi app layouts, Single
  # app layouts), and one that names a shelf's former title ("Desktop
  # layouts", Tiling's) joins the shelf of today.
  layoutListing = categorized
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}:
      result = %*{"rotate": 0, "renderScale": 0, "version": "2026.11.9"}
  let scene = newSettings(frameConfig)
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  scene.openSection(SLayout)
  # The select's list, in the order it is drawn.
  doAssert "No layout\nMulti app layouts\nmacOS\nTiling\nWindows 98\nPhotos\nGallery wall\n" &
    "Single app layouts\nBottom bar\nPolaroid\n" in scene.words(), scene.words()
  proc pick(row: int): string =
    discard scene.draw()
    # The Layout section's one select box.
    scene.tap(target().regions.filterIt(it.field == 4)[0])
    var image = scene.draw()
    if previews.len > 0 and row == 1: image.writeFile(previews / "settings-layouts.png")
    scene.tap(regionWith(OptionBase + row))
    scene.state{"frameValues"}{"layout"}.getStr()
  # No layout, Multi app layouts, macOS, Tiling, Windows 98, Photos, Gallery
  # wall, Single app layouts, Bottom bar, Polaroid
  doAssert pick(1) == "", "a heading picks nothing"
  doAssert pick(2) == "mac"
  doAssert pick(4) == "w98"
  doAssert pick(5) == "w98", "a heading picks nothing"
  doAssert pick(6) == "wall"
  doAssert pick(7) == "wall", "a heading picks nothing"
  doAssert pick(8) == "bar"
  doAssert pick(9) == "polaroid"
  scene.send("close", %*{})
  # One group alone needs no heading: by name.
  layoutListing = proc (): seq[LayoutEntry] {.nimcall, gcsafe.} =
    @[LayoutEntry(id: "b", name: "polaroid"), LayoutEntry(id: "a", name: "Bottom bar")]
  let plain = newSettings(frameConfig)
  plain.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  plain.openSection(SLayout)
  doAssert "No layout\nBottom bar\npolaroid\n" in plain.words() and "Single app layouts" notin plain.words(),
    plain.words()
  frameSettingsRead = nil
  layoutListing = nil
  echo "layouts in order ok"

check "the_frame_page_sets_the_clock_and_offers_an_update":
  var
    actions: seq[string]
    applied: seq[JsonNode]
    updateState = 3
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}:
      result = %*{"wifi": {"state": "connected", "ssid": "Home", "rssi": -61, "ip": "192.168.1.20",
        "networks": ["Home"], "scanning": false, "password": true},
        "rotate": 0, "renderScale": 0, "version": "2026.11.5", "clock": "2026-11-09 08:57",
        "updateState": updateState, "updateVersion": "2026.11.6"}
  frameSettingsApply = proc (values: JsonNode) {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}: applied.add values
  frameSettingsAction = proc (action: string) {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}: actions.add action
  let scene = newSettings(frameConfig)
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  discard scene.draw()
  # On the list: the release waiting, and the clock as it is.
  var words = texts(scene.tree(480, 480, false, "", info = frameSettingsRead()))
  doAssert "Updates\n2026.11.6 available\n" in words and "Date and time\n2026-11-09 08:57\n" in words, words
  # Installing restarts the frame: it asks twice, like Reboot. Updates has
  # the version, what the plane said and the button.
  scene.openSection(SUpdates)
  words = texts(scene.tree(480, 480, false, "", info = frameSettingsRead()))
  doAssert "Version\n2026.11.5\nUpdate\n2026.11.6 available\n" in words, words
  if previews.len > 0: scene.draw().writeFile(previews / "settings-frame-updates.png")
  scene.tap(regionWith(20006))
  doAssert "installUpdate" notin actions, $actions
  discard scene.draw()
  scene.scrollTo(0)
  discard scene.draw()
  scene.tap(regionWith(20006))
  doAssert "installUpdate" in actions, $actions
  # With nothing to install it offers to look again, and not while it looks.
  updateState = 2
  discard scene.draw()
  scene.scrollTo(0)
  discard scene.draw()
  scene.tap(regionWith(20005))
  doAssert "checkUpdate" in actions, $actions
  updateState = 1
  discard scene.draw()
  doAssert not has(20005)
  # The clock goes to the host as it was typed, and only when it was edited.
  scene.tap(regionWith(0))
  scene.openSection(SClock)
  if previews.len > 0: scene.draw().writeFile(previews / "settings-frame-clock.png")
  doAssert "Online, the clock follows network time." in texts(scene.tree(480, 480, false, "",
    info = frameSettingsRead()))
  scene.state["frameValues"] = %*{"clock": "2026-11-09 07:30"}
  discard scene.draw()
  scene.tap(regionWith(1))
  doAssert applied.len == 1, $applied
  doAssert applied[0]{"clock"}.getStr() == "2026-11-09 07:30", $applied
  frameSettingsRead = nil
  frameSettingsApply = nil
  frameSettingsAction = nil
  echo "clock and update ok"

check "the_frame_page_updates_the_store_scenes":
  # The store scenes with a newer version, as the scene store's host has them
  # from the control plane (docs/scene-store.md "What has updates"): a line,
  # and Update scenes asks twice and hands the host `updateAll`.
  var
    storeFacts = %*{"busy": "", "updates": [
      {"store": "a", "name": "Rain radar", "from": 1, "to": 2},
      {"store": "b", "name": "Terminal", "from": 1, "to": 2, "owner": true}]}
    storeAsked: seq[(string, string)]
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    %*{"rotate": 0, "renderScale": 0, "version": "2026.11.5", "updateState": 2}
  sceneStoreRead = proc (asker: string): string {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}: $storeFacts
  sceneStoreAction = proc (asker, action, args: string) {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}: storeAsked.add((asker, action))
  let scene = newSettings(frameConfig)
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  discard scene.draw()
  doAssert "Updates\n2 scene updates\n" in texts(scene.tree(480, 480, false, "",
    info = frameSettingsRead()))
  scene.openSection(SUpdates)
  doAssert "Scenes\n2 updates\n" in texts(scene.tree(480, 480, false, "",
    info = frameSettingsRead()))
  var image = scene.draw()
  image.preview("frame-scene-updates")
  scene.tap(regionWith(20007))
  doAssert storeAsked.len == 0, "it asks twice"
  image = scene.draw()
  image.preview("frame-scene-updates-again")
  scene.tap(regionWith(20007))
  doAssert storeAsked == @[(SceneSettingsId, "updateAll")], $storeAsked
  # While they update, and with only the owner's left, nothing to press.
  storeFacts["busy"] = %"updateAll"
  discard scene.draw()
  doAssert not has(20007)
  storeFacts["busy"] = %""
  storeFacts["updates"] = %*[storeFacts["updates"][1]]
  discard scene.draw()
  doAssert not has(20007)
  # No plane (no `updates`): no line, no button.
  storeFacts.delete("updates")
  discard scene.draw()
  doAssert not has(20007)
  # Nor a row on the list, where nothing is known of a release either.
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    %*{"rotate": 0, "renderScale": 0, "version": "2026.11.5"}
  scene.tap(regionWith(0))
  discard scene.draw()
  doAssert not shown(RowOf + SUpdates)
  scene.send("close", %*{})
  sceneStoreRead = nil
  sceneStoreAction = nil
  frameSettingsRead = nil
  echo "scene updates ok"

check "the_frame_page_offers_tap_and_click_sounds":
  var
    applied: seq[JsonNode]
    sounds = true
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}:
      result = %*{"wifi": {"state": "connected", "ssid": "Home", "rssi": -61, "ip": "192.168.1.20",
        "networks": ["Home"], "scanning": false, "password": true},
        "rotate": 0, "renderScale": 0, "version": "2026.11.14"}
      if sounds:
        result["clickSounds"] = %"normal"
  frameSettingsApply = proc (values: JsonNode) {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}: applied.add values
  let scene = newSettings(frameConfig)
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  discard scene.draw()
  proc boxes(): seq[UiRegion] = target().regions.filterIt(it.field == 4)
  proc optionShown(i: int): bool =
    target().regions.anyIt(it.handlers[ueClick] == OptionBase + i + 1)
  # A frame that makes no sound has no Sounds row.
  sounds = false
  discard scene.draw()
  doAssert not shown(RowOf + SSounds), "a Sounds row on a frame that makes no sound"
  sounds = true
  # One that does: its row says the mode, and its section is the one select,
  # its two modes.
  doAssert "Sounds\nNormal\n" in texts(scene.tree(480, 480, false, "",
    info = frameSettingsRead()))
  scene.openSection(SSounds)
  if previews.len > 0: scene.draw().writeFile(previews / "settings-frame-sounds.png")
  doAssert boxes().len == 1
  scene.tap(boxes()[0])
  discard scene.draw()
  doAssert optionShown(1) and not optionShown(2), "the sounds select has two options"
  # Silent, its first option, and Save hands the name over.
  scene.tap(regionWith(OptionBase + 0))
  discard scene.draw()
  scene.tap(regionWith(1))
  doAssert applied.len == 1 and applied[0] == %*{"clickSounds": "silent"}, $applied
  scene.send("close", %*{})
  frameSettingsRead = nil
  frameSettingsApply = nil
  echo "tap and click sounds ok"

check "the_frame_page_offers_the_volume_mute_and_outputs":
  # docs/audio.md: a frame that is heard has a Volume bar on Sounds, live as
  # the brightness's, a Mute switch, and on a Pi where media and signals go,
  # Automatic saying the output that plays now.
  var
    applied {.global.}: seq[JsonNode]
    held {.global.} = %*{"volume": 40, "muted": false}
    pi {.global.} = true
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}:
      result = %*{"wifi": {"state": "connected", "ssid": "Home", "rssi": -61, "ip": "192.168.1.20",
        "networks": ["Home"], "scanning": false, "password": true},
        "rotate": 0, "renderScale": 0, "version": "2026.12.7",
        "volume": held{"volume"}.getInt(), "muted": held{"muted"}.getBool()}
      if pi:
        result["soundOutputs"] = %*[
          {"id": "alsa:vc4hdmi0", "kind": "hdmi", "name": "HDMI 1", "present": true, "media": true, "feedback": true},
          {"id": "alsa:Headphones", "kind": "headphones", "name": "Headphone jack", "present": true},
          {"id": "alsa:Device", "kind": "usb", "name": "USB Audio Device", "present": false}]
        result["soundMedia"] = %""
        result["soundFeedback"] = %""
  frameSettingsApply = proc (values: JsonNode) {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}:
      applied.add values.copy()
      for key in ["volume", "muted"]:
        if not values{key}.isNil: held[key] = values{key}
  let scene = newSettings(frameConfig)
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  discard scene.draw()
  # The list's row says the level.
  doAssert "Sounds\n40%\n" in texts(scene.tree(480, 480, false, "", info = frameSettingsRead())),
    texts(scene.tree(480, 480, false, "", info = frameSettingsRead()))
  scene.openSection(SSounds)
  if previews.len > 0: scene.draw().writeFile(previews / "settings-frame-volume.png")
  let said = words(scene)
  doAssert "Volume 40%" in said and "Mute" in said and "Media plays on" in said and "Signals sound on" in said, said
  doAssert "Automatic (now HDMI 1)" in said, said
  # Dragged: heard as it moves, kept when it lifts.
  let b = barRegion(3)
  proc finger(x, y: float32): JsonNode = %*{"x": x, "y": y, "pointerId": 1, "pointerType": "touch"}
  scene.send("pointerDown", finger(b.x + b.w * 0.6, b.y + b.h / 2))
  scene.send("pointerUp", finger(b.x + b.w * 0.6, b.y + b.h / 2))
  doAssert applied == @[%*{"volume": 60, "live": true}, %*{"volume": 60}], $applied
  doAssert "Volume 60%" in words(scene), words(scene)
  # The outputs to pick from: Automatic, then each, one gone said so.
  discard scene.draw()
  scene.tap(selects()[0])
  discard scene.draw()
  doAssert "USB Audio Device (not connected)" in words(scene), words(scene)
  # The headphone jack, the third option (after Automatic and HDMI 1), and
  # Save hands its id over.
  scene.tap(regionWith(OptionBase + 2))
  discard scene.draw()
  scene.tap(regionWith(1))
  doAssert applied[^1] == %*{"soundMedia": "alsa:Headphones"}, $applied
  scene.send("close", %*{})
  # An ESP32's: the bar and the mute, nothing to route.
  pi = false
  let board = newSettings(frameConfig)
  board.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  board.openSection(SSounds)
  doAssert "Volume" in words(board) and "Media plays on" notin words(board), words(board)
  board.send("close", %*{})
  frameSettingsRead = nil
  frameSettingsApply = nil
  echo "volume and outputs ok"

check "the_frame_page_has_the_mixer_and_the_microphone":
  # docs/audio.md "The mixer", "Microphones": every source with its own bar,
  # its mute and, playing on in the background, Stop and when it stops by
  # itself; a recording listed with no bar; the microphone's switch, its gain
  # and the input that records, saved with Save.
  var
    applied {.global.}: seq[JsonNode]
  let stops = 1767900600000 # 2026-01-08 19:30 UTC
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}:
      result = %*{"rotate": 0, "renderScale": 0, "version": "2026.12.7", "volume": 70, "muted": false,
        "soundOutputs": [{"id": "alsa:vc4hdmi0", "kind": "hdmi", "name": "HDMI 1", "present": true,
          "media": true, "feedback": true}],
        "soundMedia": "", "soundFeedback": "",
        "soundSources": [
          {"source": "feedback", "scene": "", "key": "feedback", "kind": "feedback", "state": "paused",
           "background": false, "volume": 100, "muted": false, "output": "hdmi", "peak": [0, 0]},
          {"source": "internet-radio/radio", "scene": "internet-radio", "key": "radio", "kind": "audio",
           "state": "playing", "background": true, "volume": 80, "muted": false, "output": "hdmi",
           "peak": [0.2, 0.2], "label": "Night Harbor FM", "stopAt": stops,
           "meta": {"name": "Night Harbor FM", "stream": "Tide Pools - Slow Water"}},
          {"source": "voice-memos/memo", "scene": "voice-memos", "key": "memo", "kind": "record", "state": "playing",
           "background": false, "volume": 100, "muted": false, "output": "", "peak": [0.1, 0.1]}],
        "soundInputs": [
          {"id": "alsa:Device", "kind": "usb", "name": "USB PnP Sound Device", "present": true, "record": true,
           "voice": true},
          {"id": "alsa:seeed2micvoicec", "kind": "i2s", "name": "ReSpeaker 2-Mic", "present": true}],
        "microphoneOff": false, "inputGain": 0, "soundRecord": ""}
  frameSettingsApply = proc (values: JsonNode) {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}: applied.add values.copy()
  sceneSwitcherListing = proc (): seq[SwitcherEntry] {.nimcall, gcsafe.} =
    @[SwitcherEntry(id: "scenes/weather", name: "Weather"), SwitcherEntry(id: "internet-radio", name: "Internet radio"),
      SwitcherEntry(id: "voice-memos", name: "Voice memos")]
  let scene = newSettings(frameConfig)
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  discard scene.draw()
  doAssert "Sounds\n70% · Recording\n" in texts(scene.tree(480, 480, false, "", info = frameSettingsRead())),
    texts(scene.tree(480, 480, false, "", info = frameSettingsRead()))
  scene.openSection(SSounds)
  let said = words(scene, 480, 1400)
  if previews.len > 0: scene.drawSized(480, 1400).writeFile(previews / "settings-frame-mixer.png")
  doAssert "Playing now" in said and "Microphone\n" in said and "Microphone gain" in said and
    "Records with" in said and "Voice chat hears with" notin said, said
  # By the scene's own name; what plays (a radio's song as it changes), and
  # when it stops on a line of its own.
  doAssert "Internet radio\nTide Pools - Slow Water\nStops at " in said and "Voice memos\nRecording" in said and
    "Volume 80%" in said, said
  doAssert "Taps, keys and tones" in said, said
  # In order: the frame's volume and Mute, what plays, where it plays, the
  # microphone.
  doAssert said.find("Mute") < said.find("Playing now") and said.find("Playing now") < said.find("Media plays on") and
    said.find("Media plays on") < said.find("Microphone\n"), said
  # Stop, once: the source ends by its key.
  scene.tap(withText("Stop"))
  doAssert applied[^1] == %*{"stopSource": "internet-radio/radio"}, $applied
  # Its Mute (the first is the frame's switch): its own level, kept.
  discard scene.drawSized(480, 1400)
  scene.tap(withText("Mute", 2))
  doAssert applied[^1] == %*{"sourceLevel": {"source": "internet-radio/radio", "volume": 80, "muted": true,
    "live": false}}, $applied
  # The microphone's switch, on while it works: off, and Save hands the
  # host's `microphoneOff` alone over.
  discard scene.drawSized(480, 1400)
  scene.tap(regionWith(2000 + 3))
  discard scene.drawSized(480, 1400)
  scene.tap(regionWith(1))
  doAssert applied[^1] == %*{"microphoneOff": true}, $applied
  scene.send("close", %*{})
  frameSettingsRead = nil
  frameSettingsApply = nil
  sceneSwitcherListing = proc (): seq[SwitcherEntry] {.nimcall, gcsafe.} =
    @[SwitcherEntry(id: "scenes/weather", name: "Weather")]
  echo "mixer and microphone ok"

check "the_frame_page_lists_what_the_browser_plays":
  # The browser's preview (wasm_main.nim's read; docs/audio.md "The
  # browser"): no frame volume, the page's sources alone. The Sounds row
  # says how many play, the page lists them with their bars and says whose
  # volume is heard.
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}:
      result = %*{"rotate": 0, "renderScale": 0, "version": "2026.12.7",
        "soundSources": [
          {"source": "internet-radio/radio", "scene": "internet-radio", "key": "radio", "kind": "audio",
           "state": "playing", "background": true, "volume": 100, "muted": false, "output": "browser",
           "peak": [0.2, 0.2], "label": "Heart 80s", "meta": {"name": "Heart 80s", "stream": "Carly Simon - Why"}}]}
  sceneSwitcherListing = proc (): seq[SwitcherEntry] {.nimcall, gcsafe.} =
    @[SwitcherEntry(id: "scenes/weather", name: "Weather"), SwitcherEntry(id: "internet-radio", name: "Internet radio")]
  let scene = newSettings(frameConfig)
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  discard scene.draw()
  doAssert "Sounds\n1 playing\n" in texts(scene.tree(480, 480, false, "", info = frameSettingsRead())),
    texts(scene.tree(480, 480, false, "", info = frameSettingsRead()))
  scene.openSection(SSounds)
  let said = words(scene, 480, 1000)
  doAssert "Playing now" in said and "Internet radio\nCarly Simon - Why" in said and "Volume 100%" in said and
    "There is no frame volume here" in said, said
  # One that stops in ten seconds (its stop time, or Stop here) leaves the
  # list then: the page is drawn again just after, on every host.
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}:
      result = %*{"rotate": 0, "renderScale": 0, "version": "2026.12.7",
        "soundSources": [
          {"source": "internet-radio/radio", "scene": "internet-radio", "key": "radio", "kind": "audio",
           "state": "playing", "background": true, "volume": 100, "muted": false, "output": "browser",
           "peak": [0.2, 0.2], "label": "Heart 80s", "stopAt": int64(epochTime() * 1000) + 10_000}]}
  discard scene.draw()
  doAssert lastSleep > 9 and lastSleep < 11.5, $lastSleep
  # Then nothing plays: the page open says so.
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}:
      result = %*{"rotate": 0, "renderScale": 0, "version": "2026.12.7", "soundSources": []}
  let after = words(scene, 480, 1000)
  doAssert "Nothing is playing." in after and "Playing now" notin after, after
  scene.send("close", %*{})
  frameSettingsRead = nil
  sceneSwitcherListing = proc (): seq[SwitcherEntry] {.nimcall, gcsafe.} =
    @[SwitcherEntry(id: "scenes/weather", name: "Weather")]
  echo "browser sources ok"

check "an_esp32_with_a_codec_has_its_one_speaker_and_microphone":
  # What an ESP32 with a codec hands over (fos_frame_settings.c, the sources
  # added by embedded_runtime.nim): one speaker, one microphone, so nothing to
  # pick where sound plays or which input records; the mixer's sources as a
  # Pi's.
  let stops = 1767900600000 # 2026-01-08 19:30 UTC
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}:
      result = %*{"rotate": 0, "renderScale": 0, "version": "2026.12.7", "volume": 60, "muted": false,
        "clickSounds": "normal",
        "soundOutputs": [{"id": "speaker", "kind": "speaker", "name": "Speaker", "present": true,
          "media": true, "feedback": true}],
        "soundSources": [
          {"source": "internet-radio/radio", "scene": "internet-radio", "key": "radio", "kind": "audio",
           "state": "playing", "background": true, "volume": 70, "muted": false, "output": "speaker",
           "peak": [0.3, 0.3], "label": "Night Harbor FM", "stopAt": stops}],
        "microphoneOff": false, "inputGain": 6,
        "soundInputs": [{"id": "codec", "kind": "codec", "name": "Microphone", "present": true}]}
  sceneSwitcherListing = proc (): seq[SwitcherEntry] {.nimcall, gcsafe.} =
    @[SwitcherEntry(id: "scenes/weather", name: "Weather"), SwitcherEntry(id: "internet-radio", name: "Internet radio")]
  let scene = newSettings(frameConfig)
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  discard scene.draw()
  scene.openSection(SSounds)
  let said = words(scene, 480, 1000)
  if previews.len > 0: scene.drawSized(480, 1000).writeFile(previews / "settings-frame-mixer-esp32.png")
  doAssert "Playing now" in said and "Internet radio\nNight Harbor FM\nStops at " in said and "Volume 70%" in said, said
  doAssert "Microphone\n" in said and "Microphone gain" in said, said
  # One of each: no choice to make.
  doAssert "Records with" notin said and "Media plays on" notin said and "Voice chat hears with" notin said, said
  scene.send("close", %*{})
  frameSettingsRead = nil
  sceneSwitcherListing = proc (): seq[SwitcherEntry] {.nimcall, gcsafe.} =
    @[SwitcherEntry(id: "scenes/weather", name: "Weather")]
  echo "an ESP32's speaker and microphone ok"

check "the_frame_page_offers_a_frontlight":
  # A frontlit e-paper (an ESP32's fos_frontlight.c): Display has a bar for
  # its lamp's level and one for its color, as the brightness's: on the glass
  # as a finger moves (`live`), saved when it lifts and at each step, with
  # nothing to Save. E-paper draws the bar again at the lift alone.
  var
    applied {.global.}: seq[JsonNode]
    held {.global.} = %*{"frontlight": 0, "frontlightWarmth": 50}
    lamp {.global.} = true
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}:
      result = %*{"wifi": {"state": "connected", "ssid": "Home", "rssi": -61, "ip": "192.168.1.20",
        "networks": ["Home"], "scanning": false, "password": true},
        "rotate": 270, "renderScale": 0, "version": "2026.12.3"}
      if lamp:
        for key in ["frontlight", "frontlightWarmth"]:
          result[key] = %held{key}.getInt()
  frameSettingsApply = proc (values: JsonNode) {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}:
      applied.add values.copy()
      for key in ["frontlight", "frontlightWarmth"]:
        if not values{key}.isNil:
          held[key] = %values{key}.getInt()
  let paper = FrameConfig(width: 480, height: 800, device: "waveshare.EPD_4in26", scalingMode: "cover",
    saveAssets: %*false)
  let scene = newSettings(paper)
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  proc words(scene: FrameScene): string =
    texts(scene.tree(480, 800, false, "", info = frameSettingsRead()))
  proc bar(index: int): UiRegion = barRegion(index)
  proc finger(x, y: float32): JsonNode = %*{"x": x, "y": y, "pointerId": 1, "pointerType": "touch"}
  scene.openSection(SDisplay, 480, 800)
  doAssert "Light off\nLight color 50% warm" in words(scene), words(scene)
  # Dragged along the light's bar: the lamp follows the finger.
  var b = bar(1)
  scene.send("pointerDown", finger(b.x + b.w * 0.25, b.y + b.h / 2))
  scene.send("pointerMove", finger(b.x + b.w * 0.8, b.y + b.h / 2))
  scene.send("pointerUp", finger(b.x + b.w * 0.8, b.y + b.h / 2))
  doAssert applied == @[%*{"frontlight": 25, "live": true}, %*{"frontlight": 80, "live": true},
    %*{"frontlight": 80}], $applied
  if previews.len > 0: scene.drawSized(480, 800).writeFile(previews / "frame-frontlight.png")
  doAssert "Light 80%" in words(scene), words(scene)
  # And the color's, on its own.
  discard scene.drawSized(480, 800)
  b = bar(2)
  scene.send("pointerDown", finger(b.x + b.w - 1, b.y + b.h / 2))
  scene.send("pointerUp", finger(b.x + b.w - 1, b.y + b.h / 2))
  doAssert applied[^1] == %*{"frontlightWarmth": 100} and "Light color 100% warm" in words(scene), $applied
  # The steps: 10 % down to 10, then 5, then off, and the same up.
  var steps: seq[int]
  proc step(up: int) =
    discard scene.drawSized(480, 800)
    scene.tap(regionWith(20000 + 21 + 2 + up)) # HAction + ABarStep, the second bar
    steps.add applied[^1]{"frontlight"}.getInt(-1)
  held["frontlight"] = %20
  for up in [0, 0, 0, 0, 1, 1, 1]: step(up)
  doAssert steps == @[10, 5, 0, 0, 5, 10, 20], $steps
  scene.send("close", %*{})
  # A frame without one has neither.
  lamp = false
  let plain = newSettings(paper)
  plain.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  plain.openSection(SDisplay, 480, 800)
  doAssert "Light" notin words(plain)
  plain.send("close", %*{})
  frameSettingsRead = nil
  frameSettingsApply = nil
  echo "frontlight ok"

check "the_frame_page_offers_an_experimental_waveform":
  # A panel with an experimental waveform (docs/epaper-waveforms.md): the
  # host hands over the ids it has, Display picks one by the table's title,
  # and the one picked says what it is, its warning and whose work it is.
  var
    applied: seq[JsonNode]
    waves = %*["stock", "fastwave"]
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}:
      result = %*{"wifi": {"state": "connected", "ssid": "Home", "rssi": -61, "ip": "192.168.1.20",
        "networks": ["Home"], "scanning": false, "password": true},
        "rotate": 0, "renderScale": 0, "version": "2026.12.3"}
      if waves.len > 0:
        result["epaperWaveform"] = %"stock"
        result["epaperWaveforms"] = waves
  frameSettingsApply = proc (values: JsonNode) {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}: applied.add values
  let scene = newSettings(frameConfig)
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  proc boxes(): seq[UiRegion] = target().regions.filterIt(it.field == 4)
  proc words(): string = texts(scene.tree(480, 480, false, "", info = frameSettingsRead()))
  discard scene.draw()
  doAssert "Fastwave" notin words(), words()
  scene.openSection(SDisplay)
  discard scene.draw()
  doAssert "Waveform\nStock\n" in words(), words()
  doAssert "The panel's own waveforms" in words() and "Bootdsc" notin words(), words()
  # Scale first, then Rotation, then Waveform: the third; Fastwave its second choice.
  block:
    let said = words()
    doAssert said.find("Scale\n") < said.find("Rotation\n") and said.find("Rotation\n") < said.find("Waveform\n"), said
  scene.tap(boxes()[2])
  discard scene.draw()
  scene.tap(regionWith(OptionBase + 1))
  discard scene.draw()
  if previews.len > 0:
    scene.draw().writeFile(previews / "frame-waveform-picked.png")
    # The whole of the section, on a taller room: the risk, the note, the options.
    scene.drawSized(480, 1200).writeFile(previews / "frame-waveform-picked-tall.png")
    # And as paper draws it: red where the panel has it, bold black where not.
    let lcd = frameConfig.device
    for (device, name) in [("waveshare.EPD_7in3e", "color-paper"), ("waveshare.EPD_5in79", "paper")]:
      frameConfig.device = device
      scene.drawSized(480, 1200).writeFile(previews / ("frame-waveform-picked-" & name & ".png"))
    frameConfig.device = lcd
    discard scene.draw()
  # Picked, not yet saved: the credit shows under it.
  doAssert "From Fastwave e-ink driver by Bootdsc (Apache-2.0): github.com/bootdsc/Fastwave-Eink-Driver." in words(),
    words()
  doAssert "Experimental." in words() and "A new waveform restarts the frame." in words(), words()
  # Whose work it is comes first, right under the risk, before what it does.
  let said = words()
  doAssert said.find(EpaperWaveformRisk) < said.find("From Fastwave e-ink driver") and
    said.find("From Fastwave e-ink driver") < said.find("Black and white updates"), said
  # At the owner's own risk, in bold: red on an LCD's dark page and on paper
  # with color, black on black and white.
  proc classOf(node: SvgNode, text: string): string =
    ## The classes of the element whose own text is `text`; "" for none.
    for child in node.children:
      if child.text == text and node.attrs.len > 0:
        return attrOf(node, "class")
      let found = classOf(child, text)
      if found.len > 0:
        return found
  doAssert "takes no liability" in EpaperWaveformRisk and EpaperWaveformRisk in words(), words()
  var risk = classOf(scene.tree(480, 480, false, "", info = frameSettingsRead()), EpaperWaveformRisk)
  doAssert "font-bold" in risk and "text-red-400" in risk, risk
  # (Paper is the panel's to say: the same page of a frame with one, once this
  # one is done.)
  let pickedOn = (scene.state["section"].copy(), scene.state["frameValues"].copy())
  # Its options, under it: the box empty, each said by the name to type.
  doAssert "Waveform options\n" in words(), words()
  doAssert "stock_every: stock refresh every, 2 to 1000 refreshes." in words(), words()
  doAssert "pulse_white" notin words() and "New options restart the frame." in words(), words()
  scene.tap(regionWith(1))
  doAssert applied.len == 1 and applied[0] == %*{"epaperWaveform": "fastwave"}, $applied
  doAssert scene.state{"restarting"}.getStr() == "waveform"
  doAssert "Restarting to change the waveform" in words(), words()
  scene.send("close", %*{})
  # The options alone, typed on a frame that runs the waveform: saved as
  # typed, and the frame restarts for them too.
  applied = @[]
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}:
      result = %*{"wifi": {"state": "connected", "ssid": "Home", "rssi": -61, "ip": "192.168.1.20",
        "networks": ["Home"], "scanning": false, "password": true},
        "rotate": 0, "renderScale": 0, "version": "2026.12.3",
        "epaperWaveform": "fastwave", "epaperWaveformOptions": "", "epaperWaveforms": ["stock", "fastwave"]}
  let tuned = newSettings(frameConfig)
  tuned.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  discard tuned.draw()
  tuned.openSection(SDisplay)
  discard tuned.draw()
  tuned.state["frameValues"] = %*{"epaperWaveformOptions": "stock_every=100 stock_quiet_ms=1000"}
  discard tuned.draw()
  if previews.len > 0: tuned.draw().writeFile(previews / "frame-waveform-options.png")
  tuned.tap(regionWith(1))
  doAssert applied.len == 1 and applied[0] == %*{"epaperWaveformOptions": "stock_every=100 stock_quiet_ms=1000"},
    $applied
  doAssert tuned.state{"restarting"}.getStr() == "waveform"
  tuned.send("close", %*{})
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}:
      result = %*{"wifi": {"state": "connected", "ssid": "Home", "rssi": -61, "ip": "192.168.1.20",
        "networks": ["Home"], "scanning": false, "password": true},
        "rotate": 0, "renderScale": 0, "version": "2026.12.3"}
      if waves.len > 0:
        result["epaperWaveform"] = %"stock"
        result["epaperWaveforms"] = waves
  # A panel with only its own waveforms has no field.
  for none in [newJArray(), %*["stock"]]:
    waves = none
    let plain = newSettings(frameConfig)
    plain.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
    discard plain.draw()
    plain.openSection(SDisplay)
    discard plain.draw()
    doAssert "Waveform" notin texts(plain.tree(480, 480, false, "", info = frameSettingsRead()))
    plain.send("close", %*{})
  proc riskOn(device: string): string =
    let config = FrameConfig(width: 480, height: 480, device: device, scalingMode: "cover", settings: %*{},
      saveAssets: %*false)
    let paper = newSettings(config)
    paper.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
    discard paper.draw()
    paper.state["section"] = pickedOn[0]
    paper.state["frameValues"] = pickedOn[1]
    result = classOf(paper.tree(480, 480, true, ""), EpaperWaveformRisk)
  waves = %*["stock", "fastwave"]
  risk = riskOn("waveshare.EPD_7in3e")
  doAssert "font-bold" in risk and "text-red-600" in risk, risk
  risk = riskOn("waveshare.EPD_5in79")
  doAssert "font-bold" in risk and "red" notin risk, risk
  frameSettingsRead = nil
  frameSettingsApply = nil
  echo "experimental waveform ok"

check "the_frame_page_offers_how_long_a_tap_keeps_it_awake":
  var
    applied: seq[JsonNode]
    awake = %300
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}:
      result = %*{"wifi": {"state": "connected", "ssid": "Home", "rssi": -61, "ip": "192.168.1.20",
        "networks": ["Home"], "scanning": false, "password": true},
        "rotate": 0, "renderScale": 0, "version": "2026.11.14"}
      if not awake.isNil:
        result["awakeAfterInputSeconds"] = awake
  frameSettingsApply = proc (values: JsonNode) {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}: applied.add values
  let scene = newSettings(frameConfig)
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  proc boxes(): seq[UiRegion] = target().regions.filterIt(it.field == 4)
  proc optionShown(i: int): bool =
    target().regions.anyIt(it.handlers[ueClick] == OptionBase + i + 1)
  proc openPower() =
    scene.openSection(SPower)
    scene.tap(boxes()[0])
    discard scene.draw()
  proc words(): string = texts(scene.tree(480, 480, false, "", info = frameSettingsRead()))
  # A frame that deep-sleeps: Power's row says the time, and its select has
  # five choices (5 minutes held: no sixth).
  discard scene.draw()
  doAssert "Power\n5 minutes\n" in words(), words()
  openPower()
  if previews.len > 0: scene.draw().writeFile(previews / "frame-awake-open.png")
  doAssert optionShown(4) and not optionShown(5), "five choices for 300 s"
  scene.send("tap", tapAt(470, 5))
  discard scene.draw()
  scene.tap(regionWith(0))
  # A value of its own (45 s from the console) is a sixth.
  awake = %45
  discard scene.draw()
  doAssert "Power\n45 seconds\n" in words(), words()
  openPower()
  doAssert optionShown(5) and not optionShown(6), "45 s added as a sixth choice"
  scene.send("tap", tapAt(470, 5))
  discard scene.draw()
  scene.tap(regionWith(0))
  # A frame that never sleeps (and has no battery) has no Power row.
  awake = nil
  discard scene.draw()
  doAssert not shown(RowOf + SPower), "a Power row on a frame that does not sleep"
  awake = %300
  # Sleep as soon as it can, the first choice, and Save hands the seconds over.
  openPower()
  scene.tap(regionWith(OptionBase + 0))
  discard scene.draw()
  scene.tap(regionWith(1))
  doAssert applied.len == 1 and applied[0] == %*{"awakeAfterInputSeconds": 0}, $applied
  scene.send("close", %*{})
  frameSettingsRead = nil
  frameSettingsApply = nil
  echo "time awake after a tap ok"

check "the_frame_page_turns_the_sleep_mark_off":
  var
    applied: seq[JsonNode]
    mark = %true
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}:
      result = %*{"rotate": 0, "renderScale": 0, "version": "2026.12.3", "awakeAfterInputSeconds": 300}
      if not mark.isNil:
        result["sleepMark"] = mark
  frameSettingsApply = proc (values: JsonNode) {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}: applied.add values
  # A panel that draws the moon is e-paper, here the reTerminal Sticky's.
  let
    paper = FrameConfig(width: 480, height: 480, device: "waveshare.EPD_3in97", scalingMode: "cover",
      saveAssets: %*false)
    scene = newSettings(paper)
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  proc words(): string = texts(scene.tree(480, 800, true, "", info = frameSettingsRead()))
  # A panel that draws no moon: Power has the time awake alone.
  mark = nil
  discard scene.draw()
  scene.openSection(SPower)
  discard scene.draw()
  doAssert "Sleep mark" notin words() and "Stay awake after a press or tap" in words(), words()
  # One that does has the switch under it; off and Save hands that alone over.
  mark = %true
  discard scene.draw()
  doAssert "Sleep mark" in words() and "A small moon over the picture while the frame sleeps." in words(), words()
  if previews.len > 0: scene.draw().writeFile(previews / "frame-sleep-mark.png")
  scene.tap(regionWith(2000 + 1)) # the second field's switch
  discard scene.draw()
  if previews.len > 0: scene.draw().writeFile(previews / "frame-sleep-mark-off.png")
  scene.tap(regionWith(1))
  doAssert applied.len == 1 and applied[0] == %*{"sleepMark": false}, $applied
  scene.send("close", %*{})
  frameSettingsRead = nil
  frameSettingsApply = nil
  echo "sleep mark ok"

check "the_frame_page_pairs_and_forgets_bluetooth_devices":
  # An ESP32 with Bluetooth (main/fos_bt.c): a section of the frame page, its
  # row saying how many are connected; on its page the switch, the devices on
  # a card of their own under it, Pair and Stop at once, a device found
  # paired only when picked, Forget asked twice.
  var
    actions: seq[string]
    applied: seq[JsonNode]
    pairing = false
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}:
      result = %*{"wifi": {"state": "connected", "ssid": "Home", "rssi": -61, "ip": "192.168.1.20",
        "networks": ["Home"], "scanning": false, "password": true},
        "rotate": 0, "renderScale": 0, "version": "2026.11.12",
        "bluetooth": {"on": true, "ready": true, "pairing": pairing, "devices": [
          {"address": "aa:bb:cc:dd:ee:01", "name": "MX Keys", "keyboard": true, "mouse": false, "connected": true},
          {"address": "aa:bb:cc:dd:ee:02", "name": "", "keyboard": false, "mouse": true, "connected": false}]}}
      if pairing:
        result{"bluetooth"}["found"] = %*[
          {"address": "aa:bb:cc:dd:ee:03", "name": "K380", "keyboard": true, "mouse": false, "connecting": false},
          {"address": "aa:bb:cc:dd:ee:04", "name": "", "keyboard": false, "mouse": false, "connecting": false}]
  frameSettingsApply = proc (values: JsonNode) {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}: applied.add values
  frameSettingsAction = proc (action: string) {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}: actions.add action
  let scene = newSettings(frameConfig)
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  let listed = texts(scene.tree(480, 480, false, "", info = frameSettingsRead()))
  doAssert "Bluetooth\n1 connected\n" in listed, listed
  scene.openSection(SBluetooth)
  let image = scene.draw()
  if previews.len > 0:
    image.writeFile(previews / "bluetooth.png")
  # Pair, then Stop while it looks.
  scene.tap(regionWith(20018))
  doAssert actions[^1] == "btPair", $actions
  pairing = true
  discard scene.draw()
  scene.scrollToEnd()
  let looking = scene.draw()
  if previews.len > 0:
    looking.writeFile(previews / "bluetooth-pairing.png")
  # Nothing found connects by itself: the second one's Pair picks it.
  doAssert actions[^1] == "btPair", $actions
  scene.tap(regionWith(20201))
  doAssert actions[^1] == "btConnect aa:bb:cc:dd:ee:04", $actions
  discard scene.draw()
  scene.scrollToEnd()
  discard scene.draw()
  scene.tap(regionWith(20019))
  doAssert actions[^1] == "btStop", $actions
  pairing = false
  # Forget the mouse (listed by its address): the first tap only asks.
  discard scene.draw()
  scene.scrollToEnd()
  discard scene.draw()
  scene.tap(regionWith(20101))
  doAssert actions[^1] == "btStop", $actions
  discard scene.draw()
  scene.scrollToEnd()
  discard scene.draw()
  scene.tap(regionWith(20101))
  doAssert actions[^1] == "btForget aa:bb:cc:dd:ee:02", $actions
  # The switch shows the host's "on", and a tap turns it off for Save.
  discard scene.draw()
  let toggle = firstSwitch()
  doAssert toggle >= 0, "the Bluetooth switch"
  scene.tap(regionWith(toggle))
  discard scene.draw()
  scene.tap(regionWith(1))
  doAssert applied.len == 1 and applied[0]{"bluetooth"} == %false, $applied
  if previews.len > 0:
    # The same page on e-paper: black on white.
    let paper = FrameConfig(width: 480, height: 480, device: "pimoroni.inky_impression_7", scalingMode: "cover",
      saveAssets: %*false)
    let onPaper = newSettings(paper)
    onPaper.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
    onPaper.openSection(SBluetooth)
    onPaper.draw().writeFile(previews / "bluetooth-paper.png")
  frameSettingsRead = nil
  frameSettingsApply = nil
  frameSettingsAction = nil
  echo "bluetooth ok"
check "the_local_api_section":
  # docs/local-api.md: where the frame's HTTP API answers, its access key once
  # asked for, the control page's link as a QR code, and a new key asked twice.
  const Key = "0123456789abcdef0123456789abcdef01234567"
  var facts = %*{"rotate": 0, "renderScale": 0, "actions": ["showAccessKey", "newAccessKey"],
    "localApi": {"url": "http://192.168.1.20:8787", "access": "private"}}
  var actions: seq[string]
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}: copy(facts)
  frameSettingsAction = proc (action: string) {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}: actions.add action
  proc hasQr(): bool =
    elements().anyIt(it.node.tag == "svg" and attrOf(it.node, "viewBox").startsWith("-2 -2 "))
  let scene = opened(frameConfig, %*{"from": "", "opened": "frame"})
  scene.openSection(SLocalApi)
  var said = scene.words()
  doAssert "http://192.168.1.20:8787" in said and "Hidden" in said and "Show access key" in said, said
  doAssert "/event/turnOn" in said and "old one stops working" in said, said
  doAssert not hasQr()
  scene.draw().preview("settings-frame-local-api")
  actions.setLen(0)
  scene.tap(withText("Show access key"))
  doAssert actions == @["showAccessKey"], $actions
  facts["localApi"]["key"] = %Key
  facts["localApi"]["link"] = %("http://192.168.1.20:8787/c?k=" & Key)
  said = scene.words()
  doAssert Key in said and "Hide access key" in said and hasQr(), said
  doAssert lastSleep == 301, $lastSleep
  scene.draw().preview("settings-frame-local-api-shown")
  for (w, h) in [(240, 296), (320, 533), (480, 800), (800, 480)]:
    scene.drawSized(w, h).preview("settings-frame-local-api-" & $w & "x" & $h)
  # A new one asks twice.
  discard scene.draw()
  scene.tap(withText("New access key"))
  doAssert actions == @["showAccessKey"], $actions
  discard scene.draw()
  scene.tap(withText("Tap again"))
  doAssert actions == @["showAccessKey", "newAccessKey"], $actions
  # Back puts the key away.
  discard scene.draw()
  scene.tap(regionWith(0))
  doAssert actions[^1] == "hideAccessKey", $actions
  # A backend's key is made anew in the backend; a public frame has none.
  facts["actions"] = %*["showAccessKey"]
  facts["localApi"] = %*{"url": "http://192.168.1.20:8787", "access": "protected"}
  scene.openSection(SLocalApi)
  said = scene.words()
  doAssert "New access key" notin said and "Your FrameOS backend holds this key" in said, said
  facts["actions"] = %*[]
  facts["localApi"]["access"] = %"public"
  said = scene.words()
  doAssert "Not needed" in said and "Bearer" notin said and "Show access key" notin said, said
  scene.send("close", %*{})
  frameSettingsRead = nil
  frameSettingsAction = nil
  echo "the Local API section ok"
check "the_setup_hotspot":
  # docs/scene-settings.md "The setup hotspot": turned on (asked twice) and off
  # from the Wi-Fi section, and a network picked while it is on stays picked
  # while the frame joins it and after it could not.
  var facts = %*{"rotate": 0, "renderScale": 0, "actions": ["hotspotOn"], "wifi": {"state": "connected",
    "ssid": "Home", "ip": "192.168.1.20", "networks": ["Home", "Attic"], "scanning": false, "password": false}}
  var actions: seq[string]
  var applied: seq[JsonNode]
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}: copy(facts)
  frameSettingsApply = proc (changes: JsonNode) {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}: applied.add copy(changes)
  frameSettingsAction = proc (action: string) {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}: actions.add action
  proc picked(): string =
    ## The network the select box holds.
    for el in elements():
      if el.node.tag == "select":
        for (key, value) in el.node.attrs:
          if key == "value": return value
  let scene = opened(frameConfig, %*{"from": "", "opened": "frame"})
  scene.openSection(SWifi)
  scene.draw().preview("settings-frame-hotspot-off")
  actions.setLen(0)
  scene.tap(withText("Turn on setup hotspot"))
  doAssert actions.len == 0, $actions
  discard scene.draw()
  scene.tap(withText("Tap again"))
  doAssert actions == @["hotspotOn"], $actions
  facts["actions"] = %*["hotspotOff"]
  facts["wifi"] = %*{"state": "hotspot", "hotspot": "FrameOS-Setup", "ssid": "", "networks": ["Home", "Attic"],
    "scanning": false, "password": false}
  var said = scene.words()
  doAssert "Setup hotspot" in said and "Turn off setup hotspot" in said, said
  doAssert picked() == "", picked()
  scene.draw().preview("settings-frame-hotspot-on")
  # A save under way, then one that failed: the network picked is still there.
  facts["wifi"]["asked"] = %"Attic"
  facts["wifi"]["state"] = %"connecting"
  facts["wifi"]["ssid"] = %"Attic"
  facts["actions"] = %*[]
  said = scene.words()
  doAssert "Connecting to \xe2\x80\x9cAttic\xe2\x80\x9d" in said and picked() == "Attic", said & picked()
  facts["wifi"]["state"] = %"hotspot"
  facts["wifi"]["ssid"] = %""
  facts["actions"] = %*["hotspotOff"]
  facts["note"] = %"Could not join \xe2\x80\x9cAttic\xe2\x80\x9d"
  said = scene.words()
  doAssert "Could not join" in said and picked() == "Attic", said & picked()
  scene.draw().preview("settings-frame-hotspot-failed")
  scene.tap(withText("Turn off setup hotspot"))
  doAssert actions[^1] == "hotspotOff", $actions
  scene.send("close", %*{})
  frameSettingsRead = nil
  frameSettingsApply = nil
  frameSettingsAction = nil
  echo "the setup hotspot ok"
check "the_frame_page_lists_its_sections":
  # docs/scene-settings.md "The frame page": a frame with all of it (an ESP32
  # with a battery, a buzzer, a clock, an accelerometer, layouts and keys to
  # type) lists every section in order, each row saying how it stands; each
  # opens its page under its own title, and Back, the back key and the
  # frame's back go to the list again, never further.
  layoutListing = proc (): seq[LayoutEntry] {.nimcall, gcsafe.} = @[LayoutEntry(id: "layouts/bar", name: "Bar")]
  serviceKeysSave = proc (text: string): bool {.nimcall, gcsafe, raises: [].} = true
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    %*{"wifi": {"state": "connected", "ssid": "Home", "rssi": -58, "ip": "192.168.1.31", "networks": ["Home"],
      "scanning": false, "password": true}, "rotate": 90, "autoRotate": false, "renderScale": 1.5,
      "battery": {"percent": 64}, "clickSounds": "silent", "awakeAfterInputSeconds": 60, "brightness": 80,
      "clock": "2026-11-29 18:05", "updateState": 2, "version": "2026.11.28", "actions": ["linkCloud", "adopt"],
      "bluetooth": {"on": false, "ready": false, "pairing": false, "devices": []},
      "localApi": {"url": "http://192.168.1.31:8787", "access": "private"},
      "about": {"chip": "esp32-s3", "cores": 2, "mhz": 240}}
  let scene = newSettings(frameConfig)
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  var image = scene.draw()
  image.preview("settings-frame-everything")
  let rows = [("Wi-Fi", "Connected to \xe2\x80\x9cHome\xe2\x80\x9d"), ("Bluetooth", "Off"), ("Display", "90\xc2\xb0 \xc2\xb7 1.5\xc3\x97"),
    ("Layout", "No layout"), ("Sounds", "Silent"), ("Power", "64%"), ("Date and time", "2026-11-29 18:05"),
    ("Updates", "Up to date"), ("Managed by", "Nobody"), ("Service keys", ""),
    ("Local API", "192.168.1.31:8787"), ("About", "2026.11.28")]
  var words = texts(scene.tree(480, 480, false, "", info = frameSettingsRead()))
  var at = 0
  for (label, summary) in rows:
    let found = words.find(label & "\n" & (if summary.len > 0: summary & "\n" else: ""), at)
    doAssert found >= at, label & " after " & $at & ": " & words
    at = found
  for section in SWifi .. SAbout:
    if section == SKeys: continue # a sub-page of its own: below
    scene.openSection(section)
    doAssert scene.state["page"].getStr() == "frame"
    let title = rows[section][0]
    words = texts(scene.tree(480, 480, false, "", info = frameSettingsRead()))
    doAssert words.startsWith("Back\n" & title & "\n"), title & ": " & words
    image = scene.draw()
    if previews.len > 0: image.writeFile(previews / ("settings-frame-section-" & $section & ".png"))
    case section
    of SBluetooth:
      doAssert "Bluetooth keyboards and mice" in words, words
    of SDisplay:
      doAssert "Brightness 80%" in words and "Auto-rotate" in words and "Scale" in words, words
    of SPower:
      doAssert "Battery\n64%\n" in words and "1 minute" in words, words
    of SAbout:
      doAssert "Version\n2026.11.28\nChip\nESP32-S3" in words, words
    else: discard
    # Back three ways, the last two from the keys and the frame's edge.
    case section mod 3
    of 0: scene.tap(regionWith(0))
    of 1: scene.send("button", %*{"role": "back", "action": "press"})
    else: scene.send(evBack, %*{})
    doAssert scene.state["page"].getStr() == "frame" and scene.state["section"].getInt() == -1, $section
  # From the list, the service keys: Back there is to the list.
  discard scene.draw()
  scene.scrollToEnd()
  scene.tap(regionWith(RowOf + SKeys))
  doAssert scene.state["page"].getStr() == "keys"
  scene.send(evBack, %*{})
  doAssert scene.state["page"].getStr() == "frame" and scene.state["section"].getInt() == -1
  scene.send("close", %*{})
  frameSettingsRead = nil
  serviceKeysSave = nil
  layoutListing = nil
  echo "the frame page's sections ok"

check "the_frame_page_opens_the_current_scene":
  # docs/scene-settings.md "The frame page": its list's first row is the
  # scene it was opened over (a swipe down opens the list), which opens that
  # scene's form; Back there goes to the list again, and from the list to the
  # scene. On a desktop the row brings the scene's settings window forward.
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} = %*{"version": "2026.11.30"}
  const CurrentScene = 20000 + 15
  let fields = %*[{"name": "city", "label": "City", "type": "string", "placeholder": "Where?", "secret": false}]
  let scene = newSettings(frameConfig)
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame",
    "fields": fields, "values": {"city": "Tallinn"}}})
  var image = scene.draw()
  image.preview("settings-frame-current-scene")
  var words = texts(scene.tree(480, 480, false, "", info = frameSettingsRead()))
  # Under the buttons, over the sections.
  doAssert words.find("Current scene\nWeather\n") > words.find("Reboot\n") and
    words.find("Reboot\n") >= 0, words
  sent.setLen(0)
  scene.tap(regionWith(CurrentScene))
  doAssert scene.state["page"].getStr() == "scene", $scene.state
  image = scene.draw()
  image.preview("settings-frame-current-scene-form")
  words = texts(scene.tree(480, 480, false, "Weather", info = frameSettingsRead()))
  doAssert "City" in words and words.startsWith("Back\n"), words
  # Back: to the list it came from, not out.
  scene.tap(regionWith(0))
  doAssert scene.state["page"].getStr() == "frame" and scene.state["section"].getInt() == -1, $scene.state
  doAssert evSceneSettings notin sent.mapIt(it[0]), $sent
  # The frame's back on the form, then Back on the list: out to the scene.
  discard scene.draw()
  scene.tap(regionWith(CurrentScene))
  discard scene.draw()
  scene.send(evBack, %*{})
  doAssert scene.state["page"].getStr() == "frame", $scene.state
  discard scene.draw()
  sent.setLen(0)
  scene.tap(regionWith(0))
  doAssert sent.filterIt(it[0] == evSceneSettings).len == 1, $sent
  scene.send("close", %*{})
  # Over no scene (an ESP32's home), no row.
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "", "opened": "frame"}})
  discard scene.draw()
  doAssert not shown(CurrentScene)
  scene.send("close", %*{})
  # On a desktop: the frame page's window asks for the scene's settings window.
  builtInScenesStay = true
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  discard scene.draw()
  sent.setLen(0)
  scene.tap(regionWith(CurrentScene))
  let asked = sent.filterIt(it[0] == evSceneSettings)
  doAssert asked.len == 1 and asked[0][1] == %*{"page": "scene"}, $sent
  doAssert scene.state["page"].getStr() == "frame"
  builtInScenesStay = false
  scene.send("close", %*{})
  frameSettingsRead = nil
  echo "the frame page's current scene ok"

check "a_layout_theme":
  # A layout's theme (ui/theme.nim, docs/jsx-ui.md "Themes"): the page in its
  # colors, Cancel as boxes inside each other that take its press as a whole.
  themeSource = proc(): JsonNode {.nimcall, gcsafe, raises: [].} =
    %*{"page": "bg-[#c0c0c0] text-black",
      "bar": "border-b-1 border-[#808080]",
      "button": ["bg-[#c0c0c0] border-t-1 border-l-1 border-white", "border-b-1 border-r-1 border-black"],
      "field": ["border-t-1 border-l-1 border-[#808080]", "bg-white text-black"]}
  sent.setLen(0)
  let scene = newSettings(frameConfig)
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {
    "from": "scenes/weather",
    "fields": [{"name": "city", "label": "City", "type": "string", "placeholder": "Where?", "secret": false}],
    "values": {"city": "Tallinn"}}})
  let image = scene.draw()
  if previews.len > 0:
    image.writeFile(previews / "themed.png")
  doAssert image[240, 470] == rgbx(192, 192, 192, 255), $image[240, 470]
  let cancel = regionWith(0)
  doAssert cancel.w > 40 and cancel.h > 20, $cancel.w & "x" & $cancel.h
  scene.tap(cancel)
  doAssert sent.len >= 1 and sent[0][0] == evSceneSettings, $sent
  themeSource = nil
  echo "a layout theme ok"

check "on_a_desktop_save_keeps_a_scenes_settings_window":
  # A scene's own settings in a window (event_loop.settingsWindows): Save sets
  # the scene's fields where it runs, in its window, and the settings stay
  # open with the focus, their Save quiet until the next edit.
  builtInScenesStay = true
  let id = settingsWindowId("scenes/weather")
  let scene = newSettings(frameConfig, id)
  scene.send("setCurrentScene", %*{"sceneId": id, "state": {
    "from": "scenes/weather",
    "fields": [{"name": "city", "label": "City", "type": "string", "placeholder": "Where?", "secret": false}],
    "values": {"city": "Oslo"}}})
  scene.send("open", %*{})
  discard scene.draw()
  proc windowRegion(handler: int): UiRegion = regionWith(handler)
  # "s" typed into the city.
  scene.tap(windowRegion(1000))
  discard scene.draw()
  var key: UiRegion
  for r in target().regions:
    if r.handlers[ueClick] == KeyBase + ord('s') + 1: key = r
  scene.tap(key)
  discard scene.draw()
  doAssert scene.state["values"]["city"].getStr() == "Oslos"
  sent.setLen(0)
  sentTo.setLen(0)
  scene.tap(windowRegion(1))
  doAssert sent.len >= 1 and sent[0][0] == evSetSceneState, $sent
  doAssert sentTo[0] == some(SceneId("scenes/weather")), $sentTo
  doAssert sent[0][1] == %*{"state": {"city": "Oslos"}}, $sent[0][1]
  doAssert evSetCurrentScene notin sent.mapIt(it[0]) and evSceneSettings notin sent.mapIt(it[0]), $sent
  # Still open: losing the focus now leaves it in its window, as it was.
  scene.send("close", %*{})
  doAssert scene.state{"away"}.getBool(), "a window that went nowhere stays open"
  doAssert scene.state["values"]["city"].getStr() == "Oslos"
  # Nothing left to save.
  doAssert scene.state{"edited"}.isNil or scene.state{"edited"}.len == 0, $scene.state{"edited"}
  builtInScenesStay = false
  echo "save keeps a window ok"

check "on_a_desktop_the_code_button_keeps_the_settings_window":
  # The code button opens the editor on the scene as everywhere, but on a
  # desktop the editor gets a window of its own and the settings stay open in
  # theirs, edits kept; off a desktop they close as the editor takes the panel.
  sceneSwitcherListing = proc (): seq[SwitcherEntry] {.nimcall, gcsafe.} =
    @[SwitcherEntry(id: "scenes/weather", name: "Weather"), SwitcherEntry(id: "my-editor", name: "Code editor")]
  for desktop in [true, false]:
    builtInScenesStay = desktop
    let id = if desktop: settingsWindowId("scenes/weather") else: SceneSettingsId
    let scene = newSettings(frameConfig, id)
    scene.send("setCurrentScene", %*{"sceneId": id, "state": {
      "from": "scenes/weather",
      "fields": [{"name": "city", "label": "City", "type": "string", "placeholder": "Where?", "secret": false}],
      "values": {"city": "Oslo"}}})
    scene.send("open", %*{})
    scene.state["values"]["city"] = %"Bergen"
    discard scene.draw()
    var code: UiRegion
    code = regionWith(3)
    doAssert code.w > 0, "a code button"
    sent.setLen(0)
    scene.tap(code)
    doAssert sent.len >= 1 and sent[0][0] == evSetCurrentScene, $sent
    doAssert sent[0][1] == %*{"sceneId": "my-editor", "state": {"open": "scenes/weather"}}, $sent[0][1]
    # The focus goes to the editor.
    scene.send("close", %*{})
    if desktop:
      doAssert scene.state{"away"}.getBool(), "the settings stay open in their window"
      doAssert scene.state["values"]["city"].getStr() == "Bergen", $scene.state["values"]
    else:
      doAssert not scene.state{"away"}.getBool(), "off a desktop the settings close"
  builtInScenesStay = false
  sceneSwitcherListing = proc (): seq[SwitcherEntry] {.nimcall, gcsafe.} =
    @[SwitcherEntry(id: "scenes/weather", name: "Weather")]
  sent.setLen(0)
  echo "the code button keeps a window ok"

check "the_frame_page_types_service_keys":
  # The service keys (docs/scene-settings.md "Service keys"): a button on the
  # frame page where the host keeps keys typed there, a field for every key a
  # plane may send, what a plane sent said in the placeholder and a secret of
  # it never on the page, and Save keeping what was edited, an emptied key
  # taken away.
  var kept: seq[string]
  serviceKeysLoad = proc (): string {.nimcall, gcsafe, raises: [].} = """{"openAI": {"apiKey": "sk-typed"}}"""
  serviceKeysSave = nil
  forgetServiceKeys()
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}: %*{"rotate": 0, "renderScale": 0, "version": "2026.11.25"}
  let config = FrameConfig(width: 480, height: 480, device: "pimoroni.hyperpixel4sq_touch", scalingMode: "cover",
    saveAssets: %*false, settings: %*{"homeAssistant": {"url": "http://ha.local:8123", "accessToken": "plane-token"},
      "todoist": {"token": "plane-token"}})
  let scene = newSettings(config)
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  discard scene.draw()
  doAssert (try: (discard regionWith(RowOf + SKeys); true) except ValueError: false) == false,
    "no Service keys where the host keeps none"
  serviceKeysSave = proc (text: string): bool {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}: kept.add text
    true
  discard scene.draw()
  scene.scrollTo(0)
  var image = scene.draw()
  image.preview("settings-frame-service-keys")
  scene.tap(regionWith(RowOf + SKeys))
  image = scene.draw()
  image.preview("settings-service-keys")
  if previews.len > 0:
    scene.scrollToEnd()
    scene.draw().writeFile(previews / "settings-service-keys-end.png")
  doAssert scene.state{"page"}.getStr() == "keys", $scene.state
  let form = scene.state["pageForm"]
  # Every service FrameOS knows (docs/services.json), the owner's own that was
  # sent, and the two fields to name another.
  doAssert form["fields"].elems.mapIt(it["name"].getStr())[^4 .. ^1] ==
    @["FrameOS Gallery API key", "todoist.token", "Another service", "Its key"], $form["fields"]
  doAssert form["values"] == %*{"OpenAI API key": "sk-typed"}, $form["values"]
  for field in form["fields"].elems:
    let placeholder = field{"placeholder"}.getStr()
    case field["name"].getStr()
    of "Home Assistant access token", "todoist.token": doAssert placeholder == "Saved (type to change)" and field["secret"].getBool()
    of "Home Assistant URL": doAssert placeholder == "http://ha.local:8123" and field{"secret"}.isNil
    of "Unsplash access key": doAssert placeholder == "Not set" and field["secret"].getBool()
    else: discard
  doAssert "plane-token" notin $scene.state, "a plane's secret is never on the page"
  # The OpenAI key emptied, an Unsplash key typed: those two alone are kept.
  block:
    var changed = form.copy()
    changed["values"]["OpenAI API key"] = %""
    changed["values"]["Unsplash access key"] = %"  u-typed "
    changed["edited"] = %*{"OpenAI API key": true, "Unsplash access key": true}
    scene.state["pageForm"] = changed
  discard scene.draw()
  scene.tap(regionWith(1))
  doAssert kept.len == 1 and parseJson(kept[0]) == %*{"unsplash": {"accessKey": "u-typed"}}, $kept
  doAssert scene.state{"page"}.getStr() == "frame", "Save goes back to the frame page"
  doAssert withServiceKeys(config.settings, "unsplash") == %*{"unsplash": {"accessKey": "u-typed"}}
  # Back from the page keeps nothing.
  discard scene.draw()
  scene.scrollTo(0)
  discard scene.draw()
  scene.tap(regionWith(RowOf + SKeys))
  discard scene.draw()
  block:
    var changed = scene.state["pageForm"].copy()
    changed["values"]["GitHub personal access token"] = %"gh"
    changed["edited"] = %*{"GitHub personal access token": true}
    scene.state["pageForm"] = changed
  scene.tap(regionWith(0))
  doAssert kept.len == 1 and scene.state{"page"}.getStr() == "frame", $kept
  # Another service: a name that is none, or a known one's, stays on the page.
  for (name, key, saves) in [("todoist", "k", false), ("openai.key", "k", false), ("hue.key", "", false), ("hue.key", " h1 ", true)]:
    discard scene.draw()
    if scene.state{"page"}.getStr() != "keys":
      scene.scrollTo(0)
      discard scene.draw()
      scene.tap(regionWith(RowOf + SKeys))
      discard scene.draw()
    var changed = scene.state["pageForm"].copy()
    changed["values"]["Another service"] = %name
    changed["values"]["Its key"] = %key
    changed["edited"] = %*{"Another service": true, "Its key": true}
    scene.state["pageForm"] = changed
    discard scene.draw()
    scene.tap(regionWith(1))
    doAssert (kept.len == 2) == saves and (scene.state["page"].getStr() == "frame") == saves, name & $kept
    doAssert saves or scene.state["pageForm"]{"problem"}.getBool(), name
  doAssert parseJson(kept[1])["hue"] == %*{"key": "h1"}, kept[1]
  frameSettingsRead = nil
  serviceKeysLoad = nil
  serviceKeysSave = nil
  forgetServiceKeys()
  echo "service keys ok"

var listedScenes = 1 ## how many scenes the listing below has
block what_the_pages_hold:
  # For the ESP32's arena (docs/system-apps.md): what the system runtime
  # holds, as QuickJS counts it, with a scene's form open and the frame page
  # open beside it (a desktop keeps both), and what an opening takes here.
  if only.len == 0:
    let base = systemJsBytesForTest()
    frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
      %*{"wifi": {"state": "connected", "ssid": "Home", "rssi": -61, "ip": "192.168.1.20", "networks": ["Home", "Cafe"],
        "scanning": false, "password": true}, "rotate": 0, "renderScale": 0, "version": "2026.12.3",
        "actions": ["restart", "reboot"], "clock": "2026-12-17 12:00", "timezone": "Europe/Brussels"}
    var started = cpuTime()
    let form = opened(frameConfig, %*{"from": "scenes/weather",
      "fields": [{"name": "city", "label": "City", "type": "string"}, {"name": "days", "label": "Days", "type": "integer"},
        {"name": "metric", "label": "Metric units", "type": "boolean"}],
      "values": {"city": "Oslo", "days": 3, "metric": true}}, settingsWindowId("scenes/weather"))
    discard form.draw()
    let formMs = (cpuTime() - started) * 1000
    let withForm = systemJsBytesForTest()
    started = cpuTime()
    let page = opened(frameConfig, %*{"from": "scenes/weather", "opened": "frame"})
    discard page.draw()
    let pageMs = (cpuTime() - started) * 1000
    let withPage = systemJsBytesForTest()
    page.openSection(SDisplay)
    let withSection = systemJsBytesForTest()
    echo "  the system runtime holds ", base div 1024, " KB with no page, ", (withForm - base) div 1024,
      " KB more with a scene's form open (", formatFloat(formMs, ffDecimal, 1), " ms to open and draw), ",
      (withPage - withForm) div 1024, " KB more with the frame page beside it (", formatFloat(pageMs, ffDecimal, 1),
      " ms), ", (withSection - withPage) div 1024, " KB more on its Display section"
    frameSettingsRead = nil
    letGo()
    # The form's scene select: one option a scene, on a frame with one (no
    # select), two, and as many as an ESP32 holds (256).
    for count in [1, 2, 256]:
      listedScenes = count
      sceneSwitcherListing = proc (): seq[SwitcherEntry] {.nimcall, gcsafe.} =
        {.cast(gcsafe).}:
          result = @[SwitcherEntry(id: "scenes/weather", name: "Weather")]
          for i in 1 ..< listedScenes:
            result.add SwitcherEntry(id: "scenes/" & $i, name: "Scene number " & $i)
      let before = systemJsBytesForTest()
      started = cpuTime()
      let picker = opened(frameConfig, %*{"from": "scenes/weather",
        "fields": [{"name": "city", "label": "City", "type": "string"}], "values": {"city": "Oslo"}})
      discard picker.draw()
      echo "  ", (systemJsBytesForTest() - before) div 1024, " KB with a scene's form on a frame of ", count,
        " scenes (", formatFloat((cpuTime() - started) * 1000, ffDecimal, 1), " ms to open and draw)"
      letGo()
    sceneSwitcherListing = proc (): seq[SwitcherEntry] {.nimcall, gcsafe.} =
      @[SwitcherEntry(id: "scenes/weather", name: "Weather")]
    # The scene switcher by the same count: a board's arena was measured with
    # it open (docs/system-apps.md), so this is what the two compare by.
    let before = systemJsBytesForTest()
    let list = opened(frameConfig, %*{"from": "scenes/weather"}, SceneSwitcherId)
    discard list.draw()
    echo "  and ", (systemJsBytesForTest() - before) div 1024, " KB with the scene switcher open instead"
    letGo()

localEventSink = nil
echo "  the system runtime holds ", systemJsBytesForTest() div 1024, " KB at the end"
if failures.len > 0:
  echo failures.len, " cases failed"
  quit(1)
echo "scene settings: ok"
