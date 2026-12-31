// The playground's welcome (cloud/docs/playground.md): the window the desktop
// opens on. What people use FrameOS for, the six uses frameos.net names in the
// same words, each with apps that open at a press, and the frame's layout in a
// select. A second page, About, says what the visitor is looking at.
//
// An app offered here has to show something in a browser nobody configured:
// look at it in the playground before adding it (playground.test.ts holds the
// ids to the scenes the playground has).

const INK = '#111418'
const TEAL = '#1c7c66'
const GREEN = '#8baa3a'
const GOLD = '#c8a247'

// The layouts to pick from: the desktops, one that shows a scene at a time and
// lists the rest as a book's contents, and none: a scene is the whole frame.
// 'none' is the runtime's own word for it (layout_choice.nim).
const LAYOUTS = [
  ['layout-windows-98', 'Windows 98'],
  ['layout-macos', 'macOS'],
  ['layout-beos', 'BeOS'],
  ['layout-classic-mac', 'Classic Mac'],
  ['layout-nextstep', 'NeXTSTEP'],
  ['layout-os2-warp', 'OS/2 Warp'],
  ['layout-omarchy', 'Omarchy'],
  ['layout-tiling', 'Tiling'],
  ['layout-commander', 'Commander'],
  ['layout-contents', 'Table of Contents'],
  ['none', 'No layout'],
]

const openScene = (id) => frameos.dispatch('setCurrentScene', { sceneId: id })
const openControlPanel = () => frameos.dispatch('sceneSettings', { page: 'frame' })
const openPrograms = () => frameos.dispatch('sceneSwitcher', {})

const GEAR_ICON =
  'M12 8a4 4 0 1 0 0 8a4 4 0 0 0 0-8ZM10 2h4l.6 2.6 2 .9 2.3-1.4 2.8 2.8-1.4 2.3.9 2 2.6.6v4l-2.6.6-.9 2 1.4 2.3-2.8 2.8-2.3-1.4-2 .9L14 22h-4l-.6-2.6-2-.9-2.3 1.4-2.8-2.8 1.4-2.3-.9-2L.2 14v-4l2.6-.6.9-2L2.3 5.1l2.8-2.8 2.3 1.4 2-.9Z'

// The page showing is kept with frameos.remember, so it outlasts an
// interpreter that was let go.
const aboutShows = () => frameos.recall('about') === true
const showAbout = (on) => frameos.remember('about', on)

// ------------------------------------------------------------------ pictures

// Each use's picture: 280 x 84, in a band of its color as wide as the card.
const Art = ({ color, children }) => (
  <div className={`flex-none flex justify-center h-[66px] bg-[${color}]`}>
    <svg viewBox="0 0 280 84" className="w-[220px] h-[66px]">
      {children}
    </svg>
  </div>
)

const PhotoArt = () => (
  <Art color="#e8d9c5">
    <rect x="84" y="9" width="112" height="66" rx="2" fill="#2b2622" />
    <rect x="89" y="14" width="102" height="56" fill="#3a63c4" />
    <circle cx="168" cy="29" r="8" fill="#f2d02c" />
    <path d="M89 51 Q113 37 139 48 T191 44 V70 H89Z" fill="#2e8540" />
    <path d="M89 60 Q126 52 160 60 T191 58 V70 H89Z" fill="#f2d02c" />
    <rect x="108" y="44" width="16" height="11" fill="#ffffff" />
    <path d="M105 45 L116 36 L127 45Z" fill="#c8352b" />
    <rect x="26" y="22" width="36" height="44" rx="2" fill="#2b2622" />
    <rect x="30" y="26" width="28" height="36" fill="#c8352b" />
    <circle cx="44" cy="42" r="8" fill="#f7efe0" />
    <rect x="218" y="22" width="36" height="44" rx="2" fill="#2b2622" />
    <rect x="222" y="26" width="28" height="36" fill="#1c7c66" />
    <path d="M222 62 L236 38 L250 62Z" fill="#f7efe0" />
  </Art>
)

const DashboardArt = () => (
  <Art color="#1e3a8a">
    <rect x="28" y="12" width="104" height="60" rx="5" fill="#ffffff" />
    <path d="M28 25V17a5 5 0 0 1 5-5H127a5 5 0 0 1 5 5V25Z" fill="#c8352b" />
    <path d="M28 41H132M28 56H132M54 25V72M80 25V72M106 25V72" stroke="#d6dae2" strokeWidth="1.5" />
    <rect x="57" y="29" width="20" height="8" rx="2" fill="#8baa3a" />
    <rect x="83" y="44" width="46" height="8" rx="2" fill="#3a63c4" />
    <rect x="31" y="60" width="20" height="8" rx="2" fill="#f2a02c" />
    <circle cx="176" cy="36" r="13" fill="#fbbf24" />
    <path d="M176 60h30a10 10 0 0 0 0-20a15 15 0 0 0-29 3a9 9 0 0 0-1 17Z" fill="#ffffff" />
    <path d="M226 64V50M236 64V40M246 64V28M256 64V44" stroke="#7dd3fc" strokeWidth="6" strokeLinecap="round" />
  </Art>
)

const ReaderArt = () => (
  <Art color="#d9d4c7">
    <path d="M94 84V16a8 8 0 0 1 8-8H178a8 8 0 0 1 8 8V84Z" fill="#22262b" />
    <path d="M101 84V15H179V84Z" fill="#f6f3ea" />
    <path d="M109 25h38" stroke="#111418" strokeWidth="4" strokeLinecap="round" />
    <path d="M109 37h62M109 45h62M109 53h55M109 61h62M109 69h48" stroke="#6b6f76" strokeWidth="2" strokeLinecap="round" />
    <path d="M28 66h40v8H28zM32 56h38v8H32zM26 46h40v8H26z" fill="#1c7c66" />
    <path d="M32 56h38v8H32z" fill="#c8a247" />
    <path d="M214 40h26v18a10 10 0 0 1-10 10h-6a10 10 0 0 1-10-10zM240 45h5a6 6 0 0 1 0 12h-5" fill="#ffffff" stroke="#22262b" strokeWidth="3" />
    <path d="M222 32q-4-5 0-10M232 32q-4-5 0-10" fill="none" stroke="#8a8577" strokeWidth="2.5" strokeLinecap="round" />
  </Art>
)

const TouchArt = () => (
  <Art color="#134e4a">
    <rect x="36" y="14" width="60" height="26" rx="13" fill="#38bdf8" />
    <circle cx="83" cy="27" r="10" fill="#ffffff" />
    <rect x="36" y="50" width="60" height="20" rx="6" fill="#0f2f2d" />
    <path d="M44 60h24" stroke="#99f6e4" strokeWidth="3" strokeLinecap="round" />
    <path d="M116 27h130" stroke="#0f2f2d" strokeWidth="8" strokeLinecap="round" />
    <path d="M116 27h78" stroke="#f2d02c" strokeWidth="8" strokeLinecap="round" />
    <circle cx="194" cy="27" r="11" fill="#ffffff" />
    <circle cx="124" cy="60" r="9" fill="#f43f5e" />
    <circle cx="150" cy="60" r="9" fill="#a78bfa" />
    <circle cx="176" cy="60" r="9" fill="#4ade80" />
    <path d="M200 38l8 32 6-11 12-3Z" fill="#ffffff" stroke="#0f2f2d" strokeWidth="2.5" strokeLinejoin="round" />
  </Art>
)

const MusicArt = () => (
  <Art color="#4c1d95">
    <path d="M26 54V40M38 62V32M50 56V38M62 68V24M74 58V36" stroke="#f0abfc" strokeWidth="6" strokeLinecap="round" />
    <circle cx="130" cy="42" r="29" fill="#1e1033" />
    <circle cx="130" cy="42" r="20" fill="none" stroke="#5b3a8c" strokeWidth="2" />
    <circle cx="130" cy="42" r="10" fill="#f472b6" />
    <circle cx="130" cy="42" r="3" fill="#1e1033" />
    <rect x="182" y="16" width="76" height="48" rx="5" fill="#1e1033" />
    <rect x="187" y="21" width="66" height="38" rx="2" fill="#38bdf8" />
    <path d="M213 30l16 10-16 10Z" fill="#ffffff" />
    <path d="M206 70h28" stroke="#1e1033" strokeWidth="5" strokeLinecap="round" />
  </Art>
)

const FleetArt = () => (
  <Art color="#334155">
    <path d="M140 34V54M58 54V46H222V54" fill="none" stroke="#94a3b8" strokeWidth="2.5" />
    <path d="M120 36h42a10 10 0 0 0 0-20a15 15 0 0 0-29-3a12 12 0 0 0-13 23Z" fill="#ffffff" />
    <rect x="36" y="52" width="44" height="26" rx="3" fill="#0f172a" />
    <rect x="40" y="56" width="36" height="18" fill="#c8a247" />
    <rect x="118" y="52" width="44" height="26" rx="3" fill="#0f172a" />
    <rect x="122" y="56" width="36" height="18" fill="#1c9c80" />
    <rect x="200" y="52" width="44" height="26" rx="3" fill="#0f172a" />
    <rect x="204" y="56" width="36" height="18" fill="#8baa3a" />
  </Art>
)

// ------------------------------------------------------------------ the uses

// `apps`: [scene id, what to call it here].
const USES = [
  {
    title: 'Photo frames',
    text: 'Photos and art on color e-ink, from a desk frame to a poster.',
    art: PhotoArt,
    apps: [
      ['nasa-picture-of-the-day', 'NASA photo'],
      ['89bb1087-7cb1-4a58-92de-27fb70591907', 'Wikimedia'],
      ['c1d7e9ed-9cd4-4375-b767-ae3b678d935e', 'Masterpieces'],
      ['1963a421-55ab-477b-bb5b-74c2f58f90c0', 'Made in space'],
    ],
  },
  {
    title: 'Calendars & dashboards',
    text: 'Your week, the weather and your home, easy to read across the room.',
    art: DashboardArt,
    apps: [
      ['mega-weather', 'Mega weather'],
      ['week-planner', 'Week planner'],
      ['home', 'Smart home'],
      ['stocks', 'Stocks'],
    ],
  },
  {
    title: 'Pocket readers',
    text: 'Books, news and comics on pocket e-paper with a battery.',
    art: ReaderArt,
    apps: [
      ['books', 'Books'],
      ['hacker-news', 'Hacker News'],
      ['9bd80761-c497-4788-af0c-403081fc3285', 'XKCD'],
      ['on-this-day', 'On this day'],
    ],
  },
  {
    title: 'Touch apps',
    text: 'Forms, lists and sliders, written in JSX with Tailwind.',
    art: TouchArt,
    apps: [
      ['kitchen-sink', 'Kitchen sink'],
      ['to-do', 'To-do'],
      ['sketchbook', 'Sketchbook'],
      ['solitaire', 'Solitaire'],
    ],
  },
  {
    title: 'Music & video',
    text: 'Radio on your wrist, or your clips on a TV. Video needs a Pi or Linux.',
    art: MusicArt,
    apps: [
      ['internet-radio', 'Internet radio'],
      ['now-playing', 'Now playing'],
      ['dvd-logo-bounce', 'DVD logo'],
      ['64a15e71-cc27-467b-a69b-c4c28bb77017', 'Pixel toys'],
    ],
  },
  {
    title: 'Management',
    text: 'One frame or many, from FrameOS Cloud or your own server. On each frame:',
    art: FleetArt,
    apps: [
      ['control-panel', 'Control Panel'],
      ['scene-store', 'Scene store'],
      ['asset-browser', 'Files'],
      ['upload-to-frame', 'Upload to frame'],
    ],
  },
]

// ------------------------------------------------------------------ pieces

// The FrameOS mark: the frame's two corners and the three squares.
const Mark = ({ size }) => (
  <svg viewBox="340 152 488 568" className={`w-[${size}px] h-[${size}px]`}>
    <path d="M376 437V187H791" fill="none" stroke="currentColor" strokeWidth="46" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M791 505V683H633" fill="none" stroke="currentColor" strokeWidth="46" strokeLinecap="round" strokeLinejoin="round" />
    <rect x="421" y="521" width="121" height="113" rx="12" fill={TEAL} />
    <rect x="553" y="401" width="121" height="113" rx="12" fill={GREEN} />
    <rect x="685" y="282" width="125" height="115" rx="12" fill={GOLD} />
  </svg>
)

const Button = ({ onClick, children }) => (
  <div
    className="flex-none rounded-md px-3 py-2 text-sm font-bold text-[#111418] bg-white border border-[#cfccc3] hover:bg-[#efede6] active:bg-[#e2dfd6]"
    onClick={onClick}
  >
    {children}
  </div>
)

// A long label takes some of its neighbour's width instead of being cut off.
const AppButton = ({ label, icon, onClick }) => (
  <div
    className={`flex-1 ${label.length > 14 ? 'min-w-[148px]' : 'min-w-0'} h-[34px] flex items-center gap-2 px-2 rounded-md bg-[#f1efe8] text-[#111418] hover:bg-[#dcebe6] active:bg-[#c4ded6]`}
    onClick={onClick}
  >
    <svg viewBox="0 0 24 24" className={`flex-none w-[18px] h-[18px] text-[${TEAL}]`}>
      <path d={icon} fill="currentColor" />
    </svg>
    <span className="flex-1 min-w-0 text-[13px] font-bold truncate">{label}</span>
  </div>
)

const Use = ({ use, known }) => {
  const Picture = use.art
  const buttons = use.apps
    .filter(([id]) => id === 'control-panel' || known[id])
    .map(([id, label]) =>
      id === 'control-panel' ? (
        <AppButton label={label} icon={GEAR_ICON} onClick={openControlPanel} />
      ) : (
        <AppButton label={label} icon={known[id].icon || ''} onClick={() => openScene(id)} />
      )
    )
  return (
    <div className="flex flex-col rounded-lg overflow-hidden bg-white border border-[#dcd8cd]">
      <Picture />
      <div className="flex-1 flex flex-col px-3 pt-2 pb-3">
        <span className="text-base font-bold leading-tight">{use.title}</span>
        <span className="flex-1 mt-1 text-[13px] leading-snug text-[#4b5058]">{use.text}</span>
        <div className="flex gap-2 mt-2">{buttons.slice(0, 2)}</div>
        <div className="flex gap-2 mt-2">{buttons.slice(2, 4)}</div>
      </div>
    </div>
  )
}

// The layout every scene wears, this window's desktop included. The choice is
// the frame's own, the one its Control Panel makes.
const LayoutPicker = ({ chosen }) => (
  <div className="flex-none flex items-center gap-2">
    <span className="text-sm text-[#b9bec6]">Layout</span>
    <select
      className="w-[190px] h-[36px] px-3 rounded-md bg-white text-sm font-bold text-[#111418]"
      value={chosen}
      placeholder="Choose a layout"
      onChange={(e) => {
        frameos.storeAction('layout', { id: e.target.value })
      }}
    >
      {LAYOUTS.map(([id, name]) => (
        <option value={id} className={id === chosen ? 'bg-[#c4ded6]' : 'hover:bg-[#efede6] active:bg-[#dcebe6]'}>
          {name}
        </option>
      ))}
    </select>
  </div>
)

// All of this is one small binary.
const Binary = () => (
  <div className={`mt-3 flex flex-col gap-1 rounded-xl bg-[#fbf1d3] border border-[#ecd9a0] px-4 py-[10px] text-[${INK}]`}>
    <span className="text-base font-bold leading-tight">All of this runs in one 3.2 MB binary</span>
    <span className="text-xs leading-snug text-[#5a5240]">
      This includes all ePaper/LCD/OLED drivers, low-memory JPEG/GIF/WebP/PNG rendering, QuickJS with TS and JSX
      support, an SVG renderer with React-style change reconciliation, a flexbox engine built on top of that, with
      Tailwind classes for styling, TTF fonts, touch and gesture handling, LED and buzzer feedback, async fetch, partial
      ePaper rendering, dithered rendering, HTTP server with TLS support, WiFi hotspot setup mode, a windowing desktop,
      FAT32 SD card support, over-the-air updates and an ever expanding scene store with live preview.
    </span>
    <span className="text-xs leading-snug text-[#5a5240]">
      All of this runs natively on an ESP32 or a Raspberry Pi, full screen or windowed. In your browser it is compiled
      to WebAssembly.
    </span>
  </div>
)

const Link = ({ href, title, children }) => (
  <a href={href} className="flex flex-col rounded-lg bg-white border border-[#e2dfd6] px-4 py-3 hover:bg-[#efede6]">
    <span className={`text-base font-bold text-[${TEAL}]`}>{title}</span>
    <span className="text-sm text-[#4b5058]">{children}</span>
  </a>
)

// ------------------------------------------------------------------ pages

const Uses = ({ known, room }) => {
  const columns = room >= 880 ? 3 : room >= 480 ? 2 : 1
  return (
    <div className={`grid grid-cols-${columns} gap-3`}>
      {USES.map((use) => (
        <Use use={use} known={known} />
      ))}
    </div>
  )
}

const About = () => (
  <div className="flex flex-col">
    <div className="text-2xl font-bold leading-tight">This is a real frame, running in your browser</div>
    <div className="mt-1 text-base leading-snug text-[#3d4148]">
      Every window is a scene. On a frame on your wall one scene fills the screen, or a layout shows several.
    </div>
    <Binary />
    <div className="mt-3 flex flex-col gap-2">
      <Link href="https://frameos.net" title="frameos.net">
        Screens, boards and guides. Flash an ESP32 from your browser, or set up a Raspberry Pi.
      </Link>
      <Link href="https://cloud.frameos.net" title="cloud.frameos.net">
        FrameOS Cloud: your frames and the scene store.
      </Link>
      <Link href="https://github.com/FrameOS/frameos" title="github.com/FrameOS/frameos">
        The source code. FrameOS is free and open source.
      </Link>
    </div>
  </div>
)

// ------------------------------------------------------------------ the window

export function get(app, context) {
  const width = (context && context.imageWidth) || app.frame.width
  const wide = width >= 620
  const about = aboutShows()
  const known = {}
  for (const scene of Array.isArray(app.frame.scenes) ? app.frame.scenes : []) known[scene.id] = scene
  const store = frameos.store()
  const picker = <LayoutPicker chosen={(store && store.layout) || ''} />

  return (
    <div className="flex flex-col bg-[#f6f5f1] text-[#111418]">
      <div className={`flex-none flex ${wide ? 'items-center' : 'flex-col'} gap-3 px-4 py-3 bg-[${INK}] text-white`}>
        <div className="flex-1 min-w-0 flex items-center gap-3">
          <Mark size={32} />
          <div className="flex-1 min-w-0 flex flex-col">
            <span className="text-xl font-bold leading-tight">Welcome to FrameOS</span>
            <span className="text-sm text-[#b9bec6]">The operating system for smart frames</span>
          </div>
        </div>
        {picker}
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto p-4">
        {about ? <About /> : <Uses known={known} room={width - 32} />}
      </div>
      <div className="flex-none flex items-center gap-2 border-t border-[#dcd8cd] px-4 py-2">
        <span className="flex-1 min-w-0 text-[13px] text-[#6b6f76] truncate">
          {wide && !about ? 'Press an app to open it, or pick another layout.' : ''}
        </span>
        <Button onClick={() => showAbout(!about)}>{about ? 'Back to the apps' : 'About FrameOS'}</Button>
        <Button onClick={openPrograms}>All scenes</Button>
      </div>
    </div>
  )
}
