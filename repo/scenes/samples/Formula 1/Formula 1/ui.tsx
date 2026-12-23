// What the season looks like: a broadcast graphic's tower of positions, team
// color stripes, big countdown digits, a bar chart of a season. Three looks:
// a screen (dark, team colors), color e-paper (white, in its six inks) and a
// panel without color (black on white). app.tsx decides what to show; this
// file only draws.

import { TEAM_COLORS } from './f1'

// ---------------------------------------------------------------- sizes

// Lengths are written for 480 px of the shorter side and made smaller on a
// smaller canvas (never below 0.7 of them: a 400x300 panel stays readable);
// a big panel is made larger by the frame's render scale, not here.
// The frame's scale has divided W and H: shrunk by those, a scene takes back the
// scale its owner set. So they shrink by the panel's own size, and grow with
// the scale for as long as `need` (w by h px at full size) has room.
// Never smaller on the glass than at scale 1.
export function unitOf(W: number, H: number, scale = 1, need = H > W * 1.2 ? [350, 480] : W < H * 1.2 ? [350, 350] : [533, 300]) {
  const short = Math.min(W, H)
  const least = Math.max(0.7 / scale, Math.min(1, short / 480))
  const k = Math.max(least, Math.min(1, (short * scale) / 480, W / need[0], H / need[1]))
  return (n: number) => Math.max(1, Math.round(n * k))
}
export type U = ReturnType<typeof unitOf>

// The square inside a round panel's circle, a little in from the rim.
export const inCircle = (W: number, H: number) => Math.floor((Math.min(W, H) / 2 - 10) * Math.SQRT2)

// ---------------------------------------------------------------- looks

export type Theme = {
  look: 'color' | 'ink' | 'high'
  page: string
  ink: string
  muted: string
  row: string
  alt: string
  band: string
  tab: string
  tabOn: string
  fav: string
  favHex: string
  accent: string
  accentHex: string
  good: string
  bad: string
  purple: string
  card: string
  line: string
  lineHex: string
  // A team's color for a stripe or a block, and the text that reads on it.
  team: (id: string, code?: string) => string
  on: (hex: string) => string
}

const rgb = (hex: string) => [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) || 0)
const light = (hex: string) => {
  const [r, g, b] = rgb(hex.replace('#', ''))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 150
}
// A color e-paper's inks; a team color becomes the nearest of them, never
// white (it would vanish on the page).
const INKS: [string, number[]][] = [
  ['#000000', [0, 0, 0]],
  ['#ff0000', [255, 0, 0]],
  ['#ffff00', [255, 255, 0]],
  ['#00a000', [0, 200, 0]],
  ['#0000ff', [0, 0, 255]],
]
function inkOf(hex: string) {
  const [r, g, b] = rgb(hex)
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  if (max - min < 40) return '#000000'
  let best = INKS[0]
  let distance = Infinity
  for (const each of INKS) {
    const d = (r - each[1][0]) ** 2 + (g - each[1][1]) ** 2 + (b - each[1][2]) ** 2
    if (d < distance) {
      distance = d
      best = each
    }
  }
  return best[0]
}
// A team with no color known: one of a few grays by its name.
function grayOf(id: string) {
  let h = 0
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) % 997
  return ['8A8F98', '9AA0A6', 'A7ACB4', '7D838C'][h % 4]
}

// `byTeam`: this season's colors by constructor id, where OpenF1 gave them.
export function themeOf(app, byTeam: Record<string, string>): Theme {
  const mode = String(app.state.contrast || 'auto')
  const high = mode === 'high' || (mode === 'auto' && app.frame.color === false)
  const paper = !high && mode !== 'color' && app.frame.paper === true
  const raw = (id: string, _code?: string) => byTeam[id] || TEAM_COLORS[id] || grayOf(id || '?')
  if (high) {
    return {
      look: 'high',
      page: 'bg-white text-black',
      ink: 'text-black',
      muted: 'text-black',
      row: 'bg-white',
      alt: 'bg-white',
      band: 'bg-black text-white',
      tab: 'bg-white text-black border-2 border-black',
      tabOn: 'bg-black text-white border-2 border-black',
      fav: 'bg-black text-white',
      favHex: '#000000',
      accent: 'text-black',
      accentHex: '#000000',
      good: '#000000',
      bad: '#000000',
      purple: '#000000',
      card: 'bg-white text-black border-2 border-black',
      line: 'bg-black',
      lineHex: '#000000',
      team: () => '#000000',
      on: () => '#ffffff',
    }
  }
  if (paper) {
    return {
      look: 'ink',
      page: 'bg-white text-black',
      ink: 'text-black',
      muted: 'text-black',
      row: 'bg-white',
      alt: 'bg-white',
      band: 'bg-black text-white',
      tab: 'bg-white text-black border-2 border-black',
      tabOn: 'bg-[#ff0000] text-white border-2 border-[#ff0000]',
      fav: 'bg-[#ffff00] text-black',
      favHex: '#ffff00',
      accent: 'text-[#ff0000]',
      accentHex: '#ff0000',
      good: '#00a000',
      bad: '#ff0000',
      purple: '#0000ff',
      card: 'bg-white text-black border-2 border-black',
      line: 'bg-black',
      lineHex: '#000000',
      team: (id, code) => inkOf(raw(id, code)),
      on: (hex) => (hex === '#ffff00' ? '#000000' : '#ffffff'),
    }
  }
  return {
    look: 'color',
    page: 'bg-[#0b0b10] text-[#f4f4f6]',
    ink: 'text-[#f4f4f6]',
    muted: 'text-[#8d8d9c]',
    row: 'bg-[#15151d]',
    alt: 'bg-[#1a1a24]',
    band: 'bg-[#15151d] text-white',
    tab: 'bg-[#15151d] text-[#a3a3b2] active:bg-[#25252f]',
    tabOn: 'bg-[#f4f4f6] text-[#0b0b10]',
    fav: 'bg-[#3a2f06] text-[#ffd84d]',
    favHex: '#ffd84d',
    accent: 'text-[#ff2d2d]',
    accentHex: '#e10600',
    good: '#3ddc84',
    bad: '#ff5a5a',
    purple: '#b46cff',
    card: 'bg-[#15151d] text-[#f4f4f6]',
    line: 'bg-[#2a2a36]',
    lineHex: '#2a2a36',
    team: (id, code) => `#${raw(id, code)}`,
    on: (hex) => (light(hex) ? '#0b0b10' : '#ffffff'),
  }
}

// ---------------------------------------------------------------- icons

// Line icons in a 24x24 box, drawn in the text color.
const PATHS: Record<string, string> = {
  left: 'M15 18l-6-6 6-6',
  right: 'M9 6l6 6-6 6',
  up: 'M6 15l6-6 6 6',
  down: 'M6 9l6 6 6-6',
  clock: 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18zM12 7.5V12l3 2',
  flag: 'M5 21V4M5 4h12l-2 4 2 4H5',
  trophy: 'M8 4h8v5a4 4 0 0 1-8 0zM8 6H5v1a3 3 0 0 0 3 3M16 6h3v1a3 3 0 0 1-3 3M12 13v4M8.5 20h7M10 17h4',
  star: 'M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.8L12 16.8l-5.2 2.8 1-5.8-4.3-4.1 5.9-.8z',
  bolt: 'M13 3L5 13.5h6L10 21l8-10.5h-6z',
  out: 'M6 6l12 12M18 6L6 18',
  refresh: 'M20 11a8 8 0 1 0-2.3 5.7M20 4.5V11h-6.5',
  pin: 'M12 21s-6.5-6-6.5-11a6.5 6.5 0 0 1 13 0c0 5-6.5 11-6.5 11zM12 7.5a2.5 2.5 0 1 0 0 5a2.5 2.5 0 1 0 0-5z',
  offline: 'M3 3l18 18M8.6 16.4a5 5 0 0 1 6.8 0M5 12.9a10 10 0 0 1 4.6-2.6M19 12.9a10 10 0 0 0-2.7-1.9M12 20h.01',
  live: 'M12 9a3 3 0 1 0 0 6a3 3 0 1 0 0-6zM6.3 6.3a8 8 0 0 0 0 11.4M17.7 6.3a8 8 0 0 1 0 11.4',
}
export function Icon({ name, size, className }: { name: string; size: number; className?: string }) {
  const filled = name === 'star' || name === 'bolt'
  return (
    <svg viewBox="0 0 24 24" className={`w-[${size}px] h-[${size}px] ${className || ''}`}>
      <path d={PATHS[name] || PATHS.flag} fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

// ---------------------------------------------------------------- pieces

// A team's color as a slim upright bar.
export function Stripe({ color, w, h }: { color: string; w: number; h: number }) {
  return <div className={`shrink-0 w-[${w}px] h-[${h}px] bg-[${color}]`} />
}

// The header of a screen: a slanted accent, the title in capitals, and what
// it is about on the right. `ends`: how far in from the band's ends what is
// on it keeps, clear of the glass's rounded corners.
export function Header({ t, u, title, right, onBack, ends = 0 }: { t: Theme; u: U; title: string; right?: string; onBack?: () => void; ends?: number }) {
  const h = u(42)
  return (
    <div className={`flex items-center shrink-0 h-[${h}px] gap-[${u(10)}px] ${ends > 0 ? `pl-[${ends}px] ` : ''}pr-[${Math.max(u(12), ends)}px] ${t.band}`}>
      <svg viewBox="0 0 20 40" preserveAspectRatio="none" className={`shrink-0 w-[${u(16)}px] h-[${h}px]`}>
        <path d="M0 0H20L8 40H0z" fill={t.look === 'high' ? '#ffffff' : t.accentHex} />
      </svg>
      {onBack ? (
        <div onClick={onBack} className={`flex items-center justify-center shrink-0 w-[${u(30)}px] h-[${u(30)}px] rounded-full ${t.look === 'color' ? 'bg-[#2a2a36] active:bg-[#3a3a48]' : 'border-2 border-white'}`}>
          <Icon name="left" size={u(20)} />
        </div>
      ) : null}
      <span className={`flex-1 min-w-0 truncate text-[${u(21)}px] font-black uppercase tracking-wide`}>{title}</span>
      {right ? <span className={`shrink-0 text-[${u(14)}px] font-semibold uppercase ${t.look === 'color' ? 'text-[#a3a3b2]' : ''}`}>{right}</span> : null}
    </div>
  )
}

// The screens along the bottom, the one showing lit; a tap opens one.
export function Tabs({ t, u, tabs, on, pick }: { t: Theme; u: U; tabs: { id: string; label: string }[]; on: string; pick: (id: string) => void }) {
  return (
    <div className={`flex shrink-0 h-[${u(36)}px] gap-[${u(4)}px]`}>
      {tabs.map((tab) => (
        <div onClick={() => pick(tab.id)} className={`flex flex-1 min-w-0 items-center justify-center rounded-[${u(4)}px] ${tab.id === on ? t.tabOn : t.tab}`}>
          <span className={`truncate text-[${u(14)}px] font-bold uppercase`}>{tab.label}</span>
        </div>
      ))}
    </div>
  )
}

// A position in its box: the leader's in the accent.
export function Pos({ t, u, text, size, lead }: { t: Theme; u: U; text: string; size: number; lead?: boolean }) {
  const box = lead
    ? t.look === 'color' ? 'bg-[#f4f4f6] text-[#0b0b10]' : 'bg-black text-white'
    : ''
  return (
    <div className={`flex shrink-0 items-center justify-center w-[${Math.round(size * 1.7)}px] h-[${Math.round(size * 1.45)}px] rounded-[${u(3)}px] ${box}`}>
      <span className={`text-[${size}px] font-black`}>{text}</span>
    </div>
  )
}

// One block of a countdown: the number big over its unit.
export function Digits({ t, value, unit, size }: { t: Theme; value: number; unit: string; size: number }) {
  const box = t.look === 'color' ? 'bg-[#15151d]' : 'border-[3px] border-black'
  return (
    <div className={`flex flex-col items-center justify-center rounded-[${Math.round(size * 0.12)}px] px-[${Math.round(size * 0.18)}px] py-[${Math.round(size * 0.1)}px] min-w-[${Math.round(size * 1.45)}px] ${box}`}>
      <span className={`text-[${size}px] font-black leading-none`}>{String(value).padStart(2, '0')}</span>
      <span className={`text-[${Math.max(10, Math.round(size * 0.24))}px] font-bold uppercase ${t.muted}`}>{unit}</span>
    </div>
  )
}

// A button with an icon: page arrows, Try again.
export function Button({ t, u, icon, text, onClick, size }: { t: Theme; u: U; icon: string; text?: string; onClick: () => void; size?: number }) {
  const s = size || u(32)
  const look = t.look === 'color' ? 'bg-[#25252f] text-white active:bg-[#3a3a48]' : 'bg-white text-black border-2 border-black'
  return (
    <div onClick={onClick} className={`flex shrink-0 items-center justify-center gap-[${u(6)}px] h-[${s}px] ${text ? `px-[${u(14)}px]` : `w-[${s}px]`} rounded-full ${look}`}>
      <Icon name={icon} size={Math.round(s * 0.58)} />
      {text ? <span className={`text-[${u(15)}px] font-bold`}>{text}</span> : null}
    </div>
  )
}

// A season's results as bars, one a round: the taller, the better the
// finish (a win reaches the top), the number of the finish on it; a race not
// finished is a mark at the foot, a round not raced yet an empty slot.
export type Bar = { r: number; p: number; x: string; pts: number; color: string }
// `sel` is the round the keys are on (ringed); `pick` opens a round tapped.
export function SeasonChart({ t, w, h, bars, rounds, field, u, sel, pick }: { t: Theme; w: number; h: number; bars: Bar[]; rounds: number; field: number; u: U; sel?: number; pick?: (r: number) => void }) {
  const n = Math.max(rounds, bars.length, 1)
  const label = u(12)
  const top = label + u(4)
  const foot = label + u(6)
  const plot = Math.max(10, h - top - foot)
  const step = w / n
  const bw = Math.max(2, Math.min(u(30), step * 0.72))
  const parts: any[] = []
  const tone = t.look === 'color' ? '#2a2a36' : '#000000'
  // The points places (the top ten) as a band behind the bars.
  const tenth = top + plot * (1 - (field - 10) / field)
  if (t.look === 'color') parts.push(<rect x={0} y={top} width={w} height={Math.max(0, tenth - top)} fill="#13131a" />)
  parts.push(<line x1={0} y1={top + plot + 0.5} x2={w} y2={top + plot + 0.5} stroke={tone} strokeWidth={t.look === 'color' ? 1 : 2} />)
  if (t.look !== 'color') parts.push(<line x1={0} y1={tenth} x2={w} y2={tenth} stroke="#000000" strokeWidth={1} strokeDasharray="4 4" />)
  for (let i = 0; i < n; i++) {
    const r = i + 1
    const cx = step * i + step / 2
    const bar = bars.find((each) => each.r === r)
    if (sel === r) {
      parts.push(<rect x={cx - step / 2 + 1} y={1} width={step - 2} height={top + plot + foot - 2} fill="none" stroke={t.look === 'color' ? '#ffffff' : '#000000'} strokeWidth={Math.max(2, u(3))} rx={u(3)} />)
    }
    const showLabel = step >= label * 1.6 || r === 1 || r % 5 === 0
    if (showLabel) {
      parts.push(
        <text x={cx} y={top + plot + foot - u(3)} fontSize={label} textAnchor="middle" fill={t.look === 'color' ? '#8d8d9c' : '#000000'}>{String(r)}</text>,
      )
    }
    if (!bar) {
      parts.push(<rect x={cx - bw / 2} y={top + plot - u(3)} width={bw} height={u(3)} fill={tone} />)
      continue
    }
    if (!bar.p || !/^\d+$/.test(bar.x)) {
      // Did not finish: a cross at the foot.
      const s = Math.min(bw, u(10)) / 2
      const y = top + plot - s - u(2)
      parts.push(
        <path d={`M${cx - s} ${y - s}L${cx + s} ${y + s}M${cx + s} ${y - s}L${cx - s} ${y + s}`} stroke={t.look === 'color' ? '#ff5a5a' : '#000000'} strokeWidth={Math.max(1.5, u(2.5))} strokeLinecap="round" />,
      )
      continue
    }
    const height = Math.max(u(3), plot * ((field + 1 - Math.min(bar.p, field)) / field))
    const y = top + plot - height
    parts.push(<rect x={cx - bw / 2} y={y} width={bw} height={height} fill={bar.color} />)
    if (bw >= label * 1.1) {
      const inside = height > label * 1.6
      parts.push(
        <text x={cx} y={inside ? y + label + u(1) : y - u(3)} fontSize={label} fontWeight="bold" textAnchor="middle"
          fill={inside ? t.on(bar.color) : t.look === 'color' ? '#f4f4f6' : '#000000'}>{String(bar.p)}</text>,
      )
    }
  }
  const chart = (
    <svg viewBox={`0 0 ${Math.round(w)} ${Math.round(h)}`} className={`w-[${Math.round(w)}px] h-[${Math.round(h)}px]`}>
      {parts}
    </svg>
  )
  if (!pick) return chart
  // A tap on a round's column opens that race.
  const cells: any[] = []
  for (let i = 0; i < n; i++) {
    const r = i + 1
    const x0 = Math.round(step * i)
    const x1 = Math.round(step * (i + 1))
    const has = bars.some((each) => each.r === r)
    cells.push(has ? <div onClick={() => pick(r)} className={`absolute left-[${x0}px] top-[0px] w-[${x1 - x0}px] h-[${Math.round(h)}px]`} /> : null)
  }
  return (
    <div className={`relative w-[${Math.round(w)}px] h-[${Math.round(h)}px]`}>
      {chart}
      {cells}
    </div>
  )
}

// A share of the leader's points as a bar in the team's color.
export function PointsBar({ t, color, share, w, h }: { t: Theme; color: string; share: number; w: number; h: number }) {
  const filled = Math.max(2, Math.round(w * Math.max(0, Math.min(1, share))))
  return (
    <div className={`relative shrink-0 w-[${w}px] h-[${h}px] ${t.look === 'color' ? 'bg-[#22222c]' : 'border border-black'}`}>
      <div className={`absolute left-0 top-0 w-[${filled}px] h-[${h}px] bg-[${color}]`} />
    </div>
  )
}

// ---------------------------------------------------------------- words

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
// In the frame's time zone (Date is local time there).
export const dayOf = (ms: number) => DAYS[new Date(ms).getDay()]
export const dateOf = (ms: number) => `${new Date(ms).getDate()} ${MONTHS[new Date(ms).getMonth()]}`
export function clockOf(ms: number, twelve: boolean) {
  const d = new Date(ms)
  const minutes = String(d.getMinutes()).padStart(2, '0')
  if (!twelve) return `${String(d.getHours()).padStart(2, '0')}:${minutes}`
  return `${d.getHours() % 12 || 12}:${minutes} ${d.getHours() < 12 ? 'am' : 'pm'}`
}
// The same calendar day in the frame's time zone.
export const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString()
