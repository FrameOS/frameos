// The levels: twelve bricks a row, "/" between rows. a-f are bricks of one
// hit in six colors, "2" silver (two hits), "3" gold (three), "#" steel
// (never breaks), "." nothing. After the eighth, levels are made from the
// level's number: the same level every time.
import { rand, setSeed } from './core'

export const LEVELS = [
  '............|aaaaaaaaaaaa|bbbbbbbbbbbb|cccccccccccc|dddddddddddd|eeeeeeeeeeee',
  '.....ff.....|....eeee....|...dddddd...|..cccccccc..|.bbbbbbbbbb.|aaaaaaaaaaaa',
  'a.b.c.d.e.f.|.2.2.2.2.2.2|f.e.d.c.b.a.|.2.2.2.2.2.2|a.b.c.d.e.f.',
  '#..........#|#.33333333.#|#.2aaaaaa2.#|#.2bbbbbb2.#|#.2cccccc2.#|#..........#|####....####',
  '.....33.....|....2ee2....|...2dddd2...|..2cccccc2..|...2bbbb2...|....2aa2....|.....##.....',
  'aaaa....aaaa|bbbb....bbbb|..cccccccc..|..dddddddd..|ee..eeee..ee|ff..ffff..ff|#..#....#..#',
  '...2....2...|...e.ee.e...|..eeeeeeee..|.ee3eeee3ee.|.eeeeeeeeee.|.e.e....e.e.|.e........e.',
  '333333333333|2..2..2..2..|.#..#..#..#.|aaaaaaaaaaaa|bbbbbbbbbbbb|cccccccccccc|dddddddddddd',
]

/** The rows of level n (from 1). */
export function levelRows(n: number): string[] {
  if (n <= LEVELS.length) return LEVELS[n - 1].split('|')
  // A mirrored pattern, harder as the levels go up.
  setSeed(n * 2654435761)
  const rows: string[] = []
  const count = 5 + Math.min(4, (n - LEVELS.length) >> 1)
  const colors = 'abcdef'
  let breakable = 0
  for (let r = 0; r < count; r++) {
    let half = ''
    const color = colors[(r + n) % 6]
    for (let c = 0; c < 6; c++) {
      const roll = rand(100)
      let ch = '.'
      if (roll < 62) ch = color
      else if (roll < 72 + Math.min(10, n - 8)) ch = '2'
      else if (roll < 78 + Math.min(10, n - 8)) ch = '3'
      else if (roll < 82 && r > 0) ch = '#'
      if (ch !== '.' && ch !== '#') breakable++
      half += ch
    }
    rows.push(half + half.split('').reverse().join(''))
  }
  if (!breakable) rows[0] = 'aaaaaaaaaaaa'
  return rows
}
