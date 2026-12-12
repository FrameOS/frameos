// Ripples: water, the classic two-buffer wave. Each cell becomes the average of
// its neighbours less what it was, and loses a little; rain falls now and
// then, and a tap drops a stone where it lands.
import { random } from './random'
import { gradient, once } from './colors'

const PALETTE = once(() => gradient(256, [
  [0, 0x00040f], [0.35, 0x02254d], [0.5, 0x0a4a80], [0.62, 0x2b85c2], [0.8, 0x9ad8f5], [1, 0xffffff],
]))

export function makeRipples(cols: number, rows: number) {
  const cells = new Uint8ClampedArray(cols * rows)
  let a = new Int16Array(cols * rows)
  let b = new Int16Array(cols * rows)
  let frame = 0

  function poke(x: number, y: number, depth = 900) {
    x |= 0
    y |= 0
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) {
        const px = x + dx
        const py = y + dy
        if (px > 0 && py > 0 && px < cols - 1 && py < rows - 1) a[py * cols + px] = depth
      }
  }

  const ops = typeof frameos !== 'undefined' ? frameos.ops : null
  // The neighbours' sum, and the heights as shown. Two arrays: convolve
  // leaves a grid's edges as they are, so the sum's must stay 0 (calm water
  // at the edges, as the JS loop keeps them), and writing the shown heights
  // into the same array once fed them back into the wave from the sides.
  const sum = new Int16Array(cols * rows)
  const shown = new Int16Array(cols * rows)

  function step() {
    // The first stone falls at once: a new pond that waited nine frames for
    // one sat still for a third of a second on an ESP32, longer when the
    // stone landed under the footer.
    if (frame++ % 9 === 0 || random() < 0.03) poke(random() * cols, random() * rows, 500 + random() * 500)
    if (ops) {
      // The same wave as four whole-array passes at native speed: the
      // neighbours' sum halved, less the cell's last height, damped by 31/32,
      // and a quarter of it either side of the calm water's 112.
      ops.convolve(sum, a, cols, [0, 1, 0, 1, 0, 1, 0, 1, 0], 1)
      ops.sub(b, sum, b)
      ops.convolve(b, b, cols, [0, 0, 0, 0, 31, 0, 0, 0, 0], 5)
      ops.add(shown, b, 448)
      ops.convolve(cells, shown, cols, [0, 0, 0, 0, 1, 0, 0, 0, 0], 2)
      const t = a
      a = b
      b = t
      return
    }
    const w = cols
    const A = a
    const B = b
    const C = cells
    for (let y = 1; y < rows - 1; y++) {
      for (let i = y * w + 1, end = y * w + w - 1; i < end; i++) {
        let v = ((A[i - 1] + A[i + 1] + A[i - w] + A[i + w]) >> 1) - B[i]
        v -= v >> 5
        B[i] = v
        C[i] = 112 + (v >> 2)
      }
    }
    a = B
    b = A
  }

  cells.fill(112)
  return { cells, palette: PALETTE(), text: 255, box: 0, step, poke }
}
