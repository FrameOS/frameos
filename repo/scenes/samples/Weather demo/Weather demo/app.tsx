// @name Weather demo
// @background #082f49
// @refresh 3600
// A week of (made up) weather: pick a day for its details. The icons are SVG
// inside the UI, colored by the text color (currentColor); `line` outlines
// the sun and `drop` colors the rain where a theme asks.
const Sun = ({ size, tone, line }) => (
  <svg className={`${size} ${tone || 'text-amber-400'}`} viewBox="0 0 24 24" fill="none" stroke={line || 'currentColor'} strokeWidth={2} strokeLinecap="round">
    <circle cx={12} cy={12} r={4} fill="currentColor" />
    <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
  </svg>
)
const Cloud = ({ size, tone }) => (
  <svg className={`${size} ${tone || 'text-slate-300'}`} viewBox="0 0 24 24">
    <path fill="currentColor" d="M7 18a5 5 0 0 1-.6-9.96A6 6 0 0 1 18 9a4.5 4.5 0 0 1-.5 9z" />
  </svg>
)
const Rain = ({ size, tone, drop }) => (
  <svg className={`${size} ${tone || 'text-sky-400'}`} viewBox="0 0 24 24">
    <path fill={tone ? 'currentColor' : '#cbd5e1'} d="M7 14a5 5 0 0 1-.6-9.96A6 6 0 0 1 18 5a4.5 4.5 0 0 1-.5 9z" />
    <path stroke={drop || 'currentColor'} strokeWidth={2} strokeLinecap="round" d="M8 17l-1 3M12 17l-1 3M16 17l-1 3" />
  </svg>
)
const days = [
  { day: 'Mon', Icon: Sun, hi: 18, lo: 7, text: 'Sunny and still', wind: 6 },
  { day: 'Tue', Icon: Cloud, hi: 15, lo: 8, text: 'Grey, dry', wind: 12 },
  { day: 'Wed', Icon: Rain, hi: 11, lo: 6, rain: 12, text: 'Rain from noon', wind: 22 },
  { day: 'Thu', Icon: Rain, hi: 9, lo: 4, rain: 5, text: 'Showers', wind: 18 },
  { day: 'Fri', Icon: Cloud, hi: 12, lo: 3, text: 'Clouds clearing', wind: 9 },
  { day: 'Sat', Icon: Sun, hi: 16, lo: 5, text: 'Bright, cold start', wind: 7 },
  { day: 'Sun', Icon: Sun, hi: 19, lo: 9, text: 'Warm afternoon', wind: 5 },
]
// The picked day, and a flag per day for its tile. They are signals: a tap
// runs only the card and the two tiles that read them, not get().
const pick = signal(0)
const picked = days.map((_, i) => signal(i === 0))
const show = (i) => {
  pick.value = i
  picked.forEach((on, j) => { on.value = j === i })
}

// The picked day outlives the render: a board may start each render with a
// fresh module, and a frame rendered on its server does, at every tap.
let recalled = false
const recallDay = () => {
  if (recalled) return
  recalled = true
  show(frameos.recall('day') ?? pick.peek())
}
const choose = (i) => {
  show(i)
  frameos.remember('day', i)
}

// High contrast where the panel shows no color (black and white, greys), or
// when the scene's Contrast setting asks for it; color e-paper's solid inks
// where the setting asks for those.
const themeOf = (app) => {
  const mode = app.state.contrast || 'auto'
  if (mode === 'high' || (mode === 'auto' && app.frame.color === false)) return THEMES.high
  return mode === 'inks' ? THEMES.inks : THEMES.color
}

// The icons keep their own colors in the color look (tone null) and take
// black, or white on the picked day, in high contrast. In inks each kind has
// its own (`icons`), white on the picked day's blue.
const THEMES = {
  color: {
    page: 'bg-sky-950 text-white',
    card: 'bg-white/10',
    label: 'text-sky-200',
    muted: 'text-slate-300',
    tile: 'bg-white/5 active:bg-white/15',
    tileOn: 'bg-white/25',
    dayText: 'text-slate-300',
    lowText: 'text-slate-400',
    icon: null,
    iconOn: null,
  },
  high: {
    page: 'bg-white text-black',
    card: 'bg-white border-2 border-black',
    label: 'text-black',
    muted: 'text-black',
    tile: 'bg-white border-2 border-black',
    tileOn: 'bg-black text-white border-2 border-black',
    dayText: '',
    lowText: '',
    icon: 'text-black',
    iconOn: 'text-white',
  },
  inks: {
    page: 'bg-white text-black',
    card: 'bg-white border-2 border-black',
    label: 'text-black',
    muted: 'text-black',
    tile: 'bg-white border-2 border-black',
    tileOn: 'bg-[#0000ff] text-white border-2 border-[#0000ff]',
    dayText: '',
    lowText: '',
    icon: 'text-black',
    iconOn: 'text-white',
    icons: {
      sun: { tone: 'text-[#ffff00]', line: '#000000' },
      cloud: { tone: 'text-black' },
      rain: { tone: 'text-black', drop: '#0000ff' },
    },
  },
}
const KIND = new Map([[Sun, 'sun'], [Cloud, 'cloud'], [Rain, 'rain']])
// An icon as the theme draws it: on the picked day, or not.
const icon = (Icon, t, size, on) => {
  if (on) return Icon({ size, tone: t.iconOn })
  const own = t.icons && t.icons[KIND.get(Icon)]
  return Icon(own ? { size, ...own } : { size, tone: t.icon })
}

// Four sizes: compact on a small screen (a watch, a 2.8" panel, a short
// strip), the one made for 480 to 800 px, half again where the canvas is
// 600 px or more on its shorter side (a square 720, the E1003's 936x702),
// and twice that where it is over 1150 px (a 13.3" e-paper at scale 1),
// whose card and days would otherwise hold small words in a lot of room. `pad` and
// `padHigh` are the card's padding, the latter inside its 2 px border.
const SIZES = {
  compact: {
    page: 'gap-2 p-[10px]', inset: 10, pad: 'p-3', padHigh: 'p-[10px]', card: 'gap-3 rounded-2xl', icon: 'w-12 h-12',
    label: 'text-sm', temp: 'text-4xl', text: 'text-sm leading-tight', side: 'text-xs gap-[2px]',
    week: 'gap-1', tile: 'gap-1 rounded-xl', day: 'text-xs', tileIcon: 'w-6 h-6', hi: 'text-sm', lo: 'text-xs',
    row: 'gap-2 px-2 rounded-xl', rowDay: 'w-10 text-sm', rowText: 'text-sm', rowLo: 'w-8 text-xs',
  },
  normal: {
    page: 'gap-4 p-5', inset: 20, pad: 'p-5', padHigh: 'p-[18px]', card: 'gap-5 rounded-3xl', icon: 'w-24 h-24',
    label: 'text-lg', temp: 'text-6xl', text: '', side: 'text-base gap-1',
    week: 'gap-2', tile: 'gap-2 rounded-2xl', day: 'text-base', tileIcon: 'w-9 h-9', hi: 'text-lg', lo: 'text-base',
    row: 'gap-4 px-4 rounded-2xl', rowDay: 'w-12 text-lg', rowText: 'text-base', rowLo: 'w-10 text-base',
  },
  roomy: {
    page: 'gap-6 p-8', inset: 32, pad: 'p-7', padHigh: 'p-[26px]', card: 'gap-7 rounded-[32px]', icon: 'w-36 h-36',
    label: 'text-2xl', temp: 'text-[88px] leading-none', text: 'text-2xl', side: 'text-xl gap-1',
    week: 'gap-3', tile: 'gap-3 rounded-3xl', day: 'text-xl', tileIcon: 'w-14 h-14', hi: 'text-3xl', lo: 'text-xl',
    row: 'gap-6 px-6 rounded-3xl', rowDay: 'w-16 text-2xl', rowText: 'text-xl', rowLo: 'w-14 text-xl',
  },
  large: {
    page: 'gap-8 p-10', inset: 40, pad: 'p-10', padHigh: 'p-[38px]', card: 'gap-10 rounded-[48px]', icon: 'w-48 h-48',
    label: 'text-4xl', temp: 'text-[120px] leading-none', text: 'text-[32px] leading-10', side: 'text-[28px] leading-10 gap-2',
    week: 'gap-4', tile: 'gap-4 rounded-[32px]', day: 'text-[28px] leading-10', tileIcon: 'w-[72px] h-[72px]', hi: 'text-4xl', lo: 'text-[28px] leading-10',
    row: 'gap-8 px-8 rounded-[32px]', rowDay: 'w-24 text-4xl', rowText: 'text-[32px] leading-10', rowLo: 'w-20 text-[28px] leading-10',
  },
}

// The picked day's details. Where the card is narrow (a watch) the low, the
// wind and the rain go in a line under it.
const Card = memo(({ t, s, narrow }) => {
  const d = days[pick.value]
  const details = [
    <span>{`Low ${d.lo}°`}</span>,
    <span>{`Wind ${d.wind} km/h`}</span>,
    <span>{d.rain ? `Rain ${d.rain} mm` : 'No rain'}</span>,
  ]
  return (
    <div className={`flex flex-col gap-2 ${s.card} ${t === THEMES.color ? s.pad : s.padHigh} ${t.card}`}>
      <div className={`flex items-center ${s.card}`}>
        {icon(d.Icon, t, s.icon, false)}
        <div className="flex flex-col flex-1">
          <span className={`${s.label} ${t.label}`}>{pick.value === 0 ? 'Today' : d.day}</span>
          <span className={`${s.temp} font-bold`}>{`${d.hi}°`}</span>
          <span className={`${s.text} ${t.muted}`}>{d.text}</span>
        </div>
        {narrow ? null : <div className={`flex flex-col items-end whitespace-nowrap ${s.side} ${t.muted}`}>{details}</div>}
      </div>
      {narrow ? <div className={`flex justify-between whitespace-nowrap ${s.side} ${t.muted}`}>{details}</div> : null}
    </div>
  )
})

const Tile = memo(({ i, t, s }) => {
  const x = days[i]
  const on = picked[i].value
  return (
    <div className={`flex flex-col items-center justify-center ${s.tile} ${on ? t.tileOn : t.tile}`}
      onClick={() => choose(i)}>
      <span className={`${s.day} ${on ? 'font-bold' : t.dayText}`}>{x.day}</span>
      {icon(x.Icon, t, s.tileIcon, on)}
      <span className={`${s.hi} font-semibold`}>{`${x.hi}°`}</span>
      <span className={`${s.lo} ${t.lowText}`}>{`${x.lo}°`}</span>
    </div>
  )
})

// On a screen taller than wide the week is seven rows, each with its words.
const Row = memo(({ i, t, s }) => {
  const x = days[i]
  const on = picked[i].value
  return (
    <div className={`flex-1 flex items-center ${s.row} ${on ? t.tileOn : t.tile}`}
      onClick={() => choose(i)}>
      <span className={`${s.rowDay} ${on ? 'font-bold' : t.dayText}`}>{x.day}</span>
      {icon(x.Icon, t, s.tileIcon, on)}
      <span className={`flex-1 min-w-0 truncate ${s.rowText} ${on ? '' : t.dayText}`}>{x.text}</span>
      <span className={`${s.hi} font-semibold`}>{`${x.hi}°`}</span>
      <span className={`${s.rowLo} text-right ${t.lowText}`}>{`${x.lo}°`}</span>
    </div>
  )
})

// On a round panel the week goes around the rim like the hours of a clock,
// and the picked day's details are in the middle.
const RoundCard = memo(({ t, px }) => {
  const d = days[pick.value]
  return (
    <div className="flex flex-col items-center justify-center w-full h-full">
      <span className={`text-[${px(18)}px] ${t.label}`}>{pick.value === 0 ? 'Today' : d.day}</span>
      <div className={`flex items-center gap-[${px(8)}px]`}>
        {icon(d.Icon, t, `w-[${px(60)}px] h-[${px(60)}px]`, false)}
        <span className={`text-[${px(56)}px] leading-none font-bold`}>{`${d.hi}°`}</span>
      </div>
      <span className={`text-[${px(17)}px] mt-[${px(4)}px]`}>{d.text}</span>
      <span className={`text-[${px(14)}px] ${t.muted}`}>{`Low ${d.lo}° · Wind ${d.wind} km/h`}</span>
      <span className={`text-[${px(14)}px] ${t.muted}`}>{d.rain ? `Rain ${d.rain} mm` : 'No rain'}</span>
    </div>
  )
})
const RoundTile = memo(({ i, t, px, d: size, x, y }) => {
  const day = days[i]
  const on = picked[i].value
  return (
    <div className={`absolute left-[${x}px] top-[${y}px] w-[${size}px] h-[${size}px] rounded-full flex flex-col items-center justify-center ${on ? t.tileOn : t.tile}`}
      onClick={() => choose(i)}>
      <span className={`text-[${px(14)}px] leading-tight ${on ? 'font-bold' : t.dayText}`}>{day.day}</span>
      {icon(day.Icon, t, `w-[${px(24)}px] h-[${px(24)}px]`, on)}
      <span className={`text-[${px(16)}px] leading-tight font-semibold`}>{`${day.hi}°`}</span>
    </div>
  )
})
const getRound = (context, t) => {
  const W = context.imageWidth, H = context.imageHeight
  const size = Math.min(W, H), r = size / 2
  const k = r / 240
  const px = (n) => Math.max(n >= 14 ? 14 : 1, Math.round(n * k))
  const tile = Math.round(r * 0.37)
  const ring = r - Math.max(12, px(12)) - tile / 2
  const inner = Math.round((ring - tile / 2) * 1.6)
  return (
    <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
      <div className={`absolute left-[${(W - size) >> 1}px] top-[${(H - size) >> 1}px] w-[${size}px] h-[${size}px]`}>
        <div className={`absolute left-[${Math.round(r - inner / 2)}px] top-[${Math.round(r - inner / 2)}px] w-[${inner}px] h-[${inner}px]`}>
          <RoundCard t={t} px={px} />
        </div>
        {days.map((_, i) => {
          const a = (i / days.length) * 2 * Math.PI
          return <RoundTile i={i} t={t} px={px} d={tile}
            x={Math.round(r + ring * Math.sin(a) - tile / 2)} y={Math.round(r - ring * Math.cos(a) - tile / 2)} />
        })}
      </div>
    </div>
  )
}

export function get(app, context) {
  recallDay()
  const t = themeOf(app)
  if (context?.round === true) return getRound(context, t)
  const W = context?.imageWidth ?? app.frame.width
  const H = context?.imageHeight ?? app.frame.height
  // At full size the card needs about 380 px across and the week 330 px down.
  const size = Math.min(W, H) >= 1150 ? SIZES.large : W < 380 || H < 330 ? SIZES.compact : Math.min(W, H) >= 600 ? SIZES.roomy : SIZES.normal
  // The week as seven tall tiles (a 7.3" e-paper, an 800x480 or 480x480
  // screen): their words a size up, so a tile is not a tall box with small
  // words in its middle, and the card's with them.
  const tallTiles = size === SIZES.normal && H < W * 1.25 && H >= 440
  const s = tallTiles
    ? { ...size, text: 'text-lg', side: 'text-lg gap-1', day: 'text-xl', tileIcon: 'w-12 h-12', hi: 'text-3xl', lo: 'text-xl' }
    : size
  // Clear of the glass's rounded corners (context.cornerRadius,
  // docs/scene-guide.md "Rounded corners"): the card and the week each touch
  // two corners, so the page's padding is at least what keeps them clear.
  const r = context?.cornerRadius || 0
  const inset = r ? ` p-[${Math.max(s.inset, Math.ceil(r * 0.35))}px]` : ''
  return (
    <div className={`flex flex-col ${s.page}${inset} ${t.page}`}>
      <Card t={t} s={s} narrow={W < 300} />
      {H >= W * 1.25 ? (
        <div className={`flex-1 flex flex-col ${s.week}`}>
          {days.map((_, i) => <Row i={i} t={t} s={s} />)}
        </div>
      ) : (
        <div className={`flex-1 grid grid-cols-7 ${s.week}`}>
          {days.map((_, i) => <Tile i={i} t={t} s={s} />)}
        </div>
      )}
    </div>
  )
}
