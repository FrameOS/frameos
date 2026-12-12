// Connect four's rules and the computer player. Pure: no frameos calls, so it
// can be checked with plain node.
//
// The board is 7 columns of 6, cell = col * 6 + row, row 0 at the bottom.
// Players are 1 and 2. A game is the list of columns played, so undo is
// dropping the last one and the board is always rebuilt from the list.

export const COLS = 7
export const ROWS = 6
const CELLS = COLS * ROWS

// Every line of four on the board (69 of them), as cell numbers, and for
// each cell the lines through it. Built once when the module loads: small
// typed arrays, no objects.
const LINES = new Int8Array(69 * 4)
const CELL_LINES = new Int8Array(CELLS * 16).fill(-1)
const cellLineCount = new Int8Array(CELLS)
let lineCount = 0
for (const [dc, dr] of [[1, 0], [0, 1], [1, 1], [1, -1]]) {
  for (let c = 0; c < COLS; c++) {
    for (let r = 0; r < ROWS; r++) {
      const ec = c + dc * 3
      const er = r + dr * 3
      if (ec < 0 || ec >= COLS || er < 0 || er >= ROWS) continue
      for (let k = 0; k < 4; k++) {
        const cell = (c + dc * k) * ROWS + (r + dr * k)
        LINES[lineCount * 4 + k] = cell
        CELL_LINES[cell * 16 + cellLineCount[cell]] = lineCount
        cellLineCount[cell]++
      }
      lineCount++
    }
  }
}

// What a line is worth to its owner by how many of its four they hold (and
// none of the other player's): open threes matter, twos a little.
const LINE_VALUE = [0, 1, 6, 40, 0]
const CENTER_ORDER = [3, 2, 4, 1, 5, 0, 6]
export const WIN = 1000000

// A position the search plays moves into and takes them back from. It keeps
// per line how many discs each player has there, and the score from player
// 1's side, so a move updates only the lines through its cell (at most 13)
// and the evaluation is a lookup.
export class Position {
  cells = new Int8Array(CELLS)
  heights = new Int8Array(COLS)
  count1 = new Int8Array(69)
  count2 = new Int8Array(69)
  score = 0
  moves = 0

  lineValue(line: number) {
    const a = this.count1[line]
    const b = this.count2[line]
    if (a && b) return 0
    return a ? LINE_VALUE[a] : -LINE_VALUE[b]
  }

  // Plays `player` into column `col`; answers true when that move wins.
  play(col: number, player: number) {
    const cell = col * ROWS + this.heights[col]
    this.heights[col]++
    this.cells[cell] = player
    this.moves++
    let won = false
    const counts = player === 1 ? this.count1 : this.count2
    for (let i = 0; i < 16; i++) {
      const line = CELL_LINES[cell * 16 + i]
      if (line < 0) break
      this.score -= this.lineValue(line)
      counts[line]++
      if (counts[line] === 4) won = true
      this.score += this.lineValue(line)
    }
    return won
  }

  undo(col: number, player: number) {
    this.heights[col]--
    const cell = col * ROWS + this.heights[col]
    this.cells[cell] = 0
    this.moves--
    const counts = player === 1 ? this.count1 : this.count2
    for (let i = 0; i < 16; i++) {
      const line = CELL_LINES[cell * 16 + i]
      if (line < 0) break
      this.score -= this.lineValue(line)
      counts[line]--
      this.score += this.lineValue(line)
    }
  }
}

// The state of a game from its moves: the board, who is to move, the winner
// (0 none, 1, 2, or 3 for a full board) and the four that won.
export function replay(moves: number[], first: number) {
  const pos = new Position()
  let player = first
  let winner = 0
  let lastCell = -1
  for (const col of moves) {
    if (winner || pos.heights[col] >= ROWS) break
    lastCell = col * ROWS + pos.heights[col]
    if (pos.play(col, player)) winner = player
    player = 3 - player
  }
  if (!winner && pos.moves === CELLS) winner = 3
  return { pos, toMove: player, winner, lastCell, four: winner === 1 || winner === 2 ? winningCells(pos, winner) : [] }
}

export function winningCells(pos: Position, player: number) {
  const counts = player === 1 ? pos.count1 : pos.count2
  const cells: number[] = []
  for (let line = 0; line < lineCount; line++) {
    if (counts[line] === 4) for (let k = 0; k < 4; k++) cells.push(LINES[line * 4 + k])
  }
  return cells
}

// How hard the computer plays: how deep it looks and how many positions it
// may visit (an ESP32's QuickJS does a few thousand a second at most).
export const LEVELS = {
  easy: { depth: 2, nodes: 2000, noise: 60 },
  medium: { depth: 4, nodes: 4000, noise: 8 },
  hard: { depth: 6, nodes: 9000, noise: 0 },
  expert: { depth: 10, nodes: 20000, noise: 0 },
}

// The computer's move for `player` (alpha-beta search, centre columns
// first, deepening one ply at a time until the depth or the node budget).
// `random` is a function giving 0..1, for the easier levels' mistakes.
export function bestMove(pos: Position, player: number, level: string, random: () => number) {
  const cfg = LEVELS[level] || LEVELS.medium
  let nodes = 0
  let aborted = false

  const search = (depth: number, alpha: number, beta: number, who: number, ply: number): number => {
    nodes++
    if (nodes > cfg.nodes) {
      aborted = true
      return 0
    }
    if (pos.moves === CELLS) return 0
    if (depth === 0) return who === 1 ? pos.score : -pos.score
    let best = -WIN * 2
    for (let i = 0; i < 7; i++) {
      const col = CENTER_ORDER[i]
      if (pos.heights[col] >= ROWS) continue
      let value
      if (pos.play(col, who)) value = WIN - ply
      else value = -search(depth - 1, -beta, -alpha, 3 - who, ply + 1)
      pos.undo(col, who)
      if (aborted) return 0
      if (value > best) best = value
      if (value > alpha) alpha = value
      if (alpha >= beta) break
    }
    return best
  }

  // The root keeps every column's value, so the easy levels can pick among
  // the near-best and the order improves with each deeper pass.
  let order = CENTER_ORDER.filter((col) => pos.heights[col] < ROWS)
  if (!order.length) return -1
  let values: Record<number, number> = {}
  for (let depth = 1; depth <= cfg.depth; depth++) {
    const found: Record<number, number> = {}
    let alpha = -WIN * 2
    for (const col of order) {
      let value
      if (pos.play(col, player)) value = WIN
      // The easier levels need every column's real value; the others only
      // the best one, so they search a narrower window.
      else value = -search(depth - 1, -WIN * 2, cfg.noise ? WIN * 2 : -alpha, 3 - player, 1)
      pos.undo(col, player)
      if (aborted) break
      found[col] = value
      if (value > alpha) alpha = value
    }
    if (aborted) break
    values = found
    order = order.slice().sort((a, b) => values[b] - values[a])
    // A forced win or loss found: deeper looks change nothing.
    if (Math.abs(values[order[0]]) > WIN / 2) break
  }
  // Pick: the best, or for the easier levels any move within `noise` of it
  // (never one that throws a game away when a safe one exists).
  const best = values[order[0]]
  if (cfg.noise && best < WIN / 2) {
    const near = order.filter((col) => values[col] > -WIN / 2 && values[col] >= best - cfg.noise)
    if (near.length) return near[Math.floor(random() * near.length)]
  }
  return order[0]
}
