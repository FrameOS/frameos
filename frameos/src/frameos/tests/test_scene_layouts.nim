import std/[json, options, tables, unittest, os, strutils, times]
import pixie
import ../channels
import ../event_loop
import ../events
import ../events_gen
import ../interpreter
import ../layout_choice
import ../scene_rhythm
import ../types
import ../ui/events as ui_events
from ../ui/keyboard import keyboardBox
from ../ui/layout import frameKeyboard
from ../utils/image import panelToScenePoint
import ../js_runtime/app_runtime
from ../js_runtime/runtime import cleanupSceneJs
from ../ui/events import uiListens
import frameos/scene_listing
from system/apps import systemSceneExport
import ./repo_scenes

# Layouts, <yield /> and <Scene> (docs/scene-layouts.md), and the pass the
# canvas keeps for free. Each panel counts its runs in its state.

const
  W = 40
  H = 40

proc panel(id, hex: string, interval: float, extra = ""): string =
  """{"id": "$1", "name": "$1", "settings": {"execution": "interpreted", "refreshInterval": $3, "backgroundColor": "#000000"$4},
    "fields": [], "apps": {},
    "nodes": [{"id": "1", "type": "event", "data": {"keyword": "render"}},
      {"id": "2", "type": "app", "data": {"keyword": "render/color", "config": {"color": "$2"}}},
      {"id": "3", "type": "app", "data": {"keyword": "logic/setAsState", "config": {"stateKey": "runs", "debugLog": "false"}}},
      {"id": "4", "type": "code", "data": {"codeJS": "(state.runs || 0) + 1", "codeArgs": [],
        "codeOutputs": [{"name": "valueJson", "type": "json"}]}}],
    "edges": [{"id": "1", "source": "1", "sourceHandle": "next", "target": "2", "targetHandle": "prev"},
      {"id": "2", "source": "2", "sourceHandle": "next", "target": "3", "targetHandle": "prev"},
      {"id": "3", "source": "4", "sourceHandle": "fieldOutput", "target": "3", "targetHandle": "fieldInput/valueJson"}]}""" % [id, hex, $interval, extra]

proc splitScene(id, top, bottom: string, interval: float): string =
  ## A generated split with a scene in each row: what stays on the canvas.
  """{"id": "$1", "name": "$1", "settings": {"execution": "interpreted", "refreshInterval": $4,
    "backgroundColor": "#00ff00", "splitScreenLayout": {"root": {}}},
    "fields": [], "apps": {},
    "nodes": [{"id": "1", "type": "event", "data": {"keyword": "render"}},
      {"id": "2", "type": "app", "data": {"keyword": "render/split", "config": {"rows": 2, "columns": 1, "margin": "0", "gap": "0"}}},
      {"id": "3", "type": "scene", "data": {"keyword": "$2", "config": {}}},
      {"id": "4", "type": "scene", "data": {"keyword": "$3", "config": {}}}],
    "edges": [{"id": "1", "source": "1", "sourceHandle": "next", "target": "2", "targetHandle": "prev"},
      {"id": "2", "source": "2", "sourceHandle": "field/render_functions[1][1]", "target": "3", "targetHandle": "prev"},
      {"id": "3", "source": "2", "sourceHandle": "field/render_functions[2][1]", "target": "4", "targetHandle": "prev"}]}""" % [id, top, bottom, $interval]

proc jsxScene(id, source: string, interval: float, extraSettings = "", extra = ""): string =
  let app = %*{"origin": "jsxUi", "name": "ui", "category": "data", "version": "1.0.0", "fields": [],
    "output": [{"name": "image", "type": "image"}], "sources": {"app.tsx": source,
      "config.json": $(%*{"name": "ui", "category": "data", "output": [{"name": "image", "type": "image"}], "fields": []})}}
  """{"id": "$1", "name": "$1", "settings": {"execution": "interpreted", "refreshInterval": $2, "backgroundColor": "#000000"$3},
    "fields": [], "apps": {"jsxUi": $4}$5,
    "nodes": [{"id": "1", "type": "event", "data": {"keyword": "render"}},
      {"id": "2", "type": "app", "data": {"keyword": "jsxUi", "config": {}}},
      {"id": "3", "type": "app", "data": {"keyword": "render/image", "config": {"placement": "stretch"}}}],
    "edges": [{"id": "1", "source": "1", "sourceHandle": "next", "target": "3", "targetHandle": "prev"},
      {"id": "2", "source": "2", "sourceHandle": "fieldOutput", "target": "3", "targetHandle": "fieldInput/image"}]}""" %
    [id, $interval, extraSettings, $app, extra]

proc withLayout(sceneJson, layoutId: string, state = "{}"): string =
  sceneJson.strip()[0 .. ^2] & """, "layout": {"sceneId": "$1", "state": $2}}""" % [layoutId, state]

# A clock bar's worth of chrome, counting its own runs.
const chromeUi = """
export function get(app) {
  frameos.setState("runs", (app.state.runs || 0) + 1)
  return (
    <div className="flex flex-col w-full h-full">
      <div className="h-[20px] bg-[#ff0000]" />
      <yield />
    </div>
  )
}
"""

# A taskbar's worth of asking: the name of the scene inside, and two buttons
# that send events, one a scene may send and one it may not.
const taskbarUi = """
export function get(app) {
  frameos.setState("named", app.frame.sceneName)
  frameos.setState("uiRuns", (app.state.uiRuns || 0) + 1)
  frameos.setNextSleep(30)
  return (
    <div className="flex flex-col w-full h-full">
      <yield />
      <div className="flex h-[10px]">
        <div className="flex-1 bg-white" onClick={() => frameos.dispatch('sceneSwitcher')} />
        <div className="flex-1 bg-black" onClick={() => frameos.dispatch('reboot')} />
      </div>
    </div>
  )
}
"""

# A home of its own in the scene list's place (docs/scene-layouts.md "A home
# of its own"): the list only when asked, two things to press, a page `back`
# leaves first, and what it keeps on disk.
const homeUi = """
export function onEvent(app, context) {
  if (context.event === 'forward' && app.state.paging) {
    frameos.setState('turned', context.payload.direction + ' ' + context.payload.role)
    return true
  }
  if (context.event !== 'back' || !app.state.page) return false
  frameos.setState('page', false)
  return true
}
export function get(app) {
  if (!app.frame.systemScene || app.state.all) return <yield />
  frameos.setState('loved', app.frame.favourites || 'none')
  const pick = (name) => {
    frameos.setState('picked', name)
    frameos.setState('kept', { name })
    frameos.setState('loose', name)
    frameos.setState('title', name)
  }
  return (
    <div className="flex flex-col w-full h-full bg-white">
      <div className="h-[20px] bg-[#ff0000]" onClick={() => pick('first')} />
      <div className="h-[20px] bg-[#0000ff]" onClick={() => pick('second')} />
    </div>
  )
}
"""

# Two scenes side by side under a bar, counting the UI's own runs.
const twoScenesUi = """
export function get(app) {
  frameos.setState("uiRuns", (app.state.uiRuns || 0) + 1)
  return (
    <div className="flex flex-col w-full h-full bg-white">
      <div className="h-[10px] bg-black" />
      <div className="flex flex-1">
        <Scene id="tests/child" />
        <Scene id="tests/fastChild" />
      </div>
    </div>
  )
}
"""

# Two scenes that never wake the scene holding them.
const quietScenesUi = twoScenesUi.replace("<Scene id=\"tests/child\" />", "<Scene id=\"tests/child\" wakes={false} />")
  .replace("<Scene id=\"tests/fastChild\" />", "<Scene id=\"tests/fastChild\" wakes={false} />")

# The same with something painted over the first of them.
const coveredSceneUi = """
export function get(app) {
  return (
    <div className="relative w-full h-full bg-white">
      <div className="absolute inset-0 flex"><Scene id="tests/child" /></div>
      <div className="absolute top-[30px] left-[5px] w-[10px] h-[5px] bg-black" />
    </div>
  )
}
"""

# A scene that holds a copy of itself for a part drawn on its own rhythm
# (Internet radio's levels): the part paints cells 20 times a second, the rest
# once a second; the part holds a copy too, which must not be made. `bare`
# holds itself with no props, which is the scene itself and draws nothing.
const selfCopyUi = """
export function get(app, context) {
  if (app.state.part === 'bar') {
    frameos.setState("runs", (app.state.runs || 0) + 1)
    frameos.setNextSleep(0.05)
    const w = context.imageWidth, h = context.imageHeight
    if (app.state.again) return <div className="flex w-full h-full"><Scene id={app.frame.sceneId} part="again" /></div>
    return frameos.pixels(new Uint8Array(w * h).fill(1), [0x000000, 0x0000ff], { width: w, height: h })
  }
  frameos.setState("uiRuns", (app.state.uiRuns || 0) + 1)
  frameos.setNextSleep(1)
  return (
    <div className="flex flex-col w-full h-full bg-white">
      <div className="h-[20px]" />
      <div className="flex h-[20px]">
        {app.state.bare ? <Scene id={app.frame.sceneId} /> : <Scene id={app.frame.sceneId} part="bar" />}
      </div>
    </div>
  )
}
"""

# A window behind another (a picture: something is painted over it) beside the
# one in front (a hole), counting the UI's own runs.
const pictureAndHoleUi = """
export function get(app) {
  frameos.setState("uiRuns", (app.state.uiRuns || 0) + 1)
  return (
    <div className="relative w-full h-full bg-white">
      <div className="absolute left-0 top-0 w-[20px] h-[40px] flex"><Scene id="tests/child" /></div>
      <div className="absolute left-[5px] top-[30px] w-[10px] h-[5px] bg-black" />
      <div className="absolute left-[20px] top-0 w-[20px] h-[40px] flex"><Scene id="tests/fastChild" /></div>
    </div>
  )
}
"""

const escapingUi = """
export function get(app) {
  if (app.frame.systemScene) return <yield />
  return (
    <div className="flex flex-col w-full h-full">
      <div className="h-[20px] bg-white" />
      <yield />
    </div>
  )
}
"""

# A layout that gives the scene the whole panel while its keyboard is up.
const typingLayoutUi = """
export function get(app) {
  if (app.frame.typing) return <yield />
  return (
    <div className="flex flex-col w-full h-full">
      <div className="h-[20px] bg-white" />
      <yield />
    </div>
  )
}
"""

# A bar layout that gives a scene asking for the whole panel all of it.
const fullScreenLayoutUi = """
export function get(app) {
  frameos.setState("heardFull", app.frame.fullScreen === true)
  if (app.frame.fullScreen) return <yield />
  return (
    <div className="flex flex-col w-full h-full">
      <div className="h-[20px] bg-white" />
      <yield />
    </div>
  )
}
"""

proc withFullScreenField(sceneJson, value: string): string =
  ## A public boolean with role fullScreen, as the reader samples carry.
  sceneJson.replace(""""fields": []""", """"fields": [{"name": "full", "type": "boolean", "label": "Full screen",
    "value": "$1", "access": "public", "persist": "disk", "role": "fullScreen"}]""" % [value])

const fieldUi = """
export function get(app) {
  return <input className="w-full h-full" />
}
"""

const counterUi = """
let taps = 0
export function get(app) {
  return <div className={`w-full h-full ${taps ? 'bg-green-500' : 'bg-red-500'}`} onClick={() => { taps++ }} />
}
"""

const sceneUi = """
export function get(app) {
  return (
    <div className="flex flex-col w-full h-full bg-white">
      <div className="h-[10px] bg-black" />
      <Scene id="tests/child" title="hello" count={3} />
    </div>
  )
}
"""

const yieldUi = """
export function get(app) {
  return (
    <div className="flex flex-col w-full h-full">
      <div className="h-[20px] bg-white" />
      <yield />
    </div>
  )
}
"""

# Counts its own runs in a state field, so a test can see a pass that did not
# enter it at all.
const countedYieldUi = """
export function get(app) {
  frameos.setState("uiRuns", (app.state.uiRuns || 0) + 1)
  return (
    <div className="flex flex-col w-full h-full">
      <div className="h-[20px] bg-white" />
      <yield />
    </div>
  )
}
"""

const fadedYieldUi = """
export function get(app) {
  return (
    <div className="flex flex-col w-full h-full">
      <div className="h-[20px] bg-white" />
      <div className="flex-1 opacity-50 flex"><yield /></div>
    </div>
  )
}
"""

const coveredYieldUi = """
export function get(app) {
  return (
    <div className="relative w-full h-full">
      <div className="absolute inset-0 flex"><yield /></div>
      <div className="absolute top-[30px] left-[5px] w-[10px] h-[5px] bg-white" />
    </div>
  )
}
"""

# A layout that only moves its hole when told to.
const movingYieldUi = """
export function get(app) {
  return (
    <div className="flex flex-col w-full h-full">
      <div className={app.config.tall ? "h-[30px] bg-white" : "h-[20px] bg-white"} />
      <yield />
    </div>
  )
}
"""

proc listeningScene(id, source, events: string): string =
  let app = %*{"origin": "listener", "name": "listener", "category": "data", "version": "1.0.0", "fields": [],
    "output": [{"name": "image", "type": "image"}], "sources": {"app.tsx": source,
      "config.json": $(%*{"name": "listener", "category": "data", "output": [{"name": "image", "type": "image"}],
        "fields": [], "events": parseJson(events)})}}
  """{"id": "$1", "name": "$1", "settings": {"execution": "interpreted", "refreshInterval": 300, "backgroundColor": "#000000"},
    "fields": [], "apps": {"listener": $2},
    "nodes": [{"id": "1", "type": "event", "data": {"keyword": "render"}},
      {"id": "2", "type": "app", "data": {"keyword": "listener", "config": {}}},
      {"id": "3", "type": "app", "data": {"keyword": "render/image", "config": {"placement": "stretch"}}}],
    "edges": [{"id": "1", "source": "1", "sourceHandle": "next", "target": "3", "targetHandle": "prev"},
      {"id": "2", "source": "2", "sourceHandle": "fieldOutput", "target": "3", "targetHandle": "fieldInput/image"}]}""" %
    [id, $app]

const listenerUi = """
export function get(app) {
  return <div className="w-full h-full bg-black" />
}
export function onEvent(app, context) {
  const heard = app.state.heard || []
  heard.push(context.event + ":" + (context.payload.label || ""))
  frameos.setState("heard", heard)
  return context.payload.label === "redraw"
}
"""

# A <Scene> inside a box that clips, away from the canvas's corner.
const clippedSceneUi = """
export function get(app) {
  return (
    <div className="relative w-full h-full bg-black">
      <div className="absolute left-[10px] top-[10px] w-[20px] h-[20px] overflow-hidden flex">
        <Scene id="tests/tapTarget" />
      </div>
    </div>
  )
}
"""

# The same in a box that scrolls: the scene starts below what shows.
const scrolledSceneUi = """
export function get(app) {
  return (
    <div className="relative w-full h-full bg-black">
      <div className="absolute left-[10px] top-[10px] w-[20px] h-[20px] overflow-y-auto flex flex-col">
        <div className="h-[20px] shrink-0 bg-white" />
        <div className="h-[20px] shrink-0 flex"><Scene id="tests/tapTarget2" /></div>
      </div>
    </div>
  )
}
"""

const listenerYieldUi = """
export function get(app) {
  return (
    <div className="flex flex-col w-full h-full">
      <div className="h-[20px] bg-white" />
      <yield />
    </div>
  )
}
export function onEvent(app, context) {
  return context.payload.label === "redraw"
}
"""

let scenesJson = "[" & [
  panel("tests/chrome", "#ff0000", 1.0),
  jsxScene("tests/layout", chromeUi, 1.0, ""","isLayout": true"""),
  panel("tests/splitContent", "#0000ff", 600.0),
  splitScene("tests/split", "tests/chrome", "tests/splitContent", 300.0),
  panel("tests/content", "#0000ff", 600.0).withLayout("tests/layout"),
  panel("tests/alone", "#0000ff", 600.0).withLayout("tests/nowhere"),
  panel("tests/child", "#00ffff", 500.0),
  jsxScene("tests/embed", sceneUi, 300.0),
  jsxScene("tests/counter", counterUi, 3000.0).withLayout("tests/layout"),
  jsxScene("tests/uiLayout", yieldUi, 300.0, ""","isLayout": true"""),
  panel("tests/inUiLayout", "#0000ff", 600.0).withLayout("tests/uiLayout"),
  panel("tests/styled", "#0000ff", 600.0).withLayout("tests/layout", """{"title": "Mine"}"""),
  jsxScene("tests/holeLayout", countedYieldUi, 1.0, ""","isLayout": true"""),
  panel("tests/inHole", "#0000ff", 600.0).withLayout("tests/holeLayout"),
  panel("tests/fastInHole", "#0000ff", 0.05).withLayout("tests/holeLayout"),
  jsxScene("tests/counter2", counterUi, 3000.0).withLayout("tests/holeLayout"),
  jsxScene("tests/escaping", escapingUi, 1.0, ""","isLayout": true"""),
  jsxScene("tests/typingLayout", typingLayoutUi, 1.0, ""","isLayout": true"""),
  jsxScene("tests/typing", fieldUi, 3000.0).withLayout("tests/typingLayout"),
  jsxScene("tests/fullLayout", fullScreenLayoutUi, 1.0, ""","isLayout": true"""),
  jsxScene("tests/fieldsLayout", yieldUi, 300.0, ""","isLayout": true""").replace("\"fields\": []",
    """"fields": [{"name": "title", "type": "string", "value": "Hello", "access": "public"},
      {"name": "rows", "type": "integer", "value": "3", "access": "public"},
      {"name": "spot", "type": "string", "value": "here", "access": "private"}]"""),
  panel("tests/fullByField", "#0000ff", 600.0).withFullScreenField("true").withLayout("tests/fullLayout"),
  panel("tests/fullBySetting", "#0000ff", 600.0, ""","fullScreen": true""").withLayout("tests/fullLayout"),
  panel("tests/fullFieldOff", "#0000ff", 600.0, ""","fullScreen": true""").withFullScreenField("false").withLayout("tests/fullLayout"),
  panel("tests/notFull", "#0000ff", 600.0).withLayout("tests/fullLayout"),
  panel("tests/fastChild", "#ff00ff", 1.0),
  jsxScene("tests/twoHoles", twoScenesUi, 300.0),
  jsxScene("tests/selfCopy", selfCopyUi, 300.0),
  jsxScene("tests/selfCopyAgain", selfCopyUi.replace("app.state.again", "true"), 300.0),
  jsxScene("tests/selfBare", selfCopyUi.replace("app.state.bare", "true"), 300.0),
  jsxScene("tests/quietHoles", quietScenesUi, 300.0),
  jsxScene("tests/coveredScene", coveredSceneUi, 300.0),
  jsxScene("tests/pictureAndHole", pictureAndHoleUi, 300.0),
  jsxScene("tests/twoHolesInLayout", twoScenesUi, 300.0).withLayout("tests/holeLayout"),
  jsxScene("tests/taskbar", taskbarUi, 1.0, ""","isLayout": true"""),
  panel("tests/inTaskbar", "#0000ff", 600.0).withLayout("tests/taskbar"),
  jsxScene("tests/fadedLayout", fadedYieldUi, 300.0, ""","isLayout": true"""),
  panel("tests/inFaded", "#0000ff", 600.0).withLayout("tests/fadedLayout"),
  jsxScene("tests/coveredLayout", coveredYieldUi, 300.0, ""","isLayout": true"""),
  panel("tests/inCovered", "#0000ff", 600.0).withLayout("tests/coveredLayout"),
  listeningScene("tests/named", listenerUi, """["button"]"""),
  listeningScene("tests/everything", listenerUi, """["*"]"""),
  listeningScene("tests/bothWays", listenerUi, """["*", "pointerMove", "button"]"""),
  listeningScene("tests/noHandler", """export function get(app) { return <div className="w-full h-full" /> }""", """["button"]"""),
  listeningScene("tests/layoutHears", listenerUi, """["button"]""").replace(""""refreshInterval": 300""", """"refreshInterval": 300, "isLayout": true"""),
  panel("tests/wearsListener", "#0000ff", 600.0).withLayout("tests/layoutHears"),
  jsxScene("tests/tapTarget", counterUi, 3000.0),
  jsxScene("tests/tapTarget2", counterUi, 3000.0),
  jsxScene("tests/clippedScene", clippedSceneUi, 300.0),
  jsxScene("tests/scrolledScene", scrolledSceneUi, 300.0),
  listeningScene("tests/holeHears", listenerYieldUi, """["button"]""").replace(""""refreshInterval": 300""", """"refreshInterval": 300, "isLayout": true"""),
  panel("tests/wearsHoleListener", "#0000ff", 600.0).withLayout("tests/holeHears"),
  listeningScene("tests/homeLayout", homeUi, """["back", "forward"]""").replace(""""refreshInterval": 300""", """"refreshInterval": 300, "isLayout": true""")
    .replace(""""fields": [], "apps": {"listener"""", """"fields": [
      {"name": "title", "type": "string", "value": "", "access": "public", "persist": "disk"},
      {"name": "kept", "type": "json", "value": "{}", "access": "private", "persist": "disk"},
      {"name": "loose", "type": "string", "value": "", "access": "private"}], "apps": {"listener""""),
].join(",") & "]"

let parsed = parseInterpretedScenes(scenesJson)
setUploadedInterpretedScenes(parsed)
setUploadedSceneOrder(@["tests/layout".SceneId, "tests/content".SceneId])
resetInterpretedScenes()

var logged: seq[JsonNode] = @[]

let config = FrameConfig(name: "layouts", mode: "rpios", width: W, height: H, rotate: 0,
  scalingMode: "cover", debug: false, settings: %*{}, saveAssets: %*false,
  assetsPath: getTempDir() / "frameos-layout-test-assets")

proc logger(): Logger =
  var l = Logger(frameConfig: config, enabled: true)
  l.log = proc(payload: JsonNode) = logged.add(payload)
  l.enable = proc() = l.enabled = true
  l.disable = proc() = l.enabled = false
  l

var openList: FrameScene

proc newSceneList(): FrameScene =
  ## The scene switcher as a host opens it: the one before let go first, as
  ## every host does at a switch. Kept, each would hold its context in the
  ## system runtime (docs/system-apps.md) until that runtime's ceiling ran out.
  if not openList.isNil:
    forgetSceneGraph(InterpretedFrameScene(openList))
    cleanupSceneJs(InterpretedFrameScene(openList))
  result = systemSceneExport(SceneSwitcherId).init(SceneSwitcherId.SceneId, config, logger(), %*{})
  openList = result

proc newScene(id: string): FrameScene =
  logged = @[]
  init(id.SceneId, config, logger(), %*{})

proc pass(scene: FrameScene, canvas = newImage(W, H)): Image =
  let context = ExecutionContext(scene: scene, event: "render", payload: %*{},
    image: canvas, hasImage: true, loopIndex: 0, loopKey: ".", nextSleep: -1)
  render(scene, context)

proc holeIn(scene: FrameScene): tuple[found: bool, x, y, w, h: int] =
  for slot in scene.slots:
    if slot.hole:
      return (true, slot.x.int, slot.y.int, int(slot.visible[2] - slot.x), int(slot.visible[3] - slot.y))

proc layoutOf(scene: FrameScene): FrameScene =
  scene.wornLayout

proc panelOf(scene: FrameScene, id: string): FrameScene =
  for child in InterpretedFrameScene(scene).sceneNodes.values:
    if child.id.string == id:
      return child

proc runs(scene: FrameScene): int = scene.state{"runs"}.getInt()

proc samePixels(a, b: Image): bool =
  ## What is in them: `data` is a pointer, and two images never share one.
  if a.width != b.width or a.height != b.height:
    return false
  for y in 0 ..< a.height:
    for x in 0 ..< a.width:
      if a[x, y] != b[x, y]:
        return false
  true

proc color(image: Image, x, y: int): ColorRGBX = image.getPixel(image.dataIndex(x, y))

proc colored(hex: string): ColorRGBX = parseHtmlColor(hex).rgbx

suite "layouts":
  setup:
    rhythmClockOverride = 1000.0

  test "a layout's chrome and the scene it wraps render on their own schedules":
    let scene = newScene("tests/content")
    let first = pass(scene)
    let layout = scene.layoutOf
    check first.color(5, 5) == colored("#ff0000")
    check first.color(5, 35) == colored("#0000ff")
    check layout.runs == 1 and scene.runs == 1
    # What a host reads: the chrome is due in a second, the content in ten minutes.
    check abs(scene.refreshInterval - 1.0) < 0.001
    rhythmClockOverride = 1001.0
    let second = pass(scene)
    check layout.runs == 2 and scene.runs == 1
    check second.color(5, 5) == colored("#ff0000")
    check second.color(5, 35) == colored("#0000ff") # from its copy
    # The content's own interval is what schedules it, not the frame's pace.
    rhythmClockOverride = 1500.0
    discard pass(scene)
    check scene.runs == 1
    rhythmClockOverride = 1601.0
    discard pass(scene)
    check scene.runs == 2

  test "a layout takes its parameters from the install":
    let scene = newScene("tests/styled")
    discard pass(scene)
    check scene.layoutOf.state{"title"}.getStr() == "Mine"

  test "a layout that is not on the frame leaves the scene as it is, and says so once":
    let scene = newScene("tests/alone")
    let image = pass(scene)
    check image.color(5, 35) == colored("#0000ff")
    discard pass(scene)
    var said = 0
    for entry in logged:
      if entry{"event"}.getStr() == "layout:missing": inc said
    check said == 1

  test "a layout that is not on the frame is looked for once per scene set, not at every scene start":
    # An ESP32 starts its scene anew at every switch (one scene at a time):
    # after a push it could not take, every start read flash for the old
    # set's layout and logged `layout:missing` (the reTerminal E1004, the
    # hardware bench, 2026-11-16).
    let resident = getInterpretedScenes()
    forgetMissingLayouts() # what the test before found missing
    let savedLoader = sceneLoader
    defer: sceneLoader = savedLoader
    var asked {.global.}: seq[string]
    asked.setLen(0)
    sceneLoader = proc (sceneId: SceneId): bool {.nimcall.} =
      asked.add sceneId.string
      false
    var said = 0
    proc start() =
      let scene = newScene("tests/alone") # a new scene, and a new log
      check pass(scene).color(5, 35) == colored("#0000ff")
      for entry in logged:
        if entry{"event"}.getStr() == "layout:missing": inc said
    for i in 0 ..< 3:
      start()
    check asked == @["tests/nowhere"]
    check said == 1
    # Another scene of the same set made resident (an ESP32's switch).
    replaceInterpretedScenesCache(resident, newSet = false)
    start()
    check asked == @["tests/nowhere"]
    # A new set may hold it: looked for, and said, again.
    replaceInterpretedScenesCache(resident)
    start()
    check asked == @["tests/nowhere", "tests/nowhere"]
    check said == 2

  test "a layout is in no scene order":
    check "tests/layout".SceneId notin sceneOrderSnapshot()
    check "tests/content".SceneId in sceneOrderSnapshot()

  test "a layout shown on its own has nothing to yield":
    let scene = newScene("tests/layout")
    let image = pass(scene)
    check image.color(5, 5) == colored("#ff0000")
    check image.color(5, 35) == rgbx(0, 0, 0, 255)

  test "taps go to the scene under them, in its own coordinates":
    let scene = newScene("tests/counter")
    let red = pass(scene)
    check red.color(5, 35) == colored("#ef4444")
    let tap = %*{"x": 5, "y": 35, "pointerId": 0, "pointerType": "mouse"}
    runEvent(scene, ExecutionContext(scene: scene, event: "tap", payload: tap, loopIndex: 0, loopKey: ".", nextSleep: -1))
    # Its handler ran: the scene is due whatever its interval, and redraws.
    rhythmClockOverride = 1000.01
    let green = pass(scene)
    check green.color(5, 35) == colored("#22c55e")

  test "a layout knows when the scene it wraps has the keyboard up, and can give it all the keyboard leaves":
    forgetTypedKeys()
    let scene = newScene("tests/typing")
    discard pass(scene)
    check not scene.layoutOf.typing
    check scene.layoutOf.holeIn.y == 20
    for (event, buttons) in [("pointerDown", 1), ("pointerUp", 0)]:
      let press = %*{"x": 5, "y": 30, "pointerId": 0, "pointerType": "mouse", "button": 0, "buttons": buttons}
      runEvent(scene, ExecutionContext(scene: scene, event: event, payload: press, loopIndex: 0, loopKey: ".", nextSleep: -1))
    check keyboardShown("tests/typing")
    rhythmClockOverride = 1000.01
    discard pass(scene)
    check scene.layoutOf.typing
    # The keyboard is the frame's, at the bottom of the panel: the layout is
    # laid out above it (test_frame_keyboard.nim).
    check scene.layoutOf.holeIn.y == 0 and scene.layoutOf.holeIn.h == keyboardBox(W, H)[0]

  test "a scene asks its layout for the whole panel, by its field or its setting, and the field wins":
    for (id, full) in [("tests/fullByField", true), ("tests/fullBySetting", true), ("tests/fullFieldOff", false),
        ("tests/notFull", false)]:
      let scene = newScene(id)
      let canvas = pass(scene)
      check scene.layoutOf.wrapsFullScreen == full
      check scene.layoutOf.state{"heardFull"}.getBool() == full
      if full:
        check scene.layoutOf.holeIn.y == 0 and scene.layoutOf.holeIn.h == H
        check canvas.color(5, 5) == colored("#0000ff")
      else:
        check scene.layoutOf.holeIn.y == 20 and scene.layoutOf.holeIn.h == H - 20
        check canvas.color(5, 5) == colored("#ffffff")
      check not ($logged).contains("error")

  test "a change of the full screen field in the scene's settings shows on the next render":
    let scene = newScene("tests/fullByField")
    discard pass(scene)
    check scene.layoutOf.holeIn.y == 0
    # What the scene settings' Save and a control panel send: the public field.
    runEvent(scene, ExecutionContext(scene: scene, event: "setSceneState", payload: %*{"state": {"full": false}},
      loopIndex: 0, loopKey: ".", nextSleep: -1))
    rhythmClockOverride = 1000.01
    var canvas = pass(scene)
    check not scene.layoutOf.wrapsFullScreen
    check scene.layoutOf.holeIn.y == 20
    check canvas.color(5, 5) == colored("#ffffff")
    check canvas.color(5, 30) == colored("#0000ff")
    # As text, the way a form may deliver a boolean.
    runEvent(scene, ExecutionContext(scene: scene, event: "setSceneState", payload: %*{"state": {"full": "true"}},
      loopIndex: 0, loopKey: ".", nextSleep: -1))
    rhythmClockOverride = 1000.02
    canvas = pass(scene)
    check scene.layoutOf.wrapsFullScreen
    check scene.layoutOf.holeIn.y == 0
    check canvas.color(5, 5) == colored("#0000ff")

  test "a layout is told the name of the scene it wraps":
    let scene = newScene("tests/inTaskbar")
    discard pass(scene)
    check scene.layoutOf.state{"named"}.getStr() == "tests/inTaskbar"

  test "one instance of a layout going leaves the taps of another that drew since":
    let first = newScene("tests/inTaskbar")
    discard pass(first)
    let second = newScene("tests/inTaskbar")
    discard pass(second)
    releaseJsAppRuntime(InterpretedFrameScene(first.layoutOf).app)
    check uiListens("tests/taskbar", "tap")
    let tap = %*{"x": 5, "y": 35, "pointerId": 0, "pointerType": "mouse"}
    runEvent(second, ExecutionContext(scene: second, event: "tap", payload: tap, loopIndex: 0, loopKey: ".", nextSleep: -1))
    var sent: seq[string]
    while true:
      let (ok, message) = eventChannel.tryRecv()
      if not ok: break
      sent.add message[1]
    check "sceneSwitcher" in sent

  test "a handler can send what a scene may send, and only that":
    let scene = newScene("tests/inTaskbar")
    discard pass(scene)
    proc tapped(x: int): seq[string] =
      let tap = %*{"x": x, "y": 35, "pointerId": 0, "pointerType": "mouse"}
      runEvent(scene, ExecutionContext(scene: scene, event: "tap", payload: tap, loopIndex: 0, loopKey: ".", nextSleep: -1))
      while true:
        let (ok, message) = eventChannel.tryRecv()
        if not ok: break
        result.add message[1]
    check "sceneSwitcher" in tapped(5)
    check "reboot" notin tapped(35)
    check ($logged).contains("runtimeVerb")

  test "a layout makes the dispatcher build pointer events for the scene inside it":
    # The content has handlers; the top scene's own list does not know that.
    let scene = newScene("tests/counter")
    discard pass(scene)
    check sceneListensTo(scene, "tap")

  test "an event nobody on the way listens for ends the asking":
    # The layout's panel is the scene that wears it: asking round that circle
    # overflowed the stack on every tap an ESP32 had no listener for.
    let scene = newScene("tests/content")
    discard pass(scene)
    check not sceneListensTo(scene, "pointerDown")
    # And a <yield /> in a JSX layout, whose slot is made while it draws.
    let inUi = newScene("tests/inUiLayout")
    discard pass(inUi)
    check not sceneListensTo(inUi, "swipe")

  test "a press on the chrome is not the content's":
    let scene = newScene("tests/counter")
    let before = pass(scene)
    let tap = %*{"x": 5, "y": 5, "pointerId": 0, "pointerType": "mouse"}
    runEvent(scene, ExecutionContext(scene: scene, event: "tap", payload: tap, loopIndex: 0, loopKey: ".", nextSleep: -1))
    rhythmClockOverride = 1000.01
    let after = pass(scene)
    check after.color(5, 35) == before.color(5, 35)

  test "whether a press lands on something goes through the layout":
    # An onClick hears no pointerDown, so the question is put to the last
    # render: the touch beep sounds before anything is delivered.
    let chrome = newScene("tests/inTaskbar")
    discard pass(chrome)
    check pressTakenAt(chrome, 5, 35)
    let content = newScene("tests/counter")
    discard pass(content)
    check pressTakenAt(content, 5, 35)
    check not pressTakenAt(content, 5, 5)

  test "the press map answers as pressTakenAt does, everywhere at once":
    # What a control plane hands a board with its picture (the click before
    # the pull, docs/server-rendering.md "The click"): the first entry a
    # point lands in answers, a point in none is not taken.
    for name in ["tests/inTaskbar", "tests/counter"]:
      let scene = newScene(name)
      let image = pass(scene)
      let map = pressMap(scene, image.width, image.height)
      check map.len > 0
      check map[^1].taken
      for y in countup(0, image.height - 1, 3):
        for x in countup(0, image.width - 1, 3):
          var taken = false
          for entry in map:
            if x.float32 >= entry.box[0] and y.float32 >= entry.box[1] and
                x.float32 < entry.box[2] and y.float32 < entry.box[3]:
              taken = entry.taken
              break
          check taken == pressTakenAt(scene, x, y)

  test "an element's own box is its entry, for a panel to light at the press":
    # docs/realtime-rendering.md "A press shows at once": an LCD's touch task
    # shades the element a finger lands on before any render, by its entry.
    let scene = newScene("tests/counter")
    let image = pass(scene)
    let map = panelPressMap(scene, image.width, image.height, 0, "", 64)
    var elements = 0
    for entry in map:
      if entry.element:
        inc elements
        check entry.taken and not entry.keys
        check entry.x1 - entry.x0 < image.width or entry.y1 - entry.y0 < image.height
    check elements > 0

  test "the press map on the panel answers where a touch lands on the scene":
    # What an ESP32 keeps after each render for its touch task, and what a
    # plane sends a board: the canvas turned back onto the panel, so a press
    # at a panel pixel answers as the scene pixel it is (panelToScenePoint).
    for name in ["tests/inTaskbar", "tests/counter"]:
      let scene = newScene(name)
      let image = pass(scene)
      for rotate in [0, 90, 180, 270]:
        for flip in ["", "horizontal", "both"]:
          let map = panelPressMap(scene, image.width, image.height, rotate, flip, 64)
          check map.len > 0
          let turned = rotate in [90, 270]
          let panelW = if turned: image.height else: image.width
          let panelH = if turned: image.width else: image.height
          for py in countup(0, panelH - 1, 3):
            for px in countup(0, panelW - 1, 3):
              var taken = false
              for entry in map:
                if px >= entry.x0 and py >= entry.y0 and px < entry.x1 and py < entry.y1:
                  taken = entry.taken
                  break
              let at = panelToScenePoint(px, py, panelW, panelH, rotate, flip)
              check taken == pressTakenAt(scene, at.x, at.y)

suite "a canvas that stays":
  var generation = 0'i64
  setup:
    rhythmClockOverride = 1000.0
    generation = 0
    rhythmCanvasGeneration = proc(canvas: Image): int64 {.nimcall, raises: [].} = 0

  teardown:
    rhythmCanvasGeneration = nil

  test "a panel not due is left alone: not run, not copied, not repainted":
    let scene = newScene("tests/split")
    let canvas = newImage(W, H)
    discard pass(scene, canvas)
    let chrome = scene.panelOf("tests/chrome")
    let content = scene.panelOf("tests/splitContent")
    check not content.rhythm.cells.isNil and content.rhythm.cells.next.isNil and content.rhythm.cells.copy.isNil
    # A mark no run would leave: it survives only if nothing draws there.
    canvas[3, 35] = rgbx(9, 9, 9, 255)
    rhythmClockOverride = 1001.0
    discard pass(scene, canvas)
    check chrome.runs == 2 and content.runs == 1
    check canvas[3, 35] == rgbx(9, 9, 9, 255)
    check canvas.color(5, 5) == colored("#ff0000")

  test "a write the render did not make means the canvas no longer counts":
    let scene = newScene("tests/split")
    let canvas = newImage(W, H)
    discard pass(scene, canvas)
    let content = scene.panelOf("tests/splitContent")
    rhythmCanvasGeneration = proc(canvas: Image): int64 {.nimcall, raises: [].} = 7
    rhythmClockOverride = 1001.0
    discard pass(scene, canvas)
    # Repainted: it draws again, its schedule untouched.
    check content.runs == 2
    check abs(content.rhythm.dueAt - 1600.0) < 0.001

  test "the other frame buffer holds the picture when this one is behind":
    let scene = newScene("tests/split")
    let a = newImage(W, H)
    let b = newImage(W, H)
    discard pass(scene, a)
    rhythmClockOverride = 1001.0
    discard pass(scene, b)
    check scene.panelOf("tests/splitContent").runs == 1
    check b.color(5, 35) == colored("#0000ff") # out of the other buffer

  test "a built-in scene drawn over the canvas leaves nothing to keep":
    # Back from the switcher, a panel that is not due must not stay as the
    # switcher's picture: the switcher draws outside the rhythm.
    let scene = newScene("tests/split")
    let canvas = newImage(W, H)
    discard pass(scene, canvas)
    let built = newSceneList()
    discard render(built, ExecutionContext(scene: built, event: "render",
      payload: %*{}, image: canvas, hasImage: true, loopIndex: 0, loopKey: ".", nextSleep: -1))
    rhythmClockOverride = 1001.0
    discard pass(scene, canvas)
    check scene.panelOf("tests/splitContent").runs == 2
    check canvas.color(5, 35) == colored("#0000ff")

suite "the frame's next wake":
  setup:
    rhythmClockOverride = 1000.0
    rhythmHoldFloor = false

  teardown:
    rhythmHoldFloor = false

  test "a layout follows its chrome on a real-time display":
    let scene = newScene("tests/content")
    discard pass(scene)
    check abs(scene.refreshInterval - 1.0) < 0.001

  test "e-paper and deep sleep keep a split's own interval as the fastest it wakes":
    rhythmHoldFloor = true
    let scene = newScene("tests/split")
    discard pass(scene)
    check abs(scene.refreshInterval - 300.0) < 0.001

  test "a <Scene> brings the scene holding it forward, on e-paper and a deep sleeper too":
    let scene = newScene("tests/twoHoles")
    discard pass(scene)
    check abs(scene.refreshInterval - 1.0) < 0.001
    rhythmHoldFloor = true
    let paper = newScene("tests/twoHoles")
    discard pass(paper)
    check abs(paper.refreshInterval - 1.0) < 0.001

  test "a <Scene wakes={false}> keeps its schedule and never wakes the scene holding it":
    let scene = newScene("tests/quietHoles")
    let canvas = newImage(W, H)
    discard pass(scene, canvas)
    check abs(scene.refreshInterval - 300.0) < 0.001
    let slow = scene.panelOf("tests/child")
    let fast = scene.panelOf("tests/fastChild")
    check not fast.state.hasKey("wakes") # the tag's own word, no state of the scene's
    # A pass something else asked for: the one that is due runs, the other keeps its picture.
    rhythmClockOverride = 1001.0
    discard pass(scene, canvas)
    check fast.runs == 2 and slow.runs == 1
    check abs(scene.refreshInterval - 300.0) < 0.001

  test "e-paper and deep sleep do not wake for a layout's clock":
    rhythmHoldFloor = true
    let scene = newScene("tests/content")
    discard pass(scene)
    check abs(scene.refreshInterval - 600.0) < 0.001

suite "the loading mark and a layout":
  setup:
    rhythmClockOverride = 1000.0
    rhythmHoldFloor = false

  test "a pass that only ticks the clock bar is not waited for; one that runs the scene is":
    let scene = newScene("tests/content")
    discard pass(scene)
    check scene.layoutPaced
    check not rhythmAwaited(scene)
    rhythmClockOverride = 1001.0
    check not rhythmAwaited(scene)
    rhythmClockOverride = 1599.0
    check rhythmAwaited(scene)

  test "somebody asking for a render waits for it":
    let scene = newScene("tests/content")
    discard pass(scene)
    rhythmRequestFreshPass()
    check rhythmAwaited(scene)
    rhythmClockOverride = 1001.0
    discard pass(scene) # the pass that request asked for

  test "a scene that repeats within seconds is not waited for, layout or none":
    let inLayout = newScene("tests/fastInHole")
    discard pass(inLayout)
    rhythmClockOverride = 1001.0
    check not rhythmAwaited(inLayout)
    let bare = newScene("tests/chrome")
    discard pass(bare)
    check not rhythmAwaited(bare)

  test "a slow scene without a layout is waited for":
    let scene = newScene("tests/child")
    discard pass(scene)
    check rhythmAwaited(scene)

suite "a <yield /> that is a hole":
  setup:
    rhythmClockOverride = 1000.0
    rhythmCanvasGeneration = proc(canvas: Image): int64 {.nimcall, raises: [].} = 0

  teardown:
    rhythmCanvasGeneration = nil

  proc uiRuns(scene: FrameScene): int = scene.layoutOf.state{"uiRuns"}.getInt()

  test "the content draws in the canvas and the chrome around it":
    let scene = newScene("tests/inHole")
    let canvas = newImage(W, H)
    let image = pass(scene, canvas)
    check image == canvas
    check image.color(5, 5) == rgbx(255, 255, 255, 255)
    check image.color(5, 30) == colored("#0000ff")
    check scene.layoutOf.holeIn.y == 20 and scene.layoutOf.holeIn.h == 20
    # No picture of it was made to composite.
    check scene.rhythm.isNil or scene.rhythm.embedImage.isNil

  test "a pass for the content alone does not enter the layout":
    let scene = newScene("tests/fastInHole")
    let canvas = newImage(W, H)
    discard pass(scene, canvas)
    check scene.uiRuns == 1 and scene.runs == 1
    for tick in 1 .. 5:
      rhythmClockOverride = 1000.0 + tick.float * 0.1
      discard pass(scene, canvas)
    check scene.uiRuns == 1 and scene.runs == 6
    # Its second is up: the chrome draws again, once.
    rhythmClockOverride = 1001.2
    discard pass(scene, canvas)
    check scene.uiRuns == 2
    check canvas.color(5, 5) == rgbx(255, 255, 255, 255)
    check canvas.color(5, 30) == colored("#0000ff")

  test "the frame wakes for what is due first, chrome or content":
    let scene = newScene("tests/inHole")
    let canvas = newImage(W, H)
    discard pass(scene, canvas)
    check abs(scene.refreshInterval - 1.0) < 0.001
    let fast = newScene("tests/fastInHole")
    discard pass(fast, canvas)
    check abs(fast.refreshInterval - 0.05) < 0.001

  test "the chrome is left alone when it is not due, and so is the content":
    let scene = newScene("tests/inHole")
    let canvas = newImage(W, H)
    discard pass(scene, canvas)
    canvas[3, 3] = rgbx(9, 9, 9, 255)
    canvas[3, 35] = rgbx(8, 8, 8, 255)
    # The pass a tap or a render of its own would start; nothing is due.
    rhythmClockOverride = 1000.2
    discard pass(scene, canvas)
    check scene.uiRuns == 1 and scene.runs == 1
    check canvas[3, 3] == rgbx(9, 9, 9, 255)
    check canvas[3, 35] == rgbx(8, 8, 8, 255)

  test "a <Scene> is a hole, and a UI that is not due sits out when only it is":
    let scene = newScene("tests/twoHoles")
    let canvas = newImage(W, H)
    discard pass(scene, canvas)
    check scene.state{"uiRuns"}.getInt() == 1
    check scene.slots.len == 2 and scene.slots[0].hole and scene.slots[1].hole
    let slow = scene.panelOf("tests/child")
    let fast = scene.panelOf("tests/fastChild")
    check slow.rhythm.embedImage.isNil and fast.rhythm.embedImage.isNil
    check canvas.color(5, 25) == colored("#00ffff")
    check canvas.color(35, 25) == colored("#ff00ff")
    check canvas.color(5, 5) == colored("#000000")
    canvas[3, 3] = rgbx(9, 9, 9, 255)
    canvas[5, 25] = rgbx(8, 8, 8, 255)
    rhythmClockOverride = 1001.0
    discard pass(scene, canvas)
    check scene.state{"uiRuns"}.getInt() == 1
    check fast.runs == 2 and slow.runs == 1
    check canvas[3, 3] == rgbx(9, 9, 9, 255)   # the chrome was not touched
    check canvas[5, 25] == rgbx(8, 8, 8, 255)  # nor the scene that was not due
    rhythmClockOverride = 1300.0
    discard pass(scene, canvas)
    check scene.state{"uiRuns"}.getInt() == 2

  test "a <Scene> inside a scene inside a layout's hole is a hole too":
    let scene = newScene("tests/twoHolesInLayout")
    let canvas = newImage(W, H)
    discard pass(scene, canvas)
    check scene.state{"uiRuns"}.getInt() == 1
    check scene.slots.len == 2 and scene.slots[1].hole
    let fast = scene.panelOf("tests/fastChild")
    let first = fast.runs
    rhythmClockOverride = 1001.0
    discard pass(scene, canvas)
    check scene.state{"uiRuns"}.getInt() == 1
    check fast.runs == first + 1
    check canvas.color(35, 35) == colored("#ff00ff")

  test "a <Scene> with something over it stays a picture":
    let scene = newScene("tests/coveredScene")
    let canvas = newImage(W, H)
    discard pass(scene, canvas)
    check not scene.slots[0].hole
    check canvas.color(20, 20) == colored("#00ffff")
    check canvas.color(10, 32) == colored("#000000")

  test "a picture that is not due leaves the UI alone while a hole beside it animates":
    let scene = newScene("tests/pictureAndHole")
    let canvas = newImage(W, H)
    discard pass(scene, canvas)
    check scene.state{"uiRuns"}.getInt() == 1
    check scene.slots.len == 2
    var picture, hole = -1
    for i, slot in scene.slots:
      if slot.hole: hole = i else: picture = i
    check picture >= 0 and hole >= 0
    let slow = scene.panelOf("tests/child")
    let fast = scene.panelOf("tests/fastChild")
    check canvas.color(5, 5) == colored("#00ffff")   # the picture
    check canvas.color(10, 32) == colored("#000000") # what is over it
    check canvas.color(30, 5) == colored("#ff00ff")  # the hole
    # Only the one in front is due: neither the UI nor the picture runs, and the
    # canvas keeps both.
    for tick in 1 .. 3:
      rhythmClockOverride = 1000.0 + tick.float
      discard pass(scene, canvas)
    check scene.state{"uiRuns"}.getInt() == 1
    check slow.runs == 1 and fast.runs == 4
    check canvas.color(5, 5) == colored("#00ffff")
    check canvas.color(10, 32) == colored("#000000")
    # The other frame buffer gets the chrome and the picture around the hole.
    let other = newImage(W, H)
    rhythmClockOverride = 1004.0
    discard pass(scene, other)
    check scene.state{"uiRuns"}.getInt() == 1
    check other.color(5, 5) == colored("#00ffff")
    check other.color(10, 32) == colored("#000000")
    check other.color(30, 5) == colored("#ff00ff")
    # The picture's own time came: the UI draws it again.
    rhythmClockOverride = 1501.0
    discard pass(scene, canvas)
    check scene.state{"uiRuns"}.getInt() == 2
    check slow.runs == 2

  test "chrome that sets its next sleep is left alone until then":
    let scene = newScene("tests/inTaskbar")
    let canvas = newImage(W, H)
    discard pass(scene, canvas)
    check scene.uiRuns == 1
    rhythmClockOverride = 1005.0
    discard pass(scene, canvas)
    check scene.uiRuns == 1
    rhythmClockOverride = 1031.0
    discard pass(scene, canvas)
    check scene.uiRuns == 2

  test "a clock that comes due while someone taps waits for them to stop":
    let scene = newScene("tests/inTaskbar")
    let canvas = newImage(W, H)
    discard pass(scene, canvas)
    check scene.uiRuns == 1
    discard rhythmChromeOwed()
    # Its time came during the taps: their frames leave it as it is, and it is owed.
    rhythmInteractive = true
    rhythmClockOverride = 1031.0
    discard pass(scene, canvas)
    check scene.uiRuns == 1
    check rhythmChromeOwed()
    check not rhythmChromeOwed()
    # They stopped: the next pass draws it.
    rhythmInteractive = false
    discard pass(scene, canvas)
    check scene.uiRuns == 2

  test "chrome that ticks leaves the content's pixels":
    let scene = newScene("tests/inHole")
    let canvas = newImage(W, H)
    discard pass(scene, canvas)
    canvas[3, 35] = rgbx(8, 8, 8, 255)
    rhythmClockOverride = 1001.0
    discard pass(scene, canvas)
    check scene.uiRuns == 2 and scene.runs == 1
    check canvas[3, 35] == rgbx(8, 8, 8, 255)

  test "a pass given up for a press keeps nothing of its hole: the next one draws it":
    let scene = newScene("tests/inHole")
    let canvas = newImage(W, H)
    # The press came while it ran (app_runtime's renderDropped): the chrome
    # went in, the hole's draw did not, and the hole holds what it held.
    rhythmPassDropped()
    discard pass(scene, canvas)
    canvas[3, 35] = rgbx(8, 8, 8, 255)
    # Only the chrome is due, and the content is drawn with it.
    rhythmClockOverride = 1001.0
    discard pass(scene, canvas)
    check scene.uiRuns == 2 and scene.runs == 2
    check canvas.color(3, 35) == colored("#0000ff")
    # From then on a pass keeps the hole again.
    canvas[3, 35] = rgbx(8, 8, 8, 255)
    rhythmClockOverride = 1002.0
    discard pass(scene, canvas)
    check scene.uiRuns == 3 and scene.runs == 2
    check canvas[3, 35] == rgbx(8, 8, 8, 255)

  test "another frame buffer's chrome is copied around the hole":
    let scene = newScene("tests/inHole")
    let a = newImage(W, H)
    let b = newImage(W, H)
    discard pass(scene, a)
    rhythmClockOverride = 1000.2
    discard pass(scene, b)
    check scene.uiRuns == 1
    check b.color(5, 5) == rgbx(255, 255, 255, 255)
    check b.color(5, 30) == colored("#0000ff") # the content's, from a's hole as a panel's

  test "something drawn over the canvas means the chrome runs again":
    let scene = newScene("tests/inHole")
    let canvas = newImage(W, H)
    discard pass(scene, canvas)
    rhythmForgetCanvases()
    rhythmClockOverride = 1000.2
    discard pass(scene, canvas)
    check scene.uiRuns == 2

  test "taps reach the content through the hole, on a pass the layout sat out too":
    let scene = newScene("tests/counter2")
    let canvas = newImage(W, H)
    discard pass(scene, canvas)
    rhythmClockOverride = 1000.1
    discard pass(scene, canvas)
    let tap = %*{"x": 5, "y": 35, "pointerId": 0, "pointerType": "mouse"}
    runEvent(scene, ExecutionContext(scene: scene, event: "tap", payload: tap, loopIndex: 0, loopKey: ".", nextSleep: -1))
    rhythmClockOverride = 1000.2
    discard pass(scene, canvas)
    check canvas.color(5, 35) == colored("#22c55e")
    check scene.uiRuns == 1

  test "a scene draws a part of itself as a copy in a hole, on the part's own rhythm":
    let scene = newScene("tests/selfCopy")
    let canvas = newImage(W, H)
    discard pass(scene, canvas)
    let part = scene.panelOf("tests/selfCopy")
    check not part.isNil and part.selfCopy and part.id == scene.id
    check scene.slots.len == 1 and scene.slots[0].hole
    check scene.state{"uiRuns"}.getInt() == 1 and part.runs == 1
    check canvas.color(5, 5) == rgbx(255, 255, 255, 255)
    check canvas.color(5, 30) == colored("#0000ff")
    check abs(scene.refreshInterval - 0.05) < 0.001
    # The UI asked for a second; the part is due sooner, and the frame comes back for it.
    let asked = ExecutionContext(scene: scene, event: "render", payload: %*{},
      image: canvas, hasImage: true, loopIndex: 0, loopKey: ".", nextSleep: -1)
    rhythmClockOverride = 1001.1
    discard render(scene, asked)
    check scene.state{"uiRuns"}.getInt() == 2 and asked.nextSleep > 0 and asked.nextSleep <= 0.051
    rhythmClockOverride = 1001.1
    for tick in 1 .. 5:
      rhythmClockOverride = 1001.1 + tick.float * 0.06
      discard pass(scene, canvas)
    check scene.state{"uiRuns"}.getInt() == 2 and part.runs == 7
    # A copy holds no copy of itself, whatever its UI says.
    check InterpretedFrameScene(part).sceneNodes.len == 0
    rhythmClockOverride = 1002.2
    discard pass(scene, canvas)
    check scene.state{"uiRuns"}.getInt() == 3

  test "a copy of itself holds none, and the scene itself without props draws nothing":
    let again = newScene("tests/selfCopyAgain")
    discard pass(again, newImage(W, H))
    let part = again.panelOf("tests/selfCopyAgain")
    check not part.isNil and InterpretedFrameScene(part).sceneNodes.len == 0
    let bare = newScene("tests/selfBare")
    let canvas = newImage(W, H)
    discard pass(bare, canvas)
    check InterpretedFrameScene(bare).sceneNodes.len == 0
    check bare.state{"uiRuns"}.getInt() == 1

  test "a yield under opacity or under something else is composited instead":
    let faded = newScene("tests/inFaded")
    let image = pass(faded, newImage(W, H))
    check not faded.layoutOf.holeIn.found
    check image.color(5, 30) != colored("#0000ff") # half through
    let covered = newScene("tests/inCovered")
    let picture = pass(covered, newImage(W, H))
    check not covered.layoutOf.holeIn.found
    check picture.color(5, 5) == colored("#0000ff")
    check picture.color(7, 32) == rgbx(255, 255, 255, 255) # the overlay, on top

suite "apps that subscribe to events":
  setup:
    rhythmClockOverride = 1000.0

  proc fire(scene: FrameScene, event: string, payload = %*{"label": "A"}) =
    runEvent(scene, ExecutionContext(scene: scene, event: event, payload: payload,
      loopIndex: 0, loopKey: ".", nextSleep: -1))

  proc heard(scene: FrameScene): seq[string] =
    for item in scene.state{"heard"}.getElems():
      result.add item.getStr()

  test "an app hears the events its config.json names":
    let scene = newScene("tests/named")
    check sceneListensTo(scene, "button")
    check not sceneListensTo(scene, "keyDown")
    scene.fire("button")
    scene.fire("keyDown")
    check scene.heard == @["button:A"]

  test "* hears what a scene can listen for, not motion, not old names, not its own render":
    let scene = newScene("tests/everything")
    for event in ["button", "tap", "keyDown", "open"]:
      check sceneListensTo(scene, event)
    # (its render is the scene's own event node, which is why it is not here)
    for event in ["pointerMove", "mouseMove", "mouseDown", "uiTimer", "init", "setSceneState"]:
      check not sceneListensTo(scene, event)
    discard pass(scene)
    check scene.heard.len == 0
    check sceneListensTo(scene, "myOwnEvent") # a custom event
    scene.fire("myOwnEvent")
    scene.fire("pointerMove", %*{"label": "moved"})
    check scene.heard == @["myOwnEvent:A"]

  test "a name next to * is heard, and only once":
    let scene = newScene("tests/bothWays")
    check sceneListensTo(scene, "pointerMove")
    scene.fire("pointerMove", %*{"label": "moved"})
    scene.fire("button")
    check scene.heard == @["pointerMove:moved", "button:A"]

  test "returning true draws a layout with a hole again, whatever its interval":
    let scene = newScene("tests/wearsHoleListener")
    discard pass(scene)
    check scene.layoutOf.holeIn.found
    check scene.layoutOf.rhythm.chromeDueAt > 1000.0
    scene.fire("button", %*{"label": "nothing"})
    check scene.layoutOf.rhythm.chromeDueAt > 1000.0
    scene.fire("button", %*{"label": "redraw"})
    check scene.layoutOf.rhythm.dueAt == 0

  test "an app that lists events and has no onEvent says so and nothing breaks":
    let scene = newScene("tests/noHandler")
    scene.fire("button")
    var said = false
    for entry in logged:
      if ($entry).contains("has no onEvent"): said = true
    check said

  test "a layout's app hears a button after the scene it wraps":
    let scene = newScene("tests/wearsListener")
    discard pass(scene)
    check sceneListensTo(scene, "button")
    scene.fire("button")
    check scene.layoutOf.heard == @["button:A"]

suite "the layout chosen on the frame":
  setup:
    rhythmClockOverride = 1000.0

  teardown:
    chooseLayout("")

  test "it goes on every scene, whatever each was given, and can take them all off":
    let wears = newScene("tests/content")
    let bare = newScene("tests/child")
    chooseLayout("tests/uiLayout")
    discard pass(wears)
    discard pass(bare)
    check wears.layoutOf.id.string == "tests/uiLayout"
    check bare.layoutOf.id.string == "tests/uiLayout"
    chooseLayout(NoLayout)
    rhythmClockOverride = 1001.0
    discard pass(wears)
    check wears.wornLayout.isNil
    chooseLayout("")
    rhythmClockOverride = 1002.0
    discard pass(wears)
    check wears.layoutOf.id.string == "tests/layout"

  test "a chosen layout the frame no longer holds stands down for each scene's own":
    let saved = layoutListing
    defer: layoutListing = saved
    layoutListing = proc (): seq[LayoutEntry] {.nimcall, gcsafe.} =
      @[LayoutEntry(id: "tests/layout", name: "Layout"), LayoutEntry(id: "tests/uiLayout", name: "UI")]
    chooseLayout("layout-gone")
    check layoutFor("tests/layout") == "tests/layout"
    check layoutFor("") == ""
    let wears = newScene("tests/content")
    discard pass(wears)
    check wears.layoutOf.id.string == "tests/layout"
    # The choice stays: the layout coming back is worn again.
    check chosenLayout() == "layout-gone"
    chooseLayout("tests/uiLayout")
    check layoutFor("tests/layout") == "tests/uiLayout"
    chooseLayout(NoLayout)
    check layoutFor("tests/layout") == ""

  test "ten pulls from the top edge open the frame page with no layout, and change nothing":
    var scene = newScene("tests/content")
    discard pass(scene)
    var selected: seq[JsonNode]
    let loop = newEventLoop(EventHost(
      requestRender: (proc () = discard),
      selectScene: (proc (payload: JsonNode): bool = selected.add(payload); true),
      sceneFor: (proc (target: Option[SceneId]): FrameScene = scene),
      runScene: (proc (scene: FrameScene, event: string, payload: JsonNode) = discard),
      sceneListens: (proc (scene: FrameScene, event: string): bool = false),
      log: (proc (entry: JsonNode) = logged.add(entry))), config)
    proc pull() =
      loop.enqueue(eoDriver, evEdgeSwipe, %*{"edge": "top", "direction": "down"})
      discard loop.drain()
    for i in 1 .. 9:
      pull()
    loop.backdatePullsForTest(GestureSafeModeGapMs + 1000)
    pull() # too long after the ninth: this is the first again
    for i in 1 .. 8:
      pull()
    check selected.len == 0
    pull()
    check selected.len == 1
    let state = selected[0]{"state"}
    check selected[0]{"sceneId"}.getStr() == SceneSettingsId
    check state{"noLayout"}.getBool()
    check state{"opened"}.getStr() == "frame"
    check state{"from"}.getStr() == "tests/content"
    check state{"layout"}.isNil
    # What the frame wears is as it was: Cancel has nothing to put back.
    check chosenLayout() == ""
    # A pull from another edge starts the count again: opening the settings
    # and closing them from the bottom, quickly, is no frame in trouble.
    selected.setLen(0)
    for i in 1 .. 9:
      pull()
    loop.enqueue(eoDriver, evEdgeSwipe, %*{"edge": "bottom", "direction": "up"})
    discard loop.drain()
    pull()
    check selected.len == 0
    rhythmClockOverride = 1001.0
    discard pass(scene)
    check not scene.wornLayout.isNil

  test "the tenth pull with the settings already up takes the layout off where they are":
    let panel = systemSceneExport(SceneSettingsId).init(SceneSettingsId.SceneId, config, logger(), %*{})
    panel.state["from"] = %"tests/content"
    var heard: seq[JsonNode]
    var selected = 0
    let loop = newEventLoop(EventHost(
      requestRender: (proc () = discard),
      selectScene: (proc (payload: JsonNode): bool = selected += 1; true),
      sceneFor: (proc (target: Option[SceneId]): FrameScene = panel),
      runScene: (proc (scene: FrameScene, event: string, payload: JsonNode) =
        if event == evSetCurrentScene: heard.add(payload)),
      sceneListens: (proc (scene: FrameScene, event: string): bool = false),
      log: (proc (entry: JsonNode) = discard)), config)
    for i in 1 .. 10:
      loop.enqueue(eoDriver, evEdgeSwipe, %*{"edge": "top", "direction": "down"})
      discard loop.drain()
    check selected == 0
    check heard.len == 1
    check heard[0]{"state", "noLayout"}.getBool()
    check heard[0]{"state", "from"}.getStr() == "tests/content"

  test "what was set on the frame for a layout is what it starts from":
    saveLayoutState("tests/uiLayout", %*{"title": "From the frame"})
    chooseLayout("tests/uiLayout")
    let scene = newScene("tests/content")
    discard pass(scene)
    check scene.layoutOf.state{"title"}.getStr() == "From the frame"
    saveLayoutState("tests/uiLayout", %*{})

  test "a layout nobody wears says what it would be put on with, and starts nothing":
    # The frame page's Layout section, a layout picked there and not saved
    # (types.layoutToWear): its fields, what each holds, nothing running.
    saveLayoutState("tests/fieldsLayout", %*{})
    logged = @[]
    var layout = layoutToWear("tests/fieldsLayout")
    check layout.id.string == "tests/fieldsLayout"
    # Its two and the refresh interval every scene has; not the private one.
    check InterpretedFrameScene(layout).publicStateFields.len == 3
    check layout.state == %*{"title": "Hello", "rows": 3, "refreshInterval": 300.0}
    saveLayoutState("tests/fieldsLayout", %*{"title": "From the frame"})
    layout = layoutToWear("tests/fieldsLayout")
    check layout.state == %*{"title": "From the frame", "rows": 3, "refreshInterval": 300.0}
    check layout.execNode.isNil and logged.len == 0
    check layoutToWear("tests/no-such-layout").isNil
    saveLayoutState("tests/fieldsLayout", %*{})

  test "the scene list opened over a scene goes on in the chosen layout, told what it opened over":
    # The scene store's Try puts a layout on the frame: a scene with none of its
    # own wears it, and so does the scene list Start opens over it, which keeps
    # the scene's button in a taskbar by its name (`openedOver`). Without it the
    # list's Windows 98 lost the store's button, and only Start brought it back
    # (2026-11-25).
    var scene: FrameScene
    var selected: seq[JsonNode]
    let loop = newEventLoop(EventHost(
      requestRender: (proc () = discard),
      selectScene: (proc (payload: JsonNode): bool = selected.add(payload); true),
      sceneFor: (proc (target: Option[SceneId]): FrameScene = scene),
      runScene: (proc (scene: FrameScene, event: string, payload: JsonNode) = discard),
      sceneListens: (proc (scene: FrameScene, event: string): bool = false),
      log: (proc (entry: JsonNode) = discard)), config)
    chooseLayout("tests/uiLayout")
    for id in ["tests/child", "tests/styled"]:
      scene = newScene(id)
      discard pass(scene)
      check scene.layoutOf.id.string == "tests/uiLayout"
      selected.setLen(0)
      loop.enqueue(eoScene, evSceneSwitcher, %*{"swap": true})
      discard loop.drain()
      check selected.len == 1
      let worn = selected[0]{"state", "layout"}
      check worn{"sceneId"}.getStr() == "tests/uiLayout"
      check worn{"state", "openedOver"}.getStr() == scene.shownName
      # Not what the install set for the layout it would have worn.
      check worn{"state", "title"}.isNil
      check selected[0]{"state", "from"}.getStr() == scene.id.string
      let list = newSceneList()
      runEvent(list, ExecutionContext(scene: list, event: "setCurrentScene",
        payload: selected[0], loopIndex: 0, loopKey: ".", nextSleep: -1))
      discard pass(list)
      check list.layoutOf.id.string == "tests/uiLayout"
      check list.layoutOf.state{"openedOver"}.getStr() == scene.shownName
    # Its own layout, nothing chosen: that one, with what the install set.
    chooseLayout("")
    scene = newScene("tests/styled")
    discard pass(scene)
    selected.setLen(0)
    loop.enqueue(eoScene, evSceneSwitcher, %*{"swap": true})
    discard loop.drain()
    check selected[0]{"state", "layout", "sceneId"}.getStr() == "tests/layout"
    check selected[0]{"state", "layout", "state", "title"}.getStr() == "Mine"
    # Every layout taken off: the list wears none either.
    chooseLayout(NoLayout)
    selected.setLen(0)
    loop.enqueue(eoScene, evSceneSwitcher, %*{"swap": true})
    discard loop.drain()
    check selected[0]{"state", "layout"}.isNil

suite "a layout around the built-in scenes":
  setup:
    rhythmClockOverride = 1000.0
    logged = @[]

  proc opened(layoutId: string): FrameScene =
    result = newSceneList()
    runEvent(result, ExecutionContext(scene: result, event: "setCurrentScene",
      payload: %*{"state": {"from": "tests/content", "layout": {"sceneId": layoutId}}},
      loopIndex: 0, loopKey: ".", nextSleep: -1))

  proc drawn(scene: FrameScene): Image =
    render(scene, ExecutionContext(scene: scene, event: "render", payload: %*{},
      image: newImage(W, H), hasImage: true, loopIndex: 0, loopKey: ".", nextSleep: -1))

  test "the scene list is drawn inside the layout of the scene it was opened from":
    let scene = opened("tests/uiLayout")
    let canvas = drawn(scene)
    check canvas.color(5, 5) == colored("#ffffff")
    check not scene.wornLayout.isNil and scene.wornLayout.holeIn.found
    check scene.wornLayout.holeIn.y == 20
    check canvas.color(20, 30) != colored("#ffffff")

  test "the settings opened by safe mode wear no layout, whatever is chosen":
    chooseLayout("tests/uiLayout")
    let panel = systemSceneExport(SceneSettingsId).init(SceneSettingsId.SceneId, config, logger(), %*{})
    let context = ExecutionContext(scene: panel, event: "setCurrentScene", loopIndex: 0, loopKey: ".",
      payload: %*{"state": {"from": "tests/content", "layout": {"sceneId": "tests/layout"}, "noLayout": true}})
    systemSceneExport(SceneSettingsId).runEvent(panel, context)
    discard pass(panel)
    check panel.wornLayout.isNil
    chooseLayout("")

  test "a press on the frame's keyboard reaches the settings' own form inside a layout":
    # keysTake hands it to the built-in scene's run: the context it builds
    # once took `owner` with it before `owner.ownRun` was read (a nil load
    # that rebooted a reTerminal Sticky at every key, 2026-11-23).
    const PW = 480
    const PH = 400
    forgetTypedKeys()
    let panel = systemSceneExport(SceneSettingsId).init(SceneSettingsId.SceneId, config, logger(), %*{})
    systemSceneExport(SceneSettingsId).runEvent(panel, ExecutionContext(scene: panel, event: "setCurrentScene",
      loopIndex: 0, loopKey: ".", nextSleep: -1, payload: %*{"state": {
        "from": "tests/content", "layout": {"sceneId": "tests/uiLayout"},
        "fields": [{"name": "city", "label": "City", "type": "string", "placeholder": "", "secret": false}],
        "values": {"city": "Oslo"}}}))
    discard pass(panel, newImage(PW, PH))
    check not panel.wornLayout.isNil
    proc press(x, y: float32) =
      for (event, buttons) in [("pointerDown", 1), ("pointerUp", 0)]:
        let at = %*{"x": x, "y": y, "pointerId": 0, "pointerType": "mouse", "button": 0, "buttons": buttons}
        systemSceneExport(SceneSettingsId).runEvent(panel, ExecutionContext(scene: panel, event: event, payload: at,
          loopIndex: 0, loopKey: ".", nextSleep: -1))
    var at = (-1'f32, -1'f32)
    for r in uiTarget(SceneSettingsId, mapSourceNodeId("app").int, create = false).regions:
      if r.field in 1'u8 .. 3'u8: at = (r.x.float32 + r.w.float32 / 2, r.y.float32 + r.h.float32 / 2)
    check at[0] >= 0
    let hole = panel.wornLayout.holeIn
    press(hole.x.float32 + at[0], hole.y.float32 + at[1])
    rhythmClockOverride = 1000.01
    discard pass(panel, newImage(PW, PH))
    check frameKeyboard.sceneId == SceneSettingsId
    let box = keyboardBox(PW, PH)
    press(PW / 2, (box[0] + box[1] div 2).float32)
    rhythmClockOverride = 1000.02
    discard pass(panel, newImage(PW, PH))

  test "a layout can give a built-in scene the whole panel":
    let scene = opened("tests/escaping")
    let canvas = drawn(scene)
    check canvas.color(5, 5) != colored("#ffffff")
    check scene.wornLayout.holeIn.y == 0 and scene.wornLayout.holeIn.h == H

  proc press(scene: FrameScene, role: string) =
    runEvent(scene, ExecutionContext(scene: scene, event: "button", payload: %*{"role": role, "action": "press"},
      loopIndex: 0, loopKey: ".", nextSleep: -1))

  proc drainedEvents(): seq[string] =
    while true:
      let (ok, message) = eventChannel.tryRecv()
      if not ok: break
      result.add message[1]

  proc said(scene: FrameScene, event: string) =
    runEvent(scene, ExecutionContext(scene: scene, event: event, payload: %*{}, loopIndex: 0, loopKey: ".",
      nextSleep: -1))

  let listingBefore = sceneSwitcherListing
  sceneSwitcherListing = proc (): seq[SwitcherEntry] {.nimcall, gcsafe.} =
    @[SwitcherEntry(id: "tests/content", name: "Content"),
      SwitcherEntry(id: "tests/child", name: "Child"), SwitcherEntry(id: "tests/panel", name: "Panel")]

  test "a layout with no yield over the scene list has its keys, and the list hears none":
    saveLayoutState("tests/homeLayout", %*{})
    let scene = opened("tests/homeLayout")
    discard drawn(scene)
    let home = scene.wornLayout
    check home.slots.len == 0
    let lit = scene.state{"highlight"}.getStr()
    # Action with nothing ringed presses the first thing there is.
    scene.press("primary")
    check home.state{"picked"}.getStr() == "first"
    scene.press("next")
    scene.press("primary")
    check home.state{"picked"}.getStr() == "second"
    check scene.state{"highlight"}.getStr() == lit
    # Its own page first, then the list's way out.
    home.state["page"] = %true
    discard drainedEvents()
    scene.said("back")
    check not home.state{"page"}.getBool()
    check "sceneSwitcher" notin drainedEvents()
    scene.said("back")
    check "sceneSwitcher" in drainedEvents()
    # An arrow the layout takes leaves the ring where it is.
    home.state["paging"] = %true
    scene.press("next")
    check home.state{"turned"}.getStr() == "next next"
    home.state["picked"] = %""
    scene.press("primary")
    check home.state{"picked"}.getStr() == "second"
    # A screenful of tiles nobody sees does not move.
    scene.said("forward")
    check scene.state{"highlight"}.getStr() == lit

  test "a home nobody touches goes back by itself, but for the frame's own":
    let scene = opened("tests/homeLayout")
    proc wake(): float =
      let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, image: newImage(W, H),
        hasImage: true, loopIndex: 0, loopKey: ".", nextSleep: -1)
      discard render(scene, context)
      context.nextSleep
    discard drainedEvents()
    let left = wake()
    check left in 50.0 .. 300.0
    check "sceneSwitcher" notin drainedEvents()
    scene.state["touchedAt"] = %((epochTime() - 301) * 1000)
    discard wake()
    check "sceneSwitcher" in drainedEvents()
    scene.press("next")
    check wake() > 50
    check "sceneSwitcher" notin drainedEvents()
    scene.state["home"] = %true
    scene.state["touchedAt"] = %((epochTime() - 301) * 1000)
    discard wake()
    check "sceneSwitcher" notin drainedEvents()

  test "a layout that yields to the scene list leaves it its keys":
    let scene = opened("tests/homeLayout")
    discard drawn(scene)
    scene.wornLayout.state["all"] = %true
    rhythmMarkDue(scene.wornLayout)
    rhythmClockOverride = 1001.0
    discard drawn(scene)
    check scene.wornLayout.slots.len == 1
    let lit = scene.state{"highlight"}.getStr()
    scene.press("next")
    check scene.state{"highlight"}.getStr() != lit
    check scene.wornLayout.state{"picked"}.isNil

  test "a layout's own fields on disk are kept, and nothing else of its state":
    saveLayoutState("tests/homeLayout", %*{"title": "From the frame"})
    var scene = opened("tests/homeLayout")
    discard drawn(scene)
    scene.press("primary")
    let kept = savedLayoutState("tests/homeLayout")
    check kept{"kept", "name"}.getStr() == "first"
    check kept{"loose"}.isNil
    # A public field is the install's and the frame page's to say.
    check kept{"title"}.getStr() == "From the frame"
    # The next instance, after a restart or a deep sleep, starts from it.
    scene = opened("tests/homeLayout")
    discard drawn(scene)
    check scene.wornLayout.state{"kept", "name"}.getStr() == "first"

  test "a layout is told the scenes made favourites":
    favouriteScenes(%*{"ids": ["tests/content", "tests/child"]})
    windowSceneListing = proc(): JsonNode {.closure, gcsafe.} = %*[]
    defer:
      windowSceneListing = nil
      favouriteScenes(%*{"ids": []})
    let scene = opened("tests/homeLayout")
    discard drawn(scene)
    check scene.wornLayout.state{"loved"} == %*["tests/content", "tests/child"]

  sceneSwitcherListing = listingBefore

  test "opened from a scene with no layout it wears none":
    let scene = newSceneList()
    discard drawn(scene)
    check scene.wornLayout.isNil

suite "the starter layouts":
  # Every sample that is a layout, on the runtime it ships for: its chrome and
  # the scene it wraps, the content straight in the canvas.
  setup:
    rhythmClockOverride = 1000.0

  teardown:
    setUploadedInterpretedScenes(parsed)
    resetInterpretedScenes()

  let samples = currentSourcePath().parentDir / ".." / ".." / ".." / ".." / "repo" / "scenes" / "samples"
  # Those with a home of their own (docs/scene-layouts.md) draw nothing around a
  # scene where the frame lists none, as here: it has the whole glass. Their
  # homes are test_calm_layouts.nim's.
  const Bare = ["Shortlist layout", "One question layout", "Contents layout", "Day in parts layout"]
  var found = 0
  for kind, path in walkDir(samples):
    if kind != pcDir or not fileExists(path / "scenes.json"):
      continue
    let starter = repoScenes(path / "scenes.json")[0]
    if not starter{"settings"}{"isLayout"}.getBool(false):
      continue
    inc found
    test path.extractFilename & " is a hole":
      let content = parseJson(panel("tests/starterContent", "#0000ff", 600.0))
      content["layout"] = %*{"sceneId": starter["id"].getStr()}
      setUploadedInterpretedScenes(parseInterpretedScenes($(%*[starter, content])))
      resetInterpretedScenes()
      let scene = newScene("tests/starterContent")
      let canvas = newImage(W, H)
      discard pass(scene, canvas)
      let layout = scene.layoutOf
      let hole = layout.holeIn
      check hole.found and hole.w > 0 and hole.h > 0
      check (hole.w * hole.h == W * H) == (path.extractFilename in Bare)
      check canvas.color(hole.x + hole.w div 2, hole.y + hole.h div 2) == colored("#0000ff")
      check not ($logged).contains("error")
    # A layout that shows the signal says "no network" too (app.frame.wifiRssi
    # null), and shows nothing where the frame cannot tell (undefined).
    # FRAMEOS_LAYOUT_SHOTS=<dir> writes the pictures there.
    if "wifiRssi" in $starter["apps"]:
      test path.extractFilename & " draws a frame on no network its own way":
        let content = parseJson(panel("tests/starterContent", "#0000ff", 600.0))
        content["layout"] = %*{"sceneId": starter["id"].getStr()}
        config.width = 800
        config.height = 480
        defer:
          hostWifiRssi = 0
          config.width = W
          config.height = H
        var shown: seq[Image]
        for (name, rssi) in [("unknown", 0), ("on", -50), ("off", 1)]:
          hostWifiRssi = rssi
          setUploadedInterpretedScenes(parseInterpretedScenes($(%*[starter, content])))
          resetInterpretedScenes()
          let canvas = newImage(800, 480)
          discard pass(newScene("tests/starterContent"), canvas)
          check not ($logged).contains("error")
          shown.add canvas
          let shots = getEnv("FRAMEOS_LAYOUT_SHOTS")
          if shots.len > 0:
            canvas.writeFile(shots / path.extractFilename & " " & name & ".png")
        check not samePixels(shown[0], shown[1])
        check not samePixels(shown[1], shown[2])
        check not samePixels(shown[0], shown[2])
    # A layout that marks a battery that charges (app.frame.batteryCharging)
    # draws it when the cable goes in and takes it away when it comes out, at
    # once, its own clock not due; the scene in it does not run for that.
    if "batteryCharging" in $starter["apps"] and path.extractFilename notin Bare:
      test path.extractFilename & " marks a battery that charges":
        let content = parseJson(panel("tests/starterContent", "#0000ff", 600.0))
        content["layout"] = %*{"sceneId": starter["id"].getStr()}
        config.width = 480
        config.height = 800
        hostBatteryPercent = 80
        hostBatteryCharging = 0
        defer:
          hostBatteryPercent = -1
          hostBatteryCharging = -1
          config.width = W
          config.height = H
        setUploadedInterpretedScenes(parseInterpretedScenes($(%*[starter, content])))
        resetInterpretedScenes()
        let
          scene = newScene("tests/starterContent")
          canvas = newImage(480, 800)
          shots = getEnv("FRAMEOS_LAYOUT_SHOTS")
        var shown: seq[Image]
        for (name, charging) in [("on the cell", 0), ("charging", 1), ("still charging", 1), ("unplugged", 0)]:
          hostBatteryCharging = charging
          rhythmClockOverride += 0.01
          discard pass(scene, canvas)
          shown.add canvas.copy()
          if shots.len > 0:
            canvas.writeFile(shots / path.extractFilename & " " & name & ".png")
        check not ($logged).contains("error")
        check not samePixels(shown[0], shown[1])
        check samePixels(shown[1], shown[2])
        check samePixels(shown[0], shown[3])
        check scene.runs == 1
  test "there are starters to check":
    check found >= 3

suite "<Scene> and <yield /> in JSX":
  setup:
    rhythmClockOverride = 1000.0

  test "a <Scene> draws as an image, gets its props as state, and renders on its schedule":
    let scene = newScene("tests/embed")
    let first = pass(scene)
    check first.color(5, 5) == rgbx(0, 0, 0, 255)
    check first.color(5, 30) == colored("#00ffff")
    let child = block:
      var found: FrameScene
      for key, value in InterpretedFrameScene(scene).sceneNodes:
        if key.int < 0: found = value
      found
    check child.state{"title"}.getStr() == "hello"
    check child.state{"count"}.getInt() == 3
    check child.runs == 1
    # Its 500 s is later than the scene's own 300 s, so the scene's wait stands.
    check abs(scene.refreshInterval - 300.0) < 0.001
    rhythmClockOverride = 1001.0
    let second = pass(scene)
    check child.runs == 1
    check second.color(5, 30) == colored("#00ffff")

  proc tapAt(scene: FrameScene, x, y: int) =
    let tap = %*{"x": x, "y": y, "pointerId": 0, "pointerType": "mouse"}
    runEvent(scene, ExecutionContext(scene: scene, event: "tap", payload: tap, loopIndex: 0, loopKey: ".", nextSleep: -1))

  test "a tap finds a <Scene> where it shows, in a box that clips":
    let scene = newScene("tests/clippedScene")
    let canvas = newImage(W, H)
    discard pass(scene, canvas)
    check canvas.color(15, 15) == colored("#ef4444")
    # Where the box's offset counted twice: nothing there.
    scene.tapAt(35, 35)
    rhythmClockOverride = 1000.01
    discard pass(scene, canvas)
    check canvas.color(15, 15) == colored("#ef4444")
    # In its own coordinates, 5,5 of a 20 x 20 scene.
    scene.tapAt(15, 15)
    rhythmClockOverride = 1000.02
    discard pass(scene, canvas)
    check canvas.color(15, 15) == colored("#22c55e")

  test "a tap finds a <Scene> where its box has scrolled it to, and not outside the box":
    let scene = newScene("tests/scrolledScene")
    let canvas = newImage(W, H)
    discard pass(scene, canvas)
    # Below the box, where the scene lies but does not show.
    scene.tapAt(15, 35)
    rhythmClockOverride = 1000.01
    discard pass(scene, canvas)
    runEvent(scene, ExecutionContext(scene: scene, event: "wheel",
      payload: %*{"x": 15, "y": 15, "deltaY": 1, "pointerId": 0, "pointerType": "mouse"},
      loopIndex: 0, loopKey: ".", nextSleep: -1))
    rhythmClockOverride = 1000.02
    discard pass(scene, canvas)
    check canvas.color(15, 15) == colored("#ef4444") # scrolled into sight, not tapped yet
    scene.tapAt(15, 15)
    rhythmClockOverride = 1000.03
    discard pass(scene, canvas)
    check canvas.color(15, 15) == colored("#22c55e")

  test "a <Scene> in a box drawn as a layer shows what it draws now":
    # The box's content is the layer's, its group in the frame holds the
    # layer's pictures: the scene in it runs all the same (fillSceneImages
    # walks the layer's content), and what it drew reaches the layer.
    scrollLayersAtRest = true
    defer: scrollLayersAtRest = false
    let scene = newScene("tests/scrolledScene")
    let canvas = newImage(W, H)
    discard pass(scene, canvas)
    runEvent(scene, ExecutionContext(scene: scene, event: "wheel",
      payload: %*{"x": 15, "y": 15, "deltaY": 1, "pointerId": 0, "pointerType": "mouse"},
      loopIndex: 0, loopKey: ".", nextSleep: -1))
    rhythmClockOverride = 1000.02
    discard pass(scene, canvas)
    check canvas.color(15, 15) == colored("#ef4444")
    scene.tapAt(15, 15)
    rhythmClockOverride = 1000.03
    discard pass(scene, canvas)
    check canvas.color(15, 15) == colored("#22c55e")

  test "<yield /> in a JSX layout shows the scene it wraps":
    let scene = newScene("tests/inUiLayout")
    let image = pass(scene)
    check image.color(5, 5) == rgbx(255, 255, 255, 255)
    check image.color(5, 30) == colored("#0000ff")
    check scene.runs == 1
