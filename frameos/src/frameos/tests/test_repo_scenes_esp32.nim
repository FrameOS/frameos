import std/[json, os, tables, strutils, sets, options]
import pixie
import ../interpreter
import ../types
import ../utils/image
import ../utils/memory
import ../values
import ../js_runtime/app_runtime
import ../utils/app_images
import ../utils/http_client
import ./repo_scenes

# Renders the bundled repo scenes through the interpreter with an ESP32-like
# memory budget. Catches scenes that stop parsing, apps that crash instead of
# rendering an error frame, and image decodes that blow past the budget.
#
# Offline by default: scenes whose apps would hit the network with default
# state are only rendered when FRAMEOS_TEST_NETWORK=1. Apps that fail fast
# without API keys (openai, unsplash, haSensor) count as offline-safe: their
# error frames are exactly what an unconfigured frame shows.

const SamplesDir = "../repo/scenes/samples"

# Apps that reach the network with default scene state (bare names)
let networkApps = toHashSet([
  "downloadUrl", "downloadImage", "wikicommons",
  "frameOSGallery", "weather", "beRecycle",
  # the Chess puzzle sample's own JS app: Lichess's daily puzzle by default
  "lichessPuzzlePanel",
  # the Scene store sample's own JS app: the store's listing, with no host
  "sceneStore",
  # the Browser sample's own JS app: the web
  "browser",
  # the Hacker News sample's own JS app: the HN and Algolia APIs
  "hackerNews",
  # the Weather, Bird field journal and Flights Above Me samples' own JS apps:
  # Open-Meteo, iNaturalist and OpenSky for the scenes' default places
  "weatherOpenMeteoJS", "birdJournal", "flightRadar",
  # the weather samples' shared forecast app (Weather dial and its siblings):
  # Open-Meteo for the default place; offline CI got "No weather yet"
  "openMeteo",
  # Weather year's, Sun and moon's and World clock's own JS apps: Open-Meteo's
  # history, geocoding and forecast for their default places, each a throw
  # when the call fails (CI got "No history for Brussels", 2026-11-30);
  # Mega weather's the same way ("No forecast for Brussels", 2026-12-16)
  "weatherYear", "placeLookup", "worldTimes", "megaWeather",
  # the Archive films sample's own JS app: archive.org's search
  "archiveFilms",
  # the Tado thermostat sample's own JS app: a frame never signed in asks
  # tado° for a sign-in code at its first render
  "tadoThermostat",
  # The integration samples that read the network with no settings: Bluesky's,
  # Formula 1's and Energy-Charts' public APIs, Plex's sign-in code, Philips'
  # bridge discovery
  "bluesky", "formula1", "electricityPrices", "plex", "philipsHue",
  # the Internet radio sample's own JS app: Radio Browser's station directory
  "internetRadio"
])
# Apps that need host-only child processes; excluded from embedded builds
let hostOnlyApps = toHashSet([
  "chromiumScreenshot", "rstpSnapshot"
])

# ESP32-S3-class headroom: ~4MB largest free PSRAM block for render work
availableRenderBytesOverride = 4 * 1024 * 1024
refreshDecodeBudget()

let verboseLogs = getEnv("FRAMEOS_TEST_VERBOSE") == "1"

# Render-chain crashes (an app raising out of run/get) are logged and
# swallowed by the interpreter; collect them so they fail the test. App-level
# "error:<nodeId>" frames (missing API keys etc.) are the expected offline
# behavior and stay allowed, and so is a JS app's "Please provide …" or
# "Add … key in Settings." throw (the AI samples' words): that is how a JS app
# reports missing settings, and the interpreter paints it as the same error
# frame.
var renderChainErrors: seq[string] = @[]

proc isMissingSettingsError(payload: JsonNode): bool =
  let error = payload{"error"}.getStr()
  payload{"event"}.getStr() == "interpreter:setField:error" and
    (error.startsWith("Please provide ") or (error.startsWith("Add ") and error.endsWith(" in Settings.")))

proc testLogger(): Logger =
  var logger = Logger(enabled: false)
  logger.log = proc(payload: JsonNode) =
    if verboseLogs:
      echo payload
    let event = payload{"event"}.getStr()
    if isMissingSettingsError(payload):
      discard
    elif event == "runEventInterpreted:error" or
        (event.startsWith("interpreter:") and event.contains(":error")) or
        event in ["interpreter:graph:hopLimit", "interpreter:graph:cycle", "interpreter:nodeNotFound"]:
      renderChainErrors.add($payload)
  logger.enable = proc() =
    logger.enabled = true
  logger.disable = proc() =
    logger.enabled = false
  logger

proc testConfig(assetsPath: string): FrameConfig =
  FrameConfig(
    name: "test",
    mode: "embedded",
    width: 800,
    height: 480,
    rotate: 0,
    scalingMode: "cover",
    assetsPath: assetsPath,
    debug: false,
    settings: %*{},
    saveAssets: %*false
  )

proc sceneAppKeywords(scene: FrameSceneInput, allScenes: seq[FrameSceneInput],
    visited: var HashSet[string]): HashSet[string] =
  # Scene JSON may use bare keywords ("frameOSGallery") or prefixed ones
  # ("data/frameOSGallery"); normalize to the bare app name. Scene nodes pull
  # in the referenced child scene's apps too.
  if scene.id.string in visited:
    return
  visited.incl(scene.id.string)
  if scene.app.len > 0: # a scene that is one app has no nodes to name it
    result.incl(scene.app)
  for node in scene.nodes:
    let keyword = node.data{"keyword"}.getStr()
    if keyword.len == 0:
      continue
    if node.nodeType == "app":
      result.incl(keyword.rsplit("/", maxsplit = 1)[^1])
    elif node.nodeType == "scene":
      for childScene in allScenes:
        if childScene.id.string == keyword:
          result.incl(sceneAppKeywords(childScene, allScenes, visited))

proc sceneAppKeywords(scene: FrameSceneInput, allScenes: seq[FrameSceneInput]): HashSet[string] =
  var visited = initHashSet[string]()
  sceneAppKeywords(scene, allScenes, visited)

proc renderScene(sceneId: SceneId, assetsPath: string,
    persistedState: JsonNode = %*{}): (FrameScene, Image) =
  let config = testConfig(assetsPath)
  let scene = init(sceneId, config, testLogger(), persistedState)
  var context = ExecutionContext(
    scene: scene,
    event: "render",
    payload: %*{},
    hasImage: false,
    loopIndex: 0,
    loopKey: ".",
    nextSleep: 0.0
  )
  let image = render(scene, context)
  (scene, image)

let renderNetworkScenes = getEnv("FRAMEOS_TEST_NETWORK") == "1"

# Offline means it: a scene that asks for something anyway gets no answer, and
# has to render all the same, its error being what a frame without a network
# shows. Every one-app sample went past the list above, which was read off
# nodes alone, and CI was red when Open-Meteo did not answer (2026-12-17).
var askedOf: seq[string]
proc offlineRequest(url, httpMethod, body: string; headers: seq[SimpleHttpHeader]): tuple[code: int, body: string] {.gcsafe.} =
  {.cast(gcsafe).}: askedOf.add(url)
  raise newException(IOError, "offline")
proc offlineDownload(url: string, maxBytes: int, target: Image, fit: ScaledDecodeFit,
    boundWidth: int, boundHeight: int): tuple[image: Image, data: string] {.gcsafe.} =
  {.cast(gcsafe).}: askedOf.add(url)
  raise newException(IOError, "offline")
if not renderNetworkScenes:
  jsHttpRequestHook = offlineRequest
  contextDownloadHook = offlineDownload

# Fixture "SD card": a 10-megapixel JPEG that only fits through the
# streaming, display-bounded decode path under the ESP32-like budget, and a
# canvas-sized PNG that relies on the streamed scanline decode.
let fixtureDir = getTempDir() / "frameos-test-sd-assets"
removeDir(fixtureDir)
createDir(fixtureDir)
const LargeJpegFixture = "src/frameos/tests/fixtures/large-gradient.jpg"
doAssert fileExists(LargeJpegFixture), "missing " & LargeJpegFixture
copyFile(LargeJpegFixture, fixtureDir / "large-gradient.jpg")
var fixtureNames = @["large-gradient.jpg"]
# The repo template previews are PNG data despite the .jpg name
const CanvasPngFixture = "../repo/scenes/samples/Unsplash image/image.jpg"
if fileExists(CanvasPngFixture):
  copyFile(CanvasPngFixture, fixtureDir / "canvas-sized.png")
  fixtureNames.add("canvas-sized.png")

var templateCount = 0
var renderedScenes = 0
var skippedNetwork: seq[string] = @[]
var skippedHostOnly: seq[string] = @[]
var renderedOffline: seq[string] = @[]

for kind, templateDir in walkDir(SamplesDir):
  if kind != pcDir:
    continue
  let scenesPath = templateDir / "scenes.json"
  if not fileExists(scenesPath):
    continue
  templateCount += 1
  let templateName = templateDir.splitPath().tail

  # Every template must parse and build
  let inputs = parseInterpretedSceneInputs($repoScenes(scenesPath))
  doAssert inputs.len > 0, templateName & ": no scenes parsed"
  let exportedScenes = buildInterpretedScenes(inputs)
  doAssert exportedScenes.len == inputs.len, templateName & ": failed to build all scenes"

  var uploaded = initTable[SceneId, ExportedInterpretedScene]()
  for id, exported in exportedScenes:
    uploaded[id] = exported
  setUploadedInterpretedScenes(uploaded)
  resetInterpretedScenes()

  for sceneInput in inputs:
    let apps = sceneAppKeywords(sceneInput, inputs)
    let sceneLabel = templateName & " / " & sceneInput.name
    if (apps * hostOnlyApps).len > 0:
      skippedHostOnly.add(sceneLabel)
      continue
    if not renderNetworkScenes and (apps * networkApps).len > 0:
      skippedNetwork.add(sceneLabel)
      continue

    # These scenes default to /srv/assets; point them at the fixture dir.
    # Ken Burns gets a huge cycle so both renders land inside one image hold.
    let persistedState =
      if templateName == "Ken Burns slideshow":
        %*{"imageFolder": fixtureDir, "cycleSeconds": 3600}
      elif templateName == "SD card image":
        %*{"imageFolder": fixtureDir}
      else: %*{}
    renderChainErrors = @[]
    askedOf = @[]
    let (scene, image) = renderScene(sceneInput.id, fixtureDir, persistedState)
    doAssert image.width == 800 and image.height == 480,
      sceneLabel & ": rendered " & $image.width & "x" & $image.height
    renderedScenes += 1

    # Repeated renders must keep working within the same budget
    var context = ExecutionContext(
      scene: scene, event: "render", payload: %*{}, hasImage: false,
      loopIndex: 0, loopKey: ".", nextSleep: 0.0
    )
    let secondImage = render(scene, context)
    doAssert secondImage.width == 800 and secondImage.height == 480
    if askedOf.len > 0:
      renderedOffline.add(sceneLabel)
    doAssert renderChainErrors.len == 0 or askedOf.len > 0,
      sceneLabel & ": render chain errors:\n" & renderChainErrors.join("\n")

    if templateName == "SD card image":
      # localImage must have loaded a real fixture from the "SD card"
      let metadata = scene.state{"localImageMetadata"}
      doAssert not metadata.isNil and metadata.kind == JObject,
        "SD card image scene did not store image metadata"
      doAssert metadata{"filename"}.getStr() in fixtureNames,
        "unexpected SD card image: " & metadata{"filename"}.getStr()
      doAssert metadata{"width"}.getInt() > 0

      # A board that deep sleeps after every image builds the scene anew each
      # time, from its state file alone: random order still shows every image
      # of the folder once before any comes again.
      let sleeperDir = getTempDir() / "frameos-test-sd-sleeper"
      removeDir(sleeperDir)
      createDir(sleeperDir)
      for i in 0 ..< 6:
        newImage(8, 8).writeFile(sleeperDir / ("photo" & $i & ".png"))
      var stateFile = $(%*{"imageFolder": sleeperDir})
      for round in 0 ..< 3:
        var shown = initHashSet[string]()
        for _ in 0 ..< 6:
          let (woken, _) = renderScene(sceneInput.id, fixtureDir, parseJson(stateFile))
          shown.incl(woken.state{"localImageMetadata", "filename"}.getStr())
          var kept = newJObject()
          let exported = exportedScenes[sceneInput.id]
          for key in exported.persistedStateKeys:
            if woken.state.hasKey(key) and
                worthPersistingState(declaredStateFields(exported), key, woken.state[key]):
              kept[key] = woken.state[key]
          stateFile = $kept
        doAssert shown.len == 6, "round " & $round & " of a sleeping frame showed " & $shown
      removeDir(sleeperDir)

    if templateName == "Ken Burns slideshow":
      # zoomPan must have drawn a crop of the fixture, not an error frame
      let metadata = scene.state{"imageMetadata"}
      doAssert not metadata.isNil and metadata{"filename"}.getStr() in fixtureNames,
        "Ken Burns scene did not load the fixture image"
      # The image must HOLD for a whole zoom cycle: the sequential counter
      # advances once on the first load and then stays put across renders
      # (a cache regression here makes slideshows flick a new image every
      # render)
      doAssert scene.state{"counter"}.getInt() == 1,
        "Ken Burns image advanced between renders: counter = " &
        $scene.state{"counter"}.getInt()

    if templateName == "Chart":
      # The demo data must produce chart marks, not a "no data" message:
      # count pixels that differ from the black background
      var inked = 0
      for color in image:
        if color.r.int + color.g.int + color.b.int > 60:
          inc inked
      doAssert inked > 5000, "chart sample drew only " & $inked & " bright pixels"

setUploadedInterpretedScenes(initTable[SceneId, ExportedInterpretedScene]())

# A canvas-sized PNG must decode through the display-bounded path within the
# same budget (streamed scanline decode; the plan is pixels + fixed overhead)
if fileExists(fixtureDir / "canvas-sized.png"):
  refreshDecodeBudget()
  let png = readImageWithDisplayBounds(fixtureDir / "canvas-sized.png",
    maxEdge = 1600, maxPixels = 800 * 480 * 2)
  doAssert png.width > 0 and png.height > 0

doAssert templateCount >= 15, "expected the full samples repo, found " & $templateCount
doAssert renderedScenes >= 8, "expected to render most sample scenes offline, rendered " & $renderedScenes

echo "test_repo_scenes_esp32: rendered ", renderedScenes, " scenes from ", templateCount,
  " templates (", renderedOffline.len, " of them asked the network and got nothing; skipped ", skippedNetwork.len,
  " network, ", skippedHostOnly.len, " host-only)"
