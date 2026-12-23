// How the plan looks: the three looks (a screen, color e-paper, a panel
// without color), a category's state and its colors, the bars, the pills,
// the icons and the QR code. app.tsx decides what to show; this file draws.

// ---------------------------------------------------------------- sizes

// Lengths for about 480 px of the shorter side, smaller on a smaller canvas;
// a big panel is made larger by the frame's render scale, not here.
// The frame's scale has divided W and H: shrunk by those, a scene takes back the
// scale its owner set. So they shrink by the panel's own size, and grow with
// the scale for as long as `need` (w by h px at full size) has room.
// Never smaller on the glass than at scale 1.
export function sizesOf(W: number, H: number, scale = 1, need = H > W * 1.2 ? [400, 480] : W < H * 1.2 ? [400, 400] : [533, 400]) {
  const short = Math.min(W, H)
  const least = Math.max(0.6 / scale, Math.min(1, short / 480))
  const k = Math.max(least, Math.min(1, (short * scale) / 480, W / need[0], H / need[1]))
  return { W, H, k, s: (px: number) => Math.max(1, Math.round(px * k)) }
}
export type Sizes = ReturnType<typeof sizesOf>

// ---------------------------------------------------------------- states

// How a category stands this month, as YNAB colors it: spent more than it
// had (`over`, red), a target that still needs money (`under`, yellow), a
// target fully funded (`funded`, green), money to spend (`avail`, green) or
// nothing in it (`zero`, grey).
export type State = 'over' | 'under' | 'funded' | 'avail' | 'zero'
export const WORST: State[] = ['over', 'under', 'funded', 'avail', 'zero']
export const worse = (a: State, b: State) => (WORST.indexOf(a) <= WORST.indexOf(b) ? a : b)

// ---------------------------------------------------------------- looks

export type Theme = {
  look: 'color' | 'ink' | 'mono'
  page: string
  card: string
  soft: string
  muted: string
  rule: string
  button: string
  primary: string
  banner: string
  qr: string
  // The bars: the track, what is spent, an outline round the track (e-paper).
  track: string
  spent: string
  outline: string
  // The part of a bar that is still there to spend, by state.
  fill: Record<State, string>
  // An amount's pill, by state; `icons`: a state also says itself with an
  // icon (no colors to say it with).
  pill: Record<State, string>
  ink: Record<State, string>
  icons: boolean
  good: string
  bad: string
}

// A screen: a warm paper page, white cards, YNAB's green, yellow and red.
const COLOR: Theme = {
  look: 'color',
  page: 'bg-gradient-to-b from-[#f8f5ef] to-[#eee7da] text-[#23262e]',
  card: 'bg-white border border-[#e6ded0]',
  soft: 'bg-[#f2ece2]',
  muted: 'text-[#747784]',
  rule: 'border-[#ece5d8]',
  button: 'bg-white border border-[#ddd3c3] text-[#23262e] active:bg-[#efe9df]',
  primary: 'bg-[#2c3a54] text-white active:bg-[#41506d]',
  banner: 'bg-[#fbe9cc] text-[#6e4300]',
  qr: 'bg-white border border-[#e6ded0]',
  track: '#ebe4d7',
  spent: '#bdb3a2',
  outline: '',
  fill: { over: '#d5473d', under: '#e3a72a', funded: '#2e9364', avail: '#4dab7c', zero: '#ebe4d7' },
  pill: {
    over: 'bg-[#f9d8d3] text-[#9f241c]',
    under: 'bg-[#fbebc4] text-[#704a00]',
    funded: 'bg-[#d3eedc] text-[#17603c]',
    avail: 'bg-[#dcf1e3] text-[#1f6a45]',
    zero: 'bg-[#eee8de] text-[#7a7d88]',
  },
  ink: { over: 'text-[#c0392f]', under: 'text-[#a26a00]', funded: 'text-[#21804f]', avail: 'text-[#21804f]', zero: 'text-[#747784]' },
  icons: false,
  good: 'text-[#21804f]',
  bad: 'text-[#c0392f]',
}
// Color e-paper: a white page, black words and solid inks, no shade between.
const INK: Theme = {
  look: 'ink',
  page: 'bg-white text-black',
  card: 'bg-white border-2 border-black',
  soft: 'bg-white border-2 border-black',
  muted: 'text-black',
  rule: 'border-black',
  button: 'bg-white border-2 border-black text-black',
  primary: 'bg-black text-white',
  banner: 'bg-[#ff0000] text-white',
  qr: 'bg-white border-2 border-black',
  track: '#ffffff',
  spent: '#000000',
  outline: '#000000',
  fill: { over: '#ff0000', under: '#ffff00', funded: '#008000', avail: '#008000', zero: '#ffffff' },
  pill: {
    over: 'bg-[#ff0000] text-white',
    under: 'bg-[#ffff00] text-black border-2 border-black',
    funded: 'bg-[#008000] text-white',
    avail: 'bg-[#008000] text-white',
    zero: 'bg-white text-black border-2 border-black',
  },
  ink: { over: 'text-[#ff0000]', under: 'text-black', funded: 'text-[#008000]', avail: 'text-[#008000]', zero: 'text-black' },
  icons: true,
  good: 'text-[#008000]',
  bad: 'text-[#ff0000]',
}
// No color: black on white; a state is a filled pill, an outline or an icon.
const MONO: Theme = {
  look: 'mono',
  page: 'bg-white text-black',
  card: 'bg-white border-2 border-black',
  soft: 'bg-white border-2 border-black',
  muted: 'text-black',
  rule: 'border-black',
  button: 'bg-white border-2 border-black text-black',
  primary: 'bg-black text-white',
  banner: 'bg-black text-white',
  qr: 'bg-white border-2 border-black',
  track: '#ffffff',
  spent: '#000000',
  outline: '#000000',
  fill: { over: '#000000', under: '#000000', funded: '#000000', avail: '#000000', zero: '#ffffff' },
  pill: {
    over: 'bg-black text-white',
    under: 'bg-white text-black border-2 border-black',
    funded: 'bg-white text-black border-2 border-black',
    avail: 'bg-white text-black border-2 border-black',
    zero: 'bg-white text-black',
  },
  ink: { over: 'text-black', under: 'text-black', funded: 'text-black', avail: 'text-black', zero: 'text-black' },
  icons: true,
  good: 'text-black',
  bad: 'text-black',
}

export function themeOf(app): Theme {
  const mode = String(app.state.contrast || 'auto')
  if (mode === 'high' || (mode === 'auto' && app.frame.color === false)) return MONO
  return app.frame.paper === true ? INK : COLOR
}

export const STATE_ICON: Record<State, string> = { over: 'alert', under: 'target', funded: 'check', avail: '', zero: '' }

// ---------------------------------------------------------------- icons

// Line icons in a 24x24 box, drawn in the text color.
const PATHS: Record<string, string> = {
  left: 'M15 18l-6-6 6-6',
  right: 'M9 6l6 6-6 6',
  back: 'M19 12H5M11 18l-6-6 6-6',
  bank: 'M3 9.5L12 4l9 5.5M5 10v7.5M9.7 10v7.5M14.3 10v7.5M19 10v7.5M3 20h18',
  card: 'M3 6h18v12H3zM3 10h18M7 15h3',
  cash: 'M3 7h18v10H3zM12 9.5a2.5 2.5 0 1 0 0 5a2.5 2.5 0 1 0 0-5zM6.5 12h.01M17.5 12h.01',
  coins: 'M5 7a7 3 0 1 0 14 0a7 3 0 1 0-14 0M5 7v5c0 1.7 3.1 3 7 3s7-1.3 7-3V7M5 12v5c0 1.7 3.1 3 7 3s7-1.3 7-3v-5',
  house: 'M3 11l9-7 9 7M5.5 9.5V20h13V9.5M10 20v-5h4v5',
  chart: 'M4 19h16M6 15l4-4 3 3 5-6',
  loan: 'M4 6h16M4 12h10M4 18h7M17 15v6M14 18h6',
  clock: 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18zM12 7.5V12l3 2',
  alert: 'M12 4l9 16H3zM12 10v4M12 17h.01',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  target: 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18zM12 7a5 5 0 1 0 0 10a5 5 0 1 0 0-10zM12 11a1 1 0 1 0 0 2a1 1 0 1 0 0-2z',
  refresh: 'M20 11a8 8 0 1 0-2.3 5.7M20 4.5V11h-6.5',
  key: 'M11 9a4 4 0 1 0 8 0a4 4 0 1 0-8 0M11.8 11.6L4 19.4M6.2 17.2l2.4 2.4M8.6 14.8l2 2',
  plans: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
  link: 'M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1',
  hidden: 'M3 3l18 18M10.6 6.1A9.8 9.8 0 0 1 12 6c5 0 8.5 4.5 9 6-.3.9-1.2 2.4-2.6 3.7M6.6 6.6C4.6 8 3.3 10.1 3 12c.5 1.5 4 6 9 6 1.5 0 2.9-.4 4.1-1M9.9 9.9a3 3 0 0 0 4.2 4.2',
  settings: 'M4 7h9M17 7h3M4 17h3M11 17h9M15 5v4M9 15v4',
  offline: 'M3 3l18 18M8.6 16.4a5 5 0 0 1 6.8 0M5 12.9a10 10 0 0 1 4.6-2.6M19 12.9a10 10 0 0 0-2.7-1.9M12 20h.01',
}
export function Icon({ name, size, className }: { name: string; size: number; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={`w-[${size}px] h-[${size}px] ${className || ''}`}>
      <path d={PATHS[name] || PATHS.plans} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

// An account type's icon.
export function accountIcon(type: string) {
  if (type === 'creditCard' || type === 'lineOfCredit') return 'card'
  if (type === 'cash') return 'cash'
  if (type === 'savings') return 'coins'
  if (type === 'mortgage') return 'house'
  if (type === 'otherAsset') return 'chart'
  if (/Loan|Debt|otherLiability/.test(type)) return 'loan'
  return 'bank'
}

// ---------------------------------------------------------------- the bars

// The outline of a pill `w` long and `h` high, from x0 to x1 only: the part
// of a bar that a piece of it fills, its ends rounded where the pill's are.
// `thick` below 1 draws it thinner, about its middle.
function piecePath(w: number, h: number, x0: number, x1: number, thick: number) {
  const r = h / 2
  const half = (x: number) => {
    if (x < r) return Math.sqrt(Math.max(0, r * r - (r - x) * (r - x)))
    if (x > w - r) return Math.sqrt(Math.max(0, r * r - (x - (w - r)) * (x - (w - r))))
    return r
  }
  const xs = [x0, x1]
  for (let i = 1; i < 8; i++) {
    const a = (r * i) / 8
    const b = w - r + (r * i) / 8
    if (a > x0 && a < x1) xs.push(a)
    if (b > x0 && b < x1) xs.push(b)
  }
  xs.sort((a, b) => a - b)
  const f = (n: number) => Math.round(n * 10) / 10
  const top = xs.map((x) => `${f(x)} ${f(r - half(x) * thick)}`)
  const bottom = xs.slice().reverse().map((x) => `${f(x)} ${f(r + half(x) * thick)}`)
  return `M${top.join('L')}L${bottom.join('L')}Z`
}

// A bar of the month's money for a category or a group, as parts that are
// fractions of it, left to right: [{ f, color, thin }].
export function Bar({ t, w, h, parts }: { t: Theme; w: number; h: number; parts: { f: number; color: string; thin?: boolean }[] }) {
  const pad = t.outline ? 1 : 0
  const W = Math.max(4, w - 2 * pad)
  const H = Math.max(2, h - 2 * pad)
  const shapes: any[] = [<path d={piecePath(W, H, 0, W, 1)} fill={t.track} />]
  let x = 0
  for (const part of parts) {
    const len = Math.max(0, Math.min(1, part.f)) * W
    if (len >= 0.6) shapes.push(<path d={piecePath(W, H, x, Math.min(W, x + len), part.thin ? 0.42 : 1)} fill={part.color} />)
    x += len
  }
  if (t.outline) shapes.push(<path d={piecePath(W, H, 0, W, 1)} fill="none" stroke={t.outline} strokeWidth={1.5} />)
  return (
    <svg viewBox={`${-pad} ${-pad} ${w} ${h}`} className={`w-[${w}px] h-[${h}px]`}>
      {shapes}
    </svg>
  )
}

// A ring: a track all round and an arc from the top, clockwise, `f` of the
// way. For a round panel's rim, and a target's progress.
export function Ring({ t, D, width, f, color, track }: { t: Theme; D: number; width: number; f: number; color: string; track?: string }) {
  const c = D / 2
  const r = c - width / 2 - (t.outline ? 1 : 0)
  const end = Math.max(0, Math.min(0.9999, f)) * 2 * Math.PI
  const x = Math.round((c + r * Math.sin(end)) * 10) / 10
  const y = Math.round((c - r * Math.cos(end)) * 10) / 10
  const parts: any[] = [<circle cx={c} cy={c} r={r} fill="none" stroke={track || t.track} strokeWidth={width} />]
  if (t.outline) {
    parts.push(<circle cx={c} cy={c} r={r + width / 2} fill="none" stroke={t.outline} strokeWidth={1.5} />)
    parts.push(<circle cx={c} cy={c} r={r - width / 2} fill="none" stroke={t.outline} strokeWidth={1.5} />)
  }
  if (f >= 0.9999) parts.push(<circle cx={c} cy={c} r={r} fill="none" stroke={color} strokeWidth={width} />)
  else if (f > 0.004) {
    parts.push(
      <path d={`M${c} ${c - r}A${r} ${r} 0 ${end > Math.PI ? 1 : 0} 1 ${x} ${y}`} fill="none" stroke={color} strokeWidth={width} strokeLinecap="round" />,
    )
  }
  return (
    <svg viewBox={`0 0 ${D} ${D}`} className={`absolute left-0 top-0 w-[${D}px] h-[${D}px]`}>
      {parts}
    </svg>
  )
}

// An amount (or a word, with amounts hidden) in its state's pill.
export function Pill({ t, state, text, size, className }: { t: Theme; state: State; text: string; size: number; className?: string }) {
  const icon = t.icons ? STATE_ICON[state] : ''
  return (
    <div className={`flex items-center gap-[${Math.round(size * 0.3)}px] rounded-full px-[${Math.round(size * 0.6)}px] py-[${Math.round(size * 0.18)}px] ${t.pill[state]} ${className || ''}`}>
      {icon ? <Icon name={icon} size={Math.round(size * 1.05)} /> : null}
      <span className={`text-[${size}px] font-bold leading-tight`}>{text}</span>
    </div>
  )
}

// ---------------------------------------------------------------- the QR code

// A code a phone can scan, on white, its modules a whole number of the
// panel's pixels.
export function QrCode({ t, text, most, scale }: { t: Theme; text: string; most: number; scale: number }) {
  const code = frameos.qr(text)
  if (!code) return null
  const modules = code.size + 4
  const n = Math.max(1, Math.floor((most * scale) / modules))
  const side = Math.round((n * modules) / scale)
  return (
    <div className={`p-[4px] rounded-[10px] ${t.qr}`}>
      <svg viewBox={`-2 -2 ${modules} ${modules}`} className={`w-[${side}px] h-[${side}px]`}>
        <path d={code.path} fill="#000" />
      </svg>
    </div>
  )
}

// ---------------------------------------------------------------- a round panel

// On a round panel only the circle inside the square shows: a block of UI
// goes in the square inside that circle, 12 px in from the rim.
export const squareIn = (W: number, H: number) => Math.floor((Math.min(W, H) / 2 - 12) * Math.SQRT2)

// ---------------------------------------------------------------- words

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
export const monthName = (key: string) => `${MONTHS[Number(key.slice(5, 7)) - 1] || ''} ${key.slice(0, 4)}`
export const monthShort = (key: string) => (MONTHS[Number(key.slice(5, 7)) - 1] || '').slice(0, 3)
export const dayName = (date: string) => `${monthShort(date)} ${Number(date.slice(8, 10))}`
export const dueName = (date: string) => `${dayName(date)}, ${date.slice(0, 4)}`
export function clock(ms: number, h12: boolean) {
  const d = new Date(ms)
  const minutes = String(d.getMinutes()).padStart(2, '0')
  if (!h12) return `${String(d.getHours()).padStart(2, '0')}:${minutes}`
  return `${d.getHours() % 12 || 12}:${minutes} ${d.getHours() < 12 ? 'am' : 'pm'}`
}
export const percent = (f: number) => `${Math.round(Math.max(0, f) * 100)}%`
