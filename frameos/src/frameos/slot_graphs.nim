## A board runs the graphs it holds as apps (docs/graph-to-app.md "Written on
## a frame"): no runtime runs a graph any more. An ESP32 keeps one scene a
## file and has no editor of diagrams, so it keeps no copy beside the graph
## as a Linux frame does (stored_graphs.nim): the first time a graph is read
## off its slot, the converter the planes run writes its app, and the app
## takes the graph's place in the store (fos_scenes_rewrite: a new slot, the
## set's etag, source and checksum as they were). Every read after that is
## the app's.
##
## Where the store takes no write now (a change waits for its apply, the
## store task writes, the image is an update not confirmed yet) or has no
## place for the app, the app runs from memory, its files with it, and the
## graph stays in its slot: asked again the next time the scene is read. The
## app written is kept while this runtime lives (`keptApps`, the last two,
## 192 KB at most), so a scene opened again is not written again: the
## converter is a QuickJS of its own of more than a megabyte, 2.5 s a start
## on a SenseCAP whose store was full, and its room asked again could refuse
## a scene that ran a minute before (2026-12-10).
##
## A graph with no app does not run, and its scene says why: one the
## converter does not write (remembered, so a board that sleeps does not
## start the converter at every wake), and one there is no room to convert
## now (`converterRoomProblem`: measured on a board).

import std/[hashes, monotimes, times]
import frameos/types
import frameos/graph_to_app
import frameos/interpreter

type
  SlotAnswer* = enum
    ## What the store says of a graph (fos_scenes.h FOS_GRAPH_*, in its order).
    saWrite   ## its app goes over it
    saNotNow  ## no write at the moment: the app runs from memory
    saRefused ## the converter refused it before
    saNoPlace ## the store had no place for its app before: from memory
  SlotStore* = object
    ## The board's scene store, as the firmware answers (fos_scenes.h).
    answer*: proc (key: uint32): SlotAnswer {.nimcall.}
      ## What to do with this graph (`slotGraphKey`).
    refused*: proc (key: uint32) {.nimcall.}
      ## The converter does not write this graph: not to be asked again.
    rewrite*: proc (key: uint32, sceneId, app: string): bool {.nimcall.}
      ## `app` in the place of the scene of that id. False: nothing changed,
      ## and what the store will not take the next time either it remembers
      ## under `key` itself.

var
  slotGraphNote*: string
    ## What became of the graph last asked about, for the log: "" when its
    ## app is in its slot; else why the app runs from memory, or why there
    ## is none.
  slotGraphStoreMs*: int ## how long the store took to put the last app in its slot

when defined(testing):
  var slotGraphsConverted*: int ## how many times the converter was started

const
  RefusalsKept = 8 # as many as the store remembers (GRAPH_MEMO_MAX)
  AppsKept = 2 ## written apps kept for the graphs whose slot still holds the graph
  AppsKeptBytes = 192 * 1024 ## and no more text than this together

var keptApps: seq[tuple[key: uint32, app: string]]
  ## The apps written from graphs that are still graphs in their slot (the
  ## store took no write, or had no place), the newest last, while this
  ## runtime lives: a deep sleep or a restart writes them again.

proc keptApp(key: uint32): string =
  for i, kept in keptApps:
    if kept.key == key:
      result = kept.app
      if i < keptApps.high:
        keptApps.delete(i)
        keptApps.add (key, result)
      return

proc keepApp(key: uint32, app: string) =
  var total = app.len
  for i in countdown(keptApps.high, 0):
    if keptApps[i].key == key:
      keptApps.delete(i)
  for kept in keptApps: total += kept.app.len
  while keptApps.len > 0 and (keptApps.len >= AppsKept or total > AppsKeptBytes):
    total -= keptApps[0].app.len
    keptApps.delete(0)
  if app.len <= AppsKeptBytes:
    keptApps.add (key, app)

proc forgetApp(key: uint32) =
  for i in countdown(keptApps.high, 0):
    if keptApps[i].key == key:
      keptApps.delete(i)

var refusalWords: seq[tuple[key: uint32, why: string]]
  ## Why the converter refused a graph, while this runtime lives. The store
  ## remembers that it did, across a deep sleep too, and not its words: a
  ## scene opened again still names its node, and one a board wakes to says
  ## only that the converter does not write it.

proc refusalOf(key: uint32): string =
  for kept in refusalWords:
    if kept.key == key: return kept.why
  "the converter does not write it"

when defined(testing):
  proc forgetRefusalWords*() = refusalWords.setLen(0) ## as a deep sleep does
  proc forgetKeptApps*() = keptApps.setLen(0) ## as a deep sleep does

proc slotGraphKey*(payload: string): uint32 =
  ## Names a graph by its text: a changed scene is another graph. Never 0,
  ## which is the firmware's empty place.
  max(1'u32, uint32(cast[uint](hash(payload)) and 0xffffffff'u))

proc slotGraphAsApp*(scene: FrameSceneInput, payload: string, store: SlotStore,
    files = SceneFiles(kind: sfHost)): FrameSceneInput =
  ## `scene` is `payload` as it was read off its slot and parsed. The app
  ## written from it, parsed: its files in its slot (`files`) once the store
  ## took it, else here in memory. nil for a scene that is no graph, and for
  ## a graph with no app: `scene.graphProblem` then says why, and the scene
  ## says it when it is started.
  slotGraphNote = ""
  slotGraphStoreMs = 0
  if scene.isNil or scene.app.len > 0 or scene.nodes.len == 0:
    return nil # an app already, or nothing
  let key = slotGraphKey(payload)
  let answer = store.answer(key)
  if answer == saRefused:
    scene.graphProblem = refusalOf(key)
    return nil
  # Written before while this runtime lives: that app, no converter (and no
  # room asked for one).
  var app = keptApp(key)
  if app.len == 0:
    scene.graphProblem = converterRoomProblem(graphAppBytes(payload))
    if scene.graphProblem.len > 0:
      slotGraphNote = scene.graphProblem
      return nil
    when defined(testing): inc slotGraphsConverted
    let writer = newGraphConverter()
    app = writer.asApp(payload)
    writer.close()
    if app.len == 0:
      scene.graphProblem = writer.problem
      slotGraphNote = "the converter does not write it: " & writer.problem
      if refusalWords.len >= RefusalsKept: refusalWords.delete(0)
      refusalWords.add (key, writer.problem)
      store.refused(key)
      return nil
  # What goes into the slot is a scene this runtime reads, the one it was.
  var parsed = parseInterpretedSceneInput(app, files)
  if parsed.len != 1 or parsed[0].id != scene.id or parsed[0].app.len == 0:
    scene.graphProblem = "its app does not read back as the scene"
    slotGraphNote = scene.graphProblem
    store.refused(key)
    return nil
  if answer == saWrite:
    let began = getMonoTime()
    let stored = store.rewrite(key, scene.id.string, app)
    slotGraphStoreMs = int((getMonoTime() - began).inMilliseconds)
    if stored:
      forgetApp(key)
      return parsed[0]
    slotGraphNote = "the store did not take its app (" & $(app.len div 1024) & " KB)"
  elif answer == saNoPlace:
    slotGraphNote = "the store had no place for its app (" & $(app.len div 1024) & " KB)"
  else:
    slotGraphNote = "the store takes no write now"
  # From memory: the app's files are not in the slot, which holds the graph.
  keepApp(key, app)
  parsed = parseInterpretedSceneInput(app, SceneFiles(kind: sfResident))
  parsed[0]
