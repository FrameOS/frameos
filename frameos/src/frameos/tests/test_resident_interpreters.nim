import std/[json, os, unittest]
import pixie
import ../interpreter
import ../scene_rhythm
import ../types
import ../js_runtime/app_runtime
import ../js_runtime/runtime
import ../utils/memory
import ./repo_scenes
import ../scene_listing
import system/apps

# An awake ESP32 whose headroom never reaches the floors between renders (a
# reTerminal E1004: a 3.84 MB canvas on 8 MB) keeps the interpreters of the
# scene it shows: that scene's next render needs them again before anything
# it decodes, and a switch drops them with the scene. Before, they went after
# every render, a `js:interpreterDiscarded` each time (2026-11-23).

let root = currentSourcePath().parentDir / ".." / ".." / ".." / ".."
let clock = repoScenes(root / "repo" / "scenes" / "samples" / "Big typographic clock" /
  "scenes.json")[0]

let config = FrameConfig(name: "e1004", mode: "embedded", width: 400, height: 240, rotate: 0,
  scalingMode: "cover", debug: false, settings: %*{}, saveAssets: %*false,
  assetsPath: getTempDir() / "frameos-resident-interpreters-test")

var logger = Logger(frameConfig: config, enabled: true)
logger.log = proc(payload: JsonNode) = discard
logger.enable = proc() = discard
logger.disable = proc() = discard

proc start(): FrameScene =
  setUploadedInterpretedScenes(parseInterpretedScenes($(%*[clock])))
  resetInterpretedScenes()
  init(clock["id"].getStr().SceneId, config, logger, %*{})

proc render(scene: FrameScene, canvas: Image) =
  rhythmClockOverride += 60.0
  discard render(scene, ExecutionContext(scene: scene, event: "render", payload: %*{},
    image: canvas, hasImage: true, loopIndex: 0, loopKey: ".", nextSleep: -1))

suite "the scene showing keeps its interpreters":
  setup:
    rhythmClockOverride = 1000.0
    setSimulatedEmbedded(true)
    discard takeInterpreterDiscards()

  teardown:
    setSimulatedEmbedded(false)
    availableRenderBytesOverride = 0

  test "under the floors, above the reserve: kept, and nothing said":
    let scene = start()
    let canvas = newImage(400, 240)
    scene.render(canvas)
    availableRenderBytesOverride = 600 * 1024 # under KeepInterpretersBytes
    check settleIdleJsAppRuntimes(keep = true, resident = [scene])
    check takeInterpreterDiscards().count == 0
    check liveJsAppRuntimeBytes() > 0

  test "not the scene showing: they go, as before":
    let scene = start()
    let canvas = newImage(400, 240)
    scene.render(canvas)
    availableRenderBytesOverride = 600 * 1024
    check not settleIdleJsAppRuntimes(keep = true)
    let discarded = takeInterpreterDiscards()
    check discarded.count >= 1 and discarded.reason == "low memory"

  test "a decode short of memory still takes them":
    let scene = start()
    let canvas = newImage(400, 240)
    scene.render(canvas)
    availableRenderBytesOverride = 600 * 1024
    check settleIdleJsAppRuntimes(keep = true, resident = [scene])
    check renderMemoryReleaseHook(false)
    check takeInterpreterDiscards().reason == "picture"

proc running(scene: FrameScene): bool = InterpretedFrameScene(scene).jsReady

proc settingsOver(id: string): FrameScene =
  ## The settings of a scene, as the dispatcher opens them.
  systemSceneExport("system/sceneSettings").init("system/sceneSettings".SceneId, config, logger,
    %*{"from": id, "layout": "", "values": {}, "fields": []})

suite "a system app's interpreter is in memory of its own":
  # docs/system-apps.md: its heap is an arena reserved at boot. Letting it go
  # makes room for no picture, and its next key or tap waits for it to start
  # again (the Advance 7.0" under a desktop, 2026-12-17: at every open).
  setup:
    rhythmClockOverride = 1000.0
    setSimulatedEmbedded(true)
    systemJsSpilledForTest = false
    discard takeInterpreterDiscards()

  teardown:
    setSimulatedEmbedded(false)
    availableRenderBytesOverride = 0
    systemJsSpilledForTest = false
    releaseIdleJsAppRuntimes()

  test "memory running short leaves it, and takes a scene's":
    let scene = start()
    let settings = settingsOver(clock["id"].getStr())
    let canvas = newImage(400, 240)
    scene.render(canvas)
    settings.render(canvas)
    check scene.running and settings.running
    availableRenderBytesOverride = 600 * 1024
    # A picture being decoded, an allocation that failed, the end of a render
    # with neither scene the one that stays.
    check renderMemoryReleaseHook(false)
    let discarded = takeInterpreterDiscards()
    check discarded.count == 1 and discarded.sceneId == clock["id"].getStr()
    check settings.running and not scene.running
    check not renderMemoryReleaseHook(false) # nothing more to give
    check not renderMemoryReleaseHook(true)
    discard settleIdleJsAppRuntimes(keep = true)
    check takeInterpreterDiscards().count == 0
    check settings.running

  test "one that ran over its arena goes, as a scene's does":
    let settings = settingsOver("clock")
    let canvas = newImage(400, 240)
    settings.render(canvas)
    availableRenderBytesOverride = 600 * 1024
    systemJsSpilledForTest = true
    check renderMemoryReleaseHook(true)
    check takeInterpreterDiscards().reason == "alloc failed"
    check not settings.running

  test "a frame about to sleep lets it go like the others":
    let settings = settingsOver("clock")
    let canvas = newImage(400, 240)
    settings.render(canvas)
    check not settleIdleJsAppRuntimes(keep = false)
    check not settings.running
    check takeInterpreterDiscards().count == 0
