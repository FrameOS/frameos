// Drawing into the cells: one byte a cell, an index into the game's palette.
// Every function clips to the grid. Rows are filled with typed-array fill
// (native) and nothing allocates, so they are cheap enough per frame for
// the small things that move.

/** A filled rectangle. */
export function rect(cells: Uint8Array, cols: number, rows: number, x: number, y: number, w: number, h: number,
    value: number) {
  let x0 = x | 0
  let y0 = y | 0
  let x1 = x0 + (w | 0)
  let y1 = y0 + (h | 0)
  if (x0 < 0) x0 = 0
  if (y0 < 0) y0 = 0
  if (x1 > cols) x1 = cols
  if (y1 > rows) y1 = rows
  if (x1 <= x0) return
  for (let yy = y0; yy < y1; yy++) cells.fill(value, yy * cols + x0, yy * cols + x1)
}

/** A rectangle's outline, `t` cells thick. */
export function frame(cells: Uint8Array, cols: number, rows: number, x: number, y: number, w: number, h: number,
    value: number, t: number) {
  rect(cells, cols, rows, x, y, w, t, value)
  rect(cells, cols, rows, x, y + h - t, w, t, value)
  rect(cells, cols, rows, x, y + t, t, h - 2 * t, value)
  rect(cells, cols, rows, x + w - t, y + t, t, h - 2 * t, value)
}

/** A filled rectangle with its corners cut by `r` cells (1 or 2 looks round at these sizes). */
export function roundRect(cells: Uint8Array, cols: number, rows: number, x: number, y: number, w: number,
    h: number, value: number, r: number) {
  for (let i = 0; i < r; i++) {
    const cut = r - i
    rect(cells, cols, rows, x + cut, y + i, w - 2 * cut, 1, value)
    rect(cells, cols, rows, x + cut, y + h - 1 - i, w - 2 * cut, 1, value)
  }
  rect(cells, cols, rows, x, y + r, w, h - 2 * r, value)
}

/** Copies a rectangle of `from` into `to` (two grids of the same size): erases what moved by putting the
 *  background back. */
export function restore(to: Uint8Array, from: Uint8Array, cols: number, rows: number, x: number, y: number,
    w: number, h: number) {
  let x0 = x | 0
  let y0 = y | 0
  let x1 = x0 + (w | 0)
  let y1 = y0 + (h | 0)
  if (x0 < 0) x0 = 0
  if (y0 < 0) y0 = 0
  if (x1 > cols) x1 = cols
  if (y1 > rows) y1 = rows
  for (let yy = y0; yy < y1; yy++) {
    const row = yy * cols
    for (let xx = x0; xx < x1; xx++) to[row + xx] = from[row + xx]
  }
}

/** A line from (x0, y0) to (x1, y1), every cell on it, by Bresenham's integer steps. */
export function line(cells: Uint8Array, cols: number, rows: number, x0: number, y0: number, x1: number, y1: number,
    value: number) {
  x0 |= 0
  y0 |= 0
  x1 |= 0
  y1 |= 0
  const dx = x1 > x0 ? x1 - x0 : x0 - x1
  const dy = y1 > y0 ? y0 - y1 : y1 - y0
  const sx = x0 < x1 ? 1 : -1
  const sy = y0 < y1 ? 1 : -1
  let err = dx + dy
  for (;;) {
    if (x0 >= 0 && y0 >= 0 && x0 < cols && y0 < rows) cells[y0 * cols + x0] = value
    if (x0 === x1 && y0 === y1) return
    const e2 = 2 * err
    if (e2 >= dy) {
      err += dy
      x0 += sx
    }
    if (e2 <= dx) {
      err += dx
      y0 += sy
    }
  }
}

/** A sprite: `w` x `h` bytes from `data` at `offset`, 0 transparent, any other byte a palette index. */
export function sprite(cells: Uint8Array, cols: number, rows: number, data: Uint8Array, offset: number, w: number,
    h: number, x: number, y: number) {
  x |= 0
  y |= 0
  for (let j = 0; j < h; j++) {
    const yy = y + j
    if (yy < 0 || yy >= rows) continue
    const row = yy * cols
    const src = offset + j * w
    for (let i = 0; i < w; i++) {
      const v = data[src + i]
      const xx = x + i
      if (v && xx >= 0 && xx < cols) cells[row + xx] = v
    }
  }
}

/** A sprite from rows of text ('.' transparent, any other character a palette index through `inks`, a
 *  string of the same length as `keys`: "#" -> inks[0]...). For pictures built once, not per frame. */
export function spriteFrom(rowsText: string[], keys: string, inks: number[]): Uint8Array {
  const h = rowsText.length
  const w = rowsText[0].length
  const out = new Uint8Array(w * h)
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const k = keys.indexOf(rowsText[j][i])
      if (k >= 0) out[j * w + i] = inks[k]
    }
  }
  return out
}
