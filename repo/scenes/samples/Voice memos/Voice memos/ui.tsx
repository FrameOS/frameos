// The scene's looks and drawing pieces: sizes from the panel, the themes,
// line icons, the record button, the level meter and the progress bar.

// Sizes are written for a panel about 480 px on its shorter side, smaller
// below it, never larger. Below it is the panel's own size, not W and H,
// which the frame's scale has divided: shrunk by those, the scene took back
// whatever scale its owner set. Only where there is no room left for the list
// (under 200 by 225 px) do they stop growing.
export function sizesOf(W: number, H: number, scale = 1) {
  const short = Math.min(W, H)
  const room = Math.min(W / 200, H / 225)
  const k = Math.min(room, Math.max(0.6, Math.min(1, (short * scale) / 480)))
  return sized(W, H, k)
}
const sized = (W: number, H: number, k: number) => ({ W, H, k, s: (px: number) => Math.max(1, Math.round(px * k)) })
export type Sizes = ReturnType<typeof sizesOf>

// Smaller where what needs `w` by `h` px at full size has less room.
export const fitted = (z: Sizes, room: number, w: number, tall: number, h: number): Sizes => sized(z.W, z.H, Math.min(z.k, room / w, tall / h))

// The square inside a round panel's circle, 12 px in from the rim.
export const insideCircle = (W: number, H: number) => Math.floor((Math.min(W, H) / 2 - 12) * Math.SQRT2)

// ---------------------------------------------------------------- looks

export type Theme = {
  page: string
  card: string
  muted: string
  // A row the keys are on, or the memo open.
  sel: string
  button: string
  // The one button that does it (play).
  primary: string
  // The record button's red, and words in it.
  rec: string
  recText: string
  // A note: what is missing, what went wrong.
  banner: string
  field: string
  star: string
  // Colors for drawings: the ink, a track under it, the record red, the
  // ground the record button stands on.
  ink: string
  track: string
  red: string
  ground: string
  // Drawn in inks (e-paper): no greys, nothing thin.
  paper: boolean
}

const DARK: Theme = {
  page: 'bg-[#111214] text-[#f4f4f5]',
  card: 'bg-[#1c1d21]',
  muted: 'text-[#9b9ea6]',
  sel: 'bg-[#2c2e35]',
  button: 'bg-[#26272d] text-[#f4f4f5] active:bg-[#34363e]',
  primary: 'bg-[#f4f4f5] text-[#111214] active:bg-[#d4d4d8]',
  rec: 'bg-[#ff453a]',
  recText: 'text-[#ff6b61]',
  banner: 'bg-[#2e2716] text-[#fcd77a]',
  field: 'bg-[#111214] focus:bg-[#26272d] placeholder:text-[#6b6e76]',
  star: 'text-[#ffcc4d]',
  ink: '#f4f4f5',
  track: '#3a3c44',
  red: '#ff453a',
  ground: '#1c1d21',
  paper: false,
}
const LIGHT: Theme = {
  page: 'bg-[#f4f3ef] text-[#17181b]',
  card: 'bg-[#ffffff]',
  muted: 'text-[#6b6d73]',
  sel: 'bg-[#e4e2dc]',
  button: 'bg-[#e8e6e0] text-[#17181b] active:bg-[#d8d6cf]',
  primary: 'bg-[#17181b] text-[#ffffff] active:bg-[#3a3b40]',
  rec: 'bg-[#e5372c]',
  recText: 'text-[#cf2d23]',
  banner: 'bg-[#fff1c9] text-[#6b4600]',
  field: 'bg-[#f4f3ef] focus:bg-[#e8e6e0] placeholder:text-[#9a9ca2]',
  star: 'text-[#d99a00]',
  ink: '#17181b',
  track: '#d9d7d0',
  red: '#e5372c',
  ground: '#ffffff',
  paper: false,
}
// E-paper in color: black on white, the record button in the panel's red.
const INK: Theme = {
  page: 'bg-[#ffffff] text-[#000000]',
  card: 'bg-[#ffffff] border-2 border-[#000000]',
  muted: 'text-[#000000]',
  sel: 'bg-[#000000] text-[#ffffff]',
  button: 'bg-[#ffffff] text-[#000000] border-2 border-[#000000]',
  primary: 'bg-[#000000] text-[#ffffff]',
  rec: 'bg-[#ff0000]',
  recText: 'text-[#ff0000]',
  banner: 'bg-[#ffffff] text-[#000000] border-2 border-[#000000]',
  field: 'bg-[#ffffff] border-2 border-[#000000]',
  star: 'text-[#000000]',
  ink: '#000000',
  track: '#ffffff',
  red: '#ff0000',
  ground: '#ffffff',
  paper: true,
}
// No color on the panel, or asked for: black and white only.
const HIGH: Theme = { ...INK, rec: 'bg-[#000000]', recText: 'text-[#000000]', red: '#000000' }
// High contrast on a screen: black and white, still a screen's look.
const HIGH_SCREEN: Theme = { ...HIGH, paper: false, track: '#000000' }

export const THEME_NAMES = ['dark', 'light']
export function themeOf(app: any): Theme {
  const contrast = String(app.state.contrast || 'auto')
  const paper = app.frame.paper === true
  if (contrast === 'high' || (contrast === 'auto' && app.frame.color === false)) return paper ? HIGH : HIGH_SCREEN
  if (paper) return INK
  return String(app.state.theme || 'dark') === 'light' ? LIGHT : DARK
}

// ---------------------------------------------------------------- icons

// Line icons in a 24 px box, drawn in the text color; the filled ones in it
// too.
const LINES: Record<string, string> = {
  mic: 'M12 3a3 3 0 0 1 3 3v5a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3zM5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7',
  back: 'M15 5l-7 7 7 7',
  trash: 'M4 7h16M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13M10 11v5.5M14 11v5.5',
  speaker: 'M4 9.5h3.5L12 5.5v13l-4.5-4H4zM15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11',
  speakerOff: 'M4 9.5h3.5L12 5.5v13l-4.5-4H4zM16 9.5l5 5M21 9.5l-5 5',
  minus: 'M6 12h12',
  plus: 'M6 12h12M12 6v12',
  close: 'M6 6l12 12M18 6L6 18',
  note: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 8v5M12 16.5v.5',
  replay: 'M5 12a7 7 0 1 0 2-4.9M5 4v4h4',
  ahead: 'M19 12a7 7 0 1 1-2-4.9M19 4v4h-4',
}
const FILLED: Record<string, string> = {
  play: 'M8 5.2v13.6c0 .8.9 1.3 1.6.8l10.2-6.8c.6-.4.6-1.2 0-1.6L9.6 4.4C8.9 3.9 8 4.4 8 5.2z',
  pause: 'M6.5 5h3.5v14H6.5zM14 5h3.5v14H14z',
  star: 'M12 3.2l2.7 5.6 6.1.8-4.5 4.3 1.1 6.1L12 17.1 6.6 20l1.1-6.1-4.5-4.3 6.1-.8z',
}
// A star's outline, for a memo that is not a favorite.
const STAR_LINE = FILLED.star

export function Icon({ name, size, className }: { name: string; size: number; className?: string }) {
  const filled = FILLED[name]
  return (
    <svg viewBox="0 0 24 24" className={`w-[${size}px] h-[${size}px] ${className || ''}`}>
      {filled ? (
        <path d={filled} fill="currentColor" />
      ) : (
        <path d={name === 'starLine' ? STAR_LINE : LINES[name] || LINES.note} fill="none" stroke="currentColor" strokeWidth={2}
          strokeLinecap="round" strokeLinejoin="round" />
      )}
    </svg>
  )
}

// Ten seconds back or on: a turning arrow round "10".
export function Skip({ ahead, size }: { ahead: boolean; size: number }) {
  return (
    <svg viewBox="0 0 24 24" className={`w-[${size}px] h-[${size}px]`}>
      <path d={ahead ? LINES.ahead : LINES.replay} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" />
      <text x={12} y={15.2} fontSize={7.5} fontWeight="bold" textAnchor="middle" fill="currentColor">10</text>
    </svg>
  )
}

// ---------------------------------------------------------------- the record button

// A ring round a red dot; while it records, round a red square. `lit`: the
// frame's keys are on it.
export function RecordDisc({ t, D, recording, lit }: { t: Theme; D: number; recording: boolean; lit?: boolean }) {
  const c = D / 2
  const ring = Math.max(3, D * 0.06)
  const inner = recording ? D * 0.2 : D * 0.36
  const corner = recording ? D * 0.05 : inner
  return (
    <svg viewBox={`0 0 ${D} ${D}`} className={`w-[${D}px] h-[${D}px]`}>
      <circle cx={c} cy={c} r={c - ring / 2} fill={t.ground} stroke={lit ? t.red : t.ink} strokeWidth={lit ? ring * 1.6 : ring} />
      <rect x={c - inner} y={c - inner} width={inner * 2} height={inner * 2} rx={corner} fill={t.red} />
    </svg>
  )
}

// ---------------------------------------------------------------- the level meter

// The sound coming in, as bars, the newest on the right, mirrored about the
// middle. `levels` are 0 to 1.
export function Bars({ t, levels, w, h }: { t: Theme; levels: number[]; w: number; h: number }) {
  const n = Math.max(8, Math.min(48, Math.floor(w / 9)))
  const pitch = w / n
  const bar = Math.max(2, Math.round(pitch * 0.55))
  const mid = h / 2
  const shown = levels.slice(-n)
  const pad = n - shown.length
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className={`w-[${w}px] h-[${h}px]`}>
      {Array.from({ length: n }, (_, i) => {
        const level = i < pad ? 0 : shown[i - pad]
        const half = Math.max(bar / 2, Math.round(Math.sqrt(Math.max(0, level)) * (mid - 2)))
        const x = Math.round(i * pitch + (pitch - bar) / 2)
        return <rect x={x} y={Math.round(mid - half)} width={bar} height={Math.round(half * 2)} rx={bar / 2} fill={i < pad ? t.track : t.red} />
      })}
    </svg>
  )
}

// The same along a round panel's rim: a tick a level, the newest at the
// top, the older ones going round clockwise.
export function RimMeter({ t, levels, D }: { t: Theme; levels: number[]; D: number }) {
  const n = 60
  const c = D / 2
  const outer = c - 10
  const most = D * 0.09
  const shown = levels.slice(-n)
  return (
    <svg viewBox={`0 0 ${D} ${D}`} className={`w-[${D}px] h-[${D}px]`}>
      {Array.from({ length: n }, (_, i) => {
        const level = i < shown.length ? shown[shown.length - 1 - i] : 0
        const a = (i / n) * Math.PI * 2
        const long = Math.max(3, Math.sqrt(level) * most)
        const sx = Math.sin(a)
        const cy = -Math.cos(a)
        return (
          <line x1={Math.round((c + sx * outer) * 10) / 10} y1={Math.round((c + cy * outer) * 10) / 10}
            x2={Math.round((c + sx * (outer - long)) * 10) / 10} y2={Math.round((c + cy * (outer - long)) * 10) / 10}
            stroke={i < shown.length ? t.red : t.track} strokeWidth={4} strokeLinecap="round" />
        )
      })}
    </svg>
  )
}

// ---------------------------------------------------------------- progress

// How far a memo has played, as a bar with a knob.
export function Track({ t, w, h, share }: { t: Theme; w: number; h: number; share: number }) {
  const r = h / 2
  const x = Math.round(r + Math.max(0, Math.min(1, share)) * (w - 2 * r))
  const line = Math.max(3, Math.round(h / 4))
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className={`w-[${w}px] h-[${h}px]`}>
      <rect x={r} y={r - line / 2} width={w - 2 * r} height={line} rx={line / 2} fill={t.track} stroke={t.paper ? t.ink : 'none'} strokeWidth={t.paper ? 1.5 : 0} />
      <rect x={r} y={r - line / 2} width={Math.max(0, x - r)} height={line} rx={line / 2} fill={t.ink} />
      <circle cx={x} cy={r} r={r * 0.8} fill={t.ink} />
    </svg>
  )
}

// The same along a round panel's rim, from the top, clockwise.
export function RimTrack({ t, D, share }: { t: Theme; D: number; share: number }) {
  const c = D / 2
  const r = c - 12
  const a = Math.max(0, Math.min(0.9999, share)) * Math.PI * 2
  const x = Math.round((c + r * Math.sin(a)) * 10) / 10
  const y = Math.round((c - r * Math.cos(a)) * 10) / 10
  return (
    <svg viewBox={`0 0 ${D} ${D}`} className={`w-[${D}px] h-[${D}px]`}>
      <circle cx={c} cy={c} r={r} fill="none" stroke={t.paper ? t.ink : t.track} strokeWidth={t.paper ? 2 : 6} />
      {share > 0 ? <path d={`M${c} ${c - r}A${r} ${r} 0 ${a > Math.PI ? 1 : 0} 1 ${x} ${y}`} fill="none" stroke={t.ink} strokeWidth={6} strokeLinecap="round" /> : null}
      <circle cx={x} cy={y} r={9} fill={t.ink} />
    </svg>
  )
}
