import std/[json, os, tables, strutils, sets, options]
import pixie
import ../interpreter
import ../types
import ../utils/image
import ../utils/memory
import ../values
import ./repo_scenes
import ../linux_door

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
  # the Wikimedia Commons sample's own app, the catalog's app as a module
  "wikimediaCommons",
  "frameOSGallery", "weather", "beRecycle",
  # the Split screen sample's grid: its cells are <Scene>s, two of them the
  # gallery's (a scene node named its scene; a <Scene> is the app's own JSX)
  "splitScreen",
  # XKCD (xkcd.com's newest comic) and Split agenda (the gallery's photo
  # beside the calendar), each one app
  "xkcd", "splitAgenda",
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
  "weatherPanels", "birdJournal", "flightRadar",
  # the samples that draw an Open-Meteo forecast (Weather dial and its
  # siblings, each one app with the forecast as a module): Open-Meteo for the
  # default place; offline CI got "No weather yet"
  "weatherDial", "weatherHorizon", "weatherWords", "weatherWindow",
  # Weather year's, Sun and moon's and World clock's own JS apps: Open-Meteo's
  # history, geocoding and forecast for their default places, each a throw
  # when the call fails (CI got "No history for Brussels", 2026-11-30)
  "weatherYearChart", "sunAndMoon", "worldClock",
  # the Archive films sample's own JS app: archive.org's search
  "archiveFilms",
  # the Github stars sample's own JS app: GitHub's API for the default repository
  "githubStars"
])
# Apps that need host-only child processes; excluded from embedded builds
let hostOnlyApps = toHashSet([
  "chromiumScreenshot", "rstpSnapshot"
])

# An ESP32 has no frameos.linux (docs/linux-door.md): the Chromium screenshot
# sample draws its "Linux frames only" picture, as a board shows it.
linuxDoorOffered = false
var linuxOnlyDrawn: seq[string] = @[]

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
var picturesLoaded: seq[string] = @[] ## what the photo-folder samples said they load, by file name

proc isMissingSettingsError(payload: JsonNode): bool =
  let error = payload{"error"}.getStr()
  payload{"event"}.getStr() == "interpreter:setField:error" and
    (error.startsWith("Please provide ") or (error.startsWith("Add ") and error.endsWith(" in Settings.")))

proc isLinuxOnlyError(payload: JsonNode): bool =
  ## A scene that runs programs on a Linux frame, on a board that has none:
  ## its app says so (frameos.linux is not there), painted as its error.
  payload{"event"}.getStr() == "interpreter:setField:error" and
    payload{"error"}.getStr().startsWith("Linux frames only: ")

proc testLogger(): Logger =
  var logger = Logger(enabled: false)
  logger.log = proc(payload: JsonNode) =
    if verboseLogs:
      echo payload
    let event = payload{"event"}.getStr()
    let line = $payload
    let at = line.find("Loading image: ")
    if at >= 0:
      picturesLoaded.add line[at + "Loading image: ".len .. ^1].split('"')[0].extractFilename
    if isMissingSettingsError(payload):
      discard
    elif isLinuxOnlyError(payload):
      linuxOnlyDrawn.add payload{"error"}.getStr()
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
    picturesLoaded = @[]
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
    doAssert renderChainErrors.len == 0,
      sceneLabel & ": render chain errors:\n" & renderChainErrors.join("\n")

    if templateName == "Chromium Screenshot":
      # Both renders are the board's picture of a scene it cannot run.
      doAssert linuxOnlyDrawn.len == 2, "Chromium Screenshot drew " & $linuxOnlyDrawn
    elif linuxOnlyDrawn.len > 0:
      doAssert false, sceneLabel & ": " & $linuxOnlyDrawn
    linuxOnlyDrawn = @[]

    if templateName == "SD card image":
      # The app must have loaded a real fixture from the "SD card", one a
      # render (and no error frame: the render chain is clean above).
      doAssert picturesLoaded.len == 2, "SD card image loaded " & $picturesLoaded
      for name in picturesLoaded:
        doAssert name in fixtureNames, "unexpected SD card image: " & name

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
          picturesLoaded = @[]
          let (woken, _) = renderScene(sceneInput.id, fixtureDir, parseJson(stateFile))
          doAssert picturesLoaded.len == 1, "a waking frame loaded " & $picturesLoaded
          shown.incl(picturesLoaded[0])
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
      # The app must have drawn a crop of the fixture, not an error frame,
      # reading it once for both renders.
      doAssert picturesLoaded.len == 1 and picturesLoaded[0] in fixtureNames,
        "Ken Burns scene loaded " & $picturesLoaded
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
  " templates (skipped ", skippedNetwork.len, " network, ", skippedHostOnly.len, " host-only)"
