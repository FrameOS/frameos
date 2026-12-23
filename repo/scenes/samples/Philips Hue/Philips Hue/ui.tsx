// The pieces the lights are drawn with: the three looks (a screen, color
// e-paper, a panel without color), icons, switches, swatches, the
// brightness bar and ring, and a picture of the bridge. app.tsx decides
// what to show; this file only draws.
import { lightnessOf, mix } from './color'

// ---------------------------------------------------------------- sizes

// Lengths are written for about 480 px of the shorter side and made smaller
// on a smaller canvas; a big panel is made larger by the frame's render
// scale, not here. `corners`: how round the glass's corners are
// (context.cornerRadius), 0 on square glass.
export function sizing(W: number, H: number, corners = 0) {
  const k = Math.max(0.62, Math.min(1, Math.min(W, H) / 480))
  return { k, px: (n: number) => Math.max(1, Math.round(n * k)), corners }
}
export type Sizing = ReturnType<typeof sizing>

// ---------------------------------------------------------------- looks

// `screen`: a dark room with the lights' own colors glowing in it. `ink`:
// color e-paper, a white page with black words; a color shows only where it
// is big (a tile, a swatch, the brightness bar), where its dots of ink read
// as it. `mono`: black on white, a light that is on drawn black.
export type Theme = {
  look: 'screen' | 'ink' | 'mono'
  page: string
  ground: string
  ink: string
  muted: string
  card: string
  cardEdge: string
  button: string
  primary: string
  banner: string
  track: string
  accent: string
  off: string
}

const SCREEN: Theme = {
  look: 'screen',
  page: 'bg-gradient-to-b from-[#0d0c12] to-[#18151f] text-[#f6f3f8]',
  ground: '#121017',
  ink: '#f6f3f8',
  muted: 'text-[#a7a2b2]',
  card: 'bg-[#1e1b26] text-[#f6f3f8]',
  cardEdge: '',
  button: 'bg-[#2b2734] text-[#f6f3f8] active:bg-[#3b3646]',
  primary: 'bg-[#f6f3f8] text-[#121017] active:bg-[#d9d4e0]',
  banner: 'bg-[#3d1f26] text-[#ffdadf]',
  track: '#2b2734',
  accent: '#ffb547',
  off: '#3a3644',
}
const INK: Theme = {
  look: 'ink',
  page: 'bg-white text-black',
  ground: '#ffffff',
  ink: '#000000',
  muted: 'text-black',
  card: 'bg-white text-black border-2 border-black',
  cardEdge: 'border-2 border-black',
  button: 'bg-white text-black border-2 border-black',
  primary: 'bg-black text-white',
  banner: 'bg-[#ff0000] text-white',
  track: '#ffffff',
  accent: '#000000',
  off: '#ffffff',
}
const MONO: Theme = {
  ...INK,
  look: 'mono',
  banner: 'bg-black text-white',
}

export function themeOf(app): Theme {
  const contrast = String(app.state.contrast || 'auto')
  if (contrast === 'high' || (contrast === 'auto' && app.frame.color === false)) return MONO
  return app.frame.paper === true ? INK : SCREEN
}

// A color as the look shows it: as it is, or black where there is no color.
export const shown = (t: Theme, color: string | null) => (color === null ? t.off : t.look === 'mono' ? '#000000' : color)
// Words on a color: black on a light one, white on a dark one.
export const wordsOn = (color: string) => (lightnessOf(color) > 0.36 ? '#121017' : '#ffffff')
// A background of colors, left to right or corner to corner.
export function fillOf(colors: string[], dir = 'br') {
  if (!colors.length) return ''
  if (colors.length === 1) return `bg-[${colors[0]}]`
  if (colors.length === 2) return `bg-gradient-to-${dir} from-[${colors[0]}] to-[${colors[1]}]`
  return `bg-gradient-to-${dir} from-[${colors[0]}] via-[${colors[1]}] to-[${colors[colors.length - 1]}]`
}
// On a screen a tile's colors are deepened a little toward the night of the
// page, so its words keep their contrast and it glows rather than shouts.
export const deepened = (t: Theme, colors: string[]) => (t.look === 'screen' ? colors.map((c) => mix(c, t.ground, 0.18)) : colors)

// ---------------------------------------------------------------- icons

// Line icons in a 24 box, drawn in the color of the words around them.
const PATHS: Record<string, string> = {
  bulb: 'M9.5 18.5h5M10.5 21.5h3M12 2.5a6.5 6.5 0 0 0-4 11.6c.7.6 1.2 1.4 1.2 2.3v.1h5.6v-.1c0-.9.5-1.7 1.2-2.3A6.5 6.5 0 0 0 12 2.5z',
  power: 'M12 2.5v8.5M6.3 6.2a8.2 8.2 0 1 0 11.4 0',
  back: 'M14.5 18.5L8 12l6.5-6.5',
  sun: 'M12 8.2a3.8 3.8 0 1 0 0 7.6 3.8 3.8 0 1 0 0-7.6zM12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.6 1.6M17.1 17.1l1.6 1.6M5.3 18.7l1.6-1.6M17.1 6.9l1.6-1.6',
  refresh: 'M19.5 12.5a7.5 7.5 0 1 1-2.2-5.3M19.5 4v5h-5',
  alert: 'M12 3.5l9.5 16.5h-19zM12 10v4.5M12 17.2v.3',
  cut: 'M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 1 0 0-19zM5.3 5.3l13.4 13.4',
  network: 'M9.5 2.5h5v5h-5zM12 7.5v4M5 11.5h14M5 11.5v4M19 11.5v4M12 11.5v4M3 15.5h4v5H3zM10 15.5h4v5h-4zM17 15.5h4v5h-4z',
  lock: 'M5.5 10.5h13v10.5h-13zM8.5 10.5V7.8a3.5 3.5 0 0 1 7 0v2.7M12 14.5v2.5',
  search: 'M10.5 3.5a7 7 0 1 0 0 14 7 7 0 1 0 0-14zM15.5 15.5l5 5',
  spark: 'M12 2.5l2.1 6.4 6.4 2.1-6.4 2.1L12 19.5l-2.1-6.4L3.5 11l6.4-2.1z',
  check: 'M4.5 12.5l5 5 10-11',
  more: 'M9 5.5l6.5 6.5L9 18.5',
}
export function Icon({ name, size, color, className }: { name: string; size: number; color?: string; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={`w-[${size}px] h-[${size}px] ${className || ''}`}>
      <path d={PATHS[name] || PATHS.bulb} fill="none" stroke={color || 'currentColor'} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

// ---------------------------------------------------------------- controls

// An on and off switch, its knob right when on.
// `inverse`: on a black card (high contrast), white where it would be black.
export function Switch({ t, on, size, onClick, color, inverse }: { t: Theme; on: boolean; size: number; onClick?: () => void; color?: string; inverse?: boolean }) {
  const w = Math.round(size * 1.75)
  const knob = size - 6
  const lit = t.look === 'screen' ? color || t.accent : inverse ? '#ffffff' : '#000000'
  const track = on ? `bg-[${lit}]` : t.look === 'screen' ? `bg-[${t.track}]` : 'bg-white border-2 border-black'
  // A white knob on the light's color, dark only on a track nearly white.
  const knobColor = on ? (lightnessOf(lit) > 0.72 ? '#121017' : '#ffffff') : t.look === 'screen' ? '#8d889a' : '#000000'
  return (
    <div onClick={onClick} className={`relative w-[${w}px] h-[${size}px] rounded-full ${track}`}>
      <div className={`absolute top-[${on || t.look === 'screen' ? 3 : 1}px] left-[${on ? w - knob - 3 : t.look === 'screen' ? 3 : 1}px] w-[${knob}px] h-[${knob}px] rounded-full bg-[${knobColor}]`} />
    </div>
  )
}

// A round swatch of one color or a few (a scene, a room's lights). Off: a
// hollow circle.
export function Swatch({ t, colors, size, edge }: { t: Theme; colors: string[]; size: number; edge?: boolean }) {
  const round = `w-[${size}px] h-[${size}px] rounded-full`
  if (!colors.length) {
    return <div className={`${round} ${t.look === 'screen' ? `bg-[${t.off}]` : 'bg-white border-2 border-black'}`} />
  }
  if (t.look === 'mono') return <div className={`${round} bg-black`} />
  return <div className={`${round} ${fillOf(colors)} ${edge || t.look === 'ink' ? 'border-2 border-black' : ''}`} />
}

// A brightness bar: its track, and filled from its start (the bottom, or
// the left) as far as `level` (0 to 100) in the light's colors. Drawn as
// one SVG: the fill is the track's own rounded shape cut at the level. `id`
// names its gradient, which is the page's: one a bar.
export function LevelBar({ t, id, w, h, level, colors, vertical, radius }: { t: Theme; id: string; w: number; h: number; level: number; colors: string[]; vertical: boolean; radius: number }) {
  const T = vertical ? w : h
  const L = vertical ? h : w
  const r = Math.min(radius, T / 2, L / 2)
  const f = Math.max(0, Math.min(1, level / 100)) * L
  // (a across, b along from the start) to the SVG's x and y.
  const at = (a: number, b: number) => {
    const x = vertical ? a : b
    const y = vertical ? L - b : a
    return `${Math.round(x * 10) / 10} ${Math.round(y * 10) / 10}`
  }
  const arc = (a: number, b: number) => `A${r} ${r} 0 0 1 ${at(a, b)}`
  let d = ''
  if (f > 0.5) {
    if (f < r) {
      const inset = r - Math.sqrt(Math.max(0, r * r - (r - f) * (r - f)))
      d = `M${at(inset, f)}L${at(T - inset, f)}${arc(T - r, 0)}L${at(r, 0)}${arc(inset, f)}Z`
    } else if (f <= L - r) {
      d = `M${at(0, f)}L${at(T, f)}L${at(T, r)}${arc(T - r, 0)}L${at(r, 0)}${arc(0, r)}Z`
    } else {
      const inset = r - Math.sqrt(Math.max(0, r * r - (f - (L - r)) * (f - (L - r))))
      d = `M${at(inset, f)}L${at(T - inset, f)}${arc(T, L - r)}L${at(T, r)}${arc(T - r, 0)}L${at(r, 0)}${arc(0, r)}L${at(0, L - r)}${arc(inset, f)}Z`
    }
  }
  const stops = t.look === 'mono' ? ['#000000'] : colors.length ? colors : [t.accent]
  const [x1, y1] = vertical ? [0, L] : [0, 0]
  const [x2, y2] = vertical ? [0, Math.max(1, L - f)] : [Math.max(1, f), 0]
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className={`w-[${w}px] h-[${h}px]`}>
      {stops.length > 1 ? (
        <defs>
          <linearGradient id={id} gradientUnits="userSpaceOnUse" x1={x1} y1={y1} x2={x2} y2={y2}>
            {stops.map((color, i) => (
              <stop offset={i / (stops.length - 1)} stopColor={color} />
            ))}
          </linearGradient>
        </defs>
      ) : null}
      <rect x={t.look === 'screen' ? 0 : 1} y={t.look === 'screen' ? 0 : 1} width={t.look === 'screen' ? w : w - 2} height={t.look === 'screen' ? h : h - 2} rx={r} ry={r}
        fill={t.track} stroke={t.look === 'screen' ? 'none' : '#000000'} strokeWidth={t.look === 'screen' ? 0 : 2} />
      {d ? <path d={d} fill={stops.length > 1 ? `url(#${id})` : stops[0]} /> : null}
    </svg>
  )
}

// A ring round a round panel, lit clockwise from the top as far as `level`,
// with a knob where it ends.
export function LevelRing({ t, D, level, color, width }: { t: Theme; D: number; level: number; color: string; width: number }) {
  const c = D / 2
  const R = c - width / 2 - 2
  const f = Math.max(0, Math.min(1, level / 100))
  const point = (turn: number) => {
    const a = turn * 2 * Math.PI
    return `${Math.round((c + R * Math.sin(a)) * 10) / 10} ${Math.round((c - R * Math.cos(a)) * 10) / 10}`
  }
  const lit = t.look === 'mono' ? '#000000' : color
  const parts: any[] = [
    <circle cx={c} cy={c} r={R} fill="none" stroke={t.look === 'screen' ? t.track : '#000000'} strokeWidth={t.look === 'screen' ? width : 2} />,
  ]
  if (t.look === 'screen' && f > 0) {
    parts.push(
      <defs>
        <radialGradient id="hueRingGlow" gradientUnits="userSpaceOnUse" cx={c} cy={c} r={R}>
          <stop offset="0" stopColor={color} stopOpacity="0.22" />
          <stop offset="0.8" stopColor={color} stopOpacity="0.05" />
          <stop offset="1" stopColor={color} stopOpacity="0" />
        </radialGradient>
      </defs>,
      <circle cx={c} cy={c} r={R} fill="url(#hueRingGlow)" />,
    )
  }
  if (f >= 0.999) parts.push(<circle cx={c} cy={c} r={R} fill="none" stroke={lit} strokeWidth={width} />)
  else if (f > 0) parts.push(<path d={`M${point(0)}A${R} ${R} 0 ${f > 0.5 ? 1 : 0} 1 ${point(f)}`} fill="none" stroke={lit} strokeWidth={width} strokeLinecap="round" />)
  if (f > 0) {
    const [x, y] = point(f).split(' ').map(Number)
    parts.push(<circle cx={x} cy={y} r={width * 0.62} fill="#ffffff" stroke={t.look === 'screen' ? lit : '#000000'} strokeWidth={t.look === 'screen' ? width * 0.2 : 3} />)
  }
  return (
    <svg viewBox={`0 0 ${D} ${D}`} className={`absolute left-0 top-0 w-[${D}px] h-[${D}px]`}>
      {parts}
    </svg>
  )
}

// ---------------------------------------------------------------- the bridge

// A Hue Bridge as it stands on a shelf: a rounded square, the round link
// button in its middle, its three lights along the front. `calling` rings
// the button, to say: press this.
// The bridge drawing's own units: the picture is drawn at `size` pixels
// wide, whatever the panel, and keeps this shape.
const BRIDGE_W = 200
const BRIDGE_H = 170

export function BridgePicture({ t, size, calling }: { t: Theme; size: number; calling: boolean }) {
  const screen = t.look === 'screen'
  const body = screen ? '#eceaf0' : '#ffffff'
  const side = screen ? '#bdb9c6' : '#ffffff'
  const edge = screen ? '#8f8a9b' : '#000000'
  const ring = screen ? t.accent : t.look === 'ink' ? '#ff0000' : '#000000'
  return (
    <svg viewBox={`0 0 ${BRIDGE_W} ${BRIDGE_H}`} className={`w-[${size}px] h-[${Math.round((size * BRIDGE_H) / BRIDGE_W)}px]`}>
      {screen ? (
        <defs>
          <radialGradient id="hueBridgeHalo" gradientUnits="userSpaceOnUse" cx="100" cy="74" r="96">
            <stop offset="0" stopColor={t.accent} stopOpacity={calling ? 0.32 : 0.12} />
            <stop offset="1" stopColor={t.accent} stopOpacity="0" />
          </radialGradient>
        </defs>
      ) : null}
      {screen ? <circle cx="100" cy="74" r="96" fill="url(#hueBridgeHalo)" /> : null}
      <path d="M34 54c0-14 8-22 22-22h88c14 0 22 8 22 22v62c0 14-8 22-22 22H56c-14 0-22-8-22-22z" fill={side} stroke={edge} strokeWidth="2" />
      <path d="M34 46c0-14 8-22 22-22h88c14 0 22 8 22 22v58c0 14-8 22-22 22H56c-14 0-22-8-22-22z" fill={body} stroke={edge} strokeWidth="2" />
      {calling ? <circle cx="100" cy="74" r="44" fill="none" stroke={ring} strokeWidth="2.5" strokeOpacity={screen ? 0.45 : 1} /> : null}
      {calling ? <circle cx="100" cy="74" r="36" fill="none" stroke={ring} strokeWidth="3" strokeOpacity={screen ? 0.8 : 1} /> : null}
      <circle cx="100" cy="74" r="27" fill={screen ? '#ffffff' : '#ffffff'} stroke={edge} strokeWidth="2" />
      <circle cx="100" cy="74" r="19" fill="none" stroke={screen ? '#d4d0db' : '#000000'} strokeWidth="2" />
      <circle cx="84" cy="132" r="3.2" fill={screen ? '#5b9bff' : '#000000'} />
      <circle cx="100" cy="132" r="3.2" fill={screen ? '#5b9bff' : '#000000'} />
      <circle cx="116" cy="132" r="3.2" fill={screen ? '#5b9bff' : '#000000'} />
    </svg>
  )
}

// ---------------------------------------------------------------- a round panel

// On a round panel only the circle shows: a block of UI goes in the square
// inside it, a little in from the rim.
export const squareIn = (W: number, H: number) => Math.floor((Math.min(W, H) / 2 - 12) * Math.SQRT2)
export function InCircle({ t, W, H, children }: { t: Theme; W: number; H: number; children: any }) {
  const side = squareIn(W, H)
  return (
    <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
      <div className={`absolute left-[${(W - side) >> 1}px] top-[${(H - side) >> 1}px] w-[${side}px] h-[${side}px]`}>{children}</div>
    </div>
  )
}
