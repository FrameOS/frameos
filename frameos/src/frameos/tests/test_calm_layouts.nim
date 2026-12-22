import std/[json, options, os, strutils, tables, times, unittest]
import pixie
import ../channels
import ../events_gen
import ../interpreter
import ../layout_choice
import ../scene_rhythm
import ../types
import ../js_runtime/app_runtime
import frameos/scene_listing
from system/apps import systemSceneExport
import ./repo_scenes

# The layouts with a home of their own (docs/scene-layouts.md "A home of its
# own") and the Fridge note, as the frame runs the samples: used as a person
# would, by keys and by touch, on an upright pocket reader's 480 x 800.

const
  W = 480
  H = 800
  Samples = currentSourcePath().parentDir / "../../../../repo/scenes/samples"

var problems: seq[string]
let config = FrameConfig(name: "calm", mode: "embedded", width: W, height: H, rotate: 0, scalingMode: "cover",
  device: "EPD_4in26", settings: %*{}, saveAssets: %*false, assetsPath: getTempDir() / "frameos-calm-assets")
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
block:
  # A picture that asks for the whole panel, as the photo scenes do.
  let photo = plain("photo", "Photo", "Photos")
  photo["settings"]["fullScreen"] = %true
  all.add photo
for folder in ["Shortlist", "One question", "Contents", "Day in parts", "Fridge note"]:
  for scene in repoScenes(Samples / (folder & " layout") / "scenes.json"): all.add scene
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

proc show(id: string) =
  shown = init(id.SceneId, config, logger, %*{})
  pass()

proc home(layout: string) =
  shown = systemSceneExport(SceneSwitcherId).init(SceneSwitcherId.SceneId, config, logger, %*{})
  send("setCurrentScene", %*{"state": {"from": "tick", "layout": {"sceneId": layout}}})
  pass()
  discard went()
  check shown.wornLayout.standsIn

proc wear(layout: string) =
  saveLayoutState(layout, %*{})
  favouriteScenes(%*{"ids": []})
  rhythmClockOverride = 1000.0
  problems.setLen(0)
  chooseLayout(layout)

suite "layouts with a home of their own":
  teardown:
    chooseLayout("")

  test "Shortlist: the favourites as words, and everything a press away":
    wear("layout-shortlist")
    favouriteScenes(%*{"ids": ["chess", "album", "gone"]})
    home("layout-shortlist")
    press("primary")
    check went().scene == "chess"
    press("next")
    press("primary")
    check went().scene == "album"
    press("next")
    press("primary")
    pass()
    check layoutState(){"page"}.getStr() == "all"
    check not shown.wornLayout.standsIn
    # Back from either is the scene, and the next time it is the words again.
    send("back")
    check went().home
    home("layout-shortlist")
    send("back")
    check went().home

  test "One question: yes opens it, an arrow asks the next, and it learns":
    wear("layout-one-question")
    show("cards")
    show("chess")
    show("cards")
    check layoutState(){"habits", "last"}.getStr() == "cards"
    # A render more of the same scene is no visit.
    let before = $layoutState(){"habits"}
    pass()
    check $layoutState(){"habits"} == before
    home("layout-one-question")
    # Not the scene just left: the next most opened.
    press("primary")
    check went().scene == "chess"
    press("next")
    pass()
    check layoutState(){"asked"}.getInt() == 1
    press("prev")
    pass()
    press("primary")
    check went().scene == "chess"
    for _ in 0 ..< 9: press("next")
    pass()
    press("primary")
    pass()
    check not shown.wornLayout.standsIn

  test "Contents: a chapter opens on its scenes, and one of a single page is that page":
    wear("layout-contents")
    show("cards")
    check shown.wornLayout.slots.len == 1 and shown.wornLayout.slots[0].visible[3] < H
    home("layout-contents")
    # Calendars & agendas, Clocks & time, Games, Notes & tools, ...
    press("primary")
    check went().scene == "plans"
    press("next")
    press("next")
    press("primary")
    pass()
    check layoutState(){"chapter"}.getStr() == "Games"
    # The keys' ring keeps its place down the page: the third line.
    press("primary")
    pass()
    check went().scene == "maze"
    send("back")
    pass()
    check layoutState(){"chapter"}.getStr() == ""
    check not went().home
    send("back")
    check went().home

  test "Day in parts: it turns once when a part begins, and a scene picked by hand stays":
    wear("layout-day-in-parts")
    let picks = %*["cards", "cards", "cards", "cards", "cards"]
    # Just put on: the scene showing stays.
    show("tick")
    check went().scene == ""
    check layoutState(){"day", "turned"}.getStr().len > 0
    # The part before this one, a wake later.
    layoutState()["day"] = %*{"turned": "2020-1-1 0", "picks": picks}
    pass()
    check went().scene == "cards"
    pass()
    check went().scene == ""
    check savedLayoutState("layout-day-in-parts"){"day", "picks"} == picks
    # Turned off, it only keeps the plan.
    layoutState()["turn"] = %false
    layoutState()["day"] = %*{"turned": "2020-1-1 0", "picks": picks}
    pass()
    check went().scene == ""

  test "Day in parts: a part held gets another scene":
    wear("layout-day-in-parts")
    home("layout-day-in-parts")
    send("longPress", %*{"x": 240, "y": 90, "pointerId": 0, "pointerType": "touch"})
    pass()
    check layoutState(){"pick"}.getInt() == 0
    press("primary") # by name: Album
    pass()
    check layoutState(){"pick"}.getInt() == -1
    check savedLayoutState("layout-day-in-parts"){"day", "picks"}[0].getStr() == "album"
    check shown.wornLayout.standsIn

proc finger(points: varargs[(int, int)]) =
  for i, (x, y) in points:
    send(if i == 0: "pointerDown" else: "pointerMove",
      %*{"x": x, "y": y, "pointerId": 0, "pointerType": "touch", "button": 0, "buttons": 1})
  let (x, y) = points[^1]
  send("pointerUp", %*{"x": x, "y": y, "pointerId": 0, "pointerType": "touch", "button": 0, "buttons": 0})

proc ink(canvas: Image): int =
  for y in H * 2 div 3 + 20 ..< H - 80:
    for x in 20 ..< W - 80:
      if canvas.getPixel(canvas.dataIndex(x, y)).r < 60: inc result

suite "the Fridge note":
  teardown:
    chooseLayout("")

  test "what is written stays under every scene, is torn off, and put back":
    wear("layout-fridge-note")
    show("tick")
    check pass().ink == 0
    finger((100, 640), (140, 700), (180, 640), (220, 700))
    let written = pass().ink
    check written > 100
    check savedLayoutState("layout-fridge-note"){"note", "strokes"}.len == 1
    # Another scene, a layout made afresh as after a sleep.
    shown = nil
    show("album")
    check pass().ink == written
    # Off at the corner, and back again.
    finger((W - 10, H - 10))
    check pass().ink == 0
    finger((W - 10, H - 10))
    check pass().ink == written
    check savedLayoutState("layout-fridge-note"){"note", "strokes"}.len == 1

  test "a picture that fills the screen gets the slip too, unless told not to":
    proc slip(canvas: Image): bool =
      # Its edge and its paper, where the picture's grey would be.
      canvas.getPixel(canvas.dataIndex(20, H - 6)).r > 200
    wear("layout-fridge-note")
    show("photo")
    check pass().slip
    saveLayoutState("layout-fridge-note", %*{"aside": true})
    show("photo")
    check not pass().slip
    show("tick")
    check pass().slip
