## Where a Linux frame keeps the apps written from its stored graphs
## (docs/graph-to-app.md "Written on a frame"): beside its scenes, never in
## them.
## scenes.json stays what the owner or the plane wrote, a diagram a diagram
## still, for the frame's own editor, its API and a backend's sync. What
## runs is state/scenes_as_apps.json: the same list, each graph the
## converter writes in it as its app. It is only ever a copy to throw away:
## the loader takes it when it was made from the scenes on disk by this
## runtime's converter, and the scenes themselves otherwise.
##
## No JavaScript here: the loader reads, stored_graphs.nim writes.

import std/[json, md5, os]
import assets/graph_to_app as converter_asset

const
  GraphAppsPath* = "./state/scenes_as_apps.json"
  GraphAppsMetaPath* = "./state/scenes_as_apps.meta.json"
  GraphConverterId* = static(getMD5(graphToAppDeflated))
    ## The converter this runtime carries: another one writes other apps.

proc scenesDigest*(text: string): string =
  ## The scenes a copy was made from, by their text (as the deployed set's
  ## fingerprint is: an upgrade carries scenes.json over unchanged).
  getMD5(text)

proc graphAppsMeta*(): JsonNode =
  ## What the copy says of itself: `{madeOver, converter, from: {scene id:
  ## digest of the graph it was written from}}`; nil without one.
  try:
    if fileExists(GraphAppsMetaPath):
      result = parseJson(readFile(GraphAppsMetaPath))
  except CatchableError:
    result = nil
  if not result.isNil and result.kind != JObject:
    result = nil

proc freshGraphApps*(sourceDigest: string): string =
  ## The copy's path when it is of these scenes and this converter, else "".
  let meta = graphAppsMeta()
  if meta.isNil or meta{"madeOver"}.getStr() != sourceDigest or
      meta{"converter"}.getStr() != GraphConverterId or not fileExists(GraphAppsPath):
    return ""
  GraphAppsPath

proc replaceFile(path, text: string) =
  createDir(path.splitFile().dir)
  let tmp = path & ".tmp"
  writeFile(tmp, text)
  moveFile(tmp, path)

proc writeGraphApps*(scenes: JsonNode, sourceDigest: string, madeFrom: JsonNode) =
  ## The list first, then what it is of: a copy half written is one the
  ## loader does not take.
  replaceFile(GraphAppsPath, $scenes)
  replaceFile(GraphAppsMetaPath, $(%*{"madeOver": sourceDigest, "converter": GraphConverterId, "from": madeFrom}))

proc removeGraphApps*() =
  for path in [GraphAppsMetaPath, GraphAppsPath]:
    try:
      if fileExists(path):
        removeFile(path)
    except CatchableError:
      discard
