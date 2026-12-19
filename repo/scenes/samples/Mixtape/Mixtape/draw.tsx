// The windows, put together from the atlas one sprite at a time at the
// skin's own size (one pixel for one: exact), into the desk: the picture the
// app then enlarges onto the panel in one go.
import type { Skin } from './skin'
import { CHAR_H, CHAR_W, EQ_BAND_X, EQ_BAND_Y, EQ_SLIDER_FRAMES, MAIN_AT, PL_BOTTOM, PL_LEFT_W, PL_RIGHT_W, PL_ROW, PL_TOP, SHEETS, SPRITES, TIME_DIGITS, TIME_Y, VIS_BARS, VIS_BG, VIS_PEAK, VIS_SCOPE, glyphCell } from './sprites'
import type { Placed } from './layout'
import { clock, curve, timeDigits } from './music'

export type Look = {
  skin: Skin
  state: 'playing' | 'paused' | 'stopped'
  working: boolean
  time: number
  duration: number | null
  remaining: boolean
  hideTime: boolean
  marquee: string
  kbps: string
  khz: string
  channels: number
  volume: number
  balance: number
  position: number | null
  shuffle: boolean
  repeat: boolean
  eqShown: boolean
  plShown: boolean
  eqOn: boolean
  eqAuto: boolean
  preamp: number
  bands: number[]
  pressed: string
  focus: string
  vis: string
  bars: number[] | null
  peaks: number[] | null
  wave: number[] | null
  scroll: number
  rows: number
  count: number
  totalText: string
}

let desk: any = null
let atlas: any = null
let ox = 0
let oy = 0

export function begin(d: any, a: any) {
  desk = d
  atlas = a
}

function part(sheet: string, x: number, y: number, w: number, h: number, dx: number, dy: number, dw = w, dh = h) {
  if (w <= 0 || h <= 0) return
  const s = SHEETS[sheet]
  frameos.placeImage(desk, atlas, { part: [s.slot[0] + x, s.slot[1] + y, w, h], box: [ox + dx, oy + dy, dw, dh], autoFit: false })
}

export function sprite(name: string, x: number, y: number, w?: number, h?: number) {
  const sp = SPRITES[name]
  if (!sp) return
  part(sp[0], sp[1], sp[2], w ?? sp[3], h ?? sp[4], x, y)
}

// Text in the skin's font, cut at `width` pixels.
export function skinText(text: string, x: number, y: number, width: number) {
  const s = String(text || '')
  const n = Math.min(s.length, Math.ceil(width / CHAR_W))
  for (let i = 0; i < n; i++) {
    const [row, col] = glyphCell(s[i])
    const w = Math.min(CHAR_W, width - i * CHAR_W)
    part('text', col * CHAR_W, row * CHAR_H, w, CHAR_H, x + i * CHAR_W, y)
  }
}

const down = (look: Look, win: string, name: string) => look.pressed === `${win}:${name}`
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))

function fill(color: string, x: number, y: number, w: number, h: number) {
  if (w > 0 && h > 0) frameos.clear(desk, { color, box: [ox + x, oy + y, w, h] })
}

// The visualizer at (x, y), 76 x 16: bars from the bottom in the skin's
// rows, a peak over each; or the wave as dots, nearer the middle greener.
export function drawVis(look: Look, x: number, y: number) {
  frameos.placeImage(desk, atlas, { part: [VIS_BG[0], VIS_BG[1], 76, 16], box: [ox + x, oy + y, 76, 16], autoFit: false })
  if (look.vis === 'spectrum' && look.bars) {
    for (let i = 0; i < look.bars.length && i < 19; i++) {
      const h = clamp(Math.round(look.bars[i]), 0, 16)
      const bx = x + i * 4
      if (h > 0) frameos.placeImage(desk, atlas, { part: [VIS_BARS[0], VIS_BARS[1] + 16 - h, 1, h], box: [ox + bx, oy + y + 16 - h, 3, h], autoFit: false })
      const peak = look.peaks ? clamp(Math.round(look.peaks[i]), 0, 16) : 0
      if (peak > 0) frameos.placeImage(desk, atlas, { part: [VIS_PEAK[0], VIS_PEAK[1], 1, 1], box: [ox + bx, oy + y + 16 - peak, 3, 1], autoFit: false })
    }
  } else if (look.vis === 'scope' && look.wave) {
    for (let i = 0; i < look.wave.length && i < 76; i++) {
      const py = clamp(Math.round(8 - look.wave[i] * 8), 0, 15)
      const d = Math.abs(py - 8)
      const k = d >= 7 ? 4 : d >= 5 ? 3 : d >= 3 ? 2 : d >= 1 ? 1 : 0
      frameos.placeImage(desk, atlas, { part: [VIS_SCOPE[0], VIS_SCOPE[1] + k, 1, 1], box: [ox + x + i, oy + y + py, 1, 1], autoFit: false })
    }
  }
}

function regionMask(polys: number[][] | undefined, w: number, h: number, color: string) {
  if (!polys || !polys.length) return
  let d = `M0 0H${w}V${h}H0Z`
  for (const p of polys) {
    d += `M${p[0]} ${p[1]}`
    for (let i = 2; i + 1 < p.length; i += 2) d += `L${p[i]} ${p[i + 1]}`
    d += 'Z'
  }
  const view = `0 0 ${w} ${h}`
  frameos.draw(desk, <svg viewBox={view}><path d={d} fill={color} fill-rule="evenodd" /></svg>, { box: [ox, oy, w, h] })
}

export function drawMain(look: Look, at: Placed, deskColor: string) {
  ox = at.x
  oy = at.y
  const m = MAIN_AT
  sprite('MAIN', 0, 0)
  sprite(look.focus === 'main' ? 'TITLE_ON' : 'TITLE', 0, 0)
  sprite(down(look, 'main', 'options') ? 'OPTIONS_DOWN' : 'OPTIONS', m.options[0], m.options[1])
  sprite(down(look, 'main', 'minimize') ? 'MINIMIZE_DOWN' : 'MINIMIZE', m.minimize[0], m.minimize[1])
  sprite(down(look, 'main', 'shade') ? 'SHADE_DOWN' : 'SHADE', m.shade[0], m.shade[1])
  sprite(down(look, 'main', 'close') ? 'CLOSE_DOWN' : 'CLOSE', m.close[0], m.close[1])
  sprite('CLUTTER', m.clutter[0], m.clutter[1])
  sprite(look.state === 'playing' ? 'PLAYING' : look.state === 'paused' ? 'PAUSED' : 'STOPPED', m.playpaus[0], m.playpaus[1])
  sprite(look.working ? 'WORKING' : 'NOT_WORKING', m.work[0], m.work[1])
  if (look.state !== 'stopped' && !look.hideTime) {
    const t = timeDigits(look.time, look.duration, look.remaining)
    if (look.skin.numsEx) part('numbers', t.minus ? 99 : 90, 0, 9, 13, 36, TIME_Y)
    else if (t.minus) part('numbers', 20, 6, 5, 1, 38, 32)
    t.digits.forEach((d, i) => part('numbers', d * 9, 0, 9, 13, TIME_DIGITS[i], TIME_Y))
  }
  drawVis(look, m.vis[0], m.vis[1])
  skinText(look.marquee, m.marquee[0], m.marquee[1], m.marquee[2])
  skinText(look.kbps.padStart(3, ' ').slice(-3), m.kbps[0], m.kbps[1], 15)
  skinText(look.khz.padStart(2, ' ').slice(-2), m.khz[0], m.khz[1], 10)
  sprite(look.channels === 1 ? 'MONO_ON' : 'MONO', m.mono[0], m.mono[1])
  sprite(look.channels >= 2 ? 'STEREO_ON' : 'STEREO', m.stereo[0], m.stereo[1])
  const vf = Math.round((clamp(look.volume, 0, 100) / 100) * 27)
  part('volume', 0, vf * 15, 68, 13, m.volume[0], m.volume[1])
  sprite(down(look, 'main', 'volume') ? 'VOL_THUMB_DOWN' : 'VOL_THUMB', m.volume[0] + Math.round((clamp(look.volume, 0, 100) / 100) * (68 - 14)), m.volume[1] + 1)
  const bf = Math.round((Math.abs(clamp(look.balance, -100, 100)) / 100) * 27)
  part('balance', 9, bf * 15, 38, 13, m.balance[0], m.balance[1])
  sprite(down(look, 'main', 'balance') ? 'BAL_THUMB_DOWN' : 'BAL_THUMB', m.balance[0] + Math.round(((clamp(look.balance, -100, 100) + 100) / 200) * (38 - 14)), m.balance[1] + 1)
  const eqd = down(look, 'main', 'eqButton')
  sprite(look.eqShown ? (eqd ? 'EQ_BTN_ON_DOWN' : 'EQ_BTN_ON') : eqd ? 'EQ_BTN_DOWN' : 'EQ_BTN', m.eqButton[0], m.eqButton[1])
  const pld = down(look, 'main', 'plButton')
  sprite(look.plShown ? (pld ? 'PL_BTN_ON_DOWN' : 'PL_BTN_ON') : pld ? 'PL_BTN_DOWN' : 'PL_BTN', m.plButton[0], m.plButton[1])
  sprite('POS_BG', m.position[0], m.position[1])
  if (look.position != null) {
    sprite(down(look, 'main', 'position') ? 'POS_THUMB_DOWN' : 'POS_THUMB', m.position[0] + Math.round(clamp(look.position, 0, 1) * (248 - 29)), m.position[1])
  }
  for (const b of ['prev', 'play', 'pause', 'stop', 'next', 'eject']) {
    const name = b.toUpperCase()
    sprite(down(look, 'main', b) ? name + '_DOWN' : name, m[b][0], m[b][1])
  }
  const sd = down(look, 'main', 'shuffle')
  sprite('SHUFFLE' + (look.shuffle ? '_ON' : '') + (sd ? '_DOWN' : ''), m.shuffle[0], m.shuffle[1])
  const rd = down(look, 'main', 'repeat')
  sprite('REPEAT' + (look.repeat ? '_ON' : '') + (rd ? '_DOWN' : ''), m.repeat[0], m.repeat[1])
  regionMask(look.skin.regions.main, at.w, at.h, deskColor)
}

export function drawEq(look: Look, at: Placed, deskColor: string) {
  ox = at.x
  oy = at.y
  sprite('EQ_BG', 0, 0)
  sprite(look.focus === 'eq' ? 'EQ_TITLE_ON' : 'EQ_TITLE', 0, 0)
  sprite(down(look, 'eq', 'close') ? 'EQ_CLOSE_DOWN' : 'EQ_CLOSE', 264, 3)
  sprite('EQ_ON' + (look.eqOn ? '_ON' : '') + (down(look, 'eq', 'on') ? '_DOWN' : ''), 14, 18)
  sprite('EQ_AUTO' + (look.eqAuto ? '_ON' : '') + (down(look, 'eq', 'auto') ? '_DOWN' : ''), 40, 18)
  sprite(down(look, 'eq', 'presets') ? 'EQ_PRESETS_DOWN' : 'EQ_PRESETS', 217, 18)
  // The graph: the preamp's line, then the curve, each column of it a run
  // from where the column before ended, in the skin's colors for its rows.
  sprite('EQ_GRAPH', 86, 17)
  sprite('EQ_PREAMP_LINE', 86, 17 + Math.round(((100 - look.preamp) / 100) * 18))
  const ys = curve(look.bands, 109, 19)
  const lc = SPRITES.EQ_LINE_COLORS
  let last = ys[0]
  for (let x = 0; x < ys.length; x++) {
    const y = ys[x]
    const top = Math.min(last, y)
    const len = Math.abs(last - y) + 1
    part('eqmain', lc[1], lc[2] + top, 1, len, 86 + 2 + x, 17 + top)
    last = y
  }
  const slider = (v: number, x: number, pressed: boolean) => {
    const k = Math.round((clamp(v, 0, 100) / 100) * 27)
    part('eqmain', EQ_SLIDER_FRAMES[0] + (k % 14) * 15, EQ_SLIDER_FRAMES[1] + Math.floor(k / 14) * 65, 14, 63, x, EQ_BAND_Y)
    sprite(pressed ? 'EQ_THUMB_DOWN' : 'EQ_THUMB', x + 1, EQ_BAND_Y + Math.round((1 - clamp(v, 0, 100) / 100) * (62 - 11)))
  }
  slider(look.preamp, 21, look.pressed === 'eq:band:-1')
  look.bands.forEach((v, i) => slider(v, EQ_BAND_X[i], look.pressed === `eq:band:${i}`))
  regionMask(look.skin.regions.eq, at.w, at.h, deskColor)
}

// The playlist's frame: its corners, the tiles between them, the ground of
// its rows; the rows' words are drawn later, at the panel's own size.
export function drawPlaylist(look: Look, at: Placed) {
  ox = at.x
  oy = at.y
  const { w, h } = at
  const on = look.focus === 'pl' ? '_ON' : ''
  for (let x = 25; x < w - 25; x += 25) sprite('PL_TOP_TILE' + on, x, 0, Math.min(25, w - 25 - x))
  sprite('PL_TOP_LEFT' + on, 0, 0)
  sprite('PL_TITLE' + on, Math.floor((w - 100) / 2), 0)
  sprite('PL_TOP_RIGHT' + on, w - 25, 0)
  for (let y = PL_TOP; y < h - PL_BOTTOM; y += 29) {
    const th = Math.min(29, h - PL_BOTTOM - y)
    sprite('PL_LEFT', 0, y, 12, th)
    sprite('PL_RIGHT', w - 20, y, 20, th)
  }
  fill(look.skin.pl.normalbg, PL_LEFT_W, PL_TOP, w - PL_LEFT_W - PL_RIGHT_W, h - PL_TOP - PL_BOTTOM)
  for (let x = 125; x < w - 150; x += 25) sprite('PL_BOTTOM_TILE', x, h - PL_BOTTOM, Math.min(25, w - 150 - x))
  sprite('PL_BOTTOM_LEFT', 0, h - PL_BOTTOM)
  sprite('PL_BOTTOM_RIGHT', w - 150, h - PL_BOTTOM)
  if (w >= 350) sprite('PL_VIS', w - 225, h - PL_BOTTOM)
  if (down(look, 'pl', 'close')) part('pledit', 52, 42, 9, 9, w - 11, 3)
  const area = h - PL_TOP - PL_BOTTOM
  const most = Math.max(0, look.count - look.rows)
  const hy = most ? Math.round((clamp(look.scroll, 0, most) / most) * (area - 18)) : 0
  sprite(down(look, 'pl', 'scroll') ? 'PL_HANDLE_DOWN' : 'PL_HANDLE', w - 15, PL_TOP + hy)
  skinText(look.totalText, w - 150 + 7, h - PL_BOTTOM + 10, 90)
  skinText(look.state === 'stopped' ? '' : clock(look.time).slice(-5), w - 150 + 66, h - PL_BOTTOM + 23, 25)
}

// The rows that show, as text for the app to draw: where (in the window's
// pixels), the words and their colors.
export function playlistRows(at: Placed, rows: number) {
  const out: { x: number; y: number; w: number; h: number }[] = []
  for (let r = 0; r < rows; r++) out.push({ x: at.x + PL_LEFT_W, y: at.y + PL_TOP + 3 + r * PL_ROW, w: at.w - PL_LEFT_W - PL_RIGHT_W, h: PL_ROW })
  return out
}
