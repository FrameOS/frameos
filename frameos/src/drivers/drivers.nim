
import std/[dynlib, json, options, os]
import pixie
import frameos/types
import frameos/driver_context as driverContext
import frameos/device_setup
import frameos/channels as hostChannels
import frameos/driver_abi
import frameos/driver_render_hint
import frameos/utils/dither
from frameos/utils/asset_colors import assetColorsPanelPalette
from frameos/utils/image import rotateDegrees


type
  DriverSpec = object
    name: string
    libraryName: string
    canSetup: bool
    canRender: bool
    canPng: bool
    canTurnOnOff: bool

  LoadedDriver = object
    spec: DriverSpec
    library: LibHandle
    instance: pointer
    render: DriverRenderProc
    earlierRender: DriverEarlierRenderProc
    detectedDisplaySize: DriverDetectedDisplaySizeProc
    panelCanvas: DriverPanelCanvasProc
    displayBattery: DriverDisplayBatteryProc
    setRenderPalette: DriverSetRenderPaletteProc
    setRenderRotation: DriverSetRenderRotationProc
    toPng: DriverToPngProc
    turnOn: DriverActionProc
    turnOff: DriverActionProc
    setInputHook: DriverSetInputHookProc

let driverSpecs: seq[DriverSpec] = @[]

var loadedDrivers: seq[LoadedDriver] = @[]
var setupLibraries: seq[LibHandle] = @[]

proc buildDriverContext(frameOS: FrameOS): driverContext.DriverContext =
  let sourceConfig = frameOS.frameConfig
  let sourceDeviceConfig = sourceConfig.deviceConfig
  var deviceConfig = driverContext.DeviceConfig(
    vcom: 0.0,
    partial: false,
    partialMaxAreaPercent: 0.0,
    partialMaxRefreshesBeforeFull: 0,
    httpUploadUrl: "",
    httpUploadHeaders: @[],
    pins: driverContext.PinOverrides(rst: -1, dc: -1, cs: -1, busy: -1, sclk: -1, mosi: -1, pwr: -1),
  )
  if not sourceDeviceConfig.isNil:
    deviceConfig.vcom = sourceDeviceConfig.vcom
    deviceConfig.partial = sourceDeviceConfig.partial
    deviceConfig.partialMaxAreaPercent = sourceDeviceConfig.partialMaxAreaPercent
    deviceConfig.partialMaxRefreshesBeforeFull = sourceDeviceConfig.partialMaxRefreshesBeforeFull
    deviceConfig.httpUploadUrl = sourceDeviceConfig.httpUploadUrl
    deviceConfig.emdxHost = sourceDeviceConfig.emdxHost
    deviceConfig.emdxPin = sourceDeviceConfig.emdxPin
    deviceConfig.emdxMac = sourceDeviceConfig.emdxMac
    deviceConfig.emdxServePort = sourceDeviceConfig.emdxServePort
    deviceConfig.epaperWaveform = sourceDeviceConfig.epaperWaveform
    deviceConfig.epaperWaveformOptions = sourceDeviceConfig.epaperWaveformOptions
    if not sourceDeviceConfig.pins.isNil:
      deviceConfig.pins = driverContext.PinOverrides(
        rst: sourceDeviceConfig.pins.rst,
        dc: sourceDeviceConfig.pins.dc,
        cs: sourceDeviceConfig.pins.cs,
        busy: sourceDeviceConfig.pins.busy,
        sclk: sourceDeviceConfig.pins.sclk,
        mosi: sourceDeviceConfig.pins.mosi,
        pwr: sourceDeviceConfig.pins.pwr,
      )
    for header in sourceDeviceConfig.httpUploadHeaders:
      deviceConfig.httpUploadHeaders.add(driverContext.HttpHeaderPair(
        name: header.name,
        value: header.value,
      ))

  var palette = driverContext.PaletteConfig(colors: @[])
  if not sourceConfig.palette.isNil:
    palette.colors = sourceConfig.palette.colors

  var config = driverContext.DriverFrameConfig(
    mode: sourceConfig.mode,
    device: sourceConfig.device,
    debug: sourceConfig.debug,
    width: sourceConfig.width,
    height: sourceConfig.height,
    deviceConfig: deviceConfig,
    gpioButtons: @[],
    grabKeyboard: not sourceConfig.inputSettings.isNil and sourceConfig.inputSettings.grabKeyboard,
    palette: palette,
  )
  for button in sourceConfig.gpioButtons:
    config.gpioButtons.add(driverContext.GPIOButton(pin: button.pin, label: button.label, role: button.role))

  var logger = driverContext.DriverLogger(
    log: nil,
    enabled: false,
    debug: sourceConfig.debug,
  )
  if not frameOS.logger.isNil:
    logger = driverContext.DriverLogger(
      log: frameOS.logger.log,
      enabled: frameOS.logger.enabled,
      debug: sourceConfig.debug,
    )

  result = driverContext.DriverContext(
    frameConfig: config,
    logger: logger,
  )

proc syncDriverContext(frameOS: FrameOS, context: driverContext.DriverContext) =
  if frameOS.isNil or frameOS.frameConfig.isNil or context.isNil or context.frameConfig.isNil:
    return
  frameOS.frameConfig.width = context.frameConfig.width
  frameOS.frameConfig.height = context.frameConfig.height

# The host object the drivers were initialised for, so a geometry a driver
# only learns later (the framebuffer's late KMS probe) can be folded into its
# config after a render; frameos/display_detect persists the change.
var activeFrameOS: FrameOS = nil

proc foldDetectedDisplaySize(size: Option[(int, int)]) =
  ## A driver learned the real panel geometry after init (late KMS fbdev):
  ## update the host config; frameos/display_detect persists it.
  if size.isNone or activeFrameOS.isNil or activeFrameOS.frameConfig.isNil:
    return
  activeFrameOS.frameConfig.width = size.get()[0]
  activeFrameOS.frameConfig.height = size.get()[1]


proc availableDriverNames*(): seq[string] =
  return @[]

proc hostLog(event: cstring) {.cdecl, gcsafe.} =
  ## Borrowed JSON text from the driver `.so` (frameos/driver_abi): parse it
  ## into THIS runtime's heap before it can reach a channel, and never keep
  ## the cstring — the buffer belongs to the library and is gone the moment
  ## this returns.
  if event.isNil:
    return
  let text = $event
  var payload: JsonNode
  try:
    payload = parseJson(text)
  except CatchableError:
    payload = %*{"event": "driver:log:unparseable", "raw": text}
  hostChannels.log(payload)

proc hostSendEvent(sceneId: cstring, event: cstring, payload: cstring) {.cdecl, gcsafe.} =
  if event.isNil:
    return
  let sceneText = if sceneId.isNil: "" else: $sceneId
  let scene = if sceneText.len == 0: none(SceneId) else: some(sceneText.SceneId)
  var parsed: JsonNode
  try:
    parsed = if payload.isNil: newJObject() else: parseJson($payload)
  except CatchableError:
    parsed = newJObject()
  # The origin is this entry point's to say, never the library's: whatever
  # crosses the driver ABI is a driver talking.
  hostChannels.sendEvent(scene, $event, parsed, eoDriver)

proc hostInputEvent(event: ptr DriverInputEvent) {.cdecl, gcsafe.} =
  ## Input as a struct from an input driver `.so` (frameos/driver_abi): copied
  ## out of the borrowed pointer into the runner's value channel. The origin is
  ## this entry point's to say, as with hostSendEvent.
  if event.isNil:
    return
  hostChannels.sendInputEvent(event[])

proc driverLibraryPath(spec: DriverSpec): string =
  getAppDir() / "drivers" / spec.libraryName

proc loadRequiredSymbol[T](library: LibHandle, driverName: string, symbol: string): T =
  let address = symAddr(library, symbol)
  if address.isNil:
    hostChannels.log(%*{"event": "driver:shared:error", "driver": driverName,
        "error": "Missing symbol", "symbol": symbol})
    return nil
  cast[T](address)

proc loadOptionalSymbol[T](library: LibHandle, symbol: string): T =
  ## For symbols a driver may legitimately not export (see
  ## DriverEarlierRenderProc in frameos/driver_abi). Silent by design: a
  ## missing optional symbol is an older `.so`, not an error to log once per
  ## driver per boot.
  let address = symAddr(library, symbol)
  if address.isNil:
    return nil
  cast[T](address)

proc setupSharedDriver(spec: DriverSpec, driverCtx: driverContext.DriverContext): SetupResult =
  let path = driverLibraryPath(spec)
  setupLog("FrameOS setup: shared driver " & spec.name & ": loading " & path)
  let library = loadLib(path)
  if library.isNil:
    setupLog("FrameOS setup: shared driver " & spec.name & ": failed to load " & path)
    setupLog("FrameOS setup: shared driver " & spec.name & ": file exists: " & $fileExists(path))
    setupLog("FrameOS setup: shared driver " & spec.name & ": LD_LIBRARY_PATH=" & getEnv("LD_LIBRARY_PATH"))
    raise newException(OSError, "Unable to load driver library: " & path)
  let setupProc = loadRequiredSymbol[DriverSetupProc](library, spec.name, "frameos_driver_setup")
  if setupProc.isNil:
    raise newException(OSError, "Missing setup symbol for driver: " & spec.name)
  setupLog("FrameOS setup: shared driver " & spec.name & ": running setup")
  result.rebootRequired = setupProc(cast[pointer](driverCtx))
  setupLibraries.add(library)
  setupLog("FrameOS setup: shared driver " & spec.name & ": setup complete")

proc setupSharedDrivers(frameOS: FrameOS): SetupResult =
  setupLog("FrameOS setup: shared driver registry: building context")
  let driverCtx = buildDriverContext(frameOS)
  setupLog("FrameOS setup: shared driver registry: selected " & $driverSpecs.len & " driver(s)")
  for spec in driverSpecs:
    if spec.canSetup:
      let setupSpec = spec
      addSetupResult(result, runSetupStep(setupSpec.name, proc(): SetupResult = setupSharedDriver(setupSpec, driverCtx)))
      syncDriverContext(frameOS, driverCtx)

proc init*(frameOS: FrameOS) =
  loadedDrivers = @[]
  let driverCtx = buildDriverContext(frameOS)
  activeFrameOS = frameOS
  for spec in driverSpecs:
    let path = driverLibraryPath(spec)
    let library = loadLib(path)
    if library.isNil:
      hostChannels.log(%*{"event": "driver:shared:error", "driver": spec.name,
          "error": "Unable to load driver library", "path": path})
      continue

    let initProc = loadRequiredSymbol[DriverInitProc](library, spec.name, "frameos_driver_init")
    if initProc.isNil:
      unloadLib(library)
      continue

    var loaded = LoadedDriver(
      spec: spec,
      library: library,
      instance: initProc(cast[pointer](driverCtx), hostLog, hostSendEvent),
    )
    if spec.canRender:
      loaded.render = loadRequiredSymbol[DriverRenderProc](library, spec.name, "frameos_driver_render")
      loaded.earlierRender = loadOptionalSymbol[DriverEarlierRenderProc](library,
          "frameos_driver_earlier_render_seconds")
      loaded.detectedDisplaySize = loadOptionalSymbol[DriverDetectedDisplaySizeProc](library,
          "frameos_driver_detected_display_size")
      # The canvas the panel takes as it is (frameos/driver_render_hint).
      # Optional: a `.so` from before it is handed an RGBA image, as before.
      loaded.panelCanvas = loadOptionalSymbol[DriverPanelCanvasProc](library,
          "frameos_driver_panel_canvas")
      # The charge of a display with a battery of its own
      # (frameos/driver_render_hint). Optional: a `.so` from before it has none.
      loaded.displayBattery = loadOptionalSymbol[DriverDisplayBatteryProc](library,
          "frameos_driver_display_battery")
      # A photo's own dither palette (frameos/utils/asset_colors). Optional:
      # a `.so` from before it keeps the panel's built-in palette.
      loaded.setRenderPalette = loadOptionalSymbol[DriverSetRenderPaletteProc](library,
          "frameos_driver_set_render_palette")
      # The rotation the frame still owes, for a driver that turns it itself
      # (frameos/driver_render_hint). Optional: a `.so` from before it is
      # handed the frame turned by the host, as before.
      loaded.setRenderRotation = loadOptionalSymbol[DriverSetRenderRotationProc](library,
          "frameos_driver_set_render_rotation")
    # An input driver that speaks structs (frameos/driver_abi). Optional: a
    # `.so` from before it keeps sending JSON events, which the host still takes.
    loaded.setInputHook = loadOptionalSymbol[DriverSetInputHookProc](library, "frameos_driver_set_input_hook")
    if not loaded.setInputHook.isNil:
      loaded.setInputHook(hostInputEvent)
    if spec.canPng:
      loaded.toPng = loadRequiredSymbol[DriverToPngProc](library, spec.name, "frameos_driver_to_png")
    if spec.canTurnOnOff:
      loaded.turnOn = loadRequiredSymbol[DriverActionProc](library, spec.name, "frameos_driver_turn_on")
      loaded.turnOff = loadRequiredSymbol[DriverActionProc](library, spec.name, "frameos_driver_turn_off")
    loadedDrivers.add(loaded)
    syncDriverContext(frameOS, driverCtx)
    hostChannels.log(%*{"event": "driver:shared", "driver": spec.name, "path": path, "loaded": true})

proc render*(image: Image, rotation = 0) =
  ## `image` as the scene drew it; `rotation` (frame.json `rotate`) is what it
  ## still owes on its way to the panel. A driver whose panel hint says it
  ## rotates (frameos/driver_render_hint) is handed it as it is and stages the
  ## turned rows itself; anything else gets it turned here first, as before.
  let rotation = ((rotation mod 360) + 360) mod 360
  var onPanel = rotation != 0 and panelCanvas().rotates
  for driver in loadedDrivers:
    if driver.spec.canRender and not driver.render.isNil and driver.setRenderRotation.isNil:
      onPanel = false
  let frame = if rotation == 0 or onPanel: image else: image.rotateDegrees(rotation)
  # The host's copy of the palette override (frameos/utils/dither), flattened
  # into ints the library's own copy is set from before every render; a
  # count of 0 clears it. Values only, borrowed for the call. The library
  # never hears the frame's colors, so when they move the dither's inks
  # (utils/asset_colors `refreshDitherInks`) it gets them applied, onto the
  # panel's palette as the host knows it, as its override.
  let palette =
    if ditherInksActive() and assetColorsPanelPalette.len > 0:
      ditherInks(fitPaletteOverride(renderPaletteOverride, assetColorsPanelPalette))
    else:
      renderPaletteOverride
  var paletteInts: seq[cint] = @[]
  for color in palette:
    paletteInts.add(color[0].cint)
    paletteInts.add(color[1].cint)
    paletteInts.add(color[2].cint)
  let paletteCount = cint(paletteInts.len div 3)
  for driver in loadedDrivers:
    if driver.spec.canRender and not driver.render.isNil:
      if not driver.setRenderPalette.isNil:
        driver.setRenderPalette(driver.instance,
          (if paletteCount > 0: paletteInts[0].addr else: nil), paletteCount)
      if not driver.setRenderRotation.isNil:
        driver.setRenderRotation(driver.instance, cint(if onPanel: rotation else: 0))
      driver.render(driver.instance, cast[pointer](frame))
      # "Call me back sooner than the interval" — the library's own copy of
      # the request (frameos/driver_render_hint), folded into ours. Polled
      # immediately after the call that could have set it.
      if not driver.earlierRender.isNil:
        requestEarlierRender(driver.earlierRender(driver.instance).float)
      if not driver.detectedDisplaySize.isNil:
        foldDetectedDisplaySize(unpackDetectedDisplaySize(driver.detectedDisplaySize(driver.instance)))
      if not driver.panelCanvas.isNil:
        unpackPanelCanvas(driver.panelCanvas(driver.instance))
      if not driver.displayBattery.isNil:
        foldDisplayBattery(driver.displayBattery(driver.instance).int)
  # Statically linked drivers share this module's hint copy; shared
  # libraries answered through their exported symbol above.
  foldDetectedDisplaySize(takeDetectedDisplaySize())

proc toPng*(rotate: int, flip: string): string =
  for driver in loadedDrivers:
    if driver.spec.canPng and not driver.toPng.isNil:
      var length = 0
      let data = driver.toPng(driver.instance, rotate.cint, flip.cstring, addr length)
      if data.isNil or length <= 0:
        return ""
      result = newString(length)
      copyMem(addr result[0], data, length)
      return
  result = ""

proc turnOn*() =
  for driver in loadedDrivers:
    if driver.spec.canTurnOnOff and not driver.turnOn.isNil:
      driver.turnOn(driver.instance)

proc turnOff*() =
  for driver in loadedDrivers:
    if driver.spec.canTurnOnOff and not driver.turnOff.isNil:
      driver.turnOff(driver.instance)




proc setupLocalDrivers(frameOS: FrameOS): SetupResult =
  let driverCtx = buildDriverContext(frameOS)
  result = setupOk()
  syncDriverContext(frameOS, driverCtx)


proc setupDriverNames*(): seq[string] =
  return @[]

proc setup*(frameOS: FrameOS): SetupResult =
  setupLog("FrameOS setup: shared driver setup: starting")
  addSetupResult(result, setupSharedDrivers(frameOS))
  setupLog("FrameOS setup: shared driver setup: complete")
  setupLog("FrameOS setup: local driver setup: starting")
  addSetupResult(result, setupLocalDrivers(frameOS))
  setupLog("FrameOS setup: local driver setup: complete")
    