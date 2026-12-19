## A feed longer than a board's memory, from the server to the month drawn: the
## Calendar sample (Download URL, icalJson, the calendar app) on 6 MB over real
## HTTP, with what an ESP32 has to render in and for a scene's JavaScript. The
## body has to go through a file (frameos/spool.nim) and never be whole in
## memory; whether it may be that big at all is app_runtime.nim's
## `streamMaxBytes`. The parts by themselves: test_spool.nim,
## test_icalJson_js_app.nim.

import std/[json, net, os, sequtils, strutils, tables, times, unittest]
import pixie
import ../interpreter
import ../js_runtime/app_runtime
import ../types
import ../utils/http_client
import ../utils/memory
import ./repo_scenes

const
  SampleDir = currentSourcePath().parentDir() / ".." / ".." / ".." / ".." / "repo" / "scenes" / "samples" / "Calendar"
  BoardDefault = 4 * 1024 * 1024 ## FRAMEOS_DEFAULT_MAX_HTTP_RESPONSE_BYTES
  EventCount = 9600

proc buildFeed(events: int): string =
  ## Years of a calendar, each event with the description that makes a real
  ## feed as long as it is: one in twenty this month, the rest long past.
  let today = now().utc
  result = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//FrameOS//big feed//EN\r\n"
  for i in 0 ..< events:
    let day = if i mod 20 == 0: dateTime(today.year, today.month, 1 + i div 20 mod 28, zone = utc()).format("yyyyMMdd")
      else: $(2005 + i mod 15) & align($(1 + i mod 12), 2, '0') & align($(1 + i mod 28), 2, '0')
    result.add "BEGIN:VEVENT\r\nUID:" & $i & "@frameos.test\r\nDTSTART:" & day & "T" & align($(6 + i mod 12), 2, '0') &
      "0000Z\r\nDTEND:" & day & "T" & align($(7 + i mod 12), 2, '0') & "0000Z\r\nSUMMARY:Event " & $i & "\r\n" &
      "DESCRIPTION:" & repeat("What an event says of itself. ", 2) & "\r\n" &
      repeat(" and goes on to say over folded lines of some length\r\n", 9) & "END:VEVENT\r\n"
  result.add "END:VCALENDAR\r\n"

var
  port: Port
  listening: Channel[int]
  server: Thread[void]

proc serve() {.thread.} =
  let feed = buildFeed(EventCount)
  let none = buildFeed(0)
  var socket = newSocket()
  socket.setSockOpt(OptReuseAddr, true)
  socket.bindAddr(Port(0), "127.0.0.1")
  socket.listen()
  listening.send(socket.getLocalAddr()[1].int)
  while true:
    var client: Socket
    socket.accept(client)
    var path = ""
    try:
      path = client.recvLine(timeout = 5000).splitWhitespace()[1]
      while client.recvLine(timeout = 5000) notin ["\r\n", ""]: discard
      let body = if path == "/calendar.ics": feed else: none
      client.send("HTTP/1.1 200 OK\r\nContent-Length: " & $body.len & "\r\nConnection: close\r\n\r\n")
      # (No SafeDisconn, which tries for ever: one refused for its length hangs up.)
      client.send(body, flags = {})
    except CatchableError:
      discard
    client.close()
    if path == "/quit": break
  socket.close()

listening.open()
createThread(server, serve)
port = Port(listening.recv())
let address = "http://127.0.0.1:" & $port.int

type Month = object
  png: string
  log: seq[JsonNode]

proc month(id: string, card: bool, limit = BoardDefault, url = address & "/calendar.ics"): Month =
  ## The sample drawn once, as a board with or without a card.
  let assets = getTempDir() / "frameos-big-feed"
  removeDir(assets)
  createDir(assets)
  let sample = repoScenes(SampleDir / "scenes.json")[0]
  sample["id"] = %("tests/big-feed/" & id)
  for field in sample["fields"]:
    if field["name"].getStr() == "url": field["value"] = %url
  var uploaded = initTable[SceneId, ExportedInterpretedScene]()
  for sceneId, exported in buildInterpretedScenes(parseInterpretedSceneInputs($(%[sample]), SceneFiles(kind: sfResident))):
    uploaded[sceneId] = exported
  setUploadedInterpretedScenes(uploaded)
  resetInterpretedScenes()

  let entries = new(seq[JsonNode])
  var logger = Logger(enabled: true)
  logger.log = proc(payload: JsonNode) = entries[].add(payload)
  logger.enable = proc() = discard
  logger.disable = proc() = discard
  let config = FrameConfig(name: "big-feed", mode: "embedded", width: 800, height: 480, rotate: 0, scalingMode: "cover",
    settings: %*{}, saveAssets: %*false, timeZone: "UTC", assetsPath: assets, maxHttpResponseBytes: limit,
    js: JsRuntimeConfig(executionTimeoutMs: -1, memoryLimitMb: 4, maxStackKb: -1))
  storageCardMounted = card
  availableRenderBytesOverride = 4 * 1024 * 1024
  let scene = init(sample["id"].getStr().SceneId, config, logger, %*{})
  var context = ExecutionContext(scene: scene, event: "render", payload: %*{}, loopKey: ".")
  result.png = render(scene, context).encodeImage(PngFormat)
  forgetSceneGraph(InterpretedFrameScene(scene))
  availableRenderBytesOverride = 0
  storageCardMounted = false
  result.log = entries[]
  # The body's file was in the card's folder for such, and went with the scene.
  if result.log.anyIt(it{"tier"}.getStr() == "storage"): check dirExists(assets / ".cache")
  check toSeq(walkDirRec(assets)).len == 0
  removeDir(assets)

proc spools(month: Month): seq[JsonNode] = month.log.filterIt(it{"event"}.getStr().endsWith(":spool"))
proc errors(month: Month): seq[string] =
  month.log.filterIt("error" in it{"event"}.getStr()).mapIt(it{"error"}.getStr())

suite "a calendar longer than a board's memory":
  let none = month("none", card = true, url = address & "/none.ics")

  test "is drawn on a board with a card, through a file on it":
    let now = month("card", card = true)
    check errors(now).len == 0
    check spools(now).len == 1
    check spools(now)[0]{"tier"}.getStr() == "storage"
    check spools(now)[0]{"bytes"}.getInt() > 6 * 1024 * 1024
    check now.log.anyIt("\"eventsInRange\":480" in it{"message"}.getStr())
    check now.png != none.png
    let shot = getEnv("FRAMEOS_BIG_FEED_SHOT")
    if shot.len > 0: writeFile(shot, now.png)

  test "is refused without one, by the limit a board has":
    let now = month("no-card", card = false)
    check errors(now).anyIt("fetchStream failed" in it and $BoardDefault in it)
    check now.png == none.png

  test "and where the owner chose the limit, by theirs":
    check errors(month("chosen", card = true, limit = 5 * 1024 * 1024)).anyIt($(5 * 1024 * 1024) in it)
    check errors(month("raised", card = false, limit = 8 * 1024 * 1024)).len == 0

  test "a small one is no file":
    check spools(none).len == 0
    check errors(none).len == 0

discard boundedGetContent(address & "/quit")
joinThread(server)
