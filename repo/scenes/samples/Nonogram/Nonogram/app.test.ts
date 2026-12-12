import { get, onEvent, tapSquare } from './app'
import { cluesOf, dateKey, formatTime, isSolved, lineSolve, makePuzzle, nextLook, puzzleNumber, runsOf, secondsToMidnight, solveLine } from './logic'
import { fitBoard } from './board'

function at<T>(when: number, run: () => T): T {
  const real = Date.now
  Date.now = () => when
  try {
    return run()
  } finally {
    Date.now = real
  }
}

// Noon on 28 November 2026 in the zone the test runs in.
const noon = new Date(2026, 10, 28, 12, 0, 0).getTime()

// Every grid that fits the rows, checked against the columns: how many
// solutions the clues have (stopping at two), without the line solver.
function countSolutions(n: number, rows: number[][], cols: number[][]): number {
  const fitting = rows.map((clue) => {
    const out: string[] = []
    for (let m = 0; m < 1 << n; m++) {
      let line = ''
      for (let i = 0; i < n; i++) line += (m >> i) & 1 ? '1' : '0'
      const runs = runsOf(line, 0, 1, n)
      if (runs.length === clue.length && runs.every((v, i) => v === clue[i])) out.push(line)
    }
    return out
  })
  let count = 0
  const walk = (r: number, grid: string) => {
    if (count >= 2) return
    if (r === n) {
      if (cols.every((clue, c) => {
        const runs = runsOf(grid, c, n, n)
        return runs.length === clue.length && runs.every((v, i) => v === clue[i])
      })) count++
      return
    }
    for (const line of fitting[r]) walk(r + 1, grid + line)
  }
  walk(0, '')
  return count
}

describe('the day', () => {
  it('is the date where the frame is, and changes at its midnight', () => {
    expect(dateKey(new Date(2026, 10, 28, 0, 0, 1))).toBe('2026-11-28')
    expect(dateKey(new Date(2026, 10, 28, 23, 59, 59))).toBe('2026-11-28')
    expect(dateKey(new Date(2026, 10, 29, 0, 0, 0))).toBe('2026-11-29')
    expect(dateKey(new Date(2027, 0, 5, 12))).toBe('2027-01-05')
  })

  it('numbers the puzzles from 1 January 2026', () => {
    expect(puzzleNumber('2026-01-01')).toBe(1)
    expect(puzzleNumber('2026-11-28')).toBe(332)
    expect(puzzleNumber('2027-01-01')).toBe(366)
  })

  it('wakes the frame at midnight for the next puzzle, within the hour', () => {
    expect(Math.round(secondsToMidnight(new Date(2026, 10, 28, 23, 50, 0)))).toBe(600)
    const late = makeApp()
    at(new Date(2026, 10, 28, 23, 50, 0).getTime(), () => get(late, makeContext()))
    expect(late.nextSleep).toBe(602)
    // At noon the scene's hour comes first.
    const day = makeApp()
    at(noon, () => get(day, makeContext()))
    expect(day.nextSleep).toBe(null)
  })
})

describe('the puzzle of the day', () => {
  it('is the same for a date and a size on every frame', () => {
    const a = makePuzzle('2026-11-28', 10)
    expect(makePuzzle('2026-11-28', 10).solution).toBe(a.solution)
    expect(makePuzzle('2026-11-29', 10).solution).not.toBe(a.solution)
    expect(makePuzzle('2026-11-28', 5).solution).not.toBe(makePuzzle('2026-11-28', 15).solution.slice(0, 25))
    // Pinned, so a change to the PRNG or the draw shows: every frame must agree.
    expect(makePuzzle('2026-11-28', 5).solution).toBe(PINNED_5)
  })

  it('is the date string\'s, whatever the zone: a frame shows its own date\'s puzzle', () => {
    // 23:30 UTC on the 28th is still the 28th in London and already the 29th
    // in Brussels; each frame plays the puzzle of the date it is there, and
    // that date's solution solves it.
    const when = Date.UTC(2026, 10, 28, 23, 30)
    const app = makeApp({ state: { size: '10' } })
    at(when, () => get(app, makeContext()))
    const local = dateKey(new Date(when))
    console.log(`23:30 UTC on 28 Nov is ${local} here (UTC offset ${-new Date(when).getTimezoneOffset()} min, ${new Date(when).getHours()}h)`)
    expect(app.state.progress.date).toBe(local)
    const solution = makePuzzle(local, 10).solution
    for (let i = 0; i < 100; i++) if (solution[i] === '1') at(when, () => tapSquare(i, false))
    expect(app.state.progress.games['10'].end).toBe(when)
  })

  it('has about half its squares filled', () => {
    let filled = 0
    let all = 0
    for (let d = 0; d < 20; d++) {
      const p = makePuzzle(dateKey(new Date(2026, 10, 1 + d)), 10)
      for (const ch of p.solution) if (ch === '1') filled++
      all += 100
    }
    expect(filled / all).toBeGreaterThan(0.48)
    expect(filled / all).toBeLessThan(0.62)
  })

  it('has one solution, which the line solver reaches, on every day and size', () => {
    for (let d = 0; d < 40; d++) {
      const key = dateKey(new Date(2026, 10, 28 + d, 12))
      for (const n of [5, 10, 15]) {
        const p = makePuzzle(key, n)
        const { rows, cols } = cluesOf(p.solution, n)
        const result = lineSolve(n, rows, cols)
        expect(result.solved).toBe(true)
        let same = true
        for (let i = 0; i < n * n; i++) if ((result.grid[i] === 1) !== (p.solution[i] === '1')) same = false
        expect(same).toBe(true)
      }
    }
  })

  it('has one solution by brute force too (5x5)', () => {
    for (let d = 0; d < 20; d++) {
      const p = makePuzzle(dateKey(new Date(2026, 10, 28 + d, 12)), 5)
      const { rows, cols } = cluesOf(p.solution, 5)
      expect(countSolutions(5, rows, cols)).toBe(1)
    }
  })

  it('draws a 15x15 in a few tries', () => {
    let total = 0
    let most = 0
    const started = Date.now()
    for (let d = 0; d < 60; d++) {
      const p = makePuzzle(dateKey(new Date(2026, 0, 1 + d * 6, 12)), 15)
      total += p.attempts
      most = Math.max(most, p.attempts)
    }
    console.log(`15x15: ${(total / 60).toFixed(2)} draws on average, ${most} at most, ${((Date.now() - started) / 60).toFixed(1)} ms each`)
    expect(total / 60).toBeLessThan(4)
    expect(most).toBeLessThanOrEqual(15)
  })
})

describe('clues', () => {
  it('are the runs of each row and column; an X is a blank', () => {
    const grid = '11011' + '00000' + '10101' + '11111' + '01110'
    const { rows, cols } = cluesOf(grid, 5)
    expect(rows).toEqual([[2, 2], [], [1, 1, 1], [5], [3]])
    expect(cols).toEqual([[1, 2], [1, 2], [3], [1, 2], [1, 2]])
    expect(runsOf('12112', 0, 1, 5)).toEqual([1, 2])
  })
})

describe('the line solver', () => {
  it('fills what every placement of the runs fills', () => {
    const line = new Uint8Array(10)
    expect(solveLine(line, 10, [8])).toBe(6)
    expect(Array.from(line)).toEqual([0, 0, 1, 1, 1, 1, 1, 1, 0, 0])
  })

  it('works around what is known', () => {
    // An X at the fourth square leaves room for the run of five only after it.
    const line = Uint8Array.from([0, 0, 0, 2, 0, 0, 0, 0, 0, 0])
    expect(solveLine(line, 10, [5])).toBe(7)
    expect(Array.from(line)).toEqual([2, 2, 2, 2, 0, 1, 1, 1, 1, 0])
    // A run that has all its squares: the rest are empty.
    const done = Uint8Array.from([0, 1, 1, 0, 0])
    solveLine(done, 5, [2])
    expect(Array.from(done)).toEqual([2, 1, 1, 2, 2])
    // An empty clue empties the line; a full one fills it.
    const empty = new Uint8Array(4)
    solveLine(empty, 4, [])
    expect(Array.from(empty)).toEqual([2, 2, 2, 2])
    const full = new Uint8Array(3)
    solveLine(full, 3, [1, 1])
    expect(Array.from(full)).toEqual([1, 2, 1])
  })

  it('says when nothing fits', () => {
    expect(solveLine(Uint8Array.from([1, 1, 1]), 3, [1])).toBe(-1)
    expect(solveLine(new Uint8Array(4), 4, [2, 2])).toBe(-1)
  })

  it('stops where a guess would be needed', () => {
    // Two pictures meet these clues: nothing can be settled.
    const result = lineSolve(2, [[1], [1]], [[1], [1]])
    expect(result.solved).toBe(false)
    expect(result.broken).toBe(false)
  })
})

describe('playing', () => {
  it('cycles a square: filled, an X, blank; Mark puts an X and takes it away', () => {
    expect(nextLook('0', false)).toBe('1')
    expect(nextLook('1', false)).toBe('2')
    expect(nextLook('2', false)).toBe('0')
    expect(nextLook('0', true)).toBe('2')
    expect(nextLook('1', true)).toBe('2')
    expect(nextLook('2', true)).toBe('0')
  })

  it('counts any grid that matches every clue as solved', () => {
    const p = makePuzzle('2026-11-28', 5)
    const { rows, cols } = cluesOf(p.solution, 5)
    expect(isSolved(p.solution, 5, rows, cols)).toBe(true)
    expect(isSolved(p.solution.replace(/0/g, '2'), 5, rows, cols)).toBe(true)
    const i = p.solution.indexOf('1')
    expect(isSolved(p.solution.slice(0, i) + '0' + p.solution.slice(i + 1), 5, rows, cols)).toBe(false)
    // Either of two pictures that meet the same clues.
    expect(isSolved('1001', 2, [[1], [1]], [[1], [1]])).toBe(true)
    expect(isSolved('0110', 2, [[1], [1]], [[1], [1]])).toBe(true)
    expect(isSolved('1100', 2, [[1], [1]], [[1], [1]])).toBe(false)
  })

  it('keeps today\'s squares and solves with the time taken', () => {
    const app = makeApp({ state: { size: '5' } })
    at(noon, () => get(app, makeContext()))
    const solution = makePuzzle('2026-11-28', 5).solution
    const filledAt = []
    for (let i = 0; i < 25; i++) if (solution[i] === '1') filledAt.push(i)
    // An X first, on a blank square, then every filled one, a minute apart.
    const blank = solution.indexOf('0')
    at(noon + 1000, () => tapSquare(blank, true))
    expect(app.state.progress.games['5'].cells[blank]).toBe('2')
    filledAt.forEach((i, k) => at(noon + 60000 * (k + 1), () => tapSquare(i, false)))
    const game = app.state.progress.games['5']
    expect(game.cells.replace(/2/g, '0')).toBe(solution)
    expect(game.start).toBe(noon + 1000)
    expect(game.end).toBe(noon + 60000 * filledAt.length)
    expect(formatTime(game.end - game.start)).toBe(formatTime(60000 * filledAt.length - 1000))
    // Solved, the squares take no more taps.
    at(noon + 9e6, () => tapSquare(filledAt[0], false))
    expect(app.state.progress.games['5'].cells).toBe(game.cells)
    at(noon + 9e6, () => get(app, makeContext()))
  })

  it('starts a new puzzle on a new day', () => {
    const app = makeApp({ state: { size: '10', progress: { date: '2026-11-27', games: { '10': { cells: '1'.repeat(100), start: 1, end: 0 } } } } })
    at(noon, () => get(app, makeContext()))
    expect(app.state.progress).toEqual({ date: '2026-11-28', games: {} })
  })

  it('asks before clearing, and Back puts the question away', () => {
    const app = makeApp({ state: { size: '5' } })
    at(noon, () => get(app, makeContext()))
    at(noon, () => tapSquare(0, false))
    expect(onEvent(app, makeContext({ event: 'back', payload: {} }))).toBe(false)
    frameos.remember('confirm', true)
    expect(onEvent(app, makeContext({ event: 'back', payload: {} }))).toBe(true)
    expect(frameos.recall('confirm')).toBe(false)
    expect(onEvent(app, makeContext({ event: 'keyDown', payload: { key: 'm' } }))).toBe(true)
    expect(frameos.recall('mode')).toBe('mark')
  })

  it('picks 10x10 by default, 5x5 on a small or round panel', () => {
    const sizePlayed = (app, context) => {
      at(noon, () => get(app, context))
      at(noon, () => tapSquare(0, false))
      return Object.keys(app.state.progress.games)
    }
    expect(sizePlayed(makeApp(), makeContext())).toEqual(['10'])
    const small = makeApp({ frame: { width: 240, height: 320 } })
    expect(sizePlayed(small, makeContext())).toEqual(['5'])
    const round = makeApp({ frame: { width: 466, height: 466 } })
    expect(sizePlayed(round, makeContext({ round: true }))).toEqual(['5'])
  })
})

describe('the board', () => {
  it('fits the room it is given, with squares a finger can hit on a 10x10', () => {
    const p = makePuzzle('2026-11-28', 10)
    const { rows, cols } = cluesOf(p.solution, 10)
    const g = fitBoard(10, rows, cols, 528, 448, 1, 64)
    expect(g.width).toBeLessThanOrEqual(528)
    expect(g.height).toBeLessThanOrEqual(448)
    expect(g.cell).toBeGreaterThanOrEqual(28)
    expect(g.offs[5] - g.offs[4]).toBe(g.cell + g.thick)
  })
})

const PINNED_5 = '0010011011100010111010101'
