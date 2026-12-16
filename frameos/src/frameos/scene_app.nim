## A scene that is one app (docs/scene-apps.md): `"app": "<key>"` naming an
## entry of the scene's own `apps`, and no nodes. The runtime gives it that
## app and no node: interpreter.runSceneApp renders it. The graph it stands
## for (`render` runs `image`, render/image stretched, whose image is `app`'s
## value) is what a reader of its JSON is handed, and what its log lines'
## node ids name. The scene says so itself: no graph is ever taken for one app
## by its shape. `docs/scene-app-fixtures.json` pins those nodes and which
## scenes are one app.
##
## Readers of a scene's JSON ask `sceneNodes` / `sceneEdges`, never
## `scene{"nodes"}`: a scene that is one app has none.

import std/json

const
  SceneAppNodeIds* = ["render", "app", "image"]
  SceneAppEdgeIds* = ["render-image", "app-image"]

proc sceneAppKey*(scene: JsonNode): string =
  ## The key of the app a scene is, "" for a scene of nodes. Only an entry
  ## of the scene's own `apps` (a JavaScript app) can be one: a built-in's
  ## keyword is never a scene's `app`, so nothing past the cloud's guard
  ## (cloud/scene_guard.nim) names one this way.
  if scene.isNil or scene.kind != JObject: return ""
  let app = scene{"app"}
  if app.isNil or app.kind != JString or app.getStr().len == 0: return ""
  let nodes = scene{"nodes"}
  if not nodes.isNil and nodes.kind == JArray and nodes.len > 0: return ""
  let apps = scene{"apps"}
  if apps.isNil or apps.kind != JObject or not apps.hasKey(app.getStr()) or
      apps[app.getStr()].kind != JObject:
    return ""
  app.getStr()

# The graph as text, for a reader of a scene's raw JSON (`sceneNodes`,
# `sceneEdges`). The runtime makes none of it: it keeps the names
# (`SceneAppNodeIds`, interpreter.sceneAppNames). The app's key goes between
# the two halves of the nodes, as a JSON string.
const
  SceneAppNodesHead = """[{"id":"render","type":"event","position":{"x":0,"y":0},"data":{"keyword":"render"}},""" &
    """{"id":"app","type":"app","position":{"x":0,"y":200},"data":{"keyword":"""
  SceneAppNodesTail = ""","config":{}}},""" &
    """{"id":"image","type":"app","position":{"x":300,"y":0},"data":{"keyword":"render/image","config":{"placement":"stretch"}}}]"""
  SceneAppEdgesText* = """[{"id":"render-image","type":"appNodeEdge","source":"render","target":"image",""" &
    """"sourceHandle":"next","targetHandle":"prev"},""" &
    """{"id":"app-image","type":"codeNodeEdge","source":"app","target":"image",""" &
    """"sourceHandle":"fieldOutput","targetHandle":"fieldInput/image"}]"""

proc sceneAppNodesText*(app: string): string =
  ## The nodes of the graph a scene that is `app` stands for, as JSON text.
  SceneAppNodesHead & escapeJson(app) & SceneAppNodesTail

proc sceneAppNodes*(app: string): JsonNode =
  ## The nodes of the graph a scene that is `app` stands for.
  parseJson(sceneAppNodesText(app))

proc sceneAppEdges*(): JsonNode =
  parseJson(SceneAppEdgesText)

proc sceneNodes*(scene: JsonNode): JsonNode =
  ## A scene's nodes, those of the graph it stands for when it is one app.
  let app = sceneAppKey(scene)
  if app.len > 0: return sceneAppNodes(app)
  result = scene{"nodes"}
  if result.isNil or result.kind != JArray: result = newJArray()

proc sceneEdges*(scene: JsonNode): JsonNode =
  if sceneAppKey(scene).len > 0: return sceneAppEdges()
  result = scene{"edges"}
  if result.isNil or result.kind != JArray: result = newJArray()
