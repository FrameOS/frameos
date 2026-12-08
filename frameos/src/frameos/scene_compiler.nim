## The scene compiler: a scene's diagram, as scenes.json holds it, turned into
## one JavaScript program that QuickJS compiles once and the scene then runs
## (docs/scene-compiler.md).
##
## The interpreter used to walk the graph on every run: a table lookup per
## node and per edge, the cache configuration read out of the node's JSON on
## every pass, a JSON envelope each way around every code node. The graph does
## not change between deploys, so all of that is decided once, when the scene
## starts: the flow after each node, which node feeds which field, which
## listeners an event reaches and what they filter on, where a cycle is. What
## is left at run time is the program: a function per node, calling the
## functions of the nodes that feed it.
##
## Here: the graph read off the edges (`sceneGraph`, which the image planner
## and the scene's init read too), a scene that is one app and needs no
## program (`singleApp`), and the graph handed to the compiler, which is
## JavaScript (scene_compiler.js: bytecode in the ESP32's image, loaded only
## while a scene compiles; as Nim it was 24.8 KB of flash).
##
## The values that travel between nodes stay the runtime's own (a Nim `Value`
## held by the scene, the program passing small integer handles), so an image,
## a spooled body or a colour reaches an app exactly as it did. Only a code
## node's arguments and result cross into JavaScript values, as they always
## did. The natives the program calls (`N.g`, `N.s`, …) are interpreter.nim's
## (`programOp`), handed to it through the kit (program_kit.nim `ProgramKit`).

import std/[json, tables, strutils]
import frameos/types
from frameos/node_config import readCacheConfig
from frameos/js_runtime/runtime import runSceneCompiler

{.push boundChecks: off, overflowChecks: off.}

const
  ProgramApps* = ["data/log", "data/parseJson", "data/prettyJson",
    "logic/breakIfRendering", "logic/ifElse", "logic/nextSleepDuration", "logic/setAsState"]
    ## Built-in apps the program runs itself, as JavaScript: no Nim app, no
    ## native call per run. What they do is the kit's (`AP`, bytecode on the
    ## ESP32): the compiler emits their config and one call (the list is
    ## scene_compiler.js's too). Their config.json
    ## says `"program": true`, which keeps them out of the app registry
    ## (src/apps/apps.nim, so out of every image), and they have no Nim module
    ## since compiled scenes went (2026.12.0). test_program_apps.nim checks the
    ## two lists.


proc isProgramApp*(keyword: string): bool = keyword in ProgramApps

proc nodeType(node: DiagramNode): string {.inline.} = node.nodeType

proc keyword(node: DiagramNode): string =
  if node.data.isNil or node.data.kind != JObject: "" else: node.data{"keyword"}.getStr()

proc addInput(table: var Table[int, seq[SceneInput]], target: int, input: SceneInput) =
  ## One input per field and kind, the last edge winning; in the order the
  ## edges came.
  let list = addr table.mgetOrPut(target, @[])
  for existing in list[].mitems:
    if existing.field == input.field and existing.inline == input.inline:
      existing = input
      return
  list[].add input

proc writeFieldTarget(node: DiagramNode, fieldPath: string, target: int) =
  ## A `field/<name>[i][j]` edge names a node for an app to run (logic/ifElse's
  ## thenNode, render/split's panels): its id goes into the app's config under
  ## the full path as written, where the app and the program's `C<id>` read it.
  if node.data.isNil or node.data.kind != JObject:
    node.data = newJObject()
  if not node.data.hasKey("config") or node.data["config"].kind != JObject:
    node.data["config"] = newJObject()
  node.data["config"][fieldPath] = %target

proc sceneGraph*(nodes: seq[DiagramNode], edges: seq[DiagramEdge]): SceneGraph =
  ## A scene's edges, read once: what the program is compiled from, what the
  ## image planner asks of a node's fields, and the edges nothing reads (for
  ## the scene's init to log). The one place an edge is classified.
  ##
  ## It writes each `field/<name>` edge's target into its node's config
  ## (`writeFieldTarget`), so the nodes are complete for the apps and for
  ## `compileScene` once the graph exists.
  result = SceneGraph(nodes: nodes)
  for i, node in nodes:
    result.index[node.id.int] = i
  for edge in edges:
    let sh = edge.sourceHandle
    let th = edge.targetHandle
    let target = edge.target.int
    if sh == "next" and th == "prev":
      result.next[edge.source.int] = target
    elif th.startsWith("fieldInput/") or th.startsWith("codeField/"):
      let field = th.split("/")[1]
      var input = SceneInput(field: field, source: edge.source.int)
      if sh.startsWith("code/"):
        input.inline = true
        input.snippet = sh.substr(5)
      elif sh != "fieldOutput" and sh != "stateOutput":
        if edge.edgeType != "codeNodeEdge":
          result.ignored.add edge
        continue
      if th[0] == 'f': result.appInputs.addInput(target, input)
      else: result.codeInputs.addInput(target, input)
    elif sh.startsWith("field/") and th == "prev":
      result.fieldTargets.add target
      if result.index.hasKey(edge.source.int):
        writeFieldTarget(nodes[result.index[edge.source.int]], sh.substr("field/".len), target)
    elif edge.edgeType != "codeNodeEdge":
      result.ignored.add edge

proc has(g: SceneGraph, id: int): bool {.inline.} = g.index.hasKey(id)
proc node(g: SceneGraph, id: int): DiagramNode {.inline.} = g.nodes[g.index[id]]

proc filters(node: DiagramNode): bool =
  ## Whether a listener may filter its payload: it has a config or a label
  ## (scene_compiler.js `eventFilters` reads which filter; none of the
  ## samples that are one app has either).
  let data = node.data
  if data.isNil or data.kind != JObject: return false
  let config = data{"config"}
  data.hasKey("label") or (not config.isNil and config.len > 0)

proc singleApp*(g: SceneGraph): tuple[app, image: int] =
  ## A scene that is one app drawn whole: a `render` event that runs
  ## render/image, whose image is that app's value, and nothing else. It is
  ## the shape of most scenes (100 of the 163 samples, and what a scene's
  ## `app` names, `interpreter.readScene`), and its render needs no program:
  ## `interpreter.runSceneApp` does what the program would. (0, 0) for any
  ## other graph.
  if g.nodes.len != 3 or g.next.len != 1 or g.appInputs.len != 1 or
      g.codeInputs.len > 0 or g.fieldTargets.len > 0:
    return
  var event, image, app = 0
  for node in g.nodes:
    let id = node.id.int
    if node.nodeType == "event" and node.keyword == "render" and not filters(node):
      event = id
    elif node.nodeType != "app" or readCacheConfig(node.data).enabled:
      return
    elif node.keyword == "render/image":
      image = id
    elif not isProgramApp(node.keyword):
      app = id
  if event == 0 or image == 0 or app == 0 or g.next.getOrDefault(event, 0) != image:
    return
  let inputs = g.appInputs.getOrDefault(image)
  if inputs.len != 1 or inputs[0].inline or inputs[0].field != "image" or inputs[0].source != app:
    return
  (app, image)

proc addInputs(text: var string, table: Table[int, seq[SceneInput]]) =
  text.add '['
  var k = 0
  for target, inputs in table:
    if k > 0: text.add ','
    inc k
    text.add '['
    text.add $target
    text.add ",["
    for i, input in inputs:
      if i > 0: text.add ','
      text.add '['
      escapeJson(input.field, text)
      text.add ','
      text.add $input.source
      text.add(if input.inline: ",1," else: ",0,")
      escapeJson(input.snippet, text)
      text.add ']'
    text.add "]]"
  text.add ']'

proc compilerInput*(g: SceneGraph, profile: bool, brokenCache: seq[(NodeId, string)]): string =
  ## The graph as scene_compiler.js reads it (its head says how).
  result = "{\"n\":["
  for k, node in g.nodes:
    if k > 0: result.add ','
    result.add '['
    result.add $node.id.int
    result.add ','
    escapeJson(node.nodeType, result)
    result.add ','
    let data = node.data
    if data.isNil or data.kind != JObject:
      result.add "null"
    else:
      # An app's config is its app's, not the program's: the program holds
      # a listener's (its filters), a dispatch's (its payload) and a program
      # app's.
      let config = node.nodeType != "app" or isProgramApp(node.keyword)
      var first = true
      result.add '{'
      for key, value in data.pairs:
        if config or key != "config":
          if not first: result.add ','
          first = false
          escapeJson(key, result)
          result.add ':'
          toUgly(result, value)
      result.add '}'
    result.add ']'
  result.add "],\"x\":["
  var k = 0
  for source, target in g.next:
    if k > 0: result.add ','
    inc k
    result.add '['
    result.add $source
    result.add ','
    result.add $target
    result.add ']'
  result.add "],\"a\":"
  result.addInputs(g.appInputs)
  result.add ",\"c\":"
  result.addInputs(g.codeInputs)
  result.add ",\"f\":["
  for i, target in g.fieldTargets:
    if i > 0: result.add ','
    result.add $target
  result.add(if profile: "],\"p\":true,\"b\":[" else: "],\"p\":false,\"b\":[")
  for i, (id, why) in brokenCache:
    if i > 0: result.add ','
    result.add '['
    result.add $id.int
    result.add ','
    escapeJson(why, result)
    result.add ']'
  result.add "]}"

proc compileScene*(g: SceneGraph, profile = false,
    brokenCache: seq[(NodeId, string)] = @[], asProgram = false, frameConfig: FrameConfig = nil): CompiledScene =
  ## The program for a scene. It evaluates to a function of the kit
  ## (`ProgramKit` called with interpreter.nim's natives, `programOp`)
  ## returning the scene's three ways in:
  ## `ev(event)` runs the event's listeners and says how many ran,
  ## `flow(id)` runs the flow from a node (an app's `execNode`) and
  ## `data(id)` gives a node's value (`getDataNode`).
  ##
  ## `profile` puts the per-node debug profile around every node
  ## (`frameConfig.debug`); `brokenCache` names cached nodes whose expression
  ## did not compile, and why: they say so on every run instead.
  ##
  ## A scene that is one app (`singleApp`) gets no program unless `asProgram`,
  ## and no JavaScript runs for it.
  if not asProgram:
    let one = singleApp(g)
    if one.app != 0:
      return CompiledScene(profile: profile, listens: @["render"], wholeFrame: true,
        sceneApp: one.app.NodeId, sceneImage: one.image.NodeId)
  result = CompiledScene(profile: profile, brokenCache: brokenCache)
  let answer = parseJson(runSceneCompiler(compilerInput(g, profile, brokenCache), frameConfig))
  result.source = answer{"s"}.getStr()
  result.wholeFrame = answer{"w"}.getBool()
  for event in answer{"l"}:
    result.listens.add event.getStr()
  for s in answer{"p"}:
    result.snippets.add ProgramSnippet(nodeId: s[0].getInt().NodeId, kind: ProgramSnippetKind(s[1].getInt()),
      name: s[2].getStr(), snippet: s[3].getStr(), firstLine: s[4].getInt(), lastLine: s[5].getInt())

proc compileScene*(nodes: seq[DiagramNode], edges: seq[DiagramEdge], profile = false,
    brokenCache: seq[(NodeId, string)] = @[], asProgram = false): CompiledScene =
  ## The program for nodes and edges not read yet (the tests).
  compileScene(sceneGraph(nodes, edges), profile, brokenCache, asProgram)

{.pop.}
