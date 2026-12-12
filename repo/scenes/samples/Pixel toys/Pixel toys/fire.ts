// Hellfire: the PlayStation Doom fire, a byte of heat per cell
// (docs/realtime-rendering.md, where it is the yardstick). Heat climbs a row a step from
// the burning bottom row, drifting with the wind and cooling as it goes; the
// cooling follows the grid so the flames stand ~40% of the way up at any cell
// size. One flat branchless pass from the first warm row, its random numbers
// from a table read at a new offset each step.
import { nextInt } from './random'

const DOOM = [
  0x070707, 0x1f0707, 0x2f0f07, 0x470f07, 0x571707, 0x671f07, 0x771f07, 0x8f2707, 0x9f2f07, 0xaf3f07,
  0xbf4707, 0xc74707, 0xdf4f07, 0xdf5707, 0xdf5707, 0xd75f07, 0xd75f07, 0xd7670f, 0xcf6f0f, 0xcf770f,
  0xcf7f0f, 0xcf8717, 0xc78717, 0xc78f17, 0xc7971f, 0xbf9f1f, 0xbf9f1f, 0xbfa727, 0xbfa727, 0xbfaf2f,
  0xb7af2f, 0xb7b72f, 0xb7b737, 0xcfcf6f, 0xdfdf9f, 0xefefc7, 0xffffff,
]
const PALETTES: Record<string, Uint32Array> = {
  fire: Uint32Array.from(DOOM),
  blue: Uint32Array.from(DOOM, (c) => ((c & 0xff) << 16) | (c & 0xff00) | (c >> 16)),
  green: Uint32Array.from(DOOM, (c) => (((c >> 8) & 0xff) << 16) | (((c >> 16) & 0xff) << 8) | (c & 0xff)),
}
const HOT = DOOM.length - 1
const SPREAD = 4096
const WIND = 1

export function makeFire(cols: number, rows: number, kind: string) {
  const heat = new Uint8ClampedArray(cols * rows)
  heat.fill(HOT, (rows - 1) * cols) // the bottom row burns
  // Each cell's chance: the drift (0..3) in the low two bits, the cooling
  // (0..2) above them, so heat falls `cool` a row on average.
  const cool = Math.max(0.25, Math.min(2, HOT / (0.4 * rows)))
  const extra = Math.floor(cool)
  const chance = Math.round((cool - extra) * 256)
  const R = new Uint8Array(cols * rows + SPREAD)
  for (let i = 0; i < R.length; i++) {
    const s = nextInt()
    const c = extra + (((s >>> 8) & 255) < chance ? 1 : 0)
    R[i] = (s & 3) | ((c > 2 ? 2 : c) << 2)
  }
  let top = rows - 1

  function spread() {
    const h = heat
    const up = WIND - cols
    const off = nextInt() & (SPREAD - 1)
    const n = h.length
    let i = top * cols
    const end = n - ((n - i) & 1)
    for (; i < end; i += 2) {
      let r = R[i + off]
      h[i - (r & 3) + up] = h[i] - (r >> 2)
      r = R[i + 1 + off]
      h[i + 1 - (r & 3) + up] = h[i + 1] - (r >> 2)
    }
    if (i < n) {
      const r = R[i + off]
      h[i - (r & 3) + up] = h[i] - (r >> 2)
    }
    // The next pass starts at the first warm cell this one could reach, or a
    // row lower when the first row it ran is cold.
    const from = top > 1 ? (top - 1) * cols - 6 : 0
    let warm = -1
    for (let j = from; j < top * cols; j++) {
      if (h[j] !== 0) {
        warm = j
        break
      }
    }
    if (warm >= 0) {
      top = Math.max(1, (warm / cols) | 0)
    } else if (top < rows - 1) {
      let cold = true
      for (let j = top * cols, e = j + cols; j < e; j++) {
        if (h[j] !== 0) {
          cold = false
          break
        }
      }
      if (cold) top++
    }
  }

  // Warm up: a fire that has burned a while, in one pass. A step goes down
  // the rows, so heat climbs one row a step, and the ~36 steps that took were
  // the effect's first 300 ms on an ESP32. Going up the rows instead, each
  // cell takes the heat of one cell below it (the step's own drift) less the
  // step's cooling: every cell is reached, and one pass is the fire as it
  // stands after a while.
  const n = heat.length
  const off = nextInt() & (SPREAD - 1)
  const back = cols - WIND
  for (let t = n - cols - 1; t >= 0; t--) {
    const r = R[t + off]
    const s = t + back + (r & 3)
    heat[t] = heat[s < n ? s : n - 1] - (r >> 2)
  }
  let first = 0
  while (first < heat.length && heat[first] === 0) first++
  top = Math.max(1, (first / cols) | 0)
  return { cells: heat, palette: PALETTES[kind] ?? PALETTES.fire, text: HOT, box: 0, step: spread }
}
