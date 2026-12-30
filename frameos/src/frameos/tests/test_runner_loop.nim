import std/[json, options, tables, sequtils, asyncdispatch, unittest, os, strutils, monotimes, times]
import pixie
import ../boot_guard
import ../config
import ../device_setup
import ../driver_render_hint
import ../runner
import ../event_loop
import ../scenes
import ../types
import ../channels
import ../local_access
import ../frame_access_key
import ../cloud/link_state
import ../cloud/device_flow
import ../loading_mark_panel
import ../cursor_panel
import ../driver_abi


type LogStore = ref object
  entries: seq[JsonNode]
  ## When each entry arrived, for a test that asks WHEN, not how long: a
  ## duration measured inside the runner shrinks on a loaded machine.
  at: seq[MonoTime]

type SavedBootGuardState = object
  hadState: bool
  state: string

let bootGuardPath = BOOT_GUARD_STATE_PATH
let bootGuardDir = parentDir(bootGuardPath)

proc saveBootGuardState(): SavedBootGuardState =
  result.hadState = fileExists(bootGuardPath)
  if result.hadState:
    result.state = readFile(bootGuardPath)

proc restoreBootGuardState(saved: SavedBootGuardState) =
  if saved.hadState:
    createDir(bootGuardDir)
    writeFile(bootGuardPath, saved.state)
  elif fileExists(bootGuardPath):
    removeFile(bootGuardPath)

proc resetBootGuardState() =
  if fileExists(bootGuardPath):
    removeFile(bootGuardPath)

proc testLogger(config: FrameConfig, store: LogStore): Logger =
  var logger = Logger(frameConfig: config, enabled: true)
  logger.log = proc(payload: JsonNode) =
    if logger.enabled:
      store.entries.add(payload)
      store.at.add(getMonoTime())
  logger.enable = proc() =
    logger.enabled = true
  logger.disable = proc() =
    logger.enabled = false
  logger

proc clearEventChannel() =
  while true:
    let (ok, _) = eventChannel.tryRecv()
    if not ok:
      break

proc waitUntil(condition: proc(): bool {.closure.}, steps = 120, stepMs = 5): bool =
  for _ in 0 ..< steps:
    if condition():
      return true
    waitFor sleepAsync(stepMs)
  condition()

proc hasEvent(store: LogStore, eventName: string): bool =
  store.entries.anyIt(it.kind == JObject and it.hasKey("event") and it["event"].kind == JString and
    it["event"].getStr() == eventName)

proc countEvent(store: LogStore, eventName: string): int =
  for entry in store.entries:
    if entry.kind == JObject and entry.hasKey("event") and entry["event"].kind == JString and
        entry["event"].getStr() == eventName:
      result += 1

proc failingInit(sceneId: SceneId, frameConfig: FrameConfig, logger: Logger, persistedState: JsonNode): FrameScene =
  raise newException(IOError, "network path unavailable")

proc fastInit(sceneId: SceneId, frameConfig: FrameConfig, logger: Logger, persistedState: JsonNode): FrameScene =
  FrameScene(
    id: sceneId,
    frameConfig: frameConfig,
    logger: logger,
    state: %*{},
    refreshInterval: 0.05,
    backgroundColor: parseHtmlColor("#ffffff")
  )

proc oneSecondInit(sceneId: SceneId, frameConfig: FrameConfig, logger: Logger, persistedState: JsonNode): FrameScene =
  FrameScene(
    id: sceneId,
    frameConfig: frameConfig,
    logger: logger,
    state: %*{},
    refreshInterval: 1.0,
    backgroundColor: parseHtmlColor("#ffffff")
  )

proc sixtySecondInit(sceneId: SceneId, frameConfig: FrameConfig, logger: Logger, persistedState: JsonNode): FrameScene =
  FrameScene(
    id: sceneId,
    frameConfig: frameConfig,
    logger: logger,
    state: %*{},
    refreshInterval: 60.0,
    backgroundColor: parseHtmlColor("#ffffff")
  )

# The panel the loading mark draws on, in place of /dev/fb0
# (frameos/loading_mark_panel): the mark thread writes it too.
const MarkPanelSide = 64
var markPanelBytes: array[MarkPanelSide * MarkPanelSide * 4, uint8]
var markPanelWrites = 0

proc slowInit(sceneId: SceneId, frameConfig: FrameConfig, logger: Logger, persistedState: JsonNode): FrameScene =
  ## A scene that takes a while to build: until the loading mark has drawn
  ## (five seconds at most), so the test does not race the mark thread.
  sleep(LoadingMarkDelayMs)
  for _ in 0 ..< 500:
    if atomicLoadN(markPanelWrites.addr, ATOMIC_SEQ_CST) > 0:
      break
    sleep(10)
  fastInit(sceneId, frameConfig, logger, persistedState)

proc markPanelRead(handle: cint, offset: int, dst: pointer, len: int): bool {.nimcall, gcsafe, raises: [].} =
  {.cast(gcsafe).}:
    copyMem(dst, markPanelBytes[offset].addr, len)
    true

proc markPanelWrite(handle: cint, offset: int, src: pointer, len: int): bool {.nimcall, gcsafe, raises: [].} =
  {.cast(gcsafe).}:
    copyMem(markPanelBytes[offset].addr, src, len)
    discard atomicInc(markPanelWrites)
    true

proc unusedRender(scene: FrameScene, context: ExecutionContext): Image =
  context.image

proc fastRender(scene: FrameScene, context: ExecutionContext): Image =
  context.image.fill(scene.backgroundColor)
  context.image

proc markDrawnRender(scene: FrameScene, context: ExecutionContext): Image =
  ## A render that takes a while: until the loading mark has drawn (five
  ## seconds at most), so the test does not race the mark thread.
  sleep(LoadingMarkDelayMs)
  for _ in 0 ..< 500:
    if atomicLoadN(markPanelWrites.addr, ATOMIC_SEQ_CST) > 0:
      break
    sleep(10)
  fastRender(scene, context)

var animationFrames = 0

proc lateAnimationRender(scene: FrameScene, context: ExecutionContext): Image =
  ## The first frame is quick (a scene's first pass counts as any other
  ## scene's), every one after it well over the mark's delay.
  inc animationFrames
  if animationFrames > 1:
    sleep(LoadingMarkDelayMs + 60)
  fastRender(scene, context)

# A render that switches the runner to another scene after a few: what a
# person (or the backend) does while a fast scene is showing.
var switchingRunner: RunnerThread
var switchingTo: SceneId
var switchAfterRenders = 0
var switchingRenders = 0

var glideRenders = 0

proc glidingRender(scene: FrameScene, context: ExecutionContext): Image =
  ## Three pictures of a glide, each asking for the next one at once, then rest.
  inc glideRenders
  if glideRenders <= 3:
    context.nextSleep = 0.01
  fastRender(scene, context)

proc switchingRender(scene: FrameScene, context: ExecutionContext): Image =
  inc switchingRenders
  if switchingRenders == switchAfterRenders and not switchingRunner.isNil:
    switchingRunner.currentSceneId = switchingTo
  fastRender(scene, context)

proc failingRender(scene: FrameScene, context: ExecutionContext): Image =
  raise newException(IOError, "network request failed")

suite "runner loop safety":
  test "render and message loops run one controlled cycle without hanging":
    clearEventChannel()

    var config = loadConfig()
    config.controlCode = ControlCode(
      enabled: false,
      position: "center",
      size: 0,
      padding: 0,
      offsetX: 0,
      offsetY: 0,
      qrCodeColor: parseHtmlColor("#000000"),
      backgroundColor: parseHtmlColor("#ffffff")
    )

    let store = LogStore(entries: @[])
    var runnerThread = RunnerThread(
      frameConfig: config,
      firstSceneId: getFirstSceneId(),
      lastRenderAt: 0.0,
      sleepFuture: none(Future[void]),
      isRendering: false,
      triggerRenderNext: false,
      logger: testLogger(config, store)
    )

    let renderLoop = runnerThread.startRenderLoop(maxCycles = 1)
    let messageLoop = runnerThread.startMessageLoop(maxIterations = 120)
    sendEvent("render", %*{}, eoHttpAdmin)

    waitFor renderLoop
    let sawRenderEvent = waitUntil(proc(): bool =
      store.entries.anyIt(it.kind == JObject and it.hasKey("event") and it["event"].kind == JString and it["event"].getStr() == "event:render")
    )
    waitFor messageLoop

    check renderLoop.finished
    check messageLoop.finished
    check runnerThread.lastRenderAt > 0.0
    check sawRenderEvent

  test "a driver asking for an earlier retry is called back without re-rendering":
    # The framebuffer waiting for a KMS modeset is the live example: without
    # the return channel it is re-probed only on the next scheduled pass, so a
    # frame on a long interval stays blank for an interval after a boot that
    # was seconds from working (frameos/driver_render_hint).
    #
    # What it must NOT do is shorten the scene's own schedule. The first
    # version did, and a headless frame on an hourly interval re-rendered
    # every 60 seconds forever — running the scene's apps, HTTP fetches and
    # image generation included — to produce a frame the driver already had.
    clearEventChannel()
    clearEarlierRenderRequest()

    let sceneId = "tests/runner/driver-retry".SceneId
    var uploaded = initTable[SceneId, ExportedInterpretedScene]()
    uploaded[sceneId] = ExportedInterpretedScene(
      name: "One second scene",
      publicStateFields: @[],
      persistedStateKeys: @[],
      init: oneSecondInit,
      render: fastRender,
      runEvent: proc (self: FrameScene, context: ExecutionContext): void = discard
    )
    updateUploadedScenes(uploaded)

    var config = loadConfig()
    config.controlCode = ControlCode(
      enabled: false,
      position: "center",
      size: 0,
      padding: 0,
      offsetX: 0,
      offsetY: 0,
      qrCodeColor: parseHtmlColor("#000000"),
      backgroundColor: parseHtmlColor("#ffffff")
    )

    let store = LogStore(entries: @[])
    var runnerThread = RunnerThread(
      frameConfig: config,
      firstSceneId: sceneId,
      lastRenderAt: 0.0,
      sleepFuture: none(Future[void]),
      isRendering: false,
      triggerRenderNext: false,
      logger: testLogger(config, store)
    )

    # Stands in for the driver: the runner reads the request off the same
    # thread-local slot whether a statically linked driver wrote it or the host
    # folded it back out of a `.so`.
    requestEarlierRender(0.25)
    # Two cycles: the first sleeps (and is where the callback happens), the
    # second breaks out before sleeping again.
    let loopStarted = getMonoTime()
    waitFor runnerThread.startRenderLoop(maxCycles = 2)

    # The scene keeps its own schedule — the whole point of the fix. The sleep
    # is the interval minus however long the pass took, so its length alone
    # depends on the machine (a loaded CI runner took over 100 ms and failed
    # "ms > 900"). Where it ENDS does not: logged at `at`, it runs out one
    # interval after the pass began, which is after `loopStarted`. Sleeping
    # only the 250 ms the driver asked for would end long before that.
    var sleeps = 0
    for i, entry in store.entries:
      if entry{"event"}.getStr() == "render:sleep":
        inc sleeps
        let loggedAfter = (store.at[i] - loopStarted).inNanoseconds.float / 1e9
        let sleepEndsAfter = loggedAfter + entry{"ms"}.getFloat() / 1000
        # The log rounds the sleep to a microsecond.
        check sleepEndsAfter >= 1.0 - 1e-5
    check sleeps == 1
    # Exactly one scene render per cycle, not one per driver callback.
    check countEvent(store, "render:done") == 2
    # Consumed, not left standing for the next pass.
    check takeEarlierRenderRequest().isNone

  test "a driver that keeps asking for an immediate retry is backed off":
    # A wedged waveshare library answered 0.0 after every callback and the
    # runner called it back every 0.3 s, logging each one, until a restart.
    var floor = 0.25
    var waits: seq[float] = @[]
    for _ in 0 ..< 12:
      waits.add(nextDriverRetrySeconds(0.0, floor))
    check waits[0] == 0.5
    check waits[1] == 1.0
    check waits[^1] == 60.0
    # The framebuffer's own probe backoff (2 s doubling to 60 s) stays above
    # the floor, so what it asks for is what it gets.
    floor = 0.25
    var probe = 2.0
    for _ in 0 ..< 8:
      check nextDriverRetrySeconds(probe, floor) == probe
      probe = min(probe * 2, 60.0)

  test "a driver request leaves a fast scene's schedule alone":
    clearEventChannel()
    clearEarlierRenderRequest()

    let fastSceneId = "tests/runner/driver-retry-fast".SceneId
    var fastUploaded = initTable[SceneId, ExportedInterpretedScene]()
    fastUploaded[fastSceneId] = ExportedInterpretedScene(
      name: "Fast scene",
      publicStateFields: @[],
      persistedStateKeys: @[],
      init: fastInit,
      render: fastRender,
      runEvent: proc (self: FrameScene, context: ExecutionContext): void = discard
    )
    updateUploadedScenes(fastUploaded)

    var config = loadConfig()
    config.controlCode = ControlCode(
      enabled: false,
      position: "center",
      size: 0,
      padding: 0,
      offsetX: 0,
      offsetY: 0,
      qrCodeColor: parseHtmlColor("#000000"),
      backgroundColor: parseHtmlColor("#ffffff")
    )

    let store = LogStore(entries: @[])
    var runnerThread = RunnerThread(
      frameConfig: config,
      firstSceneId: fastSceneId,
      lastRenderAt: 0.0,
      sleepFuture: none(Future[void]),
      isRendering: false,
      triggerRenderNext: false,
      logger: testLogger(config, store)
    )

    requestEarlierRender(30.0)
    waitFor runnerThread.startRenderLoop(maxCycles = 2)

    # A request far beyond the scene's own interval never fires inside the
    # sleep, and never delays the next render either.
    check not hasEvent(store, "render:driver:retry")
    for entry in store.entries:
      if entry{"event"}.getStr() == "render:sleep":
        check entry{"ms"}.getFloat() <= 50.0

  test "scene init errors render as scene errors and clear boot guard count":
    let savedBootGuardState = saveBootGuardState()
    let sceneId = "tests/runner/init-network-error".SceneId
    try:
      resetBootGuardState()
      discard registerBootCrash()
      var uploaded = initTable[SceneId, ExportedInterpretedScene]()
      uploaded[sceneId] = ExportedInterpretedScene(
        name: "Network init scene",
        publicStateFields: @[],
        persistedStateKeys: @[],
        init: failingInit,
        render: unusedRender,
        runEvent: proc (self: FrameScene, context: ExecutionContext): void = discard
      )
      updateUploadedScenes(uploaded)

      var config = loadConfig()
      config.controlCode = ControlCode(
        enabled: false,
        position: "center",
        size: 0,
        padding: 0,
        offsetX: 0,
        offsetY: 0,
        qrCodeColor: parseHtmlColor("#000000"),
        backgroundColor: parseHtmlColor("#ffffff")
      )

      let store = LogStore(entries: @[])
      var runnerThread = RunnerThread(
        frameConfig: config,
        firstSceneId: sceneId,
        lastRenderAt: 0.0,
        sleepFuture: none(Future[void]),
        isRendering: false,
        triggerRenderNext: false,
        logger: testLogger(config, store)
      )

      waitFor runnerThread.startRenderLoop(maxCycles = 1)

      check runnerThread.lastRenderAt > 0.0
      check hasEvent(store, "render:error:scene:init")
      check hasEvent(store, "render:done")
      check loadBootCrashCount() == 0
      check not runnerThread.scenes.hasKey(sceneId)
      let details = loadBootGuardFailureDetails()
      check details.sceneId.isSome and details.sceneId.get() == sceneId.string
      check details.error.isNone
    finally:
      updateUploadedScenes(initTable[SceneId, ExportedInterpretedScene]())
      restoreBootGuardState(savedBootGuardState)

  test "render signals are logged while fast render logging is paused":
    let sceneId = "tests/runner/fast-render".SceneId
    try:
      var uploaded = initTable[SceneId, ExportedInterpretedScene]()
      uploaded[sceneId] = ExportedInterpretedScene(
        name: "Fast render scene",
        publicStateFields: @[],
        persistedStateKeys: @[],
        init: fastInit,
        render: fastRender,
        runEvent: proc (self: FrameScene, context: ExecutionContext): void = discard
      )
      updateUploadedScenes(uploaded)

      var config = loadConfig()
      config.controlCode = ControlCode(
        enabled: false,
        position: "center",
        size: 0,
        padding: 0,
        offsetX: 0,
        offsetY: 0,
        qrCodeColor: parseHtmlColor("#000000"),
        backgroundColor: parseHtmlColor("#ffffff")
      )

      let store = LogStore(entries: @[])
      let logger = testLogger(config, store)
      var runnerThread = RunnerThread(
        frameConfig: config,
        firstSceneId: sceneId,
        lastRenderAt: 0.0,
        sleepFuture: none(Future[void]),
        isRendering: false,
        triggerRenderNext: false,
        logger: logger
      )

      waitFor runnerThread.startRenderLoop(maxCycles = 3)

      check countEvent(store, "render:pause") == 1
      # Cycles 1 and 2 log render:done; the pause kicks in at the end of
      # cycle 2, so cycle 3's render:done is suppressed.
      check countEvent(store, "render:done") == 2
      check not logger.enabled
    finally:
      updateUploadedScenes(initTable[SceneId, ExportedInterpretedScene]())

  test "a switch away from a fast scene logs the next scene's first render":
    # The pause was the fast scene's. The next scene's first render is what a
    # switch (a person, the backend, a deploy) waits to hear: on a Pi the
    # switch away from an animation used to go unlogged for ten seconds.
    let fastId = "tests/runner/fast-before-switch".SceneId
    let nextId = "tests/runner/after-switch".SceneId
    try:
      var uploaded = initTable[SceneId, ExportedInterpretedScene]()
      for id in [fastId, nextId]:
        uploaded[id] = ExportedInterpretedScene(
          name: id.string,
          publicStateFields: @[],
          persistedStateKeys: @[],
          init: fastInit,
          render: switchingRender,
          runEvent: proc (self: FrameScene, context: ExecutionContext): void = discard
        )
      updateUploadedScenes(uploaded)

      var config = loadConfig()
      config.controlCode = ControlCode(enabled: false, position: "center",
        qrCodeColor: parseHtmlColor("#000000"), backgroundColor: parseHtmlColor("#ffffff"))
      let store = LogStore(entries: @[])
      let logger = testLogger(config, store)
      var runnerThread = RunnerThread(
        frameConfig: config,
        firstSceneId: fastId,
        lastRenderAt: 0.0,
        sleepFuture: none(Future[void]),
        isRendering: false,
        triggerRenderNext: false,
        logger: logger
      )
      switchingRunner = runnerThread
      switchingTo = nextId
      switchAfterRenders = 3
      switchingRenders = 0

      waitFor runnerThread.startRenderLoop(maxCycles = 4)

      check countEvent(store, "render:pause") == 1
      var doneFor: seq[string]
      for entry in store.entries:
        if entry{"event"}.getStr() == "render:done":
          doneFor.add(entry{"sceneId"}.getStr())
      # The fast scene's third render falls in its pause; the next scene's
      # first is logged.
      check doneFor == @[fastId.string, fastId.string, nextId.string]
      check logger.enabled
      # What the pause hid is said when it ends: the one frame, whose it was.
      var said: seq[JsonNode]
      for entry in store.entries:
        if entry{"event"}.getStr() == "render:animation":
          said.add(entry)
      check said.len == 1
      if said.len == 1:
        check said[0]{"status"}.getStr() == "stop"
        check said[0]{"sceneId"}.getStr() == fastId.string
        check said[0]{"frames"}.getInt() == 1
        check said[0]{"fps"}.getFloat() > 0
    finally:
      switchingRunner = nil
      updateUploadedScenes(initTable[SceneId, ExportedInterpretedScene]())

  test "a scene that rests ends the log pause of its glide, and says what it drew":
    # A finger's scroll on a Pi is a burst of fast renders and then nothing for
    # an hour: its pause used to end at the next burst's first render.
    let sceneId = "tests/runner/glide".SceneId
    try:
      var uploaded = initTable[SceneId, ExportedInterpretedScene]()
      uploaded[sceneId] = ExportedInterpretedScene(
        name: "Glide",
        publicStateFields: @[],
        persistedStateKeys: @[],
        init: oneSecondInit,
        render: glidingRender,
        runEvent: proc (self: FrameScene, context: ExecutionContext): void = discard
      )
      updateUploadedScenes(uploaded)
      var config = loadConfig()
      config.controlCode = ControlCode(enabled: false, position: "center",
        qrCodeColor: parseHtmlColor("#000000"), backgroundColor: parseHtmlColor("#ffffff"))
      let store = LogStore(entries: @[])
      let logger = testLogger(config, store)
      var runnerThread = RunnerThread(
        frameConfig: config,
        firstSceneId: sceneId,
        lastRenderAt: 0.0,
        sleepFuture: none(Future[void]),
        isRendering: false,
        triggerRenderNext: false,
        logger: logger
      )
      glideRenders = 0

      waitFor runnerThread.startRenderLoop(maxCycles = 4)

      check glideRenders == 4
      check logger.enabled
      let said = store.entries.filterIt(it{"event"}.getStr() == "render:animation")
      check said.len == 1
      if said.len == 1:
        # Two logged, one while paused; the picture it rests on is no frame of it.
        check said[0]{"frames"}.getInt() == 1
        check said[0]{"status"}.getStr() == "stop"
    finally:
      updateUploadedScenes(initTable[SceneId, ExportedInterpretedScene]())

  test "activation control events are logged while render logging is paused":
    clearEventChannel()

    var config = loadConfig()
    let store = LogStore(entries: @[])
    let logger = testLogger(config, store)
    logger.disable()
    var runnerThread = RunnerThread(
      frameConfig: config,
      firstSceneId: getFirstSceneId(),
      lastRenderAt: 0.0,
      sleepFuture: none(Future[void]),
      isRendering: false,
      triggerRenderNext: false,
      logger: logger
    )

    let messageLoop = runnerThread.startMessageLoop(maxIterations = 2)
    sendEvent("setCurrentScene", %*{"sceneId": "tests/runner/missing-scene", "state": {"apiKey": "k-123"}},
      eoHttpAdmin)

    let finished = waitUntil(proc(): bool = messageLoop.finished, steps = 200, stepMs = 5)
    check finished
    if finished:
      waitFor messageLoop
    check hasEvent(store, "event:setCurrentScene")
    # Nobody knows the scene's secret fields: neither line says a value.
    check hasEvent(store, "dispatchEvent:error")
    for entry in store.entries:
      check "k-123" notin $entry
    check not logger.enabled

  test "setCurrentScene names an uploaded scene by its own id, or as an older client did":
    clearEventChannel()

    # Until 2026.10.18 the runtime registered every uploaded scene as
    # "uploaded/<id>"; a client written for one may still say so.
    let sceneId = "tests/runner/public-activation".SceneId
    try:
      var uploaded = initTable[SceneId, ExportedInterpretedScene]()
      uploaded[sceneId] = ExportedInterpretedScene(
        name: "Uploaded activation scene",
        publicStateFields: @[],
        persistedStateKeys: @[],
        init: fastInit,
        render: fastRender,
        runEvent: proc (self: FrameScene, context: ExecutionContext): void = discard
      )
      updateUploadedScenes(uploaded)

      var config = loadConfig()
      let store = LogStore(entries: @[])
      var runnerThread = RunnerThread(
        frameConfig: config,
        # Somewhere else, so the selection below is a switch.
        firstSceneId: "default".SceneId,
        lastRenderAt: 0.0,
        sleepFuture: none(Future[void]),
        isRendering: false,
        triggerRenderNext: false,
        logger: testLogger(config, store)
      )

      let messageLoop = runnerThread.startMessageLoop(maxIterations = 2)
      sendEvent("setCurrentScene", %*{"sceneId": "uploaded/" & sceneId.string}, eoHttpAdmin)

      let finished = waitUntil(proc(): bool = messageLoop.finished, steps = 200, stepMs = 5)
      check finished
      if finished:
        waitFor messageLoop
      check runnerThread.currentSceneId == sceneId
      check runnerThread.scenes.hasKey(sceneId)
      check not store.entries.anyIt(it.kind == JObject and
        it{"error"}.getStr("") == "Scene not found")
    finally:
      updateUploadedScenes(initTable[SceneId, ExportedInterpretedScene]())

  test "an uploaded scene stands in for the deployed scene with its id":
    clearEventChannel()

    # A preview of a deployed scene, or a provider's copy of a scene the frame
    # already had (`scenes_get`): one id, and the uploaded copy runs until the
    # uploaded set is replaced.
    let sceneId = "tests/runner/shadowed".SceneId
    let sceneJson = %*{"id": sceneId.string, "name": "Uploaded copy", "nodes": [], "edges": [],
                       "settings": {"execution": "interpreted"}}
    try:
      interpretedScenes[sceneId] = ExportedInterpretedScene(
        name: "Disk copy",
        publicStateFields: @[],
        persistedStateKeys: @[],
        init: fastInit,
        render: fastRender,
        runEvent: proc (self: FrameScene, context: ExecutionContext): void = discard
      )
      refreshExportedScenes()
      discard updateUploadedScenesFromPayload(%*{"scenes": [sceneJson]}, persistPayload = false)
      check getSceneDisplayName(sceneId).get() == "Uploaded copy"

      var config = loadConfig()
      let store = LogStore(entries: @[])
      var runnerThread = RunnerThread(
        frameConfig: config,
        # Somewhere else, so the selection below is a switch.
        firstSceneId: "default".SceneId,
        lastRenderAt: 0.0,
        sleepFuture: none(Future[void]),
        isRendering: false,
        triggerRenderNext: false,
        logger: testLogger(config, store)
      )
      let messageLoop = runnerThread.startMessageLoop(maxIterations = 2)
      sendEvent("setCurrentScene", %*{"sceneId": sceneId.string}, eoHttpAdmin)
      let finished = waitUntil(proc(): bool = messageLoop.finished, steps = 200, stepMs = 5)
      check finished
      if finished:
        waitFor messageLoop
      check runnerThread.currentSceneId == sceneId
      check runnerThread.scenes.hasKey(sceneId)

      # Replaced by another set, the id is the deployed scene again.
      discard updateUploadedScenesFromPayload(%*{"scenes": [
        {"id": "tests/runner/other", "name": "Other", "nodes": [], "edges": []}]}, persistPayload = false)
      check getSceneDisplayName(sceneId).get() == "Disk copy"
    finally:
      interpretedScenes.del(sceneId)
      updateUploadedScenes(initTable[SceneId, ExportedInterpretedScene]())

  test "a reboot event runs the detached system reboot and is not handed to the scene":
    clearEventChannel()

    # The scheduler fires `{event: "reboot"}` entries (the cloud-safe automatic
    # reboot) onto the same channel as everything else. The runner must run
    # the privileged reboot command itself rather than dispatch the event to
    # the scene, where it would be a silent no-op.
    var rebootCommands: seq[string] = @[]
    setSetupCommandRunnerForTest(proc(command: string): SetupCommandResult =
      rebootCommands.add(command)
      (output: "", exitCode: 0))
    try:
      var config = loadConfig()
      let store = LogStore(entries: @[])
      var runnerThread = RunnerThread(
        frameConfig: config,
        firstSceneId: getFirstSceneId(),
        lastRenderAt: 0.0,
        sleepFuture: none(Future[void]),
        isRendering: false,
        triggerRenderNext: false,
        logger: testLogger(config, store)
      )

      let messageLoop = runnerThread.startMessageLoop(maxIterations = 2)
      sendEvent("reboot", %*{}, eoHttpAdmin)

      let finished = waitUntil(proc(): bool = messageLoop.finished, steps = 200, stepMs = 5)
      check finished
      if finished:
        waitFor messageLoop
      check rebootCommands.len == 1
      if rebootCommands.len == 1:
        check rebootCommands[0].contains("systemctl reboot")
      check store.hasEvent("reboot")
    finally:
      resetSetupCommandRunnerForTest()

  test "a scene hears open every time it becomes current, and close carries nothing":
    # The catalog always offered "open" and "close"; for an interpreted scene
    # the runner never sent the first, and sent the second holding the NEXT
    # scene's setCurrentScene payload.
    clearEventChannel()
    let sceneA = "tests/runner/lifecycle-a".SceneId
    let sceneB = "tests/runner/lifecycle-b".SceneId
    var heard: seq[(string, string, string)] = @[]
    let record = proc (self: FrameScene, context: ExecutionContext): void =
      if context.event in ["open", "close", "setCurrentScene"]:
        heard.add((self.id.string, context.event, $context.payload))
    try:
      var uploaded = initTable[SceneId, ExportedInterpretedScene]()
      for sceneId in [sceneA, sceneB]:
        uploaded[sceneId] = ExportedInterpretedScene(
          name: sceneId.string,
          publicStateFields: @[],
          persistedStateKeys: @[],
          init: fastInit,
          render: fastRender,
          runEvent: record
        )
      updateUploadedScenes(uploaded)

      var config = loadConfig()
      config.controlCode = ControlCode(enabled: false, position: "center",
        qrCodeColor: parseHtmlColor("#000000"), backgroundColor: parseHtmlColor("#ffffff"))
      let store = LogStore(entries: @[])
      var runnerThread = RunnerThread(
        frameConfig: config,
        firstSceneId: sceneA,
        lastRenderAt: 0.0,
        sleepFuture: none(Future[void]),
        isRendering: false,
        triggerRenderNext: false,
        logger: testLogger(config, store)
      )

      let renderLoop = runnerThread.startRenderLoop(maxCycles = 12)
      let messageLoop = runnerThread.startMessageLoop(maxIterations = 400)
      let opens = proc (sceneId: SceneId): int =
        heard.countIt(it[0] == sceneId.string and it[1] == "open")

      check waitUntil(proc(): bool = opens(sceneA) == 1)
      sendEvent("setCurrentScene", %*{"sceneId": sceneB.string, "state": {"secret": "for B"}}, eoHttpAdmin)
      check waitUntil(proc(): bool = opens(sceneB) == 1)
      # Back to a scene that is still in memory: no init, but it is open again.
      sendEvent("setCurrentScene", %*{"sceneId": sceneA.string}, eoHttpAdmin)
      check waitUntil(proc(): bool = opens(sceneA) == 2)
      waitFor renderLoop
      # The loop only has to outlive the three waits above; the budget of 400
      # passes is for a slow runner, and idle passes are 200 ms each (a minute
      # of the Nim suite's run time when all of them ran).
      runnerThread.stopMessageLoop = true
      waitFor messageLoop

      check heard == @[
        (sceneA.string, "open", $(%*{"sceneId": sceneA.string})),
        (sceneA.string, "close", "{}"),
        (sceneB.string, "setCurrentScene", $(%*{"sceneId": sceneB.string, "state": {"secret": "for B"}})),
        (sceneB.string, "open", $(%*{"sceneId": sceneB.string})),
        (sceneB.string, "close", "{}"),
        (sceneA.string, "setCurrentScene", $(%*{"sceneId": sceneA.string})),
        (sceneA.string, "open", $(%*{"sceneId": sceneA.string})),
      ]
    finally:
      updateUploadedScenes(initTable[SceneId, ExportedInterpretedScene]())

  test "a scene the frame went to and left before it was drawn was open, and a switch that fails goes back":
    # docs/events.md "Lifecycle": `open` every time a scene becomes the current
    # one. The scene host says it at the switch (single_scene_host.nim), as on
    # an ESP32's desktop and in the preview. The runner used to say it from
    # its next render pass, so a scene the frame left again before that pass
    # heard "close" and never "open", and the scene it went back to none
    # either. A scene that cannot start is not gone to: a Pi still holds the
    # scene it showed, which is told it is open again (it heard "close").
    clearEventChannel()
    let sceneA = "tests/runner/host-a".SceneId
    let sceneB = "tests/runner/host-b".SceneId
    let broken = "tests/runner/host-broken".SceneId
    var heard: seq[(string, string)] = @[]
    let record = proc (self: FrameScene, context: ExecutionContext): void =
      if context.event in ["open", "close", "setCurrentScene"]:
        heard.add((self.id.string, context.event))
    try:
      var uploaded = initTable[SceneId, ExportedInterpretedScene]()
      for sceneId in [sceneA, sceneB]:
        uploaded[sceneId] = ExportedInterpretedScene(name: sceneId.string, publicStateFields: @[],
          persistedStateKeys: @[], init: sixtySecondInit, render: fastRender, runEvent: record)
      uploaded[broken] = ExportedInterpretedScene(name: broken.string, publicStateFields: @[],
        persistedStateKeys: @[], init: failingInit, render: unusedRender, runEvent: record)
      updateUploadedScenes(uploaded)

      var config = loadConfig()
      config.controlCode = ControlCode(enabled: false, position: "center",
        qrCodeColor: parseHtmlColor("#000000"), backgroundColor: parseHtmlColor("#ffffff"))
      let store = LogStore(entries: @[])
      var runnerThread = RunnerThread(
        frameConfig: config,
        firstSceneId: sceneA,
        lastRenderAt: 0.0,
        sleepFuture: none(Future[void]),
        isRendering: false,
        triggerRenderNext: false,
        logger: testLogger(config, store)
      )
      let renderLoop = runnerThread.startRenderLoop()
      let messageLoop = runnerThread.startMessageLoop()
      let opens = proc (sceneId: SceneId): int =
        heard.countIt(it[0] == sceneId.string and it[1] == "open")

      check waitUntil(proc(): bool = opens(sceneA) == 1)
      # Two switches with no render pass between them.
      sendEvent("setCurrentScene", %*{"sceneId": sceneB.string}, eoHttpAdmin)
      sendEvent("setCurrentScene", %*{"sceneId": sceneA.string}, eoHttpAdmin)
      check waitUntil(proc(): bool = opens(sceneA) == 2)
      check heard == @[
        (sceneA.string, "open"),
        (sceneA.string, "close"),
        (sceneB.string, "setCurrentScene"),
        (sceneB.string, "open"),
        (sceneB.string, "close"),
        (sceneA.string, "setCurrentScene"),
        (sceneA.string, "open"),
      ]
      check runnerThread.scenes.hasKey(sceneB) # still here, in its window

      heard.setLen(0)
      sendEvent("setCurrentScene", %*{"sceneId": broken.string}, eoHttpAdmin)
      check waitUntil(proc(): bool = opens(sceneA) == 1)
      check heard == @[(sceneA.string, "close"), (sceneA.string, "open")]
      check runnerThread.currentSceneId == sceneA
      check not runnerThread.scenes.hasKey(broken)
      check store.entries.anyIt(it{"event"}.getStr() == "event:error" and
        it{"error"}.getStr() == "network path unavailable")

      runnerThread.stopRenderLoop = true
      runnerThread.stopMessageLoop = true
      waitFor renderLoop
      waitFor messageLoop
    finally:
      updateUploadedScenes(initTable[SceneId, ExportedInterpretedScene]())

  test "a slow scene switch on a framebuffer shows the loading mark until its frame is pushed":
    clearEventChannel()
    let sceneA = "tests/runner/mark-a".SceneId
    let sceneB = "tests/runner/mark-b".SceneId
    let sceneC = "tests/runner/mark-c".SceneId
    for i in 0 ..< markPanelBytes.len:
      markPanelBytes[i] = uint8(i mod 251)
    let picture = markPanelBytes
    markPanelWrites = 0
    loadingMarkTestPanel = MarkPanel(io: MarkPanelIo(read: markPanelRead, write: markPanelWrite),
      lineLength: MarkPanelSide * 4, pixels: RgbMarkPixels,
      view: MarkView(panelWidth: MarkPanelSide, panelHeight: MarkPanelSide))
    try:
      var uploaded = initTable[SceneId, ExportedInterpretedScene]()
      for sceneId in [sceneA, sceneB, sceneC]:
        uploaded[sceneId] = ExportedInterpretedScene(name: sceneId.string, publicStateFields: @[],
          persistedStateKeys: @[], init: (if sceneId == sceneB: slowInit else: fastInit),
          render: fastRender, runEvent: proc (self: FrameScene, context: ExecutionContext): void = discard)
      updateUploadedScenes(uploaded)
      var config = loadConfig()
      config.device = "framebuffer"
      config.controlCode = ControlCode(enabled: false, position: "center",
        qrCodeColor: parseHtmlColor("#000000"), backgroundColor: parseHtmlColor("#ffffff"))
      let store = LogStore(entries: @[])
      var runnerThread = RunnerThread(frameConfig: config,
        firstSceneId: sceneA, lastRenderAt: 0.0, sleepFuture: none(Future[void]),
        isRendering: false, triggerRenderNext: false, logger: testLogger(config, store))
      let renderLoop = runnerThread.startRenderLoop(maxCycles = 30)
      let messageLoop = runnerThread.startMessageLoop(maxIterations = 400)
      check waitUntil(proc(): bool = runnerThread.scenes.hasKey(sceneA))
      # The scene's init holds the runner thread until the mark thread has
      # drawn (slowInit), and the push of B's first frame puts the picture
      # back and says how long the switch took. (When a quick switch shows
      # nothing is test_loading_mark.nim's, on a clock of its own.)
      sendEvent("setCurrentScene", %*{"sceneId": sceneB.string}, eoHttpAdmin)
      # (B's own mark: on a loaded machine a scene with nothing to wait for can
      # take its 200 ms too and show one, rightly. Waiting for any sent C off
      # before B had begun, and B's never came: CI, 2026-12-17.)
      proc marksOf(sceneId: SceneId): seq[JsonNode] =
        store.entries.filterIt(it{"event"}.getStr() == "render:loadingMark" and
          it{"sceneId"}.getStr() == sceneId.string)
      check waitUntil(proc(): bool = marksOf(sceneB).len > 0)
      check markPanelWrites > 0
      check waitUntil(proc(): bool = markPanelBytes == picture)
      # Back to a scene with nothing to wait for: it lands its switch too.
      sendEvent("setCurrentScene", %*{"sceneId": sceneC.string}, eoHttpAdmin)
      check waitUntil(proc(): bool = runnerThread.scenes.hasKey(sceneC) and
        runnerThread.currentSceneId == sceneC)
      # One for the switch, and none, whoever's, before its time.
      check marksOf(sceneB).len == 1
      for entry in store.entries:
        if entry{"event"}.getStr() == "render:loadingMark":
          check entry{"ms"}.getInt() >= LoadingMarkDelayMs
      waitFor renderLoop
      runnerThread.stopMessageLoop = true
      waitFor messageLoop
    finally:
      loadingMarkTestPanel = MarkPanel()
      updateUploadedScenes(initTable[SceneId, ExportedInterpretedScene]())

  proc runOnMarkPanel(scene: SceneId, init: proc (sceneId: SceneId, frameConfig: FrameConfig, logger: Logger,
      persistedState: JsonNode): FrameScene {.gcsafe, nimcall.}, render: proc (scene: FrameScene,
      context: ExecutionContext): Image {.gcsafe, nimcall.}, cycles: int): LogStore =
    ## `scene` rendered `cycles` times on a framebuffer with a panel of the
    ## test's, no switch involved. What it logged.
    clearEventChannel()
    for i in 0 ..< markPanelBytes.len:
      markPanelBytes[i] = uint8(i mod 251)
    markPanelWrites = 0
    loadingMarkTestPanel = MarkPanel(io: MarkPanelIo(read: markPanelRead, write: markPanelWrite),
      lineLength: MarkPanelSide * 4, pixels: RgbMarkPixels,
      view: MarkView(panelWidth: MarkPanelSide, panelHeight: MarkPanelSide))
    try:
      var uploaded = initTable[SceneId, ExportedInterpretedScene]()
      uploaded[scene] = ExportedInterpretedScene(name: scene.string, publicStateFields: @[],
        persistedStateKeys: @[], init: init, render: render,
        runEvent: proc (self: FrameScene, context: ExecutionContext): void = discard)
      updateUploadedScenes(uploaded)
      var config = loadConfig()
      config.device = "framebuffer"
      config.controlCode = ControlCode(enabled: false, position: "center",
        qrCodeColor: parseHtmlColor("#000000"), backgroundColor: parseHtmlColor("#ffffff"))
      result = LogStore(entries: @[])
      var runnerThread = RunnerThread(frameConfig: config,
        firstSceneId: scene, lastRenderAt: 0.0, sleepFuture: none(Future[void]),
        isRendering: false, triggerRenderNext: false, logger: testLogger(config, result))
      let renderLoop = runnerThread.startRenderLoop(maxCycles = cycles)
      let messageLoop = runnerThread.startMessageLoop(maxIterations = 400)
      waitFor renderLoop
      runnerThread.stopMessageLoop = true
      waitFor messageLoop
    finally:
      loadingMarkTestPanel = MarkPanel()
      updateUploadedScenes(initTable[SceneId, ExportedInterpretedScene]())

  test "a slow render shows the loading mark with no switch and nothing asking":
    let picture = block:
      var bytes = markPanelBytes
      for i in 0 ..< bytes.len:
        bytes[i] = uint8(i mod 251)
      bytes
    let store = runOnMarkPanel("tests/runner/mark-render".SceneId, sixtySecondInit, markDrawnRender, 1)
    check markPanelWrites > 0
    check markPanelBytes == picture
    check store.countEvent("render:loadingMark") == 1

  test "an animation's late frames do not blink the loading mark":
    animationFrames = 0
    let store = runOnMarkPanel("tests/runner/mark-animation".SceneId, fastInit, lateAnimationRender, 3)
    check animationFrames >= 3
    check markPanelWrites == 0
    check store.countEvent("render:loadingMark") == 0

  test "a mouse's cursor is drawn on the panel alone, and moving it runs no scene":
    clearEventChannel()
    for i in 0 ..< markPanelBytes.len:
      markPanelBytes[i] = uint8(17 + i mod 200) # never pure black or white
    let picture = markPanelBytes
    let panel = MarkPanel(io: MarkPanelIo(read: markPanelRead, write: markPanelWrite),
      lineLength: MarkPanelSide * 4, pixels: RgbMarkPixels,
      view: MarkView(panelWidth: MarkPanelSide, panelHeight: MarkPanelSide))
    cursorTestPanel = panel
    let sceneId = "tests/runner/mouse-cursor".SceneId
    try:
      var uploaded = initTable[SceneId, ExportedInterpretedScene]()
      uploaded[sceneId] = ExportedInterpretedScene(name: "Sixty second scene", publicStateFields: @[],
        persistedStateKeys: @[], init: sixtySecondInit, render: fastRender,
        runEvent: proc (self: FrameScene, context: ExecutionContext): void = discard)
      updateUploadedScenes(uploaded)
      var config = loadConfig()
      config.device = "framebuffer"
      config.controlCode = ControlCode(enabled: false, position: "center",
        qrCodeColor: parseHtmlColor("#000000"), backgroundColor: parseHtmlColor("#ffffff"))
      let store = LogStore(entries: @[])
      var runnerThread = RunnerThread(frameConfig: config,
        firstSceneId: sceneId, lastRenderAt: 0.0, sleepFuture: none(Future[void]),
        isRendering: false, triggerRenderNext: false, logger: testLogger(config, store))
      let renderLoop = runnerThread.startRenderLoop(maxCycles = 2)
      let messageLoop = runnerThread.startMessageLoop(maxIterations = 4000)
      check waitUntil(proc(): bool = store.countEvent("render:done") == 1, steps = 400)
      # No mouse yet: nothing on the panel but what the driver put there.
      check markPanelBytes == picture
      sendInputEvent(DriverInputEvent(kind: ord(dikPointerRel).cint, x: 5, y: 5))
      check waitUntil(proc(): bool = markPanelBytes != picture, steps = 400)
      check panelCursorDrawn()
      # Drawn without a render, and never into the stored frame.
      check store.countEvent("render:done") == 1
      let stored = getLastImageCopy().toContiguousSeq()
      check stored.allIt(it == stored[0])
      # Unplugged, the mouse takes it along and the picture is back, exactly.
      sendInputEvent(DriverInputEvent(kind: ord(dikPointerCancel).cint, deviceId: 4, pointerId: -1,
        pointerType: ord(dptMouse).cint))
      check waitUntil(proc(): bool = markPanelBytes == picture, steps = 400)
      check not panelCursorDrawn()
      check store.countEvent("render:done") == 1
      sendEvent("render", %*{}, eoHttpAdmin)
      check waitFor withTimeout(renderLoop, 5000)
      runnerThread.stopMessageLoop = true
      waitFor messageLoop
    finally:
      cursorTestPanel = MarkPanel()
      updateUploadedScenes(initTable[SceneId, ExportedInterpretedScene]())

  test "a key event is logged by name, never with what was typed":
    clearEventChannel()
    var config = loadConfig()
    let store = LogStore(entries: @[])
    var runnerThread = RunnerThread(
      frameConfig: config,
      firstSceneId: getFirstSceneId(),
      lastRenderAt: 0.0,
      sleepFuture: none(Future[void]),
      isRendering: false,
      triggerRenderNext: false,
      logger: testLogger(config, store)
    )
    let messageLoop = runnerThread.startMessageLoop(maxIterations = 6)
    sendEvent("keyDown", %*{"key": "KEY_P", "code": 25}, eoHttpAdmin)
    sendEvent("keyUp", %*{"key": "KEY_P", "code": 25}, eoHttpAdmin)
    sendEvent("wheel", %*{"deltaX": 0, "deltaY": 1}, eoHttpAdmin)
    sendEvent("gpio", %*{"pin": 5, "label": "A", "level": 0}, eoHttpAdmin)
    waitFor messageLoop

    check hasEvent(store, "event:keyDown")
    check hasEvent(store, "event:keyUp")
    check not hasEvent(store, "event:wheel")
    for entry in store.entries:
      if entry{"event"}.getStr().startsWith("event:key"):
        check not entry.hasKey("payload")
      check "KEY_P" notin $entry
    # Everything else keeps its payload: a dead button is debugged from it.
    check store.entries.anyIt(it{"event"}.getStr() == "event:gpio" and it{"payload"}{"pin"}.getInt() == 5)

  test "scene changes are logged while render logging is paused":
    let sceneId = "tests/runner/paused-scene-change".SceneId
    try:
      var uploaded = initTable[SceneId, ExportedInterpretedScene]()
      uploaded[sceneId] = ExportedInterpretedScene(
        name: "Paused scene change",
        publicStateFields: @[],
        persistedStateKeys: @[],
        init: fastInit,
        render: fastRender,
        runEvent: proc (self: FrameScene, context: ExecutionContext): void = discard
      )
      updateUploadedScenes(uploaded)

      var config = loadConfig()
      config.controlCode = ControlCode(
        enabled: false,
        position: "center",
        size: 0,
        padding: 0,
        offsetX: 0,
        offsetY: 0,
        qrCodeColor: parseHtmlColor("#000000"),
        backgroundColor: parseHtmlColor("#ffffff")
      )

      let store = LogStore(entries: @[])
      let logger = testLogger(config, store)
      logger.disable()
      var runnerThread = RunnerThread(
        frameConfig: config,
        firstSceneId: sceneId,
        lastRenderAt: 0.0,
        sleepFuture: none(Future[void]),
        isRendering: false,
        triggerRenderNext: false,
        logger: logger
      )

      waitFor runnerThread.startRenderLoop(maxCycles = 1)

      check hasEvent(store, "render:sceneChange")
      check not hasEvent(store, "render:done")
      check not logger.enabled
    finally:
      updateUploadedScenes(initTable[SceneId, ExportedInterpretedScene]())

  test "the first render after a boot or a reload is logged while render logging is paused":
    # docs/deploy-progress-contract.json: the control planes end a deploy's
    # progress bar on the first render:done after the boot or the reload.
    let sceneId = "tests/runner/paused-first-render".SceneId
    try:
      var uploaded = initTable[SceneId, ExportedInterpretedScene]()
      uploaded[sceneId] = ExportedInterpretedScene(
        name: "Paused first render",
        publicStateFields: @[],
        persistedStateKeys: @[],
        init: fastInit,
        render: fastRender,
        runEvent: proc (self: FrameScene, context: ExecutionContext): void = discard
      )
      updateUploadedScenes(uploaded)

      var config = loadConfig()
      config.controlCode = ControlCode(
        enabled: false,
        position: "center",
        size: 0,
        padding: 0,
        offsetX: 0,
        offsetY: 0,
        qrCodeColor: parseHtmlColor("#000000"),
        backgroundColor: parseHtmlColor("#ffffff")
      )

      let store = LogStore(entries: @[])
      let logger = testLogger(config, store)
      logger.disable()
      var runnerThread = RunnerThread(
        frameConfig: config,
        firstSceneId: sceneId,
        lastRenderAt: 0.0,
        sleepFuture: none(Future[void]),
        isRendering: false,
        triggerRenderNext: false,
        announceNextRender: true,
        logger: logger
      )

      waitFor runnerThread.startRenderLoop(maxCycles = 2)

      # The first render is announced, the second is paused like any other.
      check countEvent(store, "render:done") == 1
      check not runnerThread.announceNextRender
      check not logger.enabled
    finally:
      updateUploadedScenes(initTable[SceneId, ExportedInterpretedScene]())

  test "scene render errors do not update boot guard failure details":
    let savedBootGuardState = saveBootGuardState()
    try:
      resetBootGuardState()
      updateBootGuardFailureDetails(some("startup/scene"), some("Startup Scene"), some("startup crash"))

      var config = loadConfig()
      config.controlCode = ControlCode(
        enabled: false,
        position: "center",
        size: 0,
        padding: 0,
        offsetX: 0,
        offsetY: 0,
        qrCodeColor: parseHtmlColor("#000000"),
        backgroundColor: parseHtmlColor("#ffffff")
      )

      let store = LogStore(entries: @[])
      var runnerThread = RunnerThread(
        frameConfig: config,
        firstSceneId: "tests/runner/render-network-error".SceneId,
        lastRenderAt: 0.0,
        sleepFuture: none(Future[void]),
        isRendering: false,
        triggerRenderNext: false,
        logger: testLogger(config, store)
      )
      let scene = FrameScene(
        id: "tests/runner/render-network-error".SceneId,
        frameConfig: config,
        logger: runnerThread.logger,
        state: %*{},
        refreshInterval: 60.0,
        backgroundColor: parseHtmlColor("#ffffff")
      )
      let exported = ExportedScene(
        publicStateFields: @[],
        persistedStateKeys: @[],
        render: failingRender,
        runEvent: proc (self: FrameScene, context: ExecutionContext): void = discard
      )

      discard runnerThread.renderSceneImage(exported, scene)

      let details = loadBootGuardFailureDetails()
      check details.sceneId.isSome and details.sceneId.get() == "startup/scene"
      check details.sceneName.isSome and details.sceneName.get() == "Startup Scene"
      check details.error.isSome and details.error.get() == "startup crash"
      check hasEvent(store, "render:error")
    finally:
      restoreBootGuardState(savedBootGuardState)


proc lanAccessRunner(device: string, store: LogStore, sceneId: SceneId): RunnerThread =
  var config = loadConfig()
  config.device = device
  config.rotate = 0
  config.flip = ""
  config.controlCode = ControlCode(
    enabled: false,
    position: "center",
    size: 0,
    padding: 0,
    offsetX: 0,
    offsetY: 0,
    qrCodeColor: parseHtmlColor("#000000"),
    backgroundColor: parseHtmlColor("#ffffff")
  )
  RunnerThread(
    frameConfig: config,
    firstSceneId: sceneId,
    lastRenderAt: 0.0,
    sleepFuture: none(Future[void]),
    isRendering: false,
    triggerRenderNext: false,
    logger: testLogger(config, store)
  )

proc controlCodeRunner(device, access: string, store: LogStore, sceneId: SceneId): RunnerThread =
  result = lanAccessRunner(device, store, sceneId)
  result.frameConfig.controlCode = ControlCode(
    enabled: true,
    position: "center",
    size: 2,
    padding: 1,
    offsetX: 0,
    offsetY: 0,
    qrCodeColor: parseHtmlColor("#000000"),
    backgroundColor: parseHtmlColor("#ffffff")
  )
  result.frameConfig.frameAccess = access
  result.frameConfig.frameAccessKey = "the-access-key"
  result.configureOverlaysForTest()

proc sceneAlone(image: Image): bool =
  ## fastRender fills the canvas with one color: anything else was drawn over it.
  let pixels = image.toContiguousSeq()
  pixels.allIt(it == pixels[0])

suite "what is drawn over a scene for whoever stands at the frame":
  # The control QR holds the frame access key unless access is `public`, and
  # a cloud link code is the proof of standing at the panel. `GET /image`
  # needs only read access (everyone, on a `protected` frame), and the same
  # stored render goes to scene snapshots, the cloud's `image_get` and both
  # planes' previews: neither may be in it.
  setup:
    clearEventChannel()
    clearLocalAccessChallenge()
    clearLocalAccessCodeOnPanel()

  teardown:
    clearLocalAccessCodeOnPanel()

  test "a control QR with the access key in it is on the panel's copy only":
    for access in ["private", "protected"]:
      let sceneId = "tests/runner/control-code-keyed".SceneId
      let store = LogStore(entries: @[])
      var runnerThread = controlCodeRunner("framebuffer", access, store, sceneId)
      let scene = sixtySecondInit(sceneId, runnerThread.frameConfig, runnerThread.logger, %*{})
      let exported = ExportedScene(publicStateFields: @[], persistedStateKeys: @[],
        render: fastRender, runEvent: proc (self: FrameScene, context: ExecutionContext): void = discard)
      let (panel, _) = runnerThread.renderSceneImage(exported, scene)
      let stored = getLastImageCopy()
      check runnerThread.panelOverlayDrawn
      check sceneAlone(stored)
      check not sceneAlone(panel)

  test "a public frame's QR holds no key and stays in the render":
    let sceneId = "tests/runner/control-code-public".SceneId
    let store = LogStore(entries: @[])
    var runnerThread = controlCodeRunner("framebuffer", "public", store, sceneId)
    let scene = sixtySecondInit(sceneId, runnerThread.frameConfig, runnerThread.logger, %*{})
    let exported = ExportedScene(publicStateFields: @[], persistedStateKeys: @[],
      render: fastRender, runEvent: proc (self: FrameScene, context: ExecutionContext): void = discard)
    let (panel, _) = runnerThread.renderSceneImage(exported, scene)
    let stored = getLastImageCopy()
    check not runnerThread.panelOverlayDrawn
    check not sceneAlone(stored)
    check panel.toContiguousSeq() == stored.toContiguousSeq()

  test "a frame with no panel draws no keyed QR, and an upload's picture is its panel":
    let sceneId = "tests/runner/control-code-no-panel".SceneId
    let exported = ExportedScene(publicStateFields: @[], persistedStateKeys: @[],
      render: fastRender, runEvent: proc (self: FrameScene, context: ExecutionContext): void = discard)
    block webOnly:
      let store = LogStore(entries: @[])
      var runnerThread = controlCodeRunner("web_only", "private", store, sceneId)
      let scene = sixtySecondInit(sceneId, runnerThread.frameConfig, runnerThread.logger, %*{})
      let (output, _) = runnerThread.renderSceneImage(exported, scene)
      check not runnerThread.panelOverlayDrawn
      check sceneAlone(getLastImageCopy())
      check sceneAlone(output)
    block upload:
      let store = LogStore(entries: @[])
      var runnerThread = controlCodeRunner("http.upload", "private", store, sceneId)
      let scene = sixtySecondInit(sceneId, runnerThread.frameConfig, runnerThread.logger, %*{})
      let (output, _) = runnerThread.renderSceneImage(exported, scene)
      check runnerThread.panelOverlayDrawn
      check sceneAlone(getLastImageCopy())
      check not sceneAlone(output)

  test "the access key on the frame page: the render that shows it is stored nowhere":
    # docs/local-api.md. The page itself draws the key, so the whole render
    # stays off `GET /image`, an e-ink driver's own PNG of it included.
    let sceneId = "tests/runner/access-key".SceneId
    let exported = ExportedScene(publicStateFields: @[], persistedStateKeys: @[],
      render: fastRender, runEvent: proc (self: FrameScene, context: ExecutionContext): void = discard)
    let store = LogStore(entries: @[])
    var runnerThread = lanAccessRunner("framebuffer", store, sceneId)
    runnerThread.configureOverlaysForTest()
    let before = newImage(3, 3)
    before.fill(rgbx(1, 2, 3, 255))
    setLastImage(before)
    showAccessKey()
    try:
      let scene = sixtySecondInit(sceneId, runnerThread.frameConfig, runnerThread.logger, %*{})
      discard runnerThread.renderSceneImage(exported, scene)
      check runnerThread.panelOverlayDrawn
      check getLastImageCopy().width == 3
      hideAccessKey()
      discard runnerThread.renderSceneImage(exported, scene)
      check not runnerThread.panelOverlayDrawn
      check getLastImageCopy().width != 3
    finally:
      hideAccessKey()

  test "a cloud link code goes to the panel, and into the render only where there is no panel":
    let sceneId = "tests/runner/link-code".SceneId
    let exported = ExportedScene(publicStateFields: @[], persistedStateKeys: @[],
      render: fastRender, runEvent: proc (self: FrameScene, context: ExecutionContext): void = discard)
    let store = LogStore(entries: @[])
    var panelRunner = lanAccessRunner("framebuffer", store, sceneId)
    panelRunner.configureOverlaysForTest()
    var webRunner = lanAccessRunner("web_only", store, sceneId)
    webRunner.configureOverlaysForTest()
    # ./state/cloud_link.json is read relative to the working directory.
    let home = getCurrentDir()
    let dir = getTempDir() / ("frameos-link-code-test-" & $getCurrentProcessId())
    createDir(dir)
    setCurrentDir(dir)
    try:
      saveCloudLinkState(%*{"status": "connecting", "user_code": "ABCD-2345",
        "verification_uri": "https://cloud.example/device", "expires_epoch": int(epochTime()) + 600})
      check activeLinkCode().active
      block panel:
        let scene = sixtySecondInit(sceneId, panelRunner.frameConfig, panelRunner.logger, %*{})
        let (output, _) = panelRunner.renderSceneImage(exported, scene)
        check panelRunner.panelOverlayDrawn
        check sceneAlone(getLastImageCopy())
        check not sceneAlone(output)
      block noPanel:
        # The stored render is the only screen a `web_only` frame has.
        let scene = sixtySecondInit(sceneId, webRunner.frameConfig, webRunner.logger, %*{})
        let (output, _) = webRunner.renderSceneImage(exported, scene)
        check not webRunner.panelOverlayDrawn
        check not sceneAlone(getLastImageCopy())
        check not sceneAlone(output)
    finally:
      saveCloudLinkState(%*{"status": "disconnected"})
      check not activeLinkCode().active
      setCurrentDir(home)
      removeDir(dir)

suite "the local network access code on the panel":
  setup:
    clearEventChannel()
    clearLocalAccessChallenge()
    clearLocalAccessCodeOnPanel()

  teardown:
    clearLocalAccessChallenge()
    clearLocalAccessCodeOnPanel()

  test "the code is drawn on the panel's copy only, never the stored image":
    let sceneId = "tests/runner/lan-access-overlay".SceneId
    let store = LogStore(entries: @[])
    var runnerThread = lanAccessRunner("framebuffer", store, sceneId)
    let scene = sixtySecondInit(sceneId, runnerThread.frameConfig, runnerThread.logger, %*{})
    let exported = ExportedScene(publicStateFields: @[], persistedStateKeys: @[],
      render: fastRender, runEvent: proc (self: FrameScene, context: ExecutionContext): void = discard)

    let code = startLocalAccessChallenge().code
    let (panel, _) = runnerThread.renderSceneImage(exported, scene)
    let stored = getLastImageCopy()
    check runnerThread.localAccessDrawn
    check runnerThread.localAccessShownFor == "Local network access code\n" & code
    check panel.width == stored.width and panel.height == stored.height
    # The stored image (GET /image, snapshots, image_get) is the scene alone.
    let storedPixels = stored.toContiguousSeq()
    check storedPixels.allIt(it == storedPixels[0])
    check panel.toContiguousSeq() != storedPixels

    # The error screen of a failing scene carries it too, or the ceremony
    # could not be finished on a broken scene.
    let failing = ExportedScene(publicStateFields: @[], persistedStateKeys: @[],
      render: failingRender, runEvent: proc (self: FrameScene, context: ExecutionContext): void = discard)
    let (errorPanel, _) = runnerThread.renderSceneImage(failing, scene)
    check runnerThread.localAccessDrawn
    check errorPanel.toContiguousSeq() != getLastImageCopy().toContiguousSeq()

  test "a frame without a panel never draws it, so it cannot ride an upload":
    let sceneId = "tests/runner/lan-access-no-panel".SceneId
    for device in ["web_only", "http.upload"]:
      let store = LogStore(entries: @[])
      var runnerThread = lanAccessRunner(device, store, sceneId)
      let scene = sixtySecondInit(sceneId, runnerThread.frameConfig, runnerThread.logger, %*{})
      let exported = ExportedScene(publicStateFields: @[], persistedStateKeys: @[],
        render: fastRender, runEvent: proc (self: FrameScene, context: ExecutionContext): void = discard)
      discard startLocalAccessChallenge()
      let (output, _) = runnerThread.renderSceneImage(exported, scene)
      check not runnerThread.localAccessDrawn
      check runnerThread.localAccessShownFor == ""
      check output.toContiguousSeq() == getLastImageCopy().toContiguousSeq()

  test "the end of a challenge repaints at once, without the code":
    let sceneId = "tests/runner/lan-access-repaint".SceneId
    var uploaded = initTable[SceneId, ExportedInterpretedScene]()
    uploaded[sceneId] = ExportedInterpretedScene(
      name: "Sixty second scene",
      publicStateFields: @[],
      persistedStateKeys: @[],
      init: sixtySecondInit,
      render: fastRender,
      runEvent: proc (self: FrameScene, context: ExecutionContext): void = discard
    )
    updateUploadedScenes(uploaded)
    try:
      let store = LogStore(entries: @[])
      var runnerThread = lanAccessRunner("framebuffer", store, sceneId)
      let code = startLocalAccessChallenge().code
      # Two cycles: the first draws the code and sleeps its 60 s, the second
      # is the repaint the end of the challenge must cause.
      let loop = runnerThread.startRenderLoop(maxCycles = 2)
      check waitUntil(proc(): bool = countEvent(store, "render:done") == 1, steps = 400)
      check runnerThread.localAccessDrawn
      # The image sinks know a code went to the panel.
      check localAccessPanelMark().shown
      # Matched, five wrong tries, expired: each clears the challenge.
      clearLocalAccessChallenge()
      check waitFor withTimeout(loop, 5000)
      check countEvent(store, "render:done") == 2
      check hasEvent(store, "render:localAccessCode")
      check not runnerThread.localAccessDrawn
      check not localAccessPanelMark().shown
      for entry in store.entries:
        check code notin $entry
    finally:
      updateUploadedScenes(initTable[SceneId, ExportedInterpretedScene]())

suite "a locked frame's picture on a Pi":
  # docs/buttons.md "The screen lock": the runner's own locked pass.
  setup:
    clearEventChannel()

  test "the scene it shows is faded and asleep, or left as it is as its own lock screen":
    let sceneId = "tests/runner/locked".SceneId
    let store = LogStore(entries: @[])
    var runnerThread = lanAccessRunner("web_only", store, sceneId)
    let scene = sixtySecondInit(sceneId, runnerThread.frameConfig, runnerThread.logger, %*{})
    scene.backgroundColor = parseHtmlColor("#000000")
    let exported = ExportedScene(publicStateFields: @[], persistedStateKeys: @[],
      render: fastRender, runEvent: proc (self: FrameScene, context: ExecutionContext): void = discard)
    let events = runnerThread.sceneEvents
    proc lock(payload: JsonNode) =
      events.enqueue(eoHttpWrite, "screenLock", payload)
      discard events.drain()
    let (plain, own) = runnerThread.renderSceneImage(exported, scene)
    check plain[0, 0].r == 0 and own < 0
    lock(%*{})
    check events.locked
    let (faded, asleep) = runnerThread.renderSceneImage(exported, scene)
    check faded[0, 0].r in 120'u8 .. 135'u8
    check asleep > 86000
    lock(%*{})
    check not events.locked
    # The scene showing as its own lock screen: as it draws itself, at its
    # own pace (sixty seconds here, which is the floor too).
    lock(%*{"scene": sceneId.string})
    check events.locked
    let (kept, pace) = runnerThread.renderSceneImage(exported, scene)
    check kept[0, 0].r == 0
    check pace > 59 and pace <= 60
    lock(%*{})
