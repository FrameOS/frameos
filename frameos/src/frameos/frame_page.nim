## What the scene settings (system/apps/sceneSettings, docs/scene-settings.md)
## read and do that is the runtime's own and no host's: where a built-in scene
## stays open, the layouts on the frame and the one chosen, a layout's own
## settings (or another scene's, picked on the scene's form), the service
## keys typed on the frame, a scene's settings set from its window, and the
## scene list's favourites (system/apps/sceneSwitcher). A system app's alone, through the door the frame page's facts
## come through (`frameos.frame`, app_runtime.nim `jsFrame`): operations of
## that call, no native of their own. Facts and powers only: every word is
## the app's.

import std/[json, options, strutils, tables]
import ./types
import ./channels
import ./events_gen
import ./layout_choice
import ./frame_service_keys
import ./render_scale
import ./scene_rhythm
import ./panel_shape
import ./ui/keyboard
from ./ui/events import uiTarget
from ./event_loop import settingsOf
when not defined(frameosEmbedded):
  import ./app_settings

const FavouritesStateId = "frame-favourites"
  ## Where the scene list's favourites are kept: the frame's own state of that
  ## id, beside its layout choice's (layout_choice.nim).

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

proc keysHeld(scene: FrameScene): JsonNode =
  ## The service keys: those typed on the frame as they were typed, and of
  ## those its control plane sent only that there is one (an address, `url`,
  ## as it is): a plane's secret never reaches the page.
  let sent = newJObject()
  let settings = if scene.frameConfig.isNil: nil else: scene.frameConfig.settings
  if not settings.isNil and settings.kind == JObject:
    for group, held in settings.fields:
      if held.kind == JObject:
        let said = newJObject()
        for name, value in held.fields:
          if value.getStr().len > 0:
            said.put(name, if name == "url": value else: newJBool(true))
        if said.len > 0:
          sent.put(group, said)
  result = newJObject()
  result.put("typed", serviceKeysTyped())
  result.put("sent", sent)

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
      answer = $keysHeld(scene)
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
    of "favourites":
      # The scene list's favourites (docs/scene-switcher.md "Favourites"): the
      # frame's own, kept where its layout choice is and told to no plane.
      # A list given is kept (ids, each once); the list kept is the answer.
      if text.len > 0:
        let ids = newJArray()
        let asked = parseJson(text)
        if asked.kind == JArray:
          for id in asked.elems:
            if id.kind == JString and id.getStr().len in 1 .. 256 and ids.len < 256 and id notin ids.elems:
              ids.elems.add id
        let state = newJObject()
        state.put("ids", ids)
        saveLayoutState(FavouritesStateId, state)
      let ids = savedLayoutState(FavouritesStateId){"ids"}
      answer = if ids.isNil or ids.kind != JArray: "[]" else: $ids
    else:
      result = false
  except CatchableError:
    discard
