## A board runs the graphs it holds as apps too (docs/graph-to-app.md "Written
## on a frame"). An ESP32 keeps one scene a file and has no editor
## of diagrams, so it keeps no copy beside the graph as a Linux frame does
## (stored_graphs.nim): the first time a graph is read off its slot, the
## converter the planes run writes its app, and the app takes the graph's
## place in the store (fos_scenes_rewrite: a new slot, the set's etag, source
## and checksum as they were). Every read after that is the app's.
##
## Nothing here costs a scene. The graph stays, and runs as it did: while
## there is no room for the converter (its interpreter is half a megabyte),
## where the converter does not write it or the store has no place for its
## app (both remembered, so a board that sleeps does not start the converter
## at every wake), and while the store is busy, which is asked again the
## next time the scene is read.

import std/hashes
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
  ## What the converter may take while it runs: its text inflated (104 KB),
  ## compiled, and its interpreter, which holds 450 KB on a 64-bit host.

when defined(testing):
  var slotGraphsConverted*: int ## how many times the converter was started

proc slotGraphKey*(payload: string): uint32 =
  ## Names a graph by its text: a changed scene is another graph. Never 0,
  ## which is the firmware's empty place.
  max(1'u32, uint32(cast[uint](hash(payload)) and 0xffffffff'u))

proc roomToWrite(sceneBytes: int): bool =
  # The scene as a JS string and parsed there, its app the same, the app's
  # text here and parsed for the check below.
  let need = ConverterRoom + 6 * sceneBytes
  let free = availableRenderHeadroomBytes()
  when defined(frameosEmbedded):
    free >= need
  else:
    free == 0 or free >= need # 0: not known

proc slotGraphAsApp*(scene: FrameSceneInput, payload: string, store: SlotStore,
    files = SceneFiles(kind: sfHost)): FrameSceneInput =
  ## `scene` is `payload` as it was read off its slot and parsed. The app
  ## written from it, parsed, once that app is what its slot holds; nil for
  ## anything else: the caller runs `scene`.
  if scene.isNil or scene.app.len > 0 or scene.nodes.len == 0:
    return nil # an app already, or nothing
  let key = slotGraphKey(payload)
  if store.stays(key) or not roomToWrite(payload.len):
    return nil
  when defined(testing): inc slotGraphsConverted
  let writer = newGraphConverter()
  let app = writer.asApp(payload)
  writer.close()
  if app.len == 0:
    store.refused(key)
    return nil
  # What goes into the slot is a scene this runtime reads, the one it was.
  let parsed = parseInterpretedSceneInput(app, files)
  if parsed.len != 1 or parsed[0].id != scene.id or parsed[0].app.len == 0:
    store.refused(key)
    return nil
  if not store.rewrite(key, scene.id.string, app):
    return nil
  parsed[0]
