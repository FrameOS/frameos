## A board's stored graphs (docs/graph-to-app.md "Written on a frame", where a
## board writes the app over the graph): a graph read off
## its slot is written as its app once, by the converter the planes run, and
## the app is handed to the store in the graph's place; where the store takes
## none now, the app runs from memory. The store here is a table; the
## firmware's is fos_scenes_rewrite (embedded/esp32/main/fos_scenes.c).

import std/[json, os, tables, unittest]
import ../graph_to_app
import ../slot_graphs
import ../types
import ../interpreter
import ../utils/memory

let fixtures = parseJson(readFile(currentSourcePath().parentDir / ".." / ".." / ".." / ".." / "docs" /
  "graph-to-app-fixtures.json"))

proc named(list: JsonNode, name: string): JsonNode =
  for item in list:
    if item["name"].getStr() == name: return item["scene"]
  doAssert false, "no case named " & name

var
  slots: Table[string, string] ## what the board holds, by scene id
  refusals: seq[uint32]        ## the firmware's memo: graphs the converter refused
  noPlace: seq[uint32]         ## and those the store had no place for
  busy, full: bool
  asked, rewrites: int

proc boardAnswer(key: uint32): SlotAnswer {.nimcall.} =
  inc asked
  if key in refusals: saRefused
  elif key in noPlace: saNoPlace
  elif busy: saNotNow
  else: saWrite

proc boardRefused(key: uint32) {.nimcall.} =
  refusals.add key

proc boardRewrite(key: uint32, sceneId, app: string): bool {.nimcall.} =
  # As fos_scenes_rewrite: what the store has no place for it remembers.
  if full:
    noPlace.add key
    return false
  inc rewrites
  slots[sceneId] = app
  true

let board = SlotStore(answer: boardAnswer, refused: boardRefused, rewrite: boardRewrite)

proc load(id: string): FrameSceneInput =
  ## What the embedded runtime does with a scene read off its slot.
  let payload = slots[id]
  let read = parseInterpretedSceneInput(payload, SceneFiles(kind: sfHost))
  doAssert read.len == 1
  let app = slotGraphAsApp(read[0], payload, board)
  if app.isNil: read[0] else: app

var released = 0

proc letGo(refused: bool): bool {.nimcall, raises: [].} =
  ## The release hook of a board with something to let go: the interpreters
  ## of the scene being left, idle between renders.
  {.cast(gcsafe).}:
    inc released
    availableRenderBytesOverride = 64 * 1024 * 1024
  true

suite "a board's stored graphs":
  let graph = named(fixtures["written"], "a state field and a code node into an app's fields")
  graph["default"] = %true
  graph["eventMap"] = %*{"rules": [{"key": "A", "emit": "render"}]}
  let id = graph["id"].getStr()
  let left = named(fixtures["refused"], "a node that feeds itself")
  let leftId = left["id"].getStr()
  let writer = newGraphConverter()
  let app = writer.asApp($graph)
  writer.close()

  setup:
    slots = {id: $graph, leftId: $left}.toTable
    refusals.setLen(0)
    noPlace.setLen(0)
    busy = false
    full = false
    asked = 0
    rewrites = 0
    slotGraphsConverted = 0
    availableRenderBytesOverride = 0
    converterRoomChecked = false
    forgetRefusalWords()
    forgetKeptApps()

  test "a graph read off its slot is its app from then on":
    let first = load(id)
    check first.app.len > 0
    check first.id.string == id
    check first.files.kind == sfHost
    check slotGraphNote == ""
    # The slot holds what a plane writes of that scene, with what the install put on it.
    check slots[id] == app
    check parseJson(slots[id])["default"].getBool()
    check parseJson(slots[id])["eventMap"] == graph["eventMap"]
    check rewrites == 1
    # The next read is the app's: nothing is asked, nothing converted.
    let again = load(id)
    check again.app.len > 0
    check slotGraphsConverted == 1
    check asked == 1
    check rewrites == 1

  test "a graph the converter does not write has no app, says why, and is not asked twice":
    let first = load(leftId)
    check first.app.len == 0
    check first.graphProblem.len > 0
    check slotGraphNote == "the converter does not write it: " & first.graphProblem
    check slots[leftId] == $left
    check slotGraphsConverted == 1
    check refusals == @[slotGraphKey($left)]
    # Remembered: the converter is not started again, the log has no line,
    # and the scene still names its node.
    let again = load(leftId)
    check again.app.len == 0
    check again.graphProblem == first.graphProblem
    check slotGraphNote == ""
    check slotGraphsConverted == 1
    check rewrites == 0
    # A board that wakes from deep sleep has the store's memo and not the
    # words: still no converter, and the scene says that much.
    forgetRefusalWords()
    let woken = load(leftId)
    check woken.app.len == 0
    check woken.graphProblem == "the converter does not write it"
    check slotGraphsConverted == 1

  test "a store that is busy: the app runs from memory, and the slot is asked again":
    busy = true
    let first = load(id)
    check first.app.len > 0
    check first.files.kind == sfResident # its files are here, the slot holds the graph
    check first.apps.kind == JObject and first.apps.len > 0
    check slots[id] == $graph
    check slotGraphNote == "the store takes no write now"
    check rewrites == 0
    check refusals.len == 0 and noPlace.len == 0
    busy = false
    let again = load(id)
    check again.app.len > 0
    check again.files.kind == sfHost
    check slots[id] == app
    # The app written the first time is what goes into the slot: no second converter.
    check slotGraphsConverted == 1

  test "a store with no place for the app: from memory, and no write is tried again":
    full = true
    let first = load(id)
    check first.app.len > 0
    check first.files.kind == sfResident
    check slots[id] == $graph
    check slotGraphNote == "the store did not take its app (" & $(app.len div 1024) & " KB)"
    check noPlace == @[slotGraphKey($graph)]
    full = false
    let again = load(id)
    check again.app.len > 0
    check again.files.kind == sfResident
    check slotGraphNote == "the store had no place for its app (" & $(app.len div 1024) & " KB)"
    check slots[id] == $graph
    check rewrites == 0
    # The app written the first time, kept while the runtime lives: not written again.
    check slotGraphsConverted == 1
    # Not even where the converter's room is short now: a scene that ran a
    # minute ago runs (a SenseCAP refused Pixel toys so, 2026-12-10).
    converterRoomChecked = true
    availableRenderBytesOverride = 600 * 1024
    let short = load(id)
    check short.app.len > 0
    check short.graphProblem == ""
    check slotGraphsConverted == 1
    # A deep sleep or a restart forgets it: the converter writes it again.
    availableRenderBytesOverride = 0
    converterRoomChecked = false
    forgetKeptApps()
    let woken = load(id)
    check woken.app.len > 0
    check slotGraphsConverted == 2

  test "no room for the converter: no app, nothing started, and the scene says why":
    converterRoomChecked = true # as on a board
    availableRenderBytesOverride = 600 * 1024
    let first = load(id)
    check first.app.len == 0
    check slotGraphsConverted == 0
    check refusals.len == 0
    check slotGraphNote == "no room to write its app now (600 KB free, " & $(converterRoomFor(len($graph)) div 1024) & " asked)"
    check first.graphProblem == slotGraphNote
    availableRenderBytesOverride = 0
    check load(id).app.len > 0
    check slotGraphNote == ""

  test "room short of the converter's: what a render can rebuild goes first, then it is asked again":
    converterRoomChecked = true # as on a board
    availableRenderBytesOverride = 600 * 1024
    released = 0
    let before = renderMemoryReleaseHook
    renderMemoryReleaseHook = letGo
    defer: renderMemoryReleaseHook = before
    let first = load(id)
    check released == 1
    check first.app.len > 0
    check slotGraphNote == ""
    check slotGraphsConverted == 1
    # Room at once: nothing is let go.
    slots[id] = $graph
    check load(id).app.len > 0
    check released == 1

  test "the room asked holds what writes took on boards, and the layout that was refused fits":
    # The PSRAM's least free during each write (2026-12-10): the former
    # Weather sample, a 443 KB estimate, took 3,192 KB on an AMOLED 1.75"; the
    # Scene store, 64 KB, 1,209 KB on a CrowPanel Advance 7". The Windows 98
    # layout, 67 KB, was refused there with 1,408 KB free.
    check converterRoomFor(443 * 1024) >= 3192 * 1024
    check converterRoomFor(64 * 1024) >= 1209 * 1024
    check converterRoomFor(68937) <= 1408 * 1024

  proc withNodesOf(scene: JsonNode, key, code: string, nodes: int): JsonNode =
    ## `scene` with an app `key` of `code` that `nodes` more nodes run.
    result = copy(scene)
    result["apps"][key] = %*{"sources": {"app.ts": code, "config.json": $(%*{"name": key, "fields": []})}}
    for n in 1 .. nodes:
      result["nodes"].add %*{"id": key & $n, "type": "app", "data": {"keyword": key, "config": {}}}

  test "an app that several nodes run is written once and asked room for once":
    # The former Weather sample's six panels were six copies of one 60 KB
    # file (a 412 KB app, 3.2 MB to write on an AMOLED 1.75"): 105 KB now.
    let plain = "export function get(app, context) {\n  return frameos.svg('<svg/>')\n}\n"
    let many = withNodesOf(graph, "plain", plain, 3)
    check graphAppBytes($many) == len($many)
    check graphAppBytes($graph) == len($graph)
    let writer = newGraphConverter()
    let written = parseJson(writer.asApp($many))
    writer.close()
    let files = written["apps"]["scene"]["sources"]
    check files.hasKey("apps/plain/app.ts")
    check not files.hasKey("apps/plain_2/app.ts")
    slots[id] = $many
    converterRoomChecked = true # as on a board
    availableRenderBytesOverride = converterRoomFor(len($many)) + 1024
    check load(id).app.len > 0

  test "an app whose nodes keep their own values is asked room for once a node":
    # A `frameos` of the node's own (a picture it fetches, what it remembers)
    # or a value at the module's top level: written once a node, as each node
    # of the graph had its own.
    for code in ["export function get(app) {\n  return frameos.recall('n') || 0\n}\n",
                 "let made = 0\nexport function get(app, context) {\n  made += 1\n  return made\n}\n",
                 "// counts\nexport let made = 0\nexport function get() {\n  return made\n}\n"]:
      let many = withNodesOf(graph, "keeps", code, 3)
      # The graph's text, and that app's twice more.
      let asApp = len($many) + 2 * len($(many["apps"]["keeps"]))
      check graphAppBytes($many) == asApp
      let writer = newGraphConverter()
      let written = parseJson(writer.asApp($many))
      writer.close()
      check written["apps"]["scene"]["sources"].hasKey("apps/keeps_3/app.ts")
      slots[id] = $many
      let once = converterRoomFor(len($many))
      converterRoomChecked = true # as on a board
      availableRenderBytesOverride = once + 1024
      forgetKeptApps()
      check load(id).app.len == 0
      check slotGraphNote == "no room to write its app now (" & $((once + 1024) div 1024) & " KB free, " &
        $(converterRoomFor(asApp) div 1024) & " asked)"
    check slotGraphsConverted == 0
    # A word that says one in a comment is asked for all the same: the
    # estimate reads words, the converter code.
    let says = withNodesOf(graph, "says", "/*\nlet it be\n*/\nexport function get() {\n  return 1\n}\n", 3)
    check graphAppBytes($says) == len($says) + 2 * len($(says["apps"]["says"]))
    # The same room is enough for the graph whose app one node runs.
    slots[id] = $graph
    check load(id).app.len > 0

  test "a changed scene is another graph":
    check load(leftId).app.len == 0
    let changed = copy(graph)
    changed["id"] = %leftId
    slots[leftId] = $changed
    check load(leftId).app.len > 0
    check slotGraphsConverted == 2
