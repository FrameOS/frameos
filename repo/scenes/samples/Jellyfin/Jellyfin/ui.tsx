// The look of the Jellyfin scene and the small pieces it is drawn with.

// ------------------------------------------------------------------ sizes

export type Size = {
  W: number
  H: number
  u: number
  px: (n: number) => number
  fs: (n: number) => number
  wide: boolean
  round: boolean
  small: boolean
}

// Sizes are for a 480 px panel and shrink below it; a bigger panel shows more,
// never a zoomed copy (its render scale does the rest).
// The frame's scale has divided W and H: shrunk by those, a scene takes back the
// scale its owner set. So they shrink by the panel's own size, and grow with
// the scale for as long as `need` (w by h px at full size) has room.
// Never smaller on the glass than at scale 1.
export function sizeOf(W: number, H: number, round: boolean, scale = 1, need = [240, 240]): Size {
  const short = Math.min(W, H)
  const least = Math.max(0.6 / scale, Math.min(1, short / 480))
  const u = Math.max(least, Math.min(1, (short * scale) / 480, W / need[0], H / need[1]))
  return {
    W,
    H,
    u,
    px: (n: number) => Math.round(n * u),
    fs: (n: number) => Math.max(Math.ceil(11 / scale), Math.round(n * u)),
    wide: W >= H * 1.2,
    round,
    small: Math.min(W, H) < 340,
  }
}

// How tall a line of text of that size is drawn.
export const lineOf = (size: number) => Math.ceil(size * 1.3)

// The square inside a round panel's circle, with a margin.
export function insideCircle(W: number, H: number) {
  return Math.floor((Math.min(W, H) / 2 - 10) * Math.SQRT2)
}

// ------------------------------------------------------------------ looks

export type Look = {
  key: 'night' | 'ink' | 'mono'
  page: string
  panel: string
  raised: string
  line: string
  text: string
  soft: string
  accent: string
  onAccent: string
  second: string
  track: string
  slow: boolean
  pictures: boolean
}

const NIGHT: Look = { key: 'night', page: '#0b1222', panel: '#141d33', raised: '#1f2a47', line: '#2d3a5c', text: '#eef2fb', soft: '#94a2c2', accent: '#5cc8ff', onAccent: '#06111f', second: '#a77bf3', track: '#2a3554', slow: false, pictures: true }
const INK: Look = { key: 'ink', page: '#ffffff', panel: '#ffffff', raised: '#ffffff', line: '#000000', text: '#000000', soft: '#000000', accent: '#0000ff', onAccent: '#ffffff', second: '#ff0000', track: '#000000', slow: true, pictures: true }
const MONO: Look = { key: 'mono', page: '#ffffff', panel: '#ffffff', raised: '#ffffff', line: '#000000', text: '#000000', soft: '#000000', accent: '#000000', onAccent: '#ffffff', second: '#000000', track: '#000000', slow: true, pictures: true }

export function lookOf(contrast: string, frame: any): Look {
  const paper = frame?.paper === true
  const slow = frame?.fast === false || paper
  const color = frame?.color !== false
  let look = NIGHT
  if (contrast === 'high' || (contrast !== 'color' && !color)) look = MONO
  else if (paper) look = INK
  return slow && look === NIGHT ? { ...NIGHT, slow: true } : look
}

export const bg = (hex: string) => `bg-[${hex}]`
export const fg = (hex: string) => `text-[${hex}]`
export const edge = (hex: string) => `border-[${hex}]`

// ------------------------------------------------------------------ words

export function clock(ms: number) {
  const d = new Date(ms)
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`
}

// 1:02:05 or 4:09, for a player.
export function hms(seconds: number) {
  const s = Math.max(0, Math.floor(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`
}

// "1 h 52 min", "44 min".
export function runtime(seconds: number) {
  const m = Math.round(seconds / 60)
  if (m < 60) return `${Math.max(1, m)} min`
  return m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m / 60} h`
}

// ------------------------------------------------------------------ icons

const PATHS: Record<string, string> = {
  home: 'M3 11l9-7 9 7M5 9.5V20h5v-6h4v6h5V9.5',
  shelf: 'M4 4h4v16H4zM10 4h4v16h-4zM15 5.2l3.8-1.2 4 15.2-3.8 1.2z',
  remote: 'M3 5h18v12H3zM8 21h8M10 8.5v5l4.5-2.5z',
  play: 'M7 4.5l12 7.5-12 7.5z',
  pause: 'M6.5 4.5h3.5v15H6.5zM14 4.5h3.5v15H14z',
  stop: 'M6 6h12v12H6z',
  prev: 'M18 5.5v13l-9-6.5zM6.5 5.5v13',
  next: 'M6 5.5v13l9-6.5zM17.5 5.5v13',
  back10: 'M11 6.5L4 12l7 5.5zM20 6.5L13 12l7 5.5z',
  ahead30: 'M13 6.5l7 5.5-7 5.5zM4 6.5l7 5.5-7 5.5z',
  volume: 'M4 9h4l5-4v14l-5-4H4zM16.5 9a4 4 0 0 1 0 6M19 6.5a8 8 0 0 1 0 11',
  quieter: 'M4 9h4l5-4v14l-5-4H4zM16 12h5',
  louder: 'M4 9h4l5-4v14l-5-4H4zM16 12h5M18.5 9.5v5',
  mute: 'M4 9h4l5-4v14l-5-4H4zM16 9.5l5 5M21 9.5l-5 5',
  back: 'M15 5l-7 7 7 7',
  left: 'M14.5 6l-6 6 6 6',
  right: 'M9.5 6l6 6-6 6',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  film: 'M4 5h16v14H4zM8 5v14M16 5v14M4 9.5h4M16 9.5h4M4 14.5h4M16 14.5h4',
  tv: 'M3 6h18v12H3zM8 21h8M12 18v3',
  music: 'M9 18a3 3 0 1 1-3-3 3 3 0 0 1 3 3V6l11-2v12M20 16a3 3 0 1 1-3-3 3 3 0 0 1 3 3',
  person: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0',
  folder: 'M3 6h6l2 2h10v11H3z',
  server: 'M4 4h16v6H4zM4 14h16v6H4zM8 7h.01M8 17h.01',
  offline: 'M3 3l18 18M5 12.5a10 10 0 0 1 4-2.4M19 12.5a10 10 0 0 0-5-2.7M8.5 16a5 5 0 0 1 7 0M12 19.5h.01',
  lock: 'M6 11h12v10H6zM8 11V7a4 4 0 0 1 8 0v4',
  key: 'M8 15a4 4 0 1 1 4-4M11 12l9 9M17 18l2-2M14.5 15.5l2-2',
  refresh: 'M20 12a8 8 0 1 1-2.6-5.9M20 4v5h-5',
  star: 'M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.8L12 16.8l-5.2 2.8 1-5.8-4.3-4.1 5.9-.8z',
  phone: 'M7 2.5h10v19H7zM11 18h2',
  keyboard: 'M3 6h18v12H3zM7 10h.01M11 10h.01M15 10h.01M7 14h10',
  cast: 'M3 8V6h18v12h-6M3 12a6 6 0 0 1 6 6M3 15.5a2.5 2.5 0 0 1 2.5 2.5',
}
const FILLED = ['play', 'pause', 'stop', 'prev', 'next', 'back10', 'ahead30', 'star']

export function iconForType(type: string) {
  if (type === 'Series' || type === 'Season' || type === 'Episode' || type === 'tvshows') return 'tv'
  if (type === 'MusicAlbum' || type === 'Audio' || type === 'MusicArtist' || type === 'music') return 'music'
  if (type === 'BoxSet' || type === 'Folder' || type === 'boxsets') return 'folder'
  return 'film'
}

export function Glyph({ name, size, color, width }: { name: string; size: number; color: string; width?: number }) {
  const filled = FILLED.indexOf(name) >= 0
  return (
    <svg width={size} height={size} viewBox="0 0 24 24">
      <path d={PATHS[name] || PATHS.film} fill={filled ? color : 'none'} stroke={color} stroke-width={filled ? 0.5 : width || 2} stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  )
}

// ------------------------------------------------------------------ pieces

// A bar of how far along something is, 0 to 1.
export function Meter({ look, value, height, className }: { look: Look; value: number; height: number; className?: string }) {
  const v = Math.max(0, Math.min(1, value || 0))
  const ink = look.key === 'night'
  return (
    <div className={`flex ${className || ''} h-[${height}px] ${bg(ink ? look.track : look.page)} ${ink ? '' : `border ${edge(look.line)}`}`}>
      <div className={`h-full w-[${Math.round(v * 1000) / 10}%] ${ink ? 'bg-gradient-to-r from-[#5cc8ff] to-[#a77bf3]' : bg(look.accent)}`} />
    </div>
  )
}

// A poster or a wide picture with what a person needs to know over it: watched,
// how many are left, how far along, and the keys' focus.
export function Art({
  look,
  url,
  w,
  h,
  name,
  icon,
  progress,
  played,
  left,
  focus,
  ring,
}: {
  look: Look
  url: string
  w: number
  h: number
  name: string
  icon: string
  progress?: number
  played?: boolean
  left?: number
  focus?: boolean
  ring: number
}) {
  const badge = Math.max(16, Math.round(Math.min(w, h) * 0.17))
  const night = look.key === 'night'
  return (
    <div className={`relative overflow-hidden w-[${w}px] h-[${h}px] ${bg(night ? look.raised : look.page)} ${night ? '' : `border ${edge(look.line)}`}`}>
      <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 p-1 overflow-hidden">
        <Glyph name={icon} size={Math.round(Math.min(w, h) * 0.24)} color={look.soft} />
        <span className={`text-[${Math.max(10, Math.round(Math.min(w, h) * 0.09))}px] text-center leading-tight ${fg(look.soft)}`}>{name}</span>
      </div>
      {url && look.pictures ? <img src={url} className={`absolute inset-0 w-[${w}px] h-[${h}px]`} /> : null}
      {played ? (
        <div className={`absolute top-1 right-1 w-[${badge}px] h-[${badge}px] rounded-full flex items-center justify-center ${bg(look.accent)}`}>
          <Glyph name="check" size={Math.round(badge * 0.75)} color={look.onAccent} width={3} />
        </div>
      ) : left ? (
        <div className={`absolute top-1 right-1 h-[${badge}px] min-w-[${badge}px] px-1 rounded-full flex items-center justify-center ${bg(look.accent)}`}>
          <span className={`text-[${Math.round(badge * 0.62)}px] font-bold ${fg(look.onAccent)}`}>{String(left)}</span>
        </div>
      ) : null}
      {progress && progress > 0 && !played ? (
        <div className="absolute left-0 right-0 bottom-0 p-1">
          <Meter look={look} value={progress} height={Math.max(4, Math.round(h * 0.035))} />
        </div>
      ) : null}
      {focus ? <div className={`absolute inset-0 border-[${ring}px] ${edge(look.key === 'night' ? '#ffffff' : look.accent)}`} /> : null}
    </div>
  )
}

// A QR code drawn with whole pixels a module, on white.
export function Qr({ text, size }: { text: string; size: number }) {
  const code = frameos.qr(text)
  if (!code) return null
  const n = code.size + 4
  const k = Math.max(1, Math.floor(size / n))
  const side = k * n
  return (
    <div className={`bg-white p-0 w-[${side}px] h-[${side}px]`}>
      <svg width={side} height={side} viewBox={`-2 -2 ${n} ${n}`}>
        <path d={code.path} fill="#000" />
      </svg>
    </div>
  )
}

// A button that reads as one on every panel.
export function Button({
  look,
  m,
  icon,
  label,
  strong,
  focus,
  onClick,
  big,
}: {
  look: Look
  m: Size
  icon?: string
  label?: string
  strong?: boolean
  focus?: boolean
  onClick?: () => void
  big?: boolean
}) {
  const night = look.key === 'night'
  const filled = strong || (focus && !night)
  const back = filled ? bg(look.accent) : night ? bg(look.raised) : bg(look.page)
  const ink = filled ? look.onAccent : look.text
  const pad = big ? m.px(14) : m.px(10)
  const ring = focus ? `border-[${Math.max(2, m.px(3))}px] ${edge(night ? '#ffffff' : look.text)}` : night ? 'border-0' : `border-2 ${edge(look.line)}`
  return (
    <div onClick={onClick} className={`flex flex-row items-center justify-center gap-2 rounded-full ${back} ${ring} px-[${label ? pad * 1.6 : pad}px] py-[${pad}px]`}>
      {icon ? <Glyph name={icon} size={big ? m.px(30) : m.fs(20)} color={ink} /> : null}
      {label ? <span className={`text-[${big ? m.fs(19) : m.fs(16)}px] font-bold ${fg(ink)}`}>{label}</span> : null}
    </div>
  )
}
