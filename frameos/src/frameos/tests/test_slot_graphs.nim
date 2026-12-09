## A board's stored graphs (docs/graph-to-app.md "Written on a frame", where a
## board writes the app over the graph): a graph read off
## its slot is written as its app once, by the converter the planes run, and
## the app is handed to the store in the graph's place. The store here is a
## table; the firmware's is fos_scenes_rewrite (embedded/esp32/main/fos_scenes.c).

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
  stayed: seq[uint32]          ## the firmware's memo
  busy, full: bool
  asked, rewrites: int

proc boardStays(key: uint32): bool {.nimcall.} =
  inc asked
  busy or key in stayed

proc boardRefused(key: uint32) {.nimcall.} =
  stayed.add key

proc boardRewrite(key: uint32, sceneId, app: string): bool {.nimcall.} =
  # As fos_scenes_rewrite: what the store has no place for it remembers.
  if full:
    stayed.add key
    return false
  inc rewrites
  slots[sceneId] = app
  true

let board = SlotStore(stays: boardStays, refused: boardRefused, rewrite: boardRewrite)

proc load(id: string): FrameSceneInput =
  ## What the embedded runtime does with a scene read off its slot.
  let payload = slots[id]
  let read = parseInterpretedSceneInput(payload, SceneFiles(kind: sfHost))
  doAssert read.len == 1
  let app = slotGraphAsApp(read[0], payload, board)
  if app.isNil: read[0] else: app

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
    stayed.setLen(0)
    busy = false
    full = false
    asked = 0
    rewrites = 0
    slotGraphsConverted = 0
    availableRenderBytesOverride = 0

  test "a graph read off its slot is its app from then on":
    let first = load(id)
    check first.app.len > 0
    check first.id.string == id
    check first.files.kind == sfHost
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

  test "a graph the converter does not write stays, and is not asked twice":
    check load(leftId).app.len == 0
    check slots[leftId] == $left
    check slotGraphsConverted == 1
    check stayed == @[slotGraphKey($left)]
    check load(leftId).app.len == 0
    check slotGraphsConverted == 1
    check rewrites == 0

  test "a store that is busy leaves the graph running, to be asked again":
    busy = true
    check load(id).app.len == 0
    check slotGraphsConverted == 0
    check stayed.len == 0
    busy = false
    check load(id).app.len > 0
    check slots[id] == app

  test "a store with no place for the app leaves the graph, and is not asked at every read":
    full = true
    check load(id).app.len == 0
    check slots[id] == $graph
    check slotGraphsConverted == 1
    check load(id).app.len == 0
    check slotGraphsConverted == 1

  test "no room for the converter: the graph runs, and nothing is started":
    availableRenderBytesOverride = 600 * 1024
    check load(id).app.len == 0
    check slotGraphsConverted == 0
    check stayed.len == 0
    check slotGraphNote == "no room to write its app now (600 KB free, " & $((1024 * 1024 + 6 * len($graph)) div 1024) & " asked)"
    availableRenderBytesOverride = 0
    check load(id).app.len > 0
    check slotGraphNote == ""

  test "an app that several nodes run is asked room for once a node":
    # The converter writes an app's files once for each node that runs it
    # (measured on a board: a weather scene of six panels, 116 KB, is a
    # 412 KB app and took 3.3 MB to write).
    var own = ""
    for node in graph["nodes"]:
      if node["type"].getStr() == "app" and graph["apps"].hasKey(node["data"]["keyword"].getStr()):
        own = node["data"]["keyword"].getStr()
    check own.len > 0
    let many = copy(graph)
    for n in 2 .. 3:
      many["nodes"].add %*{"id": "again" & $n, "type": "app", "data": {"keyword": own, "config": {}}}
    slots[id] = $many
    let once = 1024 * 1024 + 6 * len($many)
    availableRenderBytesOverride = once + 1024
    check load(id).app.len == 0
    check slotGraphsConverted == 0
    check slotGraphNote == "no room to write its app now (" & $((once + 1024) div 1024) & " KB free, " &
      $((1024 * 1024 + 18 * len($many)) div 1024) & " asked)"
    # The same room is enough for the graph whose app one node runs.
    slots[id] = $graph
    check load(id).app.len > 0

  test "why a graph stays is said once, and nothing where nothing was asked":
    check load(leftId).app.len == 0
    check slotGraphNote == "the converter does not write it"
    check load(leftId).app.len == 0
    check slotGraphNote == "" # remembered: the converter was not started
    busy = true
    check load(id).app.len == 0
    check slotGraphNote == ""
    busy = false
    full = true
    check load(id).app.len == 0
    check slotGraphNote == "the store did not take its app (" & $(app.len div 1024) & " KB)"

  test "a changed scene is another graph":
    check load(leftId).app.len == 0
    let changed = copy(graph)
    changed["id"] = %leftId
    slots[leftId] = $changed
    check load(leftId).app.len > 0
    check slotGraphsConverted == 2
