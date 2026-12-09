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

const ConverterApp = """
import { graphToApp } from './sceneGraphToApp'
export function get(app) {
  const written = graphToApp(JSON.parse(app.config.scene)).scene
  return written ? JSON.stringify(written) : ''
}
"""

type GraphConverter* = ref object
  app: AppRoot
  scene: FrameScene
  errors: seq[string]
  asked*: int ## scenes it was asked to write

proc newGraphConverter*(): GraphConverter =
  ## Nothing is compiled until the first scene is asked of it.
  GraphConverter()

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
  ## anything it throws on. The caller keeps that scene as it is.
  if self.app.isNil:
    self.start()
  inc self.asked
  self.errors.setLen(0)
  self.app.setDynamicJsAppField("scene", VString(sceneJson))
  let context = ExecutionContext(scene: self.scene, event: "render", payload: newJObject(), hasImage: false)
  let answer =
    try:
      self.app.getDynamicJsApp(context)
    except CatchableError:
      return ""
  if self.errors.len > 0 or answer.kind notin {fkString, fkText}:
    return ""
  answer.asString()

proc close*(self: GraphConverter) =
  ## The converter's interpreter let go: it is a megabyte nobody needs again.
  if not self.app.isNil:
    releaseJsAppRuntime(self.app)
    self.app = nil
    self.scene = nil
