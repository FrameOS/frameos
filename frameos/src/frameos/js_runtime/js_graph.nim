## A scene of nodes as an app: the graph interpreter's side in Nim
## (docs/graph-interpreter.md). Part of app_runtime.nim, which includes it.
##
## The interpreter is JavaScript (graph/*.js), bytecode in the firmware. A
## scene of nodes has one JS app, this one: its `get()` runs the render
## events' flows, its `flow()` another event's, its `onEvent()` the scene's
## own apps that hear it. What is here: the app made of a scene
## (`initGraphApp`), its interpreter started (`graphNamespace`: the core, the
## parts its nodes need, the scene's own apps as modules), and `jsGraph`, the
## one native of its own, for what only the runtime can do.

const GraphFiles = [
  ## The core, then the parts in `GraphPart`'s order.
  compactJs(staticRead("graph/core.js")),
  compactJs(staticRead("graph/draw.js")),
  compactJs(staticRead("graph/make.js")),
  compactJs(staticRead("graph/photo.js")),
  compactJs(staticRead("graph/motion.js"))]

proc graphFile*(i: int): string = GraphFiles[i]
  ## For tools/prelude_bytecode.nim.

when defined(frameosPreludeBytecode):
  static:
    for i, file in GraphFiles:
      doAssert graphSourceChecksums[i] == preludeChecksum(file),
        "src/assets/prelude_bytecode.nim is stale (js_runtime/graph changed): rerun tools/prelude_bytecode.nim"
else:
  var graphCompiled: array[GraphFiles.len, string]
    ## Each file as bytecode, compiled by the first scene that needs it.

proc graphPartsFor(nodes: seq[DiagramNode]): set[1 .. 4] =
  ## The parts a scene's nodes need (the index in `GraphFiles`).
  for node in nodes:
    let keyword = if node.data.isNil: "" else: node.data{"keyword"}.getStr()
    case keyword
    of "render/text", "render/color", "render/gradient", "render/svg", "render/opacity", "render/split": result.incl 1
    of "data/newImage", "data/resizeImage", "data/rotateImage", "data/qr", "data/rstpSnapshot", "data/downloadUrl",
       "setSceneState": result.incl 2
    of "data/downloadImage", "data/localImage": result.incl 3
    of "render/zoomPan": result.incl 4
    else: discard

proc graphFunction(ctx: ptr JSContext, i: int): JSValue =
  ## A file of the interpreter evaluated: the function it is.
  when defined(frameosPreludeBytecode):
    evalScriptBytecode(ctx, graphBytecode[i])
  else:
    if graphCompiled[i].len == 0:
      graphCompiled[i] = scriptBytecode(ctx, GraphFiles[i], "<frameos:graph>")
    evalScriptBytecode(ctx, graphCompiled[i])

proc setOwned(ctx: ptr JSContext, o: JSValue, name: cstring, value: JSValue) {.inline.} =
  discard JS_SetPropertyStr(ctx, o, name, value)

proc graphToJs(ctx: ptr JSContext, graph: GraphApp): JSValue =
  ## The nodes, the edges and the fields' types as `link` reads them.
  let nodes = JS_NewArray(ctx)
  for i, node in graph.nodes:
    var data = node.data
    if data.isNil or data.kind != JObject:
      data = newJObject()
    elif data.hasKey("sources"):
      # (An app written in its node: its files are modules, not data.)
      data = newJObject()
      for key, value in node.data:
        if key != "sources": data[key] = value
    let o = JS_NewObject(ctx)
    ctx.setOwned(o, "id", JS_NewInt32(ctx, node.id.int32))
    ctx.setOwned(o, "type", nimStringToJS(ctx, node.nodeType))
    ctx.setOwned(o, "data", jsonToJS(ctx, data))
    discard JS_SetPropertyUint32(ctx, nodes, i.uint32, o)
  let edges = JS_NewArray(ctx)
  for i, edge in graph.edges:
    let o = JS_NewObject(ctx)
    ctx.setOwned(o, "source", JS_NewInt32(ctx, edge.source.int32))
    ctx.setOwned(o, "target", JS_NewInt32(ctx, edge.target.int32))
    ctx.setOwned(o, "sourceHandle", nimStringToJS(ctx, edge.sourceHandle))
    ctx.setOwned(o, "targetHandle", nimStringToJS(ctx, edge.targetHandle))
    discard JS_SetPropertyUint32(ctx, edges, i.uint32, o)
  let fields = JS_NewArray(ctx)
  for i, field in graph.fields:
    let o = JS_NewObject(ctx)
    ctx.setOwned(o, "name", nimStringToJS(ctx, field.name))
    ctx.setOwned(o, "type", nimStringToJS(ctx, field.fieldType))
    discard JS_SetPropertyUint32(ctx, fields, i.uint32, o)
  result = JS_NewObject(ctx)
  ctx.setOwned(result, "nodes", nodes)
  ctx.setOwned(result, "edges", edges)
  ctx.setOwned(result, "fields", fields)

proc inComment(text: string, at: int): bool =
  ## Whether `at` is in a comment: after a `//` on its line, or between a `/*`
  ## and its end.
  let line = text.rfind('\n', last = at) + 1
  let slashes = text.find("//", line)
  if slashes >= 0 and slashes < at: return true
  let open = text.rfind("/*", last = at)
  open >= 0 and text.rfind("*/", last = at) < open

proc ownFrameos(text: string): bool =
  ## Whether a file can be given its node's `frameos` (graphModuleText): not
  ## one that names something so itself (but for TypeScript's `declare`).
  for declaring in ["const frameos", "let frameos", "var frameos", "function frameos", " as frameos"]:
    var at = text.find(declaring)
    while at >= 0:
      if (at < 8 or text[at - 8 ..< at] != "declare ") and not text.inComment(at): return false
      at = text.find(declaring, at + 1)
  true

proc graphModuleText(runtime: JsAppRuntime, name, text: string): string =
  ## A file of one of the scene's own apps. Where it speaks of `frameos` it is
  ## given its node's (graph/core.js `__frameosFor`): what it fetches is placed
  ## as the image node it feeds says, what it remembers is its own. On its first
  ## line, so an error's line is the file's.
  if "frameos" in text and not name.endsWith(".json") and ownFrameos(text):
    let slash = name.find('/')
    for own in runtime.graph.own:
      if own.folder.len == slash and name.startsWith(own.folder):
        return "const frameos=__frameosFor(" & $own.id & ");" & text
  text

proc graphNamespace(runtime: JsAppRuntime): JSValue =
  ## The interpreter in the scene's context, linked at its first call: the
  ## object the prelude's registry holds as this app's module.
  let
    graph = runtime.graph
    ctx = runtime.js.context
  proc called(fn: JSValue, args: openArray[JSValue]): JSValue =
    result = JS_Call(ctx, fn, jsUndefined(ctx), args.len.cint, unsafeAddr args[0])
    for value in args: JS_FreeValue(ctx, value)
    JS_FreeValue(ctx, fn)
    if JS_IsException(result) != 0:
      raise newException(JSException, "The graph interpreter did not start: " & jsExceptionDetails(ctx).message)
  let kit = called(graphFunction(ctx, 0), [nimBoolToJS(ctx, runtime.sourceName.endsWith('x'))])
  let parts = JS_NewArray(ctx)
  var n = 0'u32
  for part in graph.parts:
    discard JS_SetPropertyUint32(ctx, parts, n, graphFunction(ctx, part))
    inc n
  # The scene's own apps, each node's a module of its own. One that does not
  # compile fails its node, at every call, not the scene.
  let mods = JS_NewObject(ctx)
  for own in graph.own:
    let o = JS_NewObject(ctx)
    var main = ""
    for name in JsAppSourceNames:
      if runtime.sources.hasAppFile(own.folder & "/" & name):
        main = own.folder & "/" & name
        break
    try:
      if main.len == 0:
        raise newException(JSException, "The app \"" & own.folder & "\" has no file that could be read")
      ctx.setOwned(o, "module", runtime.js.evalModuleNamespace(
        runtime.graphModuleText(main, runtime.sources[main].getStr()), runtime.modulePrefix & main, quicktsFlagsFor(main)))
    except CatchableError as error:
      ctx.setOwned(o, "error", nimStringToJS(ctx, runtime.appText(error.msg)))
    ctx.setOwned(o, "config", jsonToJS(ctx, own.config))
    ctx.setOwned(o, "scaled", nimBoolToJS(ctx, main.endsWith('x')))
    ctx.setOwned(o, "draws", nimBoolToJS(ctx, own.draws))
    discard JS_SetPropertyUint32(ctx, mods, own.id.uint32, o)
  let app = JS_GetPropertyStr(ctx, kit, "app")
  JS_FreeValue(ctx, kit)
  result = called(app, [graphToJs(ctx, graph), mods, parts, nimStringToJS(ctx, graph.saved)])
  for (id, image) in graph.held:
    runtime.images[id] = image
    runtime.keptImageIds.add id
  graph.saved = ""
  graph.held.setLen(0)

proc saveGraph(runtime: JsAppRuntime, pictures: bool) {.raises: [].} =
  ## Before a graph's interpreter is let go for its memory: what its nodes
  ## keep between renders, as text, and the pictures among it, for the next
  ## one (graphNamespace). A frame short of memory lets interpreters go at
  ## every render, and a feed cached for an hour or a photo for a day was
  ## fetched again at each. `pictures`: not when an allocation just failed.
  let graph = runtime.graph
  graph.saved = ""
  graph.held.setLen(0)
  try:
    let ctx = runtime.js.context
    let args = [JS_NewInt32(ctx, runtime.appKey.int32), nimStringToJS(ctx, "save")]
    let text = callGlobalFunction(ctx, "__frameosInvoke", args)
    for value in args: JS_FreeValue(ctx, value)
    if JS_IsException(text) != 0: JS_FreeValue(ctx, JS_GetException(ctx))
    elif jsIsString(text): graph.saved = toNimString(ctx, text)
    JS_FreeValue(ctx, text)
    if graph.saved.len > 0 and pictures:
      for id in runtime.keptImageIds:
        let image = runtime.images.getOrDefault(id, nil)
        if not image.isNil: graph.held.add((id, image))
  except Exception:
    graph.saved = "" # nothing is kept: it is made again

proc initGraphApp*(scene: InterpretedFrameScene, graph: GraphApp, node: DiagramNode, name: string,
    sources: JsonNode, reload: proc (): JsonNode): AppRoot =
  ## The one app a scene of nodes is. `node`: whose id and name its log lines
  ## carry. `sources`: the files of the scene's own apps, each under its
  ## folder; `reload` reads them again for an interpreter that starts again.
  ## It asks for what its apps ask for, and hears what they hear: one scene,
  ## one answer of its owner's.
  var lists = [newJArray(), newJArray(), newJArray()]
  const Names = ["permissions", "settings", "events"]
  var tree, scaled = false
  for own in graph.own:
    for i, name in Names:
      let given = own.config{name}
      if given.isNil or given.kind != JArray: continue
      for item in given:
        if item notin lists[i].elems: lists[i].add item
    if own.config{"jsx"}.getStr() == "tree": tree = true
    if sources.hasAppFile(own.folder & "/app.tsx") or sources.hasAppFile(own.folder & "/app.jsx"): scaled = true
  graph.parts = graphPartsFor(graph.nodes)
  if 3 in graph.parts:
    # Local Image's reach: a folder anywhere on the frame.
    lists[0].add %"files"
  let config = %*{"category": "data", "output": [{"name": "image", "type": "image"}],
    "permissions": lists[0], "settings": lists[1]}
  if lists[2].len > 0: config["events"] = lists[2]
  result = initDynamicJsApp("graph", DiagramNode(id: node.id, nodeType: "app", data: %*{"name": name}), scene,
    %*{"app.js": "graph", "config.json": $config})
  let runtime = DynamicJsApp(result).runtime
  runtime.graph = graph
  runtime.sourceName = if scaled: "graph.jsx" else: "graph.js"
  runtime.sources = sources
  runtime.reload = reload
  if tree: runtime.tree = true

var graphSceneRunner*: proc(scene: InterpretedFrameScene, nodeId: NodeId, state: JsonNode,
    context: ExecutionContext) {.nimcall.}
  ## Set by the interpreter: a scene node's turn, `state` what its wired
  ## inputs set of its scene's, in `context` (its canvas the node's room).

const PictureSpareBytes = 256 * 1024
  ## Render memory a picture of a graph's own leaves on a device.

proc payAround(context: ExecutionContext, canvas: Image, boxes: seq[array[4, int]]) =
  ## The background the render owes, painted around `boxes` (x, y, width,
  ## height in the canvas's pixels): the cells of scene nodes, each of which
  ## paints its own or leaves what the canvas holds (scene_rhythm.nim).
  if not context.backgroundPending:
    return
  context.backgroundPending = false
  var left = @[[0, 0, canvas.width, canvas.height]]
  for b in boxes:
    var rest: seq[array[4, int]]
    for r in left:
      let
        x0 = max(r[0], b[0])
        y0 = max(r[1], b[1])
        x1 = min(r[0] + r[2], b[0] + b[2])
        y1 = min(r[1] + r[3], b[1] + b[3])
      if x1 <= x0 or y1 <= y0:
        rest.add r
        continue
      if y0 > r[1]: rest.add [r[0], r[1], r[2], y0 - r[1]]
      if y1 < r[1] + r[3]: rest.add [r[0], y1, r[2], r[1] + r[3] - y1]
      if x0 > r[0]: rest.add [r[0], y0, x0 - r[0], y1 - y0]
      if x1 < r[0] + r[2]: rest.add [x1, y0, r[0] + r[2] - x1, y1 - y0]
    left = rest
  for r in left:
    canvas.view(r[0], r[1], r[2], r[3]).fill(context.backgroundColor)

proc graphBoxes(e: JsAppEvalEnv, ctx: ptr JSContext, flat: JSValueConst): seq[array[4, int]] =
  ## Rooms, four numbers each in the app's pixels, as rectangles of the canvas.
  let context = e.context
  if not context.hasImage or context.image.isNil: return
  let numbers = appValueToJson(ctx, flat)
  for i in countup(0, numbers.len - 4, 4):
    var r: array[4, float32]
    for j in 0 ..< 4: r[j] = numbers[i + j].getFloat().float32
    let (image, x, y) = viewAt(context.image, r, e.runtime.jsxScale(e.owner))
    result.add [x, y, image.width, image.height]

proc fitGraphUis*(app: AppRoot, context: ExecutionContext) =
  ## The UIs a graph's render returned are drawn over its canvas now: each
  ## room's fitted into the panel's range, as the image node that showed it
  ## fitted every picture it drew. (One alone in the render is the scene's
  ## picture, fitted like any.)
  let graph = DynamicJsApp(app).runtime.graph
  if graph.isNil: return
  if context.fitByApp and context.hasImage and not context.image.isNil:
    for r in graph.fits: applyAutoFitToDrawn(context.image, r[0], r[1], r[2], r[3])
  graph.fits.setLen(0)

proc jsRoom(ctx: ptr JSContext, room: JSValueConst): array[4, float32] =
  ## A room as the interpreter writes one; nothing (the whole picture) for null.
  if jsIsObject(room):
    for i in 0 ..< 4:
      let v = JS_GetPropertyUint32(ctx, room, i.uint32)
      result[i] = jsNumber(ctx, v, 0)
      JS_FreeValue(ctx, v)

proc graphScene(e: JsAppEvalEnv, ctx: ptr JSContext, id: NodeId, target, box, state: JSValueConst, index: int, key: string) =
  ## A scene node in a flow: its scene in the node's room, as the Split app
  ## ran it in a cell; an event's flow hands it the event.
  let context = e.context
  let owner = InterpretedFrameScene(e.owner.scene)
  let given = appValueToJson(ctx, state)
  if context.event != "render" or not context.hasImage or context.image.isNil:
    graphSceneRunner(owner, id, given, context)
    return
  let r = jsRoom(ctx, box)
  var image: Image
  if jsIsObject(target):
    image = e.drawTarget(refId(ctx, target), r).image
  else:
    let scale = e.runtime.jsxScale(e.owner)
    if r[2] > 0 and r[3] > 0:
      let (_, x, y) = viewAt(context.image, r, scale)
      let view = viewAt(context.image, r, scale).image
      payAround(context, context.image, @[[x, y, view.width, view.height]])
    else:
      payAround(context, context.image, @[[0, 0, context.image.width, context.image.height]])
    let canvas = e.appCanvas()
    if not canvas.isNil:
      context.fitByApp = true
      image = if r[2] > 0 and r[3] > 0: e.boxView(canvas, r) else: canvas
  if image.isNil:
    raise newException(ValueError, "This render has no canvas to draw into")
  let cell = ExecutionContext(scene: context.scene, image: image, hasImage: true, event: context.event,
    payload: context.payload, parent: context, loopIndex: index, loopKey: key, nextSleep: context.nextSleep)
  graphSceneRunner(owner, id, given, cell)
  context.nextSleep = cell.nextSleep
  if cell.image != image:
    image.draw(cell.image)

proc graphLog(e: JsAppEvalEnv, ctx: ptr JSContext, payload: JSValueConst) =
  ## A log line about a node: whose scene it is, the id the scene JSON gave
  ## the node (the editor puts the error on it, frameRuntimeErrors.ts), the
  ## app's own file names in its stack.
  let line = appValueToJson(ctx, payload)
  if line.kind != JObject: return
  let owner = InterpretedFrameScene(e.owner.scene)
  line["sceneId"] = %owner.id.string
  for name in ["error", "stacktrace"]:
    let text = line{name}.getStr()
    if text.len > 0: line[name] = %describeJsError(e.runtime.appText(text))
  let node = owner.nodes.getOrDefault(line{"nodeId"}.getInt().NodeId, nil)
  if not node.isNil and not node.data.isNil:
    let source = node.data{"__frameosSourceNodeId"}
    if not source.isNil: line["sourceNodeId"] = source
  owner.logger.log(line)

proc jsGraph(ctx: ptr JSContext, args: seq[JSValue]): JSValue {.nimcall.} =
  ## What the graph interpreter asks of the runtime and no app may: the call's
  ## number, then its arguments (graph/core.js).
  result = jsUndefined(ctx)
  let e = env(ctx)
  if e.isNil or e.runtime.graph.isNil or args.len < 2:
    return
  template a(i: int): JSValue = (if i < args.len: args[i] else: jsUndefined(ctx))
  case jsNumber(ctx, args[0], -1).int
  of 0: e.graphLog(ctx, a(1)) # (line)
  of 1: # (node, target or null, room or null, state, loopIndex, loopKey)
    try:
      e.graphScene(ctx, jsNumber(ctx, a(1), 0).int.NodeId, a(2), a(3), a(4), jsNumber(ctx, a(5), 0).int, valueText(ctx, a(6)))
    except CatchableError as err:
      return JS_ThrowInternalError(ctx, "%s", err.msg.cstring)
  of 2: # (the boxes, four numbers each)
    if e.context.backgroundPending: payAround(e.context, e.context.image, graphBoxes(e, ctx, a(1)))
  of 3: # (what an app made, width, height): as a picture
    let context = ExecutionContext(scene: e.context.scene, hasImage: true, event: e.context.event,
      payload: e.context.payload, loopIndex: 0, loopKey: ".", nextSleep: e.context.nextSleep,
      image: newImage(max(1, jsNumber(ctx, a(2), 1).int), max(1, jsNumber(ctx, a(3), 1).int)))
    try:
      let image = e.runtime.toValue(e.owner, context, a(1), "image").asImage()
      if image.isNil: return jsNull(ctx)
      return jsonToJS(ctx, e.runtime.storeTransientImageJson(image))
    except CatchableError as err:
      return JS_ThrowInternalError(ctx, "%s", err.msg.cstring)
  of 4: # (picture, message, room or null, fitted): an error in words
    let image = e.drawTarget(refId(ctx, a(1)), jsRoom(ctx, a(3))).image
    if not image.isNil:
      renderErrorInto(image, image.width, image.height, valueText(ctx, a(2)))
      if toNimBool(ctx, a(4)): e.fitPlaced(image)
  of 6: # (the rooms, four numbers each): UIs that wait, fitted once they are drawn (fitGraphUis)
    e.runtime.graph.fits.setLen(0)
    for box in graphBoxes(e, ctx, a(1)):
      if box notin e.runtime.graph.fits: e.runtime.graph.fits.add box
  of 5: # (name, text): text of the scene's as a function, compiled alone
    let text = valueText(ctx, a(2))
    let name = "<frameos:" & valueText(ctx, a(1)) & ">"
    result = compileStack(ctx, JS_Eval(ctx, text.cstring, text.len.csize_t, name.cstring,
      (JS_EVAL_TYPE_GLOBAL or JS_EVAL_FLAG_STRICT or snippetEvalFlags).cint))
    if JS_IsException(result) == 0 and JS_IsFunction(ctx, result) == 0:
      # Text that closed the function around it.
      JS_FreeValue(ctx, result)
      return JS_ThrowSyntaxError(ctx, "%s", "the code closes a bracket it did not open".cstring)
  of 7: # (width, height, as many again): the size a picture of that size may have now
    let (width, height) = (max(1, jsNumber(ctx, a(1), 1).int), max(1, jsNumber(ctx, a(2), 1).int))
    let bytes = width * height * 4
    # All of it where it fits with room for what is drawn next; else what a
    # decoded picture may have, and what it is placed in stretches it.
    var size = (width: width, height: height)
    if runsAsEmbedded() and (bytes > availableRenderBytes() or
        bytes * (1 + jsNumber(ctx, a(3), 0).int) + PictureSpareBytes > decodeHeadroomBytes()):
      size = boundedRequestedDimensions(width, height)
    return jsonToJS(ctx, %*[size.width, size.height])
  of 12: # (node, event, payload): a dispatch node
    dispatchFromScene(e.owner.scene, valueText(ctx, a(2)), appValueToJson(ctx, a(3)), jsNumber(ctx, a(1), 0).int, e.context.event)
  of 11: e.context.fitByApp = true # the render's picture is left as it is drawn
  of 10: # (picture): one of this render's, drawn from for the last time
    let id = refId(ctx, a(1))
    let at = e.runtime.transientImageIds.find(id)
    if at >= 0:
      e.runtime.transientImageIds.delete(at)
      e.runtime.images.del(id)
  of 8: # (picture, box): a photo decoded into a picture, fitted as its image node did
    let image = e.drawTarget(refId(ctx, a(1)), jsRoom(ctx, a(2))).image
    if not image.isNil and not isImageGraded(image): applyAutoFitToDrawn(image, 0, 0, image.width, image.height)
  of 9: # (picture): turned half way round, where it is
    let image = e.runtime.images.getOrDefault(refId(ctx, a(1)), nil)
    if image.isNil: return nimBoolToJS(ctx, false)
    image.flipHorizontal()
    image.flipVertical()
    return nimBoolToJS(ctx, true)
  else: discard

proc flowDynamicJsApp*(app: AppRoot, context: ExecutionContext): int =
  ## An event's flows of a scene of nodes: how many listeners ran.
  let dynamicApp = DynamicJsApp(app)
  let runtime = dynamicApp.runtime
  runtime.init(dynamicApp, dynamicApp.configJson)
  try:
    runtime.midCall:
      let ran = runtime.invoke(dynamicApp, dynamicApp.configJson, context, "flow")
      result = if jsIsNumber(ran): toNimFloat(runtime.js.context, ran).int else: 0
      JS_FreeValue(runtime.js.context, ran)
  finally:
    runtime.clearTransientImages()

when defined(testing):
  proc graphValueForTest*(app: AppRoot, nodeId: NodeId, context: ExecutionContext, flow = false): Value =
    ## A node's value, as the nodes it feeds get it; with `flow`, the flow from it run.
    let dynamicApp = DynamicJsApp(app)
    let runtime = dynamicApp.runtime
    let was = (context.loopKey, context.loopIndex)
    context.loopKey = $nodeId.int
    context.loopIndex = ord(flow) + 2 * ord(InterpretedFrameScene(app.scene).isRendering)
    defer: (context.loopKey, context.loopIndex) = was
    runtime.init(dynamicApp, dynamicApp.configJson)
    runtime.midCall:
      let value = runtime.invoke(dynamicApp, dynamicApp.configJson, context, "value", raiseOnError = true)
      let id = refId(runtime.js.context, value)
      result =
        if jsIsObject(value) and JS_IsArray(runtime.js.context, value) == 0 and id in runtime.images: VImage(runtime.images[id])
        elif jsIsObject(value) or JS_IsArray(runtime.js.context, value) != 0: VJson(appValueToJson(runtime.js.context, value))
        else: runtime.toValue(dynamicApp, context, value, "")
      JS_FreeValue(runtime.js.context, value)
