// A 3x5 pixel font for text drawn into the cells. Each glyph is five digits,
// one per row from the top, each row three bits (4 = left, 2 = middle,
// 1 = right): "25755" is
//   .#.
//   #.#
//   ###
//   #.#
//   #.#
// Text is drawn only when it changes, never every frame.
const CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 .,:!?-+/'()<>=#%*"
const DATA =
  '25755656563444365556746477464434553557557222711152556554444757755655552555265644' +
  '25563656553421672222555575555255775552555522271247755572622761247612165571174616' +
  '34757711227575775716' +
  '00000000020002402020222026120200700027201124422000244424222412421421240707057575' +
  '5124505250'

// Where each character's five digits start in DATA, by char code (-1: none).
const AT = new Int16Array(128).fill(-1)
for (let i = 0; i < CHARS.length; i++) AT[CHARS.charCodeAt(i)] = i * 5

/** Cells a line of text takes at `scale`: 4 a letter (3 and a gap), less the last gap. */
export function textWidth(text: string, scale: number): number {
  return text.length ? (text.length * 4 - 1) * scale : 0
}

/** One line of text into `cells` (a grid `cols` x `rows`) at (x, y), each dot a `scale` square of `value`.
 *  Lower case is drawn as upper case; unknown characters as spaces. */
export function drawText(cells: Uint8Array, cols: number, rows: number, text: string, x: number, y: number,
    scale: number, value: number) {
  for (let g = 0; g < text.length; g++) {
    let code = text.charCodeAt(g)
    if (code >= 97 && code <= 122) code -= 32
    const at = code < 128 ? AT[code] : -1
    if (at < 0) continue
    const left = x + g * 4 * scale
    for (let row = 0; row < 5; row++) {
      const bits = DATA.charCodeAt(at + row) - 48
      if (!bits) continue
      const top = y + row * scale
      for (let col = 0; col < 3; col++) {
        if (!(bits & (4 >> col))) continue
        const x0 = left + col * scale
        for (let dy = 0; dy < scale; dy++) {
          const yy = top + dy
          if (yy < 0 || yy >= rows) continue
          const from = x0 < 0 ? 0 : x0
          const to = x0 + scale > cols ? cols : x0 + scale
          if (to > from) cells.fill(value, yy * cols + from, yy * cols + to)
        }
      }
    }
  }
}

/** Text centered on `cx`. */
export function drawTextCentered(cells: Uint8Array, cols: number, rows: number, text: string, cx: number, y: number,
    scale: number, value: number) {
  drawText(cells, cols, rows, text, cx - (textWidth(text, scale) >> 1), y, scale, value)
}

/** Text with a drop shadow one dot down and right: the titles. */
export function drawTextShadow(cells: Uint8Array, cols: number, rows: number, text: string, x: number, y: number,
    scale: number, value: number, shadow: number) {
  const offset = scale > 1 ? scale >> 1 : 1
  drawText(cells, cols, rows, text, x + offset, y + offset, scale, shadow)
  drawText(cells, cols, rows, text, x, y, scale, value)
}
