// The seven four-cell shapes and their four turns, worked out once from
// their first turn: each turn is the last one rotated a quarter clockwise in
// its box (n x n). CELL_X / CELL_Y hold the four cells of shape p, turn r at
// (p * 4 + r) * 4.
const SHAPES = [
  // n, then n rows
  '4|....|####|....|....', // I
  '2|##|##', // O
  '3|.#.|###|...', // T
  '3|.##|##.|...', // S
  '3|##.|.##|...', // Z
  '3|#..|###|...', // J
  '3|..#|###|...', // L
]
export const CELL_X = new Int8Array(7 * 4 * 4)
export const CELL_Y = new Int8Array(7 * 4 * 4)

for (let p = 0; p < 7; p++) {
  const parts = SHAPES[p].split('|')
  const n = Number(parts[0])
  // The first turn's cells.
  let xs: number[] = []
  let ys: number[] = []
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (parts[1 + y][x] === '#') { xs.push(x); ys.push(y) }
  for (let r = 0; r < 4; r++) {
    for (let k = 0; k < 4; k++) {
      CELL_X[(p * 4 + r) * 4 + k] = xs[k]
      CELL_Y[(p * 4 + r) * 4 + k] = ys[k]
    }
    // A quarter turn clockwise: (x, y) -> (n - 1 - y, x).
    const nx: number[] = []
    const ny: number[] = []
    for (let k = 0; k < 4; k++) {
      nx.push(n - 1 - ys[k])
      ny.push(xs[k])
    }
    xs = nx
    ys = ny
  }
}

// Where a turn may push the piece when it does not fit where it is: in
// place first, then a cell aside, up, two aside (the long piece needs them).
export const KICK_X = [0, -1, 1, 0, -1, 1, -2, 2]
export const KICK_Y = [0, 0, 0, -1, -1, -1, 0, 0]

// Steps of 1/60 s per row the piece falls, by level.
export const GRAVITY = [48, 43, 38, 33, 28, 23, 18, 13, 8, 6, 5, 5, 5, 4, 4, 4, 3, 3, 3, 2]
