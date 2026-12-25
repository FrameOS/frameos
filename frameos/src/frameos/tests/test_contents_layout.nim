import std/[json, options, os, sequtils, strutils, tables, times, unittest]
import pixie
import ../channels
import ../event_loop
import ../events_gen
import ../interpreter
import ../layout_choice
import ../panel_shape
import ../scene_rhythm
import ../scenes
import ../types
import ../js_runtime/app_runtime
import ../ui/events
import ../ui/keyboard
import ../ui/layout
import frameos/scene_listing
import frameos/frame_settings_hooks
from system/apps import systemSceneExport
import ./repo_scenes

# The Contents, a layout with a home of its own (docs/scene-layouts.md "A home
# of its own"), as the frame runs the sample: used as a person would, by keys,
# on an upright pocket reader's 480 x 800.

const
  W = 480
  H = 800
  Samples = currentSourcePath().parentDir / "../../../../repo/scenes/samples"

var problems: seq[string]
let config = FrameConfig(name: "contents", mode: "embedded", width: W, height: H, rotate: 0, scalingMode: "cover",
  device: "waveshare.EPD_4in26", settings: %*{}, saveAssets: %*false, assetsPath: getTempDir() / "frameos-contents-assets")
let logger = Logger(frameConfig: config, enabled: true)
logger.log = proc(payload: JsonNode) =
  if "error" in payload{"event"}.getStr(): problems.add $payload
logger.enable = proc() = discard
logger.disable = proc() = discard

const Scenes = [("morning", "Dawn", "Weather"), ("plans", "Plans", "Calendars & agendas"),
  ("chores", "Chores", "Notes & tools"), ("album", "Album", "Photos"), ("tick", "Tick", "Clocks & time"),
  ("chess", "Chess", "Games"), ("cards", "Cards", "Games"), ("maze", "Maze", "Games")]

proc plain(id, name, category: string): JsonNode =
  %*{"id": id, "name": name, "settings": {"execution": "interpreted", "refreshInterval": 600, "category": category,
    "backgroundColor": "#ffffff"}, "fields": [], "app": "p", "apps": {"p": {"name": "p", "category": "data",
    "version": "1.0.0", "fields": [], "output": [{"name": "image", "type": "image"}], "sources": {
      "config.json": """{"name": "p", "category": "data", "fields": [], "output": [{"name": "image", "type": "image"}]}""",
      "app.tsx": "export const get = () => <div className=\"w-full h-full bg-[#808080]\" />"}}}, "nodes": [], "edges": []}

var all = newJArray()
for (id, name, category) in Scenes: all.add plain(id, name, category)
for scene in repoScenes(Samples / "Table of Contents layout" / "scenes.json"): all.add scene
setUploadedInterpretedScenes(parseInterpretedScenes($all))
resetInterpretedScenes()

windowSceneListing = proc(): JsonNode {.closure, gcsafe.} =
  result = newJArray()
  for (id, name, category) in Scenes: result.add %*{"id": id, "name": name, "category": category}

var shown: FrameScene
proc pass(canvas = newImage(W, H)): Image {.discardable.} =
  rhythmClockOverride += 61 # a minute on: the layout is due
  let context = ExecutionContext(scene: shown, event: "render", payload: %*{}, image: canvas, hasImage: true,
    loopIndex: 0, loopKey: ".", nextSleep: -1)
  result = render(shown, context)
  if problems.len > 0: echo problems
  check problems.len == 0

proc send(event: string, payload = %*{}) =
  runEvent(shown, ExecutionContext(scene: shown, event: event, payload: payload, loopIndex: 0, loopKey: ".",
    nextSleep: -1))
proc press(role: string) = send("button", %*{"role": role, "action": "press"})
proc layoutState(): JsonNode = shown.wornLayout.state

proc went(): tuple[scene: string, home: bool] =
  ## Where the frame was sent since this was last asked.
  while true:
    let (ok, message) = eventChannel.tryRecv()
    if not ok: break
    if message[1] == "setCurrentScene": result.scene = message[2]{"sceneId"}.getStr()
    if message[1] == "sceneSwitcher": result.home = true

proc letGo() =
  ## The scene before, its interpreters with it, as a host does at a switch.
  if not shown.isNil: cleanupSceneRuntime(shown)
  shown = nil

proc show(id: string) =
  letGo()
  shown = init(id.SceneId, config, logger, %*{})
  pass()

proc home(layout: string) =
  letGo()
  shown = systemSceneExport(SceneSwitcherId).init(SceneSwitcherId.SceneId, config, logger, %*{})
  send("setCurrentScene", %*{"state": {"from": "tick", "layout": {"sceneId": layout}}})
  pass()
  discard went()
  check shown.wornLayout.standsIn

proc wear(layout: string) =
  saveLayoutState(layout, %*{})
  rhythmClockOverride = 1000.0
  problems.setLen(0)
  chooseLayout(layout)

proc touch(x, y: int, events: openArray[string] = ["pointerDown", "pointerUp", "tap"]) =
  for event in events:
    let at = %*{"x": x, "y": y, "pointerId": 0, "pointerType": "touch", "button": 0,
      "buttons": (if event == "pointerDown": 1 else: 0)}
    systemSceneExport(SceneSwitcherId).runEvent(shown, ExecutionContext(scene: shown, event: event, payload: at,
      loopIndex: 0, loopKey: ".", nextSleep: -1))

proc hold(x, y: int) = touch(x, y, ["pointerDown", "longPress", "pointerUp"])

proc tapCorner() =
  ## A finger at the bottom right, where Next is, and Home on the last page.
  touch(W - 60, H - 30)

proc favourites(): JsonNode = parseJson(favouriteScenes())

suite "the Table of Contents layout":
  teardown:
    chooseLayout("")

  test "a chapter opens on its scenes, one of a single page too":
    wear("layout-contents")
    show("cards")
    check shown.wornLayout.slots.len == 1 and shown.wornLayout.slots[0].visible[3] < H
    home("layout-contents")
    # Favourites, Calendars & agendas, Clocks & time, Games, Notes & tools, ...
    press("next")
    press("next")
    press("primary")
    pass()
    check layoutState(){"chapter"}.getStr() == "Calendars & agendas"
    check went().scene == ""
    touch(100, 150)
    check went().scene == "plans"
    home("layout-contents")
    send("back", %*{"home": true})
    pass()
    for _ in 0 ..< 4: press("next")
    press("primary")
    pass()
    check layoutState(){"chapter"}.getStr() == "Games"
    touch(100, 200)
    check went().scene == "cards"
    send("back", %*{"home": true})
    pass()
    check layoutState(){"chapter"}.getStr() == ""
    check not went().home
    send("back")
    check went().home

  test "the time stands in grey beside the contents' title, and nowhere else":
    proc greys(image: Image): int =
      ## Pixels of the time's own grey, right of the title.
      for y in 20 ..< 110:
        for x in W div 2 ..< W:
          if image[x, y] == rgbx(128, 128, 128, 255): inc result
    wear("layout-contents")
    home("layout-contents")
    check greys(pass()) > 50
    # Drawn again as the minute turns, whatever the scene list nobody sees asks.
    let turns = 60 - now().second
    pass()
    checkpoint "wakes in " & $shown.refreshInterval & " s, the minute turns in " & $turns
    check shown.refreshInterval <= turns.float and shown.refreshInterval >= turns.float - 5 or turns <= 5
    layoutState()["twentyFourHour"] = %false
    check greys(pass()) > 50
    # A chapter's page has none.
    layoutState()["chapter"] = %"Games"
    check greys(pass()) == 0
    check shown.refreshInterval == 3600.0

  test "Search opens a view of its own, the keyboard up, and finds by a word":
    let before = frameSettingsRead
    defer: frameSettingsRead = before
    frameSettingsRead = proc(): JsonNode {.gcsafe.} = %*{"wifi": {}}
    proc shot(name: string) =
      let canvas = pass()
      if existsEnv("FRAMEOS_LAYOUT_SHOTS"): canvas.writeFile(getEnv("FRAMEOS_LAYOUT_SHOTS") / name & ".png")
    proc query(): string = layoutState(){"query"}.getStr()
    proc finding(): bool = layoutState(){"finding"}.getBool()
    proc up(): bool = keyboardShown("layout-contents")
    proc types(text: string) =
      ## On the keyboard on the screen, a finger a letter.
      for letter in text:
        let target = uiTarget("layout-contents", 2, create = false)
        for r in target.regions:
          if r.handlers[ueClick] - 1 == KeyBase + ord(letter):
            touch(int(frameKeyboard.sceneX + target.offsetX + r.x + r.w / 2),
              int(frameKeyboard.sceneY + target.offsetY + r.y + r.h / 2))
            break
        pass()
    proc opened() =
      home("layout-contents")
      touch(140, H - 30) # "Settings", a dot, "Search"
      pass()
      check up() and finding()
    wear("layout-contents")
    home("layout-contents")
    shot("search-0")
    check not up() and not finding()
    opened()
    shot("search-1")
    types("ch")
    check query() == "ch" and up()
    shot("search-2")
    touch(100, 100) # Chess, Chores
    check went().scene == "chess"
    # Every scene before anything is typed, and by a category's name too, a
    # scene's own first.
    opened()
    touch(100, 100)
    check went().scene == "plans"
    for (typed, first) in [("games", "chess"), (" maze ", "maze"), ("clock ti", "tick")]:
      opened()
      types(typed)
      touch(100, 100)
      check went().scene == first
    # A name held there is made a favourite, over the keyboard and without it,
    # and the search stays.
    discard favouriteScenes("[]")
    defer: discard favouriteScenes("[]")
    for away in [false, true]:
      opened()
      types("ch")
      if away:
        send("back")
        pass()
      for (line, id) in [(100, "chess"), (150, "chores")]:
        hold(100, line)
        shot("search-menu " & $away)
        check layoutState(){"menu"}.getStr() == id
        touch(100, line + 105) # the menu's second
        pass()
        check query() == "ch" and finding() and went().scene == ""
        check favourites().elems.anyIt(it.getStr() == id) == not away
    # None: said, and the cross is the way out.
    opened()
    types("zebra")
    shot("search-none")
    touch(W - 60, 40)
    pass()
    check query() == "" and not finding() and not up()
    # Back puts the keyboard away, then leaves the search, then the contents.
    opened()
    send("back")
    shot("search-kept")
    check not up() and finding()
    send("back")
    pass()
    check not finding()
    check not went().home
    send("back")
    check went().home
    # A scene opened is the search's end.
    saveLayoutState("layout-contents", %*{"finding": true, "query": "a"})
    show("cards")
    check query() == "" and not finding()

  test "over the keyboard More shows the longer leaf, and Next goes on from there":
    let listing = windowSceneListing
    # On a panel made lying and held upright, as the Sticky's.
    (config.width, config.height, config.rotate) = (H, W, 90)
    defer:
      windowSceneListing = listing
      (config.width, config.height, config.rotate) = (W, H, 0)
    windowSceneListing = proc(): JsonNode {.closure, gcsafe.} =
      result = newJArray()
      for i in 1 .. 20: result.add %*{"id": "a" & $i, "name": "A" & $i, "category": "Amber"}
    wear("layout-contents")
    home("layout-contents")
    touch(60, H - 30) # no Settings here: Search alone
    let page = pass()
    if existsEnv("FRAMEOS_LAYOUT_SHOTS"): page.writeFile(getEnv("FRAMEOS_LAYOUT_SHOTS") / "search-more.png")
    check keyboardShown("layout-contents")
    check layoutState(){"finding"}.getBool()
    touch(W - 60, int(frameKeyboard.y) - 30)
    pass()
    check not keyboardShown("layout-contents") and layoutState(){"leaf"}.getInt() == 0
    tapCorner()
    pass()
    check layoutState(){"leaf"}.getInt() == 1 and layoutState(){"finding"}.getBool()
    touch(100, 100) # the second leaf's first, 13 to a leaf
    check went().scene == "a14"

  test "Next goes on through the chapters, and from the last one home":
    for turn in [tapCorner, proc() = send("forward")]:
      wear("layout-contents")
      saveLayoutState("layout-contents", %*{"chapter": "Games"})
      home("layout-contents")
      # The contents go on to the first chapter, one with nothing in it too.
      for chapter in ["Games", "Notes & tools", "Photos", "Weather", "", "*favourites", "Calendars & agendas"]:
        check layoutState(){"chapter"}.getStr() == chapter
        turn()
        pass()
      check went().scene == ""

  test "Prev is the way Next came, leaf by leaf":
    let listing = windowSceneListing
    defer: windowSceneListing = listing
    windowSceneListing = proc(): JsonNode {.closure, gcsafe.} =
      result = newJArray()
      for i in 1 .. 20: result.add %*{"id": "a" & $i, "name": "A" & $i, "category": "Amber"}
      result.add %*{"id": "b", "name": "B", "category": "Birch"}
    proc place(): (string, int) = (layoutState(){"chapter"}.getStr(), layoutState(){"leaf"}.getInt())
    for (on, back) in [(tapCorner, proc() = touch(60, H - 30)),
        (proc() = send("forward", %*{"direction": "next"}), proc() = send("back", %*{"direction": "prev"})),
        (proc() = send("forward"), proc() = send("back"))]:
      wear("layout-contents")
      home("layout-contents")
      var walked = @[place()]
      while walked.len < 10:
        on()
        pass()
        if place() == ("", 0): break
        walked.add place()
      check walked == @[("", 0), ("*favourites", 0), ("Amber", 0), ("Amber", 1), ("Birch", 0)]
      # Back at the contents: out again to the last chapter, and all the way.
      layoutState()["chapter"] = %"Birch"
      pass()
      for i in countdown(walked.len - 2, 0):
        back()
        pass()
        check place() == walked[i]
    # Nothing before the contents' first leaf: the arrow held stays there.
    send("back", %*{"direction": "prev"})
    check not went().home

  test "Up is the contents from any page of a chapter, and stands nowhere else":
    for chapter in ["*favourites", "Games", "Weather"]:
      wear("layout-contents")
      saveLayoutState("layout-contents", %*{"chapter": chapter})
      home("layout-contents")
      let page = pass()
      if chapter == "Games" and existsEnv("FRAMEOS_LAYOUT_SHOTS"):
        page.writeFile(getEnv("FRAMEOS_LAYOUT_SHOTS") / "up.png")
      touch(100, H - 30) # "Prev", a dot, "Up"
      pass()
      check layoutState(){"chapter"}.getStr() == ""
      check went().scene == ""

  test "the list asked for is the contents from any leaf":
    let looped = newEventLoop(EventHost(
      requestRender: proc() = discard,
      selectScene: proc(payload: JsonNode): bool = true,
      log: proc(entry: JsonNode) = discard,
      sceneFor: proc(id: Option[SceneId]): FrameScene = shown,
      runScene: proc(scene: FrameScene, event: string, payload: JsonNode) = send(event, payload)), config)
    proc ask(payload: JsonNode) =
      looped.enqueue(eoEventMap, "sceneSwitcher", copy(payload))
      discard looped.drain()
    for payload in [%*{}, %*{"stay": true}]:
      wear("layout-contents")
      saveLayoutState("layout-contents", %*{"chapter": "Games", "leaf": 0, "menu": "chess"})
      home("layout-contents")
      ask(payload)
      pass()
      check layoutState(){"chapter"}.getStr() == "" and layoutState(){"menu"}.getStr() == ""
      check not went().home
      # On the contents: back to the scene, but a Home key stays.
      ask(payload)
      check went().home == not payload.hasKey("stay")
    wear("layout-contents")
    saveLayoutState("layout-contents", %*{"chapter": "Games", "leaf": 3})
    home("layout-contents")
    send("back", %*{"home": true})
    pass()
    check layoutState(){"chapter"}.getStr() == "" and layoutState(){"leaf"}.getInt() == 0
    # And from there a swipe back is the scene.
    send("back")
    check went().home

  test "go home over a scene is the contents, not the chapter it was picked from":
    var chosen: JsonNode
    let looped = newEventLoop(EventHost(
      requestRender: proc() = discard,
      selectScene: proc(payload: JsonNode): bool = (chosen = payload; true),
      sceneListens: proc(scene: FrameScene, event: string): bool = sceneListensTo(scene, event),
      log: proc(entry: JsonNode) = discard,
      sceneFor: proc(id: Option[SceneId]): FrameScene = shown,
      runScene: proc(scene: FrameScene, event: string, payload: JsonNode) =
        runEvent(scene, ExecutionContext(scene: scene, event: event, payload: payload, loopIndex: 0, loopKey: ".",
          nextSleep: -1))), config)
    # A Home key's `stay` alone keeps the chapter, as before.
    for (payload, chapter) in [(%*{"stay": true}, "Games"), (%*{"stay": true, "home": true}, "")]:
      wear("layout-contents")
      saveLayoutState("layout-contents", %*{"chapter": "Games", "leaf": 0})
      show("cards")
      chosen = nil
      looped.enqueue(eoVoice, "sceneSwitcher", copy(payload))
      discard looped.drain()
      check chosen{"sceneId"}.getStr() == SceneSwitcherId
      check layoutState(){"chapter"}.getStr() == chapter

  test "words spoken into the layout's own field are typed once":
    let before = frameSettingsRead
    defer: frameSettingsRead = before
    frameSettingsRead = proc(): JsonNode {.gcsafe.} = %*{"wifi": {}}
    wear("layout-contents")
    home("layout-contents")
    touch(140, H - 30) # "Settings", a dot, "Search"
    pass()
    check keyboardShown("layout-contents")
    var
      list = "["
      keyboard = false
    uiScreen([SceneSwitcherId, "layout-contents"], list, keyboard)
    var field = ""
    for item in parseJson(list & "]"):
      if item["do"].getStr() == "type" and item{"focus"}.getBool(): field = item["id"].getStr()
    check field.endsWith(":layout-contents")
    send("uiAction", %*{"target": field, "do": "type", "text": "Che"})
    pass()
    check layoutState(){"query"}.getStr() == "Che"
    # "Clear the field": an empty text over all it says.
    send("uiAction", %*{"target": field, "do": "set", "text": ""})
    pass()
    check layoutState(){"query"}.getStr() == ""

  test "the way back from a scene is the chapter it was opened from":
    proc back(chapter: string, leaf: int, scene: string): (string, int) =
      ## Where the list opens after `scene`, picked with that page open.
      wear("layout-contents")
      saveLayoutState("layout-contents", %*{"chapter": chapter, "leaf": leaf})
      show(scene)
      let state = copy(layoutState())
      saveLayoutState("layout-contents", state)
      home("layout-contents")
      (layoutState(){"chapter"}.getStr(), layoutState(){"leaf"}.getInt())
    discard favouriteScenes("""["dawn", "morning"]""")
    defer: discard favouriteScenes("[]")
    check back("Games", 1, "cards") == ("Games", 1)
    check back("*favourites", 0, "morning") == ("*favourites", 0)
    check back("", 1, "plans") == ("", 1) # picked in the search, or anywhere else
    # Another scene than one of that chapter: the contents, from the top.
    check back("Games", 1, "tick") == ("", 0)
    check back("*favourites", 0, "tick") == ("", 0)

  test "the Scene store is the first favourite where the frame has it":
    let listing = windowSceneListing
    defer: windowSceneListing = listing
    discard favouriteScenes("""["chess"]""")
    defer: discard favouriteScenes("[]")
    windowSceneListing = proc(): JsonNode {.closure, gcsafe.} =
      result = newJArray()
      for (id, name, category) in Scenes: result.add %*{"id": id, "name": name, "category": category}
      result.add %*{"id": "a-copy", "name": "Scene store", "category": "System"}
    wear("layout-contents")
    saveLayoutState("layout-contents", %*{"chapter": "*favourites"})
    home("layout-contents")
    touch(100, 150)
    check went().scene == "a-copy"
    touch(100, 200)
    check went().scene == "chess"
    # Its menu has Open alone: where another's second stands is beside it.
    hold(100, 150)
    pass()
    check layoutState(){"menu"}.getStr() == "a-copy"
    touch(100, 255)
    pass()
    check layoutState(){"menu"}.getStr() == ""
    check favourites() == %*["chess"]

  test "icons stand before the names, unless switched off":
    let listing = windowSceneListing
    defer: windowSceneListing = listing
    windowSceneListing = proc(): JsonNode {.closure, gcsafe.} =
      result = newJArray()
      for (id, name, category) in Scenes: result.add %*{"id": id, "name": name, "category": category}
      result[5]["icon"] = %"M0 0H24V24H0Z" # Chess
    proc inked(image: Image, y: int): bool =
      ## A solid square at the start of the line at `y`, where an icon is.
      result = true
      for x in 42 ..< 60:
        if image[x, y].r > 60: result = false
    wear("layout-contents")
    saveLayoutState("layout-contents", %*{"chapter": "Games"})
    home("layout-contents")
    layoutState()["icons"] = %false
    check not inked(pass(), 150)
    layoutState()["icons"] = %true
    let page = pass()
    # Cards has none: nothing drawn for it.
    check inked(page, 150) and not inked(page, 200)

  test "the scene that is open has its name underlined in its chapter":
    proc under(scene: string): tuple[chess, cards: bool] =
      ## Which name of the chapter differs from the chapter with none open.
      wear("layout-contents")
      saveLayoutState("layout-contents", %*{"chapter": "Games"})
      show(scene)
      check layoutState(){"opened"}.getStr() == scene
      saveLayoutState("layout-contents", copy(layoutState()))
      home("layout-contents")
      let marked = pass()
      layoutState()["opened"] = %""
      let plain = pass()
      for y in 130 ..< 220:
        for x in 0 ..< W:
          if marked[x, y] != plain[x, y]:
            if y < 175: result.chess = true else: result.cards = true
    check under("chess") == (true, false)
    check under("cards") == (false, true)

  test "and its chapter on the contents, the favourites never":
    discard favouriteScenes("""["chess"]""")
    defer: discard favouriteScenes("[]")
    wear("layout-contents")
    saveLayoutState("layout-contents", %*{"opened": "chess"})
    home("layout-contents")
    let marked = pass()
    layoutState()["opened"] = %""
    let plain = pass()
    var lines: set[uint8]
    for y in 130 ..< H - 60:
      for x in 0 ..< W:
        if marked[x, y] != plain[x, y]: lines.incl uint8((y - 125) div 50)
    check lines == {3'u8} # Favourites, Calendars, Clocks, Games

  test "it stays open however long nobody touches it":
    wear("layout-contents")
    home("layout-contents")
    for _ in 0 ..< 70: pass() # a minute each
    let there = went()
    check not there.home and there.scene == ""

  test "the foot says the signal and the battery, and nothing the frame cannot tell":
    defer:
      hostWifiRssi = 0
      hostBatteryPercent = -1
      hostBatteryCharging = -1
    wear("layout-contents")
    proc foot(rssi, percent, charging: int): string =
      hostWifiRssi = rssi
      hostBatteryPercent = percent
      hostBatteryCharging = charging
      show("cards")
      let canvas = pass()
      if existsEnv("FRAMEOS_LAYOUT_SHOTS"):
        canvas.writeFile(getEnv("FRAMEOS_LAYOUT_SHOTS") / "contents " & $rssi & " " & $percent & " " & $charging & ".png")
      for y in H - 30 ..< H:
        for x in W div 2 ..< W: result.add char(canvas.getPixel(canvas.dataIndex(x, y)).r)
    let feet = [foot(0, -1, -1), foot(-50, -1, -1), foot(-80, -1, -1), foot(1, -1, -1), foot(-50, 90, 0),
      foot(-50, 20, 0), foot(-50, 90, 1)]
    for i in 0 ..< feet.len:
      for j in 0 ..< i: check feet[i] != feet[j]

  test "the time ends the foot where the screen can turn it, and nowhere else":
    defer:
      boardPanelFast = false
      hostBatteryPercent = -1
    hostBatteryPercent = 64
    proc rightmost(fast: bool, hours: bool): string =
      ## The end of the foot, as wide as "23:59" and no wider.
      boardPanelFast = fast
      wear("layout-contents")
      saveLayoutState("layout-contents", %*{"twentyFourHour": hours})
      show("cards")
      let canvas = pass()
      if existsEnv("FRAMEOS_LAYOUT_SHOTS"):
        canvas.writeFile(getEnv("FRAMEOS_LAYOUT_SHOTS") / "foot " & $fast & " " & $hours & ".png")
      for y in H - 26 ..< H:
        for x in W - 60 ..< W: result.add char(canvas.getPixel(canvas.dataIndex(x, y)).r)
    let slow = rightmost(false, true)
    let wait = shown.refreshInterval
    check wait > 60 # a slow screen waits for the scene
    check rightmost(true, true) != slow
    # Up again as the minute turns.
    check shown.refreshInterval <= 60
    check rightmost(true, false) != slow

  test "the line is at the foot of a scene, or at its head":
    proc inkAt(canvas: Image, top: bool): int =
      ## Dark pixels in the rows the line would take: the scene is all grey.
      let first = if top: 0 else: H - 28
      for y in first ..< first + 28:
        for x in 0 ..< W:
          if canvas.getPixel(canvas.dataIndex(x, y)).r < 60: inc result
    for at in ["", "bottom", "top"]:
      wear("layout-contents")
      if at.len > 0: saveLayoutState("layout-contents", %*{"lineAt": at})
      show("cards")
      let canvas = pass()
      if existsEnv("FRAMEOS_LAYOUT_SHOTS"):
        canvas.writeFile(getEnv("FRAMEOS_LAYOUT_SHOTS") / "line at " & at & ".png")
      check (canvas.inkAt(true) > 50) == (at == "top")
      check (canvas.inkAt(false) > 50) == (at != "top")

  test "zoomed in, the room around the names gives way":
    let before = config.renderScale
    defer:
      config.renderScale = before
      boardPanelFast = false
      hostBatteryPercent = -1
      hostWifiRssi = 0
    boardPanelFast = true
    hostBatteryPercent = 80
    hostWifiRssi = -50
    proc left(image: Image): int =
      ## The first column with ink in it.
      for x in 0 ..< W:
        for y in 0 ..< H:
          if image.getPixel(image.dataIndex(x, y)).r < 100: return x
    proc lineTall(image: Image): int =
      ## The rows of a scene's line at its foot, under its rule: a grey one.
      for y in countdown(H - 1, 0):
        let c = image.getPixel(image.dataIndex(2, y)).r
        if c < 200:
          check c.int in 120 .. 136
          return H - 1 - y
    var tall: seq[int]
    for scale in [1.0, 1.25, 1.5, 2.0, 2.5, 3.0]:
      config.renderScale = scale
      wear("layout-contents")
      home("layout-contents")
      let index = pass()
      show("cards")
      let scene = pass()
      if existsEnv("FRAMEOS_LAYOUT_SHOTS"):
        index.writeFile(getEnv("FRAMEOS_LAYOUT_SHOTS") / "index " & $scale & ".png")
        scene.writeFile(getEnv("FRAMEOS_LAYOUT_SHOTS") / "scene " & $scale & ".png")
      check index.left <= 42 # as much as at 1x, no more (64 px at 2.5x once)
      tall.add scene.lineTall
    check tall[0] in 34 .. 44 # 29 once
    for i in 1 ..< tall.len: check tall[i] >= tall[i - 1] - 3

  test "Settings opens the frame page, and only where there is one":
    proc tapped(x = 60, y = H - 30): JsonNode =
      ## What a tap at the bottom left, or at `x` and `y`, sends.
      wear("layout-contents")
      home("layout-contents")
      touch(x, y)
      while true:
        let (ok, message) = eventChannel.tryRecv()
        if not ok: break
        if message[1] == "sceneSettings": result = message[2]
    let before = frameSettingsRead
    defer: frameSettingsRead = before
    frameSettingsRead = nil
    check tapped().isNil
    check tapped(100, 60).isNil
    frameSettingsRead = proc(): JsonNode {.gcsafe.} = %*{"wifi": {}}
    check tapped(){"page"}.getStr() == "frame"
    # The title and the time open the layout's own.
    check tapped(100, 60){"page"}.getStr() == "layout"
    check tapped(W - 80, 60){"page"}.getStr() == "layout"
    # A key's walk starts at the chapters all the same.
    home("layout-contents")
    press("next")
    press("primary")
    pass()
    check layoutState(){"chapter"}.getStr() == "*favourites"
    # The first line is the first chapter still, not Settings.
    home("layout-contents")
    touch(100, 150)
    pass()
    check layoutState(){"chapter"}.getStr() == "*favourites"

  test "a name held is made a favourite, which come first and by their own pages":
    proc shot(name: string): string =
      let canvas = pass()
      if existsEnv("FRAMEOS_LAYOUT_SHOTS"): canvas.writeFile(getEnv("FRAMEOS_LAYOUT_SHOTS") / name & ".png")
      for y in 0 ..< H:
        for x in 0 ..< W: result.add char(canvas.getPixel(canvas.dataIndex(x, y)).r)
    discard favouriteScenes("[]")
    wear("layout-contents")
    saveLayoutState("layout-contents", %*{"chapter": "Games"})
    home("layout-contents")
    let bare = shot("games")
    hold(100, 200) # Chess, Cards, Maze
    discard shot("menu")
    check layoutState(){"menu"}.getStr() == "cards"
    check went().scene == ""
    touch(100, 700) # beside it: shut, and nothing under it pressed
    check shot("shut") == bare
    hold(100, 200)
    pass()
    send("back") # the menu's alone
    pass()
    check layoutState(){"menu"}.getStr() == "" and layoutState(){"chapter"}.getStr() == "Games"
    for (line, id) in [(200, "cards"), (150, "chess")]:
      hold(100, line)
      pass()
      touch(100, line + 105) # the menu's second
      pass()
      check favourites().elems[^1].getStr() == id
    check shot("starred") != bare
    send("back", %*{"home": true})
    pass()
    touch(100, 150) # Favourites
    discard shot("favourites")
    touch(100, 150) # in the order they were picked
    check went().scene == "cards"
    hold(100, 150)
    pass()
    touch(100, 255)
    discard shot("fewer")
    check favourites() == %*["chess"]
    # One the frame does not have is kept, and not listed.
    discard favouriteScenes("""["gone", "chess"]""")
    pass()
    touch(100, 150)
    check went().scene == "chess"
    discard favouriteScenes("[]")
    discard shot("none")
