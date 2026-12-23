from __future__ import annotations

import re
from dataclasses import replace
from pathlib import Path

from app.codegen.drivers_nim import (
    compiled_drivers,
    driver_context_helpers_nim,
    driver_library_filename,
    nim_string_seq_literal,
    setup_helpers_nim,
    write_driver_library_nim,
)
from app.drivers.drivers import DRIVERS, Driver
from app.drivers.devices import WAVESHARE_DEVICE_VARIANTS
from app.drivers.waveshare import get_variant_keys, write_waveshare_driver_nim


BASE_RELEASE_DRIVER_KEYS = (
    "frameBuffer",
    # The Android frame's panel (docs/android-frame.md): a release binary must
    # know the driver so a frame set to `android.frame` loads it by that name.
    "androidFrame",
    "evdev",
    "gpioButton",
    "inky",
    "httpUpload",
    "samsungEmdx",
    "inkyHyperPixel2r",
    "hyperPixel4",
    "inkyPython",
)

WAVESHARE_DRIVER_IMPORT = "import drivers/waveshare/driver as waveshareDriver"


def safe_nim_identifier(value: str) -> str:
    safe = re.sub(r"[^A-Za-z0-9_]+", "_", value).strip("_")
    if not safe:
        return "driver"
    if safe[0].isdigit():
        return f"driver_{safe}"
    return safe


def release_waveshare_driver_name(variant: str) -> str:
    return f"waveshare_{safe_nim_identifier(variant)}"


def release_driver_specs() -> dict[str, Driver]:
    """Return every compiled driver that can be shipped as a release artifact."""

    drivers: dict[str, Driver] = {}
    for key in BASE_RELEASE_DRIVER_KEYS:
        driver = replace(DRIVERS[key])
        if key == "inkyPython":
            # The same shared library must serve every Pimoroni Inky device.
            # Export PNG support so models with preview-capable palettes work.
            driver.can_png = True
        drivers[driver.name] = driver

    for variant in sorted(get_variant_keys()):
        driver = replace(DRIVERS["waveshare"])
        driver.name = release_waveshare_driver_name(variant)
        driver.variant = variant
        driver.import_path = f"waveshare/{driver.name}"
        driver.setup_import_path = driver.import_path
        drivers[driver.name] = driver

    return drivers


def write_release_shared_drivers_nim(drivers: dict[str, Driver]) -> str:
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
    available_driver_names = [
        driver.name
        for driver in drivers.values()
        if driver.import_path or driver.setup_import_path or driver.lines
    ]
    available_driver_names_source = nim_string_seq_literal(available_driver_names)
    custom_waveshare_variant_lines = "\n".join(
        f'  if device == "{device}":\n    return "{variant}"'
        for device, variant in sorted(WAVESHARE_DEVICE_VARIANTS.items())
    )

    return f"""
import std/[dynlib, json, options, os, strutils]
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
    displayBattery: DriverDisplayBatteryProc
    setRenderPalette: DriverSetRenderPaletteProc
    setDitherWarm: DriverSetDitherWarmProc
    setRenderRotation: DriverSetRenderRotationProc
    toPng: DriverToPngProc
    turnOn: DriverActionProc
    turnOff: DriverActionProc
    setInputHook: DriverSetInputHookProc

let availableDriverSpecs: seq[DriverSpec] = @[{spec_lines}]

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

proc isInkyButtonDevice(device: string): bool =
  device in [
    "pimoroni.inky_impression",
    "pimoroni.inky_impression_7_3",
    "pimoroni.inky_impression_7_color",
    "pimoroni.inky_impression_5_7",
    "pimoroni.inky_impression_5_7_color",
    "pimoroni.inky_impression_4_7_color",
    "pimoroni.inky_impression_4",
    "pimoroni.inky_impression_4_2025",
    "pimoroni.inky_impression_4_spectra6",
    "pimoroni.inky_impression_7",
    "pimoroni.inky_impression_7_2025",
    "pimoroni.inky_impression_13",
    "pimoroni.inky_impression_13_2025",
  ]

proc isNativeInkyDevice(device: string): bool =
  device in [
    "pimoroni.inky_impression_7_3",
    "pimoroni.inky_impression_7_color",
    "pimoroni.inky_impression_5_7",
    "pimoroni.inky_impression_5_7_color",
    "pimoroni.inky_impression_4_7_color",
    "pimoroni.inky_impression_4",
    "pimoroni.inky_impression_4_2025",
    "pimoroni.inky_impression_4_spectra6",
    "pimoroni.inky_impression_7",
    "pimoroni.inky_impression_7_2025",
    "pimoroni.inky_impression_13",
    "pimoroni.inky_impression_13_2025",
    "pimoroni.inky_phat_4",
    "pimoroni.inky_phat_4_color",
    "pimoroni.inky_phat_jd79661",
    "pimoroni.inky_phat_black",
    "pimoroni.inky_phat_red",
    "pimoroni.inky_phat_red_ht",
    "pimoroni.inky_phat_yellow",
    "pimoroni.inky_phat_ssd1608",
    "pimoroni.inky_phat_ssd1608_black",
    "pimoroni.inky_phat_ssd1608_red",
    "pimoroni.inky_phat_ssd1608_yellow",
    "pimoroni.inky_what_4",
    "pimoroni.inky_what_4_color",
    "pimoroni.inky_what_jd79668",
    "pimoroni.inky_what_black",
    "pimoroni.inky_what_red",
    "pimoroni.inky_what_red_ht",
    "pimoroni.inky_what_yellow",
    "pimoroni.inky_what_legacy_yellow",
    "pimoroni.inky_what_ssd1683",
    "pimoroni.inky_what_ssd1683_black",
    "pimoroni.inky_what_ssd1683_red",
    "pimoroni.inky_what_ssd1683_yellow",
  ]

proc isInkyDriverDevice(device: string): bool =
  device in [
    "pimoroni.inky_impression",
    "pimoroni.inky_python",
  ]

proc isSamsungEmdxDevice(device: string): bool =
  device in ["samsung.em32dx", "samsung.em13dx"]

proc evdevEnabledDevice(device: string): bool =
  not isInkyButtonDevice(device) and not device.startsWith("waveshare.") and device != "http.upload" and device != "web_only" and not isSamsungEmdxDevice(device)

proc normalizedWaveshareVariant(device: string): string =
  const prefix = "waveshare."
{custom_waveshare_variant_lines}
  if not device.startsWith(prefix) or device.len <= prefix.len:
    return ""
  result = device[prefix.len .. ^1]
  # Backwards-compatible device names used by older generated configs.
  if result == "epd7in5_V2":
    result = "EPD_7in5_V2"
  elif result == "epd2in13_V3":
    result = "EPD_2in13_V3"

proc shouldLoadDriver(spec: DriverSpec, frameOS: FrameOS): bool =
  let device = frameOS.frameConfig.device
  if spec.name.startsWith("waveshare_"):
    return spec.name == ("waveshare_" & normalizedWaveshareVariant(device))
  case spec.name
  of "frameBuffer":
    return device == "framebuffer" or device.startsWith("hdmi.")
  of "evdev":
    return evdevEnabledDevice(device)
  of "gpioButton":
    return isInkyButtonDevice(device) or frameOS.frameConfig.gpioButtons.len > 0
  of "httpUpload":
    return device == "http.upload"
  of "samsungEmdx":
    return isSamsungEmdxDevice(device)
  of "inkyHyperPixel2r":
    return device == "pimoroni.hyperpixel2r"
  of "hyperPixel4":
    return device in [
      "pimoroni.hyperpixel4",
      "pimoroni.hyperpixel4_touch",
      "pimoroni.hyperpixel4sq",
      "pimoroni.hyperpixel4sq_touch",
    ]
  of "inky":
    return isNativeInkyDevice(device)
  of "inkyPython":
    return isInkyDriverDevice(device)
  else:
    return false

proc driverSpecsFor(frameOS: FrameOS): seq[DriverSpec] =
  for spec in availableDriverSpecs:
    if shouldLoadDriver(spec, frameOS):
      result.add(spec)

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
  let driverCtx = buildDriverContext(frameOS)
  let specs = driverSpecsFor(frameOS)
  setupLog("FrameOS setup: shared driver registry: selected " & $specs.len & " driver(s)")
  for spec in specs:
    if spec.canSetup:
      let setupSpec = spec
      addSetupResult(result, runSetupStep(setupSpec.name, proc(): SetupResult = setupSharedDriver(setupSpec, driverCtx)))
      syncDriverContext(frameOS, driverCtx)

proc setupDriverNames*(): seq[string] =
  result = @[]

{setup_local_code}

proc setup*(frameOS: FrameOS): SetupResult =
  addSetupResult(result, setupLocalDrivers(frameOS))
  addSetupResult(result, setupSharedDrivers(frameOS))

proc init*(frameOS: FrameOS) =
  loadedDrivers = @[]
  let driverCtx = buildDriverContext(frameOS)
  activeFrameOS = frameOS
  for spec in driverSpecsFor(frameOS):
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
      # The charge of a display with a battery of its own
      # (frameos/driver_render_hint). Optional: a `.so` from before it has none.
      loaded.displayBattery = loadOptionalSymbol[DriverDisplayBatteryProc](library,
          "frameos_driver_display_battery")
      # A photo's own dither palette (frameos/utils/asset_colors). Optional:
      # a `.so` from before it keeps the panel's built-in palette.
      loaded.setRenderPalette = loadOptionalSymbol[DriverSetRenderPaletteProc](library,
          "frameos_driver_set_render_palette")
      # Which of the two dithers (frameos/utils/ink_light). Optional: a `.so`
      # from before it has the one, FrameOS Neutral.
      loaded.setDitherWarm = loadOptionalSymbol[DriverSetDitherWarmProc](library,
          "frameos_driver_set_dither_warm")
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
      if not driver.setDitherWarm.isNil:
        driver.setDitherWarm(driver.instance, cint(ditherIsWarm()))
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
"""


def write_release_waveshare_driver_modules(frameos_root: Path, drivers: dict[str, Driver]) -> None:
    """Generate per-variant Waveshare modules used by release driver libraries."""

    waveshare_root = frameos_root / "src" / "drivers" / "waveshare"
    base_waveshare = waveshare_root / "waveshare.nim"
    base_source = base_waveshare.read_text(encoding="utf-8")
    if WAVESHARE_DRIVER_IMPORT not in base_source:
        raise RuntimeError(f"Unable to locate Waveshare driver import in {base_waveshare}")

    for driver in compiled_drivers(drivers):
        if not driver.name.startswith("waveshare_") or not driver.variant:
            continue
        variant_driver = replace(DRIVERS["waveshare"])
        variant_driver.variant = driver.variant
        variant_module = f"driver_{safe_nim_identifier(driver.variant)}"
        (waveshare_root / f"{variant_module}.nim").write_text(
            write_waveshare_driver_nim({"waveshare": variant_driver}),
            encoding="utf-8",
        )
        wrapper_source = base_source.replace(
            WAVESHARE_DRIVER_IMPORT,
            f"import drivers/waveshare/{variant_module} as waveshareDriver",
        )
        (waveshare_root / f"{driver.name}.nim").write_text(wrapper_source, encoding="utf-8")


def write_release_driver_libraries(frameos_root: Path, drivers: dict[str, Driver]) -> None:
    shared_dir = frameos_root / "src" / "drivers" / "shared"
    shared_dir.mkdir(parents=True, exist_ok=True)
    for driver in compiled_drivers(drivers):
        (shared_dir / f"{driver.name}.nim").write_text(
            write_driver_library_nim(driver),
            encoding="utf-8",
        )
