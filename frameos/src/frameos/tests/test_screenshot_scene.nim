## Chromium screenshot is one app, and what a JavaScript app needed for it:
## `frameos.screenshot(url, {width, height, persistSession, lowMemory})`, the
## Chromium screenshot app's own capture (apps/data/chromiumScreenshot
## `capture`: the browser's install, its sandbox rule, the guard on the URL
## and on the hosts a page asks for), for an app whose config.json
## `permissions` has "shell".
##
## The call is a browser run on the frame, so it is held as the built-in app
## is: an app that does not ask is given nothing, and the frame's guard on
## what a cloud sends (cloud/scene_guard.nim) loads no scene with an app that
## asks.
##
## Through the interpreter, the browser stood in for by the app's own test
## seams: no Chromium runs, the capture's script is read.

import std/[json, os, strutils, tables, unittest]
import std/posix
import pixie
import ../interpreter
import ../types
import ../local_access
import ../cloud/scene_guard
import ../js_runtime/app_runtime
import ../utils/http_client
import apps/data/chromiumScreenshot/app as browser_app

const Sample = "../repo/scenes/samples/Chromium Screenshot/scenes.json"

var
  logged: seq[string]
  ramKb = 4_000_000
  browserUp = true
  installs, starts: int
  scripts: seq[string] ## the capture script of each run

proc logger(config: FrameConfig): Logger =
  var logger = Logger(frameConfig: config, enabled: true)
  logger.log = proc(payload: JsonNode) = logged.add $payload
  logger.enable = proc() = logger.enabled = true
  logger.disable = proc() = logger.enabled = false
  logger

proc browser() =
  ## A browser that is there and answers with a blue page of the size asked.
  ramKb = 4_000_000
  browserUp = true
  installs = 0
  starts = 0
  scripts = @[]
  chromiumRamProbeHook = proc(): int = ramKb
  chromiumEnsureSystemDependenciesHook = proc(self: browser_app.App) = inc installs
  chromiumEnsureVenvExistsHook = proc(self: browser_app.App): string = "/tmp/frameos-test-venv"
  chromiumEnsureBackgroundBrowserHook = proc(self: browser_app.App, width, height: int): bool =
    inc starts
    browserUp
  chromiumCaptureHook = proc(self: browser_app.App, scriptFile, screenshotFile, blockedFile: string):
      tuple[output: string, exitCode: int] =
    let script = readFile(scriptFile)
    scripts.add script
    var width, height = 0
    for line in script.splitLines():
      if line.startsWith("page.set_viewport_size("):
        let size = parseJson(line[line.find('{') .. line.rfind('}')])
        width = size["width"].getInt()
        height = size["height"].getInt()
    let page = newImage(width, height)
    page.fill(rgba(20, 20, 230, 255))
    page.writeFile(screenshotFile)
    writeFile(blockedFile, "")
    ("", 0)
  # As root the browser is refused until the panel's ceremony said yes
  # (the app's own test covers the refusal).
  if geteuid() == 0:
    persistAllowShellApps(true)

const ProbeApp = """
export function get(app) {
  const s = app.state
  const options = {}
  for (const name of ['width', 'height', 'persistSession', 'lowMemory']) if (s[name] !== undefined) options[name] = s[name]
  const shot = frameos.screenshot(s.url, options)
  frameos.setState('answer', shot ? { width: shot.width ?? null, height: shot.height ?? null, error: shot.error ?? null, image: !!shot.image } : null)
  return shot && shot.image ? shot.image : <div className="w-full h-full bg-black" />
}
"""

proc probe(permissions: JsonNode, config = ""): string =
  let file = if config.len > 0: config
    else: $(%*{"name": "Probe", "category": "data", "permissions": permissions,
      "output": [{"name": "image", "type": "image"}]})
  $(%*[{"id": "tests/screenshot/probe", "name": "probe", "app": "probe",
    "settings": {"backgroundColor": "#000000"},
    "fields": [{"name": "url", "type": "string", "value": ""}, {"name": "answer", "type": "json", "value": ""}],
    "apps": {"probe": {"sources": {"app.tsx": ProbeApp, "config.json": file}}}}])

# An app that takes its page once and keeps it (`keep`), and says what a
# failure was (`soft`).
const KeeperApp = """
let kept = null
export function get(app) {
  if (!kept) {
    const shot = frameos.screenshot(app.state.url, { keep: true })
    frameos.setState('answer', { soft: shot.soft ?? null, error: shot.error ?? null, image: !!shot.image })
    kept = shot.image
  }
  frameos.setState('held', kept ? frameos.hasImage(kept) : false)
  return kept || <div className="w-full h-full bg-black" />
}
"""

proc keeper(): string =
  $(%*[{"id": "tests/screenshot/keeper", "name": "keeper", "app": "keeper",
    "settings": {"backgroundColor": "#000000"},
    "fields": [{"name": "url", "type": "string", "value": ""}, {"name": "answer", "type": "json", "value": ""},
      {"name": "held", "type": "boolean", "value": "false"}],
    "apps": {"keeper": {"sources": {"app.tsx": KeeperApp, "config.json": $(%*{"name": "Keeper", "category": "data",
      "permissions": ["shell"], "output": [{"name": "image", "type": "image"}]})}}}}])

proc start(scenes: string, state: JsonNode, width = 200, height = 100): FrameScene =
  logged = @[]
  let inputs = parseInterpretedSceneInputs(scenes, SceneFiles(kind: sfResident))
  var uploaded = initTable[SceneId, ExportedInterpretedScene]()
  for id, exported in buildInterpretedScenes(inputs):
    uploaded[id] = exported
  setUploadedInterpretedScenes(uploaded)
  resetInterpretedScenes()
  let config = FrameConfig(name: "screenshot", mode: "embedded", width: width, height: height, rotate: 0,
    scalingMode: "cover", debug: false, settings: %*{}, saveAssets: %*false,
    assetsPath: getTempDir() / "frameos-test-screenshot-assets")
  init(inputs[0].id, config, logger(config), state)

proc draw(scene: FrameScene): Image =
  var context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
    loopIndex: 0, loopKey: ".", nextSleep: 0.0)
  render(scene, context).copy()

proc errors(): seq[string] =
  for line in logged:
    if "error" in line.toLowerAscii():
      result.add line

proc blue(c: ColorRGBX): bool =
  c.r < 60 and c.g < 60 and c.b > 190

proc viewport(script: string): string =
  for line in script.splitLines():
    if line.startsWith("page.set_viewport_size("):
      return line

suite "frameos.screenshot: the Chromium screenshot app's capture, for an app with \"shell\"":
  setup:
    browser()
  teardown:
    setLocalNetworkPolicy(false)
    forgetStoredLocalNetworkAccess()

  test "a page as a picture, at the canvas's size unless the call names one":
    let scene = start(probe(%*["shell"]), %*{"url": "https://203.0.113.7/board"})
    let image = scene.draw()
    check errors().len == 0
    check scene.state{"answer"} == %*{"width": 200, "height": 100, "error": nil, "image": true}
    check image.width == 200 and image.height == 100
    check blue(image[3, 3]) and blue(image[196, 96])
    check scripts.len == 1
    check "\"width\": 200, \"height\": 100" in viewport(scripts[0])
    check "page.goto(\"https://203.0.113.7/board\"" in scripts[0]
    # A size of the call's own is the page's.
    let sized = start(probe(%*["shell"]), %*{"url": "https://203.0.113.7/", "width": 320, "height": 240})
    discard sized.draw()
    check sized.state{"answer"}{"width"}.getInt() == 320 and sized.state{"answer"}{"height"}.getInt() == 240
    check "\"width\": 320, \"height\": 240" in viewport(scripts[^1])

  test "a session kept between renders, or a new one each time":
    let fresh = start(probe(%*["shell"]), %*{"url": "https://203.0.113.7/"})
    discard fresh.draw()
    check "context = browser.new_context()" in scripts[^1]
    check "if not False:" in scripts[^1] # the context is closed after the capture
    let kept = start(probe(%*["shell"]), %*{"url": "https://203.0.113.7/", "persistSession": true})
    discard kept.draw()
    check "context = browser.contexts[0] if browser.contexts else browser.new_context()" in scripts[^1]
    check "if not True:" in scripts[^1]

  test "the browser is set up once an interpreter, not once a render":
    let scene = start(probe(%*["shell"]), %*{"url": "https://203.0.113.7/"})
    discard scene.draw()
    discard scene.draw()
    discard scene.draw()
    check installs == 1
    check scripts.len == 3

  test "an app that does not ask for \"shell\" is given nothing, and nothing is run":
    for permissions in [%*[], %*["assets", "files", "frame", "code", "store"], newJNull()]:
      let scene = start(probe(permissions), %*{"url": "https://203.0.113.7/"})
      discard scene.draw()
      check scene.state{"answer"} == %*{"width": nil, "height": nil, "error": NoShellGrant, "image": false}
    check installs == 0 and starts == 0 and scripts.len == 0

  test "a config.json no plane could read asks for nothing: no grant":
    # A trailing comma: std/json reads it, JSON.parse does not, so no plane
    # ever showed the owner this list (docs/app-config-fixtures.json).
    let lenient = """{"name": "Probe", "category": "data", "permissions": ["shell",], "output": [{"name": "image", "type": "image"}]}"""
    let scene = start(probe(newJNull(), lenient), %*{"url": "https://203.0.113.7/"})
    discard scene.draw()
    check scene.state{"answer"}{"image"}.getBool() == false
    check scripts.len == 0
    check not shellGrantFromConfig(configFromSources(%*{"config.json": lenient}))
    check shellGrantFromConfig(configFromSources(%*{"config.json": """{"permissions": ["shell"]}"""}))

  test "what is no web page's address is refused before the browser sees it":
    for url in ["file:///etc/passwd", "ftp://203.0.113.7/", "", "https://"]:
      let scene = start(probe(%*["shell"]), %*{"url": url})
      discard scene.draw()
      check scene.state{"answer"}{"image"}.getBool() == false
      check scene.state{"answer"}{"error"}.getStr().len > 0
    check scripts.len == 0

  test "on a frame that keeps scenes off its network, a page there is refused":
    setLocalNetworkPolicy(true)
    let scene = start(probe(%*["shell"]), %*{"url": "http://192.168.1.10/dashboard"})
    discard scene.draw()
    check scene.state{"answer"}{"error"}.getStr().startsWith("Local network access is off for this frame")
    check scripts.len == 0

  test "too little memory, said as the app says it; the call can waive the check":
    ramKb = 400_000
    let scene = start(probe(%*["shell"]), %*{"url": "https://203.0.113.7/"})
    discard scene.draw()
    check "at least 1GB of RAM" in scene.state{"answer"}{"error"}.getStr()
    check scripts.len == 0 and installs == 0
    let waived = start(probe(%*["shell"]), %*{"url": "https://203.0.113.7/", "lowMemory": true})
    discard waived.draw()
    check waived.state{"answer"}{"image"}.getBool()

  test "a browser that does not come up is an error, not a picture":
    browserUp = false
    let scene = start(probe(%*["shell"]), %*{"url": "https://203.0.113.7/"})
    discard scene.draw()
    check scene.state{"answer"} == %*{"width": nil, "height": nil, "error": "Chromium browser is not available",
      "image": false}

  test "keep holds the page for later renders: the browser is asked once":
    let scene = start(keeper(), %*{"url": "https://203.0.113.7/board"})
    var image = scene.draw()
    check scene.state{"answer"} == %*{"soft": nil, "error": nil, "image": true}
    check scene.state{"held"}.getBool()
    check blue(image[3, 3]) and blue(image[196, 96])
    for _ in 0 ..< 3:
      image = scene.draw()
      check scene.state{"held"}.getBool()
      check blue(image[3, 3]) and blue(image[196, 96])
    check scripts.len == 1
    check errors().len == 0

  test "soft says the browser failed and not the request":
    # A browser that does not come up: what was drawn before may stay.
    browserUp = false
    var scene = start(keeper(), %*{"url": "https://203.0.113.7/"})
    discard scene.draw()
    check scene.state{"answer"} == %*{"soft": true, "error": "Chromium browser is not available", "image": false}
    # An address that is no page's, and a frame with too little memory: worth saying.
    browserUp = true
    scene = start(keeper(), %*{"url": "ftp://203.0.113.7/"})
    discard scene.draw()
    check scene.state{"answer"}{"soft"} == %false
    check scene.state{"answer"}{"error"}.getStr().len > 0
    ramKb = 400_000
    scene = start(keeper(), %*{"url": "https://203.0.113.7/"})
    discard scene.draw()
    check scene.state{"answer"}{"soft"} == %false
    check "at least 1GB of RAM" in scene.state{"answer"}{"error"}.getStr()

suite "the frame's guard on what a cloud sends":
  test "a scene with an app that asks for \"shell\" is not loaded from a cloud":
    check refusedCloudAppKeyword(parseJson(probe(%*["shell"]))) == "probe"
    check refusedCloudAppKeyword(parseJson(probe(%*["assets", "shell"]))) == "probe"
    check refusedCloudAppKeyword(parseJson(probe(%*["assets", "files"]))) == ""
    check refusedCloudAppKeyword(parseJson(probe(%*[]))) == ""
    # The sample itself: the frame's own, a backend's, never a cloud's.
    check refusedCloudAppKeyword(parseJson(readFile(Sample))) == "screenshot"

  test "the guard reads the file the grant is read from, the same way":
    # What the runtime would not grant, the guard has no need to refuse.
    let lenient = """{"permissions": ["shell",]}"""
    check refusedCloudAppKeyword(parseJson(probe(newJNull(), lenient))) == ""
    check not shellGrantFromConfig(configFromSources(%*{"config.json": lenient}))
    # An app among others, in a scene that is a graph.
    let graph = %*[{"id": "g", "nodes": [], "edges": [],
      "apps": {"clock": {"sources": {"config.json": """{"permissions": []}"""}},
        "shot": {"sources": {"config.json": """{"permissions": ["shell"]}"""}}}}]
    check refusedCloudAppKeyword(graph) == "shot"
    # An inline app: its files are the node's own, read before the scene's.
    let inline = %*[{"id": "i", "nodes": [{"id": 1, "type": "app", "data": {"keyword": "page",
      "sources": {"app.ts": "", "config.json": """{"permissions": ["shell"]}"""}}}], "edges": []}]
    check refusedCloudAppKeyword(inline) == "page"
    # The built-in app by its keyword, as before.
    check refusedCloudAppKeyword(%*[{"id": "n", "nodes": [{"id": 1, "type": "app",
      "data": {"keyword": "data/chromiumScreenshot"}}], "edges": []}]) == "data/chromiumScreenshot"

suite "Chromium screenshot is one app":
  setup:
    browser()

  test "the sample is one app that asks for the browser and hears the frame's keys":
    let scenes = parseJson(readFile(Sample))
    check scenes.len == 1
    check scenes[0]{"app"}.getStr() == "screenshot"
    check not scenes[0].hasKey("nodes") and not scenes[0].hasKey("edges")
    let config = parseJson(scenes[0]["apps"]["screenshot"]["sources"]["config.json"].getStr())
    check config["permissions"] == %*["shell"]
    check config["events"] == %*["button"]
    let scene = start(readFile(Sample), %*{})
    check sceneListensTo(scene, "button")

  test "the page of the settings over the whole canvas, a new session each render by default":
    let scene = start(readFile(Sample), %*{"url": "https://203.0.113.7/board", "seconds": 120})
    let image = scene.draw()
    check errors().len == 0
    check image.width == 200 and image.height == 100
    for (x, y) in [(2, 2), (100, 50), (197, 97)]:
      check blue(image[x, y])
    check "page.goto(\"https://203.0.113.7/board\"" in scripts[^1]
    check "\"width\": 200, \"height\": 100" in viewport(scripts[^1])
    check "context = browser.new_context()" in scripts[^1]
    check scene.refreshInterval == 120
    let kept = start(readFile(Sample), %*{"url": "https://203.0.113.7/", "persistSession": true})
    discard kept.draw()
    check "context = browser.contexts[0] if browser.contexts else browser.new_context()" in scripts[^1]

  test "no address, a browser that is not there, too little memory: said on the frame":
    discard start(readFile(Sample), %*{"url": ""}).draw()
    check "Please provide the page's address" in errors().join("\n")
    check scripts.len == 0
    browserUp = false
    discard start(readFile(Sample), %*{"url": "https://203.0.113.7/"}).draw()
    check "Chromium browser is not available" in errors().join("\n")
    browserUp = true
    ramKb = 400_000
    discard start(readFile(Sample), %*{"url": "https://203.0.113.7/"}).draw()
    check "at least 1GB of RAM" in errors().join("\n")
