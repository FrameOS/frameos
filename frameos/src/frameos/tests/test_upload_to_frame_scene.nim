## The Upload to frame sample (repo/scenes/samples/Upload to frame) against a
## relay played by jsHttpRequestHook, as cloud/apps/upload answers
## (docs/upload-to-frame.md): a code and a QR code from a new session, files
## taken a range at a time into the folder the scene names, each settled with
## the name it got, a refused kind settled with its reason, a forgotten
## session replaced by a new code, and a folder picked on the screen.
## FRAMEOS_UPLOAD_SHOTS=<dir> writes each picture there.

import std/[json, os, strutils, tables, times, unittest]
import pixie
import ../interpreter
import ../scene_rhythm
import ../types
import ../utils/http_client
import ../utils/memory
import ../js_runtime/app_runtime
import ./repo_scenes

const
  Samples = currentSourcePath().parentDir() / ".." / ".." / ".." / ".." / "repo" / "scenes" / "samples"
  Service = "https://upload.frameos.net"
  Id = "upload-to-frame"

type Relay = object
  sessions: int           ## sessions opened
  session: string         ## the live session's id, "" when the relay forgot it
  facts: seq[JsonNode]    ## what the frame said of itself, each open and poll
  files: OrderedTable[string, (string, string)] ## id -> (name, bytes), not settled yet
  ranges: seq[string]
  settled: seq[(string, JsonNode)]
  closed: int
  token: string
  phones: int

var relay: Relay

proc reset() =
  relay = Relay(files: initOrderedTable[string, (string, string)]())

proc authorized(headers: seq[SimpleHttpHeader]): bool =
  for (name, value) in headers:
    if name.toLowerAscii() == "authorization" and value == "Bearer " & relay.token:
      return true

proc serve(url, httpMethod, body: string, headers: seq[SimpleHttpHeader]): tuple[code: int, body: string] =
  if not url.startsWith(Service & "/api/frame/sessions"):
    return (404, "")
  let rest = url[(Service & "/api/frame/sessions").len .. ^1]
  if rest == "" and httpMethod == "POST":
    inc relay.sessions
    relay.session = "s" & $relay.sessions
    relay.token = "token-of-session-" & $relay.sessions
    relay.facts.add parseJson(body)
    let code = if relay.sessions == 1: "K7Q4MX" else: "B8N2WP"
    return (201, $(%*{"id": relay.session, "token": relay.token, "code": code,
      "url": Service & "/" & code, "site": "upload.frameos.net", "expiresAt": 4102444800000'i64,
      "maxBytes": parseJson(body){"maxBytes"}.getInt(), "next": 10}))
  let parts = rest.strip(chars = {'/'}).split('/')
  if parts[0] != relay.session or not authorized(headers):
    return (404, $(%*{"error": "no_session"}))
  if parts.len == 1 and httpMethod == "POST":
    relay.facts.add parseJson(body)
    var files = newJArray()
    for id, (name, bytes) in relay.files:
      files.add %*{"id": id, "name": name, "size": bytes.len, "type": "application/octet-stream"}
    return (200, $(%*{"files": files, "phones": relay.phones, "uploading": false, "next": 2}))
  if parts.len == 1 and httpMethod == "DELETE":
    inc relay.closed
    relay.session = ""
    return (204, "")
  if parts.len >= 3 and parts[1] == "files" and relay.files.hasKey(parts[2]):
    let (_, bytes) = relay.files[parts[2]]
    if parts.len == 4 and parts[3] == "done" and httpMethod == "POST":
      relay.settled.add (parts[2], parseJson(body))
      relay.files.del(parts[2])
      return (200, $(%*{"state": "saved"}))
    if parts.len == 3 and httpMethod == "GET":
      for (name, value) in headers:
        if name.toLowerAscii() == "range":
          relay.ranges.add value
          let span = value["bytes=".len .. ^1].split('-')
          return (206, bytes[parseInt(span[0]) .. min(parseInt(span[1]), bytes.len - 1)])
      return (200, bytes)
  (404, $(%*{"error": "no_file"}))

## A json field as the scene left it: an object, or its text.
proc field(scene: FrameScene, name: string): JsonNode =
  let value = scene.state{name}
  if value != nil and value.kind == JString and value.getStr().len > 0: parseJson(value.getStr())
  elif value == nil: newJNull()
  else: value

proc randomBytes(n: int, seed: int): string =
  result = newString(n)
  var x = uint32(seed) * 2654435761'u32 + 12345'u32
  for i in 0 ..< n:
    x = x xor (x shl 13)
    x = x xor (x shr 17)
    x = x xor (x shl 5)
    result[i] = char(x and 0xff)

let assets = getTempDir() / "frameos-upload-scene-" & $epochTime().int

suite "the Upload to frame scene":
  setup:
    rhythmClockOverride = 1000.0
    rhythmCanvasGeneration = proc(canvas: Image): int64 {.nimcall, raises: [].} = 0
    removeDir(assets)
    createDir(assets / "Photos" / "2024")
    createDir(assets / "Books")
    reset()
    jsHttpRequestHook = serve
    setSimulatedEmbedded(true) # 64 KB a range, as on an ESP32

  teardown:
    jsHttpRequestHook = nil
    setSimulatedEmbedded(false)

  var problems: seq[string]
  var logger = Logger(frameConfig: nil, enabled: true)
  logger.log = proc(payload: JsonNode) =
    if payload{"event"}.getStr().contains("error") or payload{"level"}.getStr() == "error":
      problems.add($payload)
  logger.enable = proc() = logger.enabled = true
  logger.disable = proc() = logger.enabled = false

  proc frame(width, height: int): FrameConfig =
    FrameConfig(name: "upload", mode: "rpios", device: "framebuffer", width: width, height: height, rotate: 0,
      scalingMode: "cover", debug: false, settings: %*{}, renderScale: 1.0, saveAssets: %*false,
      assetsPath: assets)

  var shot = 0
  proc draw(scene: FrameScene, config: FrameConfig, name: string): Image =
    result = newImage(config.width, config.height)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, image: result,
      hasImage: true, loopIndex: 0, loopKey: ".", nextSleep: -1)
    result = render(scene, context)
    inc shot
    let dir = getEnv("FRAMEOS_UPLOAD_SHOTS")
    if dir.len > 0:
      createDir(dir)
      result.writeFile(dir / ($shot & "-" & name & ".png"))
    rhythmClockOverride += 1.0

  proc send(scene: FrameScene, event: string, payload: JsonNode) =
    runEvent(scene, ExecutionContext(scene: scene, event: event, payload: payload, loopIndex: 0,
      loopKey: ".", nextSleep: -1))

  proc tap(scene: FrameScene, x, y: int) =
    scene.send("tap", %*{"x": x, "y": y, "pointerId": 0, "pointerType": "touch"})

  proc load(config: FrameConfig, state = %*{"service": Service}): FrameScene =
    setUploadedInterpretedScenes(parseInterpretedScenes($(%*[repoScenes(Samples / "Upload to frame" /
      "scenes.json")[0]])))
    resetInterpretedScenes()
    logger.frameConfig = config
    init(Id.SceneId, config, logger, state)

  ## Draws until the relay has nothing left to hand over, as the frame's
  ## renders follow one another while a file comes in.
  proc settleAll(scene: FrameScene, config: FrameConfig) =
    for i in 0 ..< 60:
      if relay.files.len == 0: return
      sleep(450) # past the scene's gap between two questions
      discard draw(scene, config, "taking")

  proc dark(image: Image, x0, y0, x1, y1: int): int =
    for y in y0 ..< y1:
      for x in x0 ..< x1:
        let c = image[x, y]
        if c.r.int + c.g.int + c.b.int < 150: inc result

  test "is the sample, one app that may write the assets":
    let scene = repoScenes(Samples / "Upload to frame" / "scenes.json")[0]
    check scene["id"].getStr() == Id
    check scene["app"].getStr() == "uploadToFrame"
    let config = parseJson(scene["apps"]["uploadToFrame"]["sources"]["config.json"].getStr())
    check config["permissions"] == %*["assets", "assets-write"]

  test "asks the relay for a code with what it is, and shows the code and its QR code":
    problems = @[]
    let config = frame(800, 480)
    let scene = load(config)
    let image = draw(scene, config, "code")
    check relay.sessions == 1
    check relay.facts[0]["folder"].getStr() == "Uploads"
    check relay.facts[0]["maxBytes"].getInt() == 25 * 1024 * 1024
    check relay.facts[0]["accept"].kind == JNull
    check relay.facts[0]["width"].getInt() == 800
    check scene.field("session"){"code"}.getStr() == "K7Q4MX"
    # The QR code is on the left half, in black modules on white.
    check image.dark(0, 0, 400, 480) > 20000
    check problems.len == 0
    if problems.len > 0: echo problems
    # It asked what came in at once, and the next render asks again.
    check relay.facts.len == 2
    sleep(450)
    discard draw(scene, config, "polled")
    check relay.sessions == 1
    check relay.facts.len == 3

  test "takes a file a range at a time into its folder, and says what it was saved as":
    problems = @[]
    let config = frame(800, 480)
    let scene = load(config)
    discard draw(scene, config, "code")
    let photo = randomBytes(200_000, 1)
    relay.files["f1"] = ("Été à la plage.JPG", photo)
    relay.phones = 1
    scene.settleAll(config)
    check relay.files.len == 0
    check relay.ranges == @["bytes=0-65535", "bytes=65536-131071", "bytes=131072-196607", "bytes=196608-199999"]
    check relay.settled.len == 1
    check relay.settled[0][1] == %*{"savedAs": "Ete a la plage.JPG"}
    check readFile(assets / "Uploads" / "Ete a la plage.JPG") == photo
    discard draw(scene, config, "saved")
    check scene.field("inbox")["recent"][0]["s"].getStr() == "saved"
    check problems.len == 0
    if problems.len > 0: echo problems

  test "keeps a file already there and numbers the new one, or replaces it when told to":
    let config = frame(800, 480)
    createDir(assets / "Uploads")
    writeFile(assets / "Uploads" / "notes.txt", "old")
    var scene = load(config)
    discard draw(scene, config, "code")
    relay.files["f1"] = ("notes.txt", "new notes")
    scene.settleAll(config)
    check readFile(assets / "Uploads" / "notes.txt") == "old"
    check readFile(assets / "Uploads" / "notes (2).txt") == "new notes"
    check relay.settled[^1][1] == %*{"savedAs": "notes (2).txt"}

    reset()
    scene = load(config, %*{"service": Service, "existing": "overwrite"})
    discard draw(scene, config, "code")
    relay.files["f2"] = ("notes.txt", "newer")
    scene.settleAll(config)
    check readFile(assets / "Uploads" / "notes.txt") == "newer"

  test "refuses a kind it does not take, with its reason, and writes nothing":
    let config = frame(800, 480)
    let scene = load(config, %*{"service": Service, "kinds": "pictures", "folder": "Photos"})
    discard draw(scene, config, "code")
    check relay.facts[0]["accept"][0].getStr() == "jpg"
    check relay.facts[0]["folder"].getStr() == "Photos"
    relay.files["f1"] = ("setup.exe", "MZ")
    relay.files["f2"] = ("cat.png", "not really a png")
    scene.settleAll(config)
    check relay.settled.len == 2
    check relay.settled[0][1]{"error"}.getStr().startsWith("This frame takes .jpg")
    check not fileExists(assets / "Photos" / "setup.exe")
    check readFile(assets / "Photos" / "cat.png") == "not really a png"

  test "a session the relay forgot is a new code":
    let config = frame(800, 480)
    let scene = load(config)
    discard draw(scene, config, "code")
    relay.session = "" # the relay restarted
    sleep(450)
    discard draw(scene, config, "forgotten")
    discard draw(scene, config, "new code")
    check relay.sessions == 2
    check scene.field("session"){"code"}.getStr() == "B8N2WP"

  test "picks the folder on the screen":
    problems = @[]
    let config = frame(800, 480)
    let scene = load(config, %*{"service": Service, "folder": ""})
    let main = draw(scene, config, "main")
    # Change sits at the right end of the folder's row: find it down the right edge.
    var picking = false
    for y in countup(150, 440, 8):
      scene.tap(745, y)
      let image = draw(scene, config, "tap")
      # The picker has no QR code where the main view has one.
      if main.dark(50, 100, 350, 380) > 20000 and image.dark(50, 100, 350, 380) < 1000:
        picking = true
        break
    check picking
    check relay.sessions == 1 # no New code on the way
    # The folders of the assets, in order: Books, Photos. Open Photos.
    scene.tap(200, 20 + 46 + 12 + 52 + 8 + 26)
    discard draw(scene, config, "photos")
    # Use this folder, the last button of the bottom row.
    scene.tap(720, 480 - 20 - 23)
    discard draw(scene, config, "picked")
    check scene.state{"folder"}.getStr() == "Photos"
    sleep(450)
    discard draw(scene, config, "polled")
    check relay.facts[^1]["folder"].getStr() == "Photos"
    check problems.len == 0
    if problems.len > 0: echo problems

  test "without a network, says so and asks again later":
    problems = @[]
    jsHttpRequestHook = proc(url, httpMethod, body: string, headers: seq[SimpleHttpHeader]): tuple[code: int, body: string] =
      raise newException(IOError, "offline")
    let config = frame(800, 480)
    let scene = load(config)
    let image = draw(scene, config, "offline")
    check image.width == 800
    check scene.field("session").kind == JNull or scene.field("session"){"code"}.getStr() == ""
    # The runtime logs the request that failed; the scene adds nothing to it.
    for problem in problems:
      check "httpRequest failed: offline" in problem

  test "with nowhere to save, says so and gives no code, until there is":
    # A board with a card slot and no card in: its assets folder is not there
    # and cannot be made (here: its parent is a file).
    let blocker = assets & "-slot"
    writeFile(blocker, "")
    storageInternalPath = assets
    defer:
      storageInternalPath = ""
      removeFile(blocker)
    for (w, h) in [(480, 800), (800, 480), (240, 240)]:
      reset()
      let config = frame(w, h)
      config.assetsPath = blocker / "assets"
      let scene = load(config, %*{"service": Service, "contrast": if h == 800: "high" else: "auto"})
      let image = draw(scene, config, "no card " & $w & "x" & $h)
      check relay.sessions == 0
      check image.dark(0, 0, w, h) > 200
      # The card is in: Check again finds it, and there is a code.
      config.assetsPath = assets
      sleep(450)
      discard draw(scene, config, "waiting")
      check relay.sessions == 0
      for y in countup(h div 2, h - 4, 8):
        scene.tap(w div 2, y)
      discard draw(scene, config, "card in")
      check relay.sessions == 1
      check not fileExists(assets / ".upload-check")

  test "a code from before stops working when the card is gone":
    let config = frame(480, 800)
    let scene = load(config)
    discard draw(scene, config, "code")
    check relay.sessions == 1
    let session = scene.state{"session"}.copy()
    let blocker = assets & "-slot"
    writeFile(blocker, "")
    defer: removeFile(blocker)
    config.assetsPath = blocker / "assets"
    let again = load(config, %*{"service": Service, "session": session})
    discard draw(again, config, "gone")
    check relay.closed == 1
    check relay.sessions == 1

  test "in high contrast for a panel of inks":
    let config = frame(800, 480)
    let scene = load(config, %*{"service": Service, "contrast": "high", "frameName": "the kitchen frame"})
    discard draw(scene, config, "code")
    relay.files["f1"] = ("Holiday.jpg", randomBytes(90_000, 2))
    relay.phones = 1
    scene.settleAll(config)
    let image = draw(scene, config, "high")
    var colored = 0
    for color in image:
      if abs(color.r.int - color.g.int) > 30 or abs(color.g.int - color.b.int) > 30: inc colored
    check colored == 0

  test "fits a tall screen and a small round one":
    for (w, h) in [(480, 800), (466, 466), (240, 240)]:
      reset()
      let config = frame(w, h)
      let scene = load(config)
      let image = draw(scene, config, $w & "x" & $h)
      check image.width == w
      check scene.field("session"){"code"}.getStr() == "K7Q4MX"
      check image.dark(0, 0, w, h) > 2000

removeDir(assets)
