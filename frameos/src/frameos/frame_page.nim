## What the scene settings (system/apps/sceneSettings, docs/scene-settings.md)
## read and do that is the runtime's own and no host's: where a built-in scene
## stays open, the layouts on the frame and the one chosen, a layout's own
## settings (or another scene's, picked on the scene's form), the service
## keys typed on the frame, a scene's settings set from its window. A system app's alone, through the door the frame page's facts
## come through (`frameos.frame`, app_runtime.nim `jsFrame`): operations of
## that call, no native of their own. Facts and powers only: every word is
## the app's.

import std/[json, options, strutils, tables]
import ./types
import ./channels
import ./events_gen
import ./layout_choice
import ./frame_service_keys
from ./service_keys import isServiceId, isFieldName
import ./render_scale
import ./scene_rhythm
import ./panel_shape
import ./ui/keyboard
from ./ui/events import uiTarget
from ./event_loop import settingsOf
when not defined(frameosEmbedded):
  import ./app_settings

proc put(node: JsonNode, key: string, value: JsonNode) =
  node.fields[key] = value

proc frameLayout(scene: FrameScene): FrameScene =
  ## The layout instance the frame wears: the one around the page, or, drawn
  ## in a window beside the scene with the focus, the one around that scene
  ## (on a desktop the one instance goes along with the focus).
  result = scene.wornLayout
  if result.isNil and not frameLayoutShown.isNil:
    result = frameLayoutShown()

proc pageFacts(scene: FrameScene, nodeId: int, room: string): JsonNode =
  ## What the page is drawn from besides the host's facts. `room` is the room
  ## it was last laid out in, "width height".
  result = newJObject()
  let config = scene.frameConfig
  result.put("id", newJString(scene.id.string))
  if builtInScenesStay:
    # A desktop: a scene's settings are a window of their own, the frame page
    # another (event_loop.settingsWindows).
    result.put("stay", newJBool(true))
  result.put("autoScale", newJFloat(autoFrameRenderScale(config)))
  if not serviceKeysSave.isNil:
    result.put("keys", newJBool(true))
  when not defined(frameosEmbedded):
    if hasAppSettings():
      result.put("app", newJBool(true))
    if not config.isNil and config.device != "wasm":
      result.put("device", newJString(config.device))
  if not config.isNil:
    let panel = newJArray()
    panel.elems.add newJInt(config.width)
    panel.elems.add newJInt(config.height)
    result.put("panel", panel)
  if not layoutListing.isNil:
    let layouts = newJArray()
    for entry in layoutListing():
      let layout = newJObject()
      layout.put("id", newJString(entry.id))
      layout.put("name", newJString(entry.name))
      if entry.desktop:
        layout.put("desktop", newJBool(true))
      if entry.category.len > 0:
        layout.put("category", newJString(entry.category))
      layouts.elems.add layout
    result.put("layouts", layouts)
    result.put("chosen", newJString(chosenLayout()))
    # The frame's layout whatever has the focus, the one the page wears while
    # it has it (from the frame's choice and the scene it was opened from).
    result.put("held", newJString(layoutFor(scene.state{"layout", "sceneId"}.getStr())))
  if not config.isNil and panelIsRound(config.device):
    # The keyboard is up: where it will go (ui/layout.nim asks the same), so a
    # round panel's list ends above the keys.
    let target = uiTarget(scene.id.string, nodeId, create = false)
    let size = room.splitWhitespace()
    if not target.isNil and target.input.keyboard and target.input.focus > 0 and size.len == 2:
      try:
        result.put("kb", newJInt(keyboardBox(parseInt(size[0]), parseInt(size[1]), true)[0]))
      except ValueError:
        discard

when defined(testing):
  proc heldLayout*(scene: FrameScene, layouts: seq[LayoutEntry] = @[]): string =
    ## The layout the page says the frame shows its scenes in (`page`'s `held`).
    pageFacts(scene, 0, ""){"held"}.getStr()

proc setLayout(scene: FrameScene, ask: JsonNode) =
  ## The Layout section's Save: the layout picked, for every scene (`choose`),
  ## and what was changed (`changes`) of its settings (`names`), kept under
  ## its id with what was set there before and on the layout at once where
  ## the frame wears it. The frame's own to keep: no host setting. What
  ## nobody changed here stays the install's to say.
  let
    id = ask{"id"}.getStr()
    names = ask{"names"}
    changes = ask{"changes"}
    own = newJObject()
    before = if names.len > 0: savedLayoutState(id) else: nil
    worn = frameLayout(scene)
    live = not worn.isNil and worn.id.string == id
  var changed = false
  for i in 0 ..< names.len:
    let name = names[i].getStr()
    var value = changes{name}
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
  if ask{"choose"}.getBool():
    chooseLayout(id)

proc keysHeld(scene: FrameScene, text: string): JsonNode =
  ## The service keys the page offers (docs/service-keys.md "Typing a key on
  ## the frame"), with no list of services of its own: those the plane named
  ## (`serviceKeys.services`, with its titles and labels), those the scene the
  ## page was opened from uses (`text`'s `services`, from settingsOf), those
  ## the frame holds and those typed here. A service's fields are the plane's,
  ## else the names it holds, else an `apiKey`; its address (`hostsFrom`, else
  ## `url`) is no secret. Each field says what was typed on the frame as it was
  ## typed, and of what its control plane sent only that there is one (an
  ## address as it is): a plane's secret never reaches the page. The words for
  ## them are the page's.
  let
    config = scene.frameConfig
    settings = if config.isNil: nil else: config.settings
    planeSpecs = if config.isNil or config.serviceKeys.isNil: nil else: config.serviceKeys{"services"}
    typed = serviceKeysTyped()
  var asked: JsonNode = nil
  try:
    if text.len > 0: asked = parseJson(text){"services"}
  except CatchableError:
    discard
  var ids: seq[string]
  for source in [planeSpecs, settings, typed]:
    if not source.isNil and source.kind == JObject:
      for id in source.keys:
        if isServiceId(id) and id notin ids: ids.add id
  if not asked.isNil and asked.kind == JArray:
    for id in asked.elems:
      if isServiceId(id.getStr()) and id.getStr() notin ids: ids.add id.getStr()
  let fields = newJArray()
  proc add(id, name: string, secret: bool, title, label: JsonNode) =
    let f = newJObject()
    f.put("service", newJString(id))
    f.put("name", newJString(name))
    if not title.isNil and title.kind == JString and title.getStr().len > 0: f.put("title", title)
    if not label.isNil and label.kind == JString and label.getStr().len > 0: f.put("label", label)
    if secret: f.put("secret", newJBool(true))
    let given = settings{id, name}
    if not given.isNil and given.kind == JString and given.getStr().len > 0:
      f.put("sent", if secret: newJBool(true) else: given)
    let own = typed{id, name}
    if not own.isNil: f.put("typed", own)
    fields.elems.add f
  for id in ids:
    let spec = if planeSpecs.isNil or planeSpecs.kind != JObject: nil else: planeSpecs{id}
    let title = if spec.isNil: nil else: spec{"title"}
    let address = if spec.isNil: "url" else: spec{"hostsFrom"}.getStr("url")
    let listed = if spec.isNil: nil else: spec{"fields"}
    if not listed.isNil and listed.kind == JArray:
      for f in listed.elems:
        let name = f{"name"}.getStr()
        if isFieldName(name):
          add(id, name, f{"secret"}.getBool(true), title, f{"label"})
      continue
    var names: seq[string]
    for source in [settings{id}, typed{id}]:
      if not source.isNil and source.kind == JObject:
        for name in source.keys:
          if isFieldName(name) and name notin names: names.add name
    if names.len == 0: names.add "apiKey"
    for name in names:
      add(id, name, name != address, title, nil)
  result = newJObject()
  result.put("fields", fields)

proc framePage*(scene: FrameScene, nodeId: int, what, text: string, answer: var string): bool =
  ## One of the page's own operations of `frameos.frame`, answered as JSON
  ## text ("" for null); false for any other, which the host's door answers.
  result = true
  try:
    case what
    of "page":
      answer = $pageFacts(scene, nodeId, text)
    of "name":
      # What a layout around it calls the page.
      scene.shownName = text
      if not scene.wornLayout.isNil:
        scene.wornLayout.shownName = text
        rhythmMarkDue(scene.wornLayout)
    of "state":
      # A scene's settings saved from their own window on a desktop: to the
      # scene where it runs, which keeps its window.
      let ask = parseJson(text)
      let payload = newJObject()
      payload.put("state", ask{"state"})
      sendEvent(some(SceneId(ask{"sceneId"}.getStr())), evSetSceneState, payload, eoScene)
    of "layout":
      # The settings of a layout with what they hold: the one the frame wears
      # as it runs, another as it would be put on (types.layoutToWear). Any
      # other scene's the same way, as it would start: the scene's form asks
      # for the one picked in its select.
      var layout = frameLayout(scene)
      if layout.isNil or layout.id.string != text:
        layout = if layoutToWear.isNil: nil else: layoutToWear(text)
      answer = ""
      if not layout.isNil:
        let own = newJObject()
        settingsOf(layout, own)
        answer = $own
    of "setLayout":
      setLayout(scene, parseJson(text))
    of "keys":
      answer = $keysHeld(scene, text)
    of "setKeys":
      # The keys edited on the page, kept by the host: an emptied one goes.
      # The log says which, never a value.
      let ask = parseJson(text)
      let keys = ask{"keys"}
      for i in 0 ..< keys.len:
        typeServiceKey(keys[i]{0}.getStr(), keys[i]{1}.getStr(), keys[i]{2}.getStr())
      if keepServiceKeys():
        let line = newJObject()
        line.put("event", newJString("settings:frame:keys"))
        line.put("keys", ask{"names"})
        scene.logger.log(line)
    of "app":
      # The settings of the app around the runtime (an Android frame's).
      when not defined(frameosEmbedded):
        discard openAppSettings()
    else:
      result = false
  except CatchableError:
    discard
