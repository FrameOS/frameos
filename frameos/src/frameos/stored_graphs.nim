## A Linux frame runs the graphs it holds as apps (docs/graph-to-app.md
## "Written on a frame"). A plane sends a runtime that reads the calls each
## graph as its app already; this is for the graphs a frame holds itself:
## deployed before, installed from the store, saved on its own admin page,
## or in an uploaded set that was sent as graphs.
##
## The scenes are never changed: graph_apps_file.nim has why and where the
## copies live. This writes them: the deployed scenes' when the frame starts
## and at every reload, an uploaded set's when it comes and when it is read
## again at a start, and only the graphs that changed are written again. A
## graph the converter refuses stays a graph in the copy: no runtime runs a
## graph, so its start says why there is no app of it (interpreter.nim
## `graphAsApp`, which is also what writes a graph nothing here reached).

import std/[json, md5, monotimes, os, times]
import zippy
import frameos/channels
import frameos/types
import frameos/graph_to_app
import frameos/graph_apps_file
import frameos/scenes
import frameos/server/api

proc isGraph(scene: JsonNode): bool =
  scene.kind == JObject and not scene{"nodes"}.isNil and scene["nodes"].kind == JArray and scene["nodes"].len > 0

proc scenesText(): string =
  ## The deployed scenes' text, as the loader reads it; "" without any.
  let source = activeScenesJsonPath()
  try:
    if source.path.len > 0 and fileExists(source.path):
      let raw = readFile(source.path)
      return if source.compressed: uncompress(raw) else: raw
  except CatchableError:
    discard
  ""

proc graphsAsApps(text: string, where: GraphApps, set: string, say: proc (payload: JsonNode),
    writer: GraphConverter): bool =
  ## The copy of the scenes in `text` (a list), written when there is none of
  ## them: true when it was written now. On the thread that runs the scenes'
  ## JavaScript. `writer`: a converter of the caller's, for a test to count
  ## what was asked of it.
  if text.len == 0:
    removeGraphApps(where)
    return false
  let digest = scenesDigest(text)
  if freshGraphApps(digest, where).len > 0:
    return false
  var written, kept, refused: seq[string]
  let began = getMonoTime()
  try:
    let scenes = parseJson(text)
    var count = 0
    if scenes.kind == JArray:
      for scene in scenes:
        if isGraph(scene): inc count
    if count == 0:
      removeGraphApps(where)
      return false

    # What the last copy holds of a graph that has not changed stays.
    var before: JsonNode
    let meta = graphAppsMeta(where)
    if not meta.isNil and meta{"converter"}.getStr() == GraphConverterId and meta{"from"}.kind == JObject:
      try:
        before = parseJson(readFile(where.path))
      except CatchableError:
        before = nil

    let graphs = if writer.isNil: newGraphConverter() else: writer
    defer:
      if writer.isNil: graphs.close()
    let madeFrom = newJObject()
    for index in 0 ..< scenes.len:
      let scene = scenes[index]
      if not isGraph(scene):
        continue
      let id = scene{"id"}.getStr()
      let sceneText = $scene
      let sceneDigest = getMD5(sceneText)
      var made: JsonNode
      if not before.isNil and before.kind == JArray and meta["from"]{id}.getStr() == sceneDigest:
        for held in before:
          if held{"id"}.getStr() == id and not isGraph(held):
            made = held
            break
      if not made.isNil:
        kept.add id
      else:
        let app = graphs.asApp(sceneText)
        if app.len > 0:
          try:
            made = parseJson(app)
          except CatchableError:
            made = nil
        if made.isNil or made.kind != JObject:
          refused.add id
          continue
        written.add id
      scenes.elems[index] = made
      madeFrom[id] = %sceneDigest
    if written.len == 0 and kept.len == 0:
      # Nothing the converter writes: the scenes are read as they are, and
      # the next time asks again.
      removeGraphApps(where)
    else:
      writeGraphApps(scenes, digest, madeFrom, where)
      result = true
  except CatchableError as error:
    if not say.isNil:
      say(%*{"event": "graphs:error", "set": set, "error": error.msg})
    return false
  if not say.isNil:
    say(%*{"event": "graphs:asApps", "set": set, "written": written, "kept": kept, "left": refused,
      "ms": (getMonoTime() - began).inMilliseconds})

proc storedGraphsAsApps*(logger: Logger = nil, writer: GraphConverter = nil): bool =
  ## The deployed scenes' copy. True when it was written: the caller reads
  ## the scenes again. On the thread that runs the scenes' JavaScript (the
  ## one that starts the runtime, before the runner is; the runner after).
  let say = if logger.isNil: nil else: (proc (payload: JsonNode) = logger.log(payload))
  graphsAsApps(scenesText(), StoredGraphApps, "scenes", say, writer)

proc uploadedGraphsAsApps*(scenes: string, say: proc (payload: JsonNode) = nil,
    writer: GraphConverter = nil): string =
  ## The copy to run for an uploaded set (`scenes`: the list in
  ## state/uploaded.json, as text), written now when there is none of it;
  ## "" to run the set as it was sent. Handed "", it lets the copy go.
  discard graphsAsApps(scenes, UploadedGraphApps, "uploaded", say, writer)
  if scenes.len == 0: "" else: freshGraphApps(scenesDigest(scenes), UploadedGraphApps)

when defined(testing):
  var uploadedGraphsWriter*: GraphConverter ## a test's, to count what was asked of it

# The uploaded set's loader asks here (scenes.nim cannot import this module:
# server/api.nim, which this reads the deployed scenes' place from, imports it).
uploadedGraphsAsAppsHook = proc (scenes: string): string {.nimcall, gcsafe.} =
  {.gcsafe.}:
    when defined(testing):
      result = uploadedGraphsAsApps(scenes, (proc (payload: JsonNode) = log(payload)), uploadedGraphsWriter)
    else:
      result = uploadedGraphsAsApps(scenes, (proc (payload: JsonNode) = log(payload)))
