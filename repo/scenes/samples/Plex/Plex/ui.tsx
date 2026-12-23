// What the library browser looks like: its three looks (a screen, color
// e-paper, a panel without color), a poster with its marks, a progress bar,
// the QR code and the icons. app.tsx decides what to show; this only draws.

// ---------------------------------------------------------------- sizes

// Lengths are written for a panel about 480 px on its shorter side and made
// smaller below that. A big panel gets bigger through the frame's render
// scale, never here.
// The frame's scale has divided W and H: shrunk by those, a scene takes back the
// scale its owner set. So they shrink by the panel's own size, and grow with
// the scale for as long as `need` (w by h px at full size) has room.
// Never smaller on the glass than at scale 1.
export function measures(W: number, H: number, scale = 1, need = [240, 240]) {
  const short = Math.min(W, H)
  const least = Math.max(0.55 / scale, Math.min(1, short / 480))
  const unit = Math.max(least, Math.min(1, (short * scale) / 480, W / need[0], H / need[1]))
  // Words never go below 11 px, however small the panel.
  return { W, H, unit, px: (n: number) => Math.max(1, Math.round(n * unit)), fs: (n: number) => Math.max(Math.ceil(11 / scale), Math.round(n * unit)) }
}
export type Measures = ReturnType<typeof measures>

// ---------------------------------------------------------------- looks

export type Look = {
  kind: 'screen' | 'ink' | 'mono'
  page: string
  text: string
  muted: string
  card: string
  slot: string
  button: string
  primary: string
  accent: string
  accentFill: string
  warn: string
  ring: string
  track: string
  bar: string
  badge: string
  qr: string
  backdrop: boolean
}

// A screen: a dark room with an amber accent, the backdrops of what plays.
const SCREEN: Look = {
  kind: 'screen',
  page: 'bg-gradient-to-b from-[#111318] to-[#1b1e26] text-[#f4f4f5]',
  text: 'text-[#f4f4f5]',
  muted: 'text-[#a1a1aa]',
  card: 'bg-[#22262f]',
  slot: 'bg-[#2a2f3a] text-[#71717a]',
  button: 'bg-[#2c313c] text-[#f4f4f5] active:bg-[#3a4150]',
  primary: 'bg-[#f2b33d] text-[#14161b] active:bg-[#d99a22]',
  accent: 'text-[#f2b33d]',
  accentFill: 'bg-[#f2b33d]',
  warn: 'bg-[#4a2324] text-[#fde2e1]',
  ring: 'border-[#f2b33d]',
  track: 'bg-[#3f4451]',
  bar: '#f2b33d',
  badge: 'bg-[#f2b33d] text-[#14161b]',
  qr: 'bg-white',
  backdrop: true,
}
// Color e-paper: black, white and the inks, nothing in between for words.
const INK: Look = {
  kind: 'ink',
  page: 'bg-black text-white',
  text: 'text-white',
  muted: 'text-white',
  card: 'bg-black border-2 border-white',
  slot: 'bg-black border-2 border-white text-white',
  button: 'bg-black text-white border-2 border-white',
  primary: 'bg-[#ffff00] text-black',
  accent: 'text-[#ffff00]',
  accentFill: 'bg-[#ffff00]',
  warn: 'bg-[#ff0000] text-white',
  ring: 'border-[#ffff00]',
  track: 'bg-white',
  bar: '#ffff00',
  badge: 'bg-[#ffff00] text-black',
  qr: 'bg-white',
  backdrop: false,
}
// No color (or Contrast set to high): black on white, no greys for words.
const MONO: Look = {
  kind: 'mono',
  page: 'bg-white text-black',
  text: 'text-black',
  muted: 'text-black',
  card: 'bg-white border-2 border-black',
  slot: 'bg-white border-2 border-black text-black',
  button: 'bg-white text-black border-2 border-black',
  primary: 'bg-black text-white',
  accent: 'text-black',
  accentFill: 'bg-black',
  warn: 'bg-black text-white',
  ring: 'border-black',
  track: 'bg-white border border-black',
  bar: '#000000',
  badge: 'bg-black text-white',
  qr: 'bg-white border-2 border-black',
  backdrop: false,
}

export function lookOf(app): Look {
  const contrast = String(app.state.contrast || 'auto')
  if (contrast === 'high' || (contrast === 'auto' && app.frame.color === false)) return MONO
  if (contrast === 'color') return SCREEN
  return app.frame.paper === true ? INK : SCREEN
}

// ---------------------------------------------------------------- words for numbers

export function clockOf(ms: number) {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
// 1:42:05 or 42:05, as a player shows it.
export function timeOf(ms: number) {
  const all = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(all / 3600)
  const m = Math.floor((all % 3600) / 60)
  const sec = String(all % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`
}
// "1 h 52 min", "48 min".
export function lengthOf(ms: number) {
  const minutes = Math.round(ms / 60000)
  if (!minutes) return ''
  return minutes >= 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60 ? `${minutes % 60} min` : ''}`.trim() : `${minutes} min`
}

// ---------------------------------------------------------------- icons

// Line icons on a 24 px grid, drawn in the color of the text around them.
const LINES: Record<string, string> = {
  back: 'M14.5 5.5L8 12l6.5 6.5',
  left: 'M14.5 5.5L8 12l6.5 6.5',
  right: 'M9.5 5.5L16 12l-6.5 6.5',
  play: 'M8 5.5v13l10.5-6.5z',
  pause: 'M8.5 5.5v13M15.5 5.5v13',
  stop: 'M7 7h10v10H7z',
  grid: 'M4 4h6.5v6.5H4zM13.5 4H20v6.5h-6.5zM4 13.5h6.5V20H4zM13.5 13.5H20V20h-6.5z',
  film: 'M4 5h16v14H4zM8 5v14M16 5v14M4 9.5h4M4 14.5h4M16 9.5h4M16 14.5h4',
  tv: 'M3.5 6.5h17v11h-17zM9 20.5h6M12 17.5v3M8.5 3l3.5 3.5L15.5 3',
  music: 'M9 17.5V6l10-2v11.5M9 17.5a2.5 2.5 0 1 1-5 0a2.5 2.5 0 0 1 5 0zM19 15.5a2.5 2.5 0 1 1-5 0a2.5 2.5 0 0 1 5 0z',
  photo: 'M4 6h16v12H4zM4 15l4.5-4.5L13 15l2.5-2.5L20 17M15.5 9.5h.01',
  user: 'M12 12a4 4 0 1 0 0-8a4 4 0 0 0 0 8zM4.5 20.5a7.5 7.5 0 0 1 15 0',
  screen: 'M3.5 5h17v11h-17zM8 20h8M12 16v4',
  refresh: 'M20 11.5a8 8 0 1 0-2.3 5.6M20 4.5v7h-7',
  offline: 'M3 3l18 18M8.6 16.4a5 5 0 0 1 6.8 0M5 12.9a10 10 0 0 1 4.6-2.6M19 12.9a10 10 0 0 0-2.7-1.9M12 20h.01',
  server: 'M4 4.5h16v6H4zM4 13.5h16v6H4zM7.5 7.5h.01M7.5 16.5h.01',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  link: 'M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1',
  star: 'M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.8L12 16.8l-5.2 2.8 1-5.8-4.3-4.1 5.9-.8z',
  clock: 'M12 3a9 9 0 1 0 0 18a9 9 0 0 0 0-18zM12 7.5V12l3 2',
  lock: 'M6 11h12v9H6zM8.5 11V8a3.5 3.5 0 0 1 7 0v3',
}
export function Icon({ name, size, className }: { name: string; size: number; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={`w-[${size}px] h-[${size}px] shrink-0 ${className || ''}`}>
      <path d={LINES[name] || LINES.film} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}
export const iconOfType = (type: string) =>
  type === 'show' || type === 'season' || type === 'episode' ? 'tv' : type === 'artist' || type === 'album' || type === 'track' ? 'music' : type === 'photo' ? 'photo' : 'film'

// ---------------------------------------------------------------- a poster

// A poster: its title on a card until the picture is in (and where there is
// none), the picture over it, and the marks Plex's apps put on one: what is
// not watched yet (a corner, or a show's count of episodes left) and how far
// along a title is.
export type PosterProps = {
  look: Look
  url: string
  w: number
  h: number
  title: string
  icon: string
  progress: number
  unwatched: number
  corner: boolean
  focused: boolean
  px: (n: number) => number
}
export function Poster(p: PosterProps) {
  const { look, w, h, px } = p
  const edge = p.focused ? px(4) : 0
  const bar = Math.max(3, px(5))
  return (
    <div className={`relative w-[${w}px] h-[${h}px] shrink-0`}>
      <div className={`absolute left-0 top-0 w-[${w}px] h-[${h}px] overflow-hidden flex flex-col items-center justify-center gap-[${px(6)}px] p-[${px(8)}px] ${look.slot}`}>
        <Icon name={p.icon} size={Math.max(14, Math.round(w * 0.26))} />
        <span className={`text-[${Math.max(10, Math.round(w * 0.12))}px] text-center leading-tight line-clamp-3`}>{p.title}</span>
      </div>
      {p.url ? <img src={p.url} className={`absolute left-0 top-0 w-[${w}px] h-[${h}px] object-cover`} /> : null}
      {p.corner ? (
        <svg viewBox="0 0 24 24" className={`absolute right-0 top-0 w-[${px(22)}px] h-[${px(22)}px]`}>
          <path d="M0 0H24V24z" fill={look.bar} />
        </svg>
      ) : null}
      {p.unwatched > 0 ? (
        <div className={`absolute right-[${px(5)}px] top-[${px(5)}px] min-w-[${px(22)}px] h-[${px(22)}px] px-[${px(5)}px] flex items-center justify-center rounded-full ${look.badge}`}>
          <span className={`text-[${Math.max(11, px(13))}px] font-bold`}>{String(p.unwatched)}</span>
        </div>
      ) : null}
      {p.progress > 0 ? (
        <div className={`absolute left-0 bottom-0 w-[${w}px] h-[${bar}px] ${look.kind === 'mono' ? 'bg-white' : 'bg-black'}`}>
          <div className={`h-[${bar}px] w-[${Math.max(2, Math.round(w * Math.min(1, p.progress)))}px] ${look.accentFill}`} />
        </div>
      ) : null}
      {edge ? <div className={`absolute left-0 top-0 w-[${w}px] h-[${h}px] border-[${edge}px] ${look.ring}`} /> : null}
    </div>
  )
}

// A bar of how far along something is.
export function Progress({ look, width, height, part }: { look: Look; width: number; height: number; part: number }) {
  const done = Math.max(0, Math.min(1, part))
  return (
    <div className={`w-[${width}px] h-[${height}px] rounded-full ${look.track}`}>
      <div className={`h-[${height}px] w-[${Math.max(height, Math.round(width * done))}px] rounded-full ${look.accentFill}`} />
    </div>
  )
}

// A ring of how far along something is, round the rim of a round panel.
export function Ring({ look, size, stroke, part }: { look: Look; size: number; stroke: number; part: number }) {
  const r = size / 2 - stroke / 2
  const c = size / 2
  const done = Math.max(0, Math.min(0.9999, part))
  const angle = done * 2 * Math.PI
  const x = Math.round((c + r * Math.sin(angle)) * 10) / 10
  const y = Math.round((c - r * Math.cos(angle)) * 10) / 10
  const track = look.kind === 'screen' ? '#3f4451' : look.kind === 'ink' ? '#ffffff' : '#000000'
  return (
    <svg viewBox={`0 0 ${size} ${size}`} className={`absolute left-0 top-0 w-[${size}px] h-[${size}px]`}>
      <circle cx={c} cy={c} r={r} fill="none" stroke={track} strokeWidth={look.kind === 'screen' ? stroke : 2} />
      {done > 0.002 ? (
        <path d={`M${c} ${c - r}A${r} ${r} 0 ${done > 0.5 ? 1 : 0} 1 ${x} ${y}`} fill="none" stroke={look.bar} strokeWidth={stroke} strokeLinecap="round" />
      ) : null}
    </svg>
  )
}

// ---------------------------------------------------------------- the QR code

// A code for a phone, on white, each module a whole number of the panel's
// pixels so its edges stay sharp.
export function QrCode({ look, text, most, scale }: { look: Look; text: string; most: number; scale: number }) {
  const code = frameos.qr(text)
  if (!code) return null
  const modules = code.size + 4
  const n = Math.max(1, Math.floor((most * scale) / modules))
  const side = Math.round((n * modules) / scale)
  return (
    <div className={`p-[3px] rounded-[8px] shrink-0 ${look.qr}`}>
      <svg viewBox={`-2 -2 ${modules} ${modules}`} className={`w-[${side}px] h-[${side}px]`}>
        <path d={code.path} fill="#000" />
      </svg>
    </div>
  )
}

// ---------------------------------------------------------------- a round panel

// The largest square inside a round panel's circle, a bezel's 12 px in.
export const squareInCircle = (W: number, H: number) => Math.floor((Math.min(W, H) / 2 - 12) * Math.SQRT2)

export function InCircle({ look, W, H, side, children }: { look: Look; W: number; H: number; side: number; children: any }) {
  return (
    <div className={`relative w-[${W}px] h-[${H}px] ${look.page}`}>
      <div className={`absolute left-[${Math.floor((W - side) / 2)}px] top-[${Math.floor((H - side) / 2)}px] w-[${side}px] h-[${side}px]`}>{children}</div>
    </div>
  )
}
