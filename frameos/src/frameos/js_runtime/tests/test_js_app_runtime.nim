import std/[base64, json, net, os, sequtils, strutils, tables, unittest]
import pixie
import zippy

import frameos/js_runtime/app_runtime
import frameos/js_runtime/burrito
import frameos/frame_service_keys
from frameos/scene_rhythm import hostBatteryCharging
import frameos/types
import frameos/utils/asset_colors
import frameos/utils/dither
import frameos/utils/http_client
import frameos/utils/memory
import frameos/utils/qr
import frameos/values

proc testConfig(): FrameConfig =
  FrameConfig(
    width: 6,
    height: 4,
    rotate: 0,
    scalingMode: "cover",
    debug: true,
    saveAssets: %*false,
    assetsPath: "/tmp"
  )

## A tiny blocking HTTP echo server on a thread, so frameos.httpRequest can be
## tested end to end (method, headers, body, binary responses) without the network.

var echoServerPort: Port
var echoServerThread: Thread[void]

proc echoServerLoop() {.thread.} =
  var server = newSocket()
  server.setSockOpt(OptReuseAddr, true)
  server.bindAddr(Port(0), "127.0.0.1")
  server.listen()
  var boundAddr: string
  var boundPort: Port
  (boundAddr, boundPort) = server.getLocalAddr()
  echoServerPort = boundPort

  while true:
    var client: Socket
    server.accept(client)
    var requestLine = ""
    var authHeader = ""
    var apiKeyHeader = ""
    var contentLength = 0
    try:
      requestLine = client.recvLine(timeout = 5000)
      while true:
        let line = client.recvLine(timeout = 5000)
        if line == "\r\n" or line.len == 0:
          break
        let lowered = line.toLowerAscii()
        if lowered.startsWith("authorization:"):
          authHeader = line.split(":", maxsplit = 1)[1].strip()
        elif lowered.startsWith("x-api-key:"):
          apiKeyHeader = line.split(":", maxsplit = 1)[1].strip()
        elif lowered.startsWith("content-length:"):
          contentLength = parseInt(line.split(":", maxsplit = 1)[1].strip())
    except CatchableError:
      client.close()
      continue

    var body = ""
    if contentLength > 0:
      try:
        body = client.recv(contentLength, timeout = 5000)
      except CatchableError:
        discard

    let parts = requestLine.splitWhitespace()
    let httpMethod = if parts.len >= 1: parts[0] else: ""
    let path = if parts.len >= 2: parts[1] else: "/"

    case path
    of "/quit":
      client.send("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
      client.close()
      break
    of "/binary":
      var payload = newString(256)
      for i in 0 ..< 256:
        payload[i] = chr(i)
      client.send("HTTP/1.1 206 Partial Content\r\nContent-Length: 256\r\n" &
        "Content-Range: bytes 0-255/8388608\r\nX-Tag: a\r\nx-tag: b\r\n\r\n" & payload)
      client.close()
    of "/photo.png":
      # An Immich-shaped endpoint: the image is only served to the API key.
      if apiKeyHeader != "secret":
        let reply = """{"message":"Invalid API key"}"""
        client.send("HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: " &
          $reply.len & "\r\n\r\n" & reply)
      else:
        let photo = newImage(5, 3)
        photo.fill(rgba(20, 120, 220, 255))
        let png = encodeImage(photo, PngFormat)
        client.send("HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: " &
          $png.len & "\r\n\r\n" & png)
      client.close()
    else:
      let reply = $(%*{"method": httpMethod, "auth": authHeader, "body": body})
      client.send("HTTP/1.1 200 OK\r\nContent-Length: " & $reply.len & "\r\n\r\n" & reply)
      client.close()

  server.close()

var echoServerStarted = false

proc echoServerBase(): string =
  ## Starts the echo server on first use; the last HTTP test stops it with /quit.
  if not echoServerStarted:
    echoServerStarted = true
    createThread(echoServerThread, echoServerLoop)
    for _ in 0 ..< 100:
      if int(echoServerPort) != 0:
        break
      sleep(20)
  doAssert int(echoServerPort) != 0
  "http://127.0.0.1:" & $int(echoServerPort)

proc testLogger(config: FrameConfig): Logger =
  var logger = Logger(frameConfig: config, enabled: true)
  logger.log = proc(payload: JsonNode) =
    discard payload
  logger.enable = proc() =
    logger.enabled = true
  logger.disable = proc() =
    logger.enabled = false
  logger

suite "js app runtime":
  test "returns string, node, and image values":
    let config = testConfig()
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 7.NodeId, nodeName: "jsText", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)

    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "text",
      source = """export const get = (app: { config: { mode: string; message?: string; targetNode?: number } }, context: { event: string }) => {
          if (app.config.mode === "image") {
            return <image width={3} height={2} color="#336699" />
          }
          if (app.config.mode === "node") {
            return frameos.node(app.config.targetNode)
          }
          return `${app.config.message}:${context.event}`
        }"""
    )

    let textValue = runtime.get(owner, %*{"message": "hello", "mode": "text"}, context)
    check textValue.kind == fkString
    check textValue.asString() == "hello:render"

    let nodeValue = runtime.get(owner, %*{"mode": "node", "targetNode": 9}, context)
    check nodeValue.kind == fkNode
    check nodeValue.asNode() == 9.NodeId

    let imageValue = runtime.get(owner, %*{"mode": "image"}, context)
    check imageValue.kind == fkImage
    check imageValue.asImage().width == 3
    check imageValue.asImage().height == 2

  test "frameos.measure is the size a JSX block comes to in a width, and draws nothing":
    let config = testConfig()
    let scene = FrameScene(id: "tests/js-measure".SceneId, frameConfig: config, state: %*{}, logger: testLogger(config))
    let owner = AppRoot(nodeId: 7.NodeId, nodeName: "jsMeasure", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)
    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "text",
      sourceName = "app.tsx",
      source = """
        const words = (size) => <div className={`text-[${size}px] leading-[1.25]`}>
          <span className={`text-[${size * 2}px] text-[#ffff00]`}>Batman </span>is not here, and neither is anybody else
        </div>
        export const get = (app) => {
          const sizes = (o) => o.width + "x" + o.height
          const answers = [
            // One line of 20 px letters in a wide box: its big word's line.
            sizes(frameos.measure(words(20), { width: 2000 })),
            // The same in a narrow box wraps, and is taller for it.
            sizes(frameos.measure(words(20), { width: 200 })),
            // Smaller letters, less tall.
            sizes(frameos.measure(words(10), { width: 200 })),
            // A width of its own, padding and a fixed height.
            sizes(frameos.measure(<div className="w-[120px] h-[40px] p-[10px]">x</div>, { width: 500 })),
            sizes(frameos.measure(<div className="p-[10px] text-[20px] leading-[30px]">x</div>, { width: 500 })),
            // Made smaller until it fits, as an app does.
            (() => {
              let size = 40
              while (size > 6 && frameos.measure(words(size), { width: 200 }).height > 100) size -= 1
              return String(size)
            })(),
            // No JSX, no size.
            sizes(frameos.measure(null, { width: 200 })),
          ]
          return answers.join("|")
        }"""
    )
    let answers = runtime.get(owner, %*{}, context).asString().split('|')
    proc size(i: int): (int, int) =
      let parts = answers[i].split('x')
      (parseInt(parts[0]), parseInt(parts[1]))
    check answers.len == 7
    check size(0)[0] == 2000
    check size(0)[1] >= 40 and size(0)[1] <= 56 # one line, as tall as its 40 px word's
    check size(1)[0] == 200
    check size(1)[1] > size(0)[1] * 2
    check size(2)[1] < size(1)[1] div 2 + 10 and size(2)[1] >= 25
    check size(3) == (120, 40)
    check size(4) == (500, 50)
    # The largest size whose text is 100 px tall or less in 200 px.
    let fitted = parseInt(answers[5])
    check fitted > 6 and fitted < 40
    check size(6) == (0, 0)

  test "frameos.qr is the text's QR code as one path, and null for a text too long":
    let config = testConfig()
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-qr".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 8.NodeId, nodeName: "jsQr", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)
    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "text",
      source = """export const get = (app) => {
          const code = frameos.qr(app.config.text)
          return code ? code.size + "|" + code.path : "null"
        }"""
    )
    for text in ["tel:+3212345678", "https://frameos.net/", "12345", ""]:
      let answer = runtime.get(owner, %*{"text": text}, context).asString().split('|')
      let qr = qrEncode(text)
      check answer.len == 2
      check answer[0] == $qr.size
      # Every rectangle of the path is a run of dark modules in one row, and
      # together they are every dark module.
      var dark = newSeq[bool](qr.size * qr.size)
      for run in answer[1].split('z'):
        if run.len == 0: continue
        check run[0] == 'M'
        let
          head = run[1 .. ^1].split('h')
          at = head[0].split(' ')
          x = parseInt(at[0])
          y = parseInt(at[1])
          width = parseInt(head[1].split('v')[0])
        check head[2] == "-" & $width
        for i in x ..< x + width:
          check not dark[y * qr.size + i]
          dark[y * qr.size + i] = true
      for y in 0 ..< qr.size:
        for x in 0 ..< qr.size:
          if dark[y * qr.size + x] != qr[x, y]:
            checkpoint(text & " at " & $x & "," & $y)
            check dark[y * qr.size + x] == qr[x, y]
    check runtime.get(owner, %*{"text": repeat("x", 4000)}, context).asString() == "null"

  test "the snapshot harness's pinned clock is a JS app's Date.now()":
    # e2e/makesnapshots.py pins it so a clock renders the same picture on
    # every run (utils/frame_time.nim); an unpinned frame reads the real one.
    let config = testConfig()
    let scene = FrameScene(id: "tests/js-app-clock".SceneId, frameConfig: config, state: %*{}, logger: testLogger(config))
    let owner = AppRoot(nodeId: 8.NodeId, nodeName: "clock", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)
    let source = "export const get = () => String(Date.now())"
    putEnv("FRAMEOS_E2E_FIXED_EPOCH", "1710254400")
    let pinned = newJsAppRuntime(category = "data", outputType = "text", source = source)
    check pinned.get(owner, %*{}, context).asString() == "1710254400000"
    delEnv("FRAMEOS_E2E_FIXED_EPOCH")
    let free = newJsAppRuntime(category = "data", outputType = "text", source = source)
    check free.get(owner, %*{}, context).asString() != "1710254400000"

  test "run can set next sleep, state, and draw a render image":
    let config = testConfig()
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-run".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 8.NodeId, nodeName: "jsLogic", scene: scene, frameConfig: config)
    var image = newImage(4, 3)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: true, image: image, loopIndex: 0, loopKey: ".", nextSleep: -1)

    let runtime = newJsAppRuntime(
      category = "render",
      outputType = "image",
      source = """export function run(app: { config: { duration: number } }) {
          frameos.setNextSleep(app.config.duration)
          frameos.setState("lastDuration", app.config.duration)
          return <image width={4} height={3} color="#ff0000" />
        }"""
    )

    runtime.run(owner, %*{"duration": 12.5}, context)
    check abs(context.nextSleep - 12.5) < 0.0001
    check scene.state["lastDuration"].getFloat() == 12.5
    let pixel = context.image.data[context.image.dataIndex(0, 0)]
    check pixel.r > 0
    check runtime.images.len == 0

  test "clears transient context image refs after JS calls":
    let config = testConfig()
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-image-refs".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 9.NodeId, nodeName: "jsImageRefs", scene: scene, frameConfig: config)

    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "image",
      source = """export function get(app, context) {
          return context.image
        }"""
    )

    for i in 0..<3:
      let image = newImage(4 + i, 3)
      let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: true, image: image, loopIndex: i, loopKey: ".", nextSleep: -1)
      let value = runtime.get(owner, %*{}, context)
      check value.kind == fkImage
      check value.asImage().width == 4 + i
      check value.asImage().height == 3
      check runtime.images.len == 0

  test "runs typed template literal interpolations":
    let config = testConfig()
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-template".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 11.NodeId, nodeName: "jsTemplate", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)

    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "text",
      source = """export function get(app: FrameOSApp): string {
          const label = app.config.label as string
          return `<svg><text>${label as string}</text></svg>`
        }"""
    )

    let value = runtime.get(owner, %*{"label": "FrameOS"}, context)
    check value.kind == fkString
    check value.asString() == "<svg><text>FrameOS</text></svg>"

  test "runs text app template init and get functions":
    let config = testConfig()
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-text-template".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 12.NodeId, nodeName: "jsText", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)

    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "text",
      source = """export function init(app: FrameOSApp): void {
          app.initialized = true
        }

        export function get(app: FrameOSApp, context: FrameOSContext): string {
          const eventLabel = context.event ? ` (${context.event})` : ''
          return `${app.config.prefix}: ${app.config.message}${app.initialized ? eventLabel : ''}`
        }"""
    )

    let value = runtime.get(owner, %*{"prefix": "FrameOS", "message": "Hello"}, context)
    check value.kind == fkString
    check value.asString() == "FrameOS: Hello (render)"

  test "runs image app template frameos.image output":
    let config = testConfig()
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-image-template".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 13.NodeId, nodeName: "jsImage", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)

    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "image",
      source = """export function get(app: FrameOSApp): FrameOSImageSpec {
          return frameos.image({
            width: app.config.width,
            height: app.config.height,
            color: app.config.color,
            opacity: app.config.opacity,
          })
        }"""
    )

    let value = runtime.get(owner, %*{"width": 5, "height": 3, "color": "#00ff00", "opacity": 0.5}, context)
    check value.kind == fkImage
    check value.asImage().width == 5
    check value.asImage().height == 3
    let pixel = value.asImage().data[value.asImage().dataIndex(0, 0)]
    check pixel.g > 0
    check pixel.a > 0

  test "an SVG panel paints the offered cell at full size when the budget would cap a standalone raster":
    # E1004, 2026-09-05: 2 MB of free PSRAM with an 848 KB largest block put
    # the standalone raster bound at the 65,536-pixel floor; the size
    # mismatch skipped the into-target render and the Weather scene's hourly
    # chart came out at 286x229 in a 1200x960 cell, placed "center". The cell
    # the scene offers already exists — paint it, and paint it full size.
    let config = testConfig()
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-svg-into-cell".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 17.NodeId, nodeName: "jsSvgCell", scene: scene, frameConfig: config)
    let cell = newImage(600, 480)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0,
      loopKey: ".", nextSleep: -1, decodeTargetImage: cell, decodeTargetNodeId: 17.NodeId)
    availableRenderBytesOverride = 848 * 1024
    defer: availableRenderBytesOverride = 0

    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "image",
      source = """export function get(app: FrameOSApp): FrameOSImageSpec {
          return frameos.svg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 480" width="600" height="480"><rect width="600" height="480" fill="#ff0000"/></svg>', { width: 600, height: 480 })
        }"""
    )

    let value = runtime.get(owner, %*{}, context)
    check value.kind == fkImage
    check value.asImage().width == 600
    check value.asImage().height == 480
    # The cell itself, not a copy: nothing cell-sized was allocated.
    check value.asImage() == cell
    let centre = cell.data[cell.dataIndex(300, 240)]
    check centre.r == 255
    check centre.a == 255
    check context.decodeTargetImage.isNil

  test "runs logic app template logging path":
    let config = testConfig()
    var logged: seq[JsonNode] = @[]
    var logger = testLogger(config)
    logger.log = proc(payload: JsonNode) =
      logged.add(payload)
    let scene = FrameScene(id: "tests/js-app-logic-template".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 14.NodeId, nodeName: "jsLogic", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)

    let runtime = newJsAppRuntime(
      category = "logic",
      outputType = "",
      source = """export function run(app: FrameOSApp, context: FrameOSContext): void {
          const stateKey = app.config.stateKey || 'jsLogicResult'
          app.log('JS logic app ran', { event: context.event, stateKey })
        }"""
    )

    runtime.run(owner, %*{"stateKey": "customState"}, context)
    check logged.len > 0
    check logged[^1]["event"].getStr() == "log:14:jsLogic"
    check logged[^1]["message"].getStr() ==
      """JS logic app ran {"event":"render","stateKey":"customState"}"""

  test "an app without the export its node calls says so, once":
    let config = testConfig()
    var logged: seq[JsonNode] = @[]
    var logger = testLogger(config)
    logger.log = proc(payload: JsonNode) =
      logged.add(payload)
    let scene = FrameScene(id: "tests/js-app-missing-export".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 15.NodeId, nodeName: "toggleSolution", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "button", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)

    # A chess puzzle's toggle: get() only, in a button flow, which calls run().
    let getOnly = newJsAppRuntime(
      category = "logic",
      outputType = "",
      source = """export function get(app) {
          frameos.setState("revealed", !app.state.revealed)
          return null
        }"""
    )
    getOnly.run(owner, %*{}, context)
    getOnly.run(owner, %*{}, context)
    check scene.state{"revealed"}.isNil
    check logged.len == 1
    check logged[0]["event"].getStr() == "error:15:toggleSolution"
    check logged[0]["error"].getStr().startsWith("This app has no run(), so it does nothing in a flow")

    logged.setLen(0)
    let runOnly = newJsAppRuntime(
      category = "data",
      outputType = "text",
      source = """export function run(app) { return "hi" }"""
    )
    discard runOnly.get(owner, %*{}, context)
    check logged.len == 1
    check logged[0]["error"].getStr().startsWith("This app has no get(), so its output is empty")

  test "log lines read like console.log, not like the JSON array of the arguments":
    let config = testConfig()
    var logged: seq[JsonNode] = @[]
    var logger = testLogger(config)
    logger.log = proc(payload: JsonNode) =
      logged.add(payload)
    let scene = FrameScene(id: "tests/js-app-log-format".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 16.NodeId, nodeName: "jsLogFormat", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)

    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "text",
      source = """export function get(app) {
          frameos.log("Showing Immich asset a-1 (IMG_001.jpg, preview)")
          frameos.log("count", 3, true, null, [1, 2], { k: "v" })
          frameos.error("Please provide an album ID.")
          app.logError("failed:", 404)
          return "ok"
        }"""
    )

    check runtime.get(owner, %*{}, context).asString() == "ok"
    check logged.len == 4
    check logged[0]["event"].getStr() == "log:16:jsLogFormat"
    check logged[0]["message"].getStr() == "Showing Immich asset a-1 (IMG_001.jpg, preview)"
    check logged[1]["message"].getStr() == """count 3 true null [1,2] {"k":"v"}"""
    check logged[2]["event"].getStr() == "error:16:jsLogFormat"
    check logged[2]["error"].getStr() == "Please provide an album ID."
    check logged[3]["error"].getStr() == "failed: 404"

  test "console logs like frameos.log, warn says so, error is an error":
    let config = testConfig()
    var logged: seq[JsonNode] = @[]
    var logger = testLogger(config)
    logger.log = proc(payload: JsonNode) =
      logged.add(payload)
    let scene = FrameScene(id: "tests/js-app-console".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 17.NodeId, nodeName: "jsConsole", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)

    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "text",
      source = """export function get(app) {
          console.log("count", 3, { k: "v" })
          console.info("info")
          console.debug("debug")
          console.warn("careful")
          console.error("broke", 500)
          return "ok"
        }"""
    )

    check runtime.get(owner, %*{}, context).asString() == "ok"
    check logged.len == 5
    check logged[0]["event"].getStr() == "log:17:jsConsole"
    check logged[0]["message"].getStr() == """count 3 {"k":"v"}"""
    check logged[1]["message"].getStr() == "info"
    check logged[2]["message"].getStr() == "debug"
    check logged[3]["message"].getStr() == "warning: careful"
    check logged[4]["event"].getStr() == "error:17:jsConsole"
    check logged[4]["error"].getStr() == "broke 500"

  test "runs modern ES syntax supported by QuickJS":
    let config = testConfig()
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-modern-es".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 15.NodeId, nodeName: "jsModernEs", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)

    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "integer",
      source = """export function get(app: FrameOSApp): number {
          class Counter {
            static label = "counter"
            #step = 1n
            value = 1_000
            increment = () => {
              this.value += Number(this.#step)
              return this.value
            }
          }
          try {
            const counter = new Counter()
            let configured = app.config?.nested?.count ?? 0
            configured ||= counter.increment()
            const regex = /frame\s*os/i
            return regex.test("Frame OS") && Counter.label === "counter" ? configured : 0
          } catch {
            return -1
          }
        }"""
    )

    let fallbackValue = runtime.get(owner, %*{}, context)
    check fallbackValue.kind == fkInteger
    check fallbackValue.asInt() == 1001

    let configuredValue = runtime.get(owner, %*{"nested": {"count": 42}}, context)
    check configuredValue.kind == fkInteger
    check configuredValue.asInt() == 42

  test "lazy app proxies support keys and spread":
    let config = testConfig()
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-proxy-keys".SceneId, frameConfig: config, state: %*{"seen": true}, logger: logger)
    let owner = AppRoot(nodeId: 11.NodeId, nodeName: "jsProxyKeys", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)

    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "json",
      source = """export function get(app, context) {
          return {
            configKeys: Object.keys(app.config).sort(),
            stateKeys: Object.keys(app.state).sort(),
            frameKeys: Object.keys(app.frame).sort(),
            contextKeys: Object.keys(context).sort(),
            spreadConfig: { ...app.config },
            debug: app.frame.debug,
            embedded: app.frame.embedded,
          }
        }"""
    )

    let value = runtime.get(owner, %*{"message": "hello", "mode": "text"}, context)
    check value.kind == fkJson
    let payload = value.asJson()
    check payload["configKeys"][0].getStr() == "message"
    check payload["configKeys"][1].getStr() == "mode"
    check payload["stateKeys"][0].getStr() == "seen"
    check "width" in payload["frameKeys"].mapIt(it.getStr())
    check "embedded" in payload["frameKeys"].mapIt(it.getStr())
    check "event" in payload["contextKeys"].mapIt(it.getStr())
    check payload["spreadConfig"]["message"].getStr() == "hello"
    check payload["debug"].getBool() == true
    check payload["embedded"].getBool() == false

  test "app.config, app.state and app.frame are frozen objects, made again only when what they show moves":
    # docs/greenfield.md step 2.1: a read is a property read, not a call into
    # the runtime, and the object stays the same until what it shows moves.
    let config = testConfig()
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-views".SceneId, frameConfig: config, state: %*{"n": 1}, logger: logger)
    let owner = AppRoot(nodeId: 13.NodeId, nodeName: "jsViews", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{"x": 1}, hasImage: false,
      loopIndex: 0, loopKey: ".", nextSleep: -1)
    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "json",
      source = """let last = {}
        export function get(app, context) {
          const same = { config: last.config === app.config, state: last.state === app.state, frame: last.frame === app.frame,
            context: last.context === context }
          let wrote = false
          try { context.event = "x" } catch (e) { wrote = e instanceof TypeError }
          let threw = false
          try { app.state.other = 1 } catch (e) { threw = e instanceof TypeError }
          const list = app.config.list
          list.push(4)
          if (app.state.seen !== app.state.n) frameos.setState("seen", app.state.n)
          if (!app.state.box) frameos.setState("box", { a: [1] })
          frameos.setNextSleep(3)
          last = { config: app.config, state: app.state, frame: app.frame, context }
          return {
            same, threw, n: app.state.n, seen: app.state.seen, word: app.config.word,
            frozen: Object.isFrozen(app.config) && Object.isFrozen(app.state) && Object.isFrozen(app.frame),
            copies: list.length === 4 && app.config.list.length === 3 && app.config.list !== list,
            box: app.state.box.a[0] === 1 && app.state.box !== app.state.box && Object.keys(app.state).join(","),
            read: typeof Object.getOwnPropertyDescriptor(app.config, "list").get +
              typeof Object.getOwnPropertyDescriptor(app.config, "word").get,
            frameKeys: Object.keys(app.frame).join(","),
            width: app.frame.width, payloadCopies: context.payload !== context.payload, x: context.payload.x,
            sleep: context.nextSleep, keys: Object.keys(context).join(","), event: context.event, wrote,
          }
        }"""
    )
    let configJson = %*{"word": "a", "list": [1, 2, 3]}
    var payload = runtime.get(owner, configJson, context).asJson()
    check payload["threw"].getBool()
    check payload["frozen"].getBool()
    check payload["copies"].getBool() # an object read is a copy the app may change
    # An object set in the call is read in it, a copy too, in the state's order.
    check payload["box"].getStr() == "n,seen,box"
    # Only an object or an array is a getter (converted when read): a plain
    # value is the property itself.
    check payload["read"].getStr() == "functionundefined"
    # Every key up to sceneId is there on every frame; the scene list's only
    # where the frame lists its scenes, the sound's only on a Linux frame, and
    # video, true or false, on every frame.
    check payload["frameKeys"].getStr() == "width,height,rotate,assetsPath,storages,timeZone,debug,embedded,scale," &
      "fast,paper,color,round,cornerRadius,sceneName,systemScene,typing,fullScreen,wentBack,batteryPercent," &
      "batteryCharging,wifiRssi,dimmed," &
      "accelerometer,tone,theme,eventMap,arrowless,inWindow,framePage,sceneId,sound,video"
    check payload["n"].getInt() == 1
    check payload["seen"].getInt() == 1 # setState shows in the same call
    check payload["word"].getStr() == "a"
    check payload["width"].getInt() == 6
    check payload["payloadCopies"].getBool()
    check payload["x"].getInt() == 1
    check payload["sleep"].getFloat() == 3.0 # setNextSleep shows in the same call
    # (What the canvas and the target say is there when they are; repainting and cornerRadius always are.)
    check payload["keys"].getStr() == "event,hasImage,payload,loopIndex,loopKey,nextSleep,round,repainting,cornerRadius"
    # Nothing moved (the state the last call set was shown in it): all stay.
    payload = runtime.get(owner, configJson, context).asJson()
    check payload["same"]["config"].getBool()
    check payload["same"]["frame"].getBool()
    check payload["same"]["state"].getBool()
    # The context is one object the app keeps, its values the call's, which
    # the app cannot change.
    check payload["same"]["context"].getBool()
    check payload["wrote"].getBool()
    check payload["event"].getStr() == "render"
    payload = runtime.get(owner, configJson, ExecutionContext(scene: scene, event: "button", payload: %*{"x": 1},
      hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)).asJson()
    check payload["same"]["context"].getBool()
    check payload["event"].getStr() == "button"
    # A value replaced is shown at the next call.
    configJson["word"] = %"b"
    scene.state["n"] = %2
    config.width = 8
    payload = runtime.get(owner, configJson, context).asJson()
    check not payload["same"]["config"].getBool()
    check not payload["same"]["state"].getBool()
    check not payload["same"]["frame"].getBool()
    check payload["word"].getStr() == "b"
    check payload["n"].getInt() == 2
    check payload["width"].getInt() == 8

  test "app.frame.wifiRssi is the signal, null on no network, undefined where the frame cannot tell":
    let config = testConfig()
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-wifi".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 15.NodeId, nodeName: "jsWifi", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
      loopIndex: 0, loopKey: ".", nextSleep: -1)
    let runtime = newJsAppRuntime(category = "data", outputType = "string",
      source = "export function get(app) { return String(app.frame.wifiRssi) }")
    defer: hostWifiRssi = 0
    for (rssi, shown) in [(0, "undefined"), (-61, "-61"), (1, "null"), (0, "undefined")]:
      hostWifiRssi = rssi
      check runtime.get(owner, %*{}, context).asString() == shown

  test "app.frame.dimmed is whether the glass dimmed after idle, undefined where nothing dims it":
    let config = testConfig()
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-dimmed".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 17.NodeId, nodeName: "jsDimmed", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
      loopIndex: 0, loopKey: ".", nextSleep: -1)
    let runtime = newJsAppRuntime(category = "data", outputType = "string",
      source = "export function get(app) { const frame = app.frame || {}; return String(frame.dimmed) + ' ' + String(frame.dimmed !== true) }")
    defer: hostDimmed = -1
    for (dimmed, shown) in [(-1, "undefined true"), (1, "true false"), (0, "false true"), (1, "true false")]:
      hostDimmed = dimmed
      check runtime.get(owner, %*{}, context).asString() == shown

  test "app.frame.batteryCharging is true, false, or undefined where the frame cannot tell, and marks the scene that asks":
    let config = testConfig()
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-charging".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 16.NodeId, nodeName: "jsCharging", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
      loopIndex: 0, loopKey: ".", nextSleep: -1)
    let quiet = newJsAppRuntime(category = "data", outputType = "string",
      source = "export function get(app) { return String(app.frame.batteryPercent) }")
    check quiet.get(owner, %*{}, context).asString() == "undefined"
    check not scene.tellsCharge
    let runtime = newJsAppRuntime(category = "data", outputType = "string",
      source = "export function get(app) { return String(app.frame.batteryCharging) }")
    defer: hostBatteryCharging = -1
    for (charging, shown) in [(-1, "undefined"), (1, "true"), (0, "false"), (-1, "undefined")]:
      hostBatteryCharging = charging
      check runtime.get(owner, %*{}, context).asString() == shown
    check scene.tellsCharge

  test "what an app hands the runtime is read off its objects, as JSON.stringify would read it":
    # docs/greenfield.md step 2.2: no JSON text between the prelude and the
    # natives; a Date, a toJSON or a bigint read as stringify reads them.
    let config = testConfig()
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-plain".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 14.NodeId, nodeName: "jsPlain", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
      loopIndex: 0, loopKey: ".", nextSleep: -1)
    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "json",
      source = """export function get() {
          frameos.setState("plain", { a: 1, b: [true, null, undefined, () => 1], c: undefined, d: 1.5, e: "x\u0000y",
            f: NaN, g: -0, h: 2 ** 53, nested: { deep: [{ k: "v" }] } })
          frameos.setState("dated", { at: new Date(0), own: { toJSON: () => "mine" } })
          frameos.setState("big", { n: 10n })
          return { [String(1)]: 1, s: "t" }
        }"""
    )
    let value = runtime.get(owner, %*{}, context).asJson()
    check value == %*{"1": 1, "s": "t"}
    check scene.state["plain"] == %*{"a": 1, "b": [true, nil, nil, nil], "d": 1.5, "e": "x\u0000y", "f": nil, "g": 0,
      "h": 9007199254740992, "nested": {"deep": [{"k": "v"}]}}
    check scene.state["plain"]["e"].getStr().len == 3
    check scene.state["dated"] == %*{"at": "1970-01-01T00:00:00.000Z", "own": "mine"}
    check scene.state["big"] == %*{"n": {"__bigint": "10"}}

  test "app.frame.eventMap is the frame's event map, undefined without one":
    # A layout labels the keys beside the glass by what the frame's map does
    # with them (the reTerminal layouts).
    let config = testConfig()
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-event-map".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 12.NodeId, nodeName: "jsEventMap", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)
    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "json",
      source = """export function get(app) {
          const map = app.frame.eventMap
          const held = Array.isArray(map) ? map.find((rule) => rule.match?.action === 'longPress') : null
          return { listed: Object.keys(app.frame).includes('eventMap'), kind: typeof map, emit: held ? held.emit : null }
        }"""
    )
    config.eventMap = nil
    var payload = runtime.get(owner, %*{}, context).asJson()
    check payload["listed"].getBool()
    check payload["kind"].getStr() == "undefined"
    config.eventMap = %*[{"event": "button", "match": {"label": "AI", "action": "longPress"}, "emit": "voiceChat", "as": {}}]
    payload = runtime.get(owner, %*{}, context).asJson()
    check payload["kind"].getStr() == "object"
    check payload["emit"].getStr() == "voiceChat"

  test "maps JS app runtime errors to original source lines":
    let config = testConfig()
    var logged: seq[JsonNode] = @[]
    var logger = testLogger(config)
    logger.log = proc(payload: JsonNode) =
      logged.add(payload)
    let scene = FrameScene(id: "tests/js-app-error-map".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 16.NodeId, nodeName: "jsErrorMap", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)

    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "text",
      source = """export function get(app: FrameOSApp): string {
          const value: number = 1
          throw new Error("app mapped boom")
        }"""
    )

    expect(JsAppError):
      discard runtime.get(owner, %*{}, context)
    let stackLogs = logged.filterIt("jsApp:error" in it{"event"}.getStr())
    check stackLogs.len == 1
    check "app.ts:3:" in stackLogs[0]{"stack"}.getStr()

  test "asset management bindings":
    let assetsDir = getTempDir() / "frameos-js-assets-test"
    removeDir(assetsDir)
    createDir(assetsDir)
    defer: removeDir(assetsDir)

    let config = testConfig()
    config.assetsPath = assetsDir
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-assets".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 20.NodeId, nodeName: "jsAssets", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)

    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "json",
      source = """export function get(app, context) {
          return {
            missing: frameos.readAsset("nope.txt"),
            missingSize: frameos.assetSize("nope.txt"),
            wrote: frameos.writeAsset("js/test.txt", "aGVsbG8="),
            appended: frameos.appendAsset("js/test.txt", "IHdvcmxk"),
            size: frameos.assetSize("js/test.txt"),
            read: frameos.readAsset("js/test.txt"),
            slice: frameos.readAsset("js/test.txt", { offset: 6, length: 5 }),
            list: frameos.listAssets(""),
            exists: frameos.assetExists("js/test.txt"),
            escaped: frameos.writeAsset("../evil.txt", "aGVsbG8="),
            absolute: frameos.writeAsset("/etc/evil.txt", "aGVsbG8="),
            deleted: frameos.deleteAsset("js/test.txt"),
            existsAfter: frameos.assetExists("js/test.txt"),
          }
        }"""
    )

    let value = runtime.get(owner, %*{}, context)
    check value.kind == fkJson
    let payload = value.asJson()
    check payload["missing"].kind == JNull
    check payload["missingSize"].getInt() == -1
    check payload["wrote"].getBool()
    check payload["appended"].getBool()
    check payload["size"].getFloat() == 11.0
    check decode(payload["read"].getStr()) == "hello world"
    check decode(payload["slice"].getStr()) == "world"
    check payload["list"].mapIt(it.getStr()) == @["js/test.txt"]
    check payload["exists"].getBool()
    check not payload["escaped"].getBool()
    check not payload["absolute"].getBool()
    check payload["deleted"].getBool()
    check not payload["existsAfter"].getBool()
    check not fileExists(assetsDir.parentDir() / "evil.txt")

  test "the internal storage beside the assets folder: listed in app.frame.storages, reached by storage":
    let assetsDir = getTempDir() / "frameos-js-card-test"
    let internalDir = getTempDir() / "frameos-js-internal-test"
    createDir(assetsDir / "Books")
    createDir(internalDir / "Books")
    writeFile(assetsDir / "Books" / "card.txt", "on the card")
    writeFile(internalDir / "Books" / "inside.txt", "in the flash")
    defer:
      removeDir(assetsDir)
      removeDir(internalDir)
      storageInternalPath = ""
      storageCardMounted = false

    let config = testConfig()
    config.assetsPath = assetsDir
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/storages".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 29.NodeId, nodeName: "jsStorages", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
                                   loopIndex: 0, loopKey: ".", nextSleep: -1)
    proc run(permissions: JsonNode): JsonNode =
      let runtime = newJsAppRuntime(
        category = "data",
        outputType = "json",
        source = """export function get(app, context) {
            return {
              storages: app.frame.storages,
              card: frameos.listAssets("Books"),
              internal: frameos.listAssets("Books", { storage: "internal" }),
              read: frameos.readAsset("Books/inside.txt", { storage: "internal", text: true }),
              notOnCard: frameos.readAsset("Books/inside.txt", { text: true }),
              unknown: frameos.listAssets("Books", { storage: "cloud" }),
              climbs: frameos.readAsset("../frameos-js-card-test/Books/card.txt", { storage: "internal", text: true }),
            }
          }""",
        assetGrant = assetGrantFromConfig(%*{"permissions": permissions})
      )
      runtime.get(owner, %*{}, context).asJson()

    # A Pi: the assets folder alone.
    check run(%*["assets"])["storages"] == %*[{"id": "assets", "name": "Internal storage"}]

    # An ESP32 with a TF card in and its flash beside it.
    storageInternalPath = internalDir
    storageCardMounted = true
    let both = run(%*["assets"])
    check both["storages"] == %*[{"id": "assets", "name": "TF card"}, {"id": "internal", "name": "Internal storage"}]
    check both["card"].mapIt(it.getStr()) == @["Books/card.txt"]
    check both["internal"].mapIt(it.getStr()) == @["Books/inside.txt"]
    check both["read"].getStr() == "in the flash"
    check both["notOnCard"].kind == JNull
    check both["unknown"].len == 0
    check both["climbs"].kind == JNull
    # An app that asks for no assets lives in its scene's folder: no internal storage.
    let own = run(%*[])
    check own["internal"].len == 0
    check own["read"].kind == JNull

  test "strict: a storage that cannot be read is null, an empty or missing folder []":
    let assetsDir = getTempDir() / "frameos-js-strict-test"
    let missingDir = getTempDir() / "frameos-js-strict-missing"
    removeDir(assetsDir)
    removeDir(missingDir)
    createDir(assetsDir / "Empty")
    writeFile(assetsDir / "one.txt", "1")
    defer:
      removeDir(assetsDir)
      storageInternalPath = ""
      storageCardMounted = false

    let config = testConfig()
    config.assetsPath = assetsDir
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/strict".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 30.NodeId, nodeName: "jsStrict", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
                                   loopIndex: 0, loopKey: ".", nextSleep: -1)
    proc run(): JsonNode =
      let runtime = newJsAppRuntime(
        category = "data",
        outputType = "json",
        source = """export function get(app, context) {
            const strict = { shallow: true, strict: true }
            return {
              top: frameos.listAssets("", strict),
              empty: frameos.listAssets("Empty", strict),
              missing: frameos.listAssets("Nope", strict),
              internal: frameos.listAssets("", { ...strict, storage: "internal" }),
              internalLoose: frameos.listAssets("", { shallow: true, storage: "internal" }),
            }
          }""",
        assetGrant = assetGrantFromConfig(%*{"permissions": ["assets"]})
      )
      runtime.get(owner, %*{}, context).asJson()
    proc listedStrictly(dir: string): JsonNode =
      let runtime = newJsAppRuntime(
        category = "data",
        outputType = "json",
        source = "export function get() { return { listed: frameos.listAssets(" & $(%dir) &
          ", { shallow: true, strict: true }) } }",
        assetGrant = assetGrantFromConfig(%*{"permissions": ["assets"]})
      )
      runtime.get(owner, %*{}, context).asJson()["listed"]

    # The internal storage named, but its folder not there (an ESP32's flash
    # not mounted): null when asked strictly, [] as before when not.
    storageInternalPath = missingDir
    storageCardMounted = true
    let answer = run()
    check answer["top"].mapIt(it.getStr()) == @["Empty/", "one.txt"]
    check answer["empty"].len == 0
    check answer["missing"].kind == JArray and answer["missing"].len == 0
    check answer["internal"].kind == JNull
    check answer["internalLoose"].kind == JArray and answer["internalLoose"].len == 0
    # A folder that cannot be opened (a read error on a card): null, not empty.
    createDir(assetsDir / "Locked")
    setFilePermissions(assetsDir / "Locked", {})
    var opens = true
    try:
      for _ in walkDir(assetsDir / "Locked", checkDir = true): discard
    except OSError:
      opens = false
    if not opens: # not when the tests run as root
      check listedStrictly("Locked").kind == JNull
    setFilePermissions(assetsDir / "Locked", {fpUserRead, fpUserWrite, fpUserExec})
    # The card taken out from under the app: its root is gone.
    removeDir(assetsDir)
    check run()["top"].kind == JNull
    # On a Pi (no card), an assets folder not made yet is only empty.
    storageCardMounted = false
    check run()["top"].kind == JArray and run()["top"].len == 0

  test "a symlink out of the assets folder is not a way out of the sandbox":
    let assetsDir = getTempDir() / "frameos-js-symlink-test"
    let outsideDir = getTempDir() / "frameos-js-symlink-outside"
    removeDir(assetsDir)
    removeDir(outsideDir)
    createDir(assetsDir)
    createDir(outsideDir)
    defer:
      removeDir(assetsDir)
      removeDir(outsideDir)

    writeFile(outsideDir / "secret.txt", "top secret")
    # The kind of link an operator might leave behind (a big media folder
    # mounted into assets); scene JS must not be able to ride it outwards.
    createSymlink(outsideDir, assetsDir / "escape")

    let config = testConfig()
    config.assetsPath = assetsDir
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-symlink".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 25.NodeId, nodeName: "jsSymlink", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
                                   loopIndex: 0, loopKey: ".", nextSleep: -1)

    let runtime = newJsAppRuntime(
      category = "data",
      # The frame-wide folder, read and write (the app asks for "assets-write").
      assetGrant = agReadWrite,
      outputType = "json",
      source = """export function get(app, context) {
          return {
            readThroughLink: frameos.readAsset("escape/secret.txt"),
            writeThroughLink: frameos.writeAsset("escape/planted.txt", "aGVsbG8="),
            dottedName: frameos.writeAsset("backup..old.txt", "aGVsbG8="),
          }
        }"""
    )

    let payload = runtime.get(owner, %*{}, context).asJson()
    check payload["readThroughLink"].kind == JNull
    check not payload["writeThroughLink"].getBool()
    check not fileExists(outsideDir / "planted.txt")
    # ".." only escapes as a whole path segment; a file that merely contains
    # two dots is an ordinary name and must still be writable.
    check payload["dottedName"].getBool()
    check fileExists(assetsDir / "backup..old.txt")

  test "assetSandbox=scene confines a scene to its own subtree":
    let assetsDir = getTempDir() / "frameos-js-scene-sandbox-test"
    removeDir(assetsDir)
    createDir(assetsDir)
    defer: removeDir(assetsDir)

    writeFile(assetsDir / "shared.txt", "frame wide")

    let config = testConfig()
    config.assetsPath = assetsDir
    config.js = JsRuntimeConfig(executionTimeoutMs: -1, memoryLimitMb: -1, maxStackKb: -1,
                                assetSandbox: "scene")
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/scoped".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 26.NodeId, nodeName: "jsScoped", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
                                   loopIndex: 0, loopKey: ".", nextSleep: -1)

    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "json",
      source = """export function get(app, context) {
          return {
            wrote: frameos.writeAsset("cache.txt", "aGVsbG8="),
            readBack: frameos.readAsset("cache.txt"),
            sharedVisible: frameos.assetExists("shared.txt"),
          }
        }"""
    )

    let payload = runtime.get(owner, %*{}, context).asJson()
    check payload["wrote"].getBool()
    check decode(payload["readBack"].getStr()) == "hello"
    # Scene ids carry slashes; they are flattened so one scene cannot address
    # another's subtree by naming it.
    check fileExists(assetsDir / "scenes" / "tests_scoped" / "cache.txt")
    # The frame-wide folder is outside this scene's root, so its files are not
    # reachable by name any more.
    check not payload["sharedVisible"].getBool()

  test "an app's config.json permissions decide what its asset calls reach":
    let assetsDir = getTempDir() / "frameos-js-asset-permissions-test"
    removeDir(assetsDir)
    createDir(assetsDir)
    defer: removeDir(assetsDir)
    writeFile(assetsDir / "shared.txt", "frame wide")

    let config = testConfig()
    config.assetsPath = assetsDir
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/perms".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 27.NodeId, nodeName: "jsPerms", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
                                   loopIndex: 0, loopKey: ".", nextSleep: -1)
    proc run(permissions: JsonNode, name: string): JsonNode =
      let runtime = newJsAppRuntime(
        category = "data",
        outputType = "json",
        source = "export function get(app, context) { return {" &
          "wrote: frameos.writeAsset('" & name & ".txt', 'aGVsbG8=')," &
          "sharedVisible: frameos.assetExists('shared.txt')," &
          "deleted: frameos.deleteAsset('shared.txt')," &
          "stream: frameos.openAssetStream('" & name & "-stream.txt', 'w') !== null } }",
        assetGrant = assetGrantFromConfig(%*{"permissions": permissions})
      )
      runtime.get(owner, %*{}, context).asJson()

    # None of the asset permissions: the scene's own folder, read and write.
    let own = run(%*[], "own")
    check own["wrote"].getBool() and own["stream"].getBool()
    check not own["sharedVisible"].getBool()
    check fileExists(assetsDir / "scenes" / "tests_perms" / "own.txt")
    # "assets" (or "files"): reads the frame's folder, changes nothing.
    for permissions in [%*["assets"], %*["files", "shell"]]:
      let reader = run(permissions, "reader")
      check reader["sharedVisible"].getBool()
      check not reader["wrote"].getBool()
      check not reader["deleted"].getBool()
      check not reader["stream"].getBool()
    check fileExists(assetsDir / "shared.txt")
    check not fileExists(assetsDir / "reader.txt")
    # No list, or a value that is not one, asks for nothing.
    check assetGrantFromConfig(%*{"permissions": "assets-write"}) == agOwnFolder
    check assetGrantFromConfig(%*{}) == agOwnFolder
    check assetGrantFromConfig(%*{"permissions": nil}) == agOwnFolder
    # "assets-write": reads and changes the frame's folder.
    let writer = run(%*["assets", "assets-write"], "writer")
    check writer["wrote"].getBool() and writer["sharedVisible"].getBool() and writer["deleted"].getBool()
    check fileExists(assetsDir / "writer.txt")
    check not fileExists(assetsDir / "shared.txt")

  test "deleteAsset removes an empty folder, never one with anything in it or the root":
    let assetsDir = getTempDir() / "frameos-js-asset-rmdir-test"
    removeDir(assetsDir)
    createDir(assetsDir / "empty")
    createDir(assetsDir / "full" / "inner")
    writeFile(assetsDir / "full" / "keep.txt", "x")
    createDir(assetsDir / "nested" / "leaf")
    defer: removeDir(assetsDir)

    let config = testConfig()
    config.assetsPath = assetsDir
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/rmdir".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 29.NodeId, nodeName: "jsRmdir", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
                                   loopIndex: 0, loopKey: ".", nextSleep: -1)
    proc run(permissions: JsonNode): JsonNode =
      let runtime = newJsAppRuntime(
        category = "data",
        outputType = "json",
        source = """export function get(app, context) {
            return {
              empty: frameos.deleteAsset("empty"),
              emptyAgain: frameos.deleteAsset("empty"),
              full: frameos.deleteAsset("full"),
              withFolder: frameos.deleteAsset("nested"),
              leafSlash: frameos.deleteAsset("nested/leaf/"),
              root: frameos.deleteAsset("."),
              rootSlash: frameos.deleteAsset("./"),
              climbs: frameos.deleteAsset("full/../.."),
              absolute: frameos.deleteAsset("/tmp"),
              otherStorage: frameos.deleteAsset("full/inner", { storage: "internal" }),
            }
          }""",
        assetGrant = assetGrantFromConfig(%*{"permissions": permissions})
      )
      runtime.get(owner, %*{}, context).asJson()

    # Reading the folder is not changing it.
    let reader = run(%*["assets"])
    check not reader["empty"].getBool()
    check dirExists(assetsDir / "empty")

    let writer = run(%*["assets", "assets-write"])
    check writer["empty"].getBool()
    check not dirExists(assetsDir / "empty")
    check not writer["emptyAgain"].getBool()
    check not writer["full"].getBool()
    check fileExists(assetsDir / "full" / "keep.txt") and dirExists(assetsDir / "full" / "inner")
    check not writer["withFolder"].getBool() # a folder in it is something in it
    check writer["leafSlash"].getBool()
    check not dirExists(assetsDir / "nested" / "leaf") and dirExists(assetsDir / "nested")
    for refused in ["root", "rootSlash", "climbs", "absolute", "otherStorage"]:
      checkpoint refused
      check not writer[refused].getBool()
    check dirExists(assetsDir)
    check dirExists(assetsDir / "full" / "inner")

  test "btoa, atob, TextEncoder, TextDecoder and text writes":
    let assetsDir = getTempDir() / "frameos-js-text-test"
    removeDir(assetsDir)
    createDir(assetsDir)
    defer: removeDir(assetsDir)

    let config = testConfig()
    config.assetsPath = assetsDir
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/text".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 30.NodeId, nodeName: "jsText", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
                                   loopIndex: 0, loopKey: ".", nextSleep: -1)
    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "json",
      source = """export function get(app, context) {
          const throws = (f) => { try { f(); return null } catch (e) { return e.name } }
          const text = "Grüße, 日本 🐦\u0000end"
          const bytes = new TextEncoder().encode(text)
          let binary = ""
          for (let i = 0; i < 256; i++) binary += String.fromCharCode(i)
          return {
            btoa: btoa("Hello, World!"),
            btoaLatin1: btoa("\u00e9\u00ff\u0000"),
            btoaWide: throws(() => btoa("日")),
            binaryRoundTrip: atob(btoa(binary)) === binary,
            binaryBase64: btoa(binary),
            atob: atob(" SGVs\nbG8 "),
            atobNoPad: atob("SGVsbG8"),
            atobBad: [throws(() => atob("SGV$")), throws(() => atob("A")), throws(() => atob("SG=V")), throws(() => atob("A===")),
              throws(() => atob("AB=")), throws(() => atob("ABCD=")), throws(() => atob("QUJD==="))],
            atobPadded: [atob("QQ= ="), atob("QUI="), atob("QUJD"), atob("")],
            encoding: [new TextEncoder().encoding, new TextDecoder().encoding],
            bytes: Array.from(bytes),
            isUint8: bytes instanceof Uint8Array,
            empty: new TextEncoder().encode().length,
            lone: Array.from(new TextEncoder().encode("a\ud800b")),
            roundTrip: new TextDecoder().decode(bytes) === text,
            fromBuffer: new TextDecoder("UTF-8").decode(bytes.buffer) === text,
            fromView: new TextDecoder().decode(new DataView(bytes.buffer, 1, 5)),
            fromSubarray: new TextDecoder().decode(bytes.subarray(0, 3)),
            invalid: new TextDecoder().decode(new Uint8Array([0x61, 0xff, 0x62])),
            bom: new TextDecoder().decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69])),
            otherLabel: throws(() => new TextDecoder("latin1")),
            wrote: frameos.writeAsset("notes/a.txt", text, { text: true }),
            appended: frameos.appendAsset("notes/a.txt", "\n¡más!", { text: true }),
            readBack: frameos.readAsset("notes/a.txt", { text: true }),
            base64Still: frameos.writeAsset("notes/b.txt", btoa("plain")),
          }
        }""",
      assetGrant = assetGrantFromConfig(%*{"permissions": ["assets", "assets-write"]})
    )
    let r = runtime.get(owner, %*{}, context).asJson()
    let text = "Grüße, 日本 🐦\0end"
    var binary = newString(256)
    for i in 0 ..< 256:
      binary[i] = chr(i)
    check r["btoa"].getStr() == "SGVsbG8sIFdvcmxkIQ=="
    check r["btoaLatin1"].getStr() == encode("\xE9\xFF\0")
    check r["btoaWide"].getStr() == "TypeError"
    check r["binaryRoundTrip"].getBool()
    check r["binaryBase64"].getStr() == encode(binary)
    check r["atob"].getStr() == "Hello"
    check r["atobNoPad"].getStr() == "Hello"
    check r["atobBad"] == %*["TypeError", "TypeError", "TypeError", "TypeError", "TypeError", "TypeError", "TypeError"]
    check r["atobPadded"] == %*["A", "AB", "ABC", ""]
    check r["encoding"] == %*["utf-8", "utf-8"]
    check r["bytes"].mapIt(it.getInt()) == text.mapIt(it.ord)
    check r["isUint8"].getBool()
    check r["empty"].getInt() == 0
    check r["lone"].mapIt(it.getInt()) == @[0x61, 0xEF, 0xBF, 0xBD, 0x62]
    check r["roundTrip"].getBool() and r["fromBuffer"].getBool()
    check r["fromView"].getStr() == "rüß"
    check r["fromSubarray"].getStr() == "Gr\uFFFD"
    check r["invalid"].getStr() == "a\uFFFDb"
    check r["bom"].getStr() == "hi"
    check r["otherLabel"].getStr() == "RangeError"
    check r["wrote"].getBool() and r["appended"].getBool()
    check readFile(assetsDir / "notes" / "a.txt") == text & "\n¡más!"
    check r["readBack"].getStr() == text & "\n¡más!"
    check r["base64Still"].getBool()
    check readFile(assetsDir / "notes" / "b.txt") == "plain"

  test "makeAssetFolder makes one folder the listing shows, and only with assets-write":
    let assetsDir = getTempDir() / "frameos-js-asset-mkdir-test"
    removeDir(assetsDir)
    createDir(assetsDir / "photos")
    defer: removeDir(assetsDir)

    let config = testConfig()
    config.assetsPath = assetsDir
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/mkdir".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 28.NodeId, nodeName: "jsMkdir", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
                                   loopIndex: 0, loopKey: ".", nextSleep: -1)
    proc run(permissions: JsonNode): JsonNode =
      let runtime = newJsAppRuntime(
        category = "data",
        outputType = "json",
        source = """export function get(app, context) {
            return {
              made: frameos.makeAssetFolder("photos/2026"),
              again: frameos.makeAssetFolder("photos/2026"),
              top: frameos.makeAssetFolder("Trips"),
              listed: frameos.listAssets("photos", { shallow: true }),
              noParent: frameos.makeAssetFolder("missing/deeper"),
              hidden: frameos.makeAssetFolder("photos/.cache"),
              junk: frameos.makeAssetFolder("@eaDir"),
              climbs: frameos.makeAssetFolder("photos/../../out"),
              absolute: frameos.makeAssetFolder("/tmp/frameos-mkdir-out"),
              control: frameos.makeAssetFolder("bad\nname"),
              empty: frameos.makeAssetFolder(""),
              none: frameos.makeAssetFolder(),
            }
          }""",
        assetGrant = assetGrantFromConfig(%*{"permissions": permissions})
      )
      runtime.get(owner, %*{}, context).asJson()

    # "assets" alone reads the folder and makes nothing.
    let reader = run(%*["assets"])
    check not reader["made"].getBool()
    check not dirExists(assetsDir / "photos" / "2026")

    let writer = run(%*["assets", "assets-write"])
    check writer["made"].getBool()
    check not writer["again"].getBool() # there already
    check writer["top"].getBool()
    check dirExists(assetsDir / "photos" / "2026") and dirExists(assetsDir / "Trips")
    check writer["listed"].mapIt(it.getStr()) == @["photos/2026/"]
    for refused in ["noParent", "hidden", "junk", "climbs", "absolute", "control", "empty", "none"]:
      checkpoint refused
      check not writer[refused].getBool()
    check not dirExists(assetsDir / "missing")
    check not dirExists(assetsDir / "photos" / ".cache")
    check not dirExists(assetsDir / "@eaDir")
    check not dirExists(getTempDir() / "out")
    check not dirExists("/tmp/frameos-mkdir-out")
    check not dirExists(assetsDir / "undefined")

  test "loads asset images within display bounds":
    let assetsDir = getTempDir() / "frameos-js-asset-image-test"
    removeDir(assetsDir)
    createDir(assetsDir)
    defer: removeDir(assetsDir)

    var source = newImage(3, 2)
    source.fill(parseHtmlColor("#336699"))
    writeFile(assetsDir / "plate.png", encodeImage(source, PngFormat))

    let config = testConfig()
    config.assetsPath = assetsDir
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-asset-image".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 21.NodeId, nodeName: "jsAssetImage", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)

    let runtime = newJsAppRuntime(
      category = "data",
      # The frame-wide folder, read and write (the app asks for "assets-write").
      assetGrant = agReadWrite,
      outputType = "image",
      source = """export function get(app, context) {
          return frameos.loadAssetImage("plate.png")
        }"""
    )

    let value = runtime.get(owner, %*{}, context)
    check value.kind == fkImage
    check value.asImage().width == 3
    check value.asImage().height == 2
    check runtime.images.len == 0

  test "stream bindings round-trip strings and asset files":
    let assetsDir = getTempDir() / "frameos-js-streams-test"
    removeDir(assetsDir)
    createDir(assetsDir)
    defer: removeDir(assetsDir)

    let config = testConfig()
    config.assetsPath = assetsDir
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-streams".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 22.NodeId, nodeName: "jsStreams", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)

    let runtime = newJsAppRuntime(
      category = "data",
      # The frame-wide folder, read and write (the app asks for "assets-write").
      assetGrant = agReadWrite,
      outputType = "json",
      source = """export function get(app, context) {
          // String stream: write, rewind, read back in small chunks.
          const scratch = frameos.createStream()
          frameos.streamWrite(scratch, "aGVsbG8=")   // "hello"
          frameos.streamWrite(scratch, "IHdvcmxk")   // " world"
          frameos.streamRewind(scratch)
          let chunks = []
          while (!frameos.streamAtEnd(scratch)) {
            chunks.push(frameos.streamRead(scratch, 4))
          }
          const closedScratch = frameos.streamClose(scratch)

          // File stream: write an asset via a stream, read it back whole.
          const out = frameos.openAssetStream("streams/out.txt", "w")
          frameos.streamWrite(out, "c3RyZWFtZWQ=")   // "streamed"
          frameos.streamClose(out)
          const back = frameos.openAssetStream("streams/out.txt", "r")
          const fileChunk = frameos.streamRead(back, 65536)
          frameos.streamClose(back)

          return {
            chunks,
            closedScratch,
            fileChunk,
            missing: frameos.openAssetStream("streams/nope.txt", "r"),
            badRead: frameos.streamRead({ id: 999999 }, 4),
          }
        }"""
    )

    let value = runtime.get(owner, %*{}, context)
    check value.kind == fkJson
    let payload = value.asJson()
    var recovered = ""
    for chunk in payload["chunks"].items:
      recovered.add(decode(chunk.getStr()))
    check recovered == "hello world"
    check payload["closedScratch"].getBool()
    check decode(payload["fileChunk"].getStr()) == "streamed"
    check payload["missing"].kind == JNull
    check payload["badRead"].kind == JNull
    check readFile(assetsDir / "streams" / "out.txt") == "streamed"

  test "a stream is its scene's: another scene can neither read it nor close it":
    # The registry is one for every runtime and its ids count up: a scene that
    # guessed one read and closed the files another had open.
    let config = testConfig()
    proc appIn(sceneId, source: string): tuple[runtime: JsAppRuntime, owner: AppRoot, context: ExecutionContext] =
      let scene = FrameScene(id: sceneId.SceneId, frameConfig: config, state: %*{}, logger: testLogger(config))
      result.owner = AppRoot(nodeId: 23.NodeId, nodeName: "streams", scene: scene, frameConfig: config)
      result.context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0,
        loopKey: ".", nextSleep: -1)
      result.runtime = newJsAppRuntime(category = "data", outputType = "json", source = source)
    let opener = appIn("tests/js-streams-a", """
      let ref = null
      export function get(app) {
        if (!ref) { ref = frameos.createStream(btoa("mine")); return { id: ref.id } }
        frameos.streamRewind(ref)
        return { read: frameos.streamRead(ref, 16) }
      }""")
    let id = opener.runtime.get(opener.owner, %*{}, opener.context).asJson()["id"].getInt()
    check id > 0
    let other = appIn("tests/js-streams-b", """
      export function get(app) {
        const id = app.config.id
        return { read: frameos.streamRead(id, 16), atEnd: frameos.streamAtEnd(id),
          lines: frameos.openLines({ __frameosType: "streamRef", id }), write: frameos.streamWrite(id, btoa("x")),
          rewind: frameos.streamRewind(id), close: frameos.streamClose(id) }
      }""")
    let refused = other.runtime.get(other.owner, %*{"id": id}, other.context).asJson()
    check refused["read"].kind == JNull
    check refused["atEnd"].getBool() # nothing there for it
    check refused["lines"].kind == JNull
    check not refused["write"].getBool()
    check not refused["rewind"].getBool()
    check not refused["close"].getBool()
    # Still open, and untouched, for the scene that opened it.
    check decode(opener.runtime.get(opener.owner, %*{}, opener.context).asJson()["read"].getStr()) == "mine"

  test "what a scene's string streams hold is capped":
    let config = testConfig()
    let scene = FrameScene(id: "tests/js-streams-cap".SceneId, frameConfig: config, state: %*{}, logger: testLogger(config))
    let owner = AppRoot(nodeId: 24.NodeId, nodeName: "streams", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0,
      loopKey: ".", nextSleep: -1)
    let runtime = newJsAppRuntime(category = "data", outputType = "json", source = """
      export function get(app) {
        const mb = btoa("x".repeat(1 << 20))
        const ref = frameos.createStream("")
        let written = 0
        while (written < 40 && frameos.streamWrite(ref, mb)) written++
        const another = frameos.createStream(mb)
        frameos.streamClose(ref)
        return { written, another, after: frameos.createStream(mb) !== null }
      }""")
    let result = runtime.get(owner, %*{}, context).asJson()
    check result["written"].getInt() == 16 # MaxStringStreamBytes off a board
    check result["another"].kind == JNull # the scene's streams together
    check result["after"].getBool()

  test "fetchImage decodes natively and hands JS an image ref the output resolves":
    let base = echoServerBase()
    let config = testConfig()
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-fetch-image".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 31.NodeId, nodeName: "jsFetchImage", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)

    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "image",
      source = """export function get(app, context) {
          const photo = frameos.fetchImage(`${app.config.base}/photo.png`, { headers: { "x-api-key": "secret" } })
          frameos.setState("fetched", { width: photo.width, height: photo.height, error: photo.error ?? null,
            ref: photo.image && photo.image.__frameosType })
          return photo.image
        }"""
    )

    let value = runtime.get(owner, %*{"base": base}, context)
    check value.kind == fkImage
    check value.asImage().width == 5
    check value.asImage().height == 3
    let pixel = value.asImage().data[value.asImage().dataIndex(2, 1)]
    check pixel.b == 220
    check scene.state["fetched"]["width"].getInt() == 5
    check scene.state["fetched"]["height"].getInt() == 3
    check scene.state["fetched"]["error"].kind == JNull
    check scene.state["fetched"]["ref"].getStr() == "imageRef"
    # Transient: nothing outlives the get() that fetched it.
    check runtime.images.len == 0

  test "fetchImage claims an offered target under a decoder fit, not under a placement":
    # The scene offers a JS node the consumer's target under every placement
    # (a natural-size producer draws 1:1). A download is a decode, which fits
    # — so it takes the target for cover/contain/stretch and leaves "center"
    # alone, decoding bounded by the target's size instead.
    let base = echoServerBase()
    let config = testConfig()
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-fetch-image-target".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 32.NodeId, nodeName: "jsFetchImageTarget", scene: scene, frameConfig: config)
    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "image",
      source = """export function get(app, context) {
          return frameos.fetchImage(`${app.config.base}/photo.png`, { headers: { "x-api-key": "secret" } }).image
        }"""
    )

    let cell = newImage(6, 4)
    let covered = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0,
      loopKey: ".", nextSleep: -1, decodeTargetImage: cell, decodeTargetNodeId: 32.NodeId,
      decodeTargetScalingMode: "cover")
    let coveredValue = runtime.get(owner, %*{"base": base}, covered)
    check coveredValue.kind == fkImage
    # Claimed: the offer is consumed and addressed to this node. (A host
    # decodes at native resolution and lets the consumer scale; the ESP32
    # streams into the cell itself.)
    check covered.decodeTargetImage.isNil
    check coveredValue.asImage().width == 5

    let centered = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0,
      loopKey: ".", nextSleep: -1, decodeTargetImage: cell, decodeTargetNodeId: 32.NodeId,
      decodeTargetScalingMode: "center")
    let centeredValue = runtime.get(owner, %*{"base": base}, centered)
    check centeredValue.kind == fkImage
    # Unclaimed: the interpreter discards the offer and render/image places
    # the natural-size photo itself.
    check centered.decodeTargetImage == cell
    check centeredValue.asImage().width == 5
    check centeredValue.asImage().height == 3

  test "fetchImage reports HTTP failures and non-image bodies instead of throwing":
    let base = echoServerBase()
    let config = testConfig()
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-fetch-image-errors".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 33.NodeId, nodeName: "jsFetchImageErrors", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)

    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "json",
      source = """export function get(app, context) {
          const denied = frameos.fetchImage(`${app.config.base}/photo.png`, { headers: { "x-api-key": "wrong" } })
          const notImage = frameos.fetchImage(`${app.config.base}/echo`)
          const unreachable = frameos.fetchImage("http://127.0.0.1:1/photo.png")
          return { denied, notImage, unreachable }
        }"""
    )

    let value = runtime.get(owner, %*{"base": base}, context)
    check value.kind == fkJson
    let payload = value.asJson()
    check payload["denied"]["image"].kind == JNull
    check payload["denied"]["error"].getStr().contains("401")
    check payload["notImage"]["image"].kind == JNull
    check payload["notImage"]["error"].getStr().len > 0
    check payload["unreachable"]["image"].kind == JNull
    check payload["unreachable"]["error"].getStr().len > 0

  test "fetchImage saves the downloaded bytes as a frame asset when asked":
    let base = echoServerBase()
    let assetsDir = getTempDir() / "frameos-js-fetch-image-save"
    removeDir(assetsDir)
    createDir(assetsDir)
    defer: removeDir(assetsDir)

    let config = testConfig()
    config.assetsPath = assetsDir
    config.saveAssets = %*true
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-fetch-image-save".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 34.NodeId, nodeName: "immich", appKeyword: "immich", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)

    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "json",
      source = """export function get(app, context) {
          const headers = { "x-api-key": "secret" }
          const auto = frameos.fetchImage(`${app.config.base}/photo.png`, { headers,
            saveAsset: { name: "IMG_001", extension: "png", mode: "auto" } })
          const evil = frameos.fetchImage(`${app.config.base}/photo.png`, { headers,
            saveAsset: { name: "../../etc/passwd", extension: ".png/../x", mode: "always" } })
          const never = frameos.fetchImage(`${app.config.base}/photo.png`, { headers,
            saveAsset: { name: "skipped", extension: "png", mode: "never" } })
          return { auto: auto.savedAs ?? null, evil: evil.savedAs ?? null, never: never.savedAs ?? null }
        }"""
    )

    let value = runtime.get(owner, %*{"base": base}, context)
    check value.kind == fkJson
    let payload = value.asJson()
    let savedAuto = payload["auto"].getStr()
    check savedAuto.startsWith(assetsDir / "saved" / "immich" / "IMG_001.")
    check savedAuto.endsWith(".png")
    check fileExists(savedAuto)
    check readImage(savedAuto).width == 5
    let savedEvil = payload["evil"].getStr()
    check savedEvil.startsWith(assetsDir / "saved" / "immich" / "")
    check savedEvil.endsWith(".jpg")
    check not savedEvil.contains("..")
    check fileExists(savedEvil)
    check payload["never"].kind == JNull

  test "fetchImage decodes a data URL like a download: saved bytes and EXIF included":
    # An API that answers with base64 (OpenAI's b64_json) hands the app a data
    # URL; the photo apps save it and read its EXIF the same as a download.
    let assetsDir = getTempDir() / "frameos-js-fetch-image-data-url"
    removeDir(assetsDir)
    createDir(assetsDir)
    defer: removeDir(assetsDir)

    # A little-endian TIFF with Make "Canon" (out of line) and Model "EOS",
    # spliced into a real JPEG as its first APP1 segment.
    const tiff =
      "II\x2A\x00\x08\x00\x00\x00" &
      "\x02\x00" &
      "\x0F\x01\x02\x00\x06\x00\x00\x00\x26\x00\x00\x00" &
      "\x10\x01\x02\x00\x04\x00\x00\x00EOS\x00" &
      "\x00\x00\x00\x00" &
      "Canon\x00"
    let exifPayload = "Exif\x00\x00" & tiff
    let segmentLen = exifPayload.len + 2
    let app1 = "\xFF\xE1" & chr((segmentLen shr 8) and 0xFF) & chr(segmentLen and 0xFF) & exifPayload
    let jpeg = readFile(currentSourcePath().parentDir() / ".." / ".." / "tests" / "fixtures" / "large-gradient.jpg")
    let withExif = jpeg[0 .. 1] & app1 & jpeg[2 .. ^1]

    let config = testConfig()
    config.assetsPath = assetsDir
    config.saveAssets = %*true
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-fetch-image-data-url".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 35.NodeId, nodeName: "openaiImage", appKeyword: "openaiImage", scene: scene,
      frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)

    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "json",
      source = """export function get(app, context) {
          const photo = frameos.fetchImage(app.config.url, { exif: true,
            saveAsset: { name: "a red fox", extension: "jpg", mode: "auto" } })
          const plain = frameos.fetchImage(app.config.url)
          return { width: photo.width, error: photo.error ?? null, exif: photo.exif ?? null,
            exifSummary: photo.exifSummary ?? null, savedAs: photo.savedAs ?? null,
            plainExif: plain.exif ?? null, plainSaved: plain.savedAs ?? null }
        }"""
    )

    let value = runtime.get(owner, %*{"url": "data:image/jpeg;base64," & encode(withExif)}, context)
    check value.kind == fkJson
    let payload = value.asJson()
    check payload["error"].kind == JNull
    check payload["width"].getInt() > 0
    check payload["exif"]["make"].getStr() == "Canon"
    check payload["exif"]["model"].getStr() == "EOS"
    check payload["exifSummary"].getStr() == "Canon EOS"
    let saved = payload["savedAs"].getStr()
    check saved.startsWith(assetsDir / "saved" / "openaiImage" / "")
    check saved.endsWith(".jpg")
    check readFile(saved) == withExif
    # Neither is read unless asked for.
    check payload["plainExif"].kind == JNull
    check payload["plainSaved"].kind == JNull

  test "a field declared twice takes its default from the first declaration":
    # openaiImage declares `quality` once per model family, each behind its
    # own showIf; a node that never set it gets the first one's default, as a
    # Nim app's loader gave it.
    let config = testConfig()
    let scene = FrameScene(id: "tests/js-app-duplicate-fields".SceneId, frameConfig: config, state: %*{},
      logger: testLogger(config))
    let sources = %*{
      "app.ts": "export function get(app) { return { quality: app.config.quality, size: app.config.size } }",
      "config.json": $(%*{
        "name": "Duplicates", "category": "data", "output": [{"name": "out", "type": "json"}],
        "fields": [
          {"name": "quality", "type": "select", "value": "standard", "options": ["standard", "hd"]},
          {"name": "quality", "type": "select", "value": "auto", "options": ["auto", "low"]},
          {"name": "size", "type": "string", "value": "1024x1024"}
        ]
      })
    }
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)
    let sparse = initDynamicJsApp("dups", DiagramNode(id: 37.NodeId, nodeType: "app",
      data: %*{"keyword": "dups", "config": {}}), scene, sources)
    let sparseValue = sparse.getDynamicJsApp(context).asJson()
    check sparseValue["quality"].getStr() == "standard"
    check sparseValue["size"].getStr() == "1024x1024"
    let explicit = initDynamicJsApp("dups", DiagramNode(id: 38.NodeId, nodeType: "app",
      data: %*{"keyword": "dups", "config": {"quality": "low"}}), scene, sources)
    check explicit.getDynamicJsApp(context).asJson()["quality"].getStr() == "low"
    releaseJsAppRuntime(sparse)
    releaseJsAppRuntime(explicit)

  test "remember outlives the interpreter, module state does not":
    # An ESP32 tears every idle interpreter down after a render; what an app
    # keeps with frameos.remember is still there when the next one starts.
    let config = testConfig()
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-remember".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)
    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "json",
      source = """let renders = 0
        export function get(app, context) {
          renders += 1
          const before = frameos.recall("count") ?? 0
          const kept = frameos.remember("count", before + 1)
          frameos.remember("list", ["a", { b: 2 }])
          frameos.remember("list2", "temporary")
          frameos.remember("list2", null)
          const tooBig = frameos.remember("big", "x".repeat(app.config.big))
          return { renders, before, kept, tooBig, list: frameos.recall("list"),
            forgotten: frameos.recall("list2") ?? null, missing: frameos.recall("missing") ?? null }
        }"""
    )
    let owner = DynamicJsApp(nodeId: 36.NodeId, nodeName: "jsRemember", scene: scene, frameConfig: config,
      runtime: runtime, configJson: %*{"big": 1})

    let first = runtime.get(owner, %*{"big": 1}, context).asJson()
    check first["renders"].getInt() == 1
    check first["before"].getInt() == 0
    check first["kept"].getBool()
    check first["tooBig"].getBool()
    check first["list"] == %*["a", {"b": 2}]
    check first["forgotten"].kind == JNull
    check first["missing"].kind == JNull

    let second = runtime.get(owner, %*{"big": 1}, context).asJson()
    check second["renders"].getInt() == 2
    check second["before"].getInt() == 1

    releaseJsAppRuntime(owner)
    let third = runtime.get(owner, %*{"big": JsAppMemoryMaxBytes}, context).asJson()
    check third["renders"].getInt() == 1 # a fresh interpreter
    check third["before"].getInt() == 2  # the kept value is not
    # Over the node's limit: refused, logged, and the old value stays.
    check not third["tooBig"].getBool()
    check runtime.memory["big"] == "\"x\""

  test "what an app remembers goes to the next process with a plane's kept state":
    # docs/server-rendering.md "Kept between pulls": a plane draws every pull
    # in a new process, and hands the last one's remembered values over.
    keepAppMemoryAcrossProcesses()
    let config = testConfig()
    let scene = FrameScene(id: "tests/js-app-kept-memory".SceneId, frameConfig: config, state: %*{},
      logger: testLogger(config))
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)
    let sources = %*{
      "app.ts": """export function get() {
          const count = (frameos.recall("count") ?? 0) + 1
          frameos.remember("count", count)
          return { count }
        }""",
      "config.json": $(%*{"name": "Counter", "category": "data", "output": [{"name": "out", "type": "json"}]})
    }
    proc build(nodeId: int): AppRoot =
      initDynamicJsApp("counter", DiagramNode(id: nodeId.NodeId, nodeType: "app",
        data: %*{"keyword": "counter", "config": {}}), scene, sources)

    let first = build(41)
    let quiet = build(42)
    check first.getDynamicJsApp(context).asJson()["count"].getInt() == 1
    check first.getDynamicJsApp(context).asJson()["count"].getInt() == 2
    let kept = keptAppMemory()
    check kept == %*[{"sceneId": "tests/js-app-kept-memory", "nodeId": 41, "memory": {"count": "2"}}]
    releaseJsAppRuntime(first)
    releaseJsAppRuntime(quiet)
    check keptAppMemory().len == 0

    # The next process: parked until the app is built, then used once.
    check restoreKeptAppMemory(%*[kept[0], {"sceneId": "", "nodeId": 41}, "nonsense",
      {"sceneId": "tests/js-app-kept-memory", "nodeId": 43,
       "memory": {"big": "\"" & "x".repeat(JsAppMemoryMaxBytes) & "\""}}]) == 2
    let again = build(41)
    check again.getDynamicJsApp(context).asJson()["count"].getInt() == 3
    let tooBig = build(43)
    check DynamicJsApp(tooBig).runtime.memory.len == 0
    releaseJsAppRuntime(again)
    let reentered = build(41)
    check reentered.getDynamicJsApp(context).asJson()["count"].getInt() == 1

    # Applied at once to an app that is already live.
    check restoreKeptAppMemory(%*[{"sceneId": "tests/js-app-kept-memory", "nodeId": 41, "memory": {"count": "9"}}]) == 1
    check reentered.getDynamicJsApp(context).asJson()["count"].getInt() == 10
    releaseJsAppRuntime(reentered)
    releaseJsAppRuntime(tooBig)

  proc fetchWithColors(nodeId: int, colorsJs: string, scalingMode = ""): (Value, ExecutionContext, Image) =
    ## One fetchImage of the 5x3 (20, 120, 220) photo with `colorsJs` spliced
    ## into the options ("" leaves the key out). With `scalingMode`, a 6x4
    ## cell is offered under that placement.
    let config = testConfig()
    let scene = FrameScene(id: "tests/js-app-fetch-image-colors".SceneId, frameConfig: config, state: %*{},
      logger: testLogger(config))
    let owner = AppRoot(nodeId: nodeId.NodeId, nodeName: "jsFetchImageColors", scene: scene, frameConfig: config)
    let cell = newImage(6, 4)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0,
      loopKey: ".", nextSleep: -1)
    if scalingMode.len > 0:
      context.decodeTargetImage = cell
      context.decodeTargetNodeId = nodeId.NodeId
      context.decodeTargetScalingMode = scalingMode
    let colors = if colorsJs.len > 0: ", colors: " & colorsJs else: ""
    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "image",
      source = "export function get(app, context) {\n" &
        "  return frameos.fetchImage(`${app.config.base}/photo.png`, { headers: { \"x-api-key\": \"secret\" }" &
        colors & " }).image\n}"
    )
    (runtime.get(owner, %*{"base": echoServerBase()}, context), context, cell)

  test "fetchImage applies a colors profile and marks the image graded":
    for colorsJs in ["{ exposure: 1 }", "{ version: 1, colors: { exposure: 1 } }"]:
      let (value, _, _) = fetchWithColors(35, colorsJs)
      check value.kind == fkImage
      let image = value.asImage()
      let pixel = image.data[image.dataIndex(2, 1)]
      # One stop up: (20, 120, 220) doubles, clipped at white.
      check pixel.r == 40
      check pixel.g == 240
      check pixel.b == 255
      check isImageGraded(image)

  test "fetchImage keeps a contain offer for the consumer when it grades":
    # The adjustments must not touch the canvas around a contained photo, so
    # the offer stays unclaimed; cover still decodes into the target.
    let (contained, containContext, cell) = fetchWithColors(36, "{ whites: -30 }", "contain")
    check contained.kind == fkImage
    check containContext.decodeTargetImage == cell
    check isImageGraded(contained.asImage())
    let (covered, coverContext, _) = fetchWithColors(36, "{ whites: -30 }", "cover")
    check covered.kind == fkImage
    check coverContext.decodeTargetImage.isNil
    # Without adjustments contain claims the offer as before.
    let (_, plainContext, _) = fetchWithColors(36, "null", "contain")
    check plainContext.decodeTargetImage.isNil

  test "fetchImage sets a colors palette as the render palette override":
    clearRenderPaletteOverride()
    let (value, _, _) = fetchWithColors(37, """{ palette: ["#000000", [255, 255, 255]] }""")
    check value.kind == fkImage
    check renderPaletteOverride == @[(0, 0, 0), (255, 255, 255)]
    # A palette alone grades nothing.
    check not isImageGraded(value.asImage())
    check value.asImage().data[value.asImage().dataIndex(2, 1)].b == 220
    clearRenderPaletteOverride()

  test "fetchImage with colors null clears the override, without the key leaves it":
    setRenderPaletteOverride(@[(0, 0, 0), (255, 255, 255)])
    let (untouched, _, _) = fetchWithColors(38, "")
    check untouched.kind == fkImage
    check renderPaletteOverride == @[(0, 0, 0), (255, 255, 255)]
    check not isImageGraded(untouched.asImage())
    for colorsJs in ["null", "{}", "\"nonsense\"", "{ palette: [\"#zzzzzz\"] }"]:
      setRenderPaletteOverride(@[(0, 0, 0), (255, 255, 255)])
      let (value, _, _) = fetchWithColors(38, colorsJs)
      check value.kind == fkImage
      check renderPaletteOverride.len == 0
      check not isImageGraded(value.asImage())
      check value.asImage().data[value.asImage().dataIndex(2, 1)].b == 220

  test "httpRequest posts with headers and fetches binary responses":
    let base = echoServerBase()

    let config = testConfig()
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-http".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 23.NodeId, nodeName: "jsHttp", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)

    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "json",
      source = """export function get(app, context) {
          const post = frameos.httpRequest(`${app.config.base}/echo`, {
            method: "POST",
            headers: { "Authorization": "Bearer sk-test", "Content-Type": "application/json" },
            body: JSON.stringify({ hello: "world" }),
          })
          const binary = frameos.httpRequest(`${app.config.base}/binary`, { base64: true })
          const failed = frameos.httpRequest("http://127.0.0.1:1/nothing", { timeoutMs: 1000 })
          return { post, binary, failed }
        }"""
    )

    let value = runtime.get(owner, %*{"base": base}, context)
    discard boundedGetContent(base & "/quit")
    check value.kind == fkJson
    let payload = value.asJson()
    check payload["post"]["status"].getInt() == 200
    let echoed = parseJson(payload["post"]["body"].getStr())
    check echoed["method"].getStr() == "POST"
    check echoed["auth"].getStr() == "Bearer sk-test"
    check parseJson(echoed["body"].getStr())["hello"].getStr() == "world"
    check payload["binary"]["status"].getInt() == 206
    # The response's headers: lower-case names, a repeated one joined.
    let binaryHeaders = payload["binary"]["headers"]
    check binaryHeaders["content-range"].getStr() == "bytes 0-255/8388608"
    check binaryHeaders["content-length"].getStr() == "256"
    check binaryHeaders["x-tag"].getStr() == "a, b"
    check payload["post"]["headers"].kind == JObject
    check not payload["failed"].hasKey("headers")
    var expected = newString(256)
    for i in 0 ..< 256:
      expected[i] = chr(i)
    check decode(payload["binary"]["bodyBase64"].getStr()) == expected
    check payload["failed"]["status"].getInt() == 0
    check payload["failed"]["error"].getStr().len > 0

  test "fetchJson parses the answer as it came, and answers null for a failed request":
    # No JS string of the text: a 341 KB map with one name past Latin-1 was a
    # 682 KB string and then JSON.parse's own UTF-8 copy of it, which a
    # reTerminal E1004 did not have (the hardware bench, 2026-11-18).
    let places = """{"layers": {"places": [{"name": "Αθήνα", "x": 1.5}, {"name": "München", "x": 2}]},
      "attribution": "© OpenStreetMap"}"""
    var asked: seq[string]
    jsHttpRequestHook = proc(url, httpMethod, body: string,
        headers: seq[SimpleHttpHeader]): tuple[code: int, body: string] =
      asked.add(httpMethod & " " & url)
      if url.endsWith("/missing"): (404, "not here")
      elif url.endsWith("/empty"): (200, "")
      elif url.endsWith("/broken"): (200, """{"layers": [""")
      else: (200, places)
    defer: jsHttpRequestHook = nil

    let config = testConfig()
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-fetch-json".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 24.NodeId, nodeName: "jsFetchJson", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)
    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "json",
      source = """export function get(app) {
          let broken = null
          try { frameos.fetchJson('https://maps.example/broken') } catch (err) { broken = err.name }
          return {
            data: frameos.fetchJson('https://maps.example/lines'),
            missing: frameos.fetchJson('https://maps.example/missing'),
            empty: frameos.fetchJson('https://maps.example/empty'),
            none: frameos.fetchJson(''),
            broken,
          }
        }"""
    )
    let payload = runtime.get(owner, %*{}, context).asJson()

    check payload["data"]["layers"]["places"][0]["name"].getStr() == "Αθήνα"
    check payload["data"]["layers"]["places"][0]["x"].getFloat() == 1.5
    check payload["data"]["layers"]["places"][1]["name"].getStr() == "München"
    check payload["data"]["attribution"].getStr() == "© OpenStreetMap"
    check payload["missing"].kind == JNull
    check payload["empty"].kind == JNull
    check payload["none"].kind == JNull
    check payload["broken"].getStr() == "SyntaxError"
    check asked == @["GET https://maps.example/broken", "GET https://maps.example/lines",
      "GET https://maps.example/missing", "GET https://maps.example/empty"]

  test "httpRequest find hands back the text at each occurrence, not the body":
    # A page bigger than an ESP32's JS heap (Google Photos: 1.2 MB) reaches
    # the app as a few KB of snippets; the body never becomes a JS string.
    let needle = "https://lh3.googleusercontent.com/"
    var page = "<html>" & repeat("x", 5000)
    for i in 0 ..< 5:
      page.add(needle & "pw/photo" & $i & "=w1-h1\"" & repeat("y", 50))
    page.add(needle & "é" & repeat("z", 50))  # "é" is 2 bytes, at the cut
    page.add("</html>")
    let errorPage = repeat("e", 3000)
    jsHttpRequestHook = proc(url, httpMethod, body: string,
        headers: seq[SimpleHttpHeader]): tuple[code: int, body: string] =
      if url.endsWith("/missing"): (404, errorPage) else: (200, page)
    defer: jsHttpRequestHook = nil

    let config = testConfig()
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-http-find".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 24.NodeId, nodeName: "jsHttpFind", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)
    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "json",
      source = """export function get(app) {
          const needle = 'https://lh3.googleusercontent.com/'
          return {
            all: frameos.httpRequest('https://photos.example/album', { find: needle, findLength: needle.length + 1 }),
            some: frameos.httpRequest('https://photos.example/album', { find: needle, findLimit: 2 }),
            missing: frameos.httpRequest('https://photos.example/missing', { find: needle }),
          }
        }"""
    )
    let payload = runtime.get(owner, %*{}, context).asJson()

    let all = payload["all"]
    check all["status"].getInt() == 200
    check not all.hasKey("body")
    check all["found"].len == 6
    for snippet in all["found"]:
      check snippet.getStr().startsWith(needle)
    check all["found"][0].getStr() == needle & "p"
    # One byte short of the 2-byte "é": the cut moves back, never splits it.
    check all["found"][5].getStr() == needle

    let some = payload["some"]
    check some["found"].len == 2
    check some["found"][1].getStr().startsWith(needle & "pw/photo1=w1-h1")

    let missing = payload["missing"]
    check missing["status"].getInt() == 404
    check missing["found"].len == 0
    check missing["body"].getStr().len == 1024

  test "httpRequest saveBase64Field writes an inline picture to an asset, and bodyAsset sends one":
    # OpenAI's image generation answers with the picture as base64 inside
    # its JSON; on an ESP32 that text as a JS string is several copies of
    # 0.5-1 MB. The picture goes to the file, the app gets the rest.
    let assetsDir = getTempDir() / "frameos-js-save-field-test"
    removeDir(assetsDir)
    createDir(assetsDir)
    defer: removeDir(assetsDir)
    var picture = newString(70_000)
    for i in 0 ..< picture.len:
      picture[i] = chr((i * 7 + i div 251) mod 256)
    # A JSON writer may escape "/" as "\/".
    let inline = encode(picture).replace("/", "\\/")
    let reply = """{"id": "resp_1", "output": [{"type": "image_generation_call", "revised_prompt": "a \"result\": \"x\"", "result": """" &
      inline & """"}, {"type": "message"}]}"""
    var uploaded = ""
    jsHttpRequestHook = proc(url, httpMethod, body: string,
        headers: seq[SimpleHttpHeader]): tuple[code: int, body: string] =
      if url.endsWith("/upload"):
        uploaded = body
        (200, """{"ok": true}""")
      else:
        (200, reply)
    defer: jsHttpRequestHook = nil

    let config = testConfig()
    config.assetsPath = assetsDir
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-save-field".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 24.NodeId, nodeName: "jsSaveField", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)
    let runtime = newJsAppRuntime(
      category = "data",
      assetGrant = agReadWrite,
      outputType = "json",
      source = """export function get(app) {
          const saved = frameos.httpRequest('https://api.example/v1/responses/resp_1', {
            saveBase64Field: { field: 'result', path: 'plates/one.jpg' } })
          const missing = frameos.httpRequest('https://api.example/v1/responses/resp_1', {
            saveBase64Field: { field: 'nope', path: 'plates/two.jpg' } })
          const outside = frameos.httpRequest('https://api.example/v1/responses/resp_1', {
            saveBase64Field: { field: 'result', path: '../escape.jpg' } })
          const sent = frameos.httpRequest('https://api.example/upload', { method: 'POST',
            body: JSON.stringify({ image_url: 'data:image/jpeg;base64,@@PLATE@@' }),
            bodyAsset: { marker: '@@PLATE@@', path: 'plates/one.jpg' } })
          const noAsset = frameos.httpRequest('https://api.example/upload', { method: 'POST',
            body: '@@PLATE@@', bodyAsset: { marker: '@@PLATE@@', path: 'plates/none.jpg' } })
          return { saved, parsed: JSON.parse(saved.body), missingSaved: missing.saved || null,
            missingError: missing.saveError, missingBodyLength: missing.body.length,
            outsideError: outside.saveError, sent, noAsset }
        }"""
    )
    let payload = runtime.get(owner, %*{}, context).asJson()

    check payload["saved"]["saved"]["path"].getStr() == "plates/one.jpg"
    check payload["saved"]["saved"]["bytes"].getInt() == picture.len
    check readFile(assetsDir / "plates" / "one.jpg") == picture
    # The rest of the reply, the field emptied; the quoted "result" inside
    # another string was not the field.
    check payload["parsed"]["output"][0]["result"].getStr() == ""
    check payload["parsed"]["output"][0]["revised_prompt"].getStr() == "a \"result\": \"x\""
    check payload["parsed"]["id"].getStr() == "resp_1"
    check payload["missingSaved"].kind == JNull
    check payload["missingError"].getStr() == "no such field in the reply"
    check payload["missingBodyLength"].getInt() == reply.len
    check not fileExists(assetsDir / "plates" / "two.jpg")
    check payload["outsideError"].getStr() == "could not write the asset"
    check not fileExists(assetsDir.parentDir() / "escape.jpg")

    check payload["sent"]["status"].getInt() == 200
    check parseJson(uploaded)["image_url"].getStr() == "data:image/jpeg;base64," & encode(picture)
    check payload["noAsset"]["status"].getInt() == 0
    check payload["noAsset"]["error"].getStr().contains("bodyAsset")

  test "readAsset inflates a stream inside a file and hands binary over as bytes; loadAssetImage reads pictures at a slice":
    let assetsDir = getTempDir() / "frameos-js-slices-test"
    removeDir(assetsDir)
    createDir(assetsDir)
    defer: removeDir(assetsDir)

    # A file the way a PDF is one: streams at offsets, compressed or not.
    var text = ""
    for i in 1 .. 400:
      text.add "BT /F1 " & $(i * 7919 mod 1000) & " Tf (Line " & $(i * 104729 mod 99991) & ") Tj ET\n"
    text.add "\xff\x00\x80"
    let zlibbed = compress(text, BestCompression, dfZlib)
    let deflated = compress("raw deflate", BestCompression, dfDeflate)
    let jpeg = readFile(currentSourcePath().parentDir / ".." / ".." / "tests" / "fixtures" / "progressive-480x720.jpg")
    # 2 x 2 RGB with PNG's Sub and Up filters (predictor 15): red, green / blue, white.
    let samples = "\x01\xff\x00\x00\x01\xff\x00" & "\x02\x01\x00\xff\xff\x00\xff"
    let pixels = compress(samples, BestCompression, dfZlib)
    # 4 x 1 indexed, 2 bits a pixel, a palette of four, stored as it is.
    let indexed = "\x1b" # 00 01 10 11
    var file = "%PDF-1.7\n"
    let atZlib = file.len
    file.add zlibbed & "\nendstream\n"
    let atDeflate = file.len
    file.add deflated & "\n"
    let atJpeg = file.len
    file.add jpeg & "\n"
    let atPixels = file.len
    file.add pixels & "\n"
    let atIndexed = file.len
    file.add indexed & "\n"
    let atMask = file.len
    file.add "\xff\x00\x80\xff" # 2 x 2 grey: opaque, clear / half, opaque
    let atCut = file.len
    file.add zlibbed[0 ..< zlibbed.len div 2]
    writeFile(assetsDir / "doc.pdf", file)

    let config = testConfig()
    config.assetsPath = assetsDir
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-slices".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 31.NodeId, nodeName: "jsSlices", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
                                   loopIndex: 0, loopKey: ".", nextSleep: -1)
    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "json",
      assetGrant = agRead,
      source = """export function get(app, context) {
          const bytes = frameos.readAsset("doc.pdf", { offset: """ & $atZlib & """, length: """ & $zlibbed.len & """, inflate: true, bytes: true })
          const jpeg = frameos.loadAssetImage("doc.pdf", { offset: """ & $atJpeg & """, length: """ & $jpeg.len & """, width: 48, height: 72 })
          const cut = frameos.readAsset("doc.pdf", { offset: """ & $atCut & """, length: 100000, inflate: true, text: true })
          return {
            isBytes: bytes instanceof Uint8Array,
            length: bytes.length,
            tail: [bytes[bytes.length - 3], bytes[bytes.length - 2], bytes[bytes.length - 1]],
            head: String.fromCharCode(...bytes.slice(0, 8)),
            text: frameos.readAsset("doc.pdf", { offset: """ & $atZlib & """, length: """ & $zlibbed.len & """, inflate: true, text: true }).slice(0, 5),
            raw: frameos.readAsset("doc.pdf", { offset: """ & $atDeflate & """, length: """ & $deflated.len & """, inflate: true, text: true }),
            plain: String.fromCharCode(...frameos.readAsset("doc.pdf", { offset: 0, length: 8, bytes: true })),
            cut,
            notCompressed: frameos.readAsset("doc.pdf", { offset: 0, length: 8, inflate: true }),
            jpeg: jpeg ? [jpeg.width, jpeg.height] : null,
          }
        }"""
    )
    let got = runtime.get(owner, %*{}, context).asJson()
    check got["isBytes"].getBool()
    check got["length"].getInt() == text.len
    check got["tail"] == %*[255, 0, 128]
    check got["head"].getStr() == text[0 ..< 8]
    check got["text"].getStr() == "BT /F"
    check got["raw"].getStr() == "raw deflate"
    check got["plain"].getStr() == "%PDF-1.7"
    check got["cut"].kind == JNull # a damaged stream is null
    check got["notCompressed"].kind == JNull
    check got["jpeg"] == %*[48, 72]

    proc picture(options: string): Image =
      let runtime = newJsAppRuntime(
        category = "data",
        outputType = "image",
        assetGrant = agRead,
        source = "export function get() { return frameos.loadAssetImage('doc.pdf', " & options & ") }"
      )
      runtime.get(owner, %*{}, context).asImage()

    let rgb = picture("{ offset: " & $atPixels & ", length: " & $pixels.len & ", inflate: true, width: 2, height: 2, " &
      "pixels: { width: 2, height: 2, colors: 3, bits: 8, predictor: 15 } }")
    check rgb.width == 2
    check rgb[0, 0] == rgbx(255, 0, 0, 255)
    check rgb[1, 0] == rgbx(0, 255, 0, 255)
    check rgb[0, 1] == rgbx(0, 0, 255, 255)
    check rgb[1, 1] == rgbx(255, 255, 255, 255)
    # Scaled down as it comes: one pixel, the mean of the four.
    let mean = picture("{ offset: " & $atPixels & ", length: " & $pixels.len & ", inflate: true, width: 1, height: 1, " &
      "pixels: { width: 2, height: 2, colors: 3, bits: 8, predictor: 15 } }")
    check mean[0, 0] == rgbx(127, 127, 127, 255)
    # And up: each sample a block.
    let big = picture("{ offset: " & $atPixels & ", length: " & $pixels.len & ", inflate: true, width: 4, height: 4, " &
      "pixels: { width: 2, height: 2, colors: 3, bits: 8, predictor: 15 } }")
    check big[1, 1] == rgbx(255, 0, 0, 255)
    check big[3, 3] == rgbx(255, 255, 255, 255)
    check big[0, 2] == rgbx(0, 0, 255, 255)
    # With a soft mask: over the background where it is clear.
    let masked = picture("{ offset: " & $atPixels & ", length: " & $pixels.len & ", inflate: true, width: 2, height: 2, " &
      "pixels: { width: 2, height: 2, colors: 3, bits: 8, predictor: 15 }, background: '#ffffff', " &
      "mask: { offset: " & $atMask & ", length: 4, pixels: { width: 2, height: 2, colors: 1, bits: 8 } } }")
    check masked[0, 0] == rgbx(255, 0, 0, 255)
    check masked[1, 0] == rgbx(255, 255, 255, 255)
    check masked[0, 1].b == 255 and masked[0, 1].r > 120 and masked[0, 1].r < 135
    check masked[1, 1] == rgbx(255, 255, 255, 255)
    let lookedUp = picture("{ offset: " & $atIndexed & ", length: 1, width: 4, height: 1, " &
      "pixels: { width: 4, height: 1, colors: 1, bits: 2, palette: '000000ff000000ff000000ff' } }")
    check lookedUp[0, 0] == rgbx(0, 0, 0, 255)
    check lookedUp[1, 0] == rgbx(255, 0, 0, 255)
    check lookedUp[2, 0] == rgbx(0, 255, 0, 255)
    check lookedUp[3, 0] == rgbx(0, 0, 255, 255)
    let grey = picture("{ offset: " & $atIndexed & ", length: 1, width: 4, height: 1, " &
      "pixels: { width: 4, height: 1, colors: 1, bits: 2, invert: true } }")
    check grey[0, 0] == rgbx(255, 255, 255, 255)
    check grey[3, 0] == rgbx(0, 0, 0, 255)

  test "loadAssetImage decodes into the consumer's target when the interpreter offers one":
    # A full-screen photo from the assets folder, as data/localImage draws
    # one: into the canvas itself. A picture of its own beside a 13.3"
    # panel's canvas is 3.8 MB an 8 MB ESP32 does not have.
    let assetsDir = getTempDir() / "frameos-js-asset-target-test"
    removeDir(assetsDir)
    createDir(assetsDir)
    defer: removeDir(assetsDir)
    copyFile(currentSourcePath().parentDir / ".." / ".." / "tests" / "fixtures" / "progressive-480x720.jpg",
      assetsDir / "plate.jpg")

    let config = testConfig()
    config.assetsPath = assetsDir
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-asset-target".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 31.NodeId, nodeName: "jsAssetTarget", scene: scene, frameConfig: config)
    let canvas = newImage(32, 24)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: true,
      image: canvas, loopIndex: 0, loopKey: ".", nextSleep: -1,
      decodeTargetImage: canvas, decodeTargetScalingMode: "cover", decodeTargetNodeId: 31.NodeId)
    let runtime = newJsAppRuntime(
      category = "data",
      assetGrant = agReadWrite,
      outputType = "image",
      source = """export function get(app) { return frameos.loadAssetImage('plate.jpg') }"""
    )
    let drawn = runtime.get(owner, %*{}, context).asImage()
    check drawn == canvas
    check context.decodeTargetImage.isNil
    # The photo is in it: not the blank canvas it was.
    var painted = 0
    for y in 0 ..< canvas.height:
      for x in 0 ..< canvas.width:
        if canvas[x, y].a > 0: inc painted
    check painted == canvas.width * canvas.height

    # No target offered: a picture of its own, as before.
    let plain = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
      loopIndex: 0, loopKey: ".", nextSleep: -1)
    let own = runtime.get(owner, %*{}, plain).asImage()
    check own != canvas
    check own.width == 480 and own.height == 720

  test "httpRequest hands back headers in the lines the ESP32 glue and the wasm library write":
    jsHttpRequestHook = proc(url, httpMethod, body: string,
        headers: seq[SimpleHttpHeader]): tuple[code: int, body: string] =
      (206, "partial")
    jsHttpHookHeaders = "Content-Range: bytes 0-65535/8388608\r\nETag: \"abc\"\nSet-Cookie: a=1\nset-cookie: b=2\nbroken line\n: no name\n"
    defer:
      jsHttpRequestHook = nil
      jsHttpHookHeaders = ""

    let config = testConfig()
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-http-headers".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 24.NodeId, nodeName: "jsHttpHeaders", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)
    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "json",
      source = """export function get(app) {
          const r = frameos.httpRequest('https://files.example/big.bin', { headers: { Range: 'bytes=0-65535' } })
          return { r, total: Number(r.headers['content-range'].split('/')[1]) }
        }"""
    )
    let payload = runtime.get(owner, %*{}, context).asJson()
    check payload["r"]["status"].getInt() == 206
    check payload["total"].getInt() == 8388608
    check payload["r"]["headers"] == %*{"content-range": "bytes 0-65535/8388608", "etag": "\"abc\"",
      "set-cookie": "a=1, b=2"}

  test "getSetting gives a scene the groups it was granted, of all those the frame holds":
    let config = testConfig()
    config.settings = %*{"openAI": {"apiKey": "sk-plane"}, "unsplash": {"accessKey": "u-plane"}}
    var logged: seq[string]
    let logger = testLogger(config)
    logger.log = proc(payload: JsonNode) = logged.add $payload
    proc read(grants: JsonNode): JsonNode =
      logged.setLen(0)
      let scene = FrameScene(id: "tests/js-app-grants".SceneId, frameConfig: config, state: %*{}, logger: logger,
        settingGrants: grants)
      let owner = AppRoot(nodeId: 27.NodeId, nodeName: "jsGrants", scene: scene, frameConfig: config)
      let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0,
        loopKey: ".", nextSleep: -1)
      newJsAppRuntime(category = "data", outputType = "json", source = """export function get() {
          return [frameos.getSetting("openAI", "apiKey") ?? null, frameos.getSetting("unsplash", "accessKey") ?? null]
        }""", settingsKeys = @["openAI", "unsplash"]).get(owner, %*{}, context).asJson()
    check read(nil) == %*["sk-plane", "u-plane"]
    check read(%*["unsplash"]) == %*[nil, "u-plane"]
    check logged.join("\n").contains("was not given the")
    check read(%*[]) == %*[nil, nil]
    check read(%*"openAI") == %*[nil, nil] # no list grants nothing
    # A key somebody typed at the frame is the frame's own, for any scene that asks.
    serviceKeysLoad = proc(): string {.nimcall, gcsafe, raises: [].} = """{"openAI": {"apiKey": "sk-typed"}}"""
    forgetServiceKeys()
    check read(%*[]) == %*["sk-typed", nil]
    serviceKeysLoad = nil
    forgetServiceKeys()

  test "getSetting reads one service of the owner's own keys, never all of them":
    let config = testConfig()
    config.settings = %*{"custom": {"todoist": {"token": "td-1"}, "plex": {"token": "px-1"}}}
    let logger = testLogger(config)
    proc read(grants: JsonNode): JsonNode =
      let scene = FrameScene(id: "tests/js-app-own-keys".SceneId, frameConfig: config, state: %*{}, logger: logger,
        settingGrants: grants)
      let owner = AppRoot(nodeId: 28.NodeId, nodeName: "jsOwnKeys", scene: scene, frameConfig: config)
      let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0,
        loopKey: ".", nextSleep: -1)
      newJsAppRuntime(category = "data", outputType = "json", source = """export function get() {
          return [frameos.getSetting("todoist", "token") ?? null, frameos.getSetting("plex", "token") ?? null,
            frameos.getSetting("custom") ?? null, frameos.getSetting("custom", "plex", "token") ?? null]
        }""", settingsKeys = @["todoist", "custom"]).get(owner, %*{}, context).asJson()
    check read(nil) == %*["td-1", nil, nil, nil]
    check read(%*["todoist", "custom"]) == %*["td-1", nil, nil, nil]
    check read(%*["plex"]) == %*[nil, nil, nil, nil]

  test "getSetting honors declared settings namespaces":
    let config = testConfig()
    config.settings = %*{"openAI": {"apiKey": "sk-test"}, "unsplash": {"accessKey": "u-test"}}
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-settings".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 24.NodeId, nodeName: "jsSettings", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)

    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "json",
      source = """export function get(app, context) {
          const allowed = frameos.getSetting("openAI", "apiKey")
          const namespaceObj = frameos.getSetting("openAI")
          const denied = frameos.getSetting("unsplash", "accessKey")
          const missing = frameos.getSetting("openAI", "nope")
          return {
            allowed: allowed ?? null,
            namespaceKey: (namespaceObj && namespaceObj.apiKey) || null,
            denied: denied ?? null,
            missing: missing ?? null,
          }
        }"""
      , settingsKeys = @["openAI"]
    )

    let value = runtime.get(owner, %*{}, context)
    check value.kind == fkJson
    let payload = value.asJson()
    check payload["allowed"].getStr() == "sk-test"
    check payload["namespaceKey"].getStr() == "sk-test"
    check payload["denied"].kind == JNull
    check payload["missing"].kind == JNull

  test "an empty field with a settingsKey reads as that service key":
    # docs/scene-guide.md "Service keys".
    let config = testConfig()
    config.settings = %*{"openAI": {"apiKey": "sk-plane"}, "unsplash": {"accessKey": "u-plane"}}
    var logged: seq[string]
    let logger = testLogger(config)
    logger.log = proc(payload: JsonNode) = logged.add $payload
    let scene = FrameScene(id: "tests/js-app-settings-key".SceneId, frameConfig: config, state: %*{"own": "typed"},
      logger: logger, settingsFields: @[("token", "openAI.apiKey"), ("own", "openAI.apiKey")])
    let sources = %*{
      "config.json": $(%*{"name": "Keyed", "category": "data", "settings": ["openAI"],
        "output": [{"name": "value", "type": "json"}],
        "fields": [
          {"name": "apiKey", "type": "string", "secret": true, "value": "", "settingsKey": "openAI.apiKey"},
          {"name": "noDefault", "type": "string", "settingsKey": "openAI.apiKey"},
          {"name": "mine", "type": "string", "settingsKey": "openAI.apiKey"},
          {"name": "missing", "type": "string", "value": "", "settingsKey": "openAI.nope"},
          {"name": "group", "type": "string", "value": "", "settingsKey": "openAI"},
          {"name": "undeclared", "type": "string", "value": "", "settingsKey": "unsplash.accessKey"}]}),
      "app.ts": "export function get(app) { return { config: { ...app.config }, state: { ...app.state } } }"}
    let app = DynamicJsApp(initDynamicJsApp("keyed", DiagramNode(id: 26.NodeId, nodeType: "app",
      data: %*{"config": {"mine": "sk-mine"}}), scene, sources))
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0,
      loopKey: ".", nextSleep: -1)
    check app.runtime.get(app, app.configJson, context).asJson() == %*{
      "config": {"apiKey": "sk-plane", "noDefault": "sk-plane", "mine": "sk-mine", "missing": "", "group": "",
        "undeclared": ""},
      "state": {"token": "sk-plane", "own": "typed"}}
    # Refused and said so; and the key itself is in no state, config or log line.
    check logged.join("\n").contains("\\\"unsplash\\\" is not declared")
    check not (logged.join("\n") & $scene.state & $app.configJson).contains("sk-plane")
    # A new key is there at the next render, with no view made again for it.
    config.settings = %*{"openAI": {"apiKey": "sk-new"}}
    let next = app.runtime.get(app, app.configJson, context).asJson()
    check next["config"]["apiKey"].getStr() == "sk-new"
    check next["state"]["token"].getStr() == "sk-new"

  test "getSetting answers a key typed on the frame over the one a plane sent":
    # docs/scene-settings.md "Service keys": field by field, and only in a
    # namespace the app declares.
    serviceKeysLoad = proc (): string {.nimcall, gcsafe, raises: [].} =
      """{"openAI": {"apiKey": "sk-typed"}, "unsplash": {"accessKey": "u-typed"}}"""
    forgetServiceKeys()
    defer:
      serviceKeysLoad = nil
      forgetServiceKeys()
    let config = testConfig()
    config.settings = %*{"openAI": {"apiKey": "sk-plane", "organization": "org-plane"}}
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-typed-keys".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 25.NodeId, nodeName: "jsTypedKeys", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)
    let runtime = newJsAppRuntime(
      category = "data",
      outputType = "json",
      source = """export function get(app, context) {
          const group = frameos.getSetting("openAI")
          return {
            key: frameos.getSetting("openAI", "apiKey") ?? null,
            organization: group.organization ?? null,
            groupKey: group.apiKey ?? null,
            denied: frameos.getSetting("unsplash", "accessKey") ?? null,
          }
        }"""
      , settingsKeys = @["openAI"]
    )
    let payload = runtime.get(owner, %*{}, context).asJson()
    check payload["key"].getStr() == "sk-typed"
    check payload["groupKey"].getStr() == "sk-typed"
    check payload["organization"].getStr() == "org-plane"
    check payload["denied"].kind == JNull
    check config.settings["openAI"]["apiKey"].getStr() == "sk-plane"

  test "releases overwritten dynamic field image refs":
    let config = testConfig()
    let logger = testLogger(config)
    let scene = FrameScene(id: "tests/js-app-field-refs".SceneId, frameConfig: config, state: %*{}, logger: logger)
    let runtime = newJsAppRuntime(category = "data", outputType = "image", source = "export const get = () => null")
    let app = DynamicJsApp(
      nodeId: 10.NodeId,
      nodeName: "jsFieldRefs",
      scene: scene,
      frameConfig: config,
      configJson: %*{},
      runtime: runtime
    )

    setDynamicJsAppField(app, "inputImage", VImage(newImage(4, 3)))
    check runtime.images.len == 1
    let firstId = app.configJson["inputImage"]["id"].getInt()
    check runtime.images.hasKey(firstId)

    setDynamicJsAppField(app, "inputImage", VImage(newImage(5, 3)))
    check runtime.images.len == 1
    check not runtime.images.hasKey(firstId)
    let secondId = app.configJson["inputImage"]["id"].getInt()
    check secondId != firstId
    check runtime.images.hasKey(secondId)

    setDynamicJsAppField(app, "inputImage", VString("not an image"))
    check runtime.images.len == 0

suite "js app source handling":
  # These pin the three things that make an app cheap to load on a frame:
  # JSX runs only where TypeScript says it may, the module form goes to
  # QuickJS untouched, and the line map is built only if an error needs it.

  test "picks the source file name, which decides whether JSX runs":
    check jsAppSourceNameFromSources(%*{"app.ts": "x"}) == "app.ts"
    check jsAppSourceNameFromSources(%*{"app.tsx": "x"}) == "app.tsx"
    check jsAppSourceNameFromSources(%*{"config.json": "{}"}) == ""

  test "a .tsx source renders JSX":
    let config = testConfig()
    let scene = FrameScene(id: "tests/js-jsx".SceneId, frameConfig: config, state: %*{},
                           logger: testLogger(config))
    let owner = AppRoot(nodeId: 1.NodeId, nodeName: "jsx", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{},
                                   hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)
    let runtime = newJsAppRuntime(
      category = "data", outputType = "image",
      source = """export const get = () => <image width={4} height={2} color="#112233" />""",
      sourceName = "app.tsx")
    let value = runtime.get(owner, %*{}, context)
    check value.kind == fkImage
    check value.asImage().width == 4

  test "JSX in a .ts source still works":
    # TypeScript would reject this, but apps written before the extension
    # mattered must keep working; quicktsFlagsFor gives every non-.js source
    # both passes, so there is no retry to get wrong.
    let config = testConfig()
    let scene = FrameScene(id: "tests/js-legacy".SceneId, frameConfig: config, state: %*{},
                           logger: testLogger(config))
    let owner = AppRoot(nodeId: 2.NodeId, nodeName: "legacy", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{},
                                   hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)
    let runtime = newJsAppRuntime(
      category = "data", outputType = "image",
      source = """export const get = () => <image width={5} height={2} color="#445566" />""",
      sourceName = "app.ts")
    let value = runtime.get(owner, %*{}, context)
    check value.kind == fkImage
    check value.asImage().width == 5

  test "a runtime error names the original source line":
    # There is no generated code any more: QuickJS parses the TypeScript, so
    # the interface below costs nothing and the stack names the line the
    # author wrote (7), with no map involved.
    let config = testConfig()
    var logged: seq[JsonNode] = @[]
    var logger = Logger(frameConfig: config, enabled: true)
    logger.log = proc(payload: JsonNode) = logged.add(payload)
    logger.enable = proc() = logger.enabled = true
    logger.disable = proc() = logger.enabled = false
    let scene = FrameScene(id: "tests/js-err".SceneId, frameConfig: config, state: %*{},
                           logger: logger)
    let owner = AppRoot(nodeId: 3.NodeId, nodeName: "err", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{},
                                   hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)
    let runtime = newJsAppRuntime(
      category = "data", outputType = "text",
      source = """interface Removed {
  a: number
  b: string
  c: boolean
}
const helper = () => {
  return missingGlobal()
}
export const get = () => helper()""",
      sourceName = "app.ts")
    expect(JsAppError):
      discard runtime.get(owner, %*{}, context)
    var stack = ""
    for entry in logged:
      if entry{"stack"}.getStr().len > 0:
        stack = entry{"stack"}.getStr()
    check logged.len > 0
    check stack.len > 0
    # helper's body is line 7 of the source
    check ":7:" in stack

  test "export default still resolves through the module namespace":
    # __frameosExports() prefers `.default`; with real ES modules that is a
    # property of the namespace rather than something the imports transform
    # assembled.
    let config = testConfig()
    let scene = FrameScene(id: "tests/js-default".SceneId, frameConfig: config, state: %*{},
                           logger: testLogger(config))
    let owner = AppRoot(nodeId: 4.NodeId, nodeName: "def", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{},
                                   hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)
    let runtime = newJsAppRuntime(
      category = "data", outputType = "text",
      source = """export default { get: (app, context) => `default:${context.event}` }""",
      sourceName = "app.ts")
    let value = runtime.get(owner, %*{}, context)
    check value.kind == fkString
    check value.asString() == "default:render"

suite "js app imports":
  # An app is a set of files, not one: `import` pulls in the app's own .ts,
  # .tsx, .js, .jsx, and .json files through a QuickJS module loader that
  # knows only the sources map. Nothing else is importable on a frame.

  proc importScene(id: string): (FrameScene, AppRoot, ExecutionContext) =
    let config = testConfig()
    let scene = FrameScene(id: id.SceneId, frameConfig: config, state: %*{},
                           logger: testLogger(config))
    let owner = AppRoot(nodeId: 5.NodeId, nodeName: "imports", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{},
                                   hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)
    (scene, owner, context)

  proc loadFailure(runtime: JsAppRuntime, owner: AppRoot, context: ExecutionContext): string =
    try:
      discard runtime.get(owner, %*{}, context)
      ""
    except JSException as error:
      error.msg

  test "joins specifiers the way QuickJS does":
    check joinModulePath("app.ts", "./util") == "util"
    check joinModulePath("app.ts", "./lib/sum.ts") == "lib/sum.ts"
    check joinModulePath("lib/sum.ts", "./numbers") == "lib/numbers"
    check joinModulePath("lib/sum.ts", "../scale.js") == "scale.js"
    check joinModulePath("lib/deep/x.ts", "../../y") == "y"
    check joinModulePath("app.ts", "../outside") == "../outside"
    check joinModulePath("app.ts", "dayjs") == "dayjs"
    check joinModulePath("app.ts", "data.json") == "data.json"

  test "resolves specifiers against the app's files":
    let files = %*{"app.ts": "", "util.ts": "", "icon.tsx": "", "data.json": "",
                   "lib/a.ts": "", "lib/b.js": "", "plain.js": ""}
    check resolveAppModule(files, "util") == "util.ts"
    check resolveAppModule(files, "util.ts") == "util.ts"
    check resolveAppModule(files, "util.js") == "util.ts"      # TS spelling
    check resolveAppModule(files, "icon") == "icon.tsx"
    check resolveAppModule(files, "icon.jsx") == "icon.tsx"
    check resolveAppModule(files, "data.json") == "data.json"
    check resolveAppModule(files, "data") == "data.json"
    check resolveAppModule(files, "lib/a") == "lib/a.ts"
    check resolveAppModule(files, "lib/b") == "lib/b.js"
    check resolveAppModule(files, "plain") == "plain.js"
    check resolveAppModule(files, "missing") == ""
    check resolveAppModule(files, "react") == ""
    check resolveAppModule(files, "") == ""
    check resolveAppModule(nil, "util") == ""

  test "imports named, default, JSX and JSON exports from sibling files":
    let (_, owner, context) = importScene("tests/js-imports")
    let sources = %*{
      "app.ts": """
        import { label, type Labelled } from './util'
        import greet from './greet'
        import { icon } from './icon'
        import data from './data.json'
        export const get = (app: FrameOSApp, context: FrameOSContext): string => {
          const item: Labelled = { name: data.name }
          const image = icon(3)
          return `${label(item)}|${greet(data.greeting)}|${image.props.width}|${data.sizes.length}`
        }
      """,
      "util.ts": """
        export interface Labelled { name: string }
        export const label = (item: Labelled): string => `<${item.name}>`
      """,
      "greet.ts": """
        export default function greet(word: string): string { return word.toUpperCase() }
      """,
      "icon.tsx": """
        export const icon = (width: number) => <image width={width} height={2} color="#000000" />
      """,
      "data.json": """{"name": "frame", "greeting": "hi", "sizes": [1, 2, 3]}""",
      "config.json": """{"name": "imports", "category": "data"}""",
    }
    let runtime = newJsAppRuntime(
      category = "data", outputType = "text", source = sources["app.ts"].getStr(),
      sourceName = "app.ts", sources = sources)
    let value = runtime.get(owner, %*{}, context)
    check value.kind == fkString
    check value.asString() == "<frame>|HI|3|3"

  test "imports chain through folders, and ../ climbs back out":
    let (_, owner, context) = importScene("tests/js-imports-nested")
    let sources = %*{
      "app.ts": """
        import { total } from './lib/sum'
        export const get = () => String(total())
      """,
      "lib/sum.ts": """
        import { numbers } from './numbers'
        import { scale } from '../scale.js'
        export const total = () => numbers.reduce((a, b) => a + b, 0) * scale
      """,
      "lib/numbers.ts": "export const numbers = [1, 2, 3]",
      "scale.ts": "export const scale = 10",
    }
    let runtime = newJsAppRuntime(
      category = "data", outputType = "text", source = sources["app.ts"].getStr(),
      sourceName = "app.ts", sources = sources)
    check runtime.get(owner, %*{}, context).asString() == "60"

  test "a module is evaluated once, however many files import it":
    let (_, owner, context) = importScene("tests/js-imports-once")
    let sources = %*{
      "app.ts": """
        import { counter } from './counter'
        import { fromA } from './a'
        import { fromB } from './b'
        export const get = () => `${fromA()},${fromB()},${counter.evaluations}`
      """,
      "counter.ts": """
        export const counter = { evaluations: 0, ticks: 0 }
        counter.evaluations += 1
      """,
      "a.ts": "import { counter } from './counter'\nexport const fromA = () => ++counter.ticks",
      "b.ts": "import { counter } from './counter'\nexport const fromB = () => ++counter.ticks",
    }
    let runtime = newJsAppRuntime(
      category = "data", outputType = "text", source = sources["app.ts"].getStr(),
      sourceName = "app.ts", sources = sources)
    check runtime.get(owner, %*{}, context).asString() == "1,2,1"

  test "a helper may import the main module back":
    let (_, owner, context) = importScene("tests/js-imports-cycle")
    let sources = %*{
      "app.ts": """
        import { describe } from './helper'
        export const NAME = 'main'
        export const get = () => describe()
      """,
      "helper.ts": """
        import { NAME } from './app'
        export const describe = () => `helper of ${NAME}`
      """,
    }
    let runtime = newJsAppRuntime(
      category = "data", outputType = "text", source = sources["app.ts"].getStr(),
      sourceName = "app.ts", sources = sources)
    check runtime.get(owner, %*{}, context).asString() == "helper of main"

  test "a bare specifier fails with a message that says why":
    let (_, owner, context) = importScene("tests/js-imports-bare")
    let sources = %*{
      "app.ts": """
        import dayjs from 'dayjs'
        export const get = () => dayjs()
      """,
    }
    let runtime = newJsAppRuntime(
      category = "data", outputType = "text", source = sources["app.ts"].getStr(),
      sourceName = "app.ts", sources = sources)
    let failure = loadFailure(runtime, owner, context)
    check "Cannot import 'dayjs'" in failure
    check "npm packages are not available" in failure

  test "a missing file fails by name":
    let (_, owner, context) = importScene("tests/js-imports-missing")
    let sources = %*{
      "app.ts": """
        import { x } from './helpers/missing'
        export const get = () => x
      """,
    }
    let runtime = newJsAppRuntime(
      category = "data", outputType = "text", source = sources["app.ts"].getStr(),
      sourceName = "app.ts", sources = sources)
    check "Cannot import 'helpers/missing'" in loadFailure(runtime, owner, context)

  test "invalid JSON fails naming the file":
    let (_, owner, context) = importScene("tests/js-imports-badjson")
    let sources = %*{
      "app.ts": """
        import data from './data.json'
        export const get = () => data.x
      """,
      "data.json": "{\"x\": 1,}",
    }
    let runtime = newJsAppRuntime(
      category = "data", outputType = "text", source = sources["app.ts"].getStr(),
      sourceName = "app.ts", sources = sources)
    check "data.json" in loadFailure(runtime, owner, context)

  test "a syntax error in an imported file names that file and line":
    let (_, owner, context) = importScene("tests/js-imports-syntax")
    let sources = %*{
      "app.ts": """
        import { broken } from './broken'
        export const get = () => broken()
      """,
      "broken.ts": "export const broken = () => {\n  return 1 +\n}\n",
    }
    let runtime = newJsAppRuntime(
      category = "data", outputType = "text", source = sources["app.ts"].getStr(),
      sourceName = "app.ts", sources = sources)
    let failure = loadFailure(runtime, owner, context)
    check "broken.ts" in failure

  test "a runtime error inside an imported file maps to that file's source line":
    # The helper's `throw` sits on line 5 of util.ts as written; the interface
    # above it is erased, so the generated code has it earlier. The message
    # must still say util.ts:5.
    let config = testConfig()
    var logged: seq[JsonNode] = @[]
    var logger = testLogger(config)
    logger.log = proc(payload: JsonNode) =
      logged.add(payload)
    let scene = FrameScene(id: "tests/js-imports-runtime-error".SceneId, frameConfig: config,
                           state: %*{}, logger: logger)
    let owner = AppRoot(nodeId: 6.NodeId, nodeName: "importErr", scene: scene, frameConfig: config)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{},
                                   hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)
    let sources = %*{
      "app.ts": "import { explode } from './util'\nexport const get = () => explode()\n",
      "util.ts": "export interface Unused {\n  a: number\n}\nexport function explode(): string {\n  throw new Error(\"imported boom\")\n}\n",
    }
    let runtime = newJsAppRuntime(
      category = "data", outputType = "text", source = sources["app.ts"].getStr(),
      sourceName = "app.ts", sources = sources)
    expect(JsAppError):
      discard runtime.get(owner, %*{}, context)
    var stack = ""
    for entry in logged:
      if "jsApp:error" in entry{"event"}.getStr():
        stack = entry{"stack"}.getStr()
    check "util.ts:5:" in stack
    check "app.ts:2:" in stack

  test "a scene node's sources map feeds the loader":
    let config = testConfig()
    let scene = FrameScene(id: "tests/js-imports-node".SceneId, frameConfig: config, state: %*{},
                           logger: testLogger(config))
    let node = DiagramNode(id: 9.NodeId, data: %*{"name": "withHelper"})
    let sources = %*{
      "config.json": """{"name": "withHelper", "category": "data", "output": [{"name": "text", "type": "string"}]}""",
      "app.ts": "import { text } from './helper'\nexport const get = () => text",
      "helper.ts": "export const text = 'from helper'",
    }
    let app = initDynamicJsApp("withHelper", node, scene, sources)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{},
                                   hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)
    let value = app.getDynamicJsApp(context)
    check value.kind == fkString
    check value.asString() == "from helper"
