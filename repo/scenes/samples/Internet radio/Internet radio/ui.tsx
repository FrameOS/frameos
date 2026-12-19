// What the radio looks like: sizes, the looks (four for a screen, one for
// color e-paper, one for a panel without color), the icons, a station's
// tile, the levels and the buttons. app.tsx decides what to show; this file
// only draws.
import type { Station } from './radio'

// ---------------------------------------------------------------- sizes

// Lengths for about 480 px of the shorter side, smaller on a smaller canvas;
// a big panel is made larger by the frame's render scale, not here.
export function sizesOf(W: number, H: number) {
  const k = Math.max(0.55, Math.min(1, Math.min(W, H) / 480))
  return { W, H, k, s: (px: number) => Math.max(1, Math.round(px * k)) }
}
export type Sizes = ReturnType<typeof sizesOf>

// On a round panel only the circle inside the square shows: what matters
// goes in the square inside that circle, 12 px in from the rim.
export const insideCircle = (W: number, H: number) => Math.floor((Math.min(W, H) / 2 - 12) * Math.SQRT2)

// ---------------------------------------------------------------- looks

export type Look = 'color' | 'ink' | 'high'
export type Theme = {
  look: Look
  dark: boolean
  page: string // the page: background and text
  muted: string // second lines
  card: string // a panel on the page
  button: string // a button
  active: string // the tab or row that is on
  accent: string // the one color that says "this": play, the levels, a heart
  bg: string // the page's color, behind the levels
  onAccent: string // words on the accent
  line: string // a thin line
  tiles: string[] // the colors of the stations' initials tiles
  tileText: (color: string) => string
  banner: string // a problem
}

type Palette = {
  label: string
  dark: boolean
  bg: string
  text: string
  muted: string
  card: string
  button: string
  pressed: string
  active: string
  accent: string
  onAccent: string
  line: string
  tiles: string[]
  banner: string
  bannerText: string
}

// The screen's looks: deep grounds, one warm or bright accent.
export const PALETTES: Record<string, Palette> = {
  night: {
    label: 'Night (deep blue, amber)',
    dark: true,
    bg: '#0b1324',
    text: '#f1f5f9',
    muted: '#94a3b8',
    card: '#15203a',
    button: '#1e2b4a',
    pressed: '#2c3d66',
    active: '#2a3a63',
    accent: '#fbbf24',
    onAccent: '#1c1404',
    line: '#24314f',
    tiles: ['#7c2d12', '#1e3a8a', '#065f46', '#6b21a8', '#9f1239', '#155e75', '#854d0e', '#3730a3'],
    banner: '#3b2410',
    bannerText: '#fde68a',
  },
  dusk: {
    label: 'Dusk (plum, coral)',
    dark: true,
    bg: '#1d1127',
    text: '#fdf2f8',
    muted: '#c4a8c9',
    card: '#2b1a3a',
    button: '#3a2450',
    pressed: '#4d3069',
    active: '#4a2d63',
    accent: '#fb7185',
    onAccent: '#2a0710',
    line: '#3a2450',
    tiles: ['#9d174d', '#6d28d9', '#b45309', '#0f766e', '#be123c', '#7e22ce', '#c2410c', '#1d4ed8'],
    banner: '#4a1626',
    bannerText: '#fecdd3',
  },
  forest: {
    label: 'Forest (deep green, mint)',
    dark: true,
    bg: '#0c1a14',
    text: '#ecfdf5',
    muted: '#9cc3b0',
    card: '#14281f',
    button: '#1c372a',
    pressed: '#27503d',
    active: '#245039',
    accent: '#6ee7b7',
    onAccent: '#052e1f',
    line: '#1f3d2f',
    tiles: ['#166534', '#854d0e', '#0e7490', '#7c2d12', '#4d7c0f', '#115e59', '#a16207', '#1e40af'],
    banner: '#3a2a0c',
    bannerText: '#fde68a',
  },
  day: {
    label: 'Daylight (warm white, teal)',
    dark: false,
    bg: '#f7f3ea',
    text: '#1c1917',
    muted: '#6b625a',
    card: '#ffffff',
    button: '#ebe4d6',
    pressed: '#d9cfbb',
    active: '#d7ece9',
    accent: '#0f766e',
    onAccent: '#ffffff',
    line: '#e2d9c6',
    tiles: ['#b45309', '#0f766e', '#7c3aed', '#be123c', '#1d4ed8', '#15803d', '#c2410c', '#4338ca'],
    banner: '#fde7c7',
    bannerText: '#7c2d12',
  },
}
export const THEMES = Object.keys(PALETTES)

// White letters on a dark tile, black ones on a light ink.
const LIGHT_INKS = ['#ffff00', '#ffffff']

// `look` follows the panel and the Contrast setting: a screen gets a theme;
// color e-paper its inks on white, every word black or a solid ink; a panel
// without color (or Contrast set to high) black on white, no greys.
export function themeOf(app: any): Theme {
  const frame = app.frame || {}
  const contrast = String(app.state.contrast || 'auto')
  const paper = frame.paper === true
  const color = frame.color !== false
  const look: Look = contrast === 'high' || (contrast === 'auto' && !color) ? 'high' : paper && contrast === 'auto' ? 'ink' : 'color'
  if (look === 'high')
    return {
      look,
      dark: false,
      page: 'bg-white text-black',
      muted: 'text-black',
      card: 'bg-white border-2 border-black',
      button: 'bg-white text-black border-2 border-black active:bg-black active:text-white',
      active: 'bg-black text-white',
      accent: '#000000',
      bg: '#ffffff',
      onAccent: '#ffffff',
      line: '#000000',
      tiles: ['#000000'],
      tileText: () => '#ffffff',
      banner: 'bg-white text-black border-2 border-black',
    }
  if (look === 'ink')
    return {
      look,
      dark: false,
      page: 'bg-white text-black',
      muted: 'text-black',
      card: 'bg-white border-2 border-black',
      button: 'bg-white text-black border-2 border-black active:bg-black active:text-white',
      active: 'bg-[#0000ff] text-white',
      accent: '#ff0000',
      bg: '#ffffff',
      onAccent: '#ffffff',
      line: '#000000',
      tiles: ['#0000ff', '#ff0000', '#008000', '#000000', '#ffff00'],
      tileText: (tile: string) => (LIGHT_INKS.indexOf(tile) >= 0 ? '#000000' : '#ffffff'),
      banner: 'bg-[#ffff00] text-black border-2 border-black',
    }
  const p = PALETTES[String(app.state.theme || 'night')] || PALETTES.night
  return {
    look,
    dark: p.dark,
    page: `bg-[${p.bg}] text-[${p.text}]`,
    muted: `text-[${p.muted}]`,
    card: `bg-[${p.card}]`,
    button: `bg-[${p.button}] text-[${p.text}] active:bg-[${p.pressed}]`,
    active: `bg-[${p.active}] text-[${p.text}]`,
    accent: p.accent,
    bg: p.bg,
    onAccent: p.onAccent,
    line: p.line,
    tiles: p.tiles,
    tileText: () => '#ffffff',
    banner: `bg-[${p.banner}] text-[${p.bannerText}]`,
  }
}

// ---------------------------------------------------------------- icons

// Material Design icons (Apache 2.0), one path each in a 24 box.
export const ICONS: Record<string, string> = {
  play: 'M8 5v14l11-7z',
  stop: 'M6 6h12v12H6z',
  next: 'M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z',
  prev: 'M6 6h2v12H6zm3.5 6l8.5 6V6z',
  heart:
    'M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z',
  heartLine:
    'M16.5 3c-1.74 0-3.41.81-4.5 2.09C10.91 3.81 9.24 3 7.5 3 4.42 3 2 5.42 2 8.5c0 3.78 3.4 6.86 8.55 11.54L12 21.35l1.45-1.32C18.6 15.36 22 12.28 22 8.5 22 5.42 19.58 3 16.5 3zm-4.4 15.55l-.1.1-.1-.1C7.14 14.24 4 11.39 4 8.5 4 6.5 5.5 5 7.5 5c1.54 0 3.04.99 3.57 2.36h1.87C13.46 5.99 14.96 5 16.5 5c2 0 3.5 1.5 3.5 3.5 0 2.89-3.14 5.74-7.9 10.05z',
  timer:
    'M15 1H9v2h6V1zm-4 13h2V8h-2v6zm8.03-6.61l1.42-1.42c-.43-.51-.9-.99-1.41-1.41l-1.42 1.42C16.07 4.74 14.12 4 12 4c-4.97 0-9 4.03-9 9s4.02 9 9 9 9-4.03 9-9c0-2.12-.74-4.07-1.97-5.61zM12 20c-3.87 0-7-3.13-7-7s3.13-7 7-7 7 3.13 7 7-3.13 7-7 7z',
  quieter: 'M18.5 12c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM5 9v6h4l5 5V4L9 9H5z',
  louder:
    'M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z',
  list: 'M3 13h2v-2H3v2zm0 4h2v-2H3v2zm0-8h2V7H3v2zm4 4h14v-2H7v2zm0 4h14v-2H7v2zM7 7v2h14V7H7z',
  star: 'M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z',
  listened: 'M12 1c-4.97 0-9 4.03-9 9v7c0 1.66 1.34 3 3 3h3v-8H5v-2c0-3.87 3.13-7 7-7s7 3.13 7 7v2h-4v8h3c1.66 0 3-1.34 3-3v-7c0-4.97-4.03-9-9-9z',
  genre:
    'M21.41 11.58l-9-9C12.05 2.22 11.55 2 11 2H4c-1.1 0-2 .9-2 2v7c0 .55.22 1.05.59 1.42l9 9c.36.36.86.58 1.41.58.55 0 1.05-.22 1.41-.59l7-7c.37-.36.59-.86.59-1.41 0-.55-.23-1.06-.59-1.42zM5.5 7C4.67 7 4 6.33 4 5.5S4.67 4 5.5 4 7 4.67 7 5.5 6.33 7 5.5 7z',
  globe:
    'M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 17.93c-3.95-.49-7-3.85-7-7.93 0-.62.08-1.21.21-1.79L9 15v1c0 1.1.9 2 2 2v1.93zm6.9-2.54c-.26-.81-1-1.39-1.9-1.39h-1v-3c0-.55-.45-1-1-1H8v-2h2c.55 0 1-.45 1-1V7h2c1.1 0 2-.9 2-2v-.41c2.93 1.19 5 4.06 5 7.41 0 2.08-.8 3.97-2.1 5.39z',
  search:
    'M15.5 14h-.79l-.28-.27C15.41 12.59 16 11.11 16 9.5 16 5.91 13.09 3 9.5 3S3 5.91 3 9.5 5.91 16 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z',
  back: 'M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z',
  radio:
    'M3.24 6.15C2.51 6.43 2 7.17 2 8v12c0 1.1.89 2 2 2h16c1.11 0 2-.9 2-2V8c0-1.11-.89-2-2-2H8.3l8.26-3.34L15.88 1 3.24 6.15zM7 20c-1.66 0-3-1.34-3-3s1.34-3 3-3 3 1.34 3 3-1.34 3-3 3zm13-8h-2v-2h-2v2H4V8h16v4z',
  off: 'M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zM4 12c0-4.42 3.58-8 8-8 1.85 0 3.55.63 4.9 1.69L5.69 16.9C4.63 15.55 4 13.85 4 12zm8 8c-1.85 0-3.55-.63-4.9-1.69L18.31 7.1C19.37 8.45 20 10.15 20 12c0 4.42-3.58 8-8 8z',
}

export function Icon({ name, size, color }: { name: string; size: number; color?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={`w-[${size}px] h-[${size}px] shrink-0`}>
      <path d={ICONS[name] || ICONS.radio} fill={color || 'currentColor'} />
    </svg>
  )
}

// ---------------------------------------------------------------- a station's tile

// The letters a tile shows for a station: the first letters of its first two
// words that are words ("Jazz London Radio": JL), else its first two.
export function initialsOf(name: string) {
  const words = String(name || '')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .split(/\s+/)
    .filter((word) => word)
  if (!words.length) return '?'
  const letters = words.length > 1 ? words[0][0] + words[1][0] : words[0].slice(0, 2)
  return letters.toUpperCase()
}
// The same station always gets the same tile color.
export function tileColor(t: Theme, name: string) {
  let hash = 7
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0
  return t.tiles[hash % t.tiles.length]
}

// A station's picture: its initials on a color, and over them the station's
// own picture (`favicon`, fetched from the station's site at this size) when
// pictures are on. A picture that cannot be fetched or read draws nothing,
// and the initials show.
export function Tile({ t, station, size, pictures }: { t: Theme; station: Station; size: number; pictures: boolean }) {
  const color = tileColor(t, station.n)
  const letters = initialsOf(station.n)
  const radius = Math.round(size * 0.16)
  // The station's own picture over the whole tile: the initials show where
  // it has not come, failed or is see-through.
  return (
    <div className={`relative shrink-0 w-[${size}px] h-[${size}px] rounded-[${radius}px] bg-[${color}] flex items-center justify-center`}>
      <span className={`text-[${Math.round(size * (letters.length > 1 ? 0.38 : 0.46))}px] font-bold leading-none text-[${t.tileText(color)}]`}>{letters}</span>
      {pictures && station.f ? (
        <img
          src={station.f}
          className={`absolute left-0 top-0 w-[${size}px] h-[${size}px] rounded-[${radius}px] object-contain`}
        />
      ) : null}
    </div>
  )
}

// ---------------------------------------------------------------- the levels

// The sound's levels as bars (as many as fit), from the player's levels;
// `null` draws a still row of short bars, a stream with no levels to show.
// The levels are a part of the scene drawn by itself: a copy of the scene in
// a hole of Now playing (docs/scene-layouts.md "A part of the scene"), whose
// get() is levelsPart in app.tsx. It paints the spectrum as cells 30 times a
// second straight into the panel (frameos.pixels), and the rest of the
// screen runs only when it has something new to show. The hole is a whole
// number of cells, so the cells cover it.
export function LevelsHole({ app, t, width, height }: { app: any; t: Theme; width: number; height: number }) {
  const cell = Math.max(2, Math.round(width / 160))
  const w = Math.max(1, Math.floor(width / cell)) * cell
  const h = Math.max(1, Math.floor(height / cell)) * cell
  return (
    <div className={`flex shrink-0 self-center w-[${w}px] h-[${h}px]`}>
      <Scene id={app.frame.sceneId} part="levels" cell={cell} bg={t.bg} accent={t.accent} />
    </div>
  )
}

// The cells of the levels: a bar of three cells and a gap of one, as many as
// fit, each as tall as its share of the spectrum; 1 is the accent, 2 the
// accent dimmed (nothing heard yet), 0 the page. One array, used again.
let cellsKept: Uint8Array | null = null
export function levelCells(levels: number[] | null, cols: number, rows: number): Uint8Array {
  const size = cols * rows
  if (!cellsKept || cellsKept.length !== size) cellsKept = new Uint8Array(size)
  const cells = cellsKept
  cells.fill(0)
  const count = Math.max(1, ((cols + 1) / 4) | 0)
  const left = (cols - (count * 4 - 1)) >> 1
  const ink = levels && levels.length ? 1 : 2
  for (let i = 0; i < count; i++) {
    let v = 0.06
    if (levels && levels.length) v = Math.max(0.04, levels[Math.min(levels.length - 1, ((i * levels.length) / count) | 0)])
    const h = Math.max(1, Math.min(rows, Math.round(v * rows)))
    const x = Math.max(0, left + i * 4)
    for (let y = rows - h; y < rows; y++) {
      const at = y * cols + x
      cells[at] = ink
      if (x + 1 < cols) cells[at + 1] = ink
      if (x + 2 < cols) cells[at + 2] = ink
    }
  }
  return cells
}

// The palette of those cells: the page, the accent, and the accent at 45%
// over the page.
export function levelPalette(bg: string, accent: string): number[] {
  const page = parseInt(String(bg || '#000000').slice(1, 7), 16) || 0
  const ink = parseInt(String(accent || '#ffffff').slice(1, 7), 16) || 0
  let dim = 0
  for (let shift = 0; shift <= 16; shift += 8) {
    const a = (ink >> shift) & 255
    const b = (page >> shift) & 255
    dim |= ((b + (((a - b) * 45) / 100) | 0) & 255) << shift
  }
  return [page, ink, dim]
}

// ---------------------------------------------------------------- buttons

// A round button with an icon, the accent's when it is the main one.
export function IconButton({ t, icon, size, onClick, main, on }: { t: Theme; icon: string; size: number; onClick: () => void; main?: boolean; on?: boolean }) {
  const look = main ? `bg-[${t.accent}] text-[${t.onAccent}]` : on ? t.active : t.button
  return (
    <div onClick={onClick} className={`flex items-center justify-center rounded-full shrink-0 w-[${size}px] h-[${size}px] ${look}`}>
      <Icon name={icon} size={Math.round(size * (main ? 0.52 : 0.5))} />
    </div>
  )
}

// A rounded button with an icon and words.
export function Pill({ t, icon, text, size, onClick, on }: { t: Theme; icon?: string; text: string; size: number; onClick?: () => void; on?: boolean }) {
  return (
    <div
      onClick={onClick}
      className={`flex items-center shrink-0 gap-[${Math.round(size * 0.35)}px] rounded-full px-[${Math.round(size * 0.8)}px] h-[${Math.round(size * 2.3)}px] ${on ? t.active : t.button}`}
    >
      {icon ? <Icon name={icon} size={Math.round(size * 1.2)} /> : null}
      {text ? <span className={`text-[${size}px] font-semibold truncate`}>{text}</span> : null}
    </div>
  )
}

// A line that says something went wrong, or what a setting did.
export function Banner({ t, text, size }: { t: Theme; text: string; size: number }) {
  return (
    <div className={`rounded-[${Math.round(size * 0.6)}px] px-[${Math.round(size * 0.8)}px] py-[${Math.round(size * 0.45)}px] ${t.banner}`}>
      <span className={`text-[${size}px] leading-tight`}>{text}</span>
    </div>
  )
}

// A clock time, 24 hours ("23:05"): the frame's own zone.
export function clockAt(ms: number) {
  const d = new Date(ms)
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`
}
