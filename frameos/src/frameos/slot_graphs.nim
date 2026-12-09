## A board runs the graphs it holds as apps too (docs/graph-to-app.md "Written
## on a frame"). An ESP32 keeps one scene a file and has no editor
## of diagrams, so it keeps no copy beside the graph as a Linux frame does
## (stored_graphs.nim): the first time a graph is read off its slot, the
## converter the planes run writes its app, and the app takes the graph's
## place in the store (fos_scenes_rewrite: a new slot, the set's etag, source
## and checksum as they were). Every read after that is the app's.
##
## Nothing here costs a scene. The graph stays, and runs as it did: while
## there is no room for the converter (`roomToWrite`: measured on a board),
## where the converter does not write it or the store has no place for its
## app (both remembered, so a board that sleeps does not start the converter
## at every wake), and while the store is busy, which is asked again the
## next time the scene is read.

import std/[hashes, json, monotimes, times]
import frameos/types
import frameos/graph_to_app
import frameos/interpreter
import frameos/utils/memory

type SlotStore* = object
  ## The board's scene store, as the firmware answers (fos_scenes.h).
  stays*: proc (key: uint32): bool {.nimcall.}
    ## This graph (`slotGraphKey`) is not to be written now: the converter
    ## refused it before, or the store takes no rewrite at the moment.
  refused*: proc (key: uint32) {.nimcall.}
    ## The converter does not write this graph: not to be asked again.
  rewrite*: proc (key: uint32, sceneId, app: string): bool {.nimcall.}
    ## `app` in the place of the scene of that id. False: nothing changed,
    ## and what the store will not take the next time either it remembers
    ## under `key` itself.

const ConverterRoom = 1024 * 1024
  ## What the converter takes before it is given a scene: its text inflated
  ## (104 KB), compiled, and its interpreter. 0.7 MB on an ESP32-S3.

var
  slotGraphNote*: string
    ## Why the graph last asked about stays a graph, for the log: "" when its
    ## app was written, and when nothing was asked (the store busy, a graph
    ## refused before).
  slotGraphStoreMs*: int ## how long the store took to put the last app in its slot

when defined(testing):
  var slotGraphsConverted*: int ## how many times the converter was started

proc slotGraphKey*(payload: string): uint32 =
  ## Names a graph by its text: a changed scene is another graph. Never 0,
  ## which is the firmware's empty place.
  max(1'u32, uint32(cast[uint](hash(payload)) and 0xffffffff'u))

proc copies(scene: FrameSceneInput): int =
  ## The most nodes that share one of the scene's own apps. The converter
  ## writes an app's files once for each node that runs it (a module keeps
  ## its own values), so the app can be that many times the graph's text:
  ## a weather scene of six panels, 116 KB, is 412 KB as its app.
  result = 1
  if scene.apps.isNil or scene.apps.kind != JObject:
    return
  for i, node in scene.nodes:
    if node.nodeType != "app" or node.data.isNil:
      continue
    let keyword = node.data{"keyword"}.getStr()
    if not scene.apps.hasKey(keyword):
      continue
    var same = 1
    for j in i + 1 ..< scene.nodes.len:
      let other = scene.nodes[j]
      if other.nodeType == "app" and not other.data.isNil and other.data{"keyword"}.getStr() == keyword:
        inc same
    result = max(result, same)

proc roomToWrite(scene: FrameSceneInput, sceneBytes: int): bool =
  # Six times the app's text beside the converter itself: the app as the
  # converter's strings and its JSON, that text here, parsed for the check
  # below and held for the store. Measured on a reTerminal E1002: 3.3 MB for
  # the 412 KB app above, under 1.4 MB for a 51 KB one. The app is no bigger
  # than the graph's text times `copies`.
  let need = ConverterRoom + 6 * sceneBytes * copies(scene)
  let free = availableRenderHeadroomBytes()
  let fits =
    when defined(frameosEmbedded): free >= need
    else: free == 0 or free >= need # 0: not known
  if not fits:
    slotGraphNote = "no room to write its app now (" & $(free div 1024) & " KB free, " & $(need div 1024) & " asked)"
  fits

proc slotGraphAsApp*(scene: FrameSceneInput, payload: string, store: SlotStore,
    files = SceneFiles(kind: sfHost)): FrameSceneInput =
  ## `scene` is `payload` as it was read off its slot and parsed. The app
  ## written from it, parsed, once that app is what its slot holds; nil for
  ## anything else: the caller runs `scene`.
  slotGraphNote = ""
  slotGraphStoreMs = 0
  if scene.isNil or scene.app.len > 0 or scene.nodes.len == 0:
    return nil # an app already, or nothing
  let key = slotGraphKey(payload)
  if store.stays(key) or not roomToWrite(scene, payload.len):
    return nil
  when defined(testing): inc slotGraphsConverted
  let writer = newGraphConverter()
  let app = writer.asApp(payload)
  writer.close()
  if app.len == 0:
    slotGraphNote = "the converter does not write it"
    store.refused(key)
    return nil
  # What goes into the slot is a scene this runtime reads, the one it was.
  let parsed = parseInterpretedSceneInput(app, files)
  if parsed.len != 1 or parsed[0].id != scene.id or parsed[0].app.len == 0:
    slotGraphNote = "its app does not read back as the scene"
    store.refused(key)
    return nil
  let began = getMonoTime()
  let stored = store.rewrite(key, scene.id.string, app)
  slotGraphStoreMs = int((getMonoTime() - began).inMilliseconds)
  if not stored:
    slotGraphNote = "the store did not take its app (" & $(app.len div 1024) & " KB)"
    return nil
  parsed[0]
