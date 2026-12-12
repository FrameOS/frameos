## The converter on a frame (docs/graph-to-app.md "Written on a frame"): a scene's
## node graph written as the one app it is, by the file the planes run,
## frontend/src/utils/sceneGraphToApp.ts. That file imports nothing and is
## written for the frame's own QuickJS; prepare_assets.py puts it in the
## runtime deflated and without its comment lines (27 KB of the 104), and it
## runs as a JS app in an interpreter of its own, which goes when the caller
## is done. Never a second converter: what a frame writes is what a plane
## writes of the same scene (test_stored_graphs.nim holds the two to each
## other, byte for byte).

import std/json
import pixie/inflatestream
import assets/graph_to_app as converter_asset
import frameos/types
import frameos/values
import frameos/js_runtime/app_runtime
import frameos/utils/memory
import frameos/retired_apps

const ConverterApp = """
import { graphToApp } from './sceneGraphToApp'
export function get(app) {
  const { scene, problems } = graphToApp(JSON.parse(app.config.scene))
  return scene ? JSON.stringify(scene) : '!' + ((problems[0] && problems[0].message) || '')
}
"""

type GraphConverter* = ref object
  app: AppRoot
  scene: FrameScene
  errors: seq[string]
  asked*: int ## scenes it was asked to write
  problem*: string ## why the last scene asked of it was not written: the converter's words, "" when it was

proc newGraphConverter*(): GraphConverter =
  ## Nothing is compiled until the first scene is asked of it.
  GraphConverter()

const ConverterRoom = 896 * 1024
  ## What the converter takes before it is given a scene: its text inflated
  ## (104 KB), compiled, and its interpreter. 0.7 MB on an ESP32-S3, and
  ## what is collected late around that (`converterRoomFor`).

proc converterRoomFor*(appBytes: int): int =
  ## The room asked to write an app of `appBytes` (`graphAppBytes`): the
  ## converter, and 5.25 times the app beside it (the app as the converter's
  ## strings and its JSON, that text here, and parsed). Measured on boards
  ## (2026-12-10, the PSRAM's least free during each write): 3,192 KB for the
  ## former Weather sample (a 443 KB estimate, a 403 KB app) on an AMOLED
  ## 1.75", 1,209 KB for the Scene store (64 KB) and 839 KB for the Windows 98
  ## layout (67 KB) on a CrowPanel Advance 7". A megabyte and six times, the
  ## ask before, was 0.2 to 0.5 MB more than any of them took, and refused the
  ## layout on the Advance 7" every time (1,408 KB free, 1,427 asked). A write
  ## that takes a little more than asked takes it from the render reserve,
  ## not past it.
  ConverterRoom + appBytes * 21 div 4

when defined(testing):
  var converterRoomChecked* = false
    ## A host test asks for a board's room check (below), which a host with
    ## memory to page into has no use for.

proc converterRoomProblem*(appBytes: int): string =
  ## "" where there is room to write an app of `appBytes` now, else why not,
  ## for the log and the scene's error. A board's question, asked before the
  ## converter is started: an allocation that fails there costs more than a
  ## scene (docs/esp32-memory.md). The room is `converterRoomFor`'s. What a
  ## render can rebuild (the glyphs, the interpreters idle between renders:
  ## the scene being left's) goes before a graph is refused for it: nothing
  ## else runs a graph.
  when not defined(frameosEmbedded):
    when defined(testing):
      if not converterRoomChecked: return ""
    else:
      return ""
  let need = converterRoomFor(appBytes)
  var free = availableRenderHeadroomBytes()
  if free < need:
    discard releaseRenderMemory()
    free = availableRenderHeadroomBytes()
  if free < need:
    result = "no room to write its app now (" & $(free div 1024) & " KB free, " & $(need div 1024) & " asked)"

proc started*(self: GraphConverter): bool =
  ## Whether a scene was asked of it: a frame with no graph compiles nothing.
  not self.app.isNil

const
  ConverterConfig = """{"name":"Converter","category":"data","fields":[{"name":"scene","type":"text"}],""" &
    """"output":[{"name":"result","type":"string"}]}"""
  ConverterNode = """{"keyword":"converter","config":{}}"""

proc start(self: GraphConverter) =
  # A frame of its own: the converter draws nothing and reads no setting,
  # and its interpreter is not the frame's scenes' to budget. (Text parsed,
  # not `%*`: this is in an ESP32's image too, where each literal built by
  # hand is code.)
  let frame = FrameConfig(width: 64, height: 48, rotate: 0, scalingMode: "cover", debug: false,
    saveAssets: newJBool(false), settings: newJObject(), timeZone: "UTC",
    js: JsRuntimeConfig(executionTimeoutMs: -1, memoryLimitMb: -1, maxStackKb: -1))
  var logger = Logger(frameConfig: frame, enabled: true)
  logger.log = proc(payload: JsonNode) =
    if payload.hasKey("error"): self.errors.add payload["error"].getStr()
  logger.enable = proc() = discard
  logger.disable = proc() = discard
  self.scene = FrameScene(id: "system/graphToApp".SceneId, frameConfig: frame, state: newJObject(), logger: logger)
  let node = DiagramNode(id: 1.NodeId, nodeType: "app", data: parseJson(ConverterNode))
  let files = newJObject()
  files["app.ts"] = newJString(ConverterApp)
  files["sceneGraphToApp.ts"] = newJString(uncompressDeflate(
    cast[pointer](graphToAppDeflated.cstring), graphToAppDeflated.len))
  files["config.json"] = newJString(ConverterConfig)
  self.app = initDynamicJsApp("converter", node, self.scene, files)

proc asApp*(self: GraphConverter, sceneJson: string): string =
  ## `sceneJson` (one scene) as the app written from its graph, JSON text;
  ## "" where the converter does not write it: no nodes, a node it refuses,
  ## anything it throws on. `problem` then says why, in the converter's
  ## words (the first node's it names).
  if self.app.isNil:
    self.start()
  inc self.asked
  self.errors.setLen(0)
  self.problem = ""
  # A graph still on a Pi's disk that names a built-in app a JavaScript app
  # replaced is given that app first (retired_apps.nim).
  self.app.setDynamicJsAppField("scene", VString(withRetiredApps(sceneJson)))
  let context = ExecutionContext(scene: self.scene, event: "render", payload: newJObject(), hasImage: false)
  let answer =
    try:
      self.app.getDynamicJsApp(context)
    except CatchableError as e:
      self.problem = e.msg
      return ""
  if self.errors.len > 0 or answer.kind notin {fkString, fkText}:
    self.problem = if self.errors.len > 0: self.errors[0] else: "the converter answered nothing"
    return ""
  result = answer.asString()
  if result.len > 0 and result[0] == '!':
    # Not a scene (which opens with a brace): why there is none.
    self.problem = result[1 .. ^1]
    result = ""

proc close*(self: GraphConverter) =
  ## The converter's interpreter let go: it is a megabyte nobody needs again.
  if not self.app.isNil:
    releaseJsAppRuntime(self.app)
    self.app = nil
    self.scene = nil
