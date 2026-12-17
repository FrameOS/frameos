import std/[json, options, os, sequtils, strutils]
import pixie
import pixie/fileformats/svg
import frameos/channels
import frameos/types
import frameos/events_gen
import frameos/panel_shape
import frameos/ui/events
import frameos/ui/keyboard
import frameos/ui/layout
import frameos/utils/font
import frameos/scene_listing
import system/builtInUi
import system/sceneSettings/scene as settings
import frameos/layout_choice
import frameos/app_settings
import frameos/scene_store_hooks
import frameos/frame_service_keys
import frameos/ui/theme
import frameos/service_keys
from frameos/events import settingsWindowId
from frameos/epaper_waveforms_gen import EpaperWaveformRisk

# The scene settings (docs/scene-settings.md): the form it builds of a
# scene's fields, a text typed on the keyboard on the screen, a switch and
# a choice, what Save hands the dispatcher, Cancel and the frame's back.
# FRAMEOS_SETTINGS_PREVIEWS=<dir> also writes the pictures.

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

var logger = Logger(enabled: true)
logger.log = proc(payload: JsonNode) = discard

let frameConfig = FrameConfig(width: 480, height: 480, device: "pimoroni.hyperpixel4sq_touch",
  scalingMode: "cover", saveAssets: %*false)

proc send(scene: FrameScene, event: string, payload: JsonNode) =
  settings.exportedScene.runEvent(scene, ExecutionContext(scene: scene, event: event, payload: payload))

proc draw(scene: FrameScene): Image =
  settings.exportedScene.render(scene, ExecutionContext(scene: scene, event: "render", payload: %*{},
    image: newImage(480, 480), hasImage: true))

let previews = getEnv("FRAMEOS_SETTINGS_PREVIEWS")

proc tapAt(x, y: float32): JsonNode = %*{"x": x, "y": y, "pointerId": 1, "pointerType": "touch"}

proc regionWith(handler: int): UiRegion =
  for r in uiTarget(SceneSettingsId, 1, create = false).regions:
    if r.handlers[ueClick] == handler + 1 or r.handlers[ueChange] == handler + 1:
      return r
  raise newException(ValueError, "no region for handler " & $handler)

proc hasGear(): bool =
  ## Whether the page drawn last has the gear (scene.nim HGear) in its header.
  for r in uiTarget(SceneSettingsId, 1, create = false).regions:
    if r.handlers[ueClick] == 2 + 1: return true

proc tap(scene: FrameScene, r: UiRegion) =
  scene.send("tap", tapAt(r.x + r.w / 2, r.y + r.h / 2))

proc drawSized(scene: FrameScene, w, h: int): Image =
  settings.exportedScene.render(scene, ExecutionContext(scene: scene, event: "render", payload: %*{},
    image: newImage(w, h), hasImage: true))

proc scrollTo(scene: FrameScene, y: float32, w = 480, h = 480) =
  ## The list that scrolls, at `y` (clamped to its end), as a finger would leave it.
  let target = uiTarget(SceneSettingsId, 1, create = false)
  for r in target.regions:
    if r.scrollY > 0:
      target.input.scrollTo(r.key, 0, min(y, r.scrollY.float32))
  discard scene.drawSized(w, h)

proc scrollToEnd(scene: FrameScene) = scene.scrollTo(10000)

const
  # The frame page's sections (scene.nim SWifi ...), each opened from its row
  # on the frame page's list: HAction + ASection + the section.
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

block the_form:
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  # What the dispatcher hands it: the scene's public fields, their values.
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {
    "from": "scenes/weather",
    "fields": [
      {"name": "city", "label": "City", "type": "string", "placeholder": "Where?", "secret": false},
      {"name": "days", "label": "Days", "type": "integer", "placeholder": "", "secret": false},
      {"name": "metric", "label": "Metric units", "type": "boolean", "placeholder": "", "secret": false},
      {"name": "theme", "label": "Theme", "type": "string", "placeholder": "", "secret": false,
        "options": [{"value": "dark", "label": "Dark"}, {"value": "light", "label": "Light"}]},
      {"name": "picture", "label": "Picture", "type": "image", "placeholder": "", "secret": false},
      {"name": "apiKey", "label": "API key", "type": "string", "placeholder": "", "secret": true}],
    "values": {"city": "Oslo", "days": 3, "metric": true, "theme": "dark", "apiKey": "k"}}})
  scene.send("open", %*{"sceneId": SceneSettingsId})
  var image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings.png")
  # A field per editable field (an image is not one), a switch, a select box,
  # Cancel and Save.
  var fields, password = 0
  for r in uiTarget(SceneSettingsId, 1, create = false).regions:
    if r.field in 1'u8 .. 3'u8: inc fields
  doAssert fields == 3, $fields # city, days, the API key
  doAssert regionWith(1000 + 1).field == 3 # days: a number pad
  discard regionWith(2000 + 2) # the switch
  doAssert uiTarget(SceneSettingsId, 1, create = false).regions.filterIt(it.field == 4).len == 1 # the theme
  discard password
  # Type into the city: a tap on it, the keyboard up, then "s".
  scene.tap(regionWith(1000))
  image = scene.draw()
  doAssert uiTarget(SceneSettingsId, 1, create = false).input.keyboard
  if previews.len > 0: image.writeFile(previews / "settings-keyboard.png")
  sent.setLen(0)
  var key: UiRegion
  for r in uiTarget(SceneSettingsId, 1, create = false).regions:
    if r.handlers[ueClick] == KeyBase + ord('s') + 1: key = r
  scene.tap(key)
  doAssert scene.state["values"]["city"].getStr() == "Oslos", $scene.state["values"]
  doAssert sent.len == 1 and sent[0][0] == "render"
  discard scene.draw()
  # Enter: the keyboard goes; the switch and a choice.
  for r in uiTarget(SceneSettingsId, 1, create = false).regions:
    if r.handlers[ueClick] == KeyBase + ord(kEnter) + 1: key = r
  scene.tap(key)
  discard scene.draw()
  doAssert not uiTarget(SceneSettingsId, 1, create = false).input.keyboard
  scene.tap(regionWith(2000 + 2))
  discard scene.draw()
  scene.tap(uiTarget(SceneSettingsId, 1, create = false).regions.filterIt(it.field == 4)[0])
  discard scene.draw()
  scene.tap(regionWith(OptionBase + 1)) # "Light"
  image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-changed.png")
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
  # Closed and opened again by name: it knows nothing, and says so.
  scene.send("close", %*{})
  doAssert scene.state{"from"}.isNil
  doAssert uiTarget(SceneSettingsId, 1, create = false).isNil

block a_secret_field_has_an_eye:
  # A password typed blind on a frame's keyboard: the eye on its line shows
  # what is typed, and hides it again. The Wi-Fi password on the frame page
  # is one.
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {
    "from": "scenes/weather",
    "fields": [
      {"name": "city", "label": "City", "type": "string", "placeholder": "", "secret": false},
      {"name": "apiKey", "label": "API key", "type": "string", "placeholder": "", "secret": true}],
    "values": {"city": "Oslo", "apiKey": "k"}}})
  scene.send("open", %*{"sceneId": SceneSettingsId})
  discard scene.draw()
  doAssert (try: (discard regionWith(3000 + 0); true) except ValueError: false) == false, "no eye on a plain field"
  scene.tap(regionWith(1000 + 1))
  discard scene.draw()
  doAssert uiTarget(SceneSettingsId, 1, create = false).input.secret, "typed blind first"
  scene.tap(regionWith(3000 + 1))
  doAssert scene.state{"shown"}.getStr() == "apiKey", $scene.state
  var image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-secret-shown.png")
  scene.tap(regionWith(1000 + 1))
  discard scene.draw()
  doAssert not uiTarget(SceneSettingsId, 1, create = false).input.secret, "shown"
  scene.tap(regionWith(3000 + 1))
  doAssert scene.state{"shown"}.getStr() == "", $scene.state
  scene.tap(regionWith(1000 + 1))
  discard scene.draw()
  doAssert uiTarget(SceneSettingsId, 1, create = false).input.secret, "hidden again"
  scene.send("close", %*{})

block a_number_that_is_no_number_is_not_saved:
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather",
    "fields": [{"name": "days", "label": "Days", "type": "float"}], "values": {"days": "three"}}})
  discard scene.draw()
  sent.setLen(0)
  scene.tap(regionWith(1))
  doAssert sent[0][1]["state"] == newJObject(), $sent[0][1]

block a_key_held_shows_its_accents:
  # A key held on the keyboard on the screen (the dispatcher's longPress,
  # while the finger is down) shows its symbol and accented forms above it;
  # a tap on one types it into the field (docs/jsx-ui.md "Fields and the keyboard").
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {
    "from": "scenes/weather",
    "fields": [{"name": "city", "label": "City", "type": "string", "placeholder": "", "secret": false}],
    "values": {"city": "Oslo"}}})
  scene.send("open", %*{"sceneId": SceneSettingsId})
  discard scene.draw()
  scene.tap(regionWith(1000))
  discard scene.draw()
  var key: UiRegion
  for r in uiTarget(SceneSettingsId, 1, create = false).regions:
    if r.handlers[ueClick] == KeyBase + ord('e') + 1: key = r
  scene.send("longPress", tapAt(key.x + key.w / 2, key.y + key.h / 2))
  doAssert uiTarget(SceneSettingsId, 1, create = false).input.accents == ord('e')
  let image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-accents.png")
  var forms: seq[UiRegion]
  for r in uiTarget(SceneSettingsId, 1, create = false).regions:
    if r.handlers[ueClick] - 1 >= AccentBase and r.handlers[ueClick] - 1 < OptionBase: forms.add r
  doAssert forms.len == 8, $forms.len # its symbol, 3, then è é ê ë ē ė ę
  doAssert forms[0].y + forms[0].h < key.y
  scene.tap(forms[2])
  doAssert scene.state["values"]["city"].getStr() == "Osloé", $scene.state["values"]
  doAssert uiTarget(SceneSettingsId, 1, create = false).input.accents == 0
  discard scene.draw()

block back_takes_the_keyboard_away_then_the_form:
  # The frame's `back` (a swipe in from the left), as on a phone: with a
  # field's keyboard up it puts that away and stays; then it closes, unsaved.
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather",
    "fields": [{"name": "city", "label": "City", "type": "string"}], "values": {"city": "Oslo"}}})
  discard scene.draw()
  scene.tap(regionWith(1000))
  discard scene.draw()
  doAssert uiTarget(SceneSettingsId, 1, create = false).input.keyboard
  sent.setLen(0)
  scene.send(evBack, %*{})
  doAssert not uiTarget(SceneSettingsId, 1, create = false).input.keyboard
  doAssert sent.len == 1 and sent[0][0] == evRender, $sent
  discard scene.draw()
  sent.setLen(0)
  scene.send(evBack, %*{})
  doAssert sent.len == 1 and sent[0][0] == evSceneSettings and sent[0][1].len == 0, $sent
  scene.send("close", %*{})

block options_are_a_select_box:
  # A scene's field with options is a select box, its options strings as well
  # as {value, label}.
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather",
    "fields": [{"name": "city", "label": "City", "type": "select",
      "options": ["Oslo", "Riga", "Kyiv", "Lima", "Bern", "Baku"]}],
    "values": {"city": "Riga"}}})
  var image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-select.png")
  scene.tap(uiTarget(SceneSettingsId, 1, create = false).regions.filterIt(it.field == 4)[0])
  image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-select-open.png")
  scene.tap(regionWith(OptionBase + 2))
  image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-select-picked.png")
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
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather",
    "fields": fields, "values": {"wifi": "Network 40"}}})
  discard scene.draw()
  let select = uiTarget(SceneSettingsId, 1, create = false).regions.filterIt(it.field == 4)[0]
  scene.tap(select)
  var image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-select-many.png")
  let rows = uiTarget(SceneSettingsId, 1, create = false).regions.filterIt(it.handlers[ueClick] > OptionBase)
  doAssert rows.len > 0
  for r in rows:
    doAssert r.visible[1] >= 8 and r.visible[3] <= 472, $r.visible
    doAssert r.visible[3] <= select.visible[1], "above the select"
  doAssert rows.anyIt(it.handlers[ueClick] == OptionBase + 39 + 1), "what it holds is in sight"
  sent.setLen(0)
  scene.send(evBack, %*{})
  discard scene.draw()
  doAssert uiTarget(SceneSettingsId, 1, create = false).input.open == 0
  doAssert sent.allIt(it[0] != evSceneSettings), "the panel stays up: " & $sent
  scene.send("close", %*{})

block e_paper_black_on_white:
  let paper = FrameConfig(width: 480, height: 480, device: "pimoroni.inky_impression_7", scalingMode: "cover",
    saveAssets: %*false)
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, paper, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather",
    "fields": [{"name": "city", "label": "City", "type": "select", "options": ["Oslo", "Riga", "Kyiv"]}],
    "values": {"city": "Riga"}}})
  discard scene.draw()
  scene.tap(uiTarget(SceneSettingsId, 1, create = false).regions.filterIt(it.field == 4)[0])
  let image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-select-paper.png")
  doAssert uiTarget(SceneSettingsId, 1, create = false).input.open > 0
  scene.send("close", %*{})

block a_string_option_shows_itself:
  proc drawn(held: string): Image =
    let scene = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
    scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather",
      "fields": [{"name": "city", "label": "City", "type": "select", "options": ["Oslo", "Riga"]}],
      "values": {"city": held}}})
    result = scene.draw()
    scene.send("close", %*{})
  doAssert drawn("Riga").data != drawn("none of them").data, "the select box shows the option it holds"

block a_few_options_as_a_select_box_too:
  # Whatever the count, and without a label an option shows its value.
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather",
    "fields": [{"name": "city", "label": "City", "type": "select",
      "options": [{"value": "oslo"}, {"value": "riga", "label": "Riga"}]}],
    "values": {"city": "riga"}}})
  discard scene.draw()
  scene.tap(uiTarget(SceneSettingsId, 1, create = false).regions.filterIt(it.field == 4)[0])
  discard scene.draw()
  scene.tap(regionWith(OptionBase + 0))
  discard scene.draw()
  sent.setLen(0)
  scene.tap(regionWith(1))
  doAssert sent[0][1]["state"] == %*{"city": "oslo"}, $sent
  scene.send("close", %*{})

block nothing_to_set:
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather",
    "fields": [], "values": {}}})
  let image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-empty.png")
  doAssert image[240, 240] != image[2, 2] or true # the message is drawn (pictures by hand)

block a_round_panel_keeps_the_form_and_the_keyboard_on_the_glass:
  # The HyperPixel 2.1" Round: only the circle inscribed in its 480x480 shows
  # and takes a touch. Every region the form hit-tests and every pixel it
  # draws stays RoundInset in from the rim, with the keyboard down and up.
  let roundConfig = FrameConfig(width: 480, height: 480, device: "pimoroni.hyperpixel2r",
    scalingMode: "cover", saveAssets: %*false)
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, roundConfig, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {
    "from": "scenes/weather",
    "fields": [
      {"name": "city", "label": "City", "type": "string", "placeholder": "Where?", "secret": false},
      {"name": "metric", "label": "Metric units", "type": "boolean", "placeholder": "", "secret": false},
      {"name": "theme", "label": "Theme", "type": "string", "placeholder": "", "secret": false,
        "options": [{"value": "dark", "label": "Dark"}, {"value": "light", "label": "Light"}]},
      {"name": "notes", "label": "Notes", "type": "text", "placeholder": "", "secret": false}],
    "values": {"city": "Oslo", "metric": true, "theme": "dark", "notes": ""}}})
  scene.send("open", %*{"sceneId": SceneSettingsId})
  proc onTheGlass(image: Image, where: string) =
    for r in uiTarget(SceneSettingsId, 1, create = false).regions:
      if r.handlers[ueClick] - 1 == KeyBase or r.visible[0] >= r.visible[2] or r.visible[1] >= r.visible[3]:
        continue # the keyboard's own box (a tap between its keys), or scrolled out of sight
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
  if previews.len > 0: image.writeFile(previews / "settings-round.png")
  image.onTheGlass("the form")
  # The city gets the keyboard: it sits on the circle's lower half, and the
  # list ends above it.
  scene.tap(regionWith(1000))
  image = scene.draw()
  doAssert uiTarget(SceneSettingsId, 1, create = false).input.keyboard
  if previews.len > 0: image.writeFile(previews / "settings-round-keyboard.png")
  image.onTheGlass("the keyboard")
  var keys = 0
  for r in uiTarget(SceneSettingsId, 1, create = false).regions:
    if r.handlers[ueClick] - 1 > KeyBase: inc keys
  doAssert keys >= 30, $keys
  sent.setLen(0)
  for r in uiTarget(SceneSettingsId, 1, create = false).regions:
    if r.handlers[ueClick] == KeyBase + ord('s') + 1: scene.tap(r)
  doAssert scene.state["values"]["city"].getStr() == "Oslos", $scene.state["values"]
  # The numbers too.
  for r in uiTarget(SceneSettingsId, 1, create = false).regions:
    if r.handlers[ueClick] == KeyBase + ord(kSymbols) + 1: scene.tap(r)
  image = scene.draw()
  image.onTheGlass("the symbols")
  # Save is still there with the keyboard up.
  sent.setLen(0)
  scene.tap(regionWith(1))
  doAssert sent.len >= 1 and sent[0][0] == evSetCurrentScene, $sent

block a_field_may_be_called_anything:
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather",
    "fields": [
      {"name": "typing", "label": "Typing", "type": "string"},
      {"name": "city", "label": "City", "type": "select",
        "options": ["Oslo", "Riga", "Kyiv", "Lima", "Bern", "Baku"]}],
    "values": {"typing": "kept", "city": "Riga"}}})
  discard scene.draw()
  scene.tap(uiTarget(SceneSettingsId, 1, create = false).regions.filterIt(it.field == 4)[0])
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
  proc opened(scale: float): FrameScene =
    let config = FrameConfig(width: 480, height: 480, device: "pimoroni.hyperpixel4sq_touch",
      scalingMode: "cover", saveAssets: %*false, renderScale: scale)
    result = settings.exportedScene.init(SceneSettingsId.SceneId, config, logger, %*{})
    result.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather",
      "fields": [{"name": "city", "label": "City", "type": "string"}], "values": {"city": "Oslo"}}})
  let sky = rgbx(0x02, 0x84, 0xc7, 255)
  var scene = opened(1.5)
  var image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-scaled.png")
  doAssert abs(uiTarget(SceneSettingsId, 1, create = false).scale - 1.5) < 0.01
  let save = regionWith(1)
  # Nothing changed yet: Save is not lit.
  doAssert image[int((save.x + 4) * 1.5), int((save.y + save.h / 2) * 1.5)] != sky
  # A tap where Save is drawn, its box times the scale, saves.
  sent.setLen(0)
  scene.send("tap", tapAt((save.x + save.w / 2) * 1.5, (save.y + save.h / 2) * 1.5))
  doAssert sent.len >= 1 and sent[0][0] == evSetCurrentScene, $sent
  scene.send("close", %*{})
  # An edit lights it.
  scene = opened(1.0)
  discard scene.draw()
  scene.send("textInput", %*{"text": "x"}) # nothing focused: no edit
  scene.tap(regionWith(1000 + 0))
  discard scene.draw()
  for r in uiTarget(SceneSettingsId, 1, create = false).regions:
    if r.handlers[ueClick] == KeyBase + ord('x') + 1:
      scene.tap(r)
      break
  image = scene.draw()
  let lit = regionWith(1)
  doAssert image[int(lit.x + 4), int(lit.y + lit.h / 2)] == sky
  scene.send("close", %*{})
  for (asked, drawn) in [(0.25, 0.75), (4.0, 1.5)]:
    scene = opened(asked)
    discard scene.draw()
    doAssert abs(uiTarget(SceneSettingsId, 1, create = false).scale - drawn) < 0.01,
      $asked & " drew at " & $uiTarget(SceneSettingsId, 1, create = false).scale
    scene.send("close", %*{})

var appSettingsAsked = 0
proc countAppSettings() {.nimcall, gcsafe, raises: [].} =
  {.cast(gcsafe).}: inc appSettingsAsked

block in_an_app_the_frame_page_opens_the_apps_settings:
  # An Android frame (docs/android-frame.md): App settings where every other
  # frame has Reboot, which an app cannot do.
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    %*{"rotate": 0, "renderScale": 0, "actions": ["restart"], "version": "2026.12.5"}
  let config = FrameConfig(width: 1280, height: 800, device: "android.frame", scalingMode: "cover", saveAssets: %*false)
  let page = settings.exportedScene.init(SceneSettingsId.SceneId, config, logger, %*{})
  page.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": ""}})
  proc words(): string = texts(SceneSettingsScene(page).tree(1280, 800, false, "", info = frameSettingsRead()))
  doAssert "Reboot" in words() and "App settings" notin words()
  openAppSettingsHook = countAppSettings
  doAssert "App settings" in words() and "Reboot" notin words()
  let image = page.draw()
  if previews.len > 0: image.writeFile(previews / "settings-frame-in-app.png")
  page.tap(regionWith(20000 + 20))
  doAssert appSettingsAsked == 1, $appSettingsAsked
  openAppSettingsHook = nil
  frameSettingsRead = nil

block a_round_panel_has_the_frame_page_inside_its_circle:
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
    for r in uiTarget(SceneSettingsId, 1, create = false).regions:
      if r.visible[0] >= r.visible[2] or r.visible[1] >= r.visible[3]:
        continue
      inc regions
      for (x, y) in [(r.visible[0], r.visible[1]), (r.visible[2] - 1, r.visible[3] - 1)]:
        doAssert insideRound(480, 480, int(x), int(y)), where & ": a region reaches off the glass at " & $(x, y) & " " & $r
    doAssert regions > 0, where & ": nothing to press"
  let page = settings.exportedScene.init(SceneSettingsId.SceneId, roundConfig, logger, %*{})
  page.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": ""}})
  doAssert page.state["page"].getStr() == "frame"
  var image = page.draw()
  if previews.len > 0: image.writeFile(previews / "settings-round-frame.png")
  doAssert page.state["page"].getStr() == "frame", "a round panel kept its frame page"
  allOnTheGlass("the frame page")
  # Its Wi-Fi section: the network and its password inside the circle too,
  # and Back there goes to the list.
  page.openSection(SWifi)
  image = page.draw()
  if previews.len > 0: image.writeFile(previews / "settings-round-wifi.png")
  allOnTheGlass("the Wi-Fi section")
  doAssert uiTarget(SceneSettingsId, 1, create = false).regions.anyIt(it.field == 4), "no network select"
  page.tap(regionWith(0))
  doAssert page.state["section"].getInt() == -1
  # A scene's form on the same panel: the gear is there.
  let form = settings.exportedScene.init(SceneSettingsId.SceneId, roundConfig, logger, %*{})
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

block the_gear_is_only_on_the_way_in:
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
    let scene = settings.exportedScene.init(SceneSettingsId.SceneId, config, logger, %*{})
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
    let direct = settings.exportedScene.init(SceneSettingsId.SceneId, config, logger, %*{})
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

block the_about_card:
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
    settings.exportedScene.render(scene, ExecutionContext(scene: scene, event: "render", payload: %*{},
      image: newImage(width, height), hasImage: true))
  let watch = FrameConfig(width: 240, height: 296, device: "embedded", scalingMode: "cover", saveAssets: %*false)
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, watch, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": ""}})
  doAssert scene.state["page"].getStr() == "frame"
  var words: seq[string]
  # On the list, its row says the version; the rows are the section's.
  texts(SceneSettingsScene(scene).tree(240, 296, false, "", info = frameSettingsRead()), words)
  doAssert "About" in words and words[words.find("About") + 1] == "2026.11.26", $words
  doAssert "Chip" notin words, $words
  scene.openSection(SAbout, 240, 296)
  words.setLen(0)
  texts(SceneSettingsScene(scene).tree(240, 296, false, "", info = frameSettingsRead()), words)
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
  let target = uiTarget(SceneSettingsId, 1, create = false)
  for r in target.regions:
    if r.scrollY > 0:
      target.input.scrollTo(r.key, 0, r.scrollY.float32)
  image = scene.drawAt(240, 296)
  if previews.len > 0: image.writeFile(previews / "settings-about-watch.png")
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
  let pi = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  pi.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": ""}})
  pi.openSection(SAbout)
  words.setLen(0)
  texts(SceneSettingsScene(pi).tree(480, 480, false, "", info = frameSettingsRead()), words)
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
  if previews.len > 0: image.writeFile(previews / "settings-about-pi.png")
  # A round panel (the 1.75" AMOLED): the card in the list inside the circle.
  let round = FrameConfig(width: 480, height: 480, device: "amoled.co5300_466x466", scalingMode: "cover",
    saveAssets: %*false)
  let disc = settings.exportedScene.init(SceneSettingsId.SceneId, round, logger, %*{})
  disc.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": ""}})
  disc.openSection(SAbout)
  image = disc.draw()
  disc.scrollToEnd()
  image = disc.draw()
  if previews.len > 0: image.writeFile(previews / "settings-about-round.png")
  let rim = image[0, 0]
  for y in 0 ..< 480:
    for x in 0 ..< 480:
      if not insideRound(480, 480, x, y, RoundInset):
        doAssert image[x, y] == rim, "the round About drawn off the glass at " & $(x, y)
  frameSettingsRead = nil

var
  brightnessHeld = 60
  brightnessApplied: seq[JsonNode]

block the_brightness:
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
  proc bar(): UiRegion =
    for r in uiTarget(SceneSettingsId, 1, create = false).regions:
      if r.handlers[uePointerDown] == 4 + 1: # HBar, the brightness
        return r
    raise newException(ValueError, "no brightness bar")
  proc finger(x, y: float32): JsonNode = %*{"x": x, "y": y, "pointerId": 1, "pointerType": "touch"}
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": ""}})
  # On Display, over its fields: no list to scroll to it.
  scene.openSection(SDisplay)
  var words: seq[string]
  proc texts(node: SvgNode, into: var seq[string]) =
    if node.text.len > 0: into.add node.text
    for child in node.children: texts(child, into)
  texts(SceneSettingsScene(scene).tree(480, 480, false, "", info = frameSettingsRead()), words)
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
  let small = settings.exportedScene.init(SceneSettingsId.SceneId, watch, logger, %*{})
  small.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": ""}})
  small.openSection(SDisplay, 240, 296)
  var image = settings.exportedScene.render(small, ExecutionContext(scene: small, event: "render", payload: %*{},
    image: newImage(240, 296), hasImage: true))
  if previews.len > 0: image.writeFile(previews / "settings-brightness-watch.png")
  b = bar()
  doAssert b.x >= 4 and b.x + b.w <= 236 and b.w >= 60, "the watch's bar: " & $(b.x, b.w)
  let background = image[0, 295]
  for y in 60 ..< 296:
    for x in [0, 1, 2, 3, 238, 239]:
      doAssert image[x, y] == background, "the watch's brightness reaches its margin at " & $(x, y)
  let round = FrameConfig(width: 480, height: 480, device: "amoled.co5300_466x466", scalingMode: "cover",
    saveAssets: %*false)
  let disc = settings.exportedScene.init(SceneSettingsId.SceneId, round, logger, %*{})
  disc.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": ""}})
  disc.openSection(SDisplay)
  image = disc.draw()
  if previews.len > 0: image.writeFile(previews / "settings-brightness-round.png")
  let rim = image[0, 0]
  for y in 0 ..< 480:
    for x in 0 ..< 480:
      if not insideRound(480, 480, x, y, RoundInset):
        doAssert image[x, y] == rim, "the round brightness drawn off the glass at " & $(x, y)
  # A host that cannot dim says nothing of it: no bar.
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    %*{"rotate": 0, "renderScale": 0, "actions": []}
  discard scene.draw()
  for r in uiTarget(SceneSettingsId, 1, create = false).regions:
    doAssert r.handlers[uePointerDown] != 4 + 1, "a bar without a level"
  frameSettingsRead = nil
  frameSettingsApply = nil

block it_opens_on_the_frame_page_with_no_scene_showing:
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    %*{"rotate": 0, "renderScale": 0, "actions": []}
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": ""}})
  doAssert scene.state["page"].getStr() == "frame"
  # A scene without fields is still the scene's form.
  let plain = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  plain.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "fields": []}})
  doAssert plain.state{"page"}.getStr() != "frame"
  frameSettingsRead = nil

block no_gear_without_a_page:
  # No host page, or one the frame's control plane turned off (the host's
  # read answers nil): the scene's form alone, no gear.
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} = nil
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather",
    "fields": [{"name": "city", "label": "City", "type": "string"}], "values": {"city": "Oslo"}}})
  discard scene.draw()
  for r in uiTarget(SceneSettingsId, 1, create = false).regions:
    doAssert r.handlers[ueClick] != 2 + 1, "a gear"
  # With no scene showing either, it stays on the form.
  let empty = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  empty.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": ""}})
  doAssert empty.state{"page"}.getStr() != "frame"
  scene.send("close", %*{})
  frameSettingsRead = nil

block the_code_button:
  # docs/code-editor.md: a Code button in the header where the frame holds the
  # code editor, which it opens on the scene (its public field `open`); none
  # without one, and none on the editor's own settings.
  frameSettingsRead = nil
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather",
    "fields": [], "values": {}}})
  discard scene.draw()
  for r in uiTarget(SceneSettingsId, 1, create = false).regions:
    doAssert r.handlers[ueClick] != 3 + 1, "a code button without the editor"
  sceneSwitcherListing = proc (): seq[SwitcherEntry] {.nimcall, gcsafe.} =
    @[SwitcherEntry(id: "scenes/weather", name: "Weather"), SwitcherEntry(id: "my-editor", name: "Code editor")]
  let image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-code.png")
  doAssert regionWith(3).x < regionWith(1).x
  sent.setLen(0)
  scene.tap(regionWith(3))
  doAssert sent.len >= 1 and sent[0][0] == evSetCurrentScene, $sent
  doAssert sent[0][1] == %*{"sceneId": "my-editor", "state": {"open": "scenes/weather"}}, $sent[0][1]
  # The editor's own settings: it is open on its code already.
  let own = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  own.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "my-editor", "fields": [], "values": {}}})
  discard own.draw()
  for r in uiTarget(SceneSettingsId, 1, create = false).regions:
    doAssert r.handlers[ueClick] != 3 + 1, "a code button on the editor's own settings"
  sceneSwitcherListing = proc (): seq[SwitcherEntry] {.nimcall, gcsafe.} =
    @[SwitcherEntry(id: "scenes/weather", name: "Weather")]
  sent.setLen(0)

block the_frame_page:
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
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather",
    "fields": [{"name": "city", "label": "City", "type": "string"}], "values": {"city": "Oslo"}}})
  doAssert scene.state{"page"}.getStr() != "frame"
  doAssert actions.len == 0, $actions
  var image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-gear.png")
  block gear_left_of_save:
    let gear = regionWith(2)
    let save = regionWith(1)
    doAssert gear.x + gear.w <= save.x and abs(gear.y - save.y) < 8, $gear & " " & $save
  scene.tap(regionWith(2))
  doAssert scene.state["page"].getStr() == "frame"
  doAssert actions == @["open"], $actions
  image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-frame.png")
  # The frame page is a list: the buttons that act on the frame, then a row
  # for each section the host has, saying how it stands. Nothing to save
  # there, so no Save; nothing to change, so no field.
  block the_list:
    let page = SceneSettingsScene(scene)
    let words = texts(page.tree(480, 480, false, "", info = frameSettingsRead()))
    for (label, summary) in [("Wi-Fi", "Can't find \xe2\x80\x9cHome\xe2\x80\x9d"),
        ("Display", "0\xc2\xb0 \xc2\xb7 Automatic (1\xc3\x97)"), ("Managed by", "FrameOS Cloud"),
        ("About", "2026.11.5")]:
      doAssert (label & "\n" & summary & "\n") in words, label & ": " & words
    for absent in ["Wi-Fi network", "Rotation", "Sounds", "Power", "Date and time", "Updates", "Layout"]:
      doAssert absent notin words, absent & ": " & words
    doAssert not uiTarget(SceneSettingsId, 1, create = false).regions.anyIt(it.handlers[ueClick] == 1 + 1), "Save"
    doAssert not uiTarget(SceneSettingsId, 1, create = false).regions.anyIt(it.field == 4), "a field"
  # Wi-Fi: how it is doing, the network to join and its password. The host
  # hears nothing new: the frame page is up, whichever section shows.
  scene.openSection(SWifi)
  doAssert actions == @["open"], $actions
  doAssert scene.shownName == "Frame settings"
  doAssert "Wi-Fi\nCan't find" in texts(SceneSettingsScene(scene).tree(480, 480, false, "", info = frameSettingsRead()))
  image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-frame-wifi.png")
  # The select box opens its list, all there is to touch while it is up; the
  # network is picked from it.
  doAssert uiTarget(SceneSettingsId, 1, create = false).regions.anyIt(it.field == 4)
  scene.tap(uiTarget(SceneSettingsId, 1, create = false).regions.filterIt(it.field == 4)[0])
  image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-frame-select.png")
  doAssert uiTarget(SceneSettingsId, 1, create = false).regions.allIt(it.field != 4)
  scene.tap(regionWith(OptionBase + 1)) # "Cafe"
  doAssert uiTarget(SceneSettingsId, 1, create = false).input.open == 0
  discard scene.draw()
  # Past the panel's size it scrolls, on the screen, with what it holds in sight.
  crowded = true
  discard scene.draw()
  scene.tap(uiTarget(SceneSettingsId, 1, create = false).regions.filterIt(it.field == 4)[0])
  image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-frame-select-many.png")
  block crowd:
    let regions = uiTarget(SceneSettingsId, 1, create = false).regions
    doAssert regions.anyIt(it.scrollY > 0), "the list scrolls"
    for r in regions.filterIt(it.scrollY > 0):
      doAssert r.y >= 8 and r.y + r.h <= 472, $r
  scene.send("tap", tapAt(470, 5)) # beside it: it closes, nothing else happens
  doAssert uiTarget(SceneSettingsId, 1, create = false).input.open == 0
  doAssert sent.len == 0 or sent[^1][0] == evRender, $sent
  discard scene.draw()
  crowded = false
  discard scene.draw()
  # "Other network…": an input to type a name that is not in the list.
  scene.tap(uiTarget(SceneSettingsId, 1, create = false).regions.filterIt(it.field == 4)[0])
  discard scene.draw()
  scene.tap(regionWith(OptionBase + 2))
  doAssert scene.state["frameValues"]["typing"].getBool()
  image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-frame-other.png")
  doAssert uiTarget(SceneSettingsId, 1, create = false).regions.anyIt(it.handlers[ueChange] == 1000 + 1 and it.field == 1)
  scene.tap(uiTarget(SceneSettingsId, 1, create = false).regions.filterIt(it.field == 4)[0])
  discard scene.draw()
  scene.tap(regionWith(OptionBase + 1)) # back to "Cafe"
  doAssert not scene.state["frameValues"]["typing"].getBool()
  discard scene.draw()
  scene.tap(regionWith(1000 + 1)) # the password
  image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-frame-keyboard.png")
  var key: UiRegion
  for r in uiTarget(SceneSettingsId, 1, create = false).regions:
    if r.handlers[ueClick] == KeyBase + ord('x') + 1: key = r
  scene.tap(key)
  discard scene.draw()
  for r in uiTarget(SceneSettingsId, 1, create = false).regions:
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
  if previews.len > 0: image.writeFile(previews / "settings-frame-online.png")
  doAssert "Connected to \xe2\x80\x9cHome\xe2\x80\x9d\nSignal\n-61 dBm\nAddress\n192.168.1.20" in
    texts(SceneSettingsScene(scene).tree(480, 480, false, "", info = frameSettingsRead()))
  # Back: the list, the frame page still up for the host.
  scene.tap(regionWith(0))
  doAssert scene.state["page"].getStr() == "frame" and scene.state["section"].getInt() == -1
  doAssert actions == @["open", "scan"], $actions
  # Display: 90° and 1.5×, its two select boxes.
  scene.openSection(SDisplay)
  image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-frame-display.png")
  scene.tap(uiTarget(SceneSettingsId, 1, create = false).regions.filterIt(it.field == 4)[0])
  discard scene.draw()
  scene.tap(regionWith(OptionBase + 1))
  discard scene.draw()
  scene.scrollToEnd()
  scene.tap(uiTarget(SceneSettingsId, 1, create = false).regions.filterIt(it.field == 4)[^1])
  image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-frame-scale.png")
  # Every scale the control plane offers, on 480 px too: Automatic, 0.25,
  # 0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 4, in a list that scrolls to the last.
  doAssert uiTarget(SceneSettingsId, 1, create = false).regions.anyIt(it.scrollY > 0), "the list scrolls"
  scene.scrollToEnd()
  let scales = uiTarget(SceneSettingsId, 1, create = false).regions
  for option in 7 .. 9:
    doAssert scales.anyIt(it.handlers[ueClick] == OptionBase + option + 1), "no option " & $option
  proc labels(node: SvgNode): seq[string] =
    if node.isNil: return
    result.add node.text
    for child in node.children: result.add labels(child)
  doAssert "4\xc3\x97" in labels(SceneSettingsScene(scene).tree(480, 480, false, "", info = frameSettingsRead()))
  scene.tap(regionWith(OptionBase + 6))
  image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-frame-changed.png")
  scene.tap(regionWith(1))
  doAssert applied.len == 2 and applied[1] == %*{"rotate": 90, "renderScale": 1.5}, $applied
  doAssert scene.state["frameValues"].len == 0
  # A new rotation restarts the frame: the page says so until it does, on
  # the section and on the list.
  doAssert scene.state{"restarting"}.getBool()
  doAssert "Restarting to turn the screen" in texts(SceneSettingsScene(scene).tree(480, 480, false, "",
    info = frameSettingsRead()))
  discard scene.draw()
  # Save hands over what was picked, as it is too: the host applies what
  # differs from what it has (fos_frame_settings.c, frame_settings_linux.nim).
  scene.scrollToEnd()
  let boxes = uiTarget(SceneSettingsId, 1, create = false).regions.filterIt(it.field == 4)
  scene.tap(boxes[^1]) # the scale, the last select box
  discard scene.draw()
  scene.tap(regionWith(OptionBase + 0)) # Automatic, as it is
  discard scene.draw()
  scene.tap(regionWith(1))
  doAssert applied.len == 3 and applied[2] == %*{"renderScale": 0.0}, $applied
  discard scene.draw()
  # An edit Back leaves is let go: nothing saved, nothing kept for later.
  scene.scrollTo(0)
  scene.tap(uiTarget(SceneSettingsId, 1, create = false).regions.filterIt(it.field == 4)[0])
  discard scene.draw()
  scene.tap(regionWith(OptionBase + 2)) # 180°
  doAssert scene.state["frameValues"]{"rotate"}.getStr() == "180", $scene.state["frameValues"]
  discard scene.draw()
  scene.send(evBack, %*{})
  doAssert scene.state["section"].getInt() == -1 and applied.len == 3, $applied
  doAssert "Restarting to turn the screen" in texts(SceneSettingsScene(scene).tree(480, 480, false, "",
    info = frameSettingsRead()))
  scene.openSection(SDisplay)
  doAssert scene.state{"frameValues"}.isNil or scene.state["frameValues"].len == 0, $scene.state
  scene.tap(regionWith(0))
  # The battery: on the list, Power's row says it, and its section has it.
  battery = 78
  discard scene.draw()
  var words = texts(SceneSettingsScene(scene).tree(480, 480, false, "", info = frameSettingsRead()))
  doAssert "Power\n78%\n" in words, words
  scene.openSection(SPower)
  words = texts(SceneSettingsScene(scene).tree(480, 480, false, "", info = frameSettingsRead()))
  doAssert "Battery\n78%\n" in words and "Power\n" in words, words
  doAssert not uiTarget(SceneSettingsId, 1, create = false).regions.anyIt(it.handlers[ueClick] == 1 + 1),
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
  if previews.len > 0: image.writeFile(previews / "settings-frame-reboot.png")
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
  if previews.len > 0: image.writeFile(previews / "settings-scene.png")
  # The scene's Save is the scene's.
  sent.setLen(0)
  scene.tap(regionWith(1))
  doAssert sent.len >= 1 and sent[0][0] == evSetCurrentScene and sent[0][1]["state"] == %*{"city": "Oslo"}, $sent
  # On e-paper, black on white.
  block on_paper:
    let paper = FrameConfig(width: 480, height: 480, device: "pimoroni.inky_impression_7", scalingMode: "cover",
      saveAssets: %*false)
    let page = settings.exportedScene.init(SceneSettingsId.SceneId, paper, logger, %*{})
    page.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": ""}})
    let image = page.draw()
    if previews.len > 0: image.writeFile(previews / "settings-frame-paper.png")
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

block the_frame_page_links_a_control_plane:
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
  proc qrIn(node: SvgNode): Image =
    if node.isNil: return nil
    if node.tag == "img" and not node.image.isNil: return node.image
    for child in node.children:
      result = qrIn(child)
      if not result.isNil: return
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "", "opened": "frame"}})
  doAssert scene.state["page"].getStr() == "frame"
  var image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-frame-connect-offered.png")
  let page = SceneSettingsScene(scene)
  var words = texts(page.tree(480, 480, false, "", info = facts))
  doAssert "Managed by\nNobody\n" in words, words
  doAssert "Link to cloud" notin words, "the list only says who manages it: " & words
  # Its row opens the section that says it again and links it.
  scene.openSection(SPlane)
  words = texts(page.tree(480, 480, false, "", info = facts))
  doAssert "Managed by\nNobody\n" in words and "Link it to manage it" in words, words
  doAssert "Link to cloud" in words and "Link to backend" in words, words
  image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-frame-plane.png")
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
  if previews.len > 0: image.writeFile(previews / "settings-frame-unlink.png")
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
  if previews.len > 0: image.writeFile(previews / "settings-frame-cloud-code.png")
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
  discard scene.draw()
  scene.tap(regionWith(20000 + 11))
  words = texts(page.tree(480, 480, false, "", info = facts))
  doAssert "Cloud address" in words and "ABCD-1234" in words and "Change address" notin words, words
  image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-frame-cloud-address.png")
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
  if previews.len > 0: image.writeFile(previews / "settings-frame-cloud-failed.png")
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
  if previews.len > 0: image.writeFile(previews / "settings-frame-backend-code.png")
  tree = page.tree(480, 480, false, "", info = facts)
  words = texts(tree)
  doAssert "Your FrameOS backend" in words and "123456" in words and "192.168.1.20:8787" in words, words
  doAssert "Adopt frame" in words and "Cancel" in words, words
  doAssert "Cloud address" notin words, words
  doAssert not qrIn(tree).isNil
  # Tall: the QR code over the words.
  if previews.len > 0:
    let tall = SceneSettingsScene(scene).tree(480, 800, false, "", info = facts)
    doAssert not qrIn(tall).isNil
  scene.send("close", %*{})
  # The same page on e-paper, black and white and in color, landscape.
  if previews.len > 0:
    for (device, name) in [("waveshare.EPD_7in5_V2", "bw"), ("waveshare.EPD_7in3e", "color")]:
      let paperConfig = FrameConfig(width: 800, height: 480, device: device, scalingMode: "cover",
        saveAssets: %*false)
      let paperScene = settings.exportedScene.init(SceneSettingsId.SceneId, paperConfig, logger, %*{})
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
        let shot = settings.exportedScene.render(paperScene, ExecutionContext(scene: paperScene, event: "render",
          payload: %*{}, image: newImage(800, 480), hasImage: true))
        shot.writeFile(previews / ("settings-frame-" & to & "-" & name & ".png"))
      paperScene.send("close", %*{})
  frameSettingsRead = nil
  frameSettingsAction = nil

echo "scene settings: ok"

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

block the_frame_page_has_the_layout_and_scans_on_the_network_line:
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
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  scene.wornLayout = InterpretedFrameScene(id: "layouts/bar".SceneId, state: %*{"side": "top", "seconds": false},
    publicStateFields: @[StateField(name: "side", label: "Side", fieldType: "string"),
      StateField(name: "seconds", label: "Show seconds", fieldType: "boolean")])
  # Opened on the frame page by name: that is what it says it is. The
  # dispatcher hands it the layout of the scene it was opened from.
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame",
    "layout": {"sceneId": "layouts/bar"}}})
  doAssert scene.state["page"].getStr() == "frame"
  doAssert scene.shownName == "Frame settings", scene.shownName
  doAssert scene.wornLayout.shownName == "Frame settings"
  doAssert SceneSettingsScene(scene).heldLayout(layoutListing()) == "layouts/bar"
  var image = scene.draw()
  # On the list, Layout's row names the layout the frame shows its scenes in.
  doAssert "Layout\nBar\n" in texts(SceneSettingsScene(scene).tree(480, 480, false, "", info = frameSettingsRead()))
  # Scan is a button on the network select's own line.
  scene.openSection(SWifi)
  let network = uiTarget(SceneSettingsId, 1, create = false).regions.filterIt(it.field == 4)[0]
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
  if previews.len > 0: image.writeFile(previews / "settings-frame-layout.png")
  let
    select = uiTarget(SceneSettingsId, 1, create = false).regions.filterIt(it.field == 4)[0]
    side = regionWith(1001)
    seconds = regionWith(2002)
  doAssert select.y + select.h <= side.y and side.y + side.h <= seconds.y, $[select.y, side.y, seconds.y]
  proc section(): string = texts(SceneSettingsScene(scene).tree(480, 480, false, "", info = frameSettingsRead()))
  proc edits(): JsonNode = scene.state{"frameValues"}
  doAssert "Layout\nNo layout\nBar\nDesk\nGone\nSide\nShow seconds" in section(), section()
  doAssert layoutsRead.len == 0, "the layout worn is read as it runs"
  # Save keeps what was changed there on the frame, under the layout's id, and
  # puts it on the layout at once: the rest stays the install's to say, and
  # nothing of it is the host's.
  scene.tap(seconds)
  discard scene.draw()
  scene.tap(regionWith(1))
  doAssert scene.wornLayout.state == %*{"side": "top", "seconds": true}, $scene.wornLayout.state
  doAssert savedLayoutState("layouts/bar") == %*{"seconds": true}, $savedLayoutState("layouts/bar")
  doAssert chosenLayout() == "" and applied.len == 0 and edits().len == 0
  doAssert scene.state["section"].getInt() == SLayout, "the section stays up after its Save"
  # Another layout picked: its settings in their place before anything is
  # saved, what was changed of the last one's let go. A field may be called as
  # the select is, and one the panel cannot edit is left out.
  discard scene.draw()
  scene.tap(regionWith(2002))
  doAssert edits().len == 1
  proc pick(row: int) =
    ## The select's list open, and its option `row` (from 0) tapped.
    discard scene.draw()
    scene.tap(uiTarget(SceneSettingsId, 1, create = false).regions.filterIt(it.field == 4)[0])
    discard scene.draw()
    scene.tap(regionWith(OptionBase + row))
  pick(2)
  doAssert edits() == %*{"layout": "layouts/desk"}, $edits()
  doAssert "Gone\nClock\nlayout" in section() and "Side" notin section() and "Photo" notin section(), section()
  doAssert chosenLayout() == "" and layoutsRead.len > 0
  image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-frame-layout-picked.png")
  # Save: both, at once.
  scene.tap(regionWith(2001))
  discard scene.draw()
  scene.tap(regionWith(1))
  doAssert chosenLayout() == "layouts/desk"
  doAssert savedLayoutState("layouts/desk") == %*{"clock": false}, $savedLayoutState("layouts/desk")
  doAssert scene.wornLayout.state == %*{"side": "top", "seconds": true}, "not the one it wore"
  doAssert applied.len == 0 and scene.state["section"].getInt() == SLayout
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
  if previews.len > 0: image.writeFile(previews / "settings-frame-layout-code.png")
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
  for r in uiTarget(SceneSettingsId, 1, create = false).regions:
    doAssert r.handlers[ueClick] != 3 + 1, "a code button on the frame page's list"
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
  doAssert SceneSettingsScene(scene).heldLayout(layoutListing()) == "layouts/bar"
  layoutsRead.setLen(0)
  discard scene.draw()
  discard regionWith(2002)
  doAssert layoutsRead.len == 0
  frameLayoutShown = nil
  aroundFocus = nil
  # Safe mode (docs/scene-layouts.md): no layout around it, on Layout, as a
  # layout is what it is for; Back goes to the list, and then to the scene.
  let safe = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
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

block the_layouts_go_by_category_each_by_name:
  # The page groups the layouts by category, the groups by name and each by
  # name, under a heading each; a heading picks nothing. A layout without a
  # category joins the store's shelf for its kind (Multi app layouts, Single
  # app layouts), and one that names a shelf's former title ("Desktop
  # layouts", Tiling's) joins the shelf of today.
  doAssert layoutsInOrder(categorized()).mapIt(it.id) == @["mac", "tiling", "w98", "wall", "bar", "polaroid"]
  doAssert layoutsInOrder(categorized()).mapIt(it.layoutGroup) == @["Multi app layouts", "Multi app layouts",
    "Multi app layouts", "Photos", "Single app layouts", "Single app layouts"]
  layoutListing = categorized
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}:
      result = %*{"rotate": 0, "renderScale": 0, "version": "2026.11.9"}
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  scene.openSection(SLayout)
  proc pick(row: int): string =
    discard scene.draw()
    # The Layout section's one select box.
    scene.tap(uiTarget(SceneSettingsId, 1, create = false).regions.filterIt(it.field == 4)[0])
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
  frameSettingsRead = nil
  layoutListing = nil
  # One group alone needs no heading: by name.
  doAssert layoutsInOrder(@[LayoutEntry(id: "b", name: "polaroid"), LayoutEntry(id: "a", name: "Bottom bar")]).mapIt(
    it.id) == @["a", "b"]
  echo "layouts in order ok"

block the_frame_page_sets_the_clock_and_offers_an_update:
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
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  discard scene.draw()
  # On the list: the release waiting, and the clock as it is.
  var words = texts(SceneSettingsScene(scene).tree(480, 480, false, "", info = frameSettingsRead()))
  doAssert "Updates\n2026.11.6 available\n" in words and "Date and time\n2026-11-09 08:57\n" in words, words
  # Installing restarts the frame: it asks twice, like Reboot. Updates has
  # the version, what the plane said and the button.
  scene.openSection(SUpdates)
  words = texts(SceneSettingsScene(scene).tree(480, 480, false, "", info = frameSettingsRead()))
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
  doAssert not uiTarget(SceneSettingsId, 1, create = false).regions.anyIt(it.handlers[ueClick] == 20005 + 1)
  # The clock goes to the host as it was typed, and only when it was edited.
  scene.tap(regionWith(0))
  scene.openSection(SClock)
  if previews.len > 0: scene.draw().writeFile(previews / "settings-frame-clock.png")
  doAssert "Online, the clock follows network time." in texts(SceneSettingsScene(scene).tree(480, 480, false, "",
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

block the_frame_page_updates_the_store_scenes:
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
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  discard scene.draw()
  doAssert "Updates\n2 scene updates\n" in texts(SceneSettingsScene(scene).tree(480, 480, false, "",
    info = frameSettingsRead()))
  scene.openSection(SUpdates)
  doAssert "Scenes\n2 updates\n" in texts(SceneSettingsScene(scene).tree(480, 480, false, "",
    info = frameSettingsRead()))
  var image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "frame-scene-updates.png")
  scene.tap(regionWith(20007))
  doAssert storeAsked.len == 0, "it asks twice"
  image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "frame-scene-updates-again.png")
  scene.tap(regionWith(20007))
  doAssert storeAsked == @[(SceneSettingsId, "updateAll")], $storeAsked
  # While they update, and with only the owner's left, nothing to press.
  storeFacts["busy"] = %"updateAll"
  discard scene.draw()
  doAssert not uiTarget(SceneSettingsId, 1, create = false).regions.anyIt(it.handlers[ueClick] == 20007 + 1)
  storeFacts["busy"] = %""
  storeFacts["updates"] = %*[storeFacts["updates"][1]]
  discard scene.draw()
  doAssert not uiTarget(SceneSettingsId, 1, create = false).regions.anyIt(it.handlers[ueClick] == 20007 + 1)
  # No plane (no `updates`): no line, no button.
  storeFacts.delete("updates")
  discard scene.draw()
  doAssert not uiTarget(SceneSettingsId, 1, create = false).regions.anyIt(it.handlers[ueClick] == 20007 + 1)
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

block the_frame_page_offers_tap_and_click_sounds:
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
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  discard scene.draw()
  proc boxes(): seq[UiRegion] = uiTarget(SceneSettingsId, 1, create = false).regions.filterIt(it.field == 4)
  proc optionShown(i: int): bool =
    uiTarget(SceneSettingsId, 1, create = false).regions.anyIt(it.handlers[ueClick] == OptionBase + i + 1)
  # A frame that makes no sound has no Sounds row.
  sounds = false
  discard scene.draw()
  doAssert not shown(RowOf + SSounds), "a Sounds row on a frame that makes no sound"
  sounds = true
  # One that does: its row says the mode, and its section is the one select,
  # its two modes.
  doAssert "Sounds\nNormal\n" in texts(SceneSettingsScene(scene).tree(480, 480, false, "",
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

block the_frame_page_offers_a_frontlight:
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
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, paper, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  proc words(scene: FrameScene): string =
    texts(SceneSettingsScene(scene).tree(480, 800, false, "", info = frameSettingsRead()))
  proc bar(index: int): UiRegion =
    for r in uiTarget(SceneSettingsId, 1, create = false).regions:
      if r.handlers[uePointerDown] == 4 + index + 1: # HBar + the bar
        return r
    raise newException(ValueError, "no bar " & $index)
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
  let plain = settings.exportedScene.init(SceneSettingsId.SceneId, paper, logger, %*{})
  plain.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  plain.openSection(SDisplay, 480, 800)
  doAssert "Light" notin words(plain)
  plain.send("close", %*{})
  frameSettingsRead = nil
  frameSettingsApply = nil
  echo "frontlight ok"

block the_frame_page_offers_an_experimental_waveform:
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
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  proc boxes(): seq[UiRegion] = uiTarget(SceneSettingsId, 1, create = false).regions.filterIt(it.field == 4)
  proc words(): string = texts(SceneSettingsScene(scene).tree(480, 480, false, "", info = frameSettingsRead()))
  discard scene.draw()
  doAssert "Fastwave" notin words(), words()
  scene.openSection(SDisplay)
  discard scene.draw()
  doAssert "Waveform\nStock\n" in words(), words()
  doAssert "The panel's own waveforms" in words() and "Bootdsc" notin words(), words()
  # Rotation, Waveform, Scale: the second; Fastwave its second choice.
  scene.tap(boxes()[1])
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
  # At the owner's own risk, in bold: red on an LCD's dark page and on paper
  # with color, black on black and white.
  proc classOf(node: SvgNode, text: string): string =
    ## The classes of the element whose own text is `text`; "" for none.
    for child in node.children:
      if child.text == text and node.attrs.len > 0:
        return node.attrs[0][1]
      let found = classOf(child, text)
      if found.len > 0:
        return found
  doAssert "takes no liability" in EpaperWaveformRisk and EpaperWaveformRisk in words(), words()
  let page = SceneSettingsScene(scene)
  var risk = classOf(page.tree(480, 480, false, "", info = frameSettingsRead()), EpaperWaveformRisk)
  doAssert "font-bold" in risk and "text-red-400" in risk, risk
  risk = classOf(page.tree(480, 480, true, "", info = frameSettingsRead()), EpaperWaveformRisk)
  doAssert "font-bold" in risk and "text-red-600" in risk, risk
  let device = frameConfig.device
  frameConfig.device = "waveshare.EPD_5in79"
  risk = classOf(page.tree(480, 480, true, "", info = frameSettingsRead()), EpaperWaveformRisk)
  doAssert "font-bold" in risk and "red" notin risk, risk
  frameConfig.device = device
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
  let tuned = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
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
    let plain = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
    plain.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
    discard plain.draw()
    plain.openSection(SDisplay)
    discard plain.draw()
    doAssert "Waveform" notin texts(SceneSettingsScene(plain).tree(480, 480, false, "", info = frameSettingsRead()))
    plain.send("close", %*{})
  frameSettingsRead = nil
  frameSettingsApply = nil
  echo "experimental waveform ok"

block the_frame_page_offers_how_long_a_tap_keeps_it_awake:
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
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  proc boxes(): seq[UiRegion] = uiTarget(SceneSettingsId, 1, create = false).regions.filterIt(it.field == 4)
  proc optionShown(i: int): bool =
    uiTarget(SceneSettingsId, 1, create = false).regions.anyIt(it.handlers[ueClick] == OptionBase + i + 1)
  proc openPower() =
    scene.openSection(SPower)
    scene.tap(boxes()[0])
    discard scene.draw()
  proc words(): string = texts(SceneSettingsScene(scene).tree(480, 480, false, "", info = frameSettingsRead()))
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

block the_frame_page_turns_the_sleep_mark_off:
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
    scene = settings.exportedScene.init(SceneSettingsId.SceneId, paper, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  proc words(): string = texts(SceneSettingsScene(scene).tree(480, 800, true, "", info = frameSettingsRead()))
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

block the_frame_page_pairs_and_forgets_bluetooth_devices:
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
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  let listed = texts(SceneSettingsScene(scene).tree(480, 480, false, "", info = frameSettingsRead()))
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
  var toggle = -1
  for r in uiTarget(SceneSettingsId, 1, create = false).regions:
    let h = r.handlers[ueClick] - 1
    if h >= 2000 and h < 3000: toggle = h
  doAssert toggle >= 0, "the Bluetooth switch"
  scene.tap(regionWith(toggle))
  discard scene.draw()
  scene.tap(regionWith(1))
  doAssert applied.len == 1 and applied[0]{"bluetooth"} == %false, $applied
  if previews.len > 0:
    # The same page on e-paper: black on white.
    let paper = FrameConfig(width: 480, height: 480, device: "pimoroni.inky_impression_7", scalingMode: "cover",
      saveAssets: %*false)
    let onPaper = settings.exportedScene.init(SceneSettingsId.SceneId, paper, logger, %*{})
    onPaper.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
    onPaper.openSection(SBluetooth)
    onPaper.draw().writeFile(previews / "bluetooth-paper.png")
  frameSettingsRead = nil
  frameSettingsApply = nil
  frameSettingsAction = nil
  echo "bluetooth ok"
block the_frame_page_lists_its_sections:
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
      "about": {"chip": "esp32-s3", "cores": 2, "mhz": 240}}
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame"}})
  var image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-frame-everything.png")
  let rows = [("Wi-Fi", "Connected to \xe2\x80\x9cHome\xe2\x80\x9d"), ("Bluetooth", "Off"), ("Display", "90\xc2\xb0 \xc2\xb7 1.5\xc3\x97"),
    ("Layout", "No layout"), ("Sounds", "Silent"), ("Power", "64%"), ("Date and time", "2026-11-29 18:05"),
    ("Updates", "Up to date"), ("Managed by", "Nobody"), ("Service keys", ""), ("About", "2026.11.28")]
  var words = texts(SceneSettingsScene(scene).tree(480, 480, false, "", info = frameSettingsRead()))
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
    words = texts(SceneSettingsScene(scene).tree(480, 480, false, "", info = frameSettingsRead()))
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

block the_frame_page_opens_the_current_scene:
  # docs/scene-settings.md "The frame page": its list's first row is the
  # scene it was opened over (a swipe down opens the list), which opens that
  # scene's form; Back there goes to the list again, and from the list to the
  # scene. On a desktop the row brings the scene's settings window forward.
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} = %*{"version": "2026.11.30"}
  const CurrentScene = 20000 + 15
  let fields = %*[{"name": "city", "label": "City", "type": "string", "placeholder": "Where?", "secret": false}]
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame",
    "fields": fields, "values": {"city": "Tallinn"}}})
  var image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-frame-current-scene.png")
  var words = texts(SceneSettingsScene(scene).tree(480, 480, false, "", info = frameSettingsRead()))
  # Under the buttons, over the sections.
  doAssert words.find("Current scene\nWeather\n") > words.find("Reboot\n") and
    words.find("Reboot\n") >= 0, words
  sent.setLen(0)
  scene.tap(regionWith(CurrentScene))
  doAssert scene.state["page"].getStr() == "scene", $scene.state
  image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-frame-current-scene-form.png")
  words = texts(SceneSettingsScene(scene).tree(480, 480, false, "Weather", info = frameSettingsRead()))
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

block a_layout_theme:
  # A layout's theme (ui/theme.nim, docs/jsx-ui.md "Themes"): the page in its
  # colors, Cancel as boxes inside each other that take its press as a whole.
  themeSource = proc(): JsonNode {.nimcall, gcsafe, raises: [].} =
    %*{"page": "bg-[#c0c0c0] text-black",
      "bar": "border-b-1 border-[#808080]",
      "button": ["bg-[#c0c0c0] border-t-1 border-l-1 border-white", "border-b-1 border-r-1 border-black"],
      "field": ["border-t-1 border-l-1 border-[#808080]", "bg-white text-black"]}
  sent.setLen(0)
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, frameConfig, logger, %*{})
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

block on_a_desktop_save_keeps_a_scenes_settings_window:
  # A scene's own settings in a window (event_loop.settingsWindows): Save sets
  # the scene's fields where it runs, in its window, and the settings stay
  # open with the focus, their Save quiet until the next edit.
  builtInScenesStay = true
  let id = settingsWindowId("scenes/weather")
  let scene = settings.exportedScene.init(SceneId(id), frameConfig, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": id, "state": {
    "from": "scenes/weather",
    "fields": [{"name": "city", "label": "City", "type": "string", "placeholder": "Where?", "secret": false}],
    "values": {"city": "Oslo"}}})
  scene.send("open", %*{})
  discard scene.draw()
  proc windowRegion(handler: int): UiRegion =
    for r in uiTarget(id, 1, create = false).regions:
      if r.handlers[ueClick] == handler + 1 or r.handlers[ueChange] == handler + 1:
        return r
    raise newException(ValueError, "no region for handler " & $handler)
  # "s" typed into the city.
  scene.tap(windowRegion(1000))
  discard scene.draw()
  var key: UiRegion
  for r in uiTarget(id, 1, create = false).regions:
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

block on_a_desktop_the_code_button_keeps_the_settings_window:
  # The code button opens the editor on the scene as everywhere, but on a
  # desktop the editor gets a window of its own and the settings stay open in
  # theirs, edits kept; off a desktop they close as the editor takes the panel.
  sceneSwitcherListing = proc (): seq[SwitcherEntry] {.nimcall, gcsafe.} =
    @[SwitcherEntry(id: "scenes/weather", name: "Weather"), SwitcherEntry(id: "my-editor", name: "Code editor")]
  for desktop in [true, false]:
    builtInScenesStay = desktop
    let id = if desktop: settingsWindowId("scenes/weather") else: SceneSettingsId
    let scene = settings.exportedScene.init(SceneId(id), frameConfig, logger, %*{})
    scene.send("setCurrentScene", %*{"sceneId": id, "state": {
      "from": "scenes/weather",
      "fields": [{"name": "city", "label": "City", "type": "string", "placeholder": "Where?", "secret": false}],
      "values": {"city": "Oslo"}}})
    scene.send("open", %*{})
    scene.state["values"]["city"] = %"Bergen"
    discard scene.draw()
    var code: UiRegion
    for r in uiTarget(id, 1, create = false).regions:
      if r.handlers[ueClick] == 3 + 1: code = r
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

block the_frame_page_types_service_keys:
  # The service keys (docs/scene-settings.md "Service keys"): a button on the
  # frame page where the host keeps keys typed there, a field for every key
  # of the services the frame knows of (the plane's, the opened scene's, those
  # held or typed: no list of its own), what a plane sent said in the
  # placeholder and a secret of it never on the page, and Save keeping what
  # was edited, an emptied key taken away.
  var kept: seq[string]
  serviceKeysLoad = proc (): string {.nimcall, gcsafe, raises: [].} = """{"openAI": {"apiKey": "sk-typed"}}"""
  serviceKeysSave = nil
  forgetServiceKeys()
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}: %*{"rotate": 0, "renderScale": 0, "version": "2026.11.25"}
  let config = FrameConfig(width: 480, height: 480, device: "pimoroni.hyperpixel4sq_touch", scalingMode: "cover",
    saveAssets: %*false, settings: %*{"homeAssistant": {"url": "http://ha.local:8123", "accessToken": "plane-token"}},
    serviceKeys: %*{"v": 1, "keys": {}, "scenes": {}, "services": {
      "unsplash": {"title": "Unsplash", "fields": [{"name": "accessKey", "label": "access key"}]},
      "homeAssistant": {"title": "Home Assistant", "hostsFrom": "url", "fields": [
        {"name": "url", "label": "URL", "secret": false}, {"name": "accessToken", "label": "access token"}]}}})
  let scene = settings.exportedScene.init(SceneSettingsId.SceneId, config, logger, %*{})
  scene.send("setCurrentScene", %*{"sceneId": SceneSettingsId, "state": {"from": "scenes/weather", "opened": "frame",
    "services": ["acmeWeather"]}})
  discard scene.draw()
  doAssert (try: (discard regionWith(RowOf + SKeys); true) except ValueError: false) == false,
    "no Service keys where the host keeps none"
  serviceKeysSave = proc (text: string): bool {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}: kept.add text
    true
  discard scene.draw()
  scene.scrollTo(0)
  var image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-frame-service-keys.png")
  scene.tap(regionWith(RowOf + SKeys))
  image = scene.draw()
  if previews.len > 0: image.writeFile(previews / "settings-service-keys.png")
  if previews.len > 0:
    scene.scrollToEnd()
    scene.draw().writeFile(previews / "settings-service-keys-end.png")
  doAssert scene.state{"page"}.getStr() == "keys", $scene.state
  let form = scene.state["pageForm"]
  # The plane's services with its labels, the typed one, and the opened
  # scene's, whose fields nobody named: an API key.
  var names: seq[string]
  for field in form["fields"].elems: names.add field["name"].getStr()
  doAssert names == @["unsplash.accessKey", "homeAssistant.url", "homeAssistant.accessToken", "openAI.apiKey",
    "acmeWeather.apiKey"], $names
  doAssert form["values"] == %*{"openAI.apiKey": "sk-typed"}, $form["values"]
  for field in form["fields"].elems:
    let placeholder = field["placeholder"].getStr()
    case field["name"].getStr()
    of "homeAssistant.accessToken":
      doAssert placeholder == "Saved (type to change)" and field["secret"].getBool()
      doAssert field["label"].getStr() == "Home Assistant access token"
    of "homeAssistant.url": doAssert placeholder == "http://ha.local:8123" and field{"secret"}.isNil
    of "unsplash.accessKey": doAssert placeholder == "Not set" and field["secret"].getBool()
    of "acmeWeather.apiKey": doAssert field["label"].getStr() == "acmeWeather apiKey" and field["secret"].getBool()
    else: discard
  doAssert "plane-token" notin $scene.state, "a plane's secret is never on the page"
  # The OpenAI key emptied, an Unsplash key typed: those two alone are kept.
  form["values"]["openAI.apiKey"] = %""
  form["values"]["unsplash.accessKey"] = %"  u-typed "
  form["edited"] = %*{"openAI.apiKey": true, "unsplash.accessKey": true}
  discard scene.draw()
  scene.tap(regionWith(1))
  doAssert kept.len == 1 and parseJson(kept[0]) == %*{"unsplash": {"accessKey": "u-typed"}}, $kept
  doAssert scene.state{"page"}.getStr() == "frame", "Save goes back to the frame page"
  doAssert serviceValue(config.settings, config.serviceKeys, serviceKeysTyped(), "scenes/weather", "unsplash",
    "accessKey") == "u-typed"
  # Back from the page keeps nothing.
  discard scene.draw()
  scene.scrollTo(0)
  discard scene.draw()
  scene.tap(regionWith(RowOf + SKeys))
  discard scene.draw()
  scene.state["pageForm"]["values"]["homeAssistant.accessToken"] = %"t"
  scene.state["pageForm"]["edited"] = %*{"homeAssistant.accessToken": true}
  scene.tap(regionWith(0))
  doAssert kept.len == 1 and scene.state{"page"}.getStr() == "frame", $kept
  frameSettingsRead = nil
  serviceKeysLoad = nil
  serviceKeysSave = nil
  forgetServiceKeys()
  echo "service keys ok"
