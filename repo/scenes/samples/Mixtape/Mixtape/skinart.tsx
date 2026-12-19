// Mixtape's own look: every sheet of a classic skin, drawn by the scene in
// the format's places, so a .wsz can replace any of it. Nothing here comes
// from another skin: the font, the digits, the buttons and the colors are
// ours (a tape deck's dark body, an amber display, teal stripes), and on
// black-and-white e-paper the same drawing in black on white.
import { ATLAS_H, ATLAS_W, FONT, SHEETS } from './sprites'

export type Palette = {
  face: string
  hi: string
  lo: string
  deep: string
  lcd: string
  ink: string
  ghost: string
  label: string
  accent: string
  warm: string
  stripe: string
  stripeOff: string
  btn: string
  btnDown: string
  glyph: string
  led: string
  ledOff: string
  vis: string[]
  pl: { normal: string; current: string; normalbg: string; selectedbg: string }
}

export const DARK: Palette = {
  face: '#363c46',
  hi: '#5d6673',
  lo: '#1d2127',
  deep: '#0c0e11',
  lcd: '#120f0a',
  ink: '#ffb547',
  ghost: '#33260f',
  label: '#a9b1bd',
  accent: '#2bb3a3',
  warm: '#ff7a3d',
  stripe: '#2bb3a3',
  stripeOff: '#4a525e',
  btn: '#464d58',
  btnDown: '#2b3038',
  glyph: '#e8ebef',
  led: '#ffb547',
  ledOff: '#23272e',
  // The visualizer's 24 colors as viscolor.txt orders them: background,
  // dots, the bars from top to bottom, the scope's five, the peak.
  vis: [
    '#120f0a', '#2a2216',
    '#ff5a3d', '#ff6a3c', '#ff7a3b', '#ff8a3a', '#ff9a39', '#ffaa38', '#ffba37', '#f3c23a',
    '#d9c246', '#bfc152', '#a5c05e', '#8bbf6a', '#71bd76', '#57bb82', '#3db88e', '#2bb3a3',
    '#ffe2b0', '#ffc977', '#ffb547', '#e09530', '#b8741f',
    '#ffffff',
  ],
  pl: { normal: '#e0a040', current: '#ffffff', normalbg: '#120f0a', selectedbg: '#3a4552' },
}

// Black on white, for a panel of two inks: every shape that the dark look
// tells apart by a shade is told apart by an outline or a fill.
export const PAPER: Palette = {
  face: '#ffffff',
  hi: '#ffffff',
  lo: '#000000',
  deep: '#000000',
  lcd: '#ffffff',
  ink: '#000000',
  ghost: '#ffffff',
  label: '#000000',
  accent: '#000000',
  warm: '#000000',
  stripe: '#000000',
  stripeOff: '#ffffff',
  btn: '#ffffff',
  btnDown: '#000000',
  glyph: '#000000',
  led: '#000000',
  ledOff: '#ffffff',
  vis: [
    '#ffffff', '#ffffff',
    '#000000', '#000000', '#000000', '#000000', '#000000', '#000000', '#000000', '#000000',
    '#000000', '#000000', '#000000', '#000000', '#000000', '#000000', '#000000', '#000000',
    '#000000', '#000000', '#000000', '#000000', '#000000',
    '#000000',
  ],
  pl: { normal: '#000000', current: '#000000', normalbg: '#ffffff', selectedbg: '#c8c8c8' },
}

// Our 4 x 5 letters in 5 x 6 cells, '#' lit.
const BITS: Record<string, string> = {
  A: '.##.|#..#|####|#..#|#..#', B: '###.|#..#|###.|#..#|###.', C: '.###|#...|#...|#...|.###',
  D: '###.|#..#|#..#|#..#|###.', E: '####|#...|###.|#...|####', F: '####|#...|###.|#...|#...',
  G: '.###|#...|#.##|#..#|.###', H: '#..#|#..#|####|#..#|#..#', I: '###.|.#..|.#..|.#..|###.',
  J: '..##|...#|...#|#..#|.##.', K: '#..#|#.#.|##..|#.#.|#..#', L: '#...|#...|#...|#...|####',
  M: '#..#|####|####|#..#|#..#', N: '#..#|##.#|#.##|#..#|#..#', O: '.##.|#..#|#..#|#..#|.##.',
  P: '###.|#..#|###.|#...|#...', Q: '.##.|#..#|#..#|#.#.|.#.#', R: '###.|#..#|###.|#.#.|#..#',
  S: '.###|#...|.##.|...#|###.', T: '###.|.#..|.#..|.#..|.#..', U: '#..#|#..#|#..#|#..#|.##.',
  V: '#..#|#..#|#..#|.##.|.##.', W: '#..#|#..#|####|####|#..#', X: '#..#|#..#|.##.|#..#|#..#',
  Y: '#.#.|#.#.|.#..|.#..|.#..', Z: '####|...#|.##.|#...|####',
  '0': '.##.|#.##|##.#|#..#|.##.', '1': '.#..|##..|.#..|.#..|###.', '2': '###.|...#|.##.|#...|####',
  '3': '###.|...#|.##.|...#|###.', '4': '#..#|#..#|####|...#|...#', '5': '####|#...|###.|...#|###.',
  '6': '.##.|#...|###.|#..#|.##.', '7': '####|...#|..#.|.#..|.#..', '8': '.##.|#..#|.##.|#..#|.##.',
  '9': '.##.|#..#|.###|...#|.##.',
  '"': '#.#.|#.#.|....|....|....', '@': '.##.|#.##|#.##|#...|.###', '\u2026': '....|....|....|....|#.#.',
  '.': '....|....|....|....|.#..', ':': '....|.#..|....|.#..|....', '(': '..#.|.#..|.#..|.#..|..#.',
  ')': '.#..|..#.|..#.|..#.|.#..', '-': '....|....|###.|....|....', "'": '.#..|.#..|....|....|....',
  '!': '.#..|.#..|.#..|....|.#..', _: '....|....|....|....|####', '+': '....|.#..|###.|.#..|....',
  '\\': '#...|#...|.#..|..#.|..#.', '/': '..#.|..#.|.#..|#...|#...', '[': '.##.|.#..|.#..|.#..|.##.',
  ']': '.##.|..#.|..#.|..#.|.##.', '^': '.#..|#.#.|....|....|....', '&': '.#..|#.#.|.#..|#.#.|.#.#',
  '%': '#..#|...#|..#.|.#..|#..#', ',': '....|....|....|.#..|#...', '=': '....|###.|....|###.|....',
  $: '.###|##..|.##.|..##|###.', '#': '.#.#|####|.#.#|####|.#.#', '\u00c5': '.##.|.##.|#..#|####|#..#',
  '\u00d6': '#..#|.##.|#..#|#..#|.##.', '\u00c4': '#..#|.##.|#..#|####|#..#', '?': '###.|...#|.##.|....|.#..',
  '*': '....|#.#.|.#..|#.#.|....',
}

export function glyphBits(ch: string): string[] {
  const b = BITS[ch.toUpperCase()] ?? BITS[ch]
  return b ? b.split('|') : []
}

// Seven segments in a 9 x 13 cell: the bars two pixels thick, the upright
// ones five long, so a 1 is a line and not a colon.
const SEGMENTS: Record<string, [number, number, number, number]> = {
  a: [3, 0, 4, 2], f: [1, 1, 2, 5], b: [7, 1, 2, 5], g: [3, 5, 4, 2], e: [1, 7, 2, 5], c: [7, 7, 2, 5], d: [3, 11, 4, 2],
}
export const DIGIT_SEGMENTS = ['abcdef', 'bc', 'abged', 'abgcd', 'fgbc', 'afgcd', 'afgedc', 'abc', 'abcdefg', 'abcdfg']

// The drawing: rectangles by color, as few paths as keep the order they were
// drawn in. A rectangle joins the last path of its color unless a path drawn
// since then reaches over it, so what is drawn later stays on top.
type Layer = { c: string; d: string[]; x0: number; y0: number; x1: number; y1: number }
export class Art {
  layers: Layer[] = []
  ox = 0
  oy = 0
  at(sheet: string) {
    const s = SHEETS[sheet]
    this.ox = s.slot[0]
    this.oy = s.slot[1]
    return this
  }
  r(x: number, y: number, w: number, h: number, c: string) {
    if (w <= 0 || h <= 0 || !c) return
    const ax = x + this.ox
    const ay = y + this.oy
    let into: Layer | null = null
    for (let i = this.layers.length - 1; i >= 0; i--) {
      const l = this.layers[i]
      if (l.c === c) {
        into = l
        break
      }
      if (l.x0 < ax + w && ax < l.x1 && l.y0 < ay + h && ay < l.y1) break
    }
    if (!into) {
      into = { c, d: [], x0: ax, y0: ay, x1: ax + w, y1: ay + h }
      this.layers.push(into)
    }
    into.d.push(`M${ax} ${ay}h${w}v${h}h${-w}z`)
    into.x0 = Math.min(into.x0, ax)
    into.y0 = Math.min(into.y0, ay)
    into.x1 = Math.max(into.x1, ax + w)
    into.y1 = Math.max(into.y1, ay + h)
  }
  // A raised box: light top and left, dark bottom and right.
  raised(x: number, y: number, w: number, h: number, face: string, hi: string, lo: string) {
    this.r(x, y, w, h, face)
    this.r(x, y, w, 1, hi)
    this.r(x, y, 1, h, hi)
    this.r(x, y + h - 1, w, 1, lo)
    this.r(x + w - 1, y, 1, h, lo)
  }
  sunk(x: number, y: number, w: number, h: number, face: string, hi: string, lo: string) {
    this.raised(x, y, w, h, face, lo, hi)
  }
  bits(rows: string[], x: number, y: number, c: string) {
    rows.forEach((row, j) => {
      let i = 0
      while (i < row.length) {
        if (row[i] !== '#') {
          i++
          continue
        }
        let k = i
        while (k < row.length && row[k] === '#') k++
        this.r(x + i, y + j, k - i, 1, c)
        i = k
      }
    })
  }
  text(s: string, x: number, y: number, c: string) {
    for (let i = 0; i < s.length; i++) this.bits(glyphBits(s[i]), x + i * 5, y, c)
  }
  paths() {
    return this.layers.map((l) => ({ d: l.d.join(''), fill: l.c }))
  }
}

const textWidth = (s: string) => s.length * 5 - 1

// The glyphs of the transport buttons.
const G = {
  prev: ['#..#..#', '#.##.##', '#######', '#.##.##', '#..#..#'],
  play: ['#...', '##..', '###.', '####', '###.', '##..', '#...'],
  pause: ['##.##', '##.##', '##.##', '##.##', '##.##', '##.##', '##.##'],
  stop: ['######', '######', '######', '######', '######', '######'],
  next: ['#..#..#', '##.##.#', '#######', '##.##.#', '#..#..#'],
  eject: ['...#...', '..###..', '.#####.', '#######', '.......', '#######'],
  close: ['#...#', '.#.#.', '..#..', '.#.#.', '#...#'],
  minimize: ['.....', '.....', '.....', '.....', '#####'],
  shade: ['#####', '.....', '.....', '.....', '.....'],
  options: ['.###.', '#...#', '#.#.#', '#...#', '.###.'],
  tiny: {
    prev: ['#.#', '###', '#.#'],
    play: ['#..', '##.', '###', '##.', '#..'],
    pause: ['#.#', '#.#', '#.#'],
    stop: ['###', '###', '###'],
    next: ['#.#', '###', '#.#'],
    eject: ['.#.', '###', '...', '###'],
  },
}

function centered(art: Art, rows: string[], x: number, y: number, w: number, h: number, c: string, shift = 0) {
  const gw = rows.reduce((m, r) => Math.max(m, r.length), 0)
  art.bits(rows, x + Math.floor((w - gw) / 2) + shift, y + Math.floor((h - rows.length) / 2) + shift, c)
}

function button(art: Art, p: Palette, x: number, y: number, w: number, h: number, glyph: string[], down: boolean) {
  if (down) art.sunk(x, y, w, h, p.btnDown, p.hi, p.lo)
  else art.raised(x, y, w, h, p.btn, p.hi, p.lo)
  art.r(x, y, w, 1, down ? p.deep : p.hi)
  centered(art, glyph, x, y, w, h, down && p.btnDown === '#000000' ? '#ffffff' : p.glyph, down ? 1 : 0)
}

function smallButton(art: Art, p: Palette, x: number, y: number, glyph: string[], down: boolean) {
  if (down) art.sunk(x, y, 9, 9, p.btnDown, p.hi, p.lo)
  else art.raised(x, y, 9, 9, p.btn, p.hi, p.lo)
  centered(art, glyph, x, y, 9, 9, down && p.btnDown === '#000000' ? '#ffffff' : p.glyph, down ? 1 : 0)
}

// A switch with a light: the light lit when on, sunk while pressed.
function toggle(art: Art, p: Palette, x: number, y: number, w: number, h: number, label: string, on: boolean, down: boolean) {
  if (down) art.sunk(x, y, w, h, p.btnDown, p.hi, p.lo)
  else art.raised(x, y, w, h, p.btn, p.hi, p.lo)
  const ly = y + Math.floor((h - 3) / 2)
  art.r(x + 3, ly, 3, 3, on ? p.led : p.ledOff)
  if (p.ledOff === '#ffffff') {
    // Paper: an unlit light is an outline.
    art.r(x + 3, ly, 3, 1, p.lo)
    art.r(x + 3, ly + 2, 3, 1, p.lo)
    art.r(x + 3, ly, 1, 3, p.lo)
    art.r(x + 5, ly, 1, 3, p.lo)
  }
  const ink = down && p.btnDown === '#000000' ? '#ffffff' : on ? p.glyph : p.label
  const tw = textWidth(label)
  art.text(label, x + 7 + Math.max(0, Math.floor((w - 8 - tw) / 2)), y + Math.floor((h - 5) / 2), ink)
}

function titleBar(art: Art, p: Palette, x: number, y: number, w: number, h: number, name: string, on: boolean) {
  art.r(x, y, w, h, p.face)
  art.r(x, y, w, 1, p.hi)
  const stripe = on ? p.stripe : p.stripeOff
  const tw = textWidth(name)
  const tx = x + Math.floor((w - tw) / 2)
  const top = y + Math.floor((h - 5) / 2)
  for (let k = 0; k < 3; k++) {
    const sy = top + k * 2
    art.r(x + 20, sy, tx - x - 26, 1, stripe)
    art.r(tx + tw + 6, sy, x + w - 36 - (tx + tw + 6), 1, stripe)
  }
  art.text(name, tx, top, on ? p.glyph : p.label)
}

function lcdText(art: Art, p: Palette) {
  const s = SHEETS.text
  art.at('text')
  art.r(0, 0, s.w, s.h, p.lcd)
  for (const ch of Object.keys(FONT)) {
    const [row, col] = FONT[ch]
    art.bits(glyphBits(ch), col * 5, row * 6, p.ink)
  }
}

function digits(art: Art, p: Palette) {
  art.at('numbers')
  art.r(0, 0, 108, 13, p.lcd)
  // The blank cell (before the time, where a minus goes) keeps only a
  // ghost of the minus, so no 8 stands before the time.
  const cell = (i: number, lit: string, blank = false) => {
    for (const seg of blank ? 'g' : 'abcdefg') {
      const [x, y, w, h] = SEGMENTS[seg]
      art.r(i * 9 + x, y, w, h, lit.includes(seg) ? p.ink : p.ghost)
    }
  }
  for (let i = 0; i < 10; i++) cell(i, DIGIT_SEGMENTS[i])
  cell(10, '', true)
  cell(11, 'g')
}

function mainSheet(art: Art, p: Palette) {
  art.at('main')
  art.r(0, 0, 275, 116, p.face)
  art.r(0, 0, 275, 1, p.hi)
  art.r(0, 0, 1, 116, p.hi)
  art.r(0, 115, 275, 1, p.deep)
  art.r(274, 0, 1, 116, p.deep)
  titleBar(art, p, 0, 0, 275, 14, 'MIXTAPE', true)
  // The display: the clutter strip, the time, the visualizer.
  art.sunk(8, 20, 98, 46, p.lcd, p.hi, p.deep)
  art.r(72, 29, 2, 2, p.ink)
  art.r(72, 35, 2, 2, p.ink)
  // The song's line, the bitrate and the rate.
  art.sunk(108, 24, 160, 12, p.lcd, p.hi, p.deep)
  art.sunk(108, 40, 21, 10, p.lcd, p.hi, p.deep)
  art.text('KBPS', 131, 42, p.label)
  art.sunk(153, 40, 16, 10, p.lcd, p.hi, p.deep)
  art.text('KHZ', 171, 42, p.label)
  // Under the mono and stereo lights, and around the volume and balance.
  art.sunk(210, 39, 60, 15, p.lcd, p.hi, p.deep)
  art.r(106, 56, 110, 1, p.lo)
  // A groove across, over the transport.
  art.r(10, 84, 255, 1, p.lo)
  art.r(10, 85, 255, 1, p.hi)
  // Our mark: a cassette, two reels and the window between them.
  art.raised(252, 91, 15, 15, p.btn, p.hi, p.lo)
  art.r(254, 94, 11, 8, p.ink === '#000000' ? '#ffffff' : p.lcd)
  art.r(254, 94, 11, 1, p.glyph)
  art.r(254, 101, 11, 1, p.glyph)
  art.r(254, 94, 1, 8, p.glyph)
  art.r(264, 94, 1, 8, p.glyph)
  art.r(256, 96, 2, 2, p.accent)
  art.r(261, 96, 2, 2, p.accent)
  art.r(256, 99, 7, 1, p.glyph)
}

function titleSheet(art: Art, p: Palette) {
  art.at('titlebar')
  art.r(0, 0, 344, 87, p.face)
  smallButton(art, p, 0, 0, G.options, false)
  smallButton(art, p, 0, 9, G.options, true)
  smallButton(art, p, 9, 0, G.minimize, false)
  smallButton(art, p, 9, 9, G.minimize, true)
  smallButton(art, p, 18, 0, G.close, false)
  smallButton(art, p, 18, 9, G.close, true)
  smallButton(art, p, 0, 18, G.shade, false)
  smallButton(art, p, 9, 18, G.shade, true)
  titleBar(art, p, 27, 0, 275, 14, 'MIXTAPE', true)
  titleBar(art, p, 27, 15, 275, 14, 'MIXTAPE', false)
  titleBar(art, p, 27, 29, 275, 14, 'MIXTAPE', true)
  titleBar(art, p, 27, 42, 275, 14, 'MIXTAPE', false)
  // The clutter strip: five small lights in a groove.
  for (const [x, lit] of [[304, true], [312, false]] as [number, boolean][]) {
    art.sunk(x, 0, 8, 43, p.lcd, p.lo, p.hi)
    for (let k = 0; k < 5; k++) art.r(x + 3, 4 + k * 8, 2, 3, lit ? p.ghost : p.lo)
  }
}

function buttonsSheet(art: Art, p: Palette) {
  art.at('cbuttons')
  const row: [string[], number, number][] = [[G.prev, 0, 23], [G.play, 23, 23], [G.pause, 46, 23], [G.stop, 69, 23], [G.next, 92, 22]]
  for (const [glyph, x, w] of row) {
    button(art, p, x, 0, w, 18, glyph, false)
    button(art, p, x, 18, w, 18, glyph, true)
  }
  button(art, p, 114, 0, 22, 16, G.eject, false)
  button(art, p, 114, 16, 22, 16, G.eject, true)
}

function lightsSheets(art: Art, p: Palette) {
  art.at('monoster')
  art.r(0, 0, 58, 24, p.lcd)
  art.text('STEREO', 0, 3, p.ink)
  art.text('STEREO', 0, 15, p.ghost === '#ffffff' ? '#d0d0d0' : p.ghost)
  art.text('MONO', 33, 3, p.ink)
  art.text('MONO', 33, 15, p.ghost === '#ffffff' ? '#d0d0d0' : p.ghost)
  art.at('playpaus')
  art.r(0, 0, 42, 9, p.lcd)
  art.bits(['#...', '##..', '###.', '####', '###.', '##..', '#...'], 3, 1, p.ink)
  art.bits(['##.##', '##.##', '##.##', '##.##', '##.##'], 11, 2, p.ink)
  art.bits(['#####', '#####', '#####', '#####', '#####'], 20, 2, p.ink)
  art.r(37, 2, 1, 5, p.ghost)
  art.r(40, 2, 1, 5, p.warm)
}

function shufRepSheet(art: Art, p: Palette) {
  art.at('shufrep')
  art.r(0, 0, 92, 85, p.face)
  for (const [y, on, down] of [[0, false, false], [15, false, true], [30, true, false], [45, true, true]] as [number, boolean, boolean][]) {
    toggle(art, p, 0, y, 28, 15, 'REP', on, down)
    toggle(art, p, 28, y, 47, 15, 'SHUFFLE', on, down)
  }
  for (const [x, label] of [[0, 'EQ'], [23, 'PL']] as [number, string][]) {
    toggle(art, p, x, 61, 23, 12, label, false, false)
    toggle(art, p, x, 73, 23, 12, label, true, false)
    toggle(art, p, x + 46, 61, 23, 12, label, false, true)
    toggle(art, p, x + 46, 73, 23, 12, label, true, true)
  }
}

const mix = (a: string, b: string, t: number) => {
  const pa = [1, 3, 5].map((i) => parseInt(a.slice(i, i + 2), 16))
  const pb = [1, 3, 5].map((i) => parseInt(b.slice(i, i + 2), 16))
  return '#' + pa.map((v, i) => Math.round(v + (pb[i] - v) * t).toString(16).padStart(2, '0')).join('')
}

function sliderSheets(art: Art, p: Palette) {
  art.at('volume')
  art.r(0, 0, 68, 433, p.face)
  for (let i = 0; i < 28; i++) {
    const y = i * 15
    art.sunk(0, y + 3, 68, 7, p.lcd, p.lo, p.hi)
    art.r(1, y + 4, Math.round((i / 27) * 66), 5, mix(p.accent, p.warm, i / 27))
  }
  art.raised(15, 422, 14, 11, p.btn, p.hi, p.lo)
  art.r(21, 425, 2, 5, p.glyph)
  art.raised(0, 422, 14, 11, p.btnDown, p.hi, p.lo)
  art.r(6, 425, 2, 5, p.accent)
  art.at('balance')
  art.r(0, 0, 68, 433, p.face)
  for (let i = 0; i < 28; i++) {
    const y = i * 15
    art.sunk(9, y + 3, 38, 7, p.lcd, p.lo, p.hi)
    const half = Math.round((i / 27) * 18)
    art.r(28 - half, y + 4, half * 2, 5, mix(p.accent, p.warm, i / 27))
    art.r(27, y + 4, 2, 5, p.glyph)
  }
  art.raised(15, 422, 14, 11, p.btn, p.hi, p.lo)
  art.r(21, 425, 2, 5, p.glyph)
  art.raised(0, 422, 14, 11, p.btnDown, p.hi, p.lo)
  art.r(6, 425, 2, 5, p.accent)
  art.at('posbar')
  art.r(0, 0, 307, 10, p.face)
  art.sunk(0, 3, 248, 4, p.lcd, p.lo, p.hi)
  for (const [x, c] of [[248, p.btn], [278, p.btnDown]] as [number, string][]) {
    art.raised(x, 0, 29, 10, c, p.hi, p.lo)
    for (let k = 0; k < 3; k++) art.r(x + 11 + k * 3, 3, 1, 4, c === p.btnDown ? p.accent : p.glyph)
  }
}

function eqSheet(art: Art, p: Palette) {
  art.at('eqmain')
  art.r(0, 0, 275, 315, p.face)
  art.r(0, 0, 275, 1, p.hi)
  art.r(0, 0, 1, 116, p.hi)
  art.r(0, 115, 275, 1, p.deep)
  art.r(274, 0, 1, 116, p.deep)
  titleBar(art, p, 0, 0, 275, 14, 'EQUALIZER', true)
  art.sunk(85, 16, 115, 21, p.lcd, p.hi, p.deep)
  art.text('+12', 54, 38, p.label)
  art.text('+0', 59, 67, p.label)
  art.text('-12', 54, 95, p.label)
  art.text('PRE', 21, 103, p.label)
  const labels = ['60', '170', '310', '600', '1K', '3K', '6K', '12K', '14K', '16K']
  const xs = [78, 96, 114, 132, 150, 168, 186, 204, 222, 240]
  labels.forEach((l, i) => art.text(l, xs[i] + 7 - Math.floor(textWidth(l) / 2), 103, p.label))
  art.r(76, 69, 180, 1, p.lo)
  titleBar(art, p, 0, 134, 275, 14, 'EQUALIZER', true)
  titleBar(art, p, 0, 149, 275, 14, 'EQUALIZER', false)
  smallButton(art, p, 0, 116, G.close, false)
  smallButton(art, p, 0, 125, G.close, true)
  toggle(art, p, 10, 119, 26, 12, 'ON', false, false)
  toggle(art, p, 128, 119, 26, 12, 'ON', false, true)
  toggle(art, p, 69, 119, 26, 12, 'ON', true, false)
  toggle(art, p, 187, 119, 26, 12, 'ON', true, true)
  toggle(art, p, 36, 119, 32, 12, 'AUTO', false, false)
  toggle(art, p, 154, 119, 32, 12, 'AUTO', false, true)
  toggle(art, p, 95, 119, 32, 12, 'AUTO', true, false)
  toggle(art, p, 213, 119, 32, 12, 'AUTO', true, true)
  // 28 slider backgrounds, the light from the middle to where the knob is.
  for (let k = 0; k < 28; k++) {
    const x = 13 + (k % 14) * 15
    const y = 164 + Math.floor(k / 14) * 65
    art.r(x, y, 14, 63, p.face)
    art.sunk(x + 5, y, 4, 63, p.lcd, p.lo, p.hi)
    const level = Math.round((1 - k / 27) * 51) + 5
    const top = Math.min(level, 31)
    const bottom = Math.max(level, 31)
    art.r(x + 6, y + top, 2, bottom - top + 1, mix(p.accent, p.warm, Math.abs(k - 13.5) / 13.5))
    art.r(x + 3, y + 31, 8, 1, p.lo)
  }
  art.raised(0, 164, 11, 11, p.btn, p.hi, p.lo)
  art.r(2, 169, 7, 1, p.glyph)
  art.raised(0, 176, 11, 11, p.btnDown, p.hi, p.lo)
  art.r(2, 181, 7, 1, p.accent)
  art.raised(224, 164, 44, 12, p.btn, p.hi, p.lo)
  art.text('PRESETS', 229, 167, p.glyph)
  art.sunk(224, 176, 44, 12, p.btnDown, p.hi, p.lo)
  art.text('PRESETS', 230, 180, p.btnDown === '#000000' ? '#ffffff' : p.glyph)
  // The curve's ground, its colors (top to bottom) and the preamp's line.
  art.r(0, 294, 113, 19, p.lcd)
  art.r(0, 303, 113, 1, p.ghost === '#ffffff' ? '#d0d0d0' : p.ghost)
  for (let r = 0; r < 19; r++) art.r(115, 294 + r, 1, 1, mix(p.warm, p.accent, r / 18))
  art.r(0, 314, 113, 1, p.ghost === '#ffffff' ? '#808080' : p.label)
}

function playlistSheet(art: Art, p: Palette) {
  art.at('pledit')
  art.r(0, 0, 280, 186, p.face)
  for (const [y, on] of [[0, true], [21, false]] as [number, boolean][]) {
    const stripe = on ? p.stripe : p.stripeOff
    for (const [x, w] of [[0, 25], [127, 25], [153, 25]] as [number, number][]) {
      art.r(x, y, w, 20, p.face)
      art.r(x, y, w, 1, p.hi)
      for (let k = 0; k < 3; k++) art.r(x, y + 7 + k * 2, w, 1, stripe)
    }
    art.r(0, y, 1, 20, p.hi)
    art.r(5, y + 6, 20, 7, p.face)
    titleBar(art, p, 26, y, 100, 20, 'PLAYLIST', on)
    art.r(26 + 0, y + 6, 18, 7, p.face)
    art.r(26 + 82, y + 6, 18, 7, p.face)
    // The top-right corner holds the close button.
    art.r(153 + 10, y + 1, 15, 18, p.face)
    smallButton(art, p, 153 + 14, y + 3, G.close, false)
  }
  smallButton(art, p, 52, 42, G.close, true)
  // The sides: a plain edge on the left, the scroll groove on the right.
  art.r(0, 42, 12, 29, p.face)
  art.r(0, 42, 1, 29, p.hi)
  art.r(11, 42, 1, 29, p.deep)
  art.r(31, 42, 20, 29, p.face)
  art.r(31, 42, 1, 29, p.deep)
  art.r(50, 42, 1, 29, p.deep)
  art.sunk(36, 42, 8, 29, p.lcd, p.lo, p.hi)
  for (const [x, c] of [[52, p.btn], [61, p.btnDown]] as [number, string][]) {
    art.raised(x, 53, 8, 18, c, p.hi, p.lo)
    for (let k = 0; k < 3; k++) art.r(x + 2, 58 + k * 3, 4, 1, c === p.btnDown ? p.accent : p.glyph)
  }
  // The bottom: menus on the left, the running time and a small transport on
  // the right, a tile between, and the small visualizer's ground.
  art.r(179, 0, 25, 38, p.face)
  art.r(179, 37, 25, 1, p.deep)
  art.r(0, 72, 125, 38, p.face)
  art.r(0, 72, 1, 38, p.hi)
  art.r(0, 109, 125, 1, p.deep)
  const menus: [number, string][] = [[14, 'ADD'], [43, 'REM'], [72, 'SEL'], [101, 'MISC']]
  for (const [x, label] of menus) {
    art.raised(x, 72 + 8, 22, 18, p.btn, p.hi, p.lo)
    art.text(label, x + Math.floor((22 - textWidth(label)) / 2), 72 + 14, p.glyph)
  }
  art.r(126, 72, 150, 38, p.face)
  art.r(126, 109, 150, 1, p.deep)
  art.r(275, 72, 1, 38, p.deep)
  art.sunk(126 + 5, 72 + 8, 94, 10, p.lcd, p.lo, p.hi)
  const tiny: [string[], number][] = [[G.tiny.prev, 3], [G.tiny.play, 11], [G.tiny.pause, 19], [G.tiny.stop, 27], [G.tiny.next, 35], [G.tiny.eject, 43]]
  for (const [glyph, x] of tiny) {
    art.raised(126 + x, 72 + 22, 8, 9, p.btn, p.hi, p.lo)
    centered(art, glyph, 126 + x, 72 + 22, 8, 9, p.glyph)
  }
  art.sunk(126 + 64, 72 + 21, 28, 10, p.lcd, p.lo, p.hi)
  art.raised(126 + 106, 72 + 8, 22, 18, p.btn, p.hi, p.lo)
  art.text('LIST', 126 + 108, 72 + 14, p.glyph)
  for (let k = 0; k < 3; k++) art.r(126 + 140 + k * 3, 72 + 34 - k * 3, 1 + k * 3, 1, p.lo)
  art.r(205, 0, 75, 38, p.face)
  art.sunk(205 + 3, 4, 69, 30, p.lcd, p.lo, p.hi)
}

// Every sheet of Mixtape's own skin, as one SVG to draw into the atlas.
export function defaultSkinSvg(p: Palette) {
  const art = new Art()
  art.at('main')
  mainSheet(art, p)
  titleSheet(art, p)
  buttonsSheet(art, p)
  lightsSheets(art, p)
  shufRepSheet(art, p)
  sliderSheets(art, p)
  eqSheet(art, p)
  playlistSheet(art, p)
  lcdText(art, p)
  digits(art, p)
  const view = '0 0 ' + ATLAS_W + ' ' + ATLAS_H
  return (
    <svg viewBox={view} width={ATLAS_W} height={ATLAS_H}>
      {art.paths().map((path) => <path d={path.d} fill={path.fill} />)}
    </svg>
  )
}

// The visualizer's ground and colors, made from viscolor's 24 into the
// atlas: the ground with its dots, a column of the bars' rows, the scope's
// five and the peak.
export function visSvg(colors: string[], at: { bg: [number, number]; bars: [number, number]; scope: [number, number]; peak: [number, number] }) {
  const art = new Art()
  art.r(at.bg[0], at.bg[1], 76, 16, colors[0])
  for (let y = 1; y < 16; y += 2) for (let x = 0; x < 76; x += 2) art.r(at.bg[0] + x, at.bg[1] + y, 1, 1, colors[1])
  for (let r = 0; r < 16; r++) art.r(at.bars[0], at.bars[1] + r, 1, 1, colors[2 + r])
  for (let k = 0; k < 5; k++) art.r(at.scope[0], at.scope[1] + k, 1, 1, colors[18 + k])
  art.r(at.peak[0], at.peak[1], 1, 1, colors[23])
  const view = '0 0 ' + ATLAS_W + ' ' + ATLAS_H
  return (
    <svg viewBox={view} width={ATLAS_W} height={ATLAS_H}>
      {art.paths().map((path) => <path d={path.d} fill={path.fill} />)}
    </svg>
  )
}
