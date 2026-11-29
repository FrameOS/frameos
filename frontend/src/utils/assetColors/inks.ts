/**
 * The palette the panel dither aims at, which need not be the inks the
 * panel shows: `ditherInks` in frameos/src/frameos/utils/dither.nim and
 * `refreshDitherInks` in utils/asset_colors.nim, mirrored. Error diffusion
 * makes a region's average equal the input as measured in the palette it is
 * given, so a palette moved by the inverse of a linear correction makes that
 * correction on the panel without touching a pixel, and a small shift of one
 * ink moves the colors mixed from it. The picture is still painted in the
 * panel's own inks. docs/asset-color-profiles.md, "Ink tuning".
 */
import { applyAssetColors, isLinearProfile, linearMap } from './adjust'
import { DITHER_JITTER_DEFAULT_AMP, ditherToPalette } from './dither'
import { type AssetColorProfile, type RgbTriplet, profileHasAdjustments } from './profile'

/** frame.json's `colors.inks`. */
export type FrameInkTuning = 'measured' | 'warmSkin'

/**
 * "warmSkin": added to Spectra 6's black, white, yellow, red, blue and green
 * (the table without its placeholder), for the dither alone.
 * `WarmSkinInkShifts` in asset_colors.nim.
 */
export const WARM_SKIN_INK_SHIFTS: RgbTriplet[] = [
  [0, 0, 0],
  [0, 0, 0],
  [-11, 2, 30],
  [-6, 5, 7],
  [6, -5, -1],
  [0, 0, 0],
]

/** A gain below this flattens the picture past what a palette can undo. */
const THROUGH_PALETTE_MIN_GAIN = 0.05

function visibleInks(table: RgbTriplet[] | null): RgbTriplet[] {
  return (table ?? []).filter(([r]) => r < 999)
}

/**
 * Whether the panel's table is one of the color-ink families the frame fits
 * to (Spectra 6, seven colors, four colors): what the device's
 * `assetColorsPanelPalette` holds, empty for a grey, two-color or
 * full-color display.
 */
export function panelDithersToColorInks(table: RgbTriplet[] | null): boolean {
  const inks = visibleInks(table)
  return inks.length >= 4 && inks.some(([r, g, b]) => r !== g || g !== b)
}

/**
 * Whether the frame's correction is carried by the dither's palette instead
 * of a pass over the picture: a linear correction on a color-ink panel.
 * `globalThroughPalette` in asset_colors.nim.
 */
export function globalThroughPalette(
  global: AssetColorProfile | null | undefined,
  table: RgbTriplet[] | null
): boolean {
  return (
    !!global &&
    panelDithersToColorInks(table) &&
    profileHasAdjustments(global) &&
    isLinearProfile(global) &&
    linearMap(global).gain >= THROUGH_PALETTE_MIN_GAIN
  )
}

/**
 * `palette` (the inks a picture is dithered to, placeholder or not) as the
 * dither aims at it on a panel whose table is `table`.
 */
export function ditherInks(
  palette: RgbTriplet[],
  options: {
    table: RgbTriplet[] | null
    global?: AssetColorProfile | null | undefined
    inks?: FrameInkTuning | null | undefined
  }
): RgbTriplet[] {
  const { table, global, inks } = options
  let result = palette.map((color) => [...color] as RgbTriplet)
  const spectra = (palette.length === 7 && (palette[4]?.[0] ?? 0) >= 999) || palette.length === 6
  if (inks === 'warmSkin' && spectra && visibleInks(table).length === 6) {
    let ink = 0
    result = result.map((color) => {
      if (color[0] >= 999) {
        return color
      }
      const shift = WARM_SKIN_INK_SHIFTS[ink++] ?? [0, 0, 0]
      return [color[0] + shift[0], color[1] + shift[1], color[2] + shift[2]] as RgbTriplet
    })
  }
  if (global && globalThroughPalette(global, table)) {
    const { gain, offset } = linearMap(global)
    if (gain !== 1 || offset !== 0) {
      const undo = (v: number): number => Math.floor(((v / 255 - offset) / gain) * 255 + 0.5)
      result = result.map((color) =>
        color[0] >= 999 ? color : ([undo(color[0]), undo(color[1]), undo(color[2])] as RgbTriplet)
      )
    }
  }
  return result
}

/**
 * The frame's last two steps on a picture already placed and graded: its
 * fine tuning, then the dither to `palette` (painted in those inks), as the
 * device runs them. Undithered, the fine tuning is a pass as on a
 * full-color display.
 */
export function finishFramePicture(
  pixels: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  options: {
    /** The panel's table, placeholder included; null for full color. */
    table: RgbTriplet[] | null
    /** The inks the picture is dithered to: the photo's own or the panel's. */
    palette: RgbTriplet[]
    global?: AssetColorProfile | null | undefined
    inks?: FrameInkTuning | null | undefined
    dithered: boolean
  }
): void {
  const { table, palette, global, inks } = options
  const dithered = options.dithered && palette.length > 0
  if (global && profileHasAdjustments(global) && !(dithered && globalThroughPalette(global, table))) {
    applyAssetColors(pixels, global)
  }
  if (dithered) {
    const aim = ditherInks(palette, { table, global, inks })
    ditherToPalette(pixels, width, height, palette, pixels, DITHER_JITTER_DEFAULT_AMP, aim)
  }
}
