import frameos/utils/failing
## A scene of nodes as an app: the graph interpreter's side in Nim
## (docs/graph-interpreter.md). Part of app_runtime.nim, which includes it.
##
## The interpreter is JavaScript (graph/*.js), bytecode in the firmware,
## deflated there and inflated a file at a time as it is read. A scene of
## nodes has one JS app, this one: its `get()` runs the render events' flows,
## its `flow()` another event's, its `onEvent()` the scene's own apps that
## hear it. What is here: the app made of a scene
## (`initGraphApp`), its interpreter started (`graphNamespace`: the core and
## the scene's own apps as modules), and `jsGraph`, the
## one native of its own, for what only the runtime can do.

const GraphFiles = [
  ## The core, then its parts (`PART` in core.js), each read by the first node of its.
  compactJs(staticRead("graph/core.js")),
  compactJs(staticRead("graph/draw.js")),
  compactJs(staticRead("graph/make.js")),
  compactJs(staticRead("graph/photo.js")),
  compactJs(staticRead("graph/motion.js")),
  compactJs(staticRead("graph/time.js"))]

const GraphFileCount* = GraphFiles.len

proc graphFile*(i: int): string = GraphFiles[i]
  ## For tools/prelude_bytecode.nim.

when defined(frameosPreludeBytecode):
  static:
    doAssert graphSourceChecksums.len == GraphFiles.len and graphBytecodeLengths.len == GraphFiles.len,
      "src/assets/prelude_bytecode.nim is stale (js_runtime/graph has another number of files): rerun tools/prelude_bytecode.nim"
    for i, file in GraphFiles:
      doAssert graphSourceChecksums[i] == preludeChecksum(file),
        "src/assets/prelude_bytecode.nim is stale (js_runtime/graph changed): rerun tools/prelude_bytecode.nim"
else:
  var graphCompiled: array[GraphFiles.len, string]
    ## Each file as bytecode, compiled by the first scene that needs it.

proc graphFunction(ctx: ptr JSContext, i: int): JSValue =
  ## A file of the interpreter evaluated: the function it is.
  when defined(frameosPreludeBytecode):
    # The image holds each file deflated: inflated for this read, then let go.
    evalScriptBytecode(ctx, imageInflated(graphBytecode[i], graphBytecodeLengths[i]))
  else:
    if graphCompiled[i].len == 0:
      graphCompiled[i] = scriptBytecode(ctx, GraphFiles[i], "<frameos:graph>")
    evalScriptBytecode(ctx, graphCompiled[i])

proc setOwned(ctx: ptr JSContext, o: JSValue, name: cstring, value: JSValue) {.noinline.} =
  discard JS_SetPropertyStr(ctx, o, name, value)

proc graphToJs(ctx: ptr JSContext, graph: GraphApp): JSValue =
  ## The nodes, the edges and the fields' types as `link` reads them: three
  ## flat lists, one value after the other.
  var lists: array[3, JSValue]
  for list in lists.mitems: list = JS_NewArray(ctx)
  var n: array[3, uint32]
  proc add(list: int, value: JSValue) =
    discard JS_SetPropertyUint32(ctx, lists[list], n[list], value)
    inc n[list]
  for node in graph.nodes:
    add(0, JS_NewInt32(ctx, node.id.int32))
    add(0, nimStringToJS(ctx, node.nodeType))
    add(0, jsonToJS(ctx, node.data))
  for edge in graph.edges:
    add(1, JS_NewInt32(ctx, edge.source.int32))
    add(1, JS_NewInt32(ctx, edge.target.int32))
    add(1, nimStringToJS(ctx, edge.sourceHandle))
    add(1, nimStringToJS(ctx, edge.targetHandle))
  for field in graph.fields:
    add(2, nimStringToJS(ctx, field.name))
    add(2, nimStringToJS(ctx, field.fieldType))
  result = JS_NewArray(ctx)
  for i, list in lists: discard JS_SetPropertyUint32(ctx, result, i.uint32, list)

proc ownFrameos(runtime: JsAppRuntime, name: string): string =
  ## What goes before a file of one of the scene's own apps, on its first line
  ## (an error's line is the file's): its node's `frameos` (graph/core.js
  ## `__frameosFor`), so that what it fetches is placed as the image node it
  ## feeds says and what it remembers is its own. A file that names something
  ## so itself does not compile with it, and is compiled without.
  for own in runtime.graph.own:
    if name.startsWith(own.folder & "/"):
      return "const frameos=__frameosFor(" & $own.node.id.int & ");"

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
      failJs("The graph interpreter did not start: " & jsExceptionDetails(ctx).message)
  let kit = called(graphFunction(ctx, 0), [nimBoolToJS(ctx, runtime.sourceName.endsWith('x'))])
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
    var before = runtime.ownFrameos(main)
    while true:
      try:
        ctx.setOwned(o, "module", runtime.js.evalModuleNamespace(before & runtime.appFile(main),
          runtime.modulePrefix & main, quicktsFlagsFor(main)))
      except CatchableError as error:
        if before.len > 0:
          before = ""
          continue
        ctx.setOwned(o, "error", nimStringToJS(ctx, runtime.appText(error.msg)))
      break
    ctx.setOwned(o, "config", jsonToJS(ctx, own.config))
    ctx.setOwned(o, "scaled", nimBoolToJS(ctx, main.endsWith('x')))
    ctx.setOwned(o, "draws", nimBoolToJS(ctx, own.draws))
    discard JS_SetPropertyUint32(ctx, mods, own.node.id.uint32, o)
  let app = JS_GetPropertyStr(ctx, kit, "app")
  JS_FreeValue(ctx, kit)
  result = called(app, [graphToJs(ctx, graph), mods, nimStringToJS(ctx, graph.saved)])
  for (id, image) in graph.held:
    runtime.images[id] = image
    runtime.keptImageIds.add id
  graph.saved = ""
  graph.held.setLen(0)

proc saveGraph(runtime: JsAppRuntime) {.raises: [].} =
  ## Before a graph's interpreter is let go for its memory: what its nodes
  ## keep between renders, as text, and the pictures among it, for the next
  ## one (graphNamespace). A frame short of memory lets interpreters go at
  ## every render, and a feed cached for an hour or a photo for a day was
  ## fetched again at each.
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
    if graph.saved.len > 0:
      for id in runtime.keptImageIds:
        let image = runtime.images.getOrDefault(id, nil)
        if not image.isNil: graph.held.add((id, image))
  except Exception:
    graph.saved = "" # nothing is kept: it is made again

proc initGraphApp*(scene: InterpretedFrameScene, graph: GraphApp, node: DiagramNode,
    reload: proc (): JsonNode): AppRoot =
  ## The one app a scene of nodes is. `node`: whose id and name its log lines
  ## carry. `reload` reads the files of the scene's own apps, each under its
  ## folder, now and for an interpreter that starts again. It asks for what
  ## its apps ask for, and hears what they hear: one scene, one answer of its
  ## owner's.
  let sources = reload()
  let config = newJObject()
  for name in ["permissions", "settings", "events"]:
    let all = newJArray()
    for own in graph.own.mitems:
      if own.config.isNil:
        own.config = strictJsonObject(sources{own.folder & "/config.json"}.getStr())
        if own.config.isNil: own.config = newJObject()
      let given = own.config{name}
      if not given.isNil and given.kind == JArray: all.elems.add given.elems
    if name == "permissions":
      # Local Image's reach: a folder anywhere on the frame. Its node's
      # alone: the keyword on a node of another kind runs no Local Image.
      for node in graph.nodes:
        if node.nodeType == "app" and node.data.strAt("keyword") == "data/localImage": all.add %"files"
    if all.len > 0: config[name] = all
  result = initDynamicJsApp(node.data.strAt("keyword", "graph"), node, scene, sources, reload, config)
  let runtime = DynamicJsApp(result).runtime
  runtime.category = "data"
  runtime.outputType = "image"
  runtime.graph = graph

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
    for r in graph.fits: applyAutoFitToDrawn(context.image, r[0], r[1], r[2], r[3], over = true)
  graph.fits.setLen(0)

proc jsRoom(ctx: ptr JSContext, room: JSValueConst): array[4, float32] =
  ## A room as the interpreter writes one; nothing (the whole picture) for null.
  if jsIsObject(room):
    for i in 0 ..< 4:
      let v = JS_GetPropertyUint32(ctx, room, i.uint32)
      result[i] = jsNumber(ctx, v, 0)
      JS_FreeValue(ctx, v)

proc runGraphScenes*(app: AppRoot, context: ExecutionContext) =
  ## The scene nodes a render came to, each drawn in its room now: with the
  ## interpreter that named them off the stack, where a split in a layout had
  ## two of them above its scene's own (stack overflow on an ESP32).
  let graph = DynamicJsApp(app).runtime.graph
  if graph.isNil or graph.scenes.len == 0: return
  let scene = InterpretedFrameScene(app.scene)
  let waiting = move graph.scenes
  graph.scenes = @[]
  for it in waiting:
    it.cell.nextSleep = context.nextSleep
    try:
      graphSceneRunner(scene, it.id, it.state, it.cell)
      if it.cell.image != it.room: it.room.draw(it.cell.image)
    except CatchableError as error:
      scene.logger.log(objectOf({"event": "runEventInterpreted:error", "sceneId": scene.id.string,
        "contextEvent": context.event, "nodeId": it.id.int, "error": error.msg}))
    context.nextSleep = it.cell.nextSleep

proc forgetGraphScenes*(app: AppRoot) =
  ## Before a render, after one that failed or was aborted.
  let graph = DynamicJsApp(app).runtime.graph
  if not graph.isNil: graph.scenes.setLen(0)

proc graphScene(e: JsAppEvalEnv, ctx: ptr JSContext, id: NodeId, target, box, state: JSValueConst, index: int, key: string) =
  ## A scene node in a flow: its scene in the node's room, as the Split app
  ## ran it in a cell, once the render's own canvas is the room's; an event's
  ## flow hands it the event.
  let context = e.context
  let given = appValueToJson(ctx, state)
  if context.event != "render" or not context.hasImage or context.image.isNil:
    graphSceneRunner(InterpretedFrameScene(e.owner.scene), id, given, context)
    return
  let r = jsRoom(ctx, box)
  var image: Image
  if jsIsObject(target):
    image = e.drawTarget(refId(ctx, target), r).image
  else:
    context.fitByApp = true
    image = e.appCanvas()
    if not image.isNil and r[2] > 0: image = e.boxView(image, r)
  if image.isNil:
    failValue("This render has no canvas to draw into")
  e.runtime.graph.scenes.add((id, given, ExecutionContext(scene: context.scene, image: image, hasImage: true,
    event: context.event, payload: context.payload, parent: context, loopIndex: index, loopKey: key), image))
  if jsIsObject(target): runGraphScenes(e.owner, context)

proc graphLog(e: JsAppEvalEnv, ctx: ptr JSContext, payload: JSValueConst) =
  ## A log line about a node: whose scene it is, the app's own file names in
  ## its error and stack.
  let line = appValueToJson(ctx, payload)
  line.put("sceneId", e.owner.scene.id.string)
  for name in ["error", "stacktrace"]:
    let text = line{name}.getStr()
    if text.len > 0: line.put(name, describeJsError(e.runtime.appText(text)))
  e.owner.scene.logger.log(line)

proc zoneAt(ctx: ptr JSContext, at: float, what: int): JSValue =
  ## Where the frame's zone stands at a time, for `format` (graph/time.js):
  ## seconds east of UTC, or for the two tokens that ask, the zone's name (1)
  ## or what it is called at that time of the year (2). Found as chrono's
  ## applyTimezone finds them (the last change at or before the time, the
  ## first one for a time before them all); a zone there is no data for is
  ## UTC and has no name, and so has "UTC" itself.
  var offset = 0
  var name = ""
  let zone = jsTimeZone(ctx)
  if zone != "UTC":
    let tz = findTimeZone(zone)
    if tz.valid:
      if what == 1: name = tz.name
      var first = true
      for change in findDstChanges(tz):
        if first or change.start <= at:
          offset = change.offset.int
          if what == 2: name = change.name
        if change.start > at: break
        first = false
  if what == 0: JS_NewInt32(ctx, offset.int32) else: nimStringToJS(ctx, name)

proc jsGraph(ctx: ptr JSContext, args: seq[JSValue]): JSValue {.nimcall.} =
  ## What the graph interpreter asks of the runtime and no app may: the call's
  ## number, then its arguments (graph/core.js).
  result = jsUndefined(ctx)
  let e = env(ctx)
  if e.isNil or e.runtime.graph.isNil or args.len < 2:
    return
  var a: array[7, JSValue]
  var n: array[4, int]
  for i, value in a.mpairs:
    value = if i < args.len: args[i] else: result
    if i < n.len: n[i] = jsNumber(ctx, value, 0).int
  case n[0]
  of 0: e.graphLog(ctx, a[1]) # (line)
  of 13: return graphFunction(ctx, n[1]) # (part)
  of 14: runGraphScenes(e.owner, e.context)
  of 15: return zoneAt(ctx, toNimFloat(ctx, a[1]), n[2]) # (seconds, what): the frame's zone then
  of 1: # (node, target or null, room or null, state, loopIndex, loopKey)
    e.graphScene(ctx, n[1].NodeId, a[2], a[3], a[4], jsNumber(ctx, a[5], 0).int, valueText(ctx, a[6]))
  of 2: # (the boxes, four numbers each)
    if e.context.backgroundPending: payAround(e.context, e.context.image, graphBoxes(e, ctx, a[1]))
  of 3: # (what an app made, width, height): as a picture
    let context = ExecutionContext(scene: e.context.scene, hasImage: true, event: e.context.event,
      payload: e.context.payload, loopIndex: 0, loopKey: ".", nextSleep: e.context.nextSleep,
      image: newImage(max(1, n[2]), max(1, n[3])))
    let image = gotten[Image](e.runtime, e.owner, context, a[1], "image")
    if image.isNil: return jsNull(ctx)
    return jsonToJS(ctx, e.runtime.storeTransientImageJson(image))
  of 4: # (picture, message, room or null, fitted): an error in words
    let image = e.drawTarget(refId(ctx, a[1]), jsRoom(ctx, a[3])).image
    if not image.isNil:
      renderErrorInto(image, image.width, image.height, valueText(ctx, a[2]))
      if toNimBool(ctx, a[4]): e.fitPlaced(image)
  of 6: # (the rooms, four numbers each): UIs that wait, fitted once they are drawn (fitGraphUis)
    e.runtime.graph.fits.setLen(0)
    for box in graphBoxes(e, ctx, a[1]):
      if box notin e.runtime.graph.fits: e.runtime.graph.fits.add box
  of 5: # (name, text): text of the scene's as a function, compiled alone
    let text = valueText(ctx, a[2])
    let name = "<frameos:" & valueText(ctx, a[1]) & ">"
    result = compileStack(ctx, JS_Eval(ctx, text.cstring, text.len.csize_t, name.cstring,
      (JS_EVAL_TYPE_GLOBAL or JS_EVAL_FLAG_STRICT or snippetEvalFlags).cint))
    if JS_IsException(result) == 0 and JS_IsFunction(ctx, result) == 0:
      # Text that closed the function around it.
      JS_FreeValue(ctx, result)
      return JS_ThrowSyntaxError(ctx, "%s", "the code closes a bracket it did not open".cstring)
  of 7: # (width, height, as many again): the size a picture of that size may have now
    let (width, height) = (max(1, n[1]), max(1, n[2]))
    let bytes = width * height * 4
    # All of it where it fits with room for what is drawn next; else what a
    # decoded picture may have, and what it is placed in stretches it.
    var size = (width: width, height: height)
    if runsAsEmbedded() and (bytes > availableRenderBytes() or
        bytes * (1 + n[3]) + PictureSpareBytes > decodeHeadroomBytes()):
      size = boundedRequestedDimensions(width, height)
    return jsonToJS(ctx, %*[size.width, size.height])
  of 12: # (node, event, payload): a dispatch node
    dispatchFromScene(e.owner.scene, valueText(ctx, a[2]), appValueToJson(ctx, a[3]), n[1], e.context.event)
  of 11: e.context.fitByApp = true # the render's picture is left as it is drawn
  of 10: # (picture): one of this render's, drawn from for the last time
    let id = refId(ctx, a[1])
    let at = e.runtime.transientImageIds.find(id)
    if at >= 0:
      e.runtime.transientImageIds.delete(at)
      e.runtime.images.del(id)
  of 8: # (picture, box): a photo decoded into a picture, fitted as its image node did
    let image = e.drawTarget(refId(ctx, a[1]), jsRoom(ctx, a[2])).image
    if not image.isNil and not isImageGraded(image): applyAutoFitToDrawn(image, 0, 0, image.width, image.height)
  of 9: # (picture): turned half way round, where it is
    let image = e.runtime.images.getOrDefault(refId(ctx, a[1]), nil)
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
        else: gotten[Value](runtime, dynamicApp, context, value, "")
      JS_FreeValue(runtime.js.context, value)
