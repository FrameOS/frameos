// The menus and the cards between races, drawn into the cells over a
// striped backdrop. Each screen says where its buttons are (hits), so a tap
// picks what it is on; the keys walk the same list.
import { CHALLENGES, CLASSES, CUPS, DRIVERS, TRACKS, challengeGoal } from './data'
import type { Challenge } from './data'
import {
  BAR_OFF, BG_A, BG_B, BLINK, DIM, FACE, FACE_LIT, GOOD, GOLD, INK, KARTS, MARKS, MEDALS, PANEL,
  RIM, SEL, STAND, STAND_D, STAR_NO, STAR_ON, TEXT, TITLE, TITLE_SH, TROPHIES, DRIVER,
} from './art'
import { G, GW, blit, fit, headline, panel, rect, setClip, text, textC, textR, textW } from './draw'

export type Area = { x: number; y: number; w: number; h: number; u: number }

// Where the buttons of the screen drawn last are: x, y, w, h and an id, five numbers each.
const hitBox = new Int16Array(5 * 64)
let hitCount = 0

export function clearHits() {
  hitCount = 0
}

export function addHit(x: number, y: number, w: number, h: number, id: number) {
  if (hitCount >= 64) return
  hitBox.set([x, y, w, h, id], hitCount * 5)
  hitCount++
}

/** The id of the button at cell (x, y), or -1. */
export function hitAt(x: number, y: number): number {
  for (let i = hitCount - 1; i >= 0; i--) {
    const at = i * 5
    if (x >= hitBox[at] && y >= hitBox[at + 1] && x < hitBox[at] + hitBox[at + 2] && y < hitBox[at + 1] + hitBox[at + 3]) {
      return hitBox[at + 4]
    }
  }
  return -1
}

export const BACK_ID = 900

// The whole screen: on a round panel the menus keep to the square inside
// it, and the backdrop goes to the edge.
const screen = { x: 0, y: 0, w: 1, h: 1 }

export function setScreen(x: number, y: number, w: number, h: number) {
  screen.x = x
  screen.y = y
  screen.w = w
  screen.h = h
}

/** Stripes on a slant, the menus' backdrop. */
export function backdrop(a: Area) {
  const s = screen
  setClip(s.x, s.y, s.w, s.h)
  const band = 6 * a.u
  for (let y = s.y; y < s.y + s.h; y++) {
    const row = y * GW
    G.fill(BG_A, row + s.x, row + s.x + s.w)
    for (let x = s.x - band * 2 + ((y - s.y) % (band * 2)); x < s.x + s.w; x += band * 2) {
      const x0 = Math.max(s.x, x)
      const x1 = Math.min(s.x + s.w, x + band)
      if (x0 < x1) G.fill(BG_B, row + x0, row + x1)
    }
  }
  setClip(a.x, a.y, a.w, a.h)
}

/** The screen's name along the top, and a Back button: answers where the content starts. */
export function header(a: Area, title: string, back: boolean): number {
  const u = a.u
  // As tall as the biggest title and its shadow with a cell of room above and below.
  const h = 13 * u
  rect(a.x, a.y, a.w, h, PANEL)
  rect(a.x, a.y + h, a.w, u, RIM)
  const room = a.w - (back ? 24 * u : 4 * u)
  const s = Math.max(1, Math.min(2 * u, fit(title, room, 2 * u)))
  const off = Math.max(1, s >> 1)
  headline(title, a.x + (a.w >> 1) + (back ? 8 * u : 0), a.y + ((h - 5 * s - off) >> 1), s, TITLE, TITLE_SH)
  if (back) {
    button(a.x + 2 * u, a.y + 2 * u, 15 * u, h - 4 * u, '<', false, u)
    addHit(a.x, a.y, 19 * u, h + u, BACK_ID)
  }
  return a.y + h + 3 * u
}

/** A button: a face with its label in the middle. */
export function button(x: number, y: number, w: number, h: number, label: string, lit: boolean, u: number) {
  panel(x, y, w, h, lit ? FACE_LIT : FACE, lit ? SEL : RIM)
  textC(label, x + (w >> 1), y + ((h - 5 * u) >> 1), u, lit ? INK : TEXT)
}

/** A line of keys to press, along the bottom, where it fits. */
export function hint(a: Area, words: string) {
  if (textW(words, 1) > a.w - 4) return
  rect(a.x, a.y + a.h - 8, a.w, 8, PANEL)
  textC(words, a.x + (a.w >> 1), a.y + a.h - 6, 1, DIM)
}

/** `line` cut at its spaces into lines of at most `chars` letters. */
export function wrap(line: string, chars: number): string[] {
  const out: string[] = []
  let now = ''
  for (const word of line.split(' ')) {
    if (now && now.length + 1 + word.length > chars) {
      out.push(now)
      now = word
    } else now = now ? now + ' ' + word : word
  }
  if (now) out.push(now)
  return out
}

/**
 * A list of buttons from `top`, one a row, the selected one lit, scrolled to
 * keep it in sight. `side` draws what goes at a row's right end. Answers the
 * bottom of the list.
 */
export function list(a: Area, top: number, bottom: number, labels: string[], sel: number,
    side?: (i: number, right: number, y: number, h: number) => void, w = 0): number {
  const u = a.u
  const rowH = 10 * u
  const gap = 2 * u
  const width = w || Math.min(a.w - 6 * u, 150 * u)
  const x = a.x + ((a.w - width) >> 1)
  const fits = Math.max(1, Math.floor((bottom - top + gap) / (rowH + gap)))
  const first = Math.max(0, Math.min(labels.length - fits, sel - (fits >> 1)))
  let y = top
  for (let i = first; i < labels.length && i < first + fits; i++) {
    const lit = i === sel
    panel(x, y, width, rowH, lit ? FACE_LIT : FACE, lit ? SEL : RIM)
    const label = labels[i]
    text(label, x + 3 * u, y + ((rowH - 5 * u) >> 1), u, lit ? INK : TEXT)
    if (side) side(i, x + width - 3 * u, y, rowH)
    addHit(x, y, width, rowH, i)
    y += rowH + gap
  }
  if (first > 0) textC('...', a.x + (a.w >> 1), top - 5 * u, u, DIM)
  if (first + fits < labels.length) textC('...', a.x + (a.w >> 1), y - u, u, DIM)
  return y
}

// --- the screens ------------------------------------------------------------------

/** The name over the demo race, and what to press. */
export function title(a: Area, now: number, line: string) {
  const u = a.u
  const s = Math.max(2, Math.min(6 * u, Math.floor((a.w - 6) / 28), Math.floor(a.h / 5 / 6)))
  const y = a.y + Math.floor(a.h * 0.1)
  const w = Math.max(textW('TIN CAN', s), textW('RALLY', s)) + 4 * s
  rect(a.x + (a.w >> 1) - (w >> 1), y - 2 * s, w, 14 * s, TITLE_SH)
  rect(a.x + (a.w >> 1) - (w >> 1) + 1, y - 2 * s + 1, w - 2, 14 * s - 2, PANEL)
  headline('TIN CAN', a.x + (a.w >> 1), y, s, TITLE, TITLE_SH)
  headline('RALLY', a.x + (a.w >> 1), y + 6 * s, s, TITLE, TITLE_SH)
  const prompt = a.w > textW('TAP OR PRESS A KEY', u) + 6 ? 'TAP OR PRESS A KEY' : 'TAP TO PLAY'
  const py = a.y + Math.floor(a.h * 0.56)
  rect(a.x + (a.w >> 1) - (textW(prompt, u) >> 1) - 2 * u, py - 2 * u, textW(prompt, u) + 4 * u, 9 * u, PANEL)
  textC(prompt, a.x + (a.w >> 1), py, u, BLINK)
  if (line && textW(line, u) < a.w - 4) {
    rect(a.x + (a.w >> 1) - (textW(line, u) >> 1) - 2 * u, py + 9 * u, textW(line, u) + 4 * u, 9 * u, PANEL)
    textC(line, a.x + (a.w >> 1), py + 11 * u, u, GOLD)
  }
  addHit(a.x, a.y, a.w, a.h, 0)
}

export function mainMenu(a: Area, items: string[], sel: number, tally: string) {
  backdrop(a)
  clearHits()
  const top = header(a, 'TIN CAN RALLY', true)
  const end = list(a, top + 2 * a.u, a.y + a.h - 18 * a.u, items, sel)
  textC(tally, a.x + (a.w >> 1), Math.min(end + 3 * a.u, a.y + a.h - 15 * a.u), a.u, GOLD)
  hint(a, 'ARROWS  ENTER PICK  ESC BACK')
}

export const PREV_ID = 101
export const NEXT_ID = 102
export const GO_ID = 100

/** The eight drivers, the one picked with its kart and how it drives. */
export function drivers(a: Area, sel: number, go: string) {
  backdrop(a)
  clearHits()
  const u = a.u
  const top = header(a, 'PICK A DRIVER', true)
  const k0 = KARTS[0].front
  const wide = a.w >= a.h * 1.3
  const gridW = wide ? Math.floor(a.w * 0.6) : a.w - 4 * u
  const cellW = Math.floor(gridW / 4)
  // Under the grid the details need a name, three bars and the button.
  const room = 44 * u
  let sc = Math.max(1, Math.min(3 * u, Math.floor((cellW - 2) / k0.w)))
  while (sc > 1 && !wide && top + 2 * (k0.h * sc + 10 * u) + room > a.y + a.h) sc--
  const cellH = k0.h * sc + 9 * u
  const gridH = 2 * (cellH + u)
  // Where the grid does not fit, one driver at a time.
  if (cellW < k0.w + 2 || (!wide && top + gridH + room > a.y + a.h)) return carousel(a, top, sel, go)
  const gx = a.x + (wide ? 2 * u : (a.w - cellW * 4) >> 1)
  for (let i = 0; i < 8; i++) {
    const x = gx + (i % 4) * cellW
    const y = top + Math.floor(i / 4) * (cellH + u)
    const lit = i === sel
    panel(x + 1, y, cellW - 2, cellH, lit ? FACE_LIT : FACE, lit ? SEL : RIM)
    const k = KARTS[i].front
    blit(k, x + (cellW >> 1) - ((k.w * sc) >> 1), y + 2 * u, sc)
    textC(DRIVERS[i].name, x + (cellW >> 1), y + cellH - 6 * u, u, lit ? INK : TEXT)
    addHit(x, y, cellW, cellH, i)
  }
  const dx = wide ? gx + gridW + 3 * u : a.x + 3 * u
  const dy = wide ? top : top + gridH + u
  details(dx, dy, wide ? a.x + a.w - dx - 3 * u : a.w - 6 * u, a.y + a.h - dy - 2 * u, sel, go, u, true)
}

function carousel(a: Area, top: number, sel: number, go: string) {
  const u = a.u
  const k = KARTS[sel].front
  const bw = 12 * u
  const room = a.y + a.h - top
  const sc = Math.max(1, Math.min(4 * u, Math.floor((a.w - 2 * bw - 8 * u) / k.w), Math.floor((room * 0.38) / k.h)))
  const kh = k.h * sc
  const cy = top + u
  panel(a.x + 2 * u + bw, cy, a.w - 4 * u - 2 * bw, kh + 4 * u, FACE, RIM)
  blit(k, a.x + (a.w >> 1) - ((k.w * sc) >> 1), cy + 2 * u, sc)
  button(a.x + 2 * u, cy, bw - u, kh + 4 * u, '<', false, u)
  button(a.x + a.w - 2 * u - bw + u, cy, bw - u, kh + 4 * u, '>', false, u)
  addHit(a.x, cy, bw + 2 * u, kh + 4 * u, PREV_ID)
  addHit(a.x + a.w - 2 * u - bw, cy, bw + 2 * u, kh + 4 * u, NEXT_ID)
  const dy = cy + kh + 6 * u
  details(a.x + 2 * u, dy, a.w - 4 * u, a.y + a.h - dy - u, sel, go, u, false)
}

/** The driver picked: name, kart, a line about them, the three bars and the button to go on. */
function details(dx: number, dy: number, dw: number, dh: number, sel: number, go: string, u: number, about: boolean) {
  const d = DRIVERS[sel]
  panel(dx, dy, dw, dh, PANEL, RIM)
  let y = dy + 2 * u
  text(d.name, dx + 3 * u, y, u, GOLD)
  if (textW(d.name + ' ' + d.kart, u) + 6 * u <= dw) textR(d.kart, dx + dw - 3 * u, y, u, DIM)
  y += 7 * u
  const lines = wrap(d.about, Math.floor((dw - 6 * u) / (4 * u)))
  const goH = 10 * u
  const barsH = 3 * 6 * u
  if (about && y + lines.length * 7 * u + barsH + goH + 4 * u < dy + dh) {
    for (const line of lines) {
      text(line, dx + 3 * u, y, u, TEXT)
      y += 7 * u
    }
    y += u
  }
  const names = ['SPEED', 'ACCEL', 'GRIP']
  const vals = [d.speed, d.accel, d.grip]
  const barX = dx + 3 * u + textW('ACCEL', u) + 3 * u
  const seg = Math.max(2, Math.floor((dx + dw - 3 * u - barX) / 5))
  for (let k = 0; k < 3; k++) {
    if (y + 5 * u > dy + dh - goH - 2 * u) break
    text(names[k], dx + 3 * u, y, u, DIM)
    for (let b = 0; b < 5; b++) rect(barX + b * seg, y, seg - 1, 5 * u, b < vals[k] ? DRIVER + sel * 5 + 2 : BAR_OFF)
    y += 6 * u
  }
  const label = textW(go, u) + 8 * u <= dw ? go : 'GO'
  const gw = Math.min(dw - 4 * u, textW(label, u) + 12 * u)
  const gy = dy + dh - goH - u
  button(dx + ((dw - gw) >> 1), gy, gw, goH, label, true, u)
  addHit(dx + ((dw - gw) >> 1), gy, gw, goH, GO_ID)
}

/** The cups: each one's tracks and the trophies won in each class. */
export function cups(a: Area, sel: number, cls: number, won: number[][]) {
  backdrop(a)
  clearHits()
  const u = a.u
  const top = header(a, 'GRAND PRIX', true)
  const labels = CUPS.map((c) => c.name)
  labels.push('CLASS: ' + CLASSES[cls])
  const end = list(a, top, a.y + a.h - 10 * u, labels, sel, (i, right, y, h) => {
    if (i < 3) {
      for (let c = 0; c < 3; c++) {
        const t = won[i][c]
        blit(TROPHIES[t ? t - 1 : 3], right - (3 - c) * 10 * u, y + ((h - 9 * u) >> 1), u)
      }
      blit(MARKS[i], right - 40 * u, y + ((h - 8 * u) >> 1), u)
    }
  })
  if (sel < 3) {
    const names = CUPS[sel].tracks.map((t) => t.name)
    let y = end + u
    for (let k = 0; k < names.length && y + 6 * u < a.y + a.h - 2 * u; k += 2) {
      const pair = names[k] + (names[k + 1] ? ', ' + names[k + 1] : '')
      textC(pair, a.x + (a.w >> 1), y, u, DIM)
      y += 7 * u
    }
  } else textC('ROOKIE, PRO OR ACE RIVALS', a.x + (a.w >> 1), end + u, u, DIM)
}

function medalSide(m: number, right: number, y: number, h: number, u: number) {
  blit(MEDALS[m ? m - 1 : 3], right - 7 * u, y + ((h - 8 * u) >> 1), u)
}

/** The tracks for a time trial: each with its best time and medal. */
export function tracks(a: Area, sel: number, best: number[], medal: number[], clock: (s: number) => string) {
  backdrop(a)
  clearHits()
  const u = a.u
  const top = header(a, 'TIME TRIAL', true)
  list(a, top, a.y + a.h - 2 * u, TRACKS.map((t) => t.name), sel, (i, right, y, h) => {
    medalSide(medal[i], right, y, h, u)
    if (best[i]) textR(clock(best[i]), right - 10 * u, y + ((h - 5 * u) >> 1), u, sel === i ? INK : DIM)
  })
}

export function challenges(a: Area, sel: number, stars: number[]) {
  backdrop(a)
  clearHits()
  const u = a.u
  const top = header(a, 'CHALLENGES', true)
  const end = list(a, top, a.y + a.h - 17 * u, CHALLENGES.map((c) => c.name), sel, (i, right, y, h) => {
    for (let s = 0; s < 3; s++) blit(s < stars[i] ? STAR_ON : STAR_NO, right - (3 - s) * 7 * u, y + ((h - 5 * u) >> 1), u)
  })
  const c: Challenge = CHALLENGES[sel]
  textC(TRACKS[c.track].name, a.x + (a.w >> 1), end + u, u, GOLD)
  textC(challengeGoal(c), a.x + (a.w >> 1), end + 8 * u, u, TEXT)
}

/** The trophy shelf: a cup a row, a class a column; the medals and stars under it. */
export function shelf(a: Area, won: number[][], medals: number[], stars: number) {
  backdrop(a)
  clearHits()
  const u = a.u
  const top = header(a, 'TROPHY SHELF', true)
  const cell = Math.max(14 * u, Math.min(26 * u, Math.floor((a.w - 50 * u) / 3)))
  // Three rows of trophies and two lines under them.
  const room = Math.floor((a.y + a.h - top - 7 * u - 20 * u) / 3) - 6 * u
  const sc = Math.max(1, Math.min(Math.floor(cell / 12), Math.floor(room / 9)))
  const w = 46 * u + 3 * cell
  const x = a.x + ((a.w - w) >> 1)
  let y = top
  for (let c = 0; c < 3; c++) textC(CLASSES[c], x + 46 * u + c * cell + (cell >> 1), y, u, DIM)
  y += 7 * u
  const rowH = 9 * sc + 4 * u
  for (let i = 0; i < 3; i++) {
    panel(x, y, w, rowH, PANEL, RIM)
    blit(MARKS[i], x + 2 * u, y + ((rowH - 8 * u) >> 1), u)
    text(CUPS[i].name.replace(' CUP', ''), x + 11 * u, y + ((rowH - 5 * u) >> 1), u, TEXT)
    for (let k = 0; k < 3; k++) {
      const t = won[i][k]
      blit(TROPHIES[t ? t - 1 : 3], x + 46 * u + k * cell + (cell >> 1) - ((9 * sc) >> 1), y + 2 * u, sc)
    }
    // A shelf board under the trophies.
    rect(x + 44 * u, y + rowH - 2 * u, 3 * cell, u, STAND_D)
    y += rowH + 2 * u
  }
  y += 2 * u
  let got = [0, 0, 0]
  for (const m of medals) if (m) got[m - 1]++
  const line = got[0] + ' GOLD, ' + got[1] + ' SILVER, ' + got[2] + ' BRONZE'
  if (y + 6 * u < a.y + a.h) textC(line, a.x + (a.w >> 1), y, u, TEXT)
  y += 8 * u
  if (y + 6 * u < a.y + a.h) textC(stars + ' OF ' + CHALLENGES.length * 3 + ' STARS', a.x + (a.w >> 1), y, u, GOLD)
}

/** A card over whatever is behind it: a headline, lines and a choice of buttons. */
export function card(a: Area, head: string, lines: string[], buttons: string[], sel: number, ink: number[] = []) {
  clearHits()
  const u = a.u
  let widest = head.length * 2
  for (const l of lines) widest = Math.max(widest, l.length)
  for (const b of buttons) widest = Math.max(widest, b.length + 4)
  const w = Math.min(a.w - 4 * u, (widest * 4 + 8) * u)
  const hs = Math.max(1, Math.min(2 * u, fit(head, w - 6 * u, 2 * u)))
  // A line too long for the card goes on two.
  const chars = Math.floor((w - 4 * u) / (4 * u))
  const rows: string[] = []
  const inks: number[] = []
  for (let i = 0; i < lines.length; i++) {
    for (const part of wrap(lines[i], chars)) {
      rows.push(part)
      inks.push(ink[i] ?? TEXT)
    }
  }
  const h = 6 * u + 5 * hs + 5 * u + rows.length * 7 * u + buttons.length * 12 * u + 2 * u
  const x = a.x + ((a.w - w) >> 1)
  const y = a.y + Math.max(0, (a.h - h) >> 1)
  panel(x, y, w, Math.min(h, a.h), PANEL, RIM)
  headline(head, x + (w >> 1), y + 4 * u, hs, TITLE, TITLE_SH)
  let ty = y + 6 * u + 5 * hs + 3 * u
  for (let i = 0; i < rows.length; i++) {
    textC(rows[i], x + (w >> 1), ty, u, inks[i])
    ty += 7 * u
  }
  ty += u
  for (let i = 0; i < buttons.length; i++) {
    button(x + 4 * u, ty, w - 8 * u, 10 * u, buttons[i], i === sel, u)
    addHit(x + 4 * u, ty, w - 8 * u, 10 * u, i)
    ty += 12 * u
  }
}

/** A table: places, names and a number, the player's row lit. */
export function table(a: Area, head: string, rows: { name: string; value: string; color: number; me: boolean; plus?: string }[],
    prompt: string) {
  backdrop(a)
  clearHits()
  const u = a.u
  const top = header(a, head, false)
  const rowH = Math.max(6 * u, Math.min(9 * u, Math.floor((a.y + a.h - 12 * u - top) / rows.length)))
  const w = Math.min(a.w - 6 * u, 110 * u)
  const x = a.x + ((a.w - w) >> 1)
  let y = top
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    if (r.me) rect(x, y - u, w, rowH, FACE_LIT)
    const ty = y + ((rowH - 7 * u) >> 1)
    text(String(i + 1), x + 2 * u, ty, u, r.me ? INK : i === 0 ? GOLD : DIM)
    rect(x + 8 * u, ty, 4 * u, 5 * u, r.color)
    text(r.name, x + 14 * u, ty, u, r.me ? INK : TEXT)
    textR(r.value, x + w - (r.plus ? 18 * u : 2 * u), ty, u, r.me ? INK : TEXT)
    if (r.plus) textR(r.plus, x + w - 2 * u, ty, u, r.me ? INK : GOOD)
    y += rowH
  }
  textC(prompt, a.x + (a.w >> 1), a.y + a.h - 8 * u, u, BLINK)
  addHit(a.x, a.y, a.w, a.h, 0)
}

/** The cup's last card: the first three on the podium, the player's trophy. */
export function podium(a: Area, cup: string, top3: number[], line: string, trophy: number) {
  backdrop(a)
  clearHits()
  const u = a.u
  const t = header(a, cup, false)
  const sc = Math.max(1, Math.min(4 * u, Math.floor(a.w / 3 / 22), Math.floor((a.h - 50 * u) / 40)))
  const colW = Math.floor(Math.min(a.w - 8 * u, 3 * 24 * sc) / 3)
  const base = a.y + a.h - 14 * u
  const heights = [26 * u, 18 * u, 12 * u]
  const slot = [1, 0, 2] // second, first, third from the left
  const x0 = a.x + ((a.w - colW * 3) >> 1)
  for (let k = 0; k < 3; k++) {
    const p = slot[k]
    if (p >= top3.length) continue
    const x = x0 + k * colW
    const h = heights[p]
    rect(x + 1, base - h, colW - 2, h, STAND)
    rect(x + 1, base - h, colW - 2, u, STAND_D)
    textC(String(p + 1), x + (colW >> 1), base - h + 3 * u, Math.max(1, sc), INK)
    const kart = KARTS[top3[p]].front
    blit(kart, x + (colW >> 1) - ((kart.w * sc) >> 1), base - h - kart.h * sc - u, sc)
    textC(DRIVERS[top3[p]].name, x + (colW >> 1), base - h - kart.h * sc - 8 * u, u, p === 0 ? GOLD : TEXT)
  }
  if (trophy) blit(TROPHIES[trophy - 1], a.x + (a.w >> 1) - ((9 * 2 * u) >> 1), t, 2 * u)
  const parts = wrap(line, Math.floor((a.w - 4 * u) / (4 * u)))
  for (let i = 0; i < parts.length; i++) textC(parts[i], a.x + (a.w >> 1), base + (4 + 7 * i) * u, u, trophy ? GOLD : TEXT)
  addHit(a.x, a.y, a.w, a.h, 0)
}

/** On e-paper: the name, what it needs and the shelf. */
export function slowCard(a: Area, won: number[][], medals: number[], stars: number) {
  rect(a.x, a.y, a.w, a.h, PANEL)
  const words = ['A KART RACER FOR A FAST SCREEN, AN LCD OR HDMI.', 'HERE IT KEEPS THE TROPHY SHELF.']
  // The biggest dots at which it all fits.
  let u = Math.max(1, Math.floor(Math.min(a.w, a.h) / 50))
  const tall = (u: number) => {
    let n = 0
    for (const l of words) n += wrap(l, Math.floor((a.w - 6 * u) / (4 * u))).length
    return 4 * u + 5 * fit('TIN CAN RALLY', a.w - 6 * u, 3 * u) + 5 * u + n * 7 * u + 3 * u + 3 * 11 * u + 8 * u
  }
  while (u > 1 && (tall(u) > a.h || 44 * u + 36 * u > a.w)) u--
  const s = fit('TIN CAN RALLY', a.w - 6 * u, 3 * u)
  let y = a.y + Math.max(4 * u, (a.h - tall(u)) >> 1)
  headline('TIN CAN RALLY', a.x + (a.w >> 1), y, s, TITLE, TITLE_SH)
  y += 5 * s + 5 * u
  for (const l of words) {
    for (const part of wrap(l, Math.floor((a.w - 6 * u) / (4 * u)))) {
      textC(part, a.x + (a.w >> 1), y, u, TEXT)
      y += 7 * u
    }
  }
  y += 3 * u
  const cell = 12 * u
  const w = 44 * u + 3 * cell
  const x = a.x + ((a.w - w) >> 1)
  for (let i = 0; i < 3 && y + 10 * u < a.y + a.h; i++) {
    text(CUPS[i].name, x, y + 2 * u, u, TEXT)
    for (let k = 0; k < 3; k++) {
      const t = won[i][k]
      blit(TROPHIES[t ? t - 1 : 3], x + 44 * u + k * cell, y, u)
    }
    y += 11 * u
  }
  let gold = 0
  for (const m of medals) if (m === 1) gold++
  if (y + 6 * u < a.y + a.h) textC(gold + ' GOLD MEDALS, ' + stars + ' STARS', a.x + (a.w >> 1), y + 2 * u, u, TEXT)
}
