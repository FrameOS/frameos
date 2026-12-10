## Where a Linux frame keeps the apps written from the graphs it holds
## (docs/graph-to-app.md "Written on a frame"): beside its scenes, never in
## them. scenes.json stays what the owner or the plane wrote, a diagram a
## diagram still, for the frame's own editor, its API and a backend's sync,
## and so does an uploaded set (state/uploaded.json: a cloud push, an
## upload). What runs is a copy: the same list, each graph the converter
## writes in it as its app. It is only ever a copy to throw away: it is
## taken when it was made from the scenes it stands for by this runtime's
## converter, and the scenes themselves are otherwise.
##
## No JavaScript here: the loaders read, stored_graphs.nim writes.

import std/[json, md5, os]
import assets/graph_to_app as converter_asset

type GraphApps* = object
  ## A copy, and the file that says what it is a copy of.
  path*, meta*: string

const
  StoredGraphApps* = GraphApps(path: "./state/scenes_as_apps.json", meta: "./state/scenes_as_apps.meta.json")
    ## Of the deployed scenes (scenes.json).
  UploadedGraphApps* = GraphApps(path: "./state/uploaded_as_apps.json", meta: "./state/uploaded_as_apps.meta.json")
    ## Of the uploaded set (the `scenes` of state/uploaded.json).
  GraphAppsPath* = StoredGraphApps.path
  GraphAppsMetaPath* = StoredGraphApps.meta
  GraphConverterId* = static(getMD5(graphToAppDeflated))
    ## The converter this runtime carries: another one writes other apps.

proc scenesDigest*(text: string): string =
  ## The scenes a copy was made from, by their text (as the deployed set's
  ## fingerprint is: an upgrade carries scenes.json over unchanged).
  getMD5(text)

proc graphAppsMeta*(where = StoredGraphApps): JsonNode =
  ## What the copy says of itself: `{madeOver, converter, from: {scene id:
  ## digest of the graph it was written from}}`; nil without one.
  try:
    if fileExists(where.meta):
      result = parseJson(readFile(where.meta))
  except CatchableError:
    result = nil
  if not result.isNil and result.kind != JObject:
    result = nil

proc freshGraphApps*(sourceDigest: string, where = StoredGraphApps): string =
  ## The copy's path when it is of these scenes and this converter, else "".
  let meta = graphAppsMeta(where)
  if meta.isNil or meta{"madeOver"}.getStr() != sourceDigest or
      meta{"converter"}.getStr() != GraphConverterId or not fileExists(where.path):
    return ""
  where.path

proc replaceFile(path, text: string) =
  createDir(path.splitFile().dir)
  let tmp = path & ".tmp"
  writeFile(tmp, text)
  moveFile(tmp, path)

proc writeGraphApps*(scenes: JsonNode, sourceDigest: string, madeFrom: JsonNode, where = StoredGraphApps) =
  ## The list first, then what it is of: a copy half written is one no
  ## loader takes.
  replaceFile(where.path, $scenes)
  replaceFile(where.meta, $(%*{"madeOver": sourceDigest, "converter": GraphConverterId, "from": madeFrom}))

proc removeGraphApps*(where = StoredGraphApps) =
  for path in [where.meta, where.path]:
    try:
      if fileExists(path):
        removeFile(path)
    except CatchableError:
      discard
