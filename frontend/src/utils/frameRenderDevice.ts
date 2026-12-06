import { esp32CanvasRotation, esp32DeviceLimits, type DeviceLimits } from './deviceLimits'
import { isEsp32Frame } from '../scenes/workspace/workspaceSurfaces'
import type { FrameType } from '../types'
import { usbDiskDevices } from './usbDiskDevices'

/** What the 8 MB boards report; the tightest FrameOS renders on. */
const DEFAULT_ESP32_PSRAM_BYTES = 8 * 1024 * 1024

export interface FrameRenderDevice {
  /** "ESP32 with 8 MB PSRAM at 1200x1600": for the chat log and the AI. */
  label: string
  limits: DeviceLimits
}

/**
 * The memory a frame renders its scenes in, for a render that should run out
 * of memory where the frame would (the AI chat's render check,
 * docs/ai-chat.md). An ESP32 that renders on the device gets its PSRAM at its
 * panel size and runs as an ESP32. Null for everything else: a Pi has
 * hundreds of megabytes to spare, and a thin client's scenes are rendered by
 * the control plane, not the device.
 *
 * The backend derives the PSRAM and the panel's pixel format from the board
 * (`embedded.layout.ram`); a cloud frame reports them
 * (`hardware.memory.psramBytes`, `hardware.pixelFormat`: a grey panel draws
 * in a one-byte luma canvas, an RGB565 LCD in 565). A frame that reports
 * nothing is taken to be an 8 MB board with a colour canvas. On a
 * sixteen-grey panel the canvas is the panel buffer itself while nothing
 * turns it, from the firmware that does that on (esp32CanvasRotation): the
 * rotation is the device's report on a cloud frame, the row's on a backend
 * frame, and the firmware what the frame last said it runs.
 */
export function frameRenderDevice(frame: Partial<FrameType> | null | undefined): FrameRenderDevice | null {
  if (!frame || !isEsp32Frame(frame)) {
    return null
  }
  const ram = frame.embedded?.layout?.ram
  if (ram?.renderMode === 'remote') {
    return null
  }
  // A USB disk renders at a size by its memory (halved until its canvas, its
  // panel buffer, fits: docs/usb-disk.md): no ceiling here models it.
  if (usbDiskDevices.has(String(frame.device ?? '')) || frame.hardware?.panel === 'USB_DISK') {
    return null
  }
  const psramBytes = ram?.psramBytes ?? frame.hardware?.memory?.psramBytes ?? DEFAULT_ESP32_PSRAM_BYTES
  const width = frame.width || ram?.width || 0
  const height = frame.height || ram?.height || 0
  if (psramBytes <= 0 || width <= 0 || height <= 0) {
    return null
  }
  const reportedFormat = ram?.pixelFormat ?? frame.hardware?.pixelFormat
  const pixelFormat = typeof reportedFormat === 'number' ? reportedFormat : null
  const rotate = esp32CanvasRotation(
    frame.hardware?.rotate ?? frame.rotate ?? 0,
    frame.frameos_version ?? frame.embedded?.lastBoot?.frameosVersion ?? frame.last_successful_deploy?.frameos_version,
    pixelFormat
  )
  const megabytes = Math.round((psramBytes / (1024 * 1024)) * 10) / 10
  return {
    label: `ESP32 with ${megabytes} MB PSRAM at ${width}x${height}`,
    limits: esp32DeviceLimits(width, height, psramBytes, pixelFormat, rotate),
  }
}
