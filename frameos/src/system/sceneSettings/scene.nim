## The scene's settings, `system/sceneSettings` (docs/scene-settings.md): the
## public fields of the scene it was opened from, as a form to change and
## save. A Home key held opens it (the frame's event map); a swipe down from
## the top of a touch screen opens the frame page (`edgeSwipe {edge: top}`
## emits `sceneSettings {page: "frame"}`), whose first row, "Current scene",
## is this form.
##
## Built into every runtime, as the scene switcher is, and shown like any
## scene. `sceneSettings` (docs/events-contract.json) opens it, and the
## dispatcher (event_loop.nim) hands it `state.from`, the scene's fields and
## their values, read before the switch: an ESP32 holds one scene, and the
## one the panel covers is gone while it shows. Save is a `setCurrentScene`
## back to `from` with the values as its state, which every host applies to
## the scene's public fields when it is back. Cancel, the swipe again and
## the idle timeout dispatch `sceneSettings`, which goes back without them,
## as `sceneSwitcher` (a swipe up from the bottom) does.
##
## Drawn with the JSX layout (ui/layout.nim) from a tree built here in Nim,
## with the layout's fields, the keyboard on the screen and a list that
## scrolls: no QuickJS. On a round panel (frameos/panel_shape.nim) the name,
## Cancel and Save sit in the top arc and the list is as wide as the circle
## lets it be, as the switcher's tiles are (a HyperPixel Round, the Waveshare
## 1.75" AMOLED), and the frame page is laid out the same way. Flash is the budget on an ESP32 (AGENTS.md): one
## handler for everything (numbered), classes appended in place, and no Nim
## checks in this module (every index is guarded by its loop): JSON arrays
## are read through `elems` once their kind is known, since json's `[]` and
## `items` bring their own asserts in with them.

import std/[json, math, options, parseutils, strutils, tables, times]
import pixie
import pixie/fileformats/svg
import frameos/types
import frameos/channels
import frameos/events_gen
import frameos/panel_shape
import frameos/render_scale
import frameos/ui/layout
from frameos/scene_rhythm import builtInRunner, rhythmMarkDue
from frameos/event_loop import settingsOf
import frameos/layout_choice
import frameos/ui/events
import frameos/ui/keyboard
import frameos/frame_settings_hooks
when not defined(frameosEmbedded):
  import frameos/app_settings
import frameos/epaper_waveforms
export frame_settings_hooks
import frameos/frame_service_keys
from frameos/service_keys import isServiceId, isFieldName
import frameos/scene_store_hooks
import frameos/ui/theme
import frameos/ui/tree
import frameos/utils/image
import frameos/utils/qr
import frameos/utils/svg_frames
from frameos/utils/asset_colors import panelShowsColor
import system/builtInUi
from frameos/scene_listing import listEntries, isBuiltInScene, SwitcherEntry

{.push overflowChecks: off, rangeChecks: off, boundChecks: off, fieldChecks: off, stackTrace: off,
  lineTrace: off.}

type
  SceneSettingsScene* = BuiltInUiScene
    ## `paper` and `slow` the panel's.

const
  SettingsNode = 1 ## the ui/events target its form lives in
  IdleSeconds* = 300.0
    ## How long it waits for a touch or a key before it goes back unsaved:
    ## five minutes, as long as an ESP32 that deep-sleeps stays up for it
    ## (fos_scenes.c BUILT_IN_SCENE_AWAKE_MS).
  # What a handler number means: Cancel (Back on the frame page), Save, the
  # gear, then per field (by its index in the page's fields) a field's text,
  # a switch or a select box's pick, and the frame page's buttons.
  HCancel = 0
  HSave = 1
  HGear = 2
  HCode = 3
  HBar = 4 ## + a bar (`Bars`): a finger down, moving or up on it
  HText = 1000
  HToggle = 2000
  HShow = 3000 ## + field: a secret field's eye, what is typed shown or hidden
  HSelect = 13000 ## + field: a select box's pick
  HAction = 20000 ## + one of the buttons below
  AScan = 0
  ARender = 1
  ARestart = 2
  AReboot = 3
  ACheckUpdate = 5
  AInstallUpdate = 6
  AUpdateScenes = 7
  ALinkCloud = 8 ## a FrameOS Cloud link code (the host's `linkCloud`)
  AAdopt = 9 ## an adoption code for a backend (the host's `adopt`)
  ACancelLink = 10 ## either one, while it is pending
  AAddress = 11 ## the cloud's address, to change while its code shows
  AUnlink = 12 ## asks whether to leave the plane that manages the frame
  AUnlinkNow = 13 ## leaves it (the host's `unlink`), on a second tap
  ACancelUnlink = 14 ## back from asking, nothing done
  ABtPair = 18 ## a minute of Bluetooth pairing (the host's `btPair`)
  ABtStop = 19 ## its end, early (`btStop`)
  ACurrentScene = 15 ## the list's first row: the settings of the scene it was opened over
  AAppSettings = 20 ## the settings of the app the frame runs in (frameos/app_settings.nim)
  ABarStep = 21 ## + a bar (`Bars`) twice, a step down, and one more for a step up
  ABtForget = 100 ## + the device's place in the host's `bluetooth.devices`
  ABtConnect = 200 ## + the device's place in the host's `bluetooth.found`: pair with it (`btConnect`)
  ASection = 30 ## + a section (below): its row on the frame page opens it
  # The frame page is a list of sections, a page each (docs/scene-settings.md
  # "The frame page"): their numbers in the state's `section` (-1, or none,
  # for the list) and their titles.
  SWifi = 0
  SBluetooth = 1 ## keyboards and mice (an ESP32's, main/fos_bt.c)
  SDisplay = 2
  SLayout = 3
  SSounds = 4
  SPower = 5
  SClock = 6
  SUpdates = 7
  SPlane = 8
  SKeys = 9 ## a sub-page of its own (openKeysPage), opened from its row
  SAbout = 10
  Sections = ["Wi-Fi", "Bluetooth", "Display", "Layout", "Sounds", "Power", "Date and time", "Updates",
    "Managed by", "Service keys", "About"]
  # The host's `updateState` (fos_ota_check_t): the words are the page's.
  UpdateChecking = 1
  UpdateAvailable = 3
  UpdateInstalling = 5
  UpdateWords = ["", "Checking\xe2\x80\xa6", "Up to date", "", "Could not check", "Installing\xe2\x80\xa6"]
  UpdatingWord = "Updating\xe2\x80\xa6"
  OtherValue = "\1" ## a select box's `other` option; no value of its own is this
  HeadingValue = "\2" ## a group's name in a select box's list: picks nothing
  OfLayout = '\3' ## before the name of a layout's own field, on the Layout section
  # The types the panel cannot edit: what they hold is not text.
  Unedited = ["node", "scene", "image"]
  # The scales offered (frontend/src/utils/renderScale.ts RENDER_SCALE_STEPS).
  Scales = ["0.25", "0.5", "0.75", "1", "1.25", "1.5", "2", "2.5", "3", "4"]
  # Two angle brackets, the code editor's button, 48 units square as the gear is.
  CodePath = "M29.2 33.2 38.4 24 29.2 14.8 32 12l12 12-12 12zM18.8 33.2 9.6 24l9.2-9.2L16 12 4 24l12 12z"
  CodeEditorId = "code-editor"
  CodeEditorName = "Code editor"
  # A circle with an arrow, 48 units square as the gear is (builtInUi.gearPath).
  RefreshPath = "M24 8a16 16 0 1 0 16 16h-5a11 11 0 1 1-11-11v6l10-8.5L24 2Z"
  # A minus and a plus, 48 units square: the brightness's steps.
  MinusPath = "M10 21h28v6H10z"
  PlusPath = "M21 10h6v11h11v6H27v11h-6V27H10v-6h11z"
  # An eye, 48 units square: its white winds against its outline, the pupil in it.
  EyePath = "M2 24Q24 0 46 24Q24 48 2 24ZM7 24Q24 40 41 24Q24 8 7 24ZM24 17a7 7 0 1 1 0 14a7 7 0 1 1 0-14Z"
  # A chevron pointing right, 48 units square: a row that opens a page.
  ChevronPath = "M15 9.5 18.5 6l18 18-18 18-3.5-3.5L29.5 24z"
  PlaneWords = "Link it to manage it from FrameOS Cloud or from your own FrameOS backend."
  # wifiLine's words, by the host's `state`.
  WifiStates = ["connected", "hotspot", "notFound", "auth", "connecting", "unset"]
  WifiBefore = ["Connected to ", "Setup hotspot ", "Can't find ", "Wrong password for ", "Connecting to "]
  WifiAfter = ["", "", "", "?", "\xe2\x80\xa6"]
  KeysNote = "A key typed here stays on this frame and is used instead of the one its control plane " &
    "sends. An address typed here is sent only keys typed here. Empty a field to remove its key."
  # The About card's rows (the host's `about`, docs/scene-settings.md
  # "About"), in the order shown: the fact's key and its name.
  AboutRows = [(cstring"chip", cstring"Chip"), ("board", "Board"), ("system", "System"), ("display", "Display"),
    ("psram", "PSRAM"), ("memory", "Memory"), ("flash", "Flash"), ("storage", "Storage"), ("card", "SD card"),
    ("uptime", "Uptime"), ("mac", "MAC address"), ("hostname", "Host name"), ("frameId", "Frame ID"),
    ("server", "Server"), ("build", "Build")]

var
  # What the last handler did: its number and the text it carried. Read by
  # runEvent once the hit test is done, so the handler holds nothing.
  acted {.threadvar.}: int
  actedText {.threadvar.}: string
  # The brightness bar's: how far along it the finger is (0 to 1), and
  # whether it lifted.
  actedAlong {.threadvar.}: float32
  actedUp {.threadvar.}: bool

proc put(node: JsonNode, key: string, value: JsonNode) {.inline.} =
  ## `node[key] = value` for an object node, without json's assert.
  node.fields[key] = value

proc str(node: JsonNode, key: string): string {.noinline.} =
  ## `node{key}.getStr()`, "" for a node or key that is not there: one call
  ## where the page reads a text, not two and a reference let go (flash).
  node{key}.getStr()

# ------------------------------------------------------------------ values

proc onKeysPage(self: SceneSettingsScene): bool =
  ## The service keys: a page of the frame page's that is a form of its own.
  self.state.str("page") == "keys"

proc form(self: SceneSettingsScene): JsonNode =
  ## What the page's fields live in: the service keys' own, else the scene's.
  result = if self.onKeysPage(): self.state{"pageForm"} else: self.state

proc fieldList(self: SceneSettingsScene): JsonNode =
  result = self.form(){"fields"}
  if result.isNil or result.kind != JArray:
    result = newJArray()

proc objectAt(self: SceneSettingsScene, key: string): JsonNode =
  result = self.state{key}
  if result.isNil or result.kind != JObject:
    result = newJObject()
    self.state.put(key, result)

proc formObject(self: SceneSettingsScene, key: string): JsonNode =
  let form = self.form()
  result = form{key}
  if result.isNil or result.kind != JObject:
    result = newJObject()
    form.put(key, result)

proc valueMap(self: SceneSettingsScene): JsonNode =
  self.formObject("values")

proc arrayOf(node: JsonNode): JsonNode =
  if node.isNil or node.kind != JArray: newJArray() else: node

proc frameInfo(): JsonNode =
  ## What the host says about the frame now; nil when it offers no page.
  if not frameSettingsRead.isNil:
    result = frameSettingsRead()
    if not result.isNil and result.kind != JObject:
      result = nil

proc onFrame(self: SceneSettingsScene): bool =
  self.state.str("page") == "frame"

proc section(self: SceneSettingsScene): int =
  ## The frame page's section showing (SWifi ...), -1 for its list.
  self.state{"section"}.getInt(-1)

proc showName(self: SceneSettingsScene, name: string) =
  ## What a layout around it calls this page.
  self.shownName = name
  if not self.wornLayout.isNil:
    self.wornLayout.shownName = name
    rhythmMarkDue(self.wornLayout)

proc openedOnFrame(self: SceneSettingsScene): bool =
  ## Opened straight on the frame page (`sceneSettings {page: "frame"}`): Back
  ## goes to the scene, not by way of its form.
  self.state.str("opened") == "frame"

proc frameAction(action: string) =
  if not frameSettingsAction.isNil:
    frameSettingsAction(action)

template inApp(): bool =
  ## The frame runs in an app with settings of its own (an Android frame).
  when defined(frameosEmbedded): false else: hasAppSettings()

proc sceneUpdates(asker: string): tuple[listed, movable: int, busy: bool] =
  ## The store scenes on the frame with a newer version, as the scene store's
  ## host has them from the control plane (docs/scene-store.md "What has
  ## updates"): how many, how many the frame may take itself, and whether it
  ## takes them now. `listed` is -1 where nothing is known (no plane, no host).
  result.listed = -1
  let read = sceneStoreRead
  if read.isNil:
    return
  try:
    let
      facts = parseJson(read(asker))
      updates = facts{"updates"}
    result.busy = facts.str("busy") == "updateAll"
    if not updates.isNil and updates.kind == JArray:
      result.listed = updates.len
      for row in updates.elems:
        if not row{"owner"}.getBool():
          inc result.movable
  except CatchableError:
    discard

template uiId(self: SceneSettingsScene): string =
  ## Its UI's target (ui/events.nim): one a scene where built-in scenes stay
  ## open as windows, each instance its own.
  self.id.string

proc ownWindow(self: SceneSettingsScene): bool =
  ## A scene's own settings on a desktop (event_loop.settingsWindows): its
  ## gear brings the frame page's window forward instead of turning its page.
  builtInScenesStay and self.id.string != SceneSettingsId

proc panelWindow(self: SceneSettingsScene): bool =
  ## The frame page's window on a desktop (Control Panel): the scenes'
  ## settings have windows of their own.
  builtInScenesStay and self.id.string == SceneSettingsId

proc showPage(self: SceneSettingsScene, frame: bool, section = -1) =
  ## The scene's form or the frame page (on its list, or on `section`), at
  ## the top and no field with the keyboard. The host hears the frame page
  ## come up (a scan, on a frame that is not on Wi-Fi) and go away (no more
  ## redraws for its news), whichever of its sections shows.
  forgetUiTarget(self.uiId, SettingsNode)
  if self.onFrame() and not frame:
    frameAction("close")
  self.state.put("page", newJString(if frame: "frame" else: "scene"))
  self.state.put("section", newJInt(section))
  self.state.put("confirm", newJInt(-1))
  self.showName(if frame: "Frame settings" else: "Scene settings")
  if frame:
    frameAction("open")

proc openSection(self: SceneSettingsScene, section: int) =
  ## One of the frame page's sections, or its list (-1): at the top, nothing
  ## typed or shown there, nothing asked. What was edited and not saved on
  ## the section left is let go, as Back on any page does.
  forgetUiTarget(self.uiId, SettingsNode)
  # What a page keeps while it shows: every reader takes a missing one for none.
  for key in ["frameValues", "confirm", "unlinking", "address", "shown"]:
    self.state.fields.del(key)
  self.state.put("section", newJInt(section))

proc current(edits, info: JsonNode, name: string): JsonNode =
  ## A frame field's value: as changed on the page, else as the host has it.
  result = edits{name}
  if result.isNil:
    result = if name == "wifiSsid": info{"wifi", "ssid"}
      elif name == "cloudUrl": info{"link", "server"}
      elif name == "bluetooth": info{"bluetooth", "on"}
      else: info{name}

proc text(value: JsonNode): string =
  ## A value as the text a field shows: a string as it is, a whole number
  ## without its ".0", anything else as JSON writes it.
  if value.isNil or value.kind == JNull: ""
  elif value.kind == JString: value.getStr()
  elif value.kind == JFloat and value.getFloat() == float(int(value.getFloat())): $int(value.getFloat())
  else: $value

proc isOn(value: JsonNode): bool =
  if value.isNil: false
  elif value.kind == JBool: value.getBool()
  else: value.text in ["true", "1", "yes", "on"]

proc saved(field, value: JsonNode): JsonNode =
  ## A value as the scene's state holds its field: a number for a number, a
  ## boolean for a switch, else the text (a json field's text the scene
  ## parses). nil when there is no value, or a number field holds no number:
  ## that one is not saved.
  if value.isNil:
    return nil
  let kind = field.str("type")
  let text = value.text.strip()
  var
    whole: int
    number: float
  if kind == "boolean": newJBool(value.isOn)
  elif kind == "integer":
    if text.len > 0 and parseInt(text, whole) == text.len: newJInt(whole) else: nil
  elif kind == "float":
    if text.len > 0 and parseFloat(text, number) == text.len: newJFloat(number) else: nil
  else: newJString(value.text)

# -------------------------------------------------------- the frame page

proc quoted(name: string): string =
  "\xe2\x80\x9c" & name & "\xe2\x80\x9d"

proc wifiLine(wifi: JsonNode): string =
  ## How the frame is doing on Wi-Fi, in words.
  let i = WifiStates.find(wifi.str("state"))
  if i < 0: "Not connected"
  elif i == WifiBefore.len: "Not set up"
  else: WifiBefore[i] & quoted(wifi.str(if i == 1: "hotspot" else: "ssid")) & WifiAfter[i]

proc field(name, label, kind: string): JsonNode =
  result = newJObject()
  result.put("name", newJString(name))
  result.put("label", newJString(label))
  result.put("type", newJString(kind))

proc option(value, label: string): JsonNode =
  result = newJObject()
  result.put("value", newJString(value))
  result.put("label", newJString(label))

const ClickSounds = [("silent", "Silent"), ("normal", "Normal")]
  ## Tap and click sounds, by the names every wire uses (an ESP32's
  ## fos_config.h keeps them as FOS_CLICK_SOUNDS_*): a new mode is one more
  ## entry here and its name on the host.

const AwakeAfterInput = [("0", "Sleep as soon as it can"), ("60", "1 minute"), ("300", "5 minutes"),
                         ("600", "10 minutes"), ("1800", "30 minutes")]
  ## How long a tap keeps a deep-sleeping frame up, in seconds: the web app's
  ## Power choices (PowerSettingsFields.tsx), with the frame's own value
  ## added when it is none of them.

const Bars = [("brightness", "Brightness "), ("frontlight", "Light "), ("frontlightWarmth", "Light color ")]
  ## What the Display page sets with a bar, live and with no Save, by the
  ## host's own names, each only where the host hands its percent over: the
  ## glass's brightness (never under 5 %, so it stays readable), and a
  ## frontlit e-paper's lamp (an ESP32's fos_frontlight.c), its level (0 off)
  ## and the mix of its two strings (0 the cool one alone, 100 the warm one).

proc choiceField(name, label, own, unit: string, choices: openArray[(string, string)]): JsonNode =
  ## A number picked from `choices`, with the frame's own value (`own`, then
  ## `unit`) added when it is none of them.
  result = field(name, label, "integer")
  let options = newJArray()
  var listed = false
  for (value, text) in choices:
    options.elems.add option(value, text)
    if value == own:
      listed = true
  if not listed:
    options.elems.add option(own, own & unit)
  result.put("options", options)

proc scaleLabel(scale: string): string =
  scale & "\xc3\x97"

proc scaleText(scale: float): string =
  ## A scale in quarters as the options spell it: 1, 1.25, 1.5, 2.
  let quarters = int(scale * 4.0 + 0.5)
  result = $(quarters div 4)
  case quarters mod 4
  of 1: result.add ".25"
  of 2: result.add ".5"
  of 3: result.add ".75"
  else: discard

proc frameLayout(self: SceneSettingsScene): FrameScene =
  ## The layout instance the frame wears: the one around this page, or, drawn
  ## in a window beside the scene with the focus, the one around that scene
  ## (on a desktop the one instance goes along with the focus).
  result = self.wornLayout
  if result.isNil and not frameLayoutShown.isNil:
    result = frameLayoutShown()

proc heldLayout*(self: SceneSettingsScene, layouts: seq[LayoutEntry]): string =
  ## What the Layout select holds: the frame's layout whatever has the focus,
  ## the one this page wears while it has it (from the frame's choice and the
  ## scene it was opened from), or `NoLayout` for one not among `layouts`.
  ## Read off the instance it wore, the page in a window beside the focus said
  ## "No layout" (the Windows 98 Control Panel, 2026-11-17).
  let shown = layoutFor(self.state{"layout", "sceneId"}.getStr())
  result = NoLayout
  for i in 0 ..< layouts.len:
    if layouts[i].id == shown:
      result = shown

proc pickedLayout(self: SceneSettingsScene): string =
  ## The layout the Layout section shows: the one picked in its select and not
  ## saved yet, else the one it holds. "" for each scene's own, `NoLayout` for
  ## none.
  let picked = self.state{"frameValues", "layout"}
  if not picked.isNil: picked.getStr()
  elif layoutListing.isNil: NoLayout
  else: self.heldLayout(layoutListing())

proc layoutName(self: SceneSettingsScene): string =
  ## What the Layout row says: the layout the Layout select holds, by name.
  ## "" on a frame with no layouts on it, which has no such row.
  let layouts = if layoutListing.isNil: @[] else: layoutListing()
  if layouts.len > 0:
    let held = self.heldLayout(layouts)
    result = "No layout"
    for i in 0 ..< layouts.len:
      if layouts[i].id == held:
        result = layouts[i].name

proc layoutField(self: SceneSettingsScene, info: JsonNode): JsonNode =
  ## The layout the frame shows its scenes in. nil for a frame with no layouts
  ## on it. Grouped as the store
  ## shelves them (`layoutGroup`: the category, else Multi app layouts or
  ## Single app layouts by kind), the groups by name and each by name, under a
  ## heading each when there is more than one group.
  let layouts = layoutsInOrder(if layoutListing.isNil: @[] else: layoutListing())
  if layouts.len == 0:
    return nil
  result = field("layout", "Layout", "string")
  let options = newJArray()
  if chosenLayout().len > 0:
    options.elems.add option("", "As each scene says")
  options.elems.add option(NoLayout, "No layout")
  let grouped = cmpIgnoreCase(layouts[0].layoutGroup, layouts[^1].layoutGroup) != 0
  for i in 0 ..< layouts.len:
    let group = layouts[i].layoutGroup
    if grouped and (i == 0 or cmpIgnoreCase(group, layouts[i - 1].layoutGroup) != 0):
      let heading = option(HeadingValue, group)
      heading.put("heading", newJBool(true))
      options.elems.add heading
    options.elems.add option(layouts[i].id, layouts[i].name)
  result.put("options", options)
  info.put("layout", newJString(self.heldLayout(layouts)))

proc addLayoutSettings(self: SceneSettingsScene, fields, info: JsonNode) =
  ## The settings of the layout picked, under its select, with what they hold:
  ## the one the frame wears as it runs, another as it would be put on
  ## (types.layoutToWear). Named apart from the frame's own (`OfLayout`), as a
  ## layout may call a field anything.
  let id = self.pickedLayout()
  if id.len == 0 or id == NoLayout:
    return
  var layout = self.frameLayout()
  if layout.isNil or layout.id.string != id:
    layout = if layoutToWear.isNil: nil else: layoutToWear(id)
  if layout.isNil:
    return
  let own = newJObject()
  settingsOf(layout, own)
  let listed = own{"fields"}
  for i in 0 ..< listed.elems.len:
    let field = listed.elems[i]
    if field.str("type") notin Unedited:
      let value = own{"values", field.str("name")}
      if field.str("label").len == 0:
        field.put("label", field{"name"})
      let name = OfLayout & field.str("name")
      field.put("name", newJString(name))
      if not value.isNil:
        info.put(name, value)
      fields.elems.add field

proc frameFields(self: SceneSettingsScene, info: JsonNode, autoScale: string): JsonNode =
  ## The fields of the frame page's section showing, in the shape of a
  ## scene's, from the host's facts: Wi-Fi's network (those in range, the
  ## saved one first when it is not among them, and a name to type) and its
  ## password; Display's rotation and scale; the layout and its settings; the
  ## sounds; the time awake; the clock. None on the list and on the sections that only say
  ## and do. Every scale the control plane offers, on any panel: the page
  ## itself stops following past a layout of 320 px (uiScale), so it can
  ## always set the scale back. While a plane is being connected, that page's
  ## own: the cloud's address, or none.
  result = newJArray()
  let link = info{"link"}
  if not link.isNil and link.kind == JObject:
    if link.str("to") == "cloud":
      result.elems.add field("cloudUrl", "Cloud address", "string")
    return
  let
    section = self.section()
    wifi = info{"wifi"}
  if section == SWifi and not wifi.isNil and wifi.kind == JObject:
    let
      saved = wifi.str("ssid")
      networks = arrayOf(wifi{"networks"})
      network = field("wifiSsid", "Wi-Fi network", "string")
      options = newJArray()
    var listed = saved.len == 0
    for i in 0 ..< networks.elems.len:
      if networks.elems[i].getStr() == saved:
        listed = true
    if not listed:
      options.elems.add newJString(saved)
    for i in 0 ..< networks.elems.len:
      if networks.elems[i].kind == JString:
        options.elems.add networks.elems[i]
    network.put("select", newJBool(true))
    network.put("other", newJString("Other network\xe2\x80\xa6"))
    network.put("otherPlaceholder", newJString("Network name"))
    network.put("placeholder", newJString("Choose a network"))
    network.put("options", options)
    network.put("button", newJInt(AScan))
    result.elems.add network
    let password = field("wifiPassword", "Password", "string")
    password.put("secret", newJBool(true))
    password.put("placeholder", newJString(
      if wifi{"password"}.getBool(): "Saved (type to change)" else: "Password"))
    result.elems.add password
  if section == SBluetooth and not info{"bluetooth"}.isNil:
    # The switch; the devices are the Bluetooth card's (frameList).
    result.elems.add field("bluetooth", "Bluetooth keyboards and mice", "boolean")
  if section == SLayout:
    let layout = self.layoutField(info)
    if not layout.isNil:
      result.elems.add layout
      self.addLayoutSettings(result, info)
  var options: JsonNode
  if section == SDisplay:
    var rotate = field("rotate", "Rotation", "integer")
    options = newJArray()
    for angle in ["0", "90", "180", "270"]:
      options.elems.add option(angle, angle & "\xc2\xb0")
    rotate.put("options", options)
    result.elems.add rotate
    if not info{"autoRotate"}.isNil:
      # Only a frame with an accelerometer (docs/accelerometer.md): the host
      # says so by handing the setting over.
      result.elems.add field("autoRotate", "Auto-rotate", "boolean")
    let waves = info{"epaperWaveforms"}
    if not waves.isNil and waves.kind == JArray and waves.elems.len > 1:
      # Only a panel with an experimental waveform (docs/epaper-waveforms.md):
      # the host hands over the ids it has, the words are the table's.
      var wave = field("epaperWaveform", "Waveform", "string")
      options = newJArray()
      for k in 0 ..< waves.len:
        let id = waves[k].getStr()
        let page = EpaperWaveformPages[epaperWaveformPage(id)]
        if page.id == id:
          options.elems.add option(page.id, page.title)
      wave.put("options", options)
      result.elems.add wave
      # Its options (docs "Options"), text the driver reads: only with an
      # experimental waveform picked, the empty box showing that one's own.
      let picked = epaperWaveformPage(current(self.objectAt("frameValues"), info, "epaperWaveform").getStr())
      if picked > 0:
        var text = field("epaperWaveformOptions", "Waveform options", "text")
        text.put("placeholder", newJString(EpaperWaveformPages[picked].options))
        result.elems.add text
    var scale = field("renderScale", "Scale", "float")
    options = newJArray()
    options.elems.add option("0", "Automatic (" & scaleLabel(autoScale) & ")")
    for step in Scales:
      options.elems.add option(step, scaleLabel(step))
    scale.put("options", options)
    result.elems.add scale
  if section == SSounds and not info{"clickSounds"}.isNil:
    # Only a frame that makes them (a buzzer, a speaker, an LED that follows
    # them): the host says so by handing the mode over.
    var sounds = field("clickSounds", "Tap and click sounds", "string")
    options = newJArray()
    for (value, label) in ClickSounds:
      options.elems.add option(value, label)
    sounds.put("options", options)
    result.elems.add sounds
  if section == SPower and not info{"awakeAfterInputSeconds"}.isNil:
    # Only a frame that deep-sleeps: the host says so by handing it over.
    result.elems.add choiceField("awakeAfterInputSeconds", "Stay awake after a press or tap",
      $info{"awakeAfterInputSeconds"}.getInt(300), " seconds", AwakeAfterInput)
  if section == SPower and not info{"sleepMark"}.isNil:
    # Only a panel the moon is drawn on (an ESP32's draw_sleep_mark).
    result.elems.add field("sleepMark", "Sleep mark", "boolean")
  if section == SClock and not info{"clock"}.isNil:
    # An ESP32's clock, set by hand where no network time reaches it.
    let clock = field("clock", "Date and time", "string")
    clock.put("placeholder", newJString("YYYY-MM-DD HH:MM"))
    result.elems.add clock

proc opener(self: SceneSettingsScene): string =
  self.state.str("from")

proc sceneName(self: SceneSettingsScene): string =
  ## The name of the scene it was opened over, from the host's scene list
  ## (its id without one).
  result = self.opener()
  for entry in listEntries():
    if entry.id == result and entry.name.len > 0:
      return entry.name

var wentBack {.threadvar.}: bool
  ## It went back by itself (Save, Cancel, its timeout), not merely lost the
  ## focus to a window beside it: its "close" ends it (docs/scene-layouts.md
  ## "Windows").

proc codeEditor(): string =
  ## The code editor's scene id where the frame holds it (docs/code-editor.md):
  ## the sample's id, else its name, as a plane may have given a copy another
  ## id. "" without one.
  for entry in listEntries():
    if entry.id == CodeEditorId:
      return CodeEditorId
    if result.len == 0 and entry.name == CodeEditorName:
      result = entry.id

proc codeOf(self: SceneSettingsScene, editor: string): string =
  ## The scene the header's code button opens in the code editor `editor`:
  ## on the frame page's Layout the layout's shown there, on the scene's form
  ## the scene's it was opened from. "" for none: no editor, the rest of the
  ## frame page and the service keys (the frame's, no scene's), a built-in
  ## scene, or the editor itself (open on it already).
  if editor.len == 0 or self.onKeysPage():
    return ""
  if not self.onFrame():
    result = self.opener()
  elif self.section() == SLayout:
    result = self.pickedLayout()
  if result == editor or result == NoLayout or isBuiltInScene(result):
    result = ""

proc leave() =
  ## Back to the scene it was opened from, nothing saved: the dispatcher
  ## knows which.
  wentBack = true
  sendEvent(evSceneSettings, newJObject(), eoScene)

proc goTo(sceneId: string, state: JsonNode, stay = false) =
  ## To `sceneId`, its public fields set to `state`, as a Save goes back.
  ## With `stay` on a desktop it does not go back: the focus goes to that
  ## scene's window and this one stays open beside it, as when a window
  ## beside it is clicked (docs/scene-layouts.md "Windows").
  let payload = newJObject()
  payload.put("sceneId", newJString(sceneId))
  payload.put("state", state)
  wentBack = not (stay and builtInScenesStay)
  sendEvent(evSetCurrentScene, payload, eoScene)

proc collect(fields, values: JsonNode): JsonNode =
  ## The values of `fields` as their owner keeps them (`saved`), by name.
  result = newJObject()
  for i in 0 ..< fields.elems.len:
    let field = fields.elems[i]
    let name = field.str("name")
    let value = field.saved(values{name})
    if not value.isNil:
      result.put(name, value)

proc save(self: SceneSettingsScene) =
  ## Back to the scene, its fields set to the values here. A scene's own
  ## settings window on a desktop stays instead, as an Apply would: the values
  ## go to the scene where it runs, in its window (`setSceneState` aimed at
  ## it), and the window keeps the focus, its Save quiet until the next edit.
  if self.opener().len == 0:
    leave()
    return
  let values = collect(self.fieldList(), self.valueMap())
  if self.ownWindow():
    let payload = newJObject()
    payload.put("state", values)
    sendEvent(some(SceneId(self.opener())), evSetSceneState, payload, eoScene)
    self.formObject("edited").fields.clear()
    sendEvent(evRender, newJObject(), eoScene)
    return
  goTo(self.opener(), values)

proc saveLayout(self: SceneSettingsScene, id: string, fields, changes: JsonNode) =
  ## The Layout section's Save: the layout picked, for every scene, and what
  ## was changed of its settings, kept under its id with what was set there
  ## before and on the layout at once where the frame wears it. The frame's
  ## own to keep: no host setting. What nobody changed here stays the
  ## install's to say.
  let
    own = newJObject()
    before = if fields.elems.len > 1: savedLayoutState(id) else: nil
    worn = self.frameLayout()
    live = not worn.isNil and worn.id.string == id
  var changed = false
  for i in 0 ..< fields.elems.len:
    let field = fields.elems[i].str("name")
    if field[0] == OfLayout:
      let name = field.substr(1)
      var value = changes{field}
      if value.isNil:
        value = before{name}
      else:
        changed = true
        if live:
          worn.state.put(name, value)
      if not value.isNil:
        own.put(name, value)
  if changed:
    saveLayoutState(id, own)
    if live:
      rhythmMarkDue(worn)
  if not changes{"layout"}.isNil:
    chooseLayout(id)

proc saveFrame(self: SceneSettingsScene, fields: JsonNode) =
  ## The frame page's Save: what was edited there to the host, which applies
  ## what differs from what it has (Wi-Fi joins in the background, the scale
  ## is drawn at once, a rotation restarts the frame) and takes a password
  ## alone for the saved network. The page stays up so what it did shows.
  let
    changes = collect(fields, self.objectAt("frameValues"))
    layout = self.pickedLayout()
  self.state.put("frameValues", newJObject())
  self.state.put("address", newJBool(false))
  # A new rotation restarts the frame (the canvas is sized when it starts:
  # fos_frame_settings.c, frame_settings_linux.nim), and the page says so
  # until then: a reTerminal Sticky going blank for ten seconds after Save
  # looked like a crash (2026-11-22).
  let rotate = changes{"rotate"}
  let before = frameInfo()
  var waveform = false
  for name in ["epaperWaveform", "epaperWaveformOptions"]:
    let wave = changes{name}
    if not before.isNil and not wave.isNil and wave.getStr() != before.str(name):
      waveform = true
  if not before.isNil and not rotate.isNil and rotate.getInt(-1) != before{"rotate"}.getInt(-1):
    self.state.put("restarting", newJBool(true))
  elif waveform:
    # A new waveform too, or new options for it: the panel's driver takes
    # them as the frame starts.
    self.state.put("restarting", newJString("waveform"))
  if changes.len > 0:
    forgetUiTarget(self.uiId, SettingsNode)
    if fields.elems[0].str("name") == "layout":
      self.saveLayout(layout, fields, changes)
    elif not frameSettingsApply.isNil:
      frameSettingsApply(changes)

proc keyFields(self: SceneSettingsScene): seq[tuple[service, name, label: string, secret: bool]] =
  ## The service keys the page offers (docs/service-keys.md "Typing a key on
  ## the frame"), with no list of services of its own: those the plane named
  ## (`serviceKeys.services`, with their labels), those the scene it was
  ## opened from uses (`services`), those the frame holds and those typed
  ## here. A service's fields are the plane's, else the names it holds, else
  ## an `apiKey`; its address (`hostsFrom`, else `url`) is no secret.
  let
    config = self.frameConfig
    planeSpecs = if config.serviceKeys.isNil: nil else: config.serviceKeys{"services"}
    typed = serviceKeysTyped()
  var ids: seq[string]
  for source in [planeSpecs, config.settings, typed]:
    if not source.isNil and source.kind == JObject:
      for id in source.keys:
        if isServiceId(id) and id notin ids: ids.add id
  for id in arrayOf(self.state{"services"}).elems:
    if isServiceId(id.getStr()) and id.getStr() notin ids: ids.add id.getStr()
  for id in ids:
    let spec = if planeSpecs.isNil: nil else: planeSpecs{id}
    let title = if spec.isNil: id else: spec{"title"}.getStr(id)
    let address = if spec.isNil: "url" else: spec{"hostsFrom"}.getStr("url")
    var names: seq[string]
    let listed = if spec.isNil: nil else: spec{"fields"}
    if not listed.isNil and listed.kind == JArray:
      for f in listed.elems:
        result.add (id, f{"name"}.getStr(), title & " " & f{"label"}.getStr(f{"name"}.getStr()),
          f{"secret"}.getBool(true))
      continue
    for source in [config.settings{id}, typed{id}]:
      if not source.isNil and source.kind == JObject:
        for name in source.keys:
          if isFieldName(name) and name notin names: names.add name
    if names.len == 0: names.add "apiKey"
    for name in names:
      result.add (id, name, title & " " & name, name != address)

proc openKeysPage(self: SceneSettingsScene) =
  ## The service keys (docs/scene-settings.md "Service keys"): one field
  ## each, holding what was typed on the frame, a secret behind its eye. What
  ## a plane sent is said in the field's placeholder, a secret's never shown.
  let
    form = newJObject()
    fields = newJArray()
    values = newJObject()
    typed = serviceKeysTyped()
    sent = self.frameConfig.settings
  for k in self.keyFields():
    let
      key = k.service & "." & k.name
      f = field(key, k.label, "string")
      given = sent{k.service, k.name}.getStr()
      own = typed{k.service, k.name}
    if k.secret:
      f.put("secret", newJBool(true))
    f.put("placeholder", newJString(if given.len == 0: "Not set"
      elif k.secret: "Saved (type to change)" else: given))
    if not own.isNil:
      values.put(key, own)
    fields.elems.add f
  form.put("fields", fields)
  form.put("values", values)
  self.state.put("pageForm", form)
  forgetUiTarget(self.uiId, SettingsNode)
  frameAction("close")
  self.state.put("page", newJString("keys"))
  self.showName("Service keys")

proc saveKeysPage(self: SceneSettingsScene) =
  ## The keys edited here, kept by the host (frame_service_keys.nim): an
  ## emptied one goes. The log says which, never a value.
  let edited = self.formObject("edited")
  var names = ""
  for f in self.fieldList().elems:
    let key = f.str("name")
    let dot = key.find('.')
    if dot > 0 and not edited{key}.isNil:
      typeServiceKey(key[0 ..< dot], key[dot + 1 .. ^1], self.valueMap().str(key).strip())
      if names.len > 0: names.add ", "
      names.add key
  if names.len > 0 and keepServiceKeys():
    self.logger.log(%*{"event": "settings:frame:keys", "keys": names})
  self.showPage(true)

proc setBar(bar, pct: int, live: bool) =
  ## What a bar of the Display page sets (`Bars`) to the host, in percent:
  ## `live` while a finger drags it (set, not saved), else saved too.
  let changes = newJObject()
  changes.put(Bars[bar][0], newJInt(max(if bar == 0: 5 else: 0, min(100, pct))))
  if live: changes.put("live", newJBool(true))
  if not frameSettingsApply.isNil:
    frameSettingsApply(changes)

proc press(self: SceneSettingsScene, action: int) =
  ## One of the frame page's buttons. Restart and Reboot ask twice: the
  ## first tap turns the button into "Tap again", the second sends the
  ## device command (docs/events-contract.json, origin `panel`), which the
  ## host runs as it runs a schedule's.
  var asking = -1
  if action == AScan:
    frameAction("scan")
  elif action == ACheckUpdate:
    frameAction("checkUpdate")
  elif action >= ALinkCloud and action <= ACancelLink:
    # The host's own words for them, in the order of the numbers.
    self.state.put("address", newJBool(false))
    frameAction(["linkCloud", "adopt", "cancelLink"][action - ALinkCloud])
  elif action == AAddress:
    self.state.put("address", newJBool(true))
  elif action == AUnlink or action == ACancelUnlink:
    self.state.put("unlinking", newJBool(action == AUnlink))
  elif action == ACurrentScene:
    if self.panelWindow():
      # On a desktop the scene's settings are a window of their own
      # (event_loop.settingsWindows): it comes forward beside this one.
      sendEvent(evSceneSettings, %*{"page": "scene"}, eoScene)
    else:
      # Back there is this list, however the panel was opened.
      self.state.put("opened", newJString("frame"))
      self.showPage(false)
  elif action == ASection + SKeys:
    self.openKeysPage()
  elif action >= ASection and action < ASection + Sections.len:
    self.openSection(action - ASection)
  elif action >= ABarStep and action < ABarStep + 2 * Bars.len:
    # 10 % steps, 5 from 10 % down, saved at each.
    let
      bar = (action - ABarStep) div 2
      up = (action - ABarStep) mod 2
      pct = frameInfo(){Bars[bar][0]}.getInt(100)
      step = if pct + up <= 10: 5 else: 10
    setBar(bar, (if up == 1: pct + step else: pct - 1) div step * step, false)
  elif action == ARender:
    sendEvent(evRender, newJObject(), eoPanel)
  elif inApp() and action == AAppSettings:
    when not defined(frameosEmbedded):
      discard openAppSettings()
  elif action == ABtPair:
    frameAction("btPair")
  elif action == ABtStop:
    frameAction("btStop")
  elif action >= ABtConnect and action < ABtConnect + 100:
    # The device where the page listed it when the tap came.
    let found = arrayOf(frameInfo(){"bluetooth", "found"})
    let index = action - ABtConnect
    if index < found.elems.len:
      frameAction("btConnect " & found.elems[index].str("address"))
  elif self.state{"confirm"}.getInt(-1) == action:
    if action >= ABtForget:
      # The device where the page listed it when the second tap came.
      let devices = arrayOf(frameInfo(){"bluetooth", "devices"})
      let index = action - ABtForget
      if index < devices.elems.len:
        frameAction("btForget " & devices.elems[index].str("address"))
    elif action == AInstallUpdate:
      frameAction("installUpdate")
    elif action == AUnlinkNow:
      self.state.put("unlinking", newJBool(false))
      frameAction("unlink")
    elif action == AUpdateScenes:
      if not sceneStoreAction.isNil:
        sceneStoreAction(self.uiId, "updateAll", "{}")
    else:
      sendEvent(if action == ARestart: evRestart else: evReboot, newJObject(), eoPanel)
  else:
    asking = action
  self.state.put("confirm", newJInt(asking))

proc stepBack(self: SceneSettingsScene, info: JsonNode): bool =
  ## Back, one step (its button, a key with the role `back`, the frame's
  ## back): from the service keys to the frame page's list, from asking to unlink
  ## or from connecting a plane (the link ends) to their section, from a
  ## section to the list, from the list to the scene's form, and from the form,
  ## or the list opened on its own, to the scene, nothing saved (true). The
  ## form reached from a list opened on its own (its "Current scene" row, a
  ## swipe down) goes back to that list.
  let frame = self.onFrame() and not info.isNil
  if self.onKeysPage(): self.showPage(true)
  elif frame and self.state{"unlinking"}.getBool(): self.state.put("unlinking", newJBool(false))
  elif frame and not info{"link"}.isNil:
    self.state.put("frameValues", newJObject())
    self.press(ACancelLink)
  elif frame and self.section() >= 0: self.openSection(-1)
  elif frame and not self.openedOnFrame(): self.showPage(false)
  elif not self.onFrame() and self.openedOnFrame() and not frameInfo().isNil: self.showPage(true)
  else:
    leave()
    return true

proc acting(self: SceneSettingsScene) =
  ## What the last handler did, to the values of the page showing.
  let
    frame = self.onFrame()
    info = if frame: frameInfo() else: nil
    handler = acted
  acted = -1
  if frame and info.isNil:
    # Turned off while it showed: the scene's form, the frame's values gone.
    self.showPage(false)
    return
  let
    fields = if frame: self.frameFields(info, "") else: self.fieldList()
    values = if frame: self.objectAt("frameValues") else: self.valueMap()
  if handler < HAction:
    self.state.put("confirm", newJInt(-1))
  if handler == HCancel:
    discard self.stepBack(info)
  elif handler == HSave:
    if self.onKeysPage(): self.saveKeysPage()
    elif frame: self.saveFrame(fields)
    else: self.save()
  elif handler == HCode:
    # The scene's code (on Layout the layout's) in the code editor, which
    # opens on it (its public field `open`, set as a Save sets the scene's).
    # On a desktop the editor opens in a window of its own and these settings
    # stay open in theirs.
    let editor = codeEditor()
    let code = self.codeOf(editor)
    if code.len > 0:
      let state = newJObject()
      state.put("open", newJString(code))
      goTo(editor, state, stay = true)
  elif handler == HGear:
    if self.ownWindow():
      # The frame page has a window of its own: it comes forward.
      sendEvent(evSceneSettings, %*{"page": "frame"}, eoScene)
    else:
      self.showPage(true)
  elif handler >= HBar and handler < HBar + Bars.len:
    # Set as the finger moves, so the glass shows it; saved when it lifts.
    setBar(handler - HBar, int(actedAlong * 20 + 0.5) * 5, not actedUp)
  elif handler >= HAction:
    self.press(handler - HAction)
  elif handler >= HShow and handler < HSelect:
    # A secret field's eye: what is typed in it shown, or hidden again.
    let index = handler - HShow
    if index < fields.elems.len:
      let name = fields.elems[index].str("name")
      self.state.put("shown", newJString(if self.state.str("shown") == name: "" else: name))
  elif handler >= HSelect:
    let index = handler - HSelect
    if index < fields.elems.len and actedText != HeadingValue:
      let
        field = fields.elems[index]
        other = actedText == OtherValue
      if frame and field.str("name") == "layout" and actedText != self.pickedLayout():
        # Another layout, whose settings show from now on: what was changed of
        # the last one's goes with them.
        values.fields.clear()
      values.put(field.str("name"), newJString(if other: "" else: actedText))
      if not frame:
        self.formObject("edited").put(field.str("name"), newJBool(true))
      # Beside the values, on a field that has an `other`: the frame page's,
      # whose names it knows, never a scene's, which could be called anything.
      if field.str("other").len > 0:
        values.put("typing", newJBool(other))
  else:
    let
      index = if handler >= HToggle: handler - HToggle else: handler - HText
    if index >= 0 and index < fields.elems.len:
      let field = fields.elems[index]
      let name = field.str("name")
      if handler >= HToggle:
        # From what it shows: on the frame page, the host's until edited.
        let shown = if frame: current(values, info, name) else: values{name}
        values.put(name, newJBool(not shown.isOn))
      else:
        values.put(name, newJString(actedText))
      if not frame:
        self.formObject("edited").put(name, newJBool(true))
  self.touch()

proc onHandler(handler: int, name: string, event: JsonNode, hit: UiHit) {.raises: [].} =
  ## The form's one handler, run by the hit test (ui/events.nim): what it
  ## was and a field's text, for `acting` once the hit test is done.
  acted = handler
  actedText = event.str("value")
  actedAlong = if hit[2] > 0: hit[0] / hit[2] else: 0
  actedUp = name == "pointerUp"

# --------------------------------------------------------------- the picture
#
# As in the scene switcher: class names appended in place, one call each, and
# a class that depends on something in a branch of its own. `move` hands a
# string on: Nim 2.2.4 passes a plain one to a sink without clearing it, and
# the next assignment would free what the node holds.

proc on(node: sink SvgNode, attr: string, handler: int): SvgNode =
  node.attrs.add((attr, $handler))
  node

type Look = object
  paper: bool
  size, pad, gap, line: int

proc button(look: Look, label: string, handler: int, primary: bool): SvgNode =
  var c = "shrink-0 flex items-center rounded-full font-bold"
  c.px("h", look.line * 4 div 5)
  c.px("px", look.size)
  if look.paper: c.add " border-2 border-black"
  elif primary: c.add " bg-sky-600 active:bg-sky-500"
  else: c.add " bg-zinc-800 active:bg-zinc-600"
  el("div", move c, SvgNode(text: label)).role(if primary: "primary" else: "button").on("on-click", handler)

proc icon(look: Look, path: string, side = 0): SvgNode =
  # The hole winds against the teeth: the default fill rule cuts it out.
  let path = SvgNode(tag: "path", attrs: @[("d", path), ("fill", "currentColor")])
  let side = if side > 0: side else: look.size * 6 div 5
  var i = ""
  i.px("w", side)
  i.px("h", side)
  result = el("svg", move i, path)
  result.attrs.add(("viewBox", "0 0 48 48"))

proc iconButton(look: Look, lit: bool, path: string, handler: int, wide = false): SvgNode =
  ## A round button with a picture on it; `wide`, the header's: half as wide
  ## again as it is tall, its picture larger, easy to hit with a thumb.
  var c = "shrink-0 flex items-center justify-center rounded-full"
  c.px("h", look.line * 4 div 5)
  c.px("w", if wide: look.line * 6 div 5 else: look.line * 4 div 5)
  if look.paper: c.add(if lit: " bg-black text-white" else: " border-2 border-black")
  elif lit: c.add " bg-sky-600 active:bg-sky-500"
  else: c.add " bg-zinc-800 active:bg-zinc-600"
  el("div", move c, look.icon(path, if wide: look.size * 3 div 2 else: 0)).role(
    if lit: "selected" else: "button").on("on-click", handler)

proc gear(look: Look, named: bool): SvgNode =
  ## The gear that opens the frame page, with its name beside it where the header has the room.
  if not named:
    return look.iconButton(false, gearPath(), HGear, wide = true)
  var c = "shrink-0 flex items-center rounded-full font-bold"
  c.px("h", look.line * 4 div 5)
  c.px("px", look.size)
  c.px("gap", look.size div 2)
  if look.paper: c.add " border-2 border-black"
  else: c.add " bg-zinc-800 active:bg-zinc-600"
  result = el("div", move c, look.icon(gearPath(), look.size * 3 div 2)).on("on-click", HGear)
  result.children.add el("span", "whitespace-nowrap", SvgNode(text: "Frame settings"))
  result = result.role("button")

proc fieldBox(look: Look): string =
  result = "w-full rounded-lg"
  result.px("px", look.size * 2 div 3)
  if look.paper: result.add " border-2 border-black"
  else: result.add " bg-zinc-800 focus:bg-zinc-700 placeholder:text-zinc-500"

proc optionRow(look: Look, value, label: string, picked: bool): SvgNode =
  ## One option of a select box's list, the one it holds lit.
  var c = "rounded-lg"
  if picked: c.add(if look.paper: " bg-black text-white" else: " bg-sky-600")
  elif not look.paper: c.add " active:bg-zinc-600"
  result = el("option", move c, SvgNode(text: label)).role(if picked: "picked" else: "option")
  result.attrs.add(("value", value))

proc headingRow(look: Look, label: string): SvgNode =
  ## A group's name in a select box's list, over its options: picks nothing.
  var c = if look.paper: "font-bold" else: "text-zinc-400"
  c.px("text", look.size * 4 div 5)
  result = el("option", move c, SvgNode(text: label)).role("muted")
  result.attrs.add(("value", HeadingValue))

proc selectBox(look: Look, field: JsonNode, options: JsonNode, held: string, index: int): SvgNode =
  ## A select box: its options, strings or {value, label}, in a list that
  ## opens over the panel (ui/layout.nim), and its `other` last.
  var c = fieldBox(look)
  c.px("h", look.line)
  result = el("select", move c)
  result.attrs.add(("value", held))
  result.attrs.add(("placeholder", field.str("placeholder")))
  discard result.on("on-change", HSelect + index)
  for j in 0 ..< options.elems.len:
    let option = options.elems[j]
    let name = if option.kind == JObject: option{"value"}.text else: option.text
    let label = option.str("label")
    if option{"heading"}.getBool():
      result.children.add look.headingRow(label)
    else:
      result.children.add look.optionRow(name, if label.len > 0: label else: name, name == held)
  let other = field.str("other")
  if other.len > 0:
    result.children.add look.optionRow(OtherValue, other, held == OtherValue)
  result = result.role("field")

proc row(look: Look, field: JsonNode, value: JsonNode, index: int, typing = false, shown = false): SvgNode =
  ## One field: its label and what changes it. `typing`: its select box's
  ## `other` option is picked, and its own value is typed under it. `shown`:
  ## a secret field's text in the clear (its eye, beside it, is lit).
  let
    kind = field.str("type")
    options = field{"options"}
  var label = field.str("label")
  if label.len == 0:
    label = field.str("name")
  var c = "flex flex-col"
  c.px("gap", look.gap div 3)
  result = el("div", move c)
  if kind == "boolean":
    # A switch, the label beside it: the whole row toggles.
    c = "flex items-center justify-between"
    c.px("h", look.line)
    result.attrs[0][1] = move c
    discard result.on("on-click", HToggle + index)
    result.children.add el("span", "", SvgNode(text: label))
    let lit = value.isOn
    c = "shrink-0 flex rounded-full p-[3px]"
    c.px("w", look.line * 6 div 5)
    c.px("h", look.line * 2 div 3)
    if lit: c.add " justify-end"
    if look.paper: c.add " border-2 border-black"
    elif lit: c.add " bg-sky-500"
    else: c.add " bg-zinc-700"
    var k = "h-full aspect-square rounded-full"
    k.add(if look.paper and lit: " bg-black" elif look.paper: " border-2 border-black" else: " bg-white")
    result.children.add el("div", move c, el("div", move k).role(if lit: "knobOn" else: "knob")).role(
      if lit: "switchOn" else: "switch")
    return
  c = "text-zinc-400"
  if look.paper: c = ""
  c.px("text", look.size * 4 div 5)
  result.children.add el("span", move c, SvgNode(text: label)).role("muted")
  let choices = arrayOf(options)
  if field{"select"}.getBool() or choices.elems.len > 0:
    let box = look.selectBox(field, choices, if typing: OtherValue else: value.text, index)
    let action = field{"button"}.getInt(-1)
    if action < 0:
      result.children.add box
    else:
      # A button on the select box's line: scan for networks.
      let boxLine = el("div", "flex items-center gap-2", el("div", "flex-1 min-w-0", box))
      boxLine.children.add look.iconButton(false, RefreshPath, HAction + action)
      result.children.add boxLine
    if not typing:
      return
  # Text to type: a line, or lines for text and JSON.
  let lines = kind in ["text", "json"]
  c = fieldBox(look)
  if lines:
    c.px("h", look.line * 5 div 2)
    c.px("py", look.size div 3)
  else:
    c.px("h", look.line)
  let input = el(if lines: "textarea" else: "input", move c)
  input.attrs.add(("value", value.text))
  input.attrs.add(("placeholder", field.str(if typing: "otherPlaceholder" else: "placeholder")))
  let secret = field{"secret"}.getBool()
  if secret and not shown: input.attrs.add(("type", "password"))
  elif kind in ["integer", "float"]: input.attrs.add(("type", "number"))
  let box = input.on("on-change", HText + index).role("field")
  if secret and not lines:
    # A password typed blind on a frame's keyboard is easy to get wrong: an
    # eye on its line shows it, and hides it again.
    let line = el("div", "flex items-center gap-2", el("div", "flex-1 min-w-0", box))
    line.children.add look.iconButton(shown, EyePath, HShow + index)
    result.children.add line
  else:
    result.children.add box

proc fieldList(self: SceneSettingsScene, look: Look, padX, padY: int): SvgNode =
  ## The fields, one under the other, or a line that says there are none.
  var c = "flex flex-col"
  c.px("px", padX)
  c.px("py", padY)
  c.px("gap", look.gap)
  result = el("div", move c)
  let
    fields = self.fieldList()
    values = self.valueMap()
  for i in 0 ..< fields.elems.len:
    let field = fields.elems[i]
    if field.kind == JObject and field.str("type") notin Unedited:
      let name = field.str("name")
      result.children.add look.row(field, values{name}, i, shown = self.state.str("shown") == name)
  if result.children.len == 0:
    c = "text-center"
    if not look.paper: c.add " text-zinc-400"
    result.children.add el("div", move c,
      SvgNode(text: if self.opener().len == 0: "No scene is showing." else: "This scene has no settings.")).role("muted")

proc grey(look: Look): string =
  ## Grey text (plain on e-paper).
  if look.paper: "" else: "text-zinc-400"

proc pressButton(look: Look, label: string, action: int, asking = -1): SvgNode =
  ## One of the frame page's buttons; "Tap again" in red while it asks for
  ## the second tap (`asking` is it).
  result = look.button(if asking == action: "Tap again" else: label, HAction + action, false)
  if asking == action:
    result.attrs[0][1].add(if look.paper: " bg-black text-white" else: " bg-red-600 active:bg-red-500")

proc note(list: SvgNode, look: Look, text: string) =
  ## A smaller grey line under what it is about; none for no text.
  if text.len == 0:
    return
  var c = look.grey
  c.px("text", look.size * 3 div 4)
  list.children.add el("div", move c, SvgNode(text: text)).role("muted")

proc warning(list: SvgNode, look: Look, text: string, color: bool) =
  ## A line nobody is to miss: bold, and red where the panel has it.
  var c = "font-bold"
  if not look.paper: c.add " text-red-400"
  elif color: c.add " text-red-600"
  list.children.add el("div", move c, SvgNode(text: text))

proc waveformNote(id: string): string =
  ## Under the Waveform field: what the picked one does, its warning and
  ## whose work it is (docs/epaper-waveforms.md: the credit shows whenever it
  ## is picked; the generator writes them as one), and that a new one
  ## restarts the frame.
  EpaperWaveformPages[epaperWaveformPage(id)].note & " A new waveform restarts the frame."

proc pageList(self: SceneSettingsScene, look: Look, padX, padY: int): SvgNode =
  ## The fields of the page showing, and on the service keys what they do.
  result = self.fieldList(look, padX, padY)
  if self.onKeysPage():
    result.note(look, KeysNote)

proc offers(actions: seq[JsonNode], action: string): bool =
  ## Whether the host lists `action` among what the page may do.
  for a in actions:
    if a.getStr() == action:
      return true

var
  linkQr {.threadvar.}: Image ## the QR code of the link under way, while one is ...
  linkQrText {.threadvar.}: string ## ... and what it says

const LinkHints = [
  "Open the page above and enter the code.",
  "Scan the QR code, or open the page above and enter the code.",
  "In your FrameOS backend, Adopt frame with the address and code above.",
  "In your FrameOS backend, Adopt frame with the address and code above, or paste what the QR code says."]
  ## What to do, by plane (cloud, backend) and whether a QR code shows.

const
  UnlinkWords = "The frame keeps its scenes and its Wi-Fi, and stops taking scenes, settings and " &
    "commands from it. To manage it again, link it again from this page."
  LinkFailed = ["reach", "address", "refused", "lapsed", "enroll"]
    ## Why a cloud link stopped, by the host's word for it (`link.failed`).
  LinkFailedWords = [
    "No FrameOS Cloud answered there. Check the address and try again.",
    "This address cannot be used. Change it below.",
    "It did not take the code. Try again.",
    "Nobody entered the code in time. Try again.",
    "The code was approved, but the frame could not join. Try again."]

proc linkPage(look: Look, link: JsonNode, width, height: int, color: bool, address: SvgNode): SvgNode =
  ## A control plane being connected (docs/scene-settings.md "Connecting the
  ## frame"): the same page for the cloud and a backend, a QR code of what
  ## the person has to share beside its code, where it goes and Cancel. The
  ## host draws neither code anywhere else and keeps no picture while one
  ## shows. The QR code is black on white, as a camera reads it best, on
  ## every panel, and left out where there is no room for one that scans.
  ## The cloud's `address` field (where it asked) when the link stopped, or
  ## when Change address beside its code asked for it; a link that stopped
  ## stays up saying why, with Try again.
  let
    backend = link.str("to") == "backend"
    code = link.str("code")
    side = min(height * 45 div 100, width * 2 div 5)
    text = link.str("qr")
    failed = link.str("failed")
  if code.len == 0 or side < 96 or text.len == 0:
    linkQr = nil
  elif linkQr.isNil or linkQrText != text or linkQr.width != side:
    # What the host hands over always fits a code (192 bytes at most).
    linkQrText = text
    linkQr = qrImage(qrEncode(text), side, padding = 2)
  var c = "flex items-center"
  c.px("p", look.pad)
  c.px("gap", look.gap)
  result = el("div", move c)
  if not linkQr.isNil:
    var q = "shrink-0"
    q.px("w", side)
    q.px("h", side)
    let picture = el("img", move q)
    picture.image = linkQr
    result.children.add picture
  c = "flex-1 min-w-0 flex flex-col"
  c.px("gap", look.gap div 2)
  let words = el("div", move c,
    el("div", "font-bold", SvgNode(text: if backend: "Your FrameOS backend" else: "FrameOS Cloud")))
  result.children.add words
  if failed.len > 0:
    words.children.add el("div", "", SvgNode(text: LinkFailedWords[max(LinkFailed.find(failed), 0)]))
    words.note(look, link.str("detail"))
  elif code.len == 0:
    # Asked for, and not answered yet; or approved, and enrolling.
    words.note(look, "Waiting for FrameOS Cloud\xe2\x80\xa6")
  else:
    # The code as large as the page lets it be, in the panel's accent where it
    # shows colors (red is an ink of every color e-paper).
    var k = "font-bold"
    k.px("text", look.size * 2)
    if color: k.add(if look.paper: " text-red-600" else: " text-sky-400")
    words.children.add el("div", move k, SvgNode(text: code))
    words.children.add el("div", look.grey, SvgNode(text: link.str("where"))).role("muted")
    words.note(look, LinkHints[ord(backend) * 2 + ord(not linkQr.isNil)])
  if not address.isNil:
    words.children.add address
  let row = el("div", "flex flex-wrap gap-2")
  if failed.len > 0:
    row.children.add look.pressButton("Try again", ALinkCloud)
  row.children.add look.pressButton("Cancel", ACancelLink)
  if code.len > 0 and not backend and address.isNil:
    row.children.add look.pressButton("Change address", AAddress)
  words.children.add row

proc cardClass(look: Look): string =
  if look.paper: "flex flex-col gap-1 p-3 rounded-lg border-2 border-black"
  else: "flex flex-col gap-1 p-3 rounded-lg bg-zinc-900"

proc line(card: SvgNode, look: Look, label, text: string) =
  ## A card's row: the text beside its name where the two fit side by side,
  ## under it where they do not (a small or round panel), wrapped there rather
  ## than cut; none for no text.
  if text.len > 0:
    let row = el("div", "flex flex-wrap gap-x-3", el("span", look.grey, SvgNode(text: label)).role("muted"))
    row.children.add el("span", "ml-auto text-right", SvgNode(text: text))
    card.children.add row

proc addBytes(s: var string, n: BiggestInt) =
  ## 512 KB, 7.6 MB, 29 GB: a tenth under ten of a unit, in 1024s.
  var
    unit = 0
    base = 1'i64
  while unit < 4 and n >= base * 1024:
    base = base * 1024
    inc unit
  let tenths = (n * 10 + base div 2) div base
  if unit > 0 and tenths < 100:
    s.addInt(tenths div 10)
    if tenths mod 10 != 0:
      s.add '.'
      s.add char(ord('0') + int(tenths mod 10))
  else:
    s.addInt((tenths + 5) div 10)
  s.add ' '
  if unit > 0:
    s.add "KMGT"[unit - 1]
  s.add 'B'

proc addAbout(s: var string, self: SceneSettingsScene, about: JsonNode, key: string) =
  ## One About row's words from the host's facts; none leaves the row out.
  const Dot = " \xc2\xb7 "
  let value = about{key}
  if key == "chip":
    # The processor: an ESP32's target ("esp32-s3"), a Linux kernel's
    # machine (uname) after its SoC where the device tree names one, its
    # cores and its clock.
    let chip = value.getStr()
    when defined(frameosEmbedded):
      s.add chip.toUpperAscii()
    else:
      let soc = about{"soc"}.getStr()
      if soc.len > 0:
        s.add soc.toUpperAscii()
        s.add Dot
      s.add(if chip in ["aarch64", "arm64"]: "ARM 64-bit" elif chip == "armv7l": "ARMv7 32-bit"
        elif chip == "armv6l": "ARMv6 32-bit" elif chip == "x86_64": "x86-64" elif chip == "wasm": "WebAssembly"
        else: chip.toUpperAscii())
    let cores = about{"cores"}.getInt()
    if cores > 1:
      s.add Dot
      s.addInt cores
      s.add " cores"
    let mhz = about{"mhz"}.getInt()
    if mhz > 0:
      s.add Dot
      s.addInt mhz
      s.add " MHz"
  elif key == "display":
    # The panel's driver (a Linux frame's is its `device`) and its size.
    s.add value.getStr()
    let config = self.frameConfig
    when not defined(frameosEmbedded):
      if s.len == 0 and config.device != "wasm":
        s.add config.device
    if config.width > 0 and config.height > 0:
      if s.len > 0:
        s.add Dot
      s.addInt config.width
      s.add "\xc3\x97"
      s.addInt config.height
  elif value.isNil:
    discard
  elif value.kind == JString:
    s.add value.getStr()
  elif value.kind == JArray:
    # What fills: [total, free].
    if value.elems.len == 2:
      s.addBytes value.elems[1].getBiggestInt()
      s.add " free of "
      s.addBytes value.elems[0].getBiggestInt()
  elif key == "uptime":
    # 3 d 4:05, 0:05: days, then hours and minutes.
    let n = value.getBiggestInt()
    if n >= 86400:
      s.addInt n div 86400
      s.add " d "
    s.addInt n mod 86400 div 3600
    s.add(if n mod 3600 < 600: ":0" else: ":")
    s.addInt n mod 3600 div 60
  else:
    s.addBytes value.getBiggestInt()

proc aboutLines(self: SceneSettingsScene, card: SvgNode, look: Look, about: JsonNode) =
  ## What the frame is (the host's `about`): a row a fact it gave.
  for (key, label) in AboutRows:
    var text: string
    text.addAbout(self, about, $key)
    card.line(look, $label, text)

proc menuRow(look: Look, label, summary: string, action: int): SvgNode =
  ## A row of the frame page's list: the section it opens, how that stands
  ## now (cut short where it does not fit), and a chevron. The whole row is
  ## one button, a stop of the keys' ring.
  var c = "flex items-center rounded-lg"
  c.px("h", look.line)
  c.px("px", look.size * 2 div 3)
  c.px("gap", look.size div 2)
  if look.paper: c.add " border-2 border-black"
  else: c.add " bg-zinc-900 active:bg-zinc-700"
  result = el("div", move c, el("span", "shrink-0", SvgNode(text: label)))
  c = "flex-1 min-w-0 truncate text-right "
  c.add look.grey
  result.children.add el("span", move c, SvgNode(text: summary)).role("muted")
  result.children.add look.icon(ChevronPath, look.size)
  result = result.role("button").on("on-click", HAction + action)

proc barRow(look: Look, index, pct: int): SvgNode =
  ## One of `Bars`: its name and its percent over a pill to drag (as tall as
  ## the buttons, to take a finger), a step down and a step up beside it (the
  ## keys reach those): set as it moves, no Save.
  var c = "flex flex-col"
  c.px("gap", look.gap div 3)
  var label = look.grey
  label.px("text", look.size * 4 div 5)
  var words = Bars[index][1]
  if index == 1 and pct == 0:
    words.add "off"
  else:
    words.addInt pct
    words.add(if index == 2: "% warm" else: "%")
  result = el("div", move c, el("span", move label, SvgNode(text: move words)).role("muted"))
  # The fill is a pill of its own, a little inside: overflow-hidden clips to a
  # rectangle, and its square corners stood out of the round end.
  c = "flex-1 rounded-full p-[3px]"
  c.px("h", look.line * 4 div 5)
  c.add(if look.paper: " border-2 border-black" else: " bg-zinc-800")
  var fill = if look.paper: "h-full rounded-full bg-black w-[" else: "h-full rounded-full bg-sky-600 w-["
  fill.addInt pct
  fill.add "%]"
  let bar = el("div", move c, el("div", move fill)).role("field")
  let
    handler = $(HBar + index)
    step = HAction + ABarStep + 2 * index
  bar.attrs.add(("on-pointer-down", handler))
  bar.attrs.add(("on-pointer-move", handler))
  bar.attrs.add(("on-pointer-up", handler))
  let line = el("div", "flex items-center gap-2", look.iconButton(false, MinusPath, step))
  line.children.add bar
  line.children.add look.iconButton(false, PlusPath, step + 1)
  result.children.add line

proc bluetoothRow(look: Look, device: JsonNode, unknown, state: string): SvgNode =
  ## A keyboard or mouse on the Bluetooth card: its name, else its address,
  ## over what it is (`unknown` when it says neither) and `state`; the caller
  ## adds its button. One row for the paired and the found: a second copy of
  ## it was a kilobyte of the ESP32's image.
  var name = device.str("name")
  if name.len == 0:
    name = device.str("address")
  let
    keyboard = device{"keyboard"}.getBool()
    mouse = device{"mouse"}.getBool()
  var what = if keyboard and mouse: "Keyboard and mouse" elif keyboard: "Keyboard" elif mouse: "Mouse" else: unknown
  what.add state
  let words = el("div", "grow min-w-0 flex flex-col", el("span", "truncate", SvgNode(text: name)))
  words.children.add el("span", look.grey, SvgNode(text: what)).role("muted")
  el("div", "flex items-center gap-3", words)

proc bluetoothCard(self: SceneSettingsScene, look: Look, bluetooth: JsonNode, asking: int): SvgNode =
  ## The keyboards and mice the frame knows (the host's `bluetooth`): each
  ## by its name, else its address, what it is and whether it is connected,
  ## with Forget (asked twice); then Pair, or Stop while the frame looks and
  ## the new ones it hears (`found`), each with its own Pair: nothing new
  ## connects until it is picked.
  result = el("div", cardClass(look)).role("card")
  result.children.add el("span", "font-bold", SvgNode(text: "Bluetooth"))
  let devices = arrayOf(bluetooth{"devices"})
  if devices.elems.len == 0:
    result.children.add el("span", look.grey, SvgNode(text: "No keyboard or mouse paired yet.")).role("muted")
  for i in 0 ..< devices.elems.len:
    let device = devices.elems[i]
    let line = look.bluetoothRow(device, "Device",
      if device{"connected"}.getBool(): ", connected" else: ", not connected")
    line.children.add look.pressButton("Forget", ABtForget + i, asking)
    result.children.add line
  if bluetooth{"pairing"}.getBool():
    let line = el("div", "flex items-center gap-3",
      el("span", "grow min-w-0", SvgNode(text: "Looking for keyboards and mice: put yours in pairing mode, then pick it.")))
    line.children.add look.pressButton("Stop", ABtStop)
    result.children.add line
    let found = arrayOf(bluetooth{"found"})
    for i in 0 ..< found.elems.len:
      let device = found.elems[i]
      let row = look.bluetoothRow(device, "Keyboard or mouse", "")
      if device{"connecting"}.getBool():
        row.children.add el("span", look.grey, SvgNode(text: "Pairing\xe2\x80\xa6")).role("muted")
      else:
        row.children.add look.pressButton("Pair", ABtConnect + i)
      result.children.add row
  elif not bluetooth{"ready"}.getBool():
    result.children.add el("span", look.grey, SvgNode(text: "Starting\xe2\x80\xa6")).role("muted")
  else:
    let line = el("div", "flex")
    line.children.add look.pressButton("Pair a keyboard or mouse", ABtPair)
    result.children.add line

proc bluetoothLine(bluetooth: JsonNode): string =
  ## How the keyboards and mice stand, for the list: off, or how many are
  ## connected of those paired.
  if not bluetooth{"on"}.getBool():
    return "Off"
  var paired, connected = 0
  for device in arrayOf(bluetooth{"devices"}).elems:
    inc paired
    if device{"connected"}.getBool():
      inc connected
  if paired == 0: "On" elif connected == 0: "Not connected" else: $connected & " connected"

proc counted(n: int, noun: string): string =
  ## "1 update", "2 updates".
  result = $n & noun
  if n != 1:
    result.add 's'

proc awakeLabel(seconds: int): string =
  ## A time awake after a tap as its choice says it, else in seconds.
  result = $seconds
  for (value, label) in AwakeAfterInput:
    if value == result:
      return label
  result.add " seconds"

proc frameList(self: SceneSettingsScene, look: Look, info, fields: JsonNode, autoScale: string, width,
    height: int): SvgNode =
  ## The frame page: its sections in a list, a row each that says how that
  ## stands and opens its page, under the buttons that act on the frame; or a
  ## section's page: what it says (a card of label and text rows), what it does
  ## (its buttons) and what can be changed there (`fields`, the same rows as a
  ## scene's); or, while a control plane is being connected, that.
  let
    actions = arrayOf(info{"actions"}).elems
    link = info{"link"}
  if not link.isNil and link.kind == JObject:
    # Whether the panel shows colors (utils/asset_colors): an accent for the code.
    # The link's own field (the cloud's address, saved with Save), and what
    # the host would not take of it.
    var address: SvgNode
    # Not while it waits for its first answer: that is a moment, too short
    # to type in.
    if fields.elems.len > 0 and (link.str("failed").len > 0 or self.state{"address"}.getBool()):
      address = look.row(fields.elems[0], current(self.objectAt("frameValues"), info, "cloudUrl"), 0)
      address.note(look, info.str("note"))
    return look.linkPage(link, width, height, panelShowsColor(self.frameConfig.device), address)
  linkQr = nil
  var c = "flex flex-col"
  c.px("p", look.pad)
  c.px("gap", look.gap)
  result = el("div", move c)
  if self.state{"unlinking"}.getBool() and actions.offers("unlink"):
    # Leaving the plane that manages the frame (the host's `unlink`): asked
    # here, and again on the button ("Tap again"), as nothing at the frame
    # links it back but a new code.
    result.children.add el("div", "font-bold",
      SvgNode(text: "Unlink from " & info.str("managedBy") & "?"))
    result.children.add el("div", "", SvgNode(text: UnlinkWords))
    let row = el("div", "flex gap-2", look.pressButton("Unlink", AUnlinkNow, self.state{"confirm"}.getInt(-1)))
    row.children.add look.pressButton("Cancel", ACancelUnlink)
    result.children.add row
    return
  let
    section = self.section()
    asking = self.state{"confirm"}.getInt(-1)
    wifi = info{"wifi"}
    battery = info{"battery", "percent"}
    about = info{"about"}
    version = info.str("version")
    update = info{"updateState"}.getInt(-1)
    # Who manages it: nobody, where the host offers a plane to link to (each
    # button opening the same page: linkPage).
    cloud = actions.offers("linkCloud")
    backend = actions.offers("adopt")
    managedBy = if cloud or backend: "Nobody" else: info.str("managedBy")
    charge = if not battery.isNil and battery.kind == JInt: $battery.getInt() & "%" else: ""
    release = if update == UpdateAvailable: info.str("updateVersion") & " available"
      elif update >= 0: UpdateWords[update] else: ""
  # The store scenes with a newer version, where the control plane says:
  # read where they are shown.
  var scenes: tuple[listed, movable: int, busy: bool] = (-1, 0, false)
  if section < 0 or section == SUpdates:
    scenes = sceneUpdates(self.uiId)
  # How it stands, at the top of every page: what the last Save could not
  # do, a restart on its way, and what the section says.
  let card = el("div", cardClass(look))
  card.line(look, "Not saved", info.str("note"))
  let restarting = self.state{"restarting"}
  if restarting.getBool():
    card.line(look, "Rotation", "Restarting to turn the screen")
  elif restarting.getStr() == "waveform":
    card.line(look, "Waveform", "Restarting to change the waveform")
  c = "flex flex-wrap"
  c.px("gap", look.gap div 2)
  let buttons = el("div", move c)
  if section < 0:
    # What acts on the frame, at the top of the list.
    buttons.children.add look.pressButton("Render again", ARender)
    if actions.offers("restart"):
      buttons.children.add look.pressButton("Restart FrameOS", ARestart, asking)
    if inApp():
      # An app cannot reboot the device it runs on.
      buttons.children.add look.pressButton("App settings", AAppSettings)
    else:
      buttons.children.add look.pressButton("Reboot", AReboot, asking)
  elif section == SWifi and not wifi.isNil and wifi.kind == JObject:
    card.line(look, "Wi-Fi", wifiLine(wifi))
    if wifi.str("state") == "connected":
      let rssi = wifi{"rssi"}
      if not rssi.isNil and rssi.kind == JInt:
        card.line(look, "Signal", $rssi.getInt() & " dBm")
      card.line(look, "Address", wifi.str("ip"))
  elif section == SPower:
    card.line(look, "Battery", charge)
  elif section == SUpdates:
    card.line(look, "Version", version)
    card.line(look, "Update", release)
    if update == UpdateAvailable:
      buttons.children.add look.pressButton("Install update", AInstallUpdate, asking)
    elif update >= 0 and update != UpdateChecking and update != UpdateInstalling:
      buttons.children.add look.pressButton("Check for updates", ACheckUpdate)
    card.line(look, "Scenes", if scenes.busy: UpdatingWord elif scenes.listed > 0: counted(scenes.listed, " update")
      elif scenes.listed == 0: UpdateWords[2] else: "")
    if scenes.movable > 0 and not scenes.busy:
      buttons.children.add look.pressButton("Update scenes", AUpdateScenes, asking)
  elif section == SPlane:
    card.line(look, "Managed by", managedBy)
    if cloud or backend:
      card.note(look, PlaneWords)
    if cloud: buttons.children.add look.pressButton("Link to cloud", ALinkCloud)
    if backend: buttons.children.add look.pressButton("Link to backend", AAdopt)
    if actions.offers("unlink"): buttons.children.add look.pressButton("Unlink", AUnlink)
  elif section == SAbout:
    # What the frame is: looked up, not changed.
    card.line(look, "Version", version)
    if not about.isNil and about.kind == JObject:
      self.aboutLines(card, look, about)
  if card.children.len > 0:
    result.children.add card.role("card")
  if buttons.children.len > 0:
    result.children.add buttons
  if section < 0:
    # The sections, each where the host has what it holds, saying how it
    # stands: closer to each other than to the buttons, one list.
    c = "flex flex-col"
    c.px("gap", look.gap div 3)
    let rows = el("div", move c)
    result.children.add rows
    if self.opener().len > 0 and not isBuiltInScene(self.opener()):
      # The scene it was opened over, the list's first row: its settings (the
      # form, or on a desktop their window), which a swipe down reaches here.
      rows.children.add look.menuRow("Current scene", self.sceneName(), ACurrentScene)
    for i in 0 ..< Sections.len:
      var
        s = ""
        shown = true
      case i
      of SWifi:
        shown = not wifi.isNil and wifi.kind == JObject
        if shown: s = wifiLine(wifi)
      of SBluetooth:
        let bluetooth = info{"bluetooth"}
        shown = not bluetooth.isNil and bluetooth.kind == JObject
        if shown: s = bluetoothLine(bluetooth)
      of SDisplay:
        s = if info{"autoRotate"}.getBool(): "Auto-rotate" else: $info{"rotate"}.getInt() & "\xc2\xb0"
        s.add " \xc2\xb7 "
        let scale = info{"renderScale"}.getFloat()
        if scale > 0:
          s.add scaleLabel(scaleText(scale))
        else:
          s.add "Automatic ("
          s.add scaleLabel(autoScale)
          s.add ')'
        let wave = epaperWaveformPage(info.str("epaperWaveform"))
        if wave != 0:
          s.add " \xc2\xb7 "
          s.add EpaperWaveformPages[wave].title
      of SLayout:
        s = self.layoutName()
        shown = s.len > 0
      of SSounds:
        s = info.str("clickSounds")
        shown = s.len > 0
        for (value, label) in ClickSounds:
          if value == s:
            s = label
      of SPower:
        let awake = info{"awakeAfterInputSeconds"}
        s = if charge.len > 0: charge elif awake.isNil: "" else: awakeLabel(awake.getInt(300))
        shown = s.len > 0
      of SClock:
        s = info.str("clock")
        shown = s.len > 0
      of SUpdates:
        shown = update >= 0 or scenes.listed >= 0
        s = if update == UpdateAvailable: release
          elif scenes.busy: UpdatingWord
          elif scenes.listed > 0: counted(scenes.listed, " scene update")
          elif update > 0: release
          elif update < 0: UpdateWords[2]
          else: version
      of SPlane:
        s = managedBy
        shown = s.len > 0 or actions.offers("unlink")
      of SKeys:
        # Where the host keeps keys typed on the frame (frame_service_keys.nim).
        shown = not serviceKeysSave.isNil
      else:
        s = version
        shown = s.len > 0 or not about.isNil and about.kind == JObject
      if shown:
        rows.children.add look.menuRow(Sections[i], s, ASection + i)
    return
  if section == SDisplay:
    # The glass's brightness and its light, where the host can set them: live,
    # no Save, and first, where no list has to scroll to them.
    for index in 0 ..< Bars.len:
      let pct = info{Bars[index][0]}
      if not pct.isNil and pct.kind == JInt:
        result.children.add look.barRow(index, pct.getInt())
  let
    edits = self.objectAt("frameValues")
    typing = edits{"typing"}.getBool()
  for i in 0 ..< fields.elems.len:
    let field = fields.elems[i]
    let name = field.str("name")
    result.children.add look.row(field, current(edits, info, name), i, typing and name == "wifiSsid",
      self.state.str("shown") == name)
    # A turned LCD copies every frame to its place (embedded_main.nim
    # packImageRgb565, 30 ms at 480x480): there is no drawing it turned.
    let note =
      if name == "rotate" and not look.paper: "A new rotation restarts the frame. Any rotation but 0\xc2\xb0 adds a noticeable delay to every frame of an animated scene."
      elif name == "rotate": "A new rotation restarts the frame."
      elif name == "autoRotate": "The picture turns to stand upright as the frame is turned. Rotation is how it stands when it lies flat."
      elif name == "sleepMark": "A small moon over the picture while the frame sleeps."
      elif name == "epaperWaveform": waveformNote(current(edits, info, name).getStr())
      elif name == "clock" and info{"wifi", "state"}.getStr() == "connected": "Online, the clock follows network time."
      else: ""
    let picked =
      if name in ["epaperWaveform", "epaperWaveformOptions"]:
        epaperWaveformPage(current(edits, info, "epaperWaveform").getStr())
      else: 0
    if picked > 0 and name == "epaperWaveform":
      # At the owner's own risk, said where it is picked and before anything
      # else about it: right under the choice, where no scroll hides it.
      result.warning(look, EpaperWaveformRisk, panelShowsColor(self.frameConfig.device))
    if note.len > 0:
      result.note(look, note)
    if picked > 0 and name == "epaperWaveformOptions":
      result.note(look, "Pairs of name=value, a space apart; what is left out stays as the empty box shows. " &
        EpaperWaveformPages[picked].optionsNote & " New options restart the frame.")
  # The keyboards and mice, under their switch while it is on.
  let bluetooth = info{"bluetooth"}
  if section == SBluetooth and bluetooth{"on"}.getBool() and not bluetooth{"devices"}.isNil:
    result.children.add self.bluetoothCard(look, bluetooth, asking)

proc box(c: var string, x, y, w, h: int) =
  c.add "absolute"
  c.px("left", x)
  c.px("top", y)
  c.px("w", w)
  c.px("h", h)

proc roundTree(self: SceneSettingsScene, look: Look, root: SvgNode, width, height: int, title: string,
    keyboardTop: int, gear: bool, body: SvgNode, cancel = "Cancel", saveLit = true, save = true) =
  ## A round panel's: the scene's name in the top arc, Cancel and Save
  ## under it, and `body` (the fields, or the frame page's rows) in a list as
  ## wide as the circle is where the list ends, everything `RoundInset` in
  ## from the rim. With the keyboard up (on the circle's lower half,
  ## ui/keyboard.nim) the name makes way for the buttons and the list ends
  ## above the keys. With `gear` the gear that opens the frame page sits
  ## between Cancel and Save; without `save`, a page with nothing to save,
  ## Cancel is alone.
  let
    cx = width div 2
    cy = height div 2
    radius = max(min(width, height) div 2 - RoundInset, 8)
    rowH = look.line * 4 div 5
    keys = keyboardTop < height
  # The first row's top edge, where the circle is 45% of its width wide.
  var
    y = cy - chordHalf(radius, radius * 45 div 100)
    half: int
    c: string
  # The name is hidden, not left out: an element's key is its place in the
  # tree, and the field with the keyboard has to keep its own.
  half = max(chordHalf(radius, cy - y) - 2, 4)
  c.box(cx - half, y, 2 * half, rowH)
  c.add(if keys: " hidden" else: " flex items-center justify-center")
  root.children.add el("div", move c, el("span", "truncate font-bold", SvgNode(text: title)))
  if not keys:
    y += rowH + look.gap div 2
  half = max(chordHalf(radius, cy - y) - 2, 4)
  c.box(cx - half, y, 2 * half, rowH)
  c.add " flex items-center justify-center"
  c.px("gap", look.gap)
  let buttons = el("div", move c)
  buttons.children.add look.button(cancel, HCancel, false)
  if gear:
    buttons.children.add look.gear(named = false)
  if save:
    buttons.children.add look.button("Save", HSave, saveLit)
  root.children.add buttons
  y += rowH + look.gap div 2
  # As far below the centre as it starts above it, or to the keyboard.
  let bottom = if keys: keyboardTop - look.gap div 2 else: 2 * cy - y
  half = max(chordHalf(radius, max(abs(y - cy), abs(bottom - cy))) - 2, 4)
  c.box(cx - half, y, 2 * half, max(bottom - y, 1))
  c.add " overflow-y-auto"
  root.children.add el("div", move c, body)

proc tree*(self: SceneSettingsScene, width, height: int, paper: bool, title: string, round = false,
    keyboardTop = high(int), info: JsonNode = nil, sizeUnit = 0): SvgNode =
  ## The panel as a UI tree: a header with Cancel, the scene's name and
  ## Save, and under it the fields in a list that scrolls. With the host's
  ## `info` (frameSettingsRead) a gear left of Save opens the frame page
  ## from a scene's form opened straight over its scene, and no other page has
  ## one: on the frame's pages, and the form their list opened, Back is the way. On a `round` panel the scene's alone inside its
  ## circle, the keyboard's top at `keyboardTop` while it is up. `sizeUnit`:
  ## what its sizes are a share of (builtInUi's panelUnit: the panel's
  ## shorter edge up to 480, for a UI laid out at its render scale, uiRoom);
  ## the canvas's without it.
  let unit = if sizeUnit > 0: sizeUnit else: min(width, height)
  let autoScale = scaleText(autoFrameRenderScale(self.frameConfig))
  var look = Look(paper: paper, size: clamp(unit * 4 div 100, 14, 28))
  look.pad = clamp(unit * 4 div 100, 8, 32)
  look.gap = look.size
  look.line = look.size * 23 div 10
  var c = "flex flex-col h-full"
  c.px("text", look.size)
  # E-paper's white and black are the canvas's own; an LCD's dark page covers
  # every pixel, so a key repaints only what it changed.
  if not paper: c.add " bg-zinc-950 text-white"
  result = el("div", move c).role("page")
  let
    frame = not info.isNil and self.onFrame()
    fields = if frame: self.frameFields(info, autoScale) else: nil
    section = self.section()
    # Connecting a control plane, asking to unlink, a section: its own title.
    pageTitle = if frame and not info{"link"}.isNil: "Connect"
      elif frame and self.state{"unlinking"}.getBool(): "Unlink"
      elif frame and section >= 0 and section < Sections.len: Sections[section]
      elif frame: "Frame settings"
      else: title
    # Save on a page with something to save: the scene's form, the keys, and
    # on the frame page a section with fields. Lit while there is something to
    # save: after a Save it goes quiet, which is how the page says it took it.
    edits = if frame: self.state{"frameValues"} else: self.form(){"edited"}
    saveLit = not edits.isNil and edits.len > 0
    # The scene's form reached from the frame page's Current scene row: Back
    # goes to that list (stepBack), so it says Back.
    listBehind = not frame and not info.isNil and self.openedOnFrame()
    keys = self.onKeysPage()
    gear = not (info.isNil or frame or keys or listBehind or self.panelWindow())
  if round:
    if frame:
      # The frame page as the form is: its title in the top arc, Back and
      # Save (on a section with fields) under it, its rows in the list as wide
      # as the circle, which ends above the keyboard while it is up.
      self.roundTree(look, result, width, height, pageTitle, min(keyboardTop, height),
        gear = false, self.frameList(look, info, fields, autoScale, width, height),
        cancel = "Back", saveLit = saveLit, save = fields.elems.len > 0)
    else:
      self.roundTree(look, result, width, height, title, min(keyboardTop, height),
        gear, self.pageList(look, 2, look.gap div 2),
        cancel = if listBehind: "Back" else: "Cancel")
    return
  c = "shrink-0 flex items-center"
  c.px("h", look.line * 3 div 2)
  c.px("px", look.pad)
  c.px("gap", look.gap div 2)
  c.add(if paper: " border-b-2 border-black" else: " border-b border-zinc-800")
  let header = el("div", move c)
  header.children.add look.button(if frame or keys or listBehind: "Back" else: "Cancel", HCancel, false)
  header.children.add el("span", "grow truncate text-center font-bold", SvgNode(text: pageTitle))
  # The scene's code (on the frame page's Layout the layout's), where the
  # frame holds the code editor (not the editor's own: it is open on it
  # already), and none on the frame's other pages.
  let code = self.codeOf(codeEditor()).len > 0
  if code:
    header.children.add look.iconButton(false, CodePath, HCode, wide = true)
  if gear:
    # Named where there are about 31 of the text's size: the two buttons, the
    # title and the name (36 with the code button beside them).
    header.children.add look.gear(named = width >= look.size * (if code: 36 else: 31))
  if not frame or fields.elems.len > 0:
    header.children.add look.button("Save", HSave, saveLit)
  result.children.add header.role("bar")
  let body = if frame: self.frameList(look, info, fields, autoScale, width, height)
    else: self.pageList(look, look.pad, look.pad)
  result.children.add el("div", "flex-1 overflow-y-auto", body)

proc title(self: SceneSettingsScene): string =
  ## The scene's name, from the host's scene list (its id without one).
  if self.onKeysPage():
    return "Service keys"
  self.sceneName()

proc drawForm*(self: SceneSettingsScene, image: Image) =
  ## One render: laid out, drawn into `image`, and the form left behind for
  ## the pointer and the keyboard; back by itself once nobody has touched it
  ## for a while (the switcher's `drawUi`).
  (self.paper, self.slow) = panelLook(self.frameConfig, image)
  let round = isRound(self.frameConfig)
  # At the frame's render scale, as its scenes are (sceneSwitcher's uiRoom).
  let (roomW, roomH) = uiRoom(self.frameConfig, image.width, image.height)
  var keyboardTop = high(int)
  if round:
    # The keyboard is up: where it will go (ui/layout.nim asks the same).
    let target = uiTarget(self.uiId, SettingsNode, create = false)
    if not target.isNil and target.input.keyboard and target.input.focus > 0:
      keyboardTop = keyboardBox(roomW, roomH, true)[0]
  let info = frameInfo()
  if info.isNil and (self.onFrame() or self.onKeysPage()):
    # Turned off while it showed: the frame's pages go with it.
    self.showPage(false)
  if self.drawUi(self.uiId, self.tree(roomW, roomH, self.paper, self.title(), round,
      keyboardTop, info, self.sizeUnit(image)), image, self.paper, self.slow,
      onHandler, IdleSeconds, roomW, roomH):
    leave()

proc back(self: SceneSettingsScene) =
  ## One step back (stepBack), drawn again unless it went to the scene.
  if not self.stepBack(frameInfo()):
    self.touch()
    sendEvent(evRender, newJObject(), eoScene)

# ------------------------------------------------------------ the scene

proc startAfresh(self: SceneSettingsScene) =
  ## No field with the keyboard, the list at its top, no page and no edits:
  ## what the dispatcher hands over next is all it knows.
  if self.onFrame():
    frameAction("close")
  forgetUiTarget(self.uiId, SettingsNode)
  self.state = newJObject()
  self.showName("Scene settings")

proc settingsOwnRun(self: FrameScene, context: ExecutionContext) {.nimcall.} =
  ## What raises here is reported by the caller, as for any scene. The
  ## payload is read with `{}` alone, which answers nil for what is missing.
  let self = SceneSettingsScene(self)
  let payload = context.payload
  # Input that came through the HTTP write door (the frame access key,
  # frame_settings_hooks.nim): this panel is the frame's own, and a key
  # handed out to pick scenes presses nothing on it. The host's own events
  # (the switch, open, close, the render) are never sent under that flag.
  if framePageWithheld:
    return
  case context.event
  of "setCurrentScene":
    # Opened from a scene (the dispatcher always says which, `from`): afresh,
    # as an ESP32's close leaves it. Brought forward again from a window,
    # the switch says nothing and it is as it was left, edits and all.
    if not payload{"state", "from"}.isNil:
      self.startAfresh()
    # What the dispatcher read off the scene it was opened from.
    for key in ["from", "fields", "values", "services", "opened", "layout", "noLayout", "home"]:
      let value = payload{"state", key}
      if not value.isNil:
        self.state.put(key, value)
    # It opens on the scene's form; with no scene showing there is nothing
    # on that one, and the frame page is what the status screen sent you here
    # for. Safe mode (no layout around it, docs/scene-layouts.md "Safe mode")
    # is for a layout that left the frame unusable: it opens on Layout.
    let safe = not payload{"state", "noLayout"}.isNil
    if (self.state{"page"}.isNil or safe) and
        (self.opener().len == 0 or self.openedOnFrame()) and not frameInfo().isNil:
      self.showPage(true, if safe and self.layoutName().len > 0: SLayout else: -1)
  of "open":
    self.touch()
    wentBack = false
    builtInAway(self.id.string, false)
    if self.state{"away"}.getBool():
      # Brought forward from a window: the host's news for the frame page
      # again.
      self.state.delete("away")
      if self.onFrame():
        frameAction("open")
  of "close":
    # Sent back by the dispatcher (its command again from anyone, a layout's
    # close) is going back too.
    let sentBack = self.state{"goneBack"}.getBool()
    if self.state.hasKey("goneBack"):
      self.state.delete("goneBack")
    if wentBack or sentBack or not builtInScenesStay:
      # Done: opened again, it starts afresh: no field has the keyboard, the
      # list is at its top, and it knows no scene until the dispatcher says.
      wentBack = false
      builtInAway(self.id.string, false)
      self.startAfresh()
    else:
      # The focus went to a window beside it (docs/scene-layouts.md
      # "Windows"): it stays open there as it was, and does not go back by
      # itself (builtInUi.drawUi). Opened from a scene again, it starts afresh.
      if self.onFrame():
        frameAction("close")
      self.state.put("away", newJBool(true))
      builtInAway(self.id.string, true)
  of "render":
    if context.hasImage and not context.image.isNil:
      self.drawForm(context.image)
  of "button":
    # The frame's buttons as the keys (ui/events.nim "keys"): next and prev
    # walk the form, the green key presses what is ringed. Back (and menu)
    # goes back, once a list, the keyboard or the ring is gone.
    acted = -1
    let goesBack = payload.str("role") in ["back", "menu"] and payload.str("action") == "press"
    if (if goesBack: not uiKeys([self.uiId], "Escape") else: not uiButtonKeys([self.uiId], payload)):
      if goesBack:
        self.back()
    else:
      if acted >= 0:
        self.acting()
      self.touch()
      sendEvent(evRender, newJObject(), eoScene)
  of evBack:
    # The frame's back (a swipe in from the left), as on a phone: the
    # keyboard goes away first, then the frame page, then the form, unsaved.
    if dismissKeyboard(self.uiId, SettingsNode):
      self.touch()
      sendEvent(evRender, newJObject(), eoScene)
    else:
      self.back()
  else:
    # The pointer, and keys for a field (ui/events.nim hit-tests them). A slow
    # panel shows no press: what only moves the press waits for a tap.
    acted = -1
    var changed = false
    if context.event == "keyDown":
      changed = uiTypedKeys([self.uiId], context.payload) # Tab walks the form, Enter presses
    if not changed:
      changed = dispatchUiEvent(self.uiId, context.event, context.payload)
    if acted >= 0:
      self.acting()
    if changed or acted >= 0:
      self.touch()
      if not self.slow or context.event in ["tap", "pointerUp", "keyDown", "textInput"]:
        sendEvent(evRender, newJObject(), eoScene)

proc runSettings(self: FrameScene, context: ExecutionContext) =
  if builtInRunner.isNil or not builtInRunner(self, context):
    settingsOwnRun(self, context)

proc renderSettings(self: FrameScene, context: ExecutionContext): Image =
  self.ensureCanvas(context)
  runSettings(self, context)
  context.image

proc initSettings(sceneId: SceneId, frameConfig: FrameConfig, logger: Logger, persistedState: JsonNode): FrameScene =
  ## Nothing persisted to start from: what it shows comes with the switch.
  let (paper, slow) = panelLook(frameConfig)
  SceneSettingsScene(id: sceneId, frameConfig: frameConfig, logger: logger, state: newJObject(), ownRun: settingsOwnRun,
    shownName: "Scene settings", refreshInterval: IdleSeconds, backgroundColor: background(paper), paper: paper,
    slow: slow)

var exportedScene* = ExportedInterpretedScene(
  name: "Scene settings",
  refreshInterval: IdleSeconds,
  backgroundColor: background(false),
  init: initSettings,
  runEvent: runSettings,
  render: renderSettings,
)
  ## An interpreted scene's export (with no nodes of its own), so a host that
  ## holds one scene (single_scene_host) keeps it like any other.

{.pop.}
