from __future__ import annotations

import json
import re

from app.drivers.drivers import Driver

COMPILATION_MODE_STATIC = "static"
COMPILATION_MODE_PRECOMPILED = "precompiled"
DEFAULT_COMPILATION_MODE = COMPILATION_MODE_PRECOMPILED
VALID_COMPILATION_MODES = {
    COMPILATION_MODE_STATIC,
    COMPILATION_MODE_PRECOMPILED,
}

# Retired 2026-08-16. `shared` built every driver AND every compiled scene as
# its own `.so`; `shared-scenes` built the drivers into the binary and the
# scenes as one `scenes.so`. Both handed Nim refs (FrameScene, JsonNode,
# render contexts) across a `.so` boundary in both directions, and every
# shared library carries its own ORC runtime — a ref one runtime allocated and
# the other decref'd crashes the host outright once ORC considers its type
# cyclic (see docs/todo.md). That is the largest such surface in the tree, it
# had no known users, and every mode was another row in the deploy matrix.
#
# Frames that stored either value still exist, so they map to the mode that
# gives them the same thing without the hazard: everything compiled into one
# binary. Note this is a widening, not a downgrade — `static` builds compiled
# scenes exactly as before, just linked in rather than dlopen'd.
LEGACY_COMPILATION_MODES = {
    "shared": COMPILATION_MODE_STATIC,
    "shared-scenes": COMPILATION_MODE_STATIC,
}


def normalize_compilation_mode(value: str | None) -> str:
    normalized = (value or DEFAULT_COMPILATION_MODE).strip().lower()
    if normalized in LEGACY_COMPILATION_MODES:
        return LEGACY_COMPILATION_MODES[normalized]
    if normalized not in VALID_COMPILATION_MODES:
        return DEFAULT_COMPILATION_MODE
    return normalized


def frame_compilation_mode(frame) -> str:
    if getattr(frame, "mode", None) == "buildroot":
        buildroot_settings = getattr(frame, "buildroot", None) or {}
        return normalize_compilation_mode(buildroot_settings.get("compilationMode"))
    rpios_settings = getattr(frame, "rpios", None) or {}
    return normalize_compilation_mode(rpios_settings.get("compilationMode"))


def compilation_mode_uses_shared_drivers(value: str | None) -> bool:
    """True when the drivers ship as `.so`s the binary dlopens at startup.

    Only `precompiled` does, and only for drivers: the release binary is one
    prebuilt artifact, so the panel it talks to has to arrive beside it. Scenes
    never cross a `.so` boundary any more — under `precompiled` they are
    interpreted, and a frame with compiled scenes builds `static`.
    """
    return normalize_compilation_mode(value) == COMPILATION_MODE_PRECOMPILED


def compiled_drivers(drivers: dict[str, Driver]) -> list[Driver]:
    return [driver for driver in drivers.values() if driver.import_path]


def setup_drivers(drivers: dict[str, Driver]) -> list[Driver]:
    return [driver for driver in drivers.values() if driver.setup_import_path or driver.lines]


def driver_library_filename(driver: Driver) -> str:
    suffix = driver.name
    if driver.name == "waveshare" and driver.variant:
        safe_variant = re.sub(r"[^A-Za-z0-9_]+", "_", driver.variant).strip("_")
        if safe_variant:
            suffix = f"{driver.name}_{safe_variant}"
    return f"{suffix}.so"


def nim_string_literal(value: str) -> str:
    return json.dumps(value)


def nim_string_seq_literal(values: list[str]) -> str:
    return "@[" + ", ".join(nim_string_literal(value) for value in values) + "]"


def driver_context_helpers_nim() -> str:
    return """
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
"""


def setup_parts_nim(
    drivers: dict[str, Driver],
    include_compiled_drivers: bool = True,
) -> tuple[list[str], list[str], list[str]]:
    imports: list[str] = []
    setup_calls: list[str] = []
    names: list[str] = []
    imported_aliases: set[str] = set()

    for driver in setup_drivers(drivers):
        if driver.import_path and not include_compiled_drivers:
            continue
        if driver.setup_import_path:
            alias = f"{driver.name}SetupDriver"
            if alias not in imported_aliases:
                imports.append(f"import {driver.setup_import_path} as {alias}")
                imported_aliases.add(alias)
            setup_calls.append(
                f'addSetupResult(result, runSetupStep("{driver.name}", proc(): SetupResult = {alias}.setup(driverCtx)))'
            )
            names.append(driver.name)
        if driver.lines:
            setup_calls.append(
                f'addSetupResult(result, runSetupStep("{driver.name}", proc(): SetupResult = setupBootConfig({nim_string_seq_literal(driver.lines)})))'
            )
            names.append(driver.name)

    return imports, setup_calls, names


def setup_helpers_nim(
    drivers: dict[str, Driver],
    include_compiled_drivers: bool = True,
    setup_proc_name: str = "setup",
    setup_proc_exported: bool = True,
    include_setup_driver_names: bool = True,
) -> tuple[list[str], str, str]:
    imports, setup_calls, names = setup_parts_nim(
        drivers,
        include_compiled_drivers=include_compiled_drivers,
    )
    newline = "\n"
    setup_body = (newline + "  ").join(setup_calls or ["result = setupOk()"])
    names_source = nim_string_seq_literal(names)
    names_proc = (
        f"""
proc setupDriverNames*(): seq[string] =
  {("return " + names_source) if names else "result = @[]"}
"""
        if include_setup_driver_names
        else ""
    )
    setup_proc_star = "*" if setup_proc_exported else ""
    code = f"""
{names_proc}

proc {setup_proc_name}{setup_proc_star}(frameOS: FrameOS): SetupResult =
  let driverCtx = buildDriverContext(frameOS)
  {setup_body}
  syncDriverContext(frameOS, driverCtx)
"""
    return imports, code, names_source


def driver_library_context_helpers_nim() -> str:
    return """
proc driverLog(payload: JsonNode) =
  log(payload)

proc cloneDriverContext(source: DriverContext): DriverContext =
  var deviceConfig = DeviceConfig(
    vcom: 0.0,
    partial: false,
    partialMaxAreaPercent: 0.0,
    partialMaxRefreshesBeforeFull: 0,
    httpUploadUrl: "",
    httpUploadHeaders: @[],
    pins: PinOverrides(rst: -1, dc: -1, cs: -1, busy: -1, sclk: -1, mosi: -1, pwr: -1),
  )
  var palette = PaletteConfig(colors: @[])
  var config = DriverFrameConfig(
    mode: "",
    device: "",
    debug: false,
    width: 0,
    height: 0,
    deviceConfig: deviceConfig,
    gpioButtons: @[],
    grabKeyboard: false,
    palette: palette,
  )
  var logger = DriverLogger(log: driverLog, enabled: true, debug: false)

  if not source.isNil:
    if not source.logger.isNil:
      logger.enabled = source.logger.enabled
      logger.debug = source.logger.debug
    if not source.frameConfig.isNil:
      # {.cursor.}: a non-owning view of a ref THIS runtime did not allocate.
      # A plain `let` would incref and then decref it inside the library's own
      # ORC runtime, which is the whole hazard (frameos/driver_abi).
      let sourceConfig {.cursor.} = source.frameConfig
      config.mode = sourceConfig.mode
      config.device = sourceConfig.device
      config.debug = sourceConfig.debug
      config.width = sourceConfig.width
      config.height = sourceConfig.height
      config.grabKeyboard = sourceConfig.grabKeyboard
      if not sourceConfig.deviceConfig.isNil:
        deviceConfig.vcom = sourceConfig.deviceConfig.vcom
        deviceConfig.partial = sourceConfig.deviceConfig.partial
        deviceConfig.partialMaxAreaPercent = sourceConfig.deviceConfig.partialMaxAreaPercent
        deviceConfig.partialMaxRefreshesBeforeFull = sourceConfig.deviceConfig.partialMaxRefreshesBeforeFull
        deviceConfig.httpUploadUrl = sourceConfig.deviceConfig.httpUploadUrl
        deviceConfig.emdxHost = sourceConfig.deviceConfig.emdxHost
        deviceConfig.emdxPin = sourceConfig.deviceConfig.emdxPin
        deviceConfig.emdxMac = sourceConfig.deviceConfig.emdxMac
        deviceConfig.emdxServePort = sourceConfig.deviceConfig.emdxServePort
        if not sourceConfig.deviceConfig.pins.isNil:
          deviceConfig.pins = PinOverrides(
            rst: sourceConfig.deviceConfig.pins.rst,
            dc: sourceConfig.deviceConfig.pins.dc,
            cs: sourceConfig.deviceConfig.pins.cs,
            busy: sourceConfig.deviceConfig.pins.busy,
            sclk: sourceConfig.deviceConfig.pins.sclk,
            mosi: sourceConfig.deviceConfig.pins.mosi,
            pwr: sourceConfig.deviceConfig.pins.pwr,
          )
        for header in sourceConfig.deviceConfig.httpUploadHeaders:
          deviceConfig.httpUploadHeaders.add(HttpHeaderPair(name: header.name, value: header.value))
      if not sourceConfig.palette.isNil:
        palette.colors = sourceConfig.palette.colors
      for button in sourceConfig.gpioButtons:
        config.gpioButtons.add(GPIOButton(pin: button.pin, label: button.label, role: button.role))

  result = DriverContext(frameConfig: config, logger: logger)

proc syncHostDriverContext(host: DriverContext, local: DriverContext) =
  if host.isNil or host.frameConfig.isNil or local.isNil or local.frameConfig.isNil:
    return
  host.frameConfig.width = local.frameConfig.width
  host.frameConfig.height = local.frameConfig.height
"""


def write_drivers_nim(
    drivers: dict[str, Driver],
    compilation_mode: str = DEFAULT_COMPILATION_MODE,
) -> str:
    if compilation_mode_uses_shared_drivers(compilation_mode):
        return write_shared_drivers_nim(drivers)
    return write_static_drivers_nim(drivers)


def write_static_drivers_nim(drivers: dict[str, Driver]) -> str:
    imports = []
    vars = []
    init_drivers = []
    render_drivers = []
    png_drivers: list[str] = []
    on_drivers = []
    off_drivers = []
    setup_imports, setup_code, _setup_names = setup_helpers_nim(drivers)
    available_driver_names = [
        driver.name
        for driver in drivers.values()
        if driver.import_path or driver.setup_import_path or driver.lines
    ]
    available_driver_names_source = nim_string_seq_literal(available_driver_names)

    for driver in drivers.values():
        if driver.import_path:
            imports.append(f"import {driver.import_path} as {driver.name}Driver")
            vars.append(f"var {driver.name}DriverInstance: {driver.name}Driver.Driver")
            init_drivers.append(f"{driver.name}DriverInstance = {driver.name}Driver.init(driverCtx)")
            if driver.can_render:
                render_drivers.append(f"{driver.name}DriverInstance.render(image)")
            if driver.can_png and len(png_drivers) == 0:
                png_drivers.append(f"return {driver.name}Driver.toPng(rotate, flip)")
            if driver.can_turn_on_off:
                on_drivers.append(f"{driver.name}DriverInstance.turnOn()")
                off_drivers.append(f"{driver.name}DriverInstance.turnOff()")

    newline = "\n"

    code = f"""
import std/options
import pixie
import frameos/types
import frameos/driver_context as driverContext
import frameos/device_setup
import frameos/driver_render_hint
from frameos/utils/image import rotateDegrees
{newline.join(imports)}
{newline.join(setup_imports)}
{newline.join(vars)}
{driver_context_helpers_nim()}

proc init*(frameOS: FrameOS) =
  let driverCtx = buildDriverContext(frameOS)
  activeFrameOS = frameOS
  {(newline + '  ').join(init_drivers or ["discard"])}
  syncDriverContext(frameOS, driverCtx)

proc render*(image: Image, rotation = 0) =
  # A driver that said it turns frames itself (its panel canvas hint) is handed
  # the frame as the scene drew it, with the turn it still owes; anything else
  # gets it turned here, which is what a static driver always did before.
  let rotation = ((rotation mod 360) + 360) mod 360
  let onPanel = rotation != 0 and panelCanvas().rotates
  setRenderRotation(if onPanel: rotation else: 0)
  let image = if rotation == 0 or onPanel: image else: image.rotateDegrees(rotation)
  {(newline + '  ').join(render_drivers or ["discard"])}
  # Statically linked drivers share this module's hint copy; shared
  # libraries answered through their exported symbol above.
  foldDetectedDisplaySize(takeDetectedDisplaySize())

proc toPng*(rotate: int, flip: string): string =
  {(newline + '  ').join(png_drivers or ['result = ""'])}

proc turnOn*() =
  {(newline + '  ').join(on_drivers or ["discard"])}

proc turnOff*() =
  {(newline + '  ').join(off_drivers or ["discard"])}

proc availableDriverNames*(): seq[string] =
  return {available_driver_names_source}

{setup_code}
    """

    return code


def write_shared_drivers_nim(drivers: dict[str, Driver]) -> str:
    specs: list[str] = []
    for driver in compiled_drivers(drivers):
        specs.append(
            "DriverSpec("
            f'name: "{driver.name}", '
            f'libraryName: "{driver_library_filename(driver)}", '
            f"canSetup: {str(bool(driver.setup_import_path)).lower()}, "
            f"canRender: {str(driver.can_render).lower()}, "
            f"canPng: {str(driver.can_png).lower()}, "
            f"canTurnOnOff: {str(driver.can_turn_on_off).lower()}"
            ")"
        )

    newline = "\n"
    spec_lines = ("," + newline + "  ").join(specs)
    if spec_lines:
        spec_lines = newline + "  " + spec_lines + newline
    setup_imports, setup_local_code, _setup_names = setup_helpers_nim(
        drivers,
        include_compiled_drivers=False,
        setup_proc_name="setupLocalDrivers",
        setup_proc_exported=False,
        include_setup_driver_names=False,
    )
    setup_names = [driver.name for driver in setup_drivers(drivers)]
    setup_names_source = nim_string_seq_literal(setup_names)
    available_driver_names = [
        driver.name
        for driver in drivers.values()
        if driver.import_path or driver.setup_import_path or driver.lines
    ]
    available_driver_names_source = nim_string_seq_literal(available_driver_names)

    code = f"""
import std/[dynlib, json, options, os]
import pixie
import frameos/types
import frameos/driver_context as driverContext
import frameos/device_setup
import frameos/channels as hostChannels
import frameos/driver_abi
import frameos/driver_render_hint
import frameos/utils/dither
from frameos/utils/image import rotateDegrees
{newline.join(setup_imports)}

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
    setRenderPalette: DriverSetRenderPaletteProc
    setRenderRotation: DriverSetRenderRotationProc
    toPng: DriverToPngProc
    turnOn: DriverActionProc
    turnOff: DriverActionProc
    setInputHook: DriverSetInputHookProc

let driverSpecs: seq[DriverSpec] = @[{spec_lines}]

var loadedDrivers: seq[LoadedDriver] = @[]
var setupLibraries: seq[LibHandle] = @[]
{driver_context_helpers_nim()}

proc availableDriverNames*(): seq[string] =
  return {available_driver_names_source}

proc hostLog(event: cstring) {{.cdecl, gcsafe.}} =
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
    payload = %*{{"event": "driver:log:unparseable", "raw": text}}
  hostChannels.log(payload)

proc hostSendEvent(sceneId: cstring, event: cstring, payload: cstring) {{.cdecl, gcsafe.}} =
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

proc hostInputEvent(event: ptr DriverInputEvent) {{.cdecl, gcsafe.}} =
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
    hostChannels.log(%*{{"event": "driver:shared:error", "driver": driverName,
        "error": "Missing symbol", "symbol": symbol}})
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
      hostChannels.log(%*{{"event": "driver:shared:error", "driver": spec.name,
          "error": "Unable to load driver library", "path": path}})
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
    hostChannels.log(%*{{"event": "driver:shared", "driver": spec.name, "path": path, "loaded": true}})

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
  # count of 0 clears it. Values only, borrowed for the call.
  var paletteInts: seq[cint] = @[]
  for color in renderPaletteOverride:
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

{setup_local_code}

proc setupDriverNames*(): seq[string] =
  return {setup_names_source}

proc setup*(frameOS: FrameOS): SetupResult =
  setupLog("FrameOS setup: shared driver setup: starting")
  addSetupResult(result, setupSharedDrivers(frameOS))
  setupLog("FrameOS setup: shared driver setup: complete")
  setupLog("FrameOS setup: local driver setup: starting")
  addSetupResult(result, setupLocalDrivers(frameOS))
  setupLog("FrameOS setup: local driver setup: complete")
    """

    return code


def write_driver_library_nim(driver: Driver) -> str:
    if not driver.import_path:
        raise ValueError(f"Driver {driver.name} has no import path")

    json_import = "import std/json\nimport std/options\n"
    png_var = "\n  pngBuffer: string" if driver.can_png else ""

    image_import = "import pixie\n" if driver.can_render else ""

    setup_import = ""
    setup_proc = ""
    setup_driver_alias = f"{driver.name}Driver"
    if driver.setup_import_path:
        if driver.setup_import_path != driver.import_path:
            setup_driver_alias = f"{driver.name}SetupDriver"
            setup_import = f"import drivers/{driver.setup_import_path} as {setup_driver_alias}\n"
        setup_proc = f"""
proc frameos_driver_setup*(driverContextPtr: pointer): bool {{.cdecl, exportc, dynlib.}} =
  ## The host owns `driverContextPtr`. Borrowed, never owned: a plain `let`
  ## binding would give this library's ORC runtime a destructor for a ref the
  ## host allocated (frameos/driver_abi).
  let hostContext {{.cursor.}} = cast[DriverContext](driverContextPtr)
  driverContextInstance = cloneDriverContext(hostContext)
  result = {setup_driver_alias}.setup(driverContextInstance).rebootRequired
  syncHostDriverContext(hostContext, driverContextInstance)
"""

    render_proc = ""
    if driver.can_render:
        render_proc = f"""
proc frameos_driver_render*(driver: pointer, image: pointer) {{.cdecl, exportc, dynlib.}} =
  ## Nothing may raise out of an export. This library runs its own Nim
  ## runtime (frameos/driver_abi): an exception that leaves it never reaches
  ## the host, and it leaves THIS runtime's error flag set on the render
  ## thread, so every later call returns at its first checked step. No render
  ## reached the panel again, and earlier_render_seconds answered 0.0, which
  ## spun the runner's retry loop at its floor until the process restarted (a
  ## 13.3" E busy timeout, 2026-10-12). Log what the runner logs for a
  ## statically linked driver instead; the next pass is a fresh attempt.
  if driver.isNil:
    return
  try:
    {driver.name}Driver.render(cast[{driver.name}Driver.Driver](driver), cast[Image](image))
  except Exception as e:
    log(%*{{"event": "render:driver:error", "driver": "{driver.name}", "error": e.msg,
        "stacktrace": e.getStackTrace()}})

proc frameos_driver_earlier_render_seconds*(driver: pointer): cdouble {{.cdecl, exportc, dynlib.}} =
  ## Driver -> host: seconds until this driver would like another pass, or a
  ## negative number for "nothing to ask for". The request lives in THIS
  ## library's copy of frameos/driver_render_hint (its own ORC runtime, see
  ## frameos/driver_abi); reading it here is how it reaches the host, and
  ## reading it clears it, so one request is answered once.
  let request = takeEarlierRenderRequest()
  result = if request.isSome: request.get().cdouble else: -1.0

proc frameos_driver_detected_display_size*(driver: pointer): uint64 {{.cdecl, exportc, dynlib.}} =
  ## Driver -> host: the panel geometry this driver probed after init
  ## (width << 32 | height, 0 for nothing new), from THIS library's copy of
  ## frameos/driver_render_hint. Read once, cleared on read, like the
  ## earlier-render request above.
  packDetectedDisplaySize()

proc frameos_driver_set_render_rotation*(driver: pointer, degrees: cint) {{.cdecl, exportc, dynlib.}} =
  ## Host -> driver: the rotation still owed to the frame the next render
  ## hands over, into THIS library's copy of frameos/driver_render_hint. Only
  ## acted on by a driver whose panel hint says it rotates.
  setRenderRotation(degrees.int)

proc frameos_driver_panel_canvas*(driver: pointer): uint64 {{.cdecl, exportc, dynlib.}} =
  ## Driver -> host: the canvas this driver's panel takes as it is
  ## (format << 32 | width << 16 | height, 0 for an RGBA image to convert),
  ## from THIS library's copy of frameos/driver_render_hint. Standing state:
  ## not cleared on read.
  packPanelCanvas()

proc frameos_driver_set_render_palette*(driver: pointer, colors: ptr cint, count: cint) {{.cdecl, exportc, dynlib.}} =
  ## Host -> driver: the palette the next render dithers against, `count`
  ## colours as `count * 3` ints borrowed for the call, 0 to clear — into
  ## THIS library's copy of frameos/utils/dither `renderPaletteOverride`,
  ## which the render procs read through `activePalette`.
  var palette: seq[(int, int, int)] = @[]
  if not colors.isNil and count > 0:
    let values = cast[ptr UncheckedArray[cint]](colors)
    for i in 0 ..< count.int:
      palette.add((values[i * 3].int, values[i * 3 + 1].int, values[i * 3 + 2].int))
  setRenderPaletteOverride(palette)
"""

    png_proc = ""
    if driver.can_png:
        png_proc = f"""
proc frameos_driver_to_png*(driver: pointer, rotate: cint, flip: cstring, length: ptr int): pointer {{.cdecl, exportc, dynlib.}} =
  try:
    pngBuffer = {driver.name}Driver.toPng(rotate.int, $flip)
    if not length.isNil:
      length[] = pngBuffer.len
    if pngBuffer.len == 0:
      return nil
    result = cast[pointer](unsafeAddr pngBuffer[0])
  except Exception as e:
    if not length.isNil:
      length[] = 0
    log(%*{{"event": "driver:{driver.name}:toPng:error", "error": e.msg}})
    result = nil
"""

    turn_procs = ""
    if driver.can_turn_on_off:
        turn_procs = f"""
proc frameos_driver_turn_on*(driver: pointer) {{.cdecl, exportc, dynlib.}} =
  ## Caught for the reason frameos_driver_render gives.
  if driver.isNil:
    return
  try:
    {driver.name}Driver.turnOn(cast[{driver.name}Driver.Driver](driver))
  except Exception as e:
    log(%*{{"event": "driver:{driver.name}:turnOn:error", "error": e.msg}})

proc frameos_driver_turn_off*(driver: pointer) {{.cdecl, exportc, dynlib.}} =
  if driver.isNil:
    return
  try:
    {driver.name}Driver.turnOff(cast[{driver.name}Driver.Driver](driver))
  except Exception as e:
    log(%*{{"event": "driver:{driver.name}:turnOff:error", "error": e.msg}})
"""

    code = f"""
{json_import}\
{image_import}\
import frameos/channels
import frameos/driver_context
import frameos/driver_abi
import frameos/driver_render_hint
import frameos/utils/dither
import drivers/{driver.import_path} as {driver.name}Driver
{setup_import}

var
  driverContextInstance: DriverContext
  driverInstance: {driver.name}Driver.Driver{png_var}
{driver_library_context_helpers_nim()}

{setup_proc}

proc frameos_driver_init*(driverContextPtr: pointer, logHook: HostLogProc, sendEventHook: HostSendEventProc): pointer {{.cdecl, exportc, dynlib.}} =
  setSharedHostCallbacks(logHook, sendEventHook)
  let hostContext {{.cursor.}} = cast[DriverContext](driverContextPtr)
  driverContextInstance = cloneDriverContext(hostContext)
  # Caught for the reason frameos_driver_render gives. A nil instance is a
  # driver the host's render and turn calls skip.
  try:
    driverInstance = {driver.name}Driver.init(driverContextInstance)
  except Exception as e:
    log(%*{{"event": "driver:{driver.name}:init:error", "error": e.msg}})
    return nil
  syncHostDriverContext(hostContext, driverContextInstance)
  result = cast[pointer](driverInstance)

proc frameos_driver_set_input_hook*(hook: HostInputEventProc) {{.cdecl, exportc, dynlib.}} =
  ## OPTIONAL symbol (frameos/driver_abi): the host's way to take input as a
  ## struct instead of JSON. A host from before it never calls this, and the
  ## driver's sendInputEvent falls back to the old JSON events.
  setSharedHostInputHook(hook)
{render_proc}
{png_proc}
{turn_procs}
"""

    return code
