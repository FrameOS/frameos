// Device memory simulation for the preview.
//
// The preview runs the real interpreter, but a browser has effectively
// unlimited memory, so a scene that exhausts an ESP32's PSRAM previews
// perfectly and only fails once it reaches hardware. Picking a device here
// puts the runtime under that device's ceiling: allocations past it are
// refused the way they are on a full frame, and the render comes back as
// `outOfMemory` instead of a picture.
//
// What an ESP32's canvas is and what its panel leaves (everything from
// esp32CanvasBytesPerPixel to esp32PreviewMemoryBytes) is a copy of the canvas
// rule, frameos/src/frameos/canvas/fos_canvas_rule.c, which the runtime this
// package drives has compiled in and exports (frameos_wasm_set_board). The
// copy stays because the cloud runs the last release's runtime, which has no
// such export before the release after 2026.12.10: it goes then, with the
// preview and the cloud's renders telling the runtime the board. Until then
// docs/device-limits-fixtures.json holds it to the C, and nothing new reads it.
//
// Every number below is either a firmware constant or a measurement off a
// real frame — keep them in step with
// embedded/esp32/components/frameos_display/frameos_display.c,
// components/frameos_nim/frameos_nim_glue.c,
// components/frameos_quickjs/fos_qjs_glue.c and
// frameos/src/frameos/utils/memory.nim.

export interface DeviceLimits {
  /** Ceiling on the runtime's heap, in bytes. 0 = no simulation. */
  memoryBytes: number
  /** Margin the render pipeline keeps below the ceiling when planning
   * decodes (the device's availableRenderBytes reserve). Allocation still
   * succeeds into it. */
  memoryReserveBytes: number
  /** Bytes of the ceiling that exist only because the preview stores images
   * differently from the device (see `esp32PreviewOverheadBytes`). Subtract
   * it from both the ceiling and a measured peak to read them in the
   * device's own bytes — the ones its logs report. */
  previewOverheadBytes: number
  /** Bytes per pixel of the canvas the device keeps (esp32CanvasBytesPerPixel:
   * 2 RGB565, 1 luma, 0.5 sixteen greys; a Pi's is RGBX). A runtime that runs as an
   * ESP32 draws every render into one canvas of it, as the frame does; the
   * bytes it saves against RGBX stay charged, so `memoryBytes` and
   * `previewOverheadBytes` read the same with a runtime that predates it. */
  canvasBytesPerPixel: number
  /** QuickJS heap ceiling per scene context, in MB; -1 keeps the host default. */
  jsMemoryLimitMb: number
  /** QuickJS stack ceiling in KB; -1 keeps the host default. */
  jsMaxStackKb: number
  /** HTTP response cap in bytes; 0 keeps the host default. */
  maxHttpResponseBytes: number
  /** Run as an ESP32: a JS app's module variables last one render and its
   * init() runs on every one (what must last goes through
   * `frameos.remember`), `app.frame.embedded` is true, and downloads decode
   * straight into the canvas. False runs as a Pi, which keeps an app's
   * interpreter for the scene's life. */
  embedded: boolean
}

/** The devices that can be simulated. "Off" is not one of them — it is a
 * null key, the way `panelPalettes` has no "no dithering" entry. */
export type DevicePresetKey = 'pi' | 'piZero' | 'esp32_16mb' | 'esp32'

export interface DevicePreset {
  key: DevicePresetKey
  label: string
  description: string
}

// ------------------------------------------------------------------- ESP32

/** FOS_NIM_EMERGENCY_RESERVE_BYTES: armed at boot, outside the render budget. */
const ESP32_EMERGENCY_RESERVE_BYTES = 1024 * 1024
/** FOS_SYSTEM_HEAP_BYTES: the arena the frame's own screens run in, reserved
 * at boot (docs/system-apps.md). No scene gets any of it. */
const ESP32_SYSTEM_HEAP_BYTES = 256 * 1024
/** What the boards report as `hardware.memory.psramBytes`. Both are the whole
 * chip: a 16 MB module registers all of it with the heap. */
const ESP32_PSRAM_BYTES = 8 * 1024 * 1024
const ESP32_PSRAM_BYTES_16MB = 16 * 1024 * 1024
/** FOS_JS_MEMORY_LIMIT / FOS_JS_STACK_SIZE (fos_qjs_glue.c). */
const ESP32_JS_MEMORY_LIMIT_MB = 4
const ESP32_JS_MAX_STACK_KB = 20
/** The /state spill cap on PSRAM-tight boards. */
const ESP32_MAX_HTTP_RESPONSE_BYTES = 6 * 1024 * 1024

// ---------------------------------------------------------------- Raspberry

/** The GPU split a Pi takes off the top before Linux sees any RAM. Measured:
 * a 512 MB Pi Zero 2 W frame reports `memoryUsage.total` 471,011,328, which
 * is the nominal 512 MB less ~63 MB. */
const PI_GPU_SPLIT_BYTES = 64 * 1024 * 1024
/** What the OS and a resting FrameOS already hold before a render starts.
 * Measured on the same frame: 99,434,496 bytes used at idle, of which the
 * FrameOS process is 51,769,344 RSS. */
const PI_RESTING_BYTES = 100 * 1024 * 1024
/** LinuxReserveBytes in frameos/src/frameos/utils/memory.nim: the margin the
 * render pipeline plans below, for the page cache and everything that is not
 * the render. */
const PI_RENDER_RESERVE_BYTES = 48 * 1024 * 1024

const PI_ZERO_NOMINAL_BYTES = 512 * 1024 * 1024
const PI_NOMINAL_BYTES = 1024 * 1024 * 1024

export const devicePresets: DevicePreset[] = [
  {
    key: 'pi',
    label: 'Raspberry Pi · 1 GB',
    description: 'A Pi 3/4/5-class frame: most of a gigabyte free, default JS limits.',
  },
  {
    key: 'piZero',
    label: 'Raspberry Pi Zero · 512 MB',
    description: 'A Pi Zero-class frame: a third of a gigabyte free once the GPU split and the OS are out.',
  },
  {
    key: 'esp32_16mb',
    label: 'ESP32 · 16 MB PSRAM',
    description: 'A 16 MB ESP32-S3 frame: several megabytes more than an 8 MB one.',
  },
  {
    key: 'esp32',
    label: 'ESP32 · 8 MB PSRAM',
    description:
      'A reTerminal-class 8 MB ESP32-S3 frame — the tightest FrameOS runs on: a 4 MB JS heap, a 20 KB JS stack and a 6 MB HTTP cap.',
  },
]

export function devicePresetFor(key: string | null | undefined): DevicePreset | null {
  if (!key) return null
  return devicePresets.find((preset) => preset.key === key) ?? null
}

/** The RGB565 LCD panel format (fos_pixel_format_t 9: the SenseCAP
 * Indicator's glass), whose canvas is the panel's own frame buffer. */
export const ESP32_PIXEL_RGB565 = 9

/** Bytes per canvas pixel on an ESP32 (fos_render_canvas_bits_per_pixel, over 8),
 * decided by the panel's format first (the frame's `hardware.pixelFormat`;
 * null when unknown): half a byte on a sixteen-grey panel, one byte of luma
 * on another grey or black-and-white panel, RGB565 on any other (an RGB565
 * LCD, a colour e-paper), whatever the PSRAM. Up to 2026.11.13 a colour
 * e-paper panel got RGBX while two of it fitted PSRAM; `psramBytes` no longer
 * decides. */
export function esp32CanvasBytesPerPixel(
  width: number,
  height: number,
  psramBytes: number = ESP32_PSRAM_BYTES,
  pixelFormat: number | null = null
): number {
  if (pixelFormat === ESP32_PIXEL_4BPP_GRAY) {
    return 0.5
  }
  if (esp32PixelFormatIsGrey(pixelFormat)) {
    return 1
  }
  return 2
}

/** fos_pixel_format_t's sixteen greys, whose canvas is 4-bit. */
const ESP32_PIXEL_4BPP_GRAY = 8

/** The grey panel formats (fos_pixel_format_t, the firmware's
 * `fos_pixel_format_is_grey`): 1 black and white, 4 and 8 four and sixteen
 * greys. */
export function esp32PixelFormatIsGrey(pixelFormat: unknown): boolean {
  return pixelFormat === 1 || pixelFormat === 4 || pixelFormat === 8
}

/** The first firmware whose sixteen-grey canvas is the panel buffer itself
 * (esp32CanvasIsPanelBuffer). Older firmware keeps the two apart. */
export const ESP32_SHARED_CANVAS_FIRMWARE = '2026.11.6'

/** The first firmware that packs a colour panel's picture into its own 565
 * canvas (esp32CanvasIsPanelBuffer). Older firmware keeps the two apart. */
export const ESP32_PACK_IN_CANVAS_FIRMWARE = '2026.11.10'

/** The first that does so on a frame turned sideways or upside down too: the
 * picture packed at the canvas's head and turned into its tail. */
export const ESP32_TURNED_PACK_IN_CANVAS_FIRMWARE = '2026.12.6'

/** The colour e-paper formats (fos_pixel_format_t): 5 four colours, 6 seven,
 * 7 Spectra 6. */
function esp32PixelFormatIsPalette(pixelFormat: unknown): boolean {
  return pixelFormat === 5 || pixelFormat === 6 || pixelFormat === 7
}

/** A colour panel's picture is packed into its canvas only where the canvas
 * and a panel buffer apart would take more than this share of the PSRAM
 * (main.c PACK_IN_CANVAS_PSRAM_SHARE_DIVISOR): the canvas is the display's
 * for the whole refresh, so the next render waits for the glass. */
export const ESP32_PACK_IN_CANVAS_PSRAM_SHARE_DIVISOR = 2

/** frameos_display.c panel_buffer_size for a colour e-paper panel: rows of
 * whole bytes, four pixels a byte for four colours (5), two for seven or
 * Spectra 6. */
export function esp32PalettePanelBufferBytes(width: number, height: number, pixelFormat: number | null): number {
  const pixelsPerByte = pixelFormat === 5 ? 4 : 2
  return Math.ceil(Math.max(1, width) / pixelsPerByte) * Math.max(1, height)
}

/** Whether the scene canvas is the panel buffer itself: while nothing turns
 * it a sixteen-grey panel's 4-bit canvas is its packed picture byte for byte
 * (the firmware's main.c canvas_is_panel_picture: one 1.31 MB buffer on a
 * reTerminal E1003, not two), and a colour panel's picture is packed into the
 * first bytes of its 565 canvas where the two apart would take more than half
 * the PSRAM (main.c canvas_holds_panel_picture: 960 KB back on a reTerminal
 * E1004; an 800x480 board or a 1200x1600 panel on 16 MB keeps a buffer of its
 * own). `rotate` is the frame's rotation, null when it is not known or the
 * firmware keeps two buffers (esp32CanvasRotation); `canvasBytesPerPixel` the
 * canvas (esp32CanvasBytesPerPixel). */
export function esp32CanvasIsPanelBuffer(
  pixelFormat: number | null,
  rotate: number | null,
  canvasBytesPerPixel: number | null,
  width: number,
  height: number,
  psramBytes: number
): boolean {
  if (rotate === null) return false
  if (pixelFormat === ESP32_PIXEL_4BPP_GRAY) return rotate === 0
  if (!esp32PixelFormatIsPalette(pixelFormat) || canvasBytesPerPixel !== 2) return false
  const canvasBytes = Math.max(1, width) * Math.max(1, height) * 2
  const apart = canvasBytes + esp32PalettePanelBufferBytes(width, height, pixelFormat)
  return apart > Math.floor(psramBytes / ESP32_PACK_IN_CANVAS_PSRAM_SHARE_DIVISOR)
}

/** "2026.11.6" (also "v2026.11.6+<sha>") as numbers; null when it is not one. */
function firmwareVersionParts(version: unknown): number[] | null {
  if (typeof version !== 'string') return null
  const cleaned = version.trim().replace(/^v/, '').split('+')[0] ?? ''
  if (!/^\d+(\.\d+)*$/.test(cleaned)) return null
  return cleaned.split('.').map(Number)
}

/** The rotation to give the limits for a frame that reports `rotate` and runs
 * `firmwareVersion`: its own on firmware that draws a sixteen-grey scene in
 * the panel buffer (or, for a colour panel, `pixelFormat` 5 to 7, packs its
 * picture in the canvas), null on older or unknown firmware (two buffers: the
 * safe direction, less memory than the frame may have). */
export function esp32CanvasRotation(
  rotate: unknown,
  firmwareVersion: unknown,
  pixelFormat: unknown = null
): number | null {
  if (typeof rotate !== 'number' || !Number.isFinite(rotate)) return null
  const version = firmwareVersionParts(firmwareVersion)
  if (!version) return null
  const minimum = (
    !esp32PixelFormatIsPalette(pixelFormat)
      ? ESP32_SHARED_CANVAS_FIRMWARE
      : rotate === 0
        ? ESP32_PACK_IN_CANVAS_FIRMWARE
        : ESP32_TURNED_PACK_IN_CANVAS_FIRMWARE
  )
    .split('.')
    .map(Number)
  for (let i = 0; i < Math.max(version.length, minimum.length); i++) {
    const a = version[i] ?? 0
    const b = minimum[i] ?? 0
    if (a !== b) return a > b ? rotate : null
  }
  return rotate
}

/** The heap an ESP32-S3 frame really has for rendering: PSRAM, less the panel
 * buffers the display driver owns — an e-paper panel's packed 4 bpp buffer
 * (none of its own where the canvas is that buffer, esp32CanvasIsPanelBuffer),
 * or an RGB565 LCD's packed buffer and the three frame buffers it scans — the
 * emergency reserve and the arena of the frame's own screens, both taken at
 * boot. The canvas, the scenes' JavaScript and everything they draw come out
 * of what is left, and the wasm runtime counts all three against it. */
export function esp32DeviceHeapBytes(
  width: number,
  height: number,
  psramBytes: number = ESP32_PSRAM_BYTES,
  pixelFormat: number | null = null,
  rotate: number | null = null
): number {
  const pixels = Math.max(1, width) * Math.max(1, height)
  const packedBytes = esp32CanvasIsPanelBuffer(
    pixelFormat,
    rotate,
    esp32CanvasBytesPerPixel(width, height, psramBytes, pixelFormat),
    width,
    height,
    psramBytes
  )
    ? 0
    : pixelFormat === ESP32_PIXEL_RGB565
      ? pixels * 2 * 4
      : Math.ceil(pixels / 2)
  return Math.max(512 * 1024, psramBytes - packedBytes - ESP32_EMERGENCY_RESERVE_BYTES - ESP32_SYSTEM_HEAP_BYTES)
}

/** What the preview spends on the canvas that the device does not: a frame
 * that keeps its canvas in RGB565 needs that term doubled here (in luma,
 * quadrupled), because the preview runtime keeps every image in RGBX. Zero
 * wherever the two agree. */
export function esp32PreviewOverheadBytes(
  width: number,
  height: number,
  psramBytes: number = ESP32_PSRAM_BYTES,
  pixelFormat: number | null = null
): number {
  const pixels = Math.max(1, width) * Math.max(1, height)
  return pixels * 4 - Math.ceil(pixels * esp32CanvasBytesPerPixel(width, height, psramBytes, pixelFormat))
}

/** The ceiling to give the preview so it has the same room the device does:
 * the device's heap, plus whatever the canvas costs extra here.
 *
 * The preview's other images are RGBX too, so a scene that only just fits on
 * the device can still report out-of-memory here. The simulation errs towards
 * "too heavy", which is the useful direction for a will-this-fit check. */
export function esp32PreviewMemoryBytes(
  width: number,
  height: number,
  psramBytes: number = ESP32_PSRAM_BYTES,
  pixelFormat: number | null = null,
  rotate: number | null = null
): number {
  return (
    esp32DeviceHeapBytes(width, height, psramBytes, pixelFormat, rotate) +
    esp32PreviewOverheadBytes(width, height, psramBytes, pixelFormat)
  )
}

/** What a Pi frame has free for rendering: the board's RAM, less the GPU
 * split Linux never sees and the OS plus resting FrameOS on top of it. */
export function piDeviceHeapBytes(nominalRamBytes: number): number {
  return Math.max(64 * 1024 * 1024, nominalRamBytes - PI_GPU_SPLIT_BYTES - PI_RESTING_BYTES)
}

/** One line naming the ceilings, for people and for the AI's context. */
export function describeDeviceLimits(limits: DeviceLimits): string {
  const parts: string[] = []
  if (limits.memoryBytes > 0) {
    const mb = (limits.memoryBytes - limits.previewOverheadBytes) / (1024 * 1024)
    parts.push(`about ${mb >= 10 ? Math.round(mb) : Math.round(mb * 10) / 10} MB of render memory`)
  }
  if (limits.jsMemoryLimitMb >= 0) parts.push(`${limits.jsMemoryLimitMb} MB JS heap`)
  if (limits.jsMaxStackKb >= 0) parts.push(`${limits.jsMaxStackKb} KB JS stack`)
  if (limits.maxHttpResponseBytes > 0) {
    parts.push(`${Math.round(limits.maxHttpResponseBytes / (1024 * 1024))} MB max HTTP response`)
  }
  if (limits.embedded) {
    parts.push('JS apps restart on every render')
  }
  return parts.join(', ')
}

/** The limits an ESP32 frame renders under: its PSRAM (what it reports as
 * `hardware.memory.psramBytes`) at its panel size, running as an ESP32, with
 * the canvas its panel format gets (`pixelFormat`, the frame's
 * `hardware.pixelFormat`; esp32CanvasBytesPerPixel), which is the panel buffer
 * itself on an unturned sixteen-grey panel (`rotate`, esp32CanvasRotation). */
export function esp32DeviceLimits(
  width: number,
  height: number,
  psramBytes: number = ESP32_PSRAM_BYTES,
  pixelFormat: number | null = null,
  rotate: number | null = null
): DeviceLimits {
  return {
    memoryBytes: esp32PreviewMemoryBytes(width, height, psramBytes, pixelFormat, rotate),
    // The firmware's separate PSRAM safety margin is deliberately not
    // simulated: subtracting it here shrank the planning budget enough that
    // the interpreter declined to fuse a panel into the canvas and allocated
    // a standalone image instead — the opposite of what the device does, and
    // a worse prediction of it. A Pi has no such cliff, so it keeps its.
    memoryReserveBytes: 0,
    previewOverheadBytes: esp32PreviewOverheadBytes(width, height, psramBytes, pixelFormat),
    canvasBytesPerPixel: esp32CanvasBytesPerPixel(width, height, psramBytes, pixelFormat),
    jsMemoryLimitMb: ESP32_JS_MEMORY_LIMIT_MB,
    jsMaxStackKb: ESP32_JS_MAX_STACK_KB,
    maxHttpResponseBytes: ESP32_MAX_HTTP_RESPONSE_BYTES,
    embedded: true,
  }
}

/** The limits for a preset at a given panel size, or null for no simulation.
 * Panel size matters on the ESP32: the canvas comes out of the same PSRAM as
 * everything else, so a bigger panel leaves less of it. */
export function deviceLimitsFor(
  key: string | null | undefined,
  width: number,
  height: number
): DeviceLimits | null {
  const pi = (nominalRamBytes: number): DeviceLimits => ({
    memoryBytes: piDeviceHeapBytes(nominalRamBytes),
    memoryReserveBytes: PI_RENDER_RESERVE_BYTES,
    previewOverheadBytes: 0,
    canvasBytesPerPixel: 4,
    jsMemoryLimitMb: -1,
    jsMaxStackKb: -1,
    maxHttpResponseBytes: 0,
    embedded: false,
  })

  switch (key) {
    case 'pi':
      return pi(PI_NOMINAL_BYTES)
    case 'piZero':
      return pi(PI_ZERO_NOMINAL_BYTES)
    case 'esp32_16mb':
      return esp32DeviceLimits(width, height, ESP32_PSRAM_BYTES_16MB)
    case 'esp32':
      return esp32DeviceLimits(width, height, ESP32_PSRAM_BYTES)
    default:
      return null
  }
}

function megabytes(bytes: number): string {
  return `${(Math.max(0, bytes) / (1024 * 1024)).toFixed(1)} MB`
}

/** One sentence for a render that ran out of memory under `limits`, in the
 * device's own bytes (the ones its logs report): for the person looking at
 * the preview, and for an AI that wrote the scene and has to fix it. */
export function describeOutOfMemory(
  memory: { refusedBytes: number; usedBytes: number },
  limits: DeviceLimits
): string {
  const ceiling = limits.memoryBytes - limits.previewOverheadBytes
  const used = memory.usedBytes - limits.previewOverheadBytes
  return (
    `Out of memory: an allocation of ${megabytes(memory.refusedBytes)} was refused with ` +
    `${megabytes(used)} of the device's ${megabytes(ceiling)} in use.`
  )
}
