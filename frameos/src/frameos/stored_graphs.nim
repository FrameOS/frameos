## A Linux frame runs its own stored graphs as apps (docs/graph-to-app.md
## "Written on a frame"). A plane sends a runtime that reads the calls each graph
## as its app already; this is for the graphs a frame holds itself: deployed
## before, installed from the store, saved on its own admin page.
##
## The scenes are never changed: graph_apps_file.nim has why and where the
## copy lives. This writes that copy, when the frame starts and at every
## reload, and only the graphs that changed are written again. A graph the
## converter refuses stays a graph in the copy and runs as one.

import std/[json, md5, monotimes, os, times]
import zippy
import frameos/types
import frameos/graph_to_app
import frameos/graph_apps_file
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

proc storedGraphsAsApps*(logger: Logger = nil, writer: GraphConverter = nil): bool =
  ## True when the copy was written: the caller reads the scenes again. On
  ## the thread that runs the scenes' JavaScript (the one that starts the
  ## runtime, before the runner is; the runner after). `writer`: a
  ## converter of the caller's, for a test to count what was asked of it.
  let text = scenesText()
  if text.len == 0:
    removeGraphApps()
    return false
  let digest = scenesDigest(text)
  if freshGraphApps(digest).len > 0:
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
      removeGraphApps()
      return false

    # What the last copy holds of a graph that has not changed stays.
    var before: JsonNode
    let meta = graphAppsMeta()
    if not meta.isNil and meta{"converter"}.getStr() == GraphConverterId and meta{"from"}.kind == JObject:
      try:
        before = parseJson(readFile(GraphAppsPath))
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
      # Nothing the converter writes: the scenes run as they are, and the
      # next start asks again.
      removeGraphApps()
    else:
      writeGraphApps(scenes, digest, madeFrom)
      result = true
  except CatchableError as error:
    if not logger.isNil:
      logger.log(%*{"event": "graphs:error", "error": error.msg})
    return false
  if not logger.isNil:
    logger.log(%*{"event": "graphs:asApps", "written": written, "kept": kept, "left": refused,
      "ms": (getMonoTime() - began).inMilliseconds})
