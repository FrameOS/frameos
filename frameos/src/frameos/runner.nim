import json, pixie, times, options, asyncdispatch, strformat, strutils
import std/monotimes
import std/atomics
import apps/render/image/app as render_imageApp
import apps/render/text/app as render_textApp
import apps/data/qr/app as data_qrApp

import frameos/apps
import frameos/channels
import frameos/config
from frameos/cpu_mode_linux import applyCpuMode
import frameos/device_setup
import frameos/event_log
import frameos/event_loop
import frameos/single_scene_host
from frameos/input_state import initInputState
import frameos/interpreter
from frameos/layout_choice import takeAskedLayout
from frameos/js_runtime/app_runtime import pumpJsAsync, nextJsAsyncMs, markVideoPlaneScenesDue, videoOnPlane, asyncPumped,
  stopSceneSoundsUnless
import frameos/sound
import frameos/display_detect
import frameos/panel_canvas
import frameos/panel_shape
import frameos/recording_mark
import frameos/driver_render_hint
import frameos/render_stats
import frameos/scene_snapshot_writer
import frameos/local_access
from frameos/frame_access_key import accessKeyShowing
from frameos/events_gen import SceneSettingsId
import frameos/loading_mark_panel
import frameos/cursor_panel
import frameos/video/planes
import frameos/cloud/device_flow
import frameos/cloud/link_state
import frameos/logger
import frameos/metrics
import frameos/types
import frameos/utils/asset_colors
import frameos/utils/dither
import frameos/utils/image
import frameos/utils/time
import frameos/scenes
import frameos/scene_switcher_linux
from frameos/scene_listing import isBuiltInScene, listingItem
from frameos/scene_rhythm import rhythmCanvasGeneration, rhythmAwaited
from frameos/js_runtime/app_runtime import windowSceneListing
import frameos/boot_guard
import frameos/runtime_diagnostics
from frameos/upgrade import UpgradeLogWatcher, initUpgradeLogWatcher, poll
import frameos/utils/memory
import frameos/watchdog
import frameos/scene_background
import frameos/screen_lock

import drivers/drivers as drivers

type
  RunnerThread* = ref object
    frameConfig*: FrameConfig
    logger*: Logger
    ## The scene the frame starts on. From then on the frame's scene is the
    ## host's (`currentSceneId`).
    firstSceneId*: SceneId
    ## The owner of this frame's scenes, their windows and their lifetime
    ## (frameos/single_scene_host.nim), and with it the scene event
    ## dispatcher. Made on first use (`sceneHost`) and the runner thread's
    ## alone.
    host: SingleSceneHost
    lastRenderAt*: float
    ## The `colors` block as last parsed (runner.refreshFrameColorSettings).
    frameColorSettingsText*: string
    sleepFuture*: Option[Future[void]]
    isRendering*: bool = false
    triggerRenderNext*: bool = false
    forceSceneReload*: bool = false
    ## The next render:done is logged even while fast-render logging is
    ## paused: the first render after a boot or a reload is the line the
    ## control planes end a deploy's progress bar on
    ## (docs/deploy-progress-contract.json). Set at start and by `reload`.
    announceNextRender*: bool = false
    ## Ends startMessageLoop at its next pass. The runtime never sets it; a
    ## test that is done with the loop does, instead of letting a generous
    ## `maxIterations` run out at the loop's idle pace (200 ms a pass).
    stopMessageLoop*: bool = false
    ## Ends startRenderLoop after the pass at hand, its sleep cut short, the
    ## same way: a test done with the loop sets it, rather than waiting out
    ## `maxCycles` at the scenes' own pace.
    stopRenderLoop*: bool = false
    controlCodeRender*: AppRoot
    controlCodeData*: AppRoot
    localAccessRender*: AppRoot
    ## The local network access code text (local_access.localAccessPanelText) the last
    ## render was made for, "" for none; the sleep loop repaints when what
    ## should be on the panel stops matching it. Runner thread only.
    localAccessShownFor*: string
    ## Whether that render actually carries the code (drawing it can fail).
    localAccessDrawn*: bool
    # The control QR (where it holds the frame access key) or a cloud link
    # code went onto the panel's copy of the last render, after it was stored:
    # the image sinks answer from the stored render while it is up.
    panelOverlayDrawn*: bool
    # The recording mark went onto the panel's copy of the last render
    # (docs/audio.md "Privacy"): the next pass after nothing hears takes it
    # away. Runner thread only.
    recordingMarkDrawn*: bool
    linkCodeRender*: AppRoot
    linkCodeQrRender*: AppRoot
    linkCodeQrData*: AppRoot
    # data/qr regenerates on every get(); cache the rendered image keyed on
    # the payload so a pending link code costs one QR render, not one per frame.
    linkCodeQrImage*: Image
    linkCodeQrKey*: string

proc sceneHost*(self: RunnerThread): SingleSceneHost
proc presentCursor(self: RunnerThread)

proc sceneEvents*(self: RunnerThread): EventLoop =
  ## This runner's dispatcher, the host's: every other thread reaches it
  ## through `eventChannel`.
  self.sceneHost.events

proc currentSceneId*(self: RunnerThread): SceneId =
  ## The frame's scene: the one in front, running or about to.
  self.sceneHost.sceneId.get(SceneId(""))

proc `currentSceneId=`*(self: RunnerThread, sceneId: SceneId) =
  ## The frame's scene named with no switch made (the scene it had is gone
  ## from the frame, a reload): nothing is said to the one left, which stays
  ## in its window (single_scene_host.leaveQuietly).
  self.sceneHost.leaveQuietly(sceneId)

# How fast must a scene render to be condidered fast. Two in a row pauses logging for 10s.
const FAST_SCENE_CUTOFF_SECONDS = 0.5
const RENDER_LOG_PAUSE_SECONDS = 10
const INKY_FAST_RENDER_THRESHOLD_MS = 2.0
const SCENE_INIT_ERROR_REFRESH_SECONDS = 60.0
const SCENE_INIT_ERROR_STATE_KEY = "__frameosSceneInitError"
const DRIVER_IDLE_TURN_OFF_HEARTBEAT_SECONDS = 60
# Floor for a driver's "call me back sooner" request. A driver asking for 0
# would otherwise turn the render loop into a spin.
const DRIVER_RETRY_MIN_SECONDS = 0.25
# The floor doubles with every retry in a row, up to this. A driver that keeps
# asking for 0 is broken, not about to draw: a wedged waveshare library did
# that every 0.3 s for at least 14 hours, and its log lines pushed everything
# else out of the frame's log (2026-10-12). The framebuffer's own 2 s, 4 s, 8 s… probe
# backoff stays above this floor and is unchanged by it.
const DRIVER_RETRY_MAX_SECONDS = 60.0

proc nextDriverRetrySeconds*(requested: float, floor: var float): float =
  ## The wait before the next driver callback, for a driver that asked for
  ## another one `requested` seconds out. `floor` starts at
  ## DRIVER_RETRY_MIN_SECONDS for each sleep and doubles here per retry.
  floor = min(floor * 2, DRIVER_RETRY_MAX_SECONDS)
  max(requested, floor)

proc pushToPanel(image: Image, rotation: int, markSwitch = -1) =
  ## Every push to the display driver. The generation is odd for as long as
  ## the driver has the picture, and `GET /image` caches nothing meanwhile
  ## (channels.nim). `image` is the frame as the scene drew it, `rotation`
  ## frame.json's `rotate`: the driver turns it as it stages its rows when it
  ## can, drivers.render turns it first when it cannot. The loading mark is
  ## off the panel while the driver writes, and a frame rendered for the
  ## newest scene switch (`markSwitch`) ends it (frameos/loading_mark_panel).
  ## So is the mouse cursor, drawn back over the new picture after
  ## (frameos/cursor_panel): the driver's copy of the panel never has it.
  noteDriverRenderStarted()
  try:
    withLoadingMarkAway(markSwitch):
      putCursorAway()
      try:
        drivers.render(image, rotation)
      finally:
        putCursorBack()
  finally:
    noteDriverRendered()

proc beginSceneLoading(self: RunnerThread) =
  ## A new picture is on its way, from a switch or a render: on a fast panel
  ## the loading mark shows if it takes a while (frameos/loading_mark). A
  ## switch calls this before the new scene's init, which is part of the wait.
  discard beginLoadingMark(self.frameConfig.device, self.frameConfig.rotate, self.frameConfig.flip)

# -------- The runner's wake
# Both loops below sleep in slices and used to notice an event or a render
# request only when a slice ended. A producer on another thread triggers the
# AsyncEvent channels.nim made (wakeRunner), the dispatcher on this thread
# calls wakeRenderLoop, and either ends every sleepOrWake in progress.
var
  runnerWakeInstalled {.threadvar.}: bool
  runnerWakeWaiters {.threadvar.}: seq[Future[void]]
  runnerWakePending {.threadvar.}: bool

proc wakeRenderLoop*() =
  ## Ends the loops' sleeps now; a wake with nobody asleep ends the next one.
  if runnerWakeWaiters.len == 0:
    runnerWakePending = true
    return
  let waiters = runnerWakeWaiters
  runnerWakeWaiters.setLen(0)
  for waiter in waiters:
    if not waiter.finished:
      waiter.complete()

proc consumeRunnerWake() =
  ## The loop is about to look at the channels: a wake from before this
  ## point is answered by that look. One that comes after it still ends
  ## the next sleep (runnerWakePending).
  runnerWakePending = false

proc ensureRunnerWake() =
  if runnerWakeInstalled:
    return
  runnerWakeInstalled = true
  let event = initRunnerWake()
  addEvent(event, proc (fd: AsyncFD): bool =
    wakeRenderLoop()
    false) # stays registered

proc sleepOrWake(ms: int): Future[void] {.async.} =
  ## sleepAsync(ms), ended early by wakeRunner (another thread queued an event
  ## or an input) or wakeRenderLoop (this thread asked for a render).
  ensureRunnerWake()
  if runnerWakePending:
    runnerWakePending = false
    return
  let waiter = newFuture[void]("runner.sleepOrWake")
  runnerWakeWaiters.add waiter
  await waiter or sleepAsync(max(ms, 1))
  if not waiter.finished:
    # The slice ended first: forget the waiter, or idle hours would pile
    # them up until the next wake.
    let at = runnerWakeWaiters.find(waiter)
    if at >= 0:
      runnerWakeWaiters.del(at)
    waiter.complete()

# How frequently we announce a new render via websockets
const SERVER_RENDER_DELAY_SECONDS = 1.0
const RENDER_SLEEP_SLICE_MS = 100.0
# The sleep slice while a mouse cursor is on the panel: how often it can move.
const CURSOR_SLEEP_SLICE_MS = 33.0

var thread: Thread[(FrameConfig, Logger, Option[SceneId])]

proc logSignal(self: RunnerThread, payload: JsonNode) =
  let wasEnabled = self.logger.enabled
  if not wasEnabled:
    self.logger.enable()
  self.logger.log(payload)
  if not wasEnabled:
    self.logger.disable()

type RenderLogPause = object
  ## A scene that renders fast twice in a row gets ten seconds without its
  ## render lines, which would fill the log. What was drawn meanwhile is
  ## counted, and `render:animation` says it when the log comes back: the
  ## ESP32's line of that name (fos_client.c `log_animation`), and without it
  ## a frame rate could only be guessed from the two frames logged between
  ## two pauses (Cloud-W's DVD logo bounce read as 18, 28.7 and 21 fps in
  ## three runs of the hardware bench, 2026-12-14).
  fastRenders: int          # in a row, before the pause
  resumeAt: Option[MonoTime]
  sceneId: SceneId          # whose frames these are
  since, lastFrameAt: MonoTime
  frames: int               # drawn while paused
  totalMs, maxMs, periodMs: float

proc resumeRenderLog(self: RunnerThread, pause: var RenderLogPause, status: string) =
  ## The log back on, with a line for the frames it missed. `status`: "running"
  ## while the scene goes on, "stop" when it is over, rests or had a frame that
  ## was not fast (the ESP32's words).
  if pause.resumeAt.isSome:
    self.logger.enable()
    let seconds = durationToSeconds(pause.lastFrameAt - pause.since)
    if pause.frames > 0 and seconds > 0:
      self.logger.log(%*{
        "event": "render:animation",
        "status": status,
        "sceneId": pause.sceneId.string,
        "frames": pause.frames,
        "seconds": round(seconds, 1),
        "fps": round(pause.frames.float / seconds, 1),
        "avgMs": round(pause.totalMs / pause.frames.float),
        "maxMs": round(pause.maxMs),
        "periodMs": round(pause.periodMs),
      })
  pause = RenderLogPause()

proc noteFastRender(self: RunnerThread, pause: var RenderLogPause, sceneId: SceneId,
                    elapsedSeconds, periodSeconds: float) =
  let now = getMonoTime()
  if pause.resumeAt.isSome:
    inc pause.frames
    pause.lastFrameAt = now
    pause.totalMs += elapsedSeconds * 1000
    pause.maxMs = max(pause.maxMs, elapsedSeconds * 1000)
    pause.periodMs = periodSeconds * 1000
    return
  inc pause.fastRenders
  if pause.fastRenders == 2:
    # TODO: capture logs per _scene_ and log if slow
    # `summary`: a render:animation line follows (tools/frame-bench linux.py).
    self.logger.log(%*{"event": "render:pause", "summary": true,
      "message": "Rendering fast. Pausing all scene render logs for 10 seconds."})
    self.logger.disable()
    pause.sceneId = sceneId
    pause.since = now
    pause.lastFrameAt = now
    pause.resumeAt = some(now + initDuration(seconds = RENDER_LOG_PAUSE_SECONDS))

proc renderSceneInitError(scene: FrameScene, context: ExecutionContext): Image =
  let message = scene.state{SCENE_INIT_ERROR_STATE_KEY}.getStr("Scene failed to start.")
  context.image = renderError(context.image.width, context.image.height, message)
  context.image

proc initSceneInitErrorScene(sceneId: SceneId, frameConfig: FrameConfig, logger: Logger, error: string): FrameScene =
  let sceneName = getSceneDisplayName(sceneId)
  let label = if sceneName.isSome: sceneName.get() else: sceneId.string
  FrameScene(
    id: sceneId,
    frameConfig: frameConfig,
    logger: logger,
    state: %*{SCENE_INIT_ERROR_STATE_KEY: &"Scene \"{label}\" failed to start.\n\n{error}"},
    refreshInterval: SCENE_INIT_ERROR_REFRESH_SECONDS,
    backgroundColor: parseHtmlColor("#ffffff")
  )

proc sceneInitErrorExport(): ExportedScene =
  ExportedScene(
    publicStateFields: @[],
    persistedStateKeys: @[],
    render: renderSceneInitError,
    runEvent: proc (self: FrameScene, context: ExecutionContext): void = discard,
    init: proc (sceneId: SceneId, frameConfig: FrameConfig, logger: Logger, persistedState: JsonNode): FrameScene =
      initSceneInitErrorScene(sceneId, frameConfig, logger, "Scene failed to start.")
  )

proc configureLocalAccessOverlay(self: RunnerThread) =
  ## Always built, unlike the control code: a presence challenge can be raised
  ## at any moment and the code has to be on screen for the ceremony to work.
  self.localAccessRender = render_textApp.App(nodeName: "render/text", nodeId: -2.NodeId,
    frameConfig: self.frameConfig, appConfig: render_textApp.AppConfig(
    text: "",
    richText: "disabled",
    inputImage: none(Image),
    position: "center",
    vAlign: "middle",
    offsetX: 0.0,
    offsetY: 0.0,
    padding: 16.0,
    # Black on the white band drawLocalAccessCode puts behind it: what an
    # e-ink panel shows most crisply, whatever the scene underneath.
    fontColor: parseHtmlColor("#000000"),
    fontSize: 32.0 * panelScale(self.frameConfig),
    borderColor: parseHtmlColor("#ffffff"),
    borderWidth: 0,
    overflow: "fit-bounds",
  ))

proc localAccessPanelWanted(self: RunnerThread): string =
  ## The local network access code text that should be on the panel now, "" for none.
  ## Never on a frame without a physical panel (local_access.nim,
  ## localAccessPanelDevice): there the code would only ride an upload or a
  ## browser, which is exactly where it must not go.
  if localAccessPanelDevice(self.frameConfig.device): localAccessPanelText() else: ""

proc drawLocalAccessCode(self: RunnerThread, image: Image, text: string): bool =
  ## Draws `text` over `image`, the panel's copy only — the caller has stored
  ## the render already (setLastImage copies). True when the code is on it.
  if text.len == 0 or image.isNil:
    return false
  try:
    if self.localAccessRender.isNil:
      self.configureLocalAccessOverlay()
    # A white band across the middle, ruled off above and below, so the code
    # reads from across the room over any scene and survives the dither.
    let fontSize = render_textApp.App(self.localAccessRender).appConfig.fontSize.float32
    let bandHeight = min(image.height.float32, fontSize * 2.6'f32 + 32'f32)
    let top = (image.height.float32 - bandHeight) / 2
    let rule = max(2'f32, fontSize / 12)
    let ctx = newContext(image)
    ctx.fillStyle = rgba(0, 0, 0, 255)
    ctx.fillRect(rect(0, top - rule, image.width.float32, bandHeight + rule * 2))
    ctx.fillStyle = rgba(255, 255, 255, 255)
    ctx.fillRect(rect(0, top, image.width.float32, bandHeight))
    let context = ExecutionContext(image: image, hasImage: true, event: "render",
      payload: %*{}, loopIndex: 0, loopKey: ".", nextSleep: -1)
    render_textApp.App(self.localAccessRender).appConfig.text = text
    render_textApp.App(self.localAccessRender).run(context)
    true
  except Exception as e:
    self.logSignal(%*{"event": "render:localAccessCode:error", "error": e.msg})
    false

proc drawRecordingMark(image: Image, round: bool): bool =
  ## While anything hears (a recording), a red dot in a white ring in the
  ## picture's top right (docs/audio.md "Privacy"): drawn after the render is
  ## stored and after every scene, so no scene covers or hides it. True when
  ## it is on the picture.
  if image.isNil or not recording():
    return false
  image.paintRecordingMark(round)
  if image.isPanelCanvas:
    notePanelCanvasWritten()
  true

proc configureLinkCodeOverlay(self: RunnerThread) =
  ## Always built, like the presence-code overlay: a device-flow link can be
  ## started at any moment (admin page, setup portal queue) and the code has
  ## to be on the panel for the possession ceremony to mean anything.
  self.linkCodeRender = render_textApp.App(nodeName: "render/text", nodeId: -3.NodeId,
    frameConfig: self.frameConfig, appConfig: render_textApp.AppConfig(
    text: "",
    richText: "disabled",
    inputImage: none(Image),
    position: "center",
    vAlign: "top",
    offsetX: 0.0,
    offsetY: 0.0,
    padding: 16.0,
    fontColor: parseHtmlColor("#ffffff"),
    fontSize: 32.0 * panelScale(self.frameConfig),
    borderColor: parseHtmlColor("#000000"),
    borderWidth: 3,
    overflow: "fit-bounds",
  ))
  self.linkCodeQrRender = render_imageApp.App(nodeName: "render/image", nodeId: -4.NodeId,
    frameConfig: self.frameConfig, appConfig: render_imageApp.AppConfig(
    placement: "center",
    offsetX: 0,
    offsetY: 40,
    blendMode: "normal",
  ))
  self.linkCodeQrData = data_qrApp.App(nodeName: "data/qr", nodeId: -4.NodeId,
    frameConfig: self.frameConfig, appConfig: data_qrApp.AppConfig(
    codeType: "Custom",
    code: "",
    # A third of the shorter panel edge: readable from in front of the frame
    # on the small panels, without covering the whole scene on the large ones.
    size: 33.0,
    sizeUnit: "percent",
    alRad: 30.0,
    moRad: 0.0,
    moSep: 0.0,
    padding: 1,
    qrCodeColor: parseHtmlColor("#000000"),
    backgroundColor: parseHtmlColor("#ffffff"),
  ))
  self.linkCodeQrImage = nil
  self.linkCodeQrKey = ""

proc configureControlCode(self: RunnerThread) =
  if self.frameConfig.controlCode.enabled:
    let controlCode = self.frameConfig.controlCode
    self.controlCodeRender = render_imageApp.App(nodeName: "render/image", nodeId: -1.NodeId,
      frameConfig: self.frameConfig, appConfig: render_imageApp.AppConfig(
      offsetX: controlCode.offsetX,
      offsetY: controlCode.offsetY,
      placement: controlCode.position,
    ))
    self.controlCodeData = data_qrApp.App(nodeName: "data/qr", nodeId: -1.NodeId,
      frameConfig: self.frameConfig, appConfig: data_qrApp.AppConfig(
      backgroundColor: controlCode.backgroundColor,
      qrCodeColor: controlCode.qrCodeColor,
      padding: controlCode.padding,
      size: controlCode.size,
      codeType: "Frame Control URL",
      code: "",
      sizeUnit: "pixels per dot",
      alRad: 30.0,
      moRad: 0.0,
      moSep: 0.0
    ))
  else:
    self.controlCodeRender = nil
    self.controlCodeData = nil

proc refreshFrameColorSettings(self: RunnerThread) =
  ## frame.json's `colors` block and the panel palette the automatic fit aims
  ## for (utils/asset_colors), re-read each pass so a settings save lands
  ## without a restart. Parsed only when the JSON text changed.
  let text = if self.frameConfig.colors.isNil: "" else: $self.frameConfig.colors
  if text != self.frameColorSettingsText:
    self.frameColorSettingsText = text
    setFrameColorSettings(parseFrameColorSettings(self.frameConfig.colors))
  setAssetColorsPanelPalette(panelPaletteForDevice(self.frameConfig.device,
    if self.frameConfig.palette.isNil: @[] else: self.frameConfig.palette.colors))

proc panelOutputDevice(device: string): bool =
  ## Whether a render goes anywhere but the stored image: a panel, or an
  ## `http.upload` frame's upload (its picture is shown wherever it is sent).
  let name = device.strip()
  not (name.len == 0 or name == "web_only" or name == "wasm")

proc drawControlCode(self: RunnerThread, context: ExecutionContext) =
  render_imageApp.App(self.controlCodeRender).appConfig.image = data_qrApp.App(self.controlCodeData).get(context)
  render_imageApp.App(self.controlCodeRender).run(context)
  if context.image.isPanelCanvas:
    notePanelCanvasWritten()

proc drawLinkCode(self: RunnerThread, context: ExecutionContext, linkCode: LinkCodeView) =
  ## A pending FrameOS Cloud link code (cloud/device_flow.nim): the user code
  ## plus a QR of the claim URL, drawn over the scene.
  let qrPayload = if linkCode.verificationUriComplete.len > 0:
      linkCode.verificationUriComplete
    else:
      linkCode.verificationUri
  if qrPayload.len > 0:
    if self.linkCodeQrImage == nil or self.linkCodeQrKey != qrPayload:
      data_qrApp.App(self.linkCodeQrData).appConfig.code = qrPayload
      self.linkCodeQrImage = data_qrApp.App(self.linkCodeQrData).get(context)
      self.linkCodeQrKey = qrPayload
    render_imageApp.App(self.linkCodeQrRender).appConfig.image = self.linkCodeQrImage
    render_imageApp.App(self.linkCodeQrRender).run(context)
  var linkText = "Connect to FrameOS Cloud\n" & linkCode.userCode
  if linkCode.verificationUri.len > 0:
    linkText.add("\n" & linkCode.verificationUri)
  render_textApp.App(self.linkCodeRender).appConfig.text = linkText
  render_textApp.App(self.linkCodeRender).run(context)
  if context.image.isPanelCanvas:
    notePanelCanvasWritten()

var lockScreen {.threadvar.}: LockScreen
  ## The picture a locked frame shows, while the panel's canvas holds it
  ## (screen_lock.nim): the runner thread's.

proc drawLockScene(self: RunnerThread, sceneId: SceneId, context: ExecutionContext): float =
  ## The lock screen scene's picture in the canvas of the pass (docs/buttons.md
  ## "The screen lock"): this runner's own instance of it, started if it has
  ## not run. What it fetches it waits for in the render: a locked frame
  ## draws nothing when an answer comes later. The seconds to its next
  ## picture (what its render asked for, else its own interval), under 0
  ## when it cannot be drawn: the lock shows the scene underneath.
  result = -1
  let exported = findExportedScene(sceneId)
  let own = if exported.isNone or isBuiltInScene(sceneId.string): nil else: self.sceneHost.windowScene(sceneId)
  if own.isNil:
    return
  let ownContext = ExecutionContext(scene: own, event: "render", payload: %*{}, image: context.image,
    hasImage: true, loopIndex: 0, loopKey: ".", nextSleep: -1)
  let pumped = asyncPumped
  asyncPumped = false
  try:
    self.sceneEvents.hostRun:
      discard exported.get().render(own, ownContext)
    result = lockScenePace(own, ownContext)
  except Exception as e:
    self.logSignal(%*{"event": "render:error:lockScene", "sceneId": sceneId.string, "error": $e.msg})
  finally:
    asyncPumped = pumped

proc renderSceneImage*(self: RunnerThread, exportedScene: ExportedScene, scene: FrameScene): (Image, float) =
  let sceneTimer = getMonoTime()
  let requiredWidth = self.frameConfig.renderWidth()
  let requiredHeight = self.frameConfig.renderHeight()
  refreshDecodeBudget()
  self.refreshFrameColorSettings()
  self.sceneHost.newPass()
  markRuntimeStart("render", scene.id.string, "render", requiredWidth, requiredHeight)
  self.logger.log(%*{"event": "render:scene", "width": requiredWidth, "height": requiredHeight,
      "sceneId": scene.id.string})

  # The panel's own RGB565 canvas when the driver takes one (frameos/panel_canvas):
  # kept between frames, so there is nothing to convert and a whole-frame SVG
  # repaints only what changed. A fresh RGBA canvas otherwise.
  let panelCanvas = panelCanvasFor(self.frameConfig.width, self.frameConfig.height,
    requiredWidth, requiredHeight, self.frameConfig.rotate, self.frameConfig.flip)
  var context = ExecutionContext(
    scene: scene,
    event: "render",
    payload: %*{},
    image: if not panelCanvas.isNil: panelCanvas
      else:
        case self.frameConfig.rotate:
        of 90, 270: newImage(self.frameConfig.height, self.frameConfig.width)
        else: newImage(self.frameConfig.width, self.frameConfig.height),
    hasImage: true,
    loopIndex: 0,
    loopKey: ".",
    nextSleep: -1
  )

  # Asked before the render too: the key may lapse while the page is drawn.
  let accessKeyShown = accessKeyShowing()

  try:
    # `hostRun`: what the render dispatches is the scene talking to itself, and
    # renders again only by asking (event_loop.nim).
    beginPanelCanvasFrame(context.image)
    # A scene with a video on a display plane runs in every pass, so every
    # pass says where its plane goes or that it must go (video/planes.nim).
    markVideoPlaneScenesDue()
    # A locked frame's pass draws the lock's picture, or finds it where the
    # last pass left it (screen_lock.nim): the lock screen scene's, else the
    # scene's it shows, faded, for whoever stands at the frame and for
    # whoever fetches it too: the frame is locked, not hiding anything.
    let locked = self.sceneEvents.locked
    var
      lockDrawn = not locked or lockScreen.lockPictureDue(self.sceneEvents, context)
      lockNext = -1.0
    try:
      if locked and lockDrawn and self.sceneEvents.lockScene notin ["", scene.id.string]:
        lockNext = self.drawLockScene(SceneId(self.sceneEvents.lockScene), context)
      if lockDrawn and lockNext < 0:
        self.sceneEvents.hostRun:
          discard exportedScene.render(scene, context)
        if locked and self.sceneEvents.lockScene == scene.id.string:
          # The scene showing is its own lock screen: as it draws itself, at
          # its own pace, where any other scene under a lock is faded.
          lockNext = lockScenePace(scene, context)
    finally:
      endPanelCanvasFrame()
    if locked:
      discard lockScreen.finishLockPass(self.sceneEvents, context, context.image, lockDrawn, lockNext)
    # Two things drawn over the scene are for whoever stands at the frame and
    # for nobody who can only fetch its picture: the control QR, which holds
    # the frame access key in every access mode but `public` (utils/url.nim),
    # and a pending cloud link code, whose reading off the panel is the
    # ownership proof. Where there is a panel they go onto its copy alone,
    # after the render is stored (below), like the local network access code.
    # Into the render itself only what gives nothing away, or has nowhere
    # else to be seen: the QR of a `public` frame, and the link code of a
    # frame without a panel (`web_only`), where the stored render is the
    # only screen there is.
    let keyedControlCode = self.frameConfig.controlCode.enabled and self.frameConfig.frameAccess != "public"
    if self.frameConfig.controlCode.enabled and not keyedControlCode:
      self.drawControlCode(context)
    # The status screen (system/index) draws the link code itself, beside
    # its rows; painting it over that screen too covered the very facts it
    # shows. The frame page draws it too (docs/scene-settings.md "Connecting
    # the frame"), as large as it can, with where to enter it.
    let linkCode = activeLinkCode()
    let pageShowsLink = scene.id.string == SceneSettingsId and scene.state{"page"}.getStr() == "frame"
    let linkCodeWanted = linkCode.active and scene.id.string != "system/index" and not pageShowsLink
    let panelDevice = localAccessPanelDevice(self.frameConfig.device)
    if linkCodeWanted and not panelDevice:
      self.drawLinkCode(context, linkCode)
    let image = context.image

    var outImage: Image
    if image.width != requiredWidth or image.height != requiredHeight:
      outImage = newImage(requiredWidth, requiredHeight)
      outImage.fill(sceneBackgroundColor(scene))
      scaleAndDrawImage(outImage, image, self.frameConfig.scalingMode)
    else:
      outImage = image
    # The frame-wide colour correction, on every display, before the image
    # is stored and shown.
    applyGlobalColorCorrection(outImage)
    if outImage.isPanelCanvas and frameColorSettings.global.hasAdjustments():
      notePanelCanvasWritten()
    # A link code on the panel (the cloud's, or an adoption code on the frame
    # page, which draws either into the render itself) is a presence code
    # too: while one shows on a panel, no picture of it is kept, and
    # `GET /image` keeps the one from before. So is the HTTP access key while
    # the frame page shows it (docs/local-api.md).
    let secretShown = panelDevice and (linkCode.active or
      pendingLocalAccessScope() == LocalAccessScopeAdopt or accessKeyShown or accessKeyShowing())
    if not secretShown:
      setLastImage(outImage)
    # The panel's own: the control QR with the key in it (an `http.upload`
    # frame's picture is its panel too, as it always was) and the link code.
    # What the page drew into the render itself counts: an e-ink driver's own
    # PNG of the panel would hold it (local_access.nim, the image sinks).
    self.panelOverlayDrawn = secretShown
    context.image = outImage
    if keyedControlCode and panelOutputDevice(self.frameConfig.device):
      self.drawControlCode(context)
      self.panelOverlayDrawn = true
    if linkCodeWanted and panelDevice:
      self.drawLinkCode(context, linkCode)
      self.panelOverlayDrawn = true
    # The local network access code, if one is pending. Drawn AFTER the render is stored
    # (setLastImage copies), so it reaches the panel only: the whole point is
    # that it is readable from in front of the frame, by someone the admin API
    # cannot see — and the stored image (`GET /image`, scene snapshots, the
    # cloud's `image_get`) is exactly what that someone-else could see. Drawn
    # last so no scene can paint over it.
    self.recordingMarkDrawn = drawRecordingMark(outImage, panelIsRound(self.frameConfig.device))
    self.localAccessShownFor = self.localAccessPanelWanted()
    self.localAccessDrawn = self.drawLocalAccessCode(outImage, self.localAccessShownFor)
    if self.localAccessDrawn and outImage.isPanelCanvas:
      notePanelCanvasWritten()
    case self.frameConfig.flip:
    of "horizontal":
      outImage.flipHorizontal()
    of "vertical":
      outImage.flipVertical()
    of "both":
      outImage.flipHorizontal()
      outImage.flipVertical()
    else:
      discard
    # Unturned: pushToPanel hands `rotate` on with it (drivers.render).
    result = (outImage, context.nextSleep)
  except Exception as e:
    let errorImage = renderError(requiredWidth, requiredHeight, &"Error: {$e.msg}\n{$e.getStackTrace()}")
    setLastImage(errorImage)
    self.panelOverlayDrawn = false
    # A failing scene must not hide the code, or a pending challenge could
    # never be completed on it.
    self.localAccessShownFor = self.localAccessPanelWanted()
    self.localAccessDrawn = self.drawLocalAccessCode(errorImage, self.localAccessShownFor)
    result = (errorImage, context.nextSleep)
    self.logSignal(%*{"event": "render:error", "error": $e.msg, "stacktrace": e.getStackTrace()})

  self.lastRenderAt = epochTime()
  let elapsedMs = durationToMilliseconds(getMonoTime() - sceneTimer)
  markRuntimeCheckpoint("scene:done", currentSceneId = scene.id.string, clearNode = true)
  # Uses logger.log (not logSignal) so render:done respects the fast-render
  # log pause; it's the highest-frequency event and would otherwise flood logs.
  # The first one after a boot or a reload is the exception: it ends the
  # deploy that caused it (docs/deploy-progress-contract.json `render:done`).
  let doneLine = %*{"event": "render:done", "sceneId": scene.id.string, "ms": round(elapsedMs, 3)}
  if self.announceNextRender:
    self.announceNextRender = false
    self.logSignal(doneLine)
  else:
    self.logger.log(doneLine)

proc startRenderLoop*(self: RunnerThread, maxCycles = -1): Future[void] {.async.} =
  # pixie's coverage cache for this thread's fills (paths.nim): a Pi has the
  # memory for a UI's every label and box.
  coverageCacheBudget = 8 * 1024 * 1024
  glyphCacheBudget = 1024 * 1024 # and its glyphs' (paths.nim, the glyph cache)
  colorGlyphCacheBudget = 512 * 1024 # and its emoji, kept at their drawn size (fonts.nim)
  self.logger.log(%*{"event": "render:startLoop"})
  var timer = getMonoTime()
  var driverTimer = getMonoTime()
  var sleepDuration = 0.0
  var logPause = RenderLogPause()
  var nextServerRenderAt = getMonoTime()
  var lastSceneId = "".SceneId
  var currentScene: FrameScene
  var successfulSceneRenders = 0
  var cycles = 0
  let host = self.sceneHost
  let serverRenderDelay = initDuration(milliseconds = int(SERVER_RENDER_DELAY_SECONDS * 1000))

  while true:
    try:
      timer = getMonoTime()
      self.isRendering = true
      noteRenderActivity() # the snapshot writer waits for the frame to rest
      # Re-enable scene render logs once the fast-render pause window elapses,
      # regardless of which render path this iteration takes. Otherwise switching
      # to a slow scene after a fast burst (when the block below is skipped) would
      # leave the logger disabled forever, silently dropping all scene/app logs.
      if logPause.resumeAt.isSome and getMonoTime() > logPause.resumeAt.get():
        self.resumeRenderLog(logPause, "running")
      if self.forceSceneReload:
        lastSceneId = "".SceneId
        self.forceSceneReload = false
      var sceneId = self.currentSceneId
      var exportedScene = findExportedScene(sceneId)
      var sceneChangedThisCycle = false
      if exportedScene.isNone:
        sceneId = getFirstSceneId()
        exportedScene = findExportedScene(sceneId)
      if exportedScene.isNone:
        self.logSignal(%*{"event": "render:error:scene:missing", "sceneId": sceneId.string})
        self.isRendering = false
        await sleepAsync(RENDER_SLEEP_SLICE_MS)
        continue
      if sceneId != self.currentSceneId:
        self.currentSceneId = sceneId
      # This pass's frame ends the loading mark, whoever began it. The pass
      # counts as a wait of its own, except when nobody is waiting for it: a
      # scene the frame's clock redraws every few seconds or faster would
      # blink the mark on every tick a little over the delay, and a video on
      # a display plane would lose its plane to it every second.
      if currentScene.isNil or currentScene.id != sceneId or
          (rhythmAwaited(currentScene) and not videoOnPlane(currentScene)):
        self.beginSceneLoading()
      let markSwitch = loadingMarkSwitches()
      if lastSceneId != sceneId:
        sceneChangedThisCycle = true
        var sceneInitialized = true
        # The fast-render pause is the scene's that rendered fast, not the
        # next one's: a switch away from an animation logs its first render
        # (its `render:done` is what the backend and a deploy wait for), and
        # the new scene earns a pause of its own by rendering fast twice.
        self.resumeRenderLog(logPause, "stop")
        self.logSignal(%*{"event": "render:sceneChange", "sceneId": sceneId.string})
        # A photo's own dither palette (utils/asset_colors) outlives the
        # render that loaded it, not the scene that showed it; same for the
        # marks on the photos a sidecar graded.
        clearRenderPaletteOverride()
        clearGradedImages()
        # Persist the active scene context early in boot, then stop writing it
        # after a few successful renders to reduce SD card writes.
        if shouldPersistBootGuardContextForScene(sceneId.string, successfulSceneRenders):
          updateBootGuardFailureDetails(some(sceneId.string), getSceneDisplayName(sceneId), none(string))
        try:
          # The host's instance of it (single_scene_host.ensureScene): the
          # one a switch started, or one built now (a boot, a reload, new
          # scenes), its layout on and "open" said before its first render.
          if not host.ensureScene() or host.scene.isNil:
            raise newException(ValueError, "Scene not found: " & sceneId.string)
          currentScene = host.scene
          currentScene.updateLastPublicState()
        except Exception as e:
          # It is not the host's: the error's own picture stands in for it,
          # and the next pass tries the scene again.
          sceneInitialized = false
          currentScene = initSceneInitErrorScene(sceneId, self.frameConfig, self.logger, $e.msg)
          exportedScene = some(sceneInitErrorExport())
          self.logSignal(%*{"event": "render:error:scene:init", "error": $e.msg, "stacktrace": e.getStackTrace()})

        lastSceneId = if sceneInitialized: sceneId else: "".SceneId
        setLastPublicSceneId(sceneId)

      currentScene.isRendering = true
      self.triggerRenderNext = false # used to debounce render events received while rendering

      var renderResult = self.renderSceneImage(exportedScene.get(), currentScene)
      var lastFrameImage = renderResult[0]
      let nextSleep = renderResult[1]
      # Read the interval AFTER the render: a scene that paces itself while
      # drawing (the animated status screen sets `refreshInterval` from the
      # measured frame cost) must be honoured on its very first frame. Read
      # before, the first cycle after every runtime start slept the scene's
      # init default — five static minutes of logo before the animation began.
      let interval = currentScene.refreshInterval
      reclaimRetiredExportedScenes(currentExportedScenesGeneration(), self.logger)
      # Refresh the scene's snapshot on a switch, and otherwise whenever the
      # one held has gone stale. Writing it only once per scene — which is
      # what "not sceneImageExists" alone did — left the workspace showing a
      # frame's boot render for as long as it stayed on one scene, which is
      # forever for most frames. Encoded once the panel has the picture
      # (below), and on a thread of its own (scene_snapshot_writer.nim): the
      # PNG encode is most of a second on a Pi Zero, three for a photo, and
      # on this thread it held every tap and switch back by that. The PNG
      # stays in memory (scene_image_store.nim), never on the card. Never
      # for a built-in scene (the switcher, the settings): no list shows one.
      # Nor while one of this scene is still being written: an animation
      # would copy its every frame until the first was kept.
      let saveSnapshot = not isBuiltInScene(currentScene.id.string) and
        (sceneChangedThisCycle or sceneImageIsStale(self.frameConfig.assetsPath, currentScene.id)) and
        not snapshotPending(currentScene.id.string)
      clearBootCrashCount()
      successfulSceneRenders += 1
      # A scene that renders many times a second (an animation, or a video
      # whose next frame is its nextSleep: docs/video.md) tells the web
      # sockets about a new picture once a second, not every frame.
      if interval < 1 or (nextSleep >= 0 and nextSleep < 1):
        let now = getMonoTime()
        if now >= nextServerRenderAt:
          nextServerRenderAt = nextServerRenderAt + serverRenderDelay
          if nextServerRenderAt < now:
            nextServerRenderAt = now + serverRenderDelay
          triggerServerRender()
      else:
        triggerServerRender()

      driverTimer = getMonoTime()
      markRuntimeCheckpoint("driver:start", currentSceneId = currentScene.id.string, device = self.frameConfig.device,
        clearNode = true)
      # Set when a driver asks to be called back before the next scheduled
      # pass. Holding the canvas is the point: the driver wants THIS frame
      # again, and re-rendering the scene to get another copy of it would run
      # the scene's apps — HTTP fetches, image generation — once per retry.
      var driverRetryImage: Image = nil
      var driverRetrySeconds = 0.0
      try:
        let nextRenderSeconds = if nextSleep >= 0:
            nextSleep
          else:
            max(interval - durationToSeconds(getMonoTime() - timer), 0.0)
        setNextRenderSeconds(nextRenderSeconds)
        # Raised before the panel gets a code, lowered only once a picture
        # without one is on it: in between, `GET /image` must not hand out the
        # driver's own copy of the panel (local_access.nim, the image sinks).
        # The same for the control QR and a cloud link code (`panelOverlayDrawn`).
        if self.localAccessDrawn or self.panelOverlayDrawn:
          markLocalAccessCodeOnPanel()
        # TODO: render the driver part in another thread
        # Videos on the display's planes (video/planes.nim, docs/video.md
        # "Planes"): before the frame goes up, every plane this pass did not
        # claim, one that moved, and all while the panel shows something over
        # the scene a plane would cover (or a colour correction it would not
        # get) go off; after it, the rest may show. No plane frame is ever on
        # the glass over what this frame put there.
        settlePlanesBefore(not (self.localAccessDrawn or self.panelOverlayDrawn) and
          not frameColorSettings.global.hasAdjustments())
        pushToPanel(lastFrameImage, self.frameConfig.rotate, markSwitch)
        settlePlanesAfter()
        if not (self.localAccessDrawn or self.panelOverlayDrawn):
          clearLocalAccessCodeOnPanel()
        # What the new frame has under the mouse may want another shape.
        if self.sceneEvents.inputState.cursorVisible and cursorPanelDevice(self.frameConfig.device):
          self.presentCursor()
        let markShownMs = takeLoadingMarkShown()
        if markShownMs >= 0:
          self.logSignal(%*{"event": "render:loadingMark", "sceneId": currentScene.id.string,
            "ms": markShownMs})
        # The framebuffer's late probe (Pi 5 KMS) reports the real panel
        # size through the driver context; persist it the first time it
        # differs from the file, so scenes, the cloud and the next boot agree.
        if detectedDisplayChanged(self.frameConfig):
          discard persistDetectedDisplaySize(self.frameConfig, self.logger)
        let driverElapsedMs = round(durationToMilliseconds(getMonoTime() - driverTimer), 3)
        noteDriverRenderSeconds(driverElapsedMs / 1000)
        self.logger.log(%*{"event": "render:driver",
          "device": self.frameConfig.device, "ms": driverElapsedMs})
        if self.frameConfig.device.startsWith("pimoroni.inky") and driverElapsedMs < INKY_FAST_RENDER_THRESHOLD_MS:
          self.logger.log(%*{"event": "render:driver:warning",
            "device": self.frameConfig.device,
            "ms": driverElapsedMs,
            "message": "Driver render finished suspiciously fast; check Inky driver logs for errors."})
      except Exception as e:
        self.logger.log(%*{"event": "render:driver:error", "error": $e.msg, "stacktrace": e.getStackTrace()})
      finally:
        # Read the drivers' answer while the image is still in hand. A driver
        # that raised is exactly the one most likely to want another try, so
        # this belongs in the `finally` rather than after it.
        let earlierRenderRequest = takeEarlierRenderRequest()
        if earlierRenderRequest.isSome:
          driverRetrySeconds = max(earlierRenderRequest.get(), DRIVER_RETRY_MIN_SECONDS)
          driverRetryImage = lastFrameImage
        lastFrameImage = nil
        renderResult[0] = nil
        # Return decode/render spikes to the OS on every device; e-ink frames
        # otherwise hold tens of MB of dead heap between refreshes. Skipped
        # while a retry holds the canvas — one canvas for the length of a
        # retry window is far cheaper than the render that would rebuild it.
        if driverRetryImage.isNil:
          reclaimRenderMemory()
        clearNextRenderSeconds()
      if saveSnapshot:
        try:
          # The picture's pixels, copied; the writer logs
          # `render:sceneImage:saved` when the file is there.
          discard queueSceneSnapshot(self.frameConfig.assetsPath, currentScene.id.string)
        except Exception as e:
          self.logSignal(%*{
            "event": "render:sceneImage:error",
            "sceneId": currentScene.id.string,
            "error": e.msg,
          })
      noteRenderActivity()
      noteRenderCacheBytes(coverageCacheUsedBytes() + glyphCacheUsedBytes() + colorGlyphCacheBytes())
      markRuntimeDone()

      if interval < 1 or (nextSleep > 0 and nextSleep < interval):
        let elapsedSeconds = durationToSeconds(getMonoTime() - timer)
        if elapsedSeconds < FAST_SCENE_CUTOFF_SECONDS:
          # The pace the scene asked for: its own next sleep, else its interval.
          self.noteFastRender(logPause, currentScene.id, elapsedSeconds,
            if nextSleep >= 0: elapsedSeconds + nextSleep else: interval)
        else:
          self.resumeRenderLog(logPause, "stop")
      else:
        # The scene rests again (a scroll's glide over, a transition done): said
        # now, or the next burst's first render would end this one's pause.
        self.resumeRenderLog(logPause, "stop")

      # Gives a chance for the gathered events to be collected
      await sleepAsync(0.001)
      self.isRendering = false
      currentScene.isRendering = false

      if epochTime() > currentScene.lastPublicStateUpdate + 1.0:
        currentScene.updateLastPublicState()

      if epochTime() > currentScene.lastPersistedStateUpdate + 1.0:
        # A switch that came in while this pass drew has moved the frame on, and
        # written the scene it went to: not this one over it.
        currentScene.updateLastPersistedState(shown = currentScene.id == self.currentSceneId)

      # While we were rendering an event to trigger a render was dispatched
      if self.triggerRenderNext:
        self.triggerRenderNext = false
        continue

      inc cycles
      if maxCycles > 0 and cycles >= maxCycles or self.stopRenderLoop:
        break

      # If no sleep duration provided by the scene, calculate based on the interval
      sleepDuration = if nextSleep >= 0: nextSleep * 1000
                      else: max((interval - durationToSeconds(getMonoTime() - timer)) * 1000, 0.1)
      self.logger.log(%*{"event": "render:sleep", "ms": round(sleepDuration, 3)})

      var nextDriverIdleTurnOffAt =
        if self.frameConfig.device.startsWith("waveshare."):
          some(getMonoTime() + initDuration(seconds = DRIVER_IDLE_TURN_OFF_HEARTBEAT_SECONDS))
        else:
          none(MonoTime)
      # "Call me back sooner" from a driver that could not draw — the
      # framebuffer waiting for a KMS modeset is the live example. It re-runs
      # the DRIVER against the frame already rendered; it does not re-run the
      # scene. A panel that never appears therefore costs one cheap ioctl per
      # backoff step, not a scene render: the first version shortened this
      # sleep instead, and a headless frame on an hourly interval re-rendered
      # every 60 seconds forever, apps and all.
      var nextDriverRetryAt =
        if driverRetryImage.isNil: none(MonoTime)
        else: some(getMonoTime() + initDuration(milliseconds = int(driverRetrySeconds * 1000)))
      var driverRetryFloor = DRIVER_RETRY_MIN_SECONDS
      # A driver that keeps asking for the same wait (a display asleep,
      # looked for every minute) is logged once, not at every look.
      var driverRetryLoggedSeconds = -1.0
      # The system screens (system/index and friends) print the cloud link
      # status; a frame that just enrolled used to say "standalone" for the
      # rest of the 5-minute interval. Only those scenes wake on a link
      # change: a photo scene on e-ink must not refresh because the
      # provider reconnected.
      let watchCloudLink = currentScene.id.string.startsWith("system/")
      let cloudLinkGenerationAtSleep = currentCloudLinkGeneration()
      var remainingSleepMs = sleepDuration
      while remainingSleepMs > 0:
        if self.triggerRenderNext or self.stopRenderLoop:
          break
        if watchCloudLink and currentCloudLinkGeneration() != cloudLinkGenerationAtSleep:
          self.logger.log(%*{"event": "render:cloudLinkChanged", "sceneId": currentScene.id.string})
          break
        # A local network access code came up, or the one on the panel stopped being
        # valid — matched, the fifth wrong try, expired, replaced by a new
        # challenge. Repaint now: the code is useless until it is on the
        # panel, and must not stay up for the next person walking past. This
        # is the one place that does it, whoever ended the challenge (the
        # admin page, a cloud verb, the clock). Never the digits
        # in the log line.
        let localAccessWanted = self.localAccessPanelWanted()
        if localAccessWanted != self.localAccessShownFor:
          self.logSignal(%*{"event": "render:localAccessCode",
            "showing": localAccessWanted.len > 0})
          break
        let now = getMonoTime()
        if nextDriverIdleTurnOffAt.isSome and now >= nextDriverIdleTurnOffAt.get():
          drivers.turnOff()
          nextDriverIdleTurnOffAt = some(now + initDuration(seconds = DRIVER_IDLE_TURN_OFF_HEARTBEAT_SECONDS))
        if nextDriverRetryAt.isSome and now >= nextDriverRetryAt.get():
          try:
            setNextRenderSeconds(remainingSleepMs / 1000)
            # The held canvas is the frame rendered above, code and all.
            if self.localAccessDrawn or self.panelOverlayDrawn:
              markLocalAccessCodeOnPanel()
            pushToPanel(driverRetryImage, self.frameConfig.rotate)
            if not (self.localAccessDrawn or self.panelOverlayDrawn):
              clearLocalAccessCodeOnPanel()
            # This retry is exactly where a late framebuffer probe lands.
            if detectedDisplayChanged(self.frameConfig):
              discard persistDetectedDisplaySize(self.frameConfig, self.logger)
              # The held canvas is the old size; render the scene afresh.
              self.triggerRenderNext = true
          except Exception as e:
            self.logger.log(%*{"event": "render:driver:error", "error": $e.msg})
          finally:
            clearNextRenderSeconds()
          let againRequest = takeEarlierRenderRequest()
          if againRequest.isSome:
            let againSeconds = nextDriverRetrySeconds(againRequest.get(), driverRetryFloor)
            nextDriverRetryAt = some(getMonoTime() + initDuration(milliseconds = int(againSeconds * 1000)))
            if againSeconds != driverRetryLoggedSeconds:
              driverRetryLoggedSeconds = againSeconds
              self.logger.log(%*{"event": "render:driver:retry",
                "device": self.frameConfig.device,
                "inSeconds": round(againSeconds, 3)})
          else:
            # It drew. Stop holding the canvas and give the memory back.
            nextDriverRetryAt = none(MonoTime)
            driverRetryImage = nil
            reclaimRenderMemory()
            self.logger.log(%*{"event": "render:driver:drew",
              "device": self.frameConfig.device})
        # A relative mouse moved: draw the cursor over the frame already on
        # the panel, without re-running the scene (frameos/input_state.nim
        # owns the position). Only where a cursor makes sense: a screen that
        # shows a write the moment it is made, never e-paper or an upload
        # target (cursorPanelDevice).
        if self.sceneEvents.inputState.takeCursorDirty() and cursorPanelDevice(self.frameConfig.device):
          self.presentCursor()
          # It went onto a video on a display plane, which went off for it:
          # a render puts that video in the canvas, under the cursor.
          if takeCursorTookPlane():
            self.triggerRenderNext = true
        let nextSleepMs = min(remainingSleepMs,
          if self.sceneEvents.inputState.cursorVisible: CURSOR_SLEEP_SLICE_MS else: RENDER_SLEEP_SLICE_MS)
        # Ended early by an event or a render request: only the time that
        # passed comes off the wait, so the interval keeps its schedule.
        let sleptFrom = getMonoTime()
        await sleepOrWake(nextSleepMs.int)
        remainingSleepMs -= min(nextSleepMs, float((getMonoTime() - sleptFrom).inMilliseconds))
      if not driverRetryImage.isNil:
        # The next pass renders its own frame; do not carry this one into it.
        driverRetryImage = nil
        reclaimRenderMemory()
    except Exception as e:
      # Never let one escaped exception kill the render thread (and with it
      # the whole process under systemd). Log, reset state, and back off.
      self.isRendering = false
      # No frame is coming to end the loading mark this pass began.
      withLoadingMarkAway(loadingMarkSwitches()):
        discard
      try:
        self.logSignal(%*{"event": "render:error:loop", "error": $e.msg, "stacktrace": e.getStackTrace()})
      except Exception:
        discard
      await sleepAsync(RENDER_SLEEP_SLICE_MS)

proc presentCursor(self: RunnerThread) =
  ## The mouse cursor where the dispatcher has it, straight onto the panel
  ## over the frame it shows (frameos/cursor_panel): no scene runs and no
  ## frame is pushed, and nothing but the panel ever holds it. Under the
  ## loading mark's lock, like a push.
  ## Its shape is what the UI under it asks for (interpreter.cursorShapeAt).
  let state = addr self.sceneEvents.inputState
  let (sceneWidth, sceneHeight) = state[].cursorSpace
  try:
    let scene = self.sceneHost.scene
    let shape = if state[].cursorVisible and not scene.isNil:
        cursorShapeAt(scene, state[].cursorX, state[].cursorY)
      else: csArrow
    withLoadingMarkAway(-1):
      presentPanelCursor(self.frameConfig.device, self.frameConfig.rotate, self.frameConfig.flip,
        state[].cursorVisible, CursorAt(x: int32(state[].cursorX), y: int32(state[].cursorY),
          sceneWidth: int32(sceneWidth), sceneHeight: int32(sceneHeight), shape: shape))
  except Exception as e:
    self.logger.log(%*{"event": "render:cursor:error", "error": $e.msg})

proc runSceneEvent(self: RunnerThread, scene: FrameScene, event: string, payload: JsonNode) =
  ## One run of `event` on a scene this runner holds: the dispatcher's way in
  ## (`EventHost.runScene`), and `selectScene`'s for the state that comes with a
  ## `setCurrentScene`.
  let exportedScene = findExportedScene(scene.id)
  if exportedScene.isNone:
    self.logSignal(withEventPayload(%*{"event": "dispatchEvent:error", "error": "Scene not exported",
        "sceneId": scene.id.string, "contextEvent": event}, event, payload, secretStateFieldNames(), unknownScene = true))
    return
  var context = ExecutionContext(
    scene: scene,
    event: event,
    payload: payload,
    hasImage: false,
    loopIndex: 0,
    loopKey: ".",
    nextSleep: -1
  )
  markRuntimeStart("event", scene.id.string, event)
  try:
    exportedScene.get().runEvent(scene, context)
    if event == "setSceneState" or event == "setCurrentScene":
      scene.updateLastPublicState()
      scene.updateLastPersistedState(shown = scene.id == self.currentSceneId)
  finally:
    markRuntimeDone()

# ---------------------------------------------------------------------------
# What this runner is to its scene host (frameos/single_scene_host.nim) and,
# through it, to the shared dispatcher (frameos/event_loop). The host owns the
# scenes: the one in front, the others in their windows, the layout that goes
# along from scene to scene, "open" and "close", a window's start
# (docs/scene-layouts.md "Windows"). An ESP32 and the browser preview hold
# the same host, so those rules are written once. What is here is a Pi's own:
# where its scenes are held (the registry, scenes.nim), the state it keeps on
# disk, its log lines, the loading mark, the device commands.

proc definitionOf(sceneId: SceneId): ExportedInterpretedScene =
  ## How a scene of this frame runs, for the host: as the registry holds it
  ## (an uploaded scene over the deployed one of its id, a built-in scene, a
  ## scene's own settings), nil for none. The three native screens
  ## (system/index and the two beside it) are not interpreted scenes: they
  ## are handed over in the shape of one, their three procs as they are.
  let found = findExportedScene(sceneId)
  if found.isNone:
    return nil
  let exported = found.get()
  if exported of ExportedInterpretedScene:
    return ExportedInterpretedScene(exported)
  ExportedInterpretedScene(name: sceneId.string, publicStateFields: exported.publicStateFields,
    persistedStateKeys: exported.persistedStateKeys, init: exported.init, runEvent: exported.runEvent,
    render: exported.render)

proc carryDesktop(self: RunnerThread) =
  ## What the layout worn or parked keeps, for its next instance. The
  ## built-in scenes go with the scenes here and none starts again by itself,
  ## so another layout is not handed them to open
  ## (interpreter.carryLayoutState).
  carryLayoutState(self.sceneHost.frameLayout(), builtInsGo = true)

proc restoreDesktop*(safeMode = false) =
  ## As the runtime starts: the windows it had when it stopped, handed to the
  ## layout as a reload hands them (docs/scene-layouts.md "Windows").
  let (layoutId, state) = keptDesktop(safeMode)
  if layoutId.len > 0:
    carryLayoutState(layoutId, state, builtInsGo = true)

proc keepWindows(self: RunnerThread, now = false) =
  ## What a restart comes back to beside the scene in front: the desktop, and
  ## the disk fields of the scenes that run in its windows.
  let host = self.sceneHost
  keepDesktop(host.frameLayout(), now)
  for scene in host.windows.values:
    if not isBuiltInScene(scene.id.string):
      scene.updateLastPersistedState(shown = false)

proc windowListing(): JsonNode =
  ## `app.frame.scenes`: the frame's scenes a layout can open, in its order.
  result = newJArray()
  for entry in linuxSceneListing():
    result.add listingItem(entry)

proc installWindowHooks*(self: RunnerThread) =
  ## A layout's `<Scene id>` is the host's own instance of that scene and the
  ## built-in scenes stay open as windows (single_scene_host.setWindowed);
  ## `app.frame.scenes` is the registry's listing.
  self.sceneHost.setWindowed(true)
  windowSceneListing = proc(): JsonNode {.closure, gcsafe.} =
    {.cast(gcsafe).}:
      windowListing()

proc backTo(self: RunnerThread, sceneId: Option[SceneId]) =
  ## The scene switched to could not start: the frame stays on the one it
  ## showed, which is still here, and that scene is told it is open again
  ## (it heard "close"). An ESP32 let the scene it left go for the room and
  ## draws the error; with no scene to go back to, so does the next pass here.
  if sceneId.isNone or not hasExportedScene(sceneId.get()):
    return
  let host = self.sceneHost
  host.makeCurrent(sceneId.get())
  try:
    discard host.ensureScene()
  except Exception:
    discard # the next pass draws why

proc selectScene(self: RunnerThread, payload: JsonNode): bool =
  ## `setCurrentScene`. True when the frame has something new to draw: it
  ## switched, or `state` was applied to the scene already showing. The switch
  ## is the host's (single_scene_host.selectFromEvent: "close" to the scene
  ## left, which stays in its window, the layout along to the next one, that
  ## one started or brought forward, told the switch, then "open").
  # An uploaded scene and a deployed one with the same id are one scene here:
  # the uploaded copy, while its set is resident (scenes.nim). A client
  # written for a runtime before 2026.10.18 may still name it "uploaded/<id>".
  let sceneId = withoutLegacyUploadedPrefix(SceneId(payload{"sceneId"}.getStr()))
  if sceneId.string != payload{"sceneId"}.getStr():
    payload["sceneId"] = %sceneId.string
  if not hasExportedScene(sceneId):
    self.logSignal(withEventPayload(%*{"event": "dispatchEvent:error", "error": "Scene not found",
        "sceneId": sceneId.string, "contextEvent": "setCurrentScene"}, "setCurrentScene", payload,
        secretStateFieldNames(), unknownScene = true))
    return false
  let host = self.sceneHost
  let leaving = host.sceneId
  if leaving == some(sceneId):
    if hasStatePayload(payload) and host.scene.isNil:
      # Before its first render: there is no instance to hand the state to.
      self.logSignal(%*{"event": "dispatchEvent:error", "error": "Scene not initialized",
          "sceneId": sceneId.string, "contextEvent": "setCurrentScene"})
      return false
    return host.selectFromEvent(payload)
  if not host.selectFromEvent(payload):
    return false
  # Started at the switch, not at the next render pass: a Pi holds every scene
  # it showed, so there is nothing to wait for, and what is queued behind the
  # switch finds the scene there.
  try:
    discard host.ensureScene()
  except Exception:
    self.backTo(leaving)
    raise
  true

proc runtimeCommand(self: RunnerThread, command: RuntimeCommand, payload: JsonNode) =
  ## The device commands. None of them reaches a scene.
  case command
  of rcMetrics:
    logMetricsNow()
  of rcReload:
    self.logger.log(%*{"event": "reload", "message": "Reloading config and interpreted scenes"})
    self.beginSceneLoading()
    try:
      updateFrameConfigFrom(self.frameConfig, loadConfig())
      # The logger and metrics threads run on copies, not on this ref.
      applyLoggerSettings(self.frameConfig)
      applyMetricsSettings(self.frameConfig)
      # A reload is how a display rotation reaches this runtime: the panel's
      # size (and rotation) changed, and `input_state` copies the geometry when
      # the loop is made, so a touch would be read against the old panel. The
      # browser preview re-makes its input state for the same reason.
      let loop = self.sceneEvents
      let keyboardAt = loop.inputState.keyboardAt
      loop.inputState = initInputState(self.frameConfig)
      loop.inputState.keyboardAt = keyboardAt
      # A new processor speed (`cpu_mode`) takes effect here, no restart.
      applyCpuMode(self.frameConfig.deviceConfig.cpuMode)
      # So does the sound: its volume, mute and route (docs/audio.md).
      applySound(self.frameConfig)
    except Exception as e:
      self.logger.log(%*{"event": "reload:config:error", "error": e.msg, "stacktrace": e.getStackTrace()})
    reloadInterpretedScenes(self.logger)
    applyDeployToUploads()
    # A sound in the background of a scene the frame no longer has stops.
    stopSceneSoundsUnless(proc (sceneId: string): bool = hasExportedScene(sceneId.SceneId))
    # The layout a save named with them (`layout_choice`).
    takeAskedLayout()
    # Every scene is read again, the layouts too: what a desktop kept (its
    # windows) goes to the next one (interpreter.carryLayoutState).
    self.carryDesktop()
    let host = self.sceneHost
    host.dropScene()
    host.dropWindows()
    dropParkedLayout()
    self.currentSceneId = getFirstSceneId()
    self.configureControlCode()
    self.configureLocalAccessOverlay()
    self.configureLinkCodeOverlay()
    self.forceSceneReload = true
    self.triggerRenderNext = true
    wakeRenderLoop()
    self.announceNextRender = true
  of rcRestart:
    self.logger.log(%*{"event": "restart", "message": "Restarting FrameOS runtime"})
    self.keepWindows(now = true)
    quit(QuitSuccess)
  of rcReboot:
    # A scheduled `{event: "reboot"}` entry (the cloud-safe "automatic
    # reboot") lands here; the cloud `reboot` verb runs the same
    # detached command from hub_client. The runtime keeps going until
    # init takes it down, so the log line gets out first.
    self.logger.log(%*{"event": "reboot", "message": "Rebooting the device"})
    self.keepWindows(now = true)
    rebootSystemDetached()
  of rcVoiceChat:
    # The ESP32 firmware's (docs/voice-chat.md): a Pi frame has no
    # microphone path, and `hosts.linux` says so in the contract.
    self.logger.log(%*{"event": "voiceChat:unsupported", "message": "Voice chat is not on this frame"})
  of rcToggleLight:
    # An ESP32 e-paper's front light (docs/buttons.md "The light").
    self.logger.log(%*{"event": "toggleLight:unsupported", "message": "This frame has no light of its own"})
  of rcVolumeUp, rcVolumeDown, rcSetVolume, rcToggleMute:
    # The frame's volume (docs/audio.md "Commands"): kept, said in a
    # `sound:volume` line, and heard at the new level.
    runVolumeCommand(self.frameConfig, $command, payload, $commandOrigin)
  of rcUploadScenes:
    let (mainSceneId, sceneIds) = updateUploadedScenesFromPayload(payload)
    if mainSceneId.isNone:
      self.logger.log(%*{"event": "uploadScenes:error", "error": "No scenes provided"})
      return
    self.beginSceneLoading()
    if payload.hasKey("state") and payload["state"].kind == JObject:
      setPersistedStateFromPayload(mainSceneId.get(), payload["state"])
    # The layout goes along to the main scene, as on any switch: the same one
    # when it is not among the scenes replaced, else what it kept (its
    # windows) to the next one. Its windows are drawn anew either way, and
    # the instances of the scenes replaced go
    # (single_scene_host.scenesReplaced).
    self.carryDesktop()
    self.sceneHost.scenesReplaced(sceneIds, mainSceneId.get())
    stopSceneSoundsUnless(proc (sceneId: string): bool = hasExportedScene(sceneId.SceneId))
    self.forceSceneReload = true
    self.triggerRenderNext = true
    wakeRenderLoop()

proc sceneHost*(self: RunnerThread): SingleSceneHost =
  ## This runner's scene host and, with it, its dispatcher, made on first use.
  ## Owned by the runner thread: every other thread reaches it through
  ## `eventChannel`.
  if self.host.isNil:
    let host = SingleSceneHost(
      frameConfig: self.frameConfig,
      logger: self.logger,
      sceneId: some(self.firstSceneId),
      # Every scene the frame showed stays, in the host's `windows`, and none
      # is let go for room: a Pi has no limit (app_runtime.windowLimit).
      windowed: true,
      # The scene switched to always heard the `setCurrentScene` here.
      tellsEverySwitch: true,
      definitionOf: definitionOf,
      runScene: proc (scene: FrameScene, event: string, payload: JsonNode) =
        self.runSceneEvent(scene, event, payload),
      initialState: proc (sceneId: SceneId): JsonNode = loadPersistedState(sceneId),
      requestSelect: proc (sceneId: string): bool =
        # A switch is made at once. The new scene's init is part of the wait
        # the loading mark is for.
        self.beginSceneLoading()
        self.host.makeCurrent(SceneId(sceneId))
        true,
      sceneOrder: proc (): seq[SceneId] = sceneOrderSnapshot(),
      sceneCategory: proc (sceneId: SceneId, at: int): string = getSceneListing(sceneId).category,
      runtimeCommand: proc (command: RuntimeCommand, payload: JsonNode) = self.runtimeCommand(command, payload),
      displayPower: proc (on: bool) =
        if on: drivers.turnOn() else: drivers.turnOff(),
      logEntry: proc (entry: JsonNode) = self.logSignal(entry),
      failed: proc (what: string, sceneId: SceneId, error: ref Exception) =
        if what == "window":
          self.logSignal(%*{"event": "render:error:scene:init", "sceneId": sceneId.string, "error": $error.msg})
        else:
          self.logSignal(%*{"event": "event:error", "name": what, "sceneId": sceneId.string, "error": $error.msg,
            "stacktrace": error.getStackTrace()}),
    )
    self.host = host
    host.start()
    # The dispatcher's host is the scene host's, but for what a Pi answers
    # its own way.
    let loop = host.events
    loop.host.requestRender = proc () = (self.triggerRenderNext = true; wakeRenderLoop())
    loop.host.selectScene = proc (payload: JsonNode): bool = self.selectScene(payload)
    loop.host.sceneFor = proc (target: Option[SceneId]): FrameScene =
      # Every scene the frame showed is in memory, so an event aimed at one
      # reaches it; none is built for an event (docs/events.md "Known host
      # differences").
      let sceneId = if target.isSome: target.get() else: self.currentSceneId
      result = host.held(sceneId)
      if result.isNil:
        self.logSignal(%*{"event": "dispatchEvent:error", "error": "Scene not initialized",
            "sceneId": sceneId.string})
    # The registry's fields, which other threads read too (scenes.nim).
    loop.host.secretFields = proc (): seq[string] = secretStateFieldNames()
    loop.host.holdsScene = proc (sceneId: string): bool = knowsSceneFields(sceneId)
    # On this thread an event goes straight into the queue (channels.nim).
    localEventSink = proc (scene: Option[SceneId], event: string, payload: JsonNode, origin: EventOrigin) {.gcsafe.} =
      {.cast(gcsafe).}:
        loop.enqueue(origin, event, payload, scene)
  self.host

when defined(testing):
  type HeldScenes* = distinct SingleSceneHost
    ## The scenes a runner holds, by id, for a test to look at.

  proc scenes*(self: RunnerThread): HeldScenes =
    HeldScenes(self.sceneHost)

  proc getOrDefault*(held: HeldScenes, sceneId: SceneId, default: FrameScene = nil): FrameScene =
    result = SingleSceneHost(held).held(sceneId)
    if result.isNil:
      result = default

  proc hasKey*(held: HeldScenes, sceneId: SceneId): bool =
    not held.getOrDefault(sceneId).isNil

  proc `[]`*(held: HeldScenes, sceneId: SceneId): FrameScene =
    result = held.getOrDefault(sceneId)
    if result.isNil:
      raise newException(KeyError, "the runner holds no scene " & sceneId.string)

  proc len*(held: HeldScenes): int =
    SingleSceneHost(held).windows.len + ord(not SingleSceneHost(held).scene.isNil)

const MessageLoopYieldEvery = DefaultDrainBudget

proc canvasGenerationForRhythm(canvas: Image): int64 {.nimcall, raises: [].} =
  ## A frame-wide colour correction rewrites the canvas after every render: a
  ## kept panel would be corrected again. Asked of the panel canvas alone.
  {.cast(raises: []).}:
    if frameColorSettings.global.hasAdjustments():
      return -1
  panelCanvasGeneration(canvas)

rhythmCanvasGeneration = canvasGenerationForRhythm

const SoundOutputsEverySeconds = 10.0
var
  windowsKeptEverySeconds* = 2.0 ## a test looks more often
  soundOutputsLookedAt: float
  soundInputsSaid: JsonNode
    ## The inputs the last `sound:outputs` line said: a microphone plugged in
    ## says the line again.

proc startMessageLoop*(self: RunnerThread, maxIterations = -1): Future[void] {.async.} =
  var waitTime = 10
  var iterations = 0
  var windowsKeptAt = epochTime()
  let events = self.sceneEvents
  # The detached `frameos upgrade` child reports only through its status file.
  # Following it here means every surface that reads the frame log sees the
  # upgrade happen — the frame's own admin page included, which before this
  # showed a spinner and then silence.
  var (upgradeWatcher, upgradeReplay) = initUpgradeLogWatcher(epochTime())
  if upgradeReplay != nil:
    self.logSignal(upgradeReplay)

  while true:
    # Heartbeat for systemd's WatchdogSec: stops when this thread hangs in a
    # render or event handler, so a wedged runner restarts the service.
    notifyWatchdog()
    inc iterations
    if self.stopMessageLoop or (maxIterations > 0 and iterations > maxIterations):
      break
    consumeRunnerWake()
    # Everything the other threads sent goes into the dispatcher's queue, which
    # is where the contract's coalescing happens: touch drags queue hundreds of
    # moves while a render blocks this loop, and replaying each one is
    # pointless. What does not fit stays in the channel for the next pass.
    while events.pending < events.laneCapacity:
      let (received, msg) = eventChannel.tryRecv()
      if not received:
        break
      events.enqueue(msg[3], msg[1], msg[2], msg[0])
    # What the input drivers sent as structs: no JSON until a listener wants it.
    while events.pending < events.laneCapacity:
      let (received, input) = inputChannel.tryRecv()
      if not received:
        break
      events.enqueueInput(eoDriver, input)
    # Time passing for what is held: a long press, a button's repeats, the
    # cursor hiding. Cheap when nothing is.
    discard events.tick()
    # Async JavaScript (docs/async-js.md): the fetches answered and
    # the sleeps over let their apps' code run on, to its next await. Never
    # inside a render: both loops share this thread.
    if pumpJsAsync() > 0:
      waitTime = 1

    # One burst. Both loops share one thread, and a scene whose event handler
    # re-dispatches keeps the queue non-empty forever — so the dispatcher hands
    # back after a burst even though more is queued, and a frame under such a
    # scene still refreshes.
    if events.drain(MessageLoopYieldEvery) > 0:
      waitTime = 1
      if events.pending > 0:
        await sleepAsync(1)
      continue

    # after we have processed all queued messages
    let droppedEvents = eventsDroppedCounter.exchange(0) + events.dropped
    events.dropped = 0
    if droppedEvents > 0:
      self.logSignal(%*{"event": "events:dropped", "count": droppedEvents})
    let upgradeLine = upgradeWatcher.poll(epochTime())
    if upgradeLine != nil:
      self.logSignal(upgradeLine)
    # The recording mark comes and goes with what hears: a pass draws it on,
    # or takes it away once the recording ended between passes.
    if self.recordingMarkDrawn != recording() and not self.isRendering:
      self.triggerRenderNext = true
    # The sound's outputs, looked at now and then: a monitor plugged in, a
    # USB card pulled. A backend keeps the list a `sound:outputs` line says.
    let now = epochTime()
    if now - windowsKeptAt >= windowsKeptEverySeconds:
      windowsKeptAt = now
      self.keepWindows()
    if now - soundOutputsLookedAt >= SoundOutputsEverySeconds:
      soundOutputsLookedAt = now
      let inputs = soundInputsJson(self.frameConfig)
      if soundOutputsChanged() or inputs != soundInputsSaid:
        soundInputsSaid = inputs
        # Each output says whether media and signals go to it now, each input
        # whether a recording and the voice chat hear with it; `route` is the
        # frame's choice ("" automatic).
        let wanted = self.frameConfig.soundSettings()
        let microphone = self.frameConfig.microphoneSettings()
        self.logSignal(%*{"event": "sound:outputs", "outputs": soundOutputsJson(), "inputs": inputs,
          "route": {"media": wanted.media, "feedback": wanted.feedback, "record": microphone.record,
            "voice": microphone.voice}})
    if self.triggerRenderNext and not self.isRendering:
      await sleepAsync(1)
    else:
      # A worker's answer wakes the loop (js_io.nim); a sleep ending does not.
      let sleepEnds = nextJsAsyncMs()
      await sleepOrWake(if sleepEnds >= 0: min(waitTime, max(sleepEnds, 1)) else: waitTime)
      if uiGlideDue():
        # A box let go whose last picture is drawn: its next now.
        waitTime = 1
      elif uiTimersPending() or events.inputState.buttonsBusy > 0 or events.inputState.pointersDown > 0:
        # A key's light to put out, a held key to type again, a key or a
        # finger held to its long press, a tap's double-press window: on time.
        waitTime = min(waitTime, 20)
      elif waitTime < 200:
        waitTime += 5

when defined(testing):
  proc configureOverlaysForTest*(self: RunnerThread) =
    ## What `createRunnerThread` configures before its first render.
    self.configureControlCode()
    self.configureLinkCodeOverlay()

proc createRunnerThread*(args: (FrameConfig, Logger, Option[SceneId])) =
  {.cast(gcsafe).}:
    var runnerThread = RunnerThread(
      frameConfig: args[0],
      firstSceneId: if args[2].isSome: args[2].get() else: getFirstSceneId(),
      lastRenderAt: 0,
      sleepFuture: none(Future[void]),
      isRendering: false,
      triggerRenderNext: false,
      announceNextRender: true,
      logger: args[1]
    )
    runnerThread.configureControlCode()
    runnerThread.configureLocalAccessOverlay()
    runnerThread.configureLinkCodeOverlay()
    # The scene switcher's list and pictures (system/sceneSwitcher).
    installSceneSwitcherHooks()
    runnerThread.installWindowHooks()
    restoreDesktop(safeMode = runnerThread.currentSceneId.string == bootGuardFallbackSceneId())

    waitFor runnerThread.startRenderLoop() and runnerThread.startMessageLoop()

proc newRunner*(frameConfig: FrameConfig): RunnerControl =
  # create a separate logger, so we can pause it when rendering fast
  var logger = newLogger(frameConfig)
  result = RunnerControl(
    start: proc (firstSceneId: Option[SceneId]) = createThread(thread, createRunnerThread, (frameConfig, logger,
        firstSceneId)),
  )
  setLastImage(renderError(frameConfig.renderWidth(), frameConfig.renderHeight(), "FrameOS booting..."))
