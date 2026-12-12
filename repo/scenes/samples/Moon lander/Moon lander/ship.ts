// The lander: an 11 x 11 picture, turned into sixteen headings (22.5 degrees
// apart) once, when the game first needs them, into 15 x 15 boxes. For each
// heading, `bottom` keeps the lowest drawn row of every column: what touches
// the ground first.
import { spriteFrom } from './gfx'

export const BOX = 15 // the turned pictures' box
export const HALF = 7

const PICTURE = [
  '....hhh....',
  '...hHHHh...',
  '..hHwwwHh..',
  '..hHwWwHh..',
  '...hHHHh...',
  '..ggggggg..',
  '.gGGGGGGGg.',
  '..l.....l..',
  '.l.......l.',
  'l.........l',
  'ff.......ff',
]

/** Sixteen headings, BOX x BOX bytes each, and their lowest rows per column (-1: nothing there). */
export function turnShip(inks: number[]): { frames: Uint8Array; bottom: Int8Array } {
  // h hull edge, H hull, w window, W window glint, g gold edge, G gold, l leg, f foot.
  const src = spriteFrom(PICTURE, 'hHwWgGlf', inks)
  const frames = new Uint8Array(16 * BOX * BOX)
  const bottom = new Int8Array(16 * BOX).fill(-1)
  for (let k = 0; k < 16; k++) {
    const angle = (k * Math.PI) / 8
    const cos = Math.cos(angle)
    const sin = Math.sin(angle)
    for (let dy = 0; dy < BOX; dy++) {
      for (let dx = 0; dx < BOX; dx++) {
        // The source pixel this one shows: turned back by the heading, about the picture's middle.
        const ox = dx - HALF
        const oy = dy - HALF
        // Rounded without a Math call (each is a native call on an ESP32): +16 keeps it positive for | 0.
        const sx = ((cos * ox + sin * oy + 21.5) | 0) - 16
        const sy = ((-sin * ox + cos * oy + 21.5) | 0) - 16
        if (sx < 0 || sy < 0 || sx > 10 || sy > 10) continue
        const v = src[sy * 11 + sx]
        if (!v) continue
        frames[k * BOX * BOX + dy * BOX + dx] = v
        if (dy > bottom[k * BOX + dx]) bottom[k * BOX + dx] = dy
      }
    }
  }
  return { frames, bottom }
}

/** Where the ship's two feet are, in the upright picture's columns from its middle. */
export const FOOT_LEFT = -5
export const FOOT_RIGHT = 5
