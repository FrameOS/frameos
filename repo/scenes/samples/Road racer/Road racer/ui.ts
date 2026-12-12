// What the games share besides drawing and input: the palette slots of the
// controls and screens, the contrast rule, the cell size, the fixed-step
// clock, the random numbers, the high score table and the title, pause and
// game over screens. A game's own colors use palette indexes 0..223; the kit
// owns 224..255.
import { box, fill, textCenter, textWidth, title } from './gfx'

export const UI_TITLE = 224 // .. 228, a gradient down the title's letters
export const UI_SHADOW = 229
export const UI_ICON_LIT = 230
export const UI_PANEL = 231
export const UI_EDGE = 232
export const UI_BORDER = 233
export const UI_FACE = 234
export const UI_LIT = 235
export const UI_ICON = 236
export const UI_TEXT = 237
export const UI_DIM = 238
export const UI_BLINK = 239 // text that blinks: its color flips, no cell changes
export const UI_DIALOG = 240
export const UI_DIALOG_EDGE = 241
export const UI_ACCENT = 242
export const UI_GOOD = 243 // a new high score

/** A game's colors for the kit's slots, 0xRRGGBB. */
export type Theme = {
  title: number[] // five, top to bottom
  shadow: number
  panel: number
  edge: number
  border: number
  face: number
  lit: number
  icon: number
  iconLit: number
  text: number
  dim: number
  dialog: number
  dialogEdge: number
  accent: number
  good: number
}

const WHITE = 0xffffff
const BLACK = 0x000000

/** The kit's slots of `pal`, in the theme's colors or in black and white. */
export function uiColors(pal: Uint32Array, t: Theme, hc: boolean) {
  for (let i = 0; i < 5; i++) pal[UI_TITLE + i] = hc ? WHITE : t.title[i]
  pal[UI_SHADOW] = hc ? BLACK : t.shadow
  pal[UI_ICON_LIT] = hc ? BLACK : t.iconLit
  pal[UI_PANEL] = hc ? BLACK : t.panel
  pal[UI_EDGE] = hc ? WHITE : t.edge
  pal[UI_BORDER] = hc ? WHITE : t.border
  pal[UI_FACE] = hc ? BLACK : t.face
  pal[UI_LIT] = hc ? WHITE : t.lit
  pal[UI_ICON] = hc ? WHITE : t.icon
  pal[UI_TEXT] = hc ? WHITE : t.text
  pal[UI_DIM] = hc ? WHITE : t.dim
  pal[UI_BLINK] = hc ? WHITE : t.text
  pal[UI_DIALOG] = hc ? BLACK : t.dialog
  pal[UI_DIALOG_EDGE] = hc ? WHITE : t.dialogEdge
  pal[UI_ACCENT] = hc ? WHITE : t.accent
  pal[UI_GOOD] = hc ? WHITE : t.good
}

/** "Press A" text blinks by its palette entry alone. */
export function blink(pal: Uint32Array, now: number, on: number, off: number) {
  pal[UI_BLINK] = ((now / 450) | 0) & 1 ? off : on
}

// --- settings --------------------------------------------------------------

/** High contrast where the panel shows no color, or when asked. */
export function highContrast(contrast: any, frame: any): boolean {
  const mode = contrast || 'auto'
  return mode === 'high' || (mode === 'auto' && frame.color === false)
}

/** Whether the panel can animate (an LCD, HDMI) rather than e-paper. */
export function fastScreen(frame: any): boolean {
  return frame.fast ?? !frame.paper
}

/** The "Pixel size" setting: a number, or about `across` cells over the
 *  short side for "auto". */
export function cellSize(setting: any, width: number, height: number, across: number): number {
  const asked = Number(setting) | 0
  if (asked >= 1) return Math.min(16, asked)
  return Math.max(2, Math.round(Math.min(width, height) / across))
}

/** One of `allowed`, else the first. */
export function choice(value: any, allowed: string[]): string {
  const s = String(value ?? '')
  return allowed.indexOf(s) >= 0 ? s : allowed[0]
}

// --- the clock ---------------------------------------------------------------

let last = 0
let owed = 0

/**
 * How many fixed steps of `stepMs` to run this frame, from the wall clock, so
 * the game keeps its speed at 12 fps and at 40. At most `cap` (a slow frame
 * slows the game rather than jumping it), none after a long gap (a pause, a
 * sleep).
 */
export function stepsDue(now: number, stepMs: number, cap: number): number {
  let gap = now - last
  last = now
  if (gap < 0 || gap > 400) gap = stepMs
  owed += gap
  let n = (owed / stepMs) | 0
  owed -= n * stepMs
  if (n > cap) {
    n = cap
    owed = 0
  }
  return n
}

/** Start counting from now (a new game, a resume). */
export function clockReset(now: number) {
  last = now
  owed = 0
}

// --- random numbers ----------------------------------------------------------

let seed = 1

export function reseed(s: number) {
  seed = s | 0 || 0x2545f491
}

/** An xorshift32: a 32-bit integer. */
export function rnd(): number {
  seed ^= seed << 13
  seed ^= seed >>> 17
  seed ^= seed << 5
  return seed
}

/** 0 .. n-1. */
export function rint(n: number): number {
  return ((rnd() >>> 0) % n) | 0
}

/** [0, 1). */
export function rfloat(): number {
  return (rnd() >>> 0) / 4294967296
}

// --- high scores -------------------------------------------------------------

/** The top five from the private `highScores` field (a JSON list of numbers). */
export function readScores(raw: any): number[] {
  let list = raw
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list)
    } catch (e) {
      list = null
    }
  }
  const out: number[] = []
  if (Array.isArray(list)) for (const n of list) if (typeof n === 'number' && n > 0) out.push(n | 0)
  out.sort((a, b) => b - a)
  return out.slice(0, 5)
}

/** Puts `score` in the table: its place (0 = best), or -1 when it is not in
 *  the top five. Saves the table when it changed. */
export function addScore(list: number[], score: number): number {
  if (score <= 0) return -1
  let at = 0
  while (at < list.length && list[at] >= score) at++
  if (at >= 5) return -1
  list.splice(at, 0, score | 0)
  if (list.length > 5) list.length = 5
  frameos.setState('highScores', list.slice())
  return at
}

// --- screens -----------------------------------------------------------------

/** A dialog box: a border and a face. */
export function dialog(x: number, y: number, w: number, h: number) {
  fill(x, y, w, h, UI_DIALOG_EDGE)
  fill(x + 1, y + 1, w - 2, h - 2, UI_DIALOG)
}

/** The scale of the font that fits `chars` letters across `width` cells, at
 *  most `max`. */
export function fitScale(chars: number, width: number, max: number): number {
  return Math.max(1, Math.min(max, Math.floor(width / (chars * 4))))
}

/** The high score table, centred on `cx` from `y`: answers the rows it took. */
export function drawScores(list: number[], cx: number, y: number, scale: number, highlight = -1, label = 'HIGH SCORES'): number {
  textCenter(label, cx, y, scale, UI_ACCENT)
  if (!list.length) {
    textCenter('NONE YET', cx, y + 7 * scale, scale, UI_DIM)
    return 12 * scale
  }
  for (let i = 0; i < list.length; i++) {
    const line = String(i + 1) + '. ' + pad(list[i], 7)
    textCenter(line, cx, y + (7 + i * 7) * scale, scale, i === highlight ? UI_GOOD : UI_TEXT)
  }
  return (7 + list.length * 7) * scale
}

function pad(n: number, width: number): string {
  let s = String(n)
  while (s.length < width) s = ' ' + s
  return s
}

// The pause dialog's two buttons, for tapping: x, y, w, h each.
const choiceBoxes = new Int16Array(8)

/**
 * The pause dialog over the play area (x, y, w, h): PAUSED, and Resume and
 * Quit as big buttons. `hint` is a line of the keys, shown where it fits.
 * Another headline, a line under it and other buttons make it another
 * two-way choice (a rematch or the menu).
 */
export function drawPause(x: number, y: number, w: number, h: number, hint: string, head = 'PAUSED', line = '',
    first = 'RESUME', second = 'QUIT') {
  // Rows it takes at text scale s: 3 + 10 (the title, twice as big) + 4 + 11 + 3 + 11 + 3, 7 for the line
  // and 8 for the hint.
  const extra = line ? 7 : 0
  const s = Math.max(1, Math.min(Math.floor((w - 6) / 34), Math.floor((h - 4) / (45 + extra))))
  const ts = Math.max(1, Math.min(4, 2 * s, Math.floor((w - 8) / (head.length * 4))))
  // The hint keeps four cells clear of the dialog's sides and three of its bottom.
  const withHint = hint && h - 4 >= (45 + extra) * s + 10 && textWidth(hint, 1) <= w - 10
  const dw = Math.min(w - 2, Math.max(34 * s, textWidth(head, ts) + 6 * s, textWidth(line, s) + 6 * s,
    withHint ? textWidth(hint, 1) + 10 : 0))
  const dh = (45 + extra) * s + (withHint ? 10 : 0)
  const dx = x + ((w - dw) >> 1)
  const dy = y + ((h - dh) >> 1)
  dialog(dx, dy, dw, dh)
  const cx = dx + (dw >> 1)
  title(head, cx, dy + 3 * s, ts, UI_TITLE, UI_SHADOW)
  const bw = dw - 6 * s
  const bh = 11 * s
  const bx = dx + 3 * s
  let by = dy + 3 * s + 5 * ts + 4 * s
  if (line) {
    textCenter(line, cx, by - s, s, UI_TEXT)
    by += 7 * s
  }
  for (let i = 0; i < 2; i++) {
    box(bx, by, bw, bh, UI_FACE, UI_BORDER, UI_DIALOG)
    textCenter(i === 0 ? first : second, cx, by + 3 * s, s, UI_ICON)
    choiceBoxes[i * 4] = bx
    choiceBoxes[i * 4 + 1] = by
    choiceBoxes[i * 4 + 2] = bw
    choiceBoxes[i * 4 + 3] = bh
    by += bh + 3 * s
  }
  if (withHint) textCenter(hint, cx, dy + dh - 9, 1, UI_DIM)
}

/** Which of the pause dialog's buttons a tap at cell (cx, cy) is on: 1 Resume, 2 Quit, 0 neither. */
export function pauseChoice(cx: number, cy: number): number {
  for (let i = 0; i < 2; i++) {
    const at = i * 4
    if (cx >= choiceBoxes[at] && cy >= choiceBoxes[at + 1] && cx < choiceBoxes[at] + choiceBoxes[at + 2] &&
        cy < choiceBoxes[at + 1] + choiceBoxes[at + 3]) return i + 1
  }
  return 0
}

/**
 * Game over in a dialog over (x, y, w, h): the headline, a line or two about
 * the game, a new high score's place, as much of the table as fits, and
 * "tap" once `ready`.
 */
export function drawGameOver(x: number, y: number, w: number, h: number, head: string, lines: string[],
    rank: number, list: number[], ready: boolean, prompt = 'TAP OR PRESS A') {
  let widest = 15
  for (const line of lines) if (line.length > widest) widest = line.length
  const s = Math.max(1, Math.min(Math.floor((w - 6) / (widest * 4 + 4)), Math.floor((h - 4) / 60)))
  const big = Math.max(1, Math.min(2 * s, Math.floor((w - 8) / (head.length * 4))))
  // Rows: padding, the headline, the lines, the high score line, "tap".
  let need = 3 * s + 5 * big + 4 * s + lines.length * 7 * s + (rank >= 0 ? 7 * s : 0) + 9 * s
  const room = h - 4 - need - 7 * s
  const shown = Math.max(0, Math.min(list.length, Math.floor(room / (7 * s))))
  if (shown) need += (7 + shown * 7) * s + 2 * s
  const dw = Math.min(w - 2, Math.max(textWidth(head, big) + 8 * s, (widest * 4 + 4) * s))
  const dh = Math.min(h - 2, need)
  const dx = x + ((w - dw) >> 1)
  const dy = y + ((h - dh) >> 1)
  dialog(dx, dy, dw, dh)
  const cx = dx + (dw >> 1)
  title(head, cx, dy + 3 * s, big, UI_TITLE, UI_SHADOW)
  let ty = dy + 3 * s + 5 * big + 4 * s
  for (const line of lines) {
    textCenter(line, cx, ty, s, UI_TEXT)
    ty += 7 * s
  }
  if (rank >= 0) {
    textCenter(rank === 0 ? 'NEW HIGH SCORE!' : 'A HIGH SCORE!', cx, ty, s, UI_GOOD)
    ty += 7 * s
  }
  if (shown) {
    ty += 2 * s
    drawScores(list.slice(0, shown), cx, ty, s, rank)
  }
  if (ready) textCenter(prompt, cx, dy + dh - 8 * s, s, UI_BLINK)
}

/** The cell size for the e-paper card (drawSlowCard): finer than the
 *  game's where its longest line (32 letters) would not fit across. */
export function cardCell(size: number, width: number): number {
  return Math.max(1, Math.min(size, Math.floor(width / 132)))
}

/** `line` broken at its spaces into lines of at most `chars` letters. */
function wrap(line: string, chars: number): string[] {
  if (line.length <= chars) return [line]
  const out: string[] = []
  let now = ''
  for (const word of line.split(' ')) {
    if (now && now.length + 1 + word.length > chars) {
      out.push(now)
      now = word
    } else now = now ? now + ' ' + word : word
  }
  out.push(now)
  return out
}

/** For a screen that cannot animate (e-paper): what the game is and what it
 *  needs. The lines are broken where a narrow screen needs it, and the type
 *  gets smaller until it all fits a short one. */
export function drawSlowCard(cols: number, rows: number, name: string, about: string[], list: number[] | null) {
  fill(0, 0, cols, rows, UI_PANEL)
  let widest = 1
  for (const line of about) widest = Math.max(widest, line.length)
  const most = fitScale(name.length + 2, cols - 4, 6)
  const scoreRows = list ? 5 + Math.max(1, list.length) * 7 : 0 // the table's, at scale 1
  const linesAt = (small: number): string[] => {
    const chars = Math.max(1, Math.floor((cols - 4 + small) / (4 * small)))
    const out: string[] = []
    for (const line of about) for (const part of wrap(line, chars)) out.push(part)
    return out
  }
  const tallAt = (scale: number, small: number, lines: string[], scores: boolean) =>
    8 * scale + (lines.length * 7 + (scores ? 4 + scoreRows : 0)) * small
  // The biggest text that fits, the name two to four times its size, the
  // high scores left out only when nothing else does.
  let scale = 1
  let small = 1
  let lines = linesAt(1)
  let shown: number[] | null = null
  let found = false
  for (const scores of list ? [true, false] : [false]) {
    for (let s = Math.max(1, Math.min(3, Math.floor((cols - 4) / (widest * 4 - 1)))); s >= 1 && !found; s--) {
      const text = linesAt(s)
      for (let t = Math.min(most, 4 * s); t >= (s === 1 ? 1 : Math.min(most, 2 * s)); t--) {
        if (tallAt(t, s, text, scores) <= rows - 4) {
          scale = t
          small = s
          lines = text
          shown = scores ? list : null
          found = true
          break
        }
      }
    }
    if (found) break
  }
  // Everything in the middle of the screen.
  let y = Math.max(2, (rows - tallAt(scale, small, lines, !!shown)) >> 1)
  title(name, cols >> 1, y, scale, UI_TITLE, UI_SHADOW)
  y += 8 * scale
  for (const line of lines) {
    textCenter(line, cols >> 1, y, small, UI_TEXT)
    y += 7 * small
  }
  y += 4 * small
  if (shown) drawScores(shown, cols >> 1, y, small)
}
