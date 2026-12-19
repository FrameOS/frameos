// The parts of the remote that do not care where the devices live: the card
// list's syntax, the two themes, sizes worked out from the canvas, icons,
// cards, sliders, buttons and the page tabs. app.tsx speaks to the home
// server and decides what each card shows; this file only draws.

// ---------------------------------------------------------------- the list

// The Cards setting, one card per line:
//   light.kitchen                      a card, named as the server names it
//   switch.fan | Fan                   ... with a name of its own
//   sensor.outside | icon=sun          ... with another icon
//   cover.blinds | Blinds | type=cover ... drawn as another kind of card
//   # Downstairs                       a new page (a tab) for the cards below
//   // a note                          ignored
// Cards before the first "#" line go on a page named after the title.
export type Entry = { ref: string; name: string; opts: Record<string, string> }
export type Page = { title: string; entries: Entry[] }

export function parseCards(text: string, firstTitle: string): Page[] {
  const pages: Page[] = []
  let page: Page | null = null
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('//')) continue
    if (line.startsWith('#')) {
      page = { title: line.replace(/^#+/, '').trim() || `Page ${pages.length + 1}`, entries: [] }
      pages.push(page)
      continue
    }
    const parts = line.split('|').map((part) => part.trim())
    const entry: Entry = { ref: parts[0], name: '', opts: {} }
    for (const part of parts.slice(1)) {
      const option = /^([a-zA-Z]+)\s*=\s*(.*)$/.exec(part)
      if (option) entry.opts[option[1].toLowerCase()] = option[2].trim()
      else if (part && !entry.name) entry.name = part
    }
    if (!entry.ref) continue
    if (!page) {
      page = { title: firstTitle, entries: [] }
      pages.push(page)
    }
    page.entries.push(entry)
  }
  return pages.filter((each) => each.entries.length > 0)
}

// ---------------------------------------------------------------- looks

// High contrast where the panel shows no color (black and white, greys), or
// when the scene's Contrast setting asks for it.
export const highContrast = (app) => {
  const mode = app.state.contrast || 'auto'
  return mode === 'high' || (mode === 'auto' && app.frame.color === false)
}

// Deep slate with one accent (amber) for what is on, or pure black on white
// with borders and black fills for what is on: no greys to dither.
const THEMES = {
  color: {
    page: 'bg-[#0f172a] text-slate-100',
    muted: 'text-slate-400',
    card: 'bg-[#1e293b] text-slate-100',
    cardOn: 'bg-amber-300 text-amber-950',
    cardAlert: 'bg-rose-300 text-rose-950',
    cardOff: 'bg-[#1e293b] text-slate-500',
    bubble: 'bg-[#334155] text-slate-200',
    bubbleOn: 'bg-amber-950 text-amber-300',
    bubbleAlert: 'bg-rose-950 text-rose-200',
    subOn: 'text-amber-900',
    // Sliders: the label sits on the bar, light on both its parts.
    overlay: true,
    track: 'bg-[#334155] text-slate-50',
    trackOn: 'bg-amber-950 text-amber-50',
    fill: 'bg-[#64748b]',
    fillOn: 'bg-amber-700',
    button: 'bg-[#334155] text-slate-100 active:bg-[#475569]',
    buttonOn: 'bg-amber-950 text-amber-200 active:bg-amber-900',
    picked: 'bg-amber-300 text-amber-950',
    pickedOn: 'bg-amber-50 text-amber-950',
    primary: 'bg-amber-300 text-amber-950 active:bg-amber-400',
    switchOn: 'bg-amber-950 justify-end',
    switchOff: 'bg-[#475569] justify-start',
    knob: 'bg-amber-300',
    knobOff: 'bg-slate-200',
    tab: 'text-slate-300 bg-[#1e293b]',
    tabOn: 'bg-amber-300 text-amber-950',
    error: 'text-rose-300',
    errorOn: 'text-rose-800',
    banner: 'bg-rose-950 text-rose-100',
    code: 'bg-[#1e293b] text-amber-200',
    step: 'bg-amber-300 text-amber-950',
  },
  high: {
    page: 'bg-white text-black',
    muted: 'text-black',
    card: 'bg-white text-black border-2 border-black',
    cardOn: 'bg-black text-white border-2 border-black',
    cardAlert: 'bg-black text-white border-2 border-black',
    cardOff: 'bg-white text-black border-2 border-black',
    bubble: 'bg-white text-black border-2 border-black',
    bubbleOn: 'bg-white text-black',
    bubbleAlert: 'bg-white text-black',
    subOn: 'text-white',
    // Sliders: the label above a bordered bar, so no text sits on black and white at once.
    overlay: false,
    track: 'bg-white border-2 border-black',
    trackOn: 'bg-black border-2 border-white',
    fill: 'bg-black',
    fillOn: 'bg-white',
    button: 'bg-white text-black border-2 border-black',
    buttonOn: 'bg-black text-white border-2 border-white',
    picked: 'bg-black text-white border-2 border-black',
    pickedOn: 'bg-white text-black border-2 border-white',
    primary: 'bg-black text-white border-2 border-black',
    switchOn: 'bg-white border-2 border-white justify-end',
    switchOff: 'bg-white border-2 border-black justify-start',
    knob: 'bg-black',
    knobOff: 'bg-black',
    tab: 'bg-white text-black border-2 border-black',
    tabOn: 'bg-black text-white border-2 border-black',
    error: 'text-black',
    errorOn: 'text-white',
    banner: 'bg-black text-white',
    code: 'bg-white text-black border-2 border-black',
    step: 'bg-black text-white',
  },
}
// Colour e-paper (a Spectra's six inks) has no greys: the same look on solid
// black, white text and borders where the slate ones would dither to noise.
const INK = {
  ...THEMES.color,
  page: 'bg-black text-white',
  muted: 'text-white',
  card: 'bg-black text-white border-2 border-white',
  cardOff: 'bg-black text-white border-2 border-white',
  bubble: 'bg-white text-black',
  tab: 'bg-black text-white border-2 border-white',
  code: 'bg-black text-[#ffff00] border-2 border-[#ffff00]',
  step: 'bg-[#ffff00] text-black',
}
export type Theme = typeof THEMES.color
export const themeOf = (app): Theme =>
  highContrast(app) ? THEMES.high : app.frame.paper === true ? INK : THEMES.color

// Every length comes from the canvas: 1 at 800x480 or 480x480, less on a
// smaller one; a big panel makes it larger by the frame's render scale
// (automatic: 2 on a 10" e-paper), not here. s(16) is what 16 px is on this frame.
// `clear`: how far in from both edges a thing at a corner keeps clear of the
// glass's rounded corners (context.cornerRadius, docs/scene-guide.md
// "Rounded corners"), 0 on square glass.
export function sizesOf(app, context) {
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const k = Math.max(0.85, Math.min(1, Math.min(W, H) / 480))
  const s = (px: number) => Math.round(px * k)
  return { W, H, k, s, portrait: H > W, clear: Math.ceil((context.cornerRadius || 0) * 0.35) }
}
// `round`: the panel's whole canvas on a round panel (only the circle inside
// it shows), with W and H the square inside that circle.
export type Sizes = ReturnType<typeof sizesOf> & { round?: { W: number; H: number } }

// On a round panel: the UI in the square inside the circle, 12 px in from
// the rim; elsewhere the UI as it is.
export function roundRoom(t: Theme, z: Sizes, ui: any) {
  if (!z.round) return ui
  const { W, H } = z.round
  return (
    <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
      <div className={`absolute left-[${(W - z.W) >> 1}px] top-[${(H - z.H) >> 1}px] w-[${z.W}px] h-[${z.H}px]`}>{ui}</div>
    </div>
  )
}

// How many columns: the setting, or as many cards as fit side by side.
export function columnsFor(setting: string, z: Sizes, compact: boolean) {
  const asked = parseInt(setting, 10)
  if (asked >= 1 && asked <= 6) return asked
  const inner = z.W - z.s(32)
  const fits = Math.floor(inner / z.s(compact ? 160 : 215))
  return Math.max(1, Math.min(4, fits))
}

// ---------------------------------------------------------------- icons

// Line icons in a 24x24 box, drawn in the text color. Each is one path (a few
// with an extra circle); names are what "| icon=..." takes.
const PATHS: Record<string, string> = {
  bulb: 'M9 18h6M10 22h4M12 2a7 7 0 0 0-4 12.7V17h8v-2.3A7 7 0 0 0 12 2z',
  power: 'M12 2v10M18.4 6.6a9 9 0 1 1-12.8 0',
  plug: 'M9 2v6M15 2v6M6 8h12v4a6 6 0 0 1-12 0zM12 18v4',
  fan: 'M10.8 16.4a6.1 6.1 0 0 1-8.6-7l5.4 1.4a6.1 6.1 0 0 1 7-8.6l-1.4 5.4a6.1 6.1 0 0 1 8.6 7l-5.4-1.4a6.1 6.1 0 0 1-7 8.6z',
  thermostat: 'M14 14.8V4.5a2.5 2.5 0 0 0-5 0v10.3a4.5 4.5 0 1 0 5 0zM11.5 17.5v-6',
  flame: 'M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.4-.5-2-1-3-1.1-2.1-.2-4.1 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.2.4-2.3 1-3a2.5 2.5 0 0 0 2.5 2.5z',
  snowflake: 'M12 2v20M3.3 7l17.4 10M3.3 17L20.7 7M9 4l3 2 3-2M9 20l3-2 3 2',
  blinds: 'M4 3h16M5 3v15M19 3v15M5 7h14M5 11h14M5 15h14M4 18h16M12 18v3',
  tv: 'M3 7h18v13H3zM17 2l-5 5-5-5',
  speaker: 'M6 2h12v20H6zM12 6h.01M12 11a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z',
  music: 'M9 18V5l12-2v13M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM21 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
  lock: 'M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4M12 15v2',
  unlock: 'M5 11h14v10H5zM8 11V7a4 4 0 0 1 7.7-1.5M12 15v2',
  sparkles: 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9zM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z',
  script: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zM10 8l6 4-6 4z',
  button: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z',
  bell: 'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 0 1-3.4 0',
  gauge: 'M12 14l4-4M3.3 19a10 10 0 1 1 17.4 0z',
  droplet: 'M12 2.7l5.7 5.6a8 8 0 1 1-11.4 0z',
  bolt: 'M13 2L3 14h9l-1 8 10-12h-9z',
  battery: 'M2 7h16v10H2zM22 11v2M6 10v4M10 10v4',
  door: 'M6 21V3h12v18M3 21h18M14 12h.01',
  window: 'M4 3h16v18H4zM12 3v18M4 12h16',
  motion: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  shield: 'M12 2l8 3v6c0 5-3.4 9.4-8 11-4.6-1.6-8-6-8-11V5z',
  vacuum: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM8 8.5h8M12 13a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z',
  sun: 'M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10zM12 1v2M12 21v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M1 12h2M21 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4',
  moon: 'M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z',
  cloud: 'M17.5 19H9a7 7 0 1 1 6.7-9h1.8a4.5 4.5 0 1 1 0 9z',
  partly: 'M12 2v2M4.9 4.9l1.4 1.4M2 12h2M16 6.5a4 4 0 0 0-7.6 2M17 20H8.5a5 5 0 1 1 4.8-6.5h1.2a3.25 3.25 0 1 1 2.5 6.5z',
  rain: 'M16 13v8M8 13v8M12 15v8M20 16.6A5 5 0 0 0 18 7h-1.3A8 8 0 1 0 4 15.3',
  snow: 'M20 17.6A5 5 0 0 0 18 8h-1.3A8 8 0 1 0 4 16.3M8 16h.01M8 20h.01M12 18h.01M12 22h.01M16 16h.01M16 20h.01',
  storm: 'M19 16.9A5 5 0 0 0 18 7h-1.3a8 8 0 1 0-11.7 9M13 11l-4 6h6l-4 6',
  fog: 'M4 9h16M3 13h18M5 17h14M8 21h8M7 5h10',
  wind: 'M17.7 7.7A2.5 2.5 0 1 1 19.5 12H2M9.6 4.6A2 2 0 1 1 11 8H2M12.6 19.4A2 2 0 1 0 14 16H2',
  home: 'M3 10l9-7 9 7v11h-6v-6H9v6H3z',
  person: 'M12 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM4 21a8 8 0 0 1 16 0',
  robot: 'M5 8h14v12H5zM12 4v4M9 13h.01M15 13h.01M9 17h6',
  toggle: 'M7 6h10a6 6 0 0 1 0 12H7A6 6 0 0 1 7 6zM16 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  slider: 'M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6',
  alert: 'M12 3l10 18H2zM12 10v4M12 17v.01',
  flow: 'M13 2L3 14h9l-1 8 10-12h-9z',
  heater: 'M4 4h16v16H4zM8 8v8M12 8v8M16 8v8',
  water: 'M7 16.3c2.2 0 4-1.8 4-4 0-1.2-.6-2.3-1.8-3.3S7.2 6.5 7 5.3c-.2 1.2-1 2.4-2.2 3.4S3 11.1 3 12.3c0 2.2 1.8 4 4 4zM12.6 6.6C13.3 5.5 13.8 4.4 14 3.3c.5 2.5 2 4.9 4 6.5s3 3.5 3 5.5a7 7 0 0 1-11.9 5',
  refresh: 'M21 12a9 9 0 1 1-2.6-6.4L21 8M21 3v5h-5',
  play: 'M7 4l13 8-13 8z',
  pause: 'M7 4h3v16H7zM14 4h3v16h-3z',
  next: 'M5 4l10 8-10 8zM19 5v14',
  prev: 'M19 20L9 12l10-8zM5 19V5',
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  up: 'M6 15l6-6 6 6',
  down: 'M6 9l6 6 6-6',
  stop: 'M7 7h10v10H7z',
  dock: 'M3 10l9-7 9 7v11H3zM9 21v-6h6v6',
  check: 'M5 12l5 5L20 7',
  volume: 'M11 5L6 9H2v6h4l5 4zM15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14',
}
// Home Assistant's mdi: names (an entity's own icon) for the ones drawn here.
const ALIASES: Record<string, string> = {
  lightbulb: 'bulb', light: 'bulb', lamp: 'bulb', 'ceiling-light': 'bulb', 'floor-lamp': 'bulb', 'lightbulb-group': 'bulb',
  'power-plug': 'plug', socket: 'plug', outlet: 'plug', 'power-socket-eu': 'plug', 'toggle-switch': 'toggle', switch: 'toggle',
  thermometer: 'thermostat', temperature: 'thermostat', 'home-thermometer': 'thermostat', radiator: 'heater', fire: 'flame',
  'window-shutter': 'blinds', 'blinds-horizontal': 'blinds', curtains: 'blinds', shutter: 'blinds', cover: 'blinds', 'roller-shade': 'blinds', garage: 'door',
  television: 'tv', 'speaker-wireless': 'speaker', 'cast-audio': 'speaker', radio: 'music', 'lock-open': 'unlock', 'lock-open-variant': 'unlock',
  palette: 'sparkles', scene: 'sparkles', 'movie-open': 'sparkles', 'script-text': 'script', 'gesture-tap': 'button', doorbell: 'bell',
  'water-percent': 'droplet', humidity: 'droplet', flash: 'bolt', lightning: 'bolt', 'lightning-bolt': 'bolt', power: 'power', energy: 'bolt',
  'door-open': 'door', 'door-closed': 'door', 'window-open': 'window', 'window-closed': 'window', 'motion-sensor': 'motion', eye: 'motion',
  'shield-home': 'shield', 'shield-lock': 'shield', alarm: 'shield', 'robot-vacuum': 'vacuum', 'weather-sunny': 'sun',
  'weather-night': 'moon', 'weather-cloudy': 'cloud', 'weather-partly-cloudy': 'partly', 'weather-rainy': 'rain', 'weather-pouring': 'rain',
  'weather-snowy': 'snow', 'weather-lightning': 'storm', 'weather-fog': 'fog', 'weather-windy': 'wind', account: 'person', 'home-assistant': 'home',
  'robot-happy': 'robot', automation: 'robot', 'water-pump': 'water', sprinkler: 'water', valve: 'water',
}
export const iconName = (name?: string): string => {
  const key = String(name || '').replace(/^mdi:/, '').toLowerCase()
  return PATHS[key] ? key : ALIASES[key] || ''
}

const FILLED: Record<string, boolean> = { play: true, pause: true, next: true, prev: true, stop: true }

export const Icon = ({ name, size }: { name: string; size: number }) => {
  const filled = FILLED[name]
  return (
    <svg className={`w-[${size}px] h-[${size}px] shrink-0`} viewBox="0 0 24 24"
      fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={filled ? 0 : 2}
      strokeLinecap="round" strokeLinejoin="round">
      <path d={PATHS[name] || PATHS.toggle} />
    </svg>
  )
}

// ---------------------------------------------------------------- helpers

export const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value))

// A number as people read it: at most one decimal, none for big values.
export function niceNumber(value: number, decimals?: number) {
  if (!Number.isFinite(value)) return '-'
  if (decimals !== undefined && decimals >= 0) return value.toFixed(Math.min(decimals, 2))
  const abs = Math.abs(value)
  if (abs >= 100 || Number.isInteger(value)) return String(Math.round(value))
  return value.toFixed(1)
}

export const capitalize = (text: string) => (text ? text.charAt(0).toUpperCase() + text.slice(1) : text)
// "heat_cool" -> "Heat cool", "armed_away" -> "Armed away"
export const words = (text: string) => capitalize(String(text ?? '').replace(/_/g, ' '))

export function clockTime(at: number) {
  const date = new Date(at)
  return `${date.getHours()}:${String(date.getMinutes()).padStart(2, '0')}`
}
// "just now", "5 min ago", "3 h ago", or the time.
export function ago(at: number, now: number) {
  if (!at) return ''
  const minutes = Math.round((now - at) / 60000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)} h ago`
  return `${Math.round(minutes / 1440)} d ago`
}

// ---------------------------------------------------------------- parts

// A slider. On a fast panel (an LCD) it follows the finger and sends the
// value when the finger lifts; on e-paper a tap sets it (one refresh, one
// request). `draft` is the value while the finger is down, kept by the app.
export function Slider({ t, z, on, value, label, icon, fast, onDraft, onSet }: {
  t: Theme; z: Sizes; on: boolean; value: number; label: string; icon: string; fast: boolean
  onDraft: (fraction: number) => void; onSet: (fraction: number) => void
}) {
  const at = (e) => clamp(e.localX / Math.max(1, e.width), 0, 1)
  const percent = Math.round(clamp(value, 0, 1) * 100)
  const down = fast ? (e) => onDraft(at(e)) : undefined
  const move = fast ? (e) => { if (e.buttons) onDraft(at(e)) } : undefined
  const up = fast ? (e) => onSet(at(e)) : undefined
  const tap = fast ? undefined : (e) => onSet(at(e))
  const text = (
    <div className={`flex items-center gap-[${z.s(8)}px] text-[${z.s(15)}px] font-semibold ${t.overlay ? 'h-full' : ''}`}>
      <Icon name={icon} size={z.s(18)} />
      <span className="flex-1 truncate">{label}</span>
    </div>
  )
  if (!t.overlay)
    return (
      <div className={`flex flex-col gap-[${z.s(4)}px]`} onPointerDown={down} onPointerMove={move} onPointerUp={up} onClick={tap}>
        {text}
        <div className={`h-[${z.s(20)}px] rounded-full ${on ? t.trackOn : t.track}`}>
          <div className={`h-full w-[${percent}%] rounded-full ${on ? t.fillOn : t.fill}`} />
        </div>
      </div>
    )
  return (
    <div className={`relative h-[${z.s(40)}px] rounded-full ${on ? t.trackOn : t.track}`}
      onPointerDown={down} onPointerMove={move} onPointerUp={up} onClick={tap}>
      <div className={`h-full w-[${percent}%] rounded-full ${on ? t.fillOn : t.fill}`} />
      <div className={`absolute inset-0 px-[${z.s(12)}px]`}>{text}</div>
    </div>
  )
}

// A round or wide button with an icon and/or a label.
export function Button({ t, z, on, icon, label, picked, wide, onClick }: {
  t: Theme; z: Sizes; on: boolean; icon?: string; label?: string; picked?: boolean; wide?: boolean; onClick: () => void
}) {
  const look = picked ? (on ? t.pickedOn : t.picked) : on ? t.buttonOn : t.button
  return (
    <div className={`${wide ? 'flex-1' : ''} min-w-0 h-[${z.s(44)}px] ${label ? `px-[${z.s(wide ? 4 : 10)}px]` : wide ? '' : `w-[${z.s(44)}px]`} rounded-full flex items-center justify-center gap-[${z.s(6)}px] text-[${z.s(15)}px] font-semibold ${look}`}
      onClick={onClick}>
      {icon ? <Icon name={icon} size={z.s(20)} /> : null}
      {label ? <span className="truncate">{label}</span> : null}
    </div>
  )
}

// The on/off switch drawn at a card's right.
export const Switch = ({ t, z, on }: { t: Theme; z: Sizes; on: boolean }) => (
  <div className={`flex items-center shrink-0 w-[${z.s(52)}px] h-[${z.s(30)}px] px-[${z.s(4)}px] rounded-full ${on ? t.switchOn : t.switchOff}`}>
    <div className={`w-[${z.s(20)}px] h-[${z.s(20)}px] rounded-full ${on ? t.knob : t.knobOff}`} />
  </div>
)

export type Look = 'on' | 'off' | 'alert' | 'normal' | 'gone'

// A card: an icon, the name and a line under it, something at the right (a
// switch, a big value), and the card's controls under that. A tap on the top
// row runs onTap (a toggle, say).
export function Card({ t, z, look, icon, name, sub, right, error, compact, onTap, children }: {
  t: Theme; z: Sizes; look: Look; icon: string; name: string; sub?: string; right?: any; error?: string
  compact?: boolean; onTap?: () => void; children?: any
}) {
  const on = look === 'on' || look === 'alert'
  const shell = look === 'on' ? t.cardOn : look === 'alert' ? t.cardAlert : look === 'gone' ? t.cardOff : t.card
  const bubble = look === 'on' ? t.bubbleOn : look === 'alert' ? t.bubbleAlert : t.bubble
  const bubbleSize = z.s(compact ? 34 : 42)
  return (
    <div className={`flex flex-col gap-[${z.s(10)}px] rounded-[${z.s(18)}px] p-[${z.s(compact ? 10 : 12)}px] ${shell}`}>
      <div className={`flex items-center gap-[${z.s(10)}px] min-h-[${z.s(44)}px]`} onClick={onTap}>
        <div className={`w-[${bubbleSize}px] h-[${bubbleSize}px] shrink-0 rounded-full flex items-center justify-center ${bubble}`}>
          <Icon name={icon} size={z.s(compact ? 18 : 22)} />
        </div>
        <div className="flex-1 min-w-0 flex flex-col">
          <span className={`text-[${z.s(compact ? 15 : 17)}px] font-semibold truncate`}>{name}</span>
          {error ? (
            <span className={`text-[${z.s(13)}px] line-clamp-2 ${on ? t.errorOn : t.error}`}>{error}</span>
          ) : sub ? (
            <span className={`text-[${z.s(13)}px] truncate ${on ? t.subOn : t.muted}`}>{sub}</span>
          ) : null}
        </div>
        {right}
      </div>
      {compact ? null : children}
    </div>
  )
}

// A big value at a card's right: "21.5" and its unit.
export const Value = ({ z, text, unit }: { z: Sizes; text: string; unit?: string }) => {
  // A degree sign belongs to the number; other units sit small after it.
  const joined = unit === '°' || unit === '°C' || unit === '°F'
  return (
    <div className="flex items-end shrink-0">
      <span className={`text-[${z.s(26)}px] font-bold leading-none`}>{joined ? `${text}°` : text}</span>
      {unit && !joined ? <span className={`text-[${z.s(14)}px] ml-[${z.s(3)}px] pb-[${z.s(2)}px]`}>{unit}</span> : null}
      {unit && joined && unit !== '°' ? <span className={`text-[${z.s(14)}px] pb-[${z.s(2)}px]`}>{unit.slice(1)}</span> : null}
    </div>
  )
}

// The page tabs. Scrolls sideways when there are more than fit.
export function Tabs({ t, z, pages, page, onPick }: { t: Theme; z: Sizes; pages: Page[]; page: number; onPick: (index: number) => void }) {
  if (pages.length < 2) return null
  return (
    <div className="overflow-x-auto shrink-0">
      <div className={`flex gap-[${z.s(8)}px]`}>
        {pages.map((each, index) => (
          <div className={`shrink-0 h-[${z.s(44)}px] px-[${z.s(18)}px] rounded-full flex items-center text-[${z.s(16)}px] font-semibold whitespace-nowrap ${index === page ? t.tabOn : t.tab}`}
            onClick={() => onPick(index)}>
            {each.title}
          </div>
        ))}
      </div>
    </div>
  )
}

// The top bar: the title, when it was updated, and a button to fetch again.
// `inset`: how much further in from the sides its ends go.
export function Header({ t, z, title, updated, onRefresh, inset = 0 }: { t: Theme; z: Sizes; title: string; updated: string; onRefresh: () => void; inset?: number }) {
  return (
    <div className={`flex items-center gap-[12px] shrink-0${inset > 0 ? ` px-[${inset}px]` : ''}`}>
      <span className={`flex-1 min-w-0 truncate text-[${z.s(28)}px] font-bold`}>{title}</span>
      {updated ? <span className={`text-[${z.s(14)}px] ${t.muted}`}>{updated}</span> : null}
      <div className={`w-[${z.s(44)}px] h-[${z.s(44)}px] rounded-full flex items-center justify-center ${t.button}`} onClick={onRefresh}>
        <Icon name="refresh" size={z.s(20)} />
      </div>
    </div>
  )
}

// A screen that says what to set up, step by step. A short screen (a 4.2"
// e-paper, a 2.8" LCD, a watch) scrolls the header, the steps and the note as
// one column, with less room between them and no text under 10 px; a short
// and wide one (a 5.79" strip) puts the steps side by side. A big panel sets
// it larger, up to two and a half times the size it has at 480 px (a
// landscape one wraps its lines less, so it takes a little more).
export function SetupScreen({ t, z, icon, title, intro, steps, note }: {
  t: Theme; z: Sizes; icon: string; title: string; intro: string; steps: { head: string; text: string; code?: string }[]; note?: string
}) {
  if (z.round) return <RoundSetupScreen t={t} z={z} icon={icon} title={title} intro={intro} steps={steps} note={note} />
  const tight = z.H < 400
  const side = tight && z.W >= z.H * 2.4
  const up = Math.max(1, Math.min(2.5, z.W / 480, z.H / (z.W > z.H ? 560 : 640)))
  const g = (px: number) => Math.round(z.s(px) * up * (tight ? 0.55 : 1))
  // Type never under what reads on a small panel (a little more with the
  // steps side by side, which leaves the room).
  const f = (px: number, least: number) => Math.max(Math.round(least * (side ? 1.2 : 1)), Math.round(z.s(px) * up))
  // Clear of the glass's rounded corners: the header at the top and the note
  // at the bottom sit `z.clear` in from both edges.
  const pad = g(20)
  const edge = Math.max(pad, z.clear || 0)
  const inset = edge > pad ? `px-[${edge - pad}px] ` : ''
  const header = (
    <div className={`${inset}flex items-center gap-[${g(12)}px]`}>
      <div className={`w-[${f(48, 28)}px] h-[${f(48, 28)}px] shrink-0 rounded-full flex items-center justify-center ${t.bubble}`}>
        <Icon name={icon} size={f(26, 16)} />
      </div>
      <div className="flex-1 min-w-0 flex flex-col">
        <span className={`text-[${f(26, 17)}px] font-bold leading-tight`}>{title}</span>
        <span className={`text-[${f(15, 11)}px] ${t.muted}`}>{intro}</span>
      </div>
    </div>
  )
  const list = (
    <div className={`flex ${side ? 'flex-row' : 'flex-col'} gap-[${g(10)}px]`}>
      {steps.map((step, index) => (
        <div className={`flex ${side ? 'flex-1 min-w-0' : ''} gap-[${f(12, 8)}px] rounded-[${f(14, 10)}px] px-[${f(12, 8)}px] py-[${g(12)}px] ${t.card}`}>
          <div className={`w-[${f(30, 20)}px] h-[${f(30, 20)}px] shrink-0 rounded-full flex items-center justify-center text-[${f(16, 12)}px] font-bold ${t.step}`}>
            {index + 1}
          </div>
          <div className={`flex-1 min-w-0 flex flex-col gap-[${tight ? 1 : Math.round(4 * up)}px]`}>
            <span className={`text-[${f(17, 12)}px] font-semibold`}>{step.head}</span>
            <span className={`text-[${f(14, 10)}px] ${t.muted}`}>{step.text}</span>
            {step.code ? (
              <span className={`self-start rounded-[8px] px-[${f(8, 6)}px] ${tight ? '' : 'py-[2px] '}font-mono text-[${f(13, 10)}px] ${t.code}`}>{step.code}</span>
            ) : null}
          </div>
        </div>
      ))}
    </div>
  )
  const noteLine = note ? <span className={`${inset}text-[${f(13, 10)}px] ${t.muted}`}>{note}</span> : null
  if (tight && !side)
    return (
      <div className={`flex flex-col w-full h-full px-[${pad}px] py-[${edge}px] ${t.page}`}>
        <div className="flex-1 min-h-0 overflow-y-auto">
          <div className={`flex flex-col gap-[${g(12)}px]`}>
            {header}
            {list}
            {noteLine}
          </div>
        </div>
      </div>
    )
  return (
    <div className={`flex flex-col w-full h-full gap-[${g(12)}px] px-[${pad}px] py-[${edge}px] ${t.page}`}>
      {header}
      <div className="flex-1 min-h-0 overflow-y-auto">{list}</div>
      {noteLine}
    </div>
  )
}

// The same on a round panel: the icon and the title in the cap at the top,
// the rest below them in a box as wide as the circle, scrolling, with its
// scroll bar along the rim.
function RoundSetupScreen({ t, z, icon, title, intro, steps, note }: {
  t: Theme; z: Sizes; icon: string; title: string; intro: string; steps?: { head: string; text: string; code?: string }[]; note?: string
}) {
  const { W, H } = z.round!
  const r = Math.min(W, H) / 2
  const top = Math.round(H / 2 - r * 0.42)
  const bottom = Math.round(H / 2 + r * 0.66)
  // As wide as the circle is at the box's top and bottom, 12 px in.
  const w = Math.floor(2 * Math.sqrt((r - 12) ** 2 - (r * 0.66) ** 2))
  return (
    <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
      <div className={`absolute left-0 top-[${Math.round(H / 2 - r * 0.84)}px] w-[${W}px] h-[${Math.round(r * 0.4)}px] flex flex-col items-center justify-end gap-[${z.s(6)}px]`}>
        <div className={`w-[${z.s(40)}px] h-[${z.s(40)}px] shrink-0 rounded-full flex items-center justify-center ${t.bubble}`}>
          <Icon name={icon} size={z.s(22)} />
        </div>
        <span className={`w-[${Math.round(r * 1.3)}px] text-center text-[${z.s(21)}px] font-bold leading-tight`}>{title}</span>
      </div>
      <div className={`absolute left-[${Math.round((W - w) / 2)}px] top-[${top}px] w-[${w}px] h-[${bottom - top}px] overflow-y-auto`}>
        <div className={`flex flex-col gap-[${z.s(10)}px] pb-[${z.s(12)}px]`}>
          <span className={`text-center text-[${z.s(15)}px] ${t.muted}`}>{intro}</span>
          {(steps || []).map((step, index) => (
            <div className={`flex gap-[${z.s(10)}px] rounded-[${z.s(14)}px] p-[${z.s(10)}px] ${t.card}`}>
              <div className={`w-[${z.s(28)}px] h-[${z.s(28)}px] shrink-0 rounded-full flex items-center justify-center text-[${z.s(15)}px] font-bold ${t.step}`}>
                {index + 1}
              </div>
              <div className="flex-1 min-w-0 flex flex-col gap-[4px]">
                <span className={`text-[${z.s(16)}px] font-semibold`}>{step.head}</span>
                <span className={`text-[${z.s(14)}px] ${t.muted}`}>{step.text}</span>
                {step.code ? (
                  <span className={`self-start rounded-[8px] px-[${z.s(8)}px] py-[2px] font-mono text-[${z.s(14)}px] ${t.code}`}>{step.code}</span>
                ) : null}
              </div>
            </div>
          ))}
          {note ? <span className={`text-[${z.s(14)}px] ${t.muted}`}>{note}</span> : null}
        </div>
      </div>
    </div>
  )
}

// A card asking "are you sure?" in place of the card (a lock, say).
export function Confirm({ t, z, icon, question, yes, onYes, onNo }: {
  t: Theme; z: Sizes; icon: string; question: string; yes: string; onYes: () => void; onNo: () => void
}) {
  return (
    <div className={`flex flex-col gap-[${z.s(10)}px] rounded-[${z.s(18)}px] p-[${z.s(12)}px] ${t.card}`}>
      <div className={`flex items-center gap-[${z.s(10)}px] min-h-[${z.s(44)}px]`}>
        <Icon name={icon} size={z.s(24)} />
        <span className={`flex-1 text-[${z.s(17)}px] font-semibold`}>{question}</span>
      </div>
      <div className={`flex gap-[${z.s(8)}px]`}>
        <Button t={t} z={z} on={false} label="Cancel" wide onClick={onNo} />
        <div className={`flex-1 h-[${z.s(44)}px] rounded-full flex items-center justify-center text-[${z.s(15)}px] font-bold ${t.primary}`} onClick={onYes}>
          {yes}
        </div>
      </div>
    </div>
  )
}
