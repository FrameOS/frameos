import { ditherFrame, panelPaletteFor, type PanelPaletteKey } from 'frameos-wasm'

import type { FrameType } from '../types'
import type { RgbTriplet } from './assetColors/profile'
import { deviceLabelFor } from './assetColors/preview'
import { ditherIsWarm, ditherToPanel } from './assetColors/panelLook'
import {
  customPaletteOf,
  paletteDeviceOf,
  paletteForKind,
  panelPaletteKindForFrame,
  type PanelPaletteKind,
} from './assetColors/devicePalette'

// A browser preview of a frame's scene shown as the frame's panel shows it.
// The runtime renders in full color; the panel has its inks or its greys, so
// the finished picture goes through the device's dither (frameos-wasm's
// ditherFrame, or FrameOS Warm's: assetColors/panelLook) before it is painted.

type PanelFrame = Pick<FrameType, 'device' | 'palette' | 'device_config' | 'embedded' | 'hardware' | 'usb_inks'> &
  Partial<Pick<FrameType, 'colors'>>

const PANEL_KEYS: Record<PanelPaletteKind, PanelPaletteKey | null> = {
  spectra6: 'spectra6',
  sevenColor: 'sevenColor',
  fourColor: 'fourColor',
  blackWhiteRed: 'blackWhiteRed',
  blackWhiteYellow: 'blackWhiteYellow',
  blackWhite: 'blackWhite',
  gray4: 'fourGray',
  gray16: 'sixteenGray',
  none: null,
}

/** The panel a frame's preview is shown through; null for a full-color display or one nobody knows. */
export function framePanelKey(frame: PanelFrame | null | undefined): PanelPaletteKey | null {
  return frame ? PANEL_KEYS[panelPaletteKindForFrame(frame, deviceLabelFor(paletteDeviceOf(frame)))] : null
}

/** What the picture of a preview depends on beyond the scene: '' in full color. */
export function framePanelSignature(frame: PanelFrame): string {
  const key = framePanelKey(frame)
  const custom = key === 'spectra6' ? customPaletteOf(frame) : null
  const look = ditherIsWarm({ colors: frame.colors }) ? ':warm' : ''
  return key ? (custom ? `${key}(${custom.join(';')})` : key) + look : ''
}

/** A rendered RGBA frame as the frame's panel shows it. The buffer given is left as it was. */
export function pixelsOnFramePanel(
  buffer: ArrayBuffer,
  width: number,
  height: number,
  frame: PanelFrame | null | undefined
): Uint8ClampedArray<ArrayBuffer> {
  const pixels = new Uint8ClampedArray(buffer)
  const panel = panelPaletteFor(framePanelKey(frame))
  if (!frame || !panel) {
    return pixels
  }
  const dithered = pixels.slice()
  const custom = panel.key === 'spectra6' ? paletteForKind('spectra6', customPaletteOf(frame)) : null
  if ('colors' in panel && ditherIsWarm({ colors: frame.colors })) {
    const inks = custom ?? panel.colors.map(([r, g, b]): RgbTriplet => [r, g, b])
    ditherToPanel(dithered, width, height, inks, true)
    return dithered
  }
  ditherFrame(dithered, width, height, custom ? { key: panel.key, label: panel.label, colors: custom } : panel)
  return dithered
}
