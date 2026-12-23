/**
 * What a frame does to a picture on its way to the panel, for the previews:
 * the automatic fit and the dither, in the look the frame asks for
 * (`colors.dither`, docs/asset-color-profiles.md "The two dithers").
 */
import type { FrameType } from '../../types'
import { applyAssetColors, autoEndPoints, levelsOf } from './adjust'
import { DITHER_JITTER_DEFAULT_AMP, ditherToPalette } from './dither'
import { inkLightFor } from './inkLight'
import { type RgbTriplet, defaultAssetColorProfile } from './profile'

export const ditherIsWarm = (frame: Pick<FrameType, 'colors'> | null | undefined): boolean =>
  frame?.colors?.dither === 'warm'

/** The automatic fit of a drawn picture (`applyAutoFitToDrawn`), in place. */
export function fitToPanel(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  palette: RgbTriplet[],
  warm: boolean
): void {
  const light = warm ? inkLightFor(palette) : null
  if (light) {
    const levels = levelsOf(pixels)
    if (levels) {
      light.fitPhoto(pixels, width, height, levels.lo, levels.hi)
    }
    return
  }
  const endPoints = autoEndPoints(pixels, palette.length > 0 ? palette : null)
  if (endPoints) {
    applyAssetColors(pixels, { ...defaultAssetColorProfile(), ...endPoints })
  }
}

/** The picture in the palette's own colors, as the panel shows it, in place. */
export function ditherToPanel(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  palette: RgbTriplet[],
  warm: boolean
): void {
  const light = warm ? inkLightFor(palette) : null
  if (!light) {
    ditherToPalette(pixels, width, height, palette)
    return
  }
  const inks = palette.filter(([r]) => r < 999)
  light.ditherIndices(pixels, width, height, DITHER_JITTER_DEFAULT_AMP).forEach((index, i) => {
    pixels.set(inks[index]!, i * 4)
    pixels[i * 4 + 3] = 255
  })
}
