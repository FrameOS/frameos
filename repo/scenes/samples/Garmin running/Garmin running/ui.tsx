// The parts of the scene that know nothing of Garmin or running: the looks, sizes worked
// out from the canvas, icons and the setup screens. app.tsx decides what
// shows; this file only draws.

// ---------------------------------------------------------------- looks

// High contrast where the panel shows no color (black and white, greys), or
// when the scene's Contrast setting asks for it.
export const highContrast = (app) => {
  const mode = app.state.contrast || 'auto'
  return mode === 'high' || (mode === 'auto' && app.frame.color === false)
}

const COLOR = {
  high: false,
  page: 'bg-[#f2f4f7] text-[#1b2129]',
  muted: 'text-[#69727d]',
  card: 'bg-white',
  line: 'border-b border-[#eceff3]',
  track: 'bg-[#e9edf2]',
  badge: 'bg-[#1b2129] text-white',
  button: 'text-[#46505b] active:bg-[#e3e8ee]',
  primary: 'bg-[#007dc3] text-white active:bg-[#006aa6]',
  banner: 'bg-[#fdeacc] text-[#6b3d00]',
  code: 'bg-[#eef2f6] text-[#005f96]',
  step: 'bg-[#007dc3] text-white',
  // Hex, for SVG and bg-[...]: the ink, this week and what moves, the weeks
  // before, the goal's line, VO2 max, and the five heart rate zones.
  ink: '#1b2129',
  paper: '#ffffff',
  grid: '#e3e7ec',
  accent: '#007dc3',
  soft: '#b9d9f0',
  goal: '#1b2129',
  vo2: '#2e9d62',
  pr: '#d9902a',
  heart: '#e0424a',
  zones: ['#a8b0b8', '#3c8fe0', '#2e9d62', '#f1983a', '#d9483b'],
}
export type Theme = typeof COLOR

// Black on white, borders for cards, black fills: no greys to dither on
// e-paper. The heart rate zones are told apart by height there.
const HIGH: Theme = {
  high: true,
  page: 'bg-white text-black',
  muted: 'text-black',
  card: 'bg-white border-2 border-black',
  line: 'border-b-2 border-black',
  track: 'bg-white border-2 border-black',
  badge: 'bg-black text-white',
  button: 'text-black',
  primary: 'bg-black text-white',
  banner: 'bg-black text-white',
  code: 'bg-white text-black border-2 border-black',
  step: 'bg-black text-white',
  ink: '#000000',
  paper: '#ffffff',
  grid: '#000000',
  accent: '#000000',
  soft: '#ffffff',
  goal: '#000000',
  vo2: '#000000',
  pr: '#000000',
  heart: '#000000',
  zones: ['#000000', '#000000', '#000000', '#000000', '#000000'],
}

// Color e-paper (a Spectra's six inks), as the panel shows them: the high
// contrast page with this week in its blue, VO2 max in its green and the hard
// zones in its yellow and red, so nothing is dithered into confetti.
const BLUE = '#18539a'
const GREEN = '#2a5531'
const RED = '#6b1119'
const YELLOW = '#c7bb00'
const INKS: Theme = {
  ...HIGH,
  primary: `bg-[${BLUE}] text-white`,
  step: `bg-[${BLUE}] text-white`,
  badge: `bg-[${BLUE}] text-white`,
  code: `bg-white text-[${BLUE}] border-2 border-[${BLUE}]`,
  accent: BLUE,
  vo2: GREEN,
  pr: RED,
  heart: RED,
  zones: ['#000000', BLUE, GREEN, YELLOW, RED],
}

export const themeOf = (app): Theme => {
  if (highContrast(app)) return HIGH
  if ((app.state.contrast || 'auto') === 'auto' && app.frame.paper === true) return INKS
  return COLOR
}

// Every length comes from the canvas: drawn for about 480 px on the shorter
// side, smaller on a small screen (a 2.8" LCD, a watch), and on a panel of
// 900 px or more (a 13.3" color e-paper at render scale 1) that much larger,
// by halves. s(16) is what 16 px is on this frame.
export function sizesOf(W: number, H: number, scale = 0) {
  const short = Math.min(W, H)
  const k = scale || (short >= 900 ? Math.min(3, Math.floor((short / 480) * 2) / 2) : short < 360 ? Math.max(0.75, short / 400) : 1)
  const s = (px: number) => Math.max(1, Math.round(px * k))
  return { W, H, k, s, small: short < 360 }
}
export type Sizes = ReturnType<typeof sizesOf>

export const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value))

// ---------------------------------------------------------------- icons

// Icons in a 24x24 box, drawn in the text color: lines, except the FILLED ones.
const PATHS: Record<string, string> = {
  watch: 'M20 12c0-2.54-1.19-4.8-3.04-6.26L16 0H8l-.95 5.74C5.19 7.2 4 9.45 4 12s1.19 4.8 3.05 6.26L8 24h8l.96-5.74C18.81 16.8 20 14.54 20 12zM6 12a6 6 0 1 1 12 0 6 6 0 0 1-12 0z',
  run: 'M13.5 5.5a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM9.9 19.4l1-4.4 2.1 2V23h2v-7.5l-2.1-2 .6-3c1.3 1.5 3.3 2.5 5.5 2.5v-2c-1.9 0-3.5-1-4.3-2.4l-1-1.6c-.4-.6-1-1-1.7-1-.3 0-.5.1-.8.1L6 8.3V13h2V9.6l1.8-.7L8.2 17l-4.9-1-.4 2z',
  treadmill: 'M3 19h15l3-4M6 19v2M16 19v2M13.5 5.5a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM10 9l2.5-1 2 3 3 1M12.5 8l-1.5 5 3 2v3M11 13l-3 2',
  clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 2',
  mountain: 'M2 20l7-12 4 6.5 2.5-4L22 20z',
  heart: 'M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54z',
  pulse: 'M3 12h4l2.5-6 4 12 2.5-6H21',
  flame: 'M12 2c.5 3-1.5 4.5-3 6.5S6 12.6 6 15a6 6 0 0 0 12 0c0-2.4-1.2-4.2-2.4-5.5.1 1.8-.8 3-2 3.3.6-3.4-.4-7.6-1.6-10.8z',
  trophy: 'M7 4h10v4a5 5 0 0 1-10 0zM7 5.5H4V7a3 3 0 0 0 3 3M17 5.5h3V7a3 3 0 0 1-3 3M12 13v3M8.5 20h7l-.5-4h-6z',
  lungs: 'M12 3v8M12 11c-1.4 0-2.6-.9-3.2-2.2C7.6 6 4 6.6 4 10.5V16c0 2.2 1.2 3.5 3 3.5s3-1.6 3-4.5v-4M12 11c1.4 0 2.6-.9 3.2-2.2C16.4 6 20 6.6 20 10.5V16c0 2.2-1.2 3.5-3 3.5s-3-1.6-3-4.5v-4',
  flag: 'M5 21V4M5 4h12l-2.5 4L17 12H5',
  steps: 'M8.2 2C6.3 2 5.2 4.3 5.2 6.9c0 2 .9 3.7 1.1 5.1h4c.3-1.4 1.2-3.1 1.2-5.1C11.5 4.3 10.1 2 8.2 2zM6.4 13.4h3.9v1.7a1.95 1.95 0 0 1-3.9 0zM15.8 7c-1.9 0-3.3 2.3-3.3 4.9 0 2 .9 3.7 1.2 5.1h4c.2-1.4 1.1-3.1 1.1-5.1 0-2.6-1.1-4.9-3-4.9zM13.7 18.4h3.9v1.7a1.95 1.95 0 0 1-3.9 0z',
  refresh: 'M21 12a9 9 0 1 1-2.6-6.4L21 8M21 3v5h-5',
  alert: 'M12 3l10 18H2zM12 10v4M12 17v.01',
  key: 'M15 7a4 4 0 1 0-3.9 4.9L4 19v2h3v-2h2v-2h2l1.1-1.1A4 4 0 0 0 15 7zM15.5 7.5h.01',
  link: 'M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7',
}
const FILLED: Record<string, boolean> = { watch: true, run: true, mountain: true, heart: true, flame: true, steps: true }

export const Icon = ({ name, size, width, color }: { name: string; size: number; width?: number; color?: string }) => {
  const filled = FILLED[name]
  const paint = color || 'currentColor'
  return (
    <svg className={`w-[${size}px] h-[${size}px] shrink-0`} viewBox="0 0 24 24"
      fill={filled ? paint : 'none'} stroke={paint} strokeWidth={filled ? 0 : width || 2}
      strokeLinecap="round" strokeLinejoin="round">
      <path d={PATHS[name] || PATHS.pulse} />
    </svg>
  )
}

// ---------------------------------------------------------------- parts

export function Banner({ t, z, text }: { t: Theme; z: Sizes; text: string }) {
  return (
    <div className={`flex items-center shrink-0 gap-[${z.s(10)}px] rounded-[${z.s(12)}px] px-[${z.s(12)}px] py-[${z.s(8)}px] ${t.banner}`}>
      <Icon name="alert" size={z.s(20)} />
      <span className={`flex-1 text-[${z.s(14)}px] line-clamp-3`}>{text}</span>
    </div>
  )
}

// A screen that says what to do, step by step, with a button at the bottom.
// `tight`: a short screen (a 4.2" e-paper, a 2.8" LCD), where the header,
// the steps and the note scroll as one column; a short and wide one (a 5.79"
// strip) puts the steps side by side. `round`: a round panel's whole canvas,
// where the title sits in the arc at the top, the steps scroll in the middle
// of the circle with the note after them, and the button stays in the arc at
// the bottom.
export type Step = { head: string; text: string; code?: string }
export function SetupScreen({ t, z, icon, title, intro, steps, problem, action, note, tight, round, corner }: {
  t: Theme; z: Sizes; icon: string; title: string; intro: string; steps: Step[]; problem?: string; action?: any; note?: string
  tight?: boolean; round?: { W: number; H: number }; corner?: number
}) {
  const g = (px: number) => z.s(tight ? px * 0.55 : px)
  const side = !!tight && !round && z.W >= z.H * 2.4
  const f = (px: number, least: number) => Math.max(Math.round(least * (side ? 1.2 : 1)), z.s(px))
  const list = (
    <div className={`flex ${side ? 'flex-row' : 'flex-col'} gap-[${g(10)}px]`}>
      {steps.map((step, index) => (
        <div className={`flex ${side ? 'flex-1 min-w-0' : ''} gap-[${z.s(12)}px] rounded-[${z.s(14)}px] px-[${z.s(12)}px] py-[${g(10)}px] ${t.card}`}>
          <div className={`w-[${f(30, 20)}px] h-[${f(30, 20)}px] shrink-0 rounded-full flex items-center justify-center text-[${f(16, 12)}px] font-bold ${t.step}`}>
            {index + 1}
          </div>
          <div className={`flex-1 min-w-0 flex flex-col gap-[${tight ? 1 : 4}px]`}>
            <span className={`text-[${f(17, 12)}px] font-bold`}>{step.head}</span>
            <span className={`text-[${f(14, 10)}px] ${t.muted}`}>{step.text}</span>
            {step.code ? (
              <span className={`self-start rounded-[8px] px-[${z.s(8)}px] ${tight ? '' : 'py-[2px] '}font-mono text-[${f(13, 10)}px] ${t.code}`}>{step.code}</span>
            ) : null}
          </div>
        </div>
      ))}
    </div>
  )
  if (round) {
    const { W, H } = round
    const cx = W / 2, cy = H / 2, R = Math.min(W, H) / 2 - 12
    const chord = (dy: number) => Math.floor(2 * Math.sqrt(Math.max(0, R * R - dy * dy)))
    const iconTop = Math.round(R * 0.93)
    const iconSize = z.s(38)
    const titleTop = iconTop - iconSize - z.s(4)
    const titleH = Math.round(z.s(22) * 1.3)
    const boxTop = titleTop - titleH - z.s(8)
    const actionH = action ? z.s(52) : 0
    const boxBottom = action ? Math.round(R * 0.38) : Math.round(R * 0.7)
    const boxW = Math.min(chord(boxTop), chord(boxBottom))
    const titleW = chord(titleTop)
    return (
      <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
        <div className={`absolute left-[${Math.round(cx - iconSize / 2)}px] top-[${Math.round(cy - iconTop)}px] w-[${iconSize}px] h-[${iconSize}px] rounded-full flex items-center justify-center ${t.step}`}>
          <Icon name={icon} size={z.s(21)} />
        </div>
        <div className={`absolute left-[${Math.round(cx - titleW / 2)}px] top-[${Math.round(cy - titleTop)}px] w-[${titleW}px] flex justify-center`}>
          <span className={`text-[${z.s(22)}px] font-bold leading-tight truncate`}>{title}</span>
        </div>
        <div className={`absolute left-[${Math.round(cx - boxW / 2)}px] top-[${Math.round(cy - boxTop)}px] w-[${boxW}px] h-[${boxTop + boxBottom}px] overflow-y-auto`}>
          <div className={`flex flex-col gap-[${z.s(10)}px]`}>
            {problem ? <Banner t={t} z={z} text={problem} /> : <span className={`text-[${z.s(15)}px] text-center ${t.muted}`}>{intro}</span>}
            {list}
            {note ? <span className={`text-[${z.s(13)}px] text-center ${t.muted}`}>{note}</span> : null}
          </div>
        </div>
        {action ? (
          <div className={`absolute left-[${Math.round(cx - chord(boxBottom + z.s(8) + actionH) / 2)}px] top-[${Math.round(cy + boxBottom + z.s(8))}px] w-[${chord(boxBottom + z.s(8) + actionH)}px] h-[${actionH}px] flex justify-center`}>
            {action}
          </div>
        ) : null}
      </div>
    )
  }
  // Clear of the glass's rounded corners (context.cornerRadius,
  // docs/scene-guide.md "Rounded corners"): the header at the top and the
  // button and the note at the bottom sit that far in from both edges.
  const pad = g(20)
  const edge = Math.max(pad, Math.ceil((corner || 0) * 0.35))
  const inset = edge > pad ? `px-[${edge - pad}px] ` : ''
  const header = (
    <div className={`${inset}flex items-center gap-[${z.s(12)}px]`}>
      <div className={`w-[${f(48, 28)}px] h-[${f(48, 28)}px] shrink-0 rounded-full flex items-center justify-center ${t.step}`}>
        <Icon name={icon} size={f(26, 16)} />
      </div>
      <div className="flex-1 min-w-0 flex flex-col">
        <span className={`text-[${f(26, 17)}px] font-bold leading-tight`}>{title}</span>
        {problem ? null : <span className={`text-[${f(15, 11)}px] ${t.muted}`}>{intro}</span>}
      </div>
    </div>
  )
  const noteLine = note ? <span className={`${inset}text-[${f(13, 10)}px] ${t.muted}`}>{note}</span> : null
  if (tight && !side)
    return (
      <div className={`flex flex-col w-full h-full gap-[${g(12)}px] px-[${pad}px] py-[${edge}px] ${t.page}`}>
        <div className="flex-1 min-h-0 overflow-y-auto">
          <div className={`flex flex-col gap-[${g(12)}px]`}>
            {header}
            {problem ? <Banner t={t} z={z} text={problem} /> : null}
            {list}
            {noteLine}
          </div>
        </div>
        {action || null}
      </div>
    )
  return (
    <div className={`flex flex-col w-full h-full gap-[${g(12)}px] px-[${pad}px] py-[${edge}px] ${t.page}`}>
      {header}
      {problem ? <Banner t={t} z={z} text={problem} /> : null}
      <div className="flex-1 min-h-0 overflow-y-auto">{list}</div>
      {action || null}
      {noteLine}
    </div>
  )
}

// The big button of a setup screen: a link (a QR code on the frame, a tab in
// the preview) or a tap.
export function BigButton({ t, z, icon, label, href, onClick }: {
  t: Theme; z: Sizes; icon: string; label: string; href?: string; onClick?: () => void
}) {
  const look = `self-center flex items-center gap-[${z.s(10)}px] h-[${z.s(52)}px] px-[${z.s(28)}px] rounded-full text-[${z.s(19)}px] font-bold ${t.primary}`
  const inside = [<Icon name={icon} size={z.s(22)} />, <span>{label}</span>]
  return href ? <a href={href} className={look}>{inside}</a> : <div className={look} onClick={onClick}>{inside}</div>
}
