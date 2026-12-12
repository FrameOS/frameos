// A 3x5 font, 15 bits a glyph, top row first: the footer and the Matrix rain
// are drawn with it, a cell a dot.
export const GLYPHS: Record<string, number> = {
  A: 0x2bed, B: 0x6bae, C: 0x3923, D: 0x6b6e, E: 0x79a7, F: 0x79a4, G: 0x396b, H: 0x5bed, I: 0x7497,
  J: 0x126a, K: 0x5bad, L: 0x4927, M: 0x5fed, N: 0x6b6d, O: 0x2b6a, P: 0x6ba4, Q: 0x2b73, R: 0x6bad,
  S: 0x388e, T: 0x7492, U: 0x5b6f, V: 0x5b6a, W: 0x5bfd, X: 0x5aad, Y: 0x5a92, Z: 0x72a7,
  0: 0x7b6f, 1: 0x2c97, 2: 0x73e7, 3: 0x73cf, 4: 0x5bc9, 5: 0x79cf, 6: 0x79ef, 7: 0x7249, 8: 0x7bef, 9: 0x7bcf,
  '-': 0x01c0, '+': 0x05d0, '<': 0x1511, '>': 0x4454, '.': 0x0002, ':': 0x0410, '/': 0x12a4, ' ': 0,
}
export const GLYPH_LIST = Object.values(GLYPHS).filter((g) => g !== 0)

/** Cells `text` takes at `scale`: 4 a letter (3 and a gap), less the last gap. */
export function textWidth(text: string, scale: number): number {
  return Math.max(0, text.length * 4 - 1) * scale
}

/** One glyph's dots into `cells` (a grid `cols` wide) at (x, y), `value` each. */
export function drawGlyph(cells: any, cols: number, rows: number, bits: number, x: number, y: number,
    scale: number, value: number) {
  for (let i = 0; i < 15; i++) {
    if (!(bits & (1 << (14 - i)))) continue
    const left = x + (i % 3) * scale
    const top = y + ((i / 3) | 0) * scale
    for (let dy = 0; dy < scale; dy++) {
      const yy = top + dy
      if (yy < 0 || yy >= rows) continue
      for (let dx = 0; dx < scale; dx++) {
        const xx = left + dx
        if (xx >= 0 && xx < cols) cells[yy * cols + xx] = value
      }
    }
  }
}

export function drawText(cells: any, cols: number, rows: number, text: string, x: number, y: number,
    scale: number, value: number) {
  for (let g = 0; g < text.length; g++) {
    drawGlyph(cells, cols, rows, GLYPHS[text[g]] ?? 0, x + g * 4 * scale, y, scale, value)
  }
}
