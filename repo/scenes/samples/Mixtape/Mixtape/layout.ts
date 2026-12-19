// Where the windows go and how big: the panel's pixels per pixel of the skin
// (a whole number where 2 or more fits, so every sprite is sharp blocks), the
// windows shown at once (all of them, the main window and one more, or one at
// a time on a small or round panel), and what a press lands on.
import { EQ_AT, EQ_BAND_X, EQ_BAND_Y, EQ_SLIDER_H, MAIN_AT, PL_BOTTOM, PL_LEFT_W, PL_MIN_H, PL_MIN_W, PL_RIGHT_W, PL_ROW, PL_STEP_H, PL_STEP_W, PL_TOP, WIN_H, WIN_W } from './sprites'

export type Win = 'main' | 'eq' | 'pl'
export type Placed = { win: Win; x: number; y: number; w: number; h: number }
export type Layout = {
  mode: 'all' | 'pair' | 'one'
  zoom: number
  w: number
  h: number
  wins: Placed[]
  // The desk in the app's pixels, and the frame's render scale.
  box: [number, number, number, number]
  scale: number
}
export type Ask = {
  // The panel's own pixels, and the app's per pixel of the panel.
  pw: number
  ph: number
  scale: number
  round?: boolean
  eq: boolean
  pl: boolean
  second: 'eq' | 'pl'
  one: Win
  windows: string
}

type Shape = { wins: Placed[]; w: number; h: number; grow?: 'down' | 'right' | 'both' }

const at = (win: Win, x: number, y: number, w = WIN_W, h = WIN_H): Placed => ({ win, x, y, w, h })

function shapes(set: Win[]): Shape[] {
  if (set.length === 1) return [{ wins: [at(set[0], 0, 0)], w: WIN_W, h: WIN_H, grow: set[0] === 'pl' ? 'both' : undefined }]
  if (set.length === 2) {
    const other = set[1]
    const grow = other === 'pl'
    return [
      { wins: [at('main', 0, 0), at(other, 0, WIN_H)], w: WIN_W, h: WIN_H * 2, grow: grow ? 'down' : undefined },
      { wins: [at('main', 0, 0), at(other, WIN_W, 0)], w: WIN_W * 2, h: WIN_H, grow: grow ? 'right' : undefined },
    ]
  }
  return [
    { wins: [at('main', 0, 0), at('eq', 0, WIN_H), at('pl', 0, WIN_H * 2)], w: WIN_W, h: WIN_H * 3, grow: 'down' },
    { wins: [at('main', 0, 0), at('eq', 0, WIN_H), at('pl', WIN_W, 0, WIN_W, WIN_H * 2)], w: WIN_W * 2, h: WIN_H * 2, grow: 'right' },
    { wins: [at('main', 0, 0), at('eq', WIN_W, 0), at('pl', WIN_W * 2, 0)], w: WIN_W * 3, h: WIN_H, grow: 'right' },
  ]
}

// The most panel pixels a skin pixel may take with the shape inside the
// panel (inside the circle on a round one): whole from 2 up.
export function zoomFor(w: number, h: number, pw: number, ph: number, round = false) {
  const z = round ? Math.min(pw, ph) / Math.sqrt(w * w + h * h) : Math.min(pw / w, ph / h)
  return z >= 2 ? Math.floor(z) : Math.floor(z * 100) / 100
}

function best(set: Win[], ask: Ask) {
  let pick: (Shape & { zoom: number }) | null = null
  for (const s of shapes(set)) {
    const zoom = zoomFor(s.w, s.h, ask.pw, ask.ph, ask.round)
    const fill = (s.w * s.h * zoom * zoom) / (ask.pw * ask.ph)
    const before = pick ? (pick.w * pick.h * pick.zoom * pick.zoom) / (ask.pw * ask.ph) : 0
    const same = pick ? Math.abs(zoom - pick.zoom) <= 1e-9 : false
    if (!pick || zoom > pick.zoom + 1e-9 || (same && fill > before)) pick = { ...s, zoom }
  }
  return pick!
}

// The playlist takes what is left of the panel, in its own steps.
function grow(s: Shape & { zoom: number }, ask: Ask): Shape & { zoom: number } {
  if (!s.grow || ask.round) return s
  const maxW = Math.floor(ask.pw / s.zoom)
  const maxH = Math.floor(ask.ph / s.zoom)
  const down = s.grow === 'down' || s.grow === 'both' ? Math.max(0, Math.floor((maxH - s.h) / PL_STEP_H)) : 0
  const right = s.grow === 'right' || s.grow === 'both' ? Math.max(0, Math.floor((maxW - s.w) / PL_STEP_W)) : 0
  if (!down && !right) return s
  const wins = s.wins.map((p) => (p.win === 'pl' ? { ...p, w: p.w + right * PL_STEP_W, h: p.h + down * PL_STEP_H } : p))
  return { ...s, wins, w: s.w + right * PL_STEP_W, h: s.h + down * PL_STEP_H }
}

export function chooseLayout(ask: Ask): Layout {
  const shown: Win[] = ['main']
  if (ask.eq) shown.push('eq')
  if (ask.pl) shown.push('pl')
  const second = ask.second === 'eq' ? (ask.eq ? 'eq' : ask.pl ? 'pl' : null) : ask.pl ? 'pl' : ask.eq ? 'eq' : null
  const pair: Win[] | null = shown.length > 2 && second ? ['main', second] : null
  const one = best([ask.one], ask)
  // Fewer windows only when they make the skin much bigger.
  const enough = one.zoom >= 2 ? Math.max(2, one.zoom * 0.5) : one.zoom - 1e-9
  let mode: Layout['mode'] = 'one'
  let pick = one
  if (ask.windows === 'one') {
    pick = one
  } else {
    const all = best(shown, ask)
    if (ask.windows === 'all' || all.zoom >= enough || shown.length === 1) {
      mode = shown.length === 1 ? 'one' : 'all'
      pick = all
    } else if (pair) {
      const p = best(pair, ask)
      if (p.zoom >= enough) {
        mode = 'pair'
        pick = p
      }
    }
  }
  if (mode === 'one' && shown.length === 1) pick = best(['main'], ask)
  pick = grow(pick, ask)
  const z = pick.zoom
  const bw = (pick.w * z) / ask.scale
  const bh = (pick.h * z) / ask.scale
  const box: [number, number, number, number] = [(ask.pw / ask.scale - bw) / 2, (ask.ph / ask.scale - bh) / 2, bw, bh]
  return { mode, zoom: z, w: pick.w, h: pick.h, wins: pick.wins, box, scale: ask.scale }
}

// ------------------------------------------------------------ presses

// A point of the app's pixels as a point of the desk (the skin's pixels).
export function toDesk(l: Layout, x: number, y: number): [number, number] {
  return [((x - l.box[0]) * l.scale) / l.zoom, ((y - l.box[1]) * l.scale) / l.zoom]
}
export function toApp(l: Layout, x: number, y: number): [number, number] {
  return [l.box[0] + (x * l.zoom) / l.scale, l.box[1] + (y * l.zoom) / l.scale]
}

export type Hit = { win: Win; part: string; x: number; y: number; w: number; h: number; index?: number }

const inside = (x: number, y: number, r: number[]) => x >= r[0] && y >= r[1] && x < r[0] + r[2] && y < r[1] + r[3]

const MAIN_PARTS = ['options', 'minimize', 'shade', 'close', 'time', 'vis', 'volume', 'balance', 'eqButton', 'plButton', 'position', 'prev', 'play', 'pause', 'stop', 'next', 'eject', 'shuffle', 'repeat', 'about', 'marquee', 'title']

// What a point of the desk is on: a window and its part, the point in the
// window's own pixels, and a part's own rectangle.
export function hitTest(l: Layout, dx: number, dy: number): Hit | null {
  for (let i = l.wins.length - 1; i >= 0; i--) {
    const p = l.wins[i]
    const x = dx - p.x
    const y = dy - p.y
    if (x < 0 || y < 0 || x >= p.w || y >= p.h) continue
    const hit = (part: string, r: number[], index?: number): Hit => ({ win: p.win, part, x: x - r[0], y: y - r[1], w: r[2], h: r[3], index })
    if (p.win === 'main') {
      for (const part of MAIN_PARTS) {
        const r = MAIN_AT[part]
        // The marquee and the time take a little more than their pixels.
        const pad = part === 'marquee' ? [109, 24, 158, 12] : part === 'time' ? [36, 24, 66, 16] : r
        if (inside(x, y, pad)) return hit(part, r)
      }
      return hit('body', [0, 0, p.w, p.h])
    }
    if (p.win === 'eq') {
      for (const part of ['close', 'on', 'auto', 'presets', 'graph']) if (inside(x, y, EQ_AT[part])) return hit(part, EQ_AT[part])
      if (inside(x, y, [EQ_AT.preamp[0] - 2, EQ_BAND_Y, 18, EQ_SLIDER_H])) return hit('band', [EQ_AT.preamp[0], EQ_BAND_Y, 14, EQ_SLIDER_H], -1)
      for (let b = 0; b < EQ_BAND_X.length; b++) {
        if (inside(x, y, [EQ_BAND_X[b] - 2, EQ_BAND_Y, 18, EQ_SLIDER_H])) return hit('band', [EQ_BAND_X[b], EQ_BAND_Y, 14, EQ_SLIDER_H], b)
      }
      if (y < 14) return hit('title', [0, 0, p.w, 14])
      return hit('body', [0, 0, p.w, p.h])
    }
    // The playlist.
    if (inside(x, y, [p.w - 11, 3, 9, 9])) return hit('close', [p.w - 11, 3, 9, 9])
    if (y < PL_TOP) return hit('title', [0, 0, p.w, PL_TOP])
    if (y >= p.h - PL_BOTTOM) {
      const by = p.h - PL_BOTTOM
      const menus: [string, number][] = [['add', 14], ['rem', 43], ['sel', 72], ['misc', 101]]
      for (const [part, mx] of menus) if (inside(x, y, [mx, by + 8, 22, 18])) return hit(part, [mx, by + 8, 22, 18])
      const rx = p.w - 150
      if (inside(x, y, [rx + 106, by + 8, 22, 18])) return hit('list', [rx + 106, by + 8, 22, 18])
      const mini = ['prev', 'play', 'pause', 'stop', 'next', 'eject']
      for (let k = 0; k < mini.length; k++) if (inside(x, y, [rx + 3 + k * 8, by + 22, 8, 9])) return hit(mini[k], [rx + 3 + k * 8, by + 22, 8, 9])
      return hit('bottom', [0, by, p.w, PL_BOTTOM])
    }
    if (x >= p.w - PL_RIGHT_W) return hit('scroll', [p.w - PL_RIGHT_W + 5, PL_TOP, 8, p.h - PL_TOP - PL_BOTTOM])
    if (x >= PL_LEFT_W) {
      const row = Math.floor((y - PL_TOP - 3) / PL_ROW)
      return hit('row', [PL_LEFT_W, PL_TOP, p.w - PL_LEFT_W - PL_RIGHT_W, p.h - PL_TOP - PL_BOTTOM], row)
    }
    return hit('body', [0, 0, p.w, p.h])
  }
  return null
}

// How many rows of the playlist show.
export const plRows = (p: Placed) => Math.max(1, Math.floor((p.h - PL_TOP - PL_BOTTOM - 3) / PL_ROW))

export { PL_MIN_H, PL_MIN_W }
