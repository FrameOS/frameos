## Chromium Screenshot is one app on `frameos.linux` (docs/linux-door.md):
## Chromium run headless with its own `--screenshot`, the picture read back,
## the folder it was written in removed. What the built-in Chromium
## screenshot app held, the app holds: http and https alone, the memory
## check and its words, a session kept when asked, no sandbox only as root
## (the door is open to root only once the owner accepted it at the panel).
##
## Through the interpreter, with the programs of the test's own: PATH is a
## folder holding a fake browser (it writes a red picture where it is told)
## and the few tools the app runs, so a browser on the machine is never found.

import std/[json, os, strutils, tables, unittest]
import pixie
import ../interpreter
import ../types
import ../linux_door
import ../cloud/scene_guard
import ./repo_scenes

const Sample = "../repo/scenes/samples/Chromium Screenshot/scenes.json"

let
  base = getTempDir() / "frameos-test-screenshot-" & $getCurrentProcessId()
  bin = base / "bin"
  askedFile = base / "asked"
  picture = base / "page.png"
  pathBefore = getEnv("PATH")
  homeBefore = getEnv("HOME")
  # The real tools the app runs besides the fake ones, found before PATH is
  # the test's (never followed: coreutils is told what to be by its name).
  realTools = block:
    var found: seq[(string, string)]
    for tool in ["mktemp", "rm", "printenv", "mkdir", "test"]:
      found.add (tool, findExe(tool, followSymlinks = false))
    found
  realCp = findExe("cp", followSymlinks = false)

var
  logged: seq[string]
  asRoot = false
  denyOn = false
  installs: seq[seq[string]]

linuxDoorOpenInTests = true
linuxDoorDenyHook = proc (): bool {.nimcall, gcsafe.} =
  {.cast(gcsafe).}: denyOn
linuxDoorRootHook = proc (): bool {.nimcall, gcsafe.} =
  {.cast(gcsafe).}: asRoot
linuxDoorRootAcceptedHook = proc (): bool {.nimcall, gcsafe.} = true
linuxDoorInstallHook = proc (packages: seq[string], timeoutMs: int): JsonNode {.nimcall, gcsafe.} =
  {.cast(gcsafe).}:
    installs.add packages
    %*{"ok": false, "code": 100, "output": "", "error": "E: Unable to locate package " & packages.join(" ")}

proc logger(config: FrameConfig): Logger =
  var logger = Logger(frameConfig: config, enabled: true)
  logger.log = proc(payload: JsonNode) = logged.add $payload
  logger.enable = proc() = logger.enabled = true
  logger.disable = proc() = logger.enabled = false
  logger

proc script(name, body: string) =
  let path = bin / name
  writeFile(path, "#!/bin/sh\n" & body)
  setFilePermissions(path, {fpUserRead, fpUserWrite, fpUserExec})

proc tools(browser = true, memoryKb = 4_000_000, uid = "1000") =
  ## The programs the app finds: a browser that writes the red picture where
  ## `--screenshot=` says and notes what it was asked, an argument a line.
  removeDir(base)
  createDir(bin)
  createDir(base / "home")
  for (tool, real) in realTools:
    createSymlink(real, bin / tool)
  script("grep", "printf 'MemTotal:       " & $memoryKb & " kB\\n'\n")
  script("id", "printf '" & uid & "\\n'\n")
  if browser:
    script("chromium-headless-shell", "printf '%s\\n' \"$@\" > " & quoteShell(askedFile) & "\n" &
      "for a in \"$@\"; do\n  case \"$a\" in\n    --screenshot=*) " & quoteShell(realCp) & " " &
      quoteShell(picture) & " \"${a#--screenshot=}\";;\n  esac\ndone\n")
  let red = newImage(64, 48)
  red.fill(rgba(230, 20, 20, 255))
  red.writeFile(picture)
  putEnv("PATH", bin)
  putEnv("HOME", base / "home")

proc start(state: JsonNode, width = 200, height = 100): FrameScene =
  logged = @[]
  let inputs = parseInterpretedSceneInputs($repoScenes(Sample), SceneFiles(kind: sfResident))
  var uploaded = initTable[SceneId, ExportedInterpretedScene]()
  for id, exported in buildInterpretedScenes(inputs):
    uploaded[id] = exported
  setUploadedInterpretedScenes(uploaded)
  resetInterpretedScenes()
  let config = FrameConfig(name: "screenshot", mode: "rpios", width: width, height: height, rotate: 0,
    scalingMode: "cover", debug: false, settings: %*{}, saveAssets: %*false, assetsPath: base / "assets")
  init(inputs[0].id, config, logger(config), state)

proc draw(scene: FrameScene): Image =
  var context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
    loopIndex: 0, loopKey: ".", nextSleep: 0.0)
  render(scene, context).copy()

proc failure(): string =
  ## What the app threw, painted as the picture; "" when it threw nothing.
  for line in logged:
    let payload = parseJson(line)
    if payload{"event"}.getStr() == "interpreter:setField:error":
      return payload{"error"}.getStr()

proc asked(): seq[string] =
  if fileExists(askedFile): readFile(askedFile).strip().splitLines() else: @[]

proc option(args: seq[string], name: string): string =
  for arg in args:
    if arg.startsWith(name & "="):
      return arg[name.len + 1 .. ^1]

proc red(c: ColorRGBX): bool =
  c.r > 190 and c.g < 60 and c.b < 60

suite "Chromium Screenshot is one app on frameos.linux":
  setup:
    asRoot = false
    denyOn = false
    installs = @[]
    linuxDoorOffered = true
  teardown:
    putEnv("PATH", pathBefore)
    putEnv("HOME", homeBefore)
    removeDir(base)

  test "the sample is one app that asks for shell and files, which a cloud never sends":
    let scenes = repoScenes(Sample)
    check scenes.len == 1
    check scenes[0]{"app"}.getStr() == "screenshot"
    check not scenes[0].hasKey("nodes") and not scenes[0].hasKey("edges")
    check scenes[0]{"apps"}{"screenshot"}{"permissions"} == %*["shell", "files"]
    check refusedCloudAppKeyword(scenes) == "screenshot"

  test "a page: the browser's screenshot over the canvas, at the canvas's size":
    tools()
    let scene = start(%*{"url": "https://example.com/page?x=1", "seconds": 42})
    let image = scene.draw()
    check failure() == ""
    check image.width == 200 and image.height == 100
    for (x, y) in [(2, 2), (100, 50), (197, 97)]:
      check red(image[x, y])
    let args = asked()
    check args[^1] == "https://example.com/page?x=1"
    check "--headless" in args
    check args.option("--window-size") == "200,100"
    check "--no-sandbox" notin args
    # A folder of its own, its profile inside, gone once the picture is read.
    let work = args.option("--screenshot").parentDir()
    check work.len > 1
    check args.option("--user-data-dir") == work / "profile"
    check not dirExists(work)
    check installs.len == 0
    check scene.refreshInterval == 42

  test "a session is kept in the user's cache folder when asked":
    tools()
    discard start(%*{"url": "https://example.com/", "persistSession": "true"}).draw()
    check failure() == ""
    let kept = base / "home" / ".cache" / "frameos-screenshot"
    check asked().option("--user-data-dir") == kept
    check dirExists(kept)

  test "no sandbox only as root, where the door is open once the owner accepted it":
    tools(uid = "0")
    asRoot = true
    discard start(%*{"url": "https://example.com/"}).draw()
    check failure() == ""
    check "--no-sandbox" in asked()

  test "http and https alone: a file or an option is never handed to the browser":
    tools()
    for url in ["file:///etc/passwd", "--renderer-cmd-prefix=/bin/sh", "chrome://settings", "https://",
        "javascript:alert(1)"]:
      discard start(%*{"url": url}).draw()
      checkpoint(url)
      check failure() == "Only an http:// or https:// address can be opened"
    check asked().len == 0
    discard start(%*{"url": ""}).draw()
    check failure().startsWith("Please provide ")

  test "too little memory is the built-in app's words, unless the check is off":
    tools(memoryKb = 512_000)
    discard start(%*{"url": "https://example.com/"}).draw()
    check failure() == "Error: Can't take a browser snapshot.\n\nModern browsers need at least 1GB of RAM to " &
      "run.\n\nThis device has just 500 MB.\n\nSorry. :("
    check asked().len == 0
    discard start(%*{"url": "https://example.com/", "disableLowMemoryCheck": "true"}).draw()
    check failure() == ""
    check asked().len > 0

  test "no browser: init installs one by each of its names, and the picture says none came":
    tools(browser = false)
    discard start(%*{"url": "https://example.com/"}).draw()
    check installs == @[@["chromium-headless-shell"], @["chromium-browser"], @["chromium"]]
    check failure() == "Chromium browser is not available"

  test "the door shut: why is the picture":
    tools()
    denyOn = true
    discard start(%*{"url": "https://example.com/"}).draw()
    check failure() == "frameos.linux.run: " & DenyRefusal
    check asked().len == 0

  test "no frameos.linux (an ESP32, the editor's preview): Linux frames only":
    tools()
    linuxDoorOffered = false
    discard start(%*{"url": "https://example.com/"}).draw()
    check failure().startsWith("Linux frames only: ")
    check asked().len == 0
