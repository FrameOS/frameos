## The scene settings (docs/scene-settings.md), a system app
## (system/apps/sceneSettings/app.tsx): the form it builds of a scene's
## fields, a text typed on the keyboard on the screen, a switch and a choice,
## what Save hands the dispatcher, Cancel and the frame's back, and the frame
## page with its sections, run as every host runs it.
## FRAMEOS_SETTINGS_PREVIEWS=<dir> also writes the pictures.

import std/[json, options, os, sequtils, strutils]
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
import frameos/scene_store_hooks
import frameos/frame_service_keys
import frameos/js_runtime/runtime
from frameos/apps import CloudServiceSettingsFields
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

let appNode = mapSourceNodeId("app").int
var shownId = SceneSettingsId ## the settings the helpers look at: the panel's, or a scene's own window's
proc target(): UiTarget = uiTarget(shownId, appNode, create = false)

proc send(scene: FrameScene, event: string, payload: JsonNode) =
  runEvent(scene, ExecutionContext(scene: scene, event: event, payload: payload, loopIndex: 0, loopKey: ".",
    nextSleep: -1))

var lastSleep: float
proc drawSized(scene: FrameScene, w, h: int): Image =
  let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, image: newImage(w, h),
    hasImage: true, loopIndex: 0, loopKey: ".", nextSleep: -1)
  result = render(scene, context)
  lastSleep = context.nextSleep
  doAssert problems.len == 0, $problems

proc draw(scene: FrameScene): Image = scene.drawSized(480, 480)

var current: FrameScene ## the settings last opened: its state says which fields its rows are
var kept: seq[FrameScene] ## settings a test keeps beside the newest (a desktop's windows)

proc newSettings(config: FrameConfig, id = SceneSettingsId): FrameScene =
  ## The settings as a host starts them: the export's init. Nothing of the
  ## one before stays, as on a frame that let that one go.
  if not current.isNil and current notin kept:
    cleanupSceneJs(InterpretedFrameScene(current))
    forgetUiTarget(current.id.string, appNode)
  current = nil
  shownId = id
  forgetUiTarget(id, appNode)
  logger.frameConfig = config
  systemSceneExport(id).init(id.SceneId, config, logger, %*{})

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
    "Managed by", "Service keys", "About"]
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

proc rowOf(els: seq[El], field: int): int =
  ## The row of the page's field number `field` (a scene's fields are numbered
  ## as the dispatcher handed them over, those it cannot edit included).
  var at = field
  let page = current.state{"page"}.getStr()
  if page != "frame":
    let fields = if page == "keys": current.state{"pageForm", "fields"} else: current.state{"fields"}
    at = 0
    for i in 0 ..< field:
      if fields[i].kind == JObject and fields[i]{"type"}.getStr() notin Unedited: inc at
  let all = els.rows()
  if at >= all.len:
    raise newException(ValueError, "no field " & $field)
  all[at]

proc pressed(label: string, nth = 0): UiRegion =
  ## A button by what it says, or "Tap again" once it asked.
  try: withText(label, nth) except ValueError: withText("Tap again")

proc barRow(els: seq[El], bar: int): int =
  const Says = ["Brightness ", "Light ", "Light color "]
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
  of 20030 .. 20040: withText(Sections[handler - 20030])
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
  SAbout = 10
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

block the_form:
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

block a_secret_field_has_an_eye:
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

block a_number_that_is_no_number_is_not_saved:
  let scene = opened(frameConfig, %*{"from": "scenes/weather",
    "fields": [{"name": "days", "label": "Days", "type": "float"}], "values": {"days": "three"}})
  discard scene.draw()
  sent.setLen(0)
  scene.tap(regionWith(1))
  doAssert sent[0][1]["state"] == newJObject(), $sent[0][1]

block a_key_held_shows_its_accents:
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

block back_takes_the_keyboard_away_then_the_form:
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

block options_are_a_select_box:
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

block a_long_list_stays_on_the_screen:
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

block e_paper_black_on_white:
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

block a_string_option_shows_itself:
  proc drawn(held: string): Image =
    let scene = opened(frameConfig, %*{"from": "scenes/weather",
      "fields": [{"name": "city", "label": "City", "type": "select", "options": ["Oslo", "Riga"]}],
      "values": {"city": held}})
    result = scene.draw()
    scene.send("close", %*{})
  doAssert drawn("Riga").data != drawn("none of them").data, "the select box shows the option it holds"

block a_few_options_as_a_select_box_too:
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

block nothing_to_set:
  let scene = opened(frameConfig, %*{"from": "scenes/weather", "fields": [], "values": {}})
  let image = scene.draw()
  image.preview("settings-empty")
  doAssert "This scene has no settings." in texts(pageTree())

block a_round_panel_keeps_the_form_and_the_keyboard_on_the_glass:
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

block a_field_may_be_called_anything:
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

block the_page_follows_the_frames_scale:
  # The frame's render scale, as its scenes have it: at 1.5 the page is laid
  # out on 320 px and drawn half as large again; the pointer is divided back.
  # It stops at 3/4 and at a layout of 320 px, so it can always be set back.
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
  for (asked, drawn) in [(0.25, 0.75), (4.0, 1.5)]:
    scene = atScale(asked)
    discard scene.draw()
    doAssert abs(target().scale - drawn) < 0.01, $asked & " drew at " & $target().scale
    scene.send("close", %*{})

echo "the form ok; the system runtime holds ", systemJsBytesForTest() div 1024, " KB"
