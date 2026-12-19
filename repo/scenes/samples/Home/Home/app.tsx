// @name Home
// @background #0f172a
// @refresh 3600
// A home panel: tap a tile to switch it, the header counts what is on.
// frameos.remember keeps the switches between renders, until the scene unloads.
// Each tile is memo()'d and reads its own switch, a signal: a tap runs only the
// tile it switched and the count, not get(), and the frame takes the others
// back as they were drawn.
const Icon = ({ children, size }) => (
  <svg className={size || 'w-9 h-9'} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
    {children}
  </svg>
)
const Bulb = ({ size }) => <Icon size={size}><path d="M9 18h6M10 22h4M12 2a7 7 0 0 0-4 12.7V17h8v-2.3A7 7 0 0 0 12 2z" /></Icon>
const Flame = ({ size }) => <Icon size={size}><path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.4-.5-2-1-3-1.1-2.1-.2-4.1 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.2.4-2.3 1-3a2.5 2.5 0 0 0 2.5 2.5z" /></Icon>
const Fan = ({ size }) => <Icon size={size}><path d="M10.8 16.4a6.1 6.1 0 0 1-8.6-7l5.4 1.4a6.1 6.1 0 0 1 7-8.6l-1.4 5.4a6.1 6.1 0 0 1 8.6 7l-5.4-1.4a6.1 6.1 0 0 1-7 8.6z" /><circle cx={12} cy={12} r={1} /></Icon>
const Lock = ({ size }) => <Icon size={size}><rect x={4} y={11} width={16} height={10} rx={2} /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></Icon>
const Music = ({ size }) => <Icon size={size}><path d="M9 18V5l12-2v13" /><circle cx={6} cy={18} r={3} /><circle cx={18} cy={16} r={3} /></Icon>
const Tv = ({ size }) => <Icon size={size}><rect x={2} y={7} width={20} height={14} rx={2} /><path d="M17 2l-5 5-5-5" /></Icon>

// `tone` is a tile's color when on; `ink` the same on colour e-paper (a
// Spectra's six inks), a solid ink with the black or white that reads on it.
const YELLOW = 'bg-[#ffff00] text-black'
const RED = 'bg-[#ff0000] text-white'
const BLUE = 'bg-[#0000ff] text-white'
const GREEN = 'bg-[#00ff00] text-white'
const devices = [
  { name: 'Living room', Icon: Bulb, on: 'Lights 80%', off: 'Lights off', tone: 'bg-amber-300 text-amber-950', ink: YELLOW },
  { name: 'Heating', Icon: Flame, on: 'Heating to 21°', off: 'Off, 17° inside', tone: 'bg-orange-400 text-orange-950', ink: RED },
  { name: 'Bedroom fan', Icon: Fan, on: 'Speed 2', off: 'Off', tone: 'bg-sky-300 text-sky-950', ink: BLUE },
  { name: 'Front door', Icon: Lock, on: 'Locked', off: 'Unlocked', tone: 'bg-emerald-300 text-emerald-950', ink: GREEN },
  { name: 'Kitchen radio', Icon: Music, on: 'Playing jazz', off: 'Paused', tone: 'bg-violet-300 text-violet-950', ink: BLUE },
  { name: 'TV', Icon: Tv, on: 'On, channel 4', off: 'Standby', tone: 'bg-rose-300 text-rose-950', ink: RED },
]

// High contrast where the panel shows no color (black and white, greys), or
// when the scene's Contrast setting asks for it.
const highContrast = (app) => {
  const mode = app.state.contrast || 'auto'
  return mode === 'high' || (mode === 'auto' && app.frame.color === false)
}

// A tile that is on takes its device's color, or black in high contrast.
const THEMES = {
  color: {
    page: 'bg-slate-900 text-white',
    muted: 'text-slate-400',
    tile: '',
    tileOn: '',
    tileOff: 'bg-white/10 text-slate-300',
    switchOn: 'px-1 justify-end bg-black/20',
    switchOff: 'px-1 justify-start bg-white/15',
    knob: 'bg-white',
    sub: 'opacity-70',
  },
  high: {
    page: 'bg-white text-black',
    muted: 'text-black',
    tile: 'border-2 border-black',
    tileOn: 'bg-black text-white',
    tileOff: 'bg-white text-black',
    switchOn: 'px-[2px] border-2 border-white justify-end bg-white',
    switchOff: 'px-[2px] border-2 border-black justify-start bg-white',
    knob: 'bg-black',
    sub: '',
  },
  // Colour e-paper: no greys or see-through fills, which its six inks make
  // noise of. Off tiles are outlined in white on black, on tiles a solid ink;
  // the switch an outline with its knob, white (black on the yellow tile).
  ink: {
    page: 'bg-black text-white',
    muted: 'text-white',
    tile: 'border-2 border-white',
    tileOn: '',
    tileOff: 'bg-black text-white',
    switchOn: 'px-[2px] border-2 border-white justify-end',
    switchOff: 'px-[2px] border-2 border-white justify-start',
    knob: 'bg-white',
    sub: '',
  },
}
const themeOf = (app) => (highContrast(app) ? THEMES.high : app.frame.paper === true ? THEMES.ink : THEMES.color)

// Three sizes: compact where the tiles are small (a watch, a 2.8" screen, a
// short strip), the one made for 480 to 800 px, and twice that where the
// canvas is over 1150 px on its shorter side (a 13.3" e-paper at scale 1),
// whose tiles would otherwise be huge around small words. `pad` and
// `padHigh` are a tile's padding, the latter inside its 2 px border; `edge`
// is the page's, in px.
const SIZES = {
  compact: {
    page: 'gap-2 p-[10px]', edge: 10, title: 'text-2xl', count: 'text-sm', grid: 'gap-[6px]',
    tile: 'rounded-2xl', pad: 'p-2', padHigh: 'p-[6px]', icon: 'w-5 h-5', switch: 'w-9 h-5', knob: 'w-3 h-3',
    name: 'text-sm leading-tight line-clamp-2', sub: 'text-xs truncate',
  },
  normal: {
    page: 'gap-4 p-5', edge: 20, title: 'text-3xl', count: 'text-lg', grid: 'gap-3',
    tile: 'rounded-3xl', pad: 'p-4', padHigh: 'p-[14px]', icon: 'w-9 h-9', switch: 'w-12 h-7', knob: 'w-5 h-5',
    name: 'text-lg', sub: 'text-sm',
  },
  large: {
    page: 'gap-8 p-10', edge: 40, title: 'text-6xl', count: 'text-4xl', grid: 'gap-6',
    tile: 'rounded-[48px]', pad: 'p-8', padHigh: 'p-[30px]', icon: 'w-[72px] h-[72px]', switch: 'w-24 h-14 px-[6px]', knob: 'w-10 h-10',
    name: 'text-4xl', sub: 'text-[28px] leading-10',
  },
}

// A switch per device and how many are on: a tap runs only what reads them.
const switches = devices.map(() => signal(false))
const count = signal(0)
const show = (state) => {
  state.forEach((on, i) => { switches[i].value = on })
  count.value = state.filter(Boolean).length
}
let state = null
const load = () => {
  if (state === null) {
    state = frameos.recall('home') ?? [true, true, false, true, false, false]
    show(state)
  }
}
const toggle = (i) => { state[i] = !state[i]; frameos.remember('home', state); show(state) }

const Count = memo(({ t, s }) => <span className={`${s.count} ${t.muted}`}>{`${count.value} of ${devices.length} on`}</span>)

const Tile = memo(({ i, t, s }) => {
  const d = devices[i]
  const on = switches[i].value
  // On the yellow ink, the switch is drawn in black.
  const dark = t === THEMES.ink && on && d.ink === YELLOW
  const black = (classes) => (dark ? classes.replace(/border-white/g, 'border-black').replace(/bg-white/g, 'bg-black') : classes)
  return (
    <div className={`flex flex-col justify-between ${s.tile} ${t === THEMES.color ? s.pad : s.padHigh} ${t.tile} ${on ? t.tileOn || (t === THEMES.ink ? d.ink : d.tone) : t.tileOff}`}
      onClick={() => toggle(i)}>
      <div className="flex items-start justify-between">
        {d.Icon({ size: s.icon })}
        <div className={`flex items-center ${s.switch} rounded-full ${black(on ? t.switchOn : t.switchOff)}`}>
          <div className={`${s.knob} rounded-full ${black(t.knob)}`} />
        </div>
      </div>
      <div className="flex flex-col min-w-0">
        <span className={`${s.name} font-semibold`}>{d.name}</span>
        <span className={`${s.sub} ${t.sub}`}>{on ? d.on : d.off}</span>
      </div>
    </div>
  )
})

// On a round panel the tiles are round, in a ring around the count.
const RoundCount = memo(({ t, size }) => (
  <span className={`text-[${size}px] ${t.muted}`}>{`${count.value} of ${devices.length} on`}</span>
))
const RoundTile = memo(({ i, t, d: size, x, y, text }) => {
  const d = devices[i]
  const on = switches[i].value
  return (
    <div className={`absolute left-[${x}px] top-[${y}px] w-[${size}px] h-[${size}px] rounded-full flex flex-col items-center justify-center gap-[2px] ${t === THEMES.color ? '' : t.tile} ${on ? t.tileOn || (t === THEMES.ink ? d.ink : d.tone) : t.tileOff}`}
      onClick={() => toggle(i)}>
      {d.Icon({})}
      <span className={`text-[${text}px] leading-tight font-semibold text-center w-[${Math.round(size * 0.8)}px]`}>{d.name}</span>
    </div>
  )
})

const getRound = (context, t) => {
  const W = context.imageWidth, H = context.imageHeight
  const size = Math.min(W, H), r = size / 2
  const k = r / 240
  const tile = Math.round(r * 0.47)
  const ring = r - Math.max(12, Math.round(14 * k)) - tile / 2
  return (
    <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
      <div className={`absolute left-[${(W - size) >> 1}px] top-[${(H - size) >> 1}px] w-[${size}px] h-[${size}px]`}>
        <div className={`absolute left-[${Math.round(r - ring * 0.62)}px] top-[${Math.round(r - ring * 0.4)}px] w-[${Math.round(ring * 1.24)}px] h-[${Math.round(ring * 0.8)}px] flex flex-col items-center justify-center`}>
          <span className={`text-[${Math.max(20, Math.round(30 * k))}px] font-bold`}>Home</span>
          <RoundCount t={t} size={Math.max(14, Math.round(17 * k))} />
        </div>
        {devices.map((_, i) => {
          const a = (i / devices.length) * 2 * Math.PI
          return <RoundTile i={i} t={t} d={tile} text={Math.max(14, Math.round(14 * k))}
            x={Math.round(r + ring * Math.sin(a) - tile / 2)} y={Math.round(r - ring * Math.cos(a) - tile / 2)} />
        })}
      </div>
    </div>
  )
}

// Which size, and how many columns: three on a short screen wider than tall.
const sizeFor = (W, H) => {
  if (Math.min(W, H) >= 1150) return [SIZES.large, 2]
  const cols = H < 340 && W > H * 1.2 ? 3 : 2
  const rows = devices.length / cols
  // What a tile of the size made for 480 px would get: it needs about 112 x 150.
  const tileH = (H - 40 - 36 - 16 - (rows - 1) * 12) / rows
  const tileW = (W - 40 - (cols - 1) * 12) / cols
  return [tileH < 112 || tileW < 150 ? SIZES.compact : SIZES.normal, cols]
}

export function get(app, context) {
  load()
  if (context?.round === true) return getRound(context, themeOf(app))
  const t = themeOf(app)
  const [s, cols] = sizeFor(context?.imageWidth ?? app.frame.width, context?.imageHeight ?? app.frame.height)
  // Clear of the glass's rounded corners (context.cornerRadius,
  // docs/scene-guide.md "Rounded corners"): the header's ends 0.6 of their
  // radius in from the sides, the tiles 0.35 of it up from the bottom.
  const r = context?.cornerRadius || 0
  const ends = Math.max(0, Math.ceil(r * 0.6) - s.edge)
  const bottom = Math.max(s.edge, Math.ceil(r * 0.35))
  return (
    <div className={`flex flex-col ${s.page}${bottom > s.edge ? ` pb-[${bottom}px]` : ''} ${t.page}`}>
      <div className={`flex items-end justify-between${ends ? ` px-[${ends}px]` : ''}`}>
        <span className={`${s.title} font-bold`}>Home</span>
        <Count t={t} s={s} />
      </div>
      <div className={`flex-1 grid grid-cols-${cols} ${s.grid}`}>
        {devices.map((_, i) => <Tile i={i} t={t} s={s} />)}
      </div>
    </div>
  )
}
