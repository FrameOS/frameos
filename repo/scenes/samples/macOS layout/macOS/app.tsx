// A Mac of today around the scene it wraps: a menu bar across the top, the scene
// in a window, and the Dock below. The mark and the status icons with the clock
// open the frame's page (a Mac restarts from the mark's menu), Scenes and the
// Dock's grid the scene list, Settings and the Dock's gear the scene's settings.
// The traffic lights: red closes the scene to the list, yellow puts the window
// away and green takes its frame off; the scene's icon in the Dock, or Window,
// brings either back. Built-in scenes are drawn in the window too.
//
// On a frame that runs its scenes side by side (app.frame.scenes is there), it is
// a desktop: every scene opened is a window, and they all run at once (on an ESP32
// as many as app.frame.windows says, and one more opened closes the one that had
// the focus longest ago), and chosen in another desktop's place (the frame page's
// Layout), it opens what that one had open. A window opens at its scene's own size (its
// settings.windowSize), else at 800x480, a 7.5-inch frame's, filling the desktop where that does not fit, where
// it covers the least of the windows open (all of it on bare desktop where there
// is room), and where it was when its scene opens again. The scene with the focus is the
// frame's own (the <yield />), the others are <Scene>s. Drag a title bar to move a
// window and an edge to size it, double click it (or the green light) to zoom it
// to the desktop, let it go at the top edge to fill it or at a side to take that
// half; yellow puts it away and red closes it. The Dock has Launchpad (the scene
// list), the scenes that have a window, a dot under each (a click brings one
// back), the scene store, Files and the terminal among them when they
// have one (the mark's menu has the store and the terminal too), and System
// Settings (the frame's page). The menu bar
// names the window in front: Scenes opens a scene (a category of them is a row
// with a chevron whose submenu opens beside it, by a tap, the pointer resting on
// it, the arrows or a frame's buttons: cascadeKey, menuKeyOf; Ctrl+F2 opens
// Scenes), Settings the settings of the
// scene in front, Window lists the windows open, and F11 or Window's "Enter Full
// Screen" gives the panel to the window in front (Escape takes it back, and the
// pointer at the top edge brings the menu bar). Alt+Tab goes between windows,
// Alt+F4 closes the one in front. Show window off, a window has no title bar,
// only its rounded edge, and its top edge moves it. The gear at the right of a
// scene's title bar
// opens its settings ("Clock Settings", a window a scene, several open at once);
// the frame's own scenes open in windows of their own over the scene, stay open
// while another window has the focus, and close when they go back by themselves
// (Save, Cancel, a scene picked).
const pad = (n) => String(n).padStart(2, '0')
const on = (value) => value === true || value === 'true'
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// The frame's own scenes (the contract's `scenes.settings` and `scenes.switcher`),
// and the command that opens each, which also sends it back.
const SETTINGS = 'system/sceneSettings'
// On a desktop every scene's settings are a scene of their own, this and the
// scene's id (the contract's `scenes.settingsWindow`); the plain id is the frame's
// page, System Settings.
const SETTINGS_OF = 'system/sceneSettings#'
const settingsOf = (id) => SETTINGS_OF + id
const settingsFor = (id) => (typeof id === 'string' && id.startsWith(SETTINGS_OF) ? id.slice(SETTINGS_OF.length) : null)
const SWITCHER = 'system/sceneSwitcher'
const commandOf = (id) => (id === SWITCHER ? 'sceneSwitcher' : 'sceneSettings')
const isSystem = (id) => typeof id === 'string' && id.startsWith('system/')
// A built-in scene the focus left is still open beside the scene showing, its
// page and edits as they were, unless it went back by itself: the host says
// which (app.frame.keptOpen). Before 2026.11.14 a layout guessed: open if it
// moved the focus itself (`asked`) or to another built-in scene.
const keptOpen = (app, id, current) =>
  Array.isArray(app.frame.keptOpen) ? app.frame.keptOpen.includes(id) : isSystem(current) || app.state.asked === current
// The frame's own apps that are scenes like any other, which the frame may have
// (docs/scene-store.md, docs/terminal.md): the scene store, Files and the
// terminal, by their sample's id, or by their name where a control plane gave
// them another id (Files by its old name too, "Asset browser"). A desktop has
// entries of its own for them, and leaves them out of its scene lists.
const appIs = (id, ...names) => (scene) =>
  !!scene && (scene.id === id || names.includes(String(scene.name || '').trim().toLowerCase()))
const isStore = appIs('scene-store', 'scene store')
const isFiles = appIs('asset-browser', 'files', 'asset browser')
const isTerminal = appIs('terminal-app', 'terminal')
const isFrameApp = (scene) => isStore(scene) || isFiles(scene) || isTerminal(scene)
// A list of scenes in groups by their category (`category` on each entry of
// app.frame.scenes: the scene's settings.category, its name, "Photos"): one
// group under each name, System first (the frame's own apps), the others by
// name whatever the case, and the scenes with none (or "Other") last, as Other.
// Where no scene has one, one group with no title: the list as it always was.
// Every desktop with a list of scenes has this same function.
function grouped(scenes) {
  const nameOf = (scene) => {
    const name = typeof scene.category === 'string' ? scene.category.trim() : ''
    return name.toLowerCase() === 'other' ? '' : name
  }
  const names = []
  for (const scene of scenes) {
    const name = nameOf(scene)
    if (name && !names.includes(name)) names.push(name)
  }
  if (!names.length) return [{ title: null, scenes }]
  names.sort((a, b) => {
    const x = a.toLowerCase()
    const y = b.toLowerCase()
    if ((x === 'system') !== (y === 'system')) return x === 'system' ? -1 : 1
    return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0
  })
  const groups = names.map((title) => ({ title, scenes: scenes.filter((scene) => nameOf(scene) === title) }))
  const rest = scenes.filter((scene) => !nameOf(scene))
  if (rest.length) groups.push({ title: 'Other', scenes: rest })
  return groups
}
// A scene's own icon (`icon` on its entry of app.frame.scenes, docs/scene-icons.md):
// one path in a 24 box, filled in the color of the text around it, `size` wide
// and high (a length); null where the scene has none, and the desktop draws its
// own. Every desktop that draws its scenes' icons has this same function.
function ownIcon(scene, size) {
  if (!scene || typeof scene.icon !== 'string' || !scene.icon) return null
  return (
    <svg viewBox="0 0 24 24" className={`shrink-0 w-[${size}] h-[${size}]`}>
      <path d={scene.icon} fill="currentColor" />
    </svg>
  )
}
// ------------------------------------------------------------------- submenus
//
// A menu of the frame's scenes has a row for each category (grouped()), which
// opens a submenu of its scenes beside it, as the cascading menus of the day
// did: a tap or a click opens it, and so does the pointer resting on it where
// the menu has room for every row. Where no scene has a category, the menu
// lists the scenes as it always did. These are the same text in every desktop
// that has such a menu (docs/scene-layouts.md "Submenus"): `cascaded` makes
// its rows, a category's {title, scenes} or a scene.
function cascaded(scenes) {
  const groups = grouped(scenes)
  return groups.length === 1 && !groups[0].title ? groups[0].scenes : groups
}
// The keys in such a menu: `rows` are its rows top to bottom, each {id} or a
// category's {title, ids}; `pick` is where the keys are ({row, item}: a row,
// and the item in its submenu or -1), null for nowhere yet; `open` is the row
// whose submenu shows (-1: none). Down and Up go to the next row and the one
// before, around past either end (from nowhere the first and the last), Home
// and End to the first and the last; Right or Enter on a category opens its
// submenu at its first scene, and Left or Escape closes it again, the keys
// back on its row; Enter on anything else is that row or scene. What comes back
// is {pick, open}, {go: id}, or null for a key the menu leaves (Escape with no
// submenu open, which closes the menu, is the desktop's).
function cascadeKey(rows, pick, open, key) {
  const n = rows.length
  const shown = open >= 0 && open < n && rows[open].ids ? open : -1
  const row = pick && pick.row >= 0 && pick.row < n ? pick.row : shown
  const ids = row >= 0 && rows[row].ids ? rows[row].ids : null
  const item = ids && row === shown && pick && pick.row === row && pick.item >= 0 && pick.item < ids.length ? pick.item : -1
  const step = (at, all) => ({ ArrowDown: at < all - 1 ? at + 1 : 0, ArrowUp: at > 0 ? at - 1 : all - 1, Home: 0, End: all - 1 })[key]
  if (item >= 0) {
    const to = step(item, ids.length)
    if (to !== undefined) return { pick: { row, item: to }, open: row }
    if (key === 'ArrowLeft' || key === 'Escape') return { pick: { row, item: -1 }, open: -1 }
    if (key === 'Enter') return { go: ids[item] }
    return key === 'ArrowRight' ? { pick: { row, item }, open: row } : null
  }
  if (shown >= 0 && (key === 'ArrowLeft' || key === 'Escape')) return { pick: { row: shown, item: -1 }, open: -1 }
  const to = n ? step(row, n) : undefined
  if (to !== undefined) return { pick: { row: to, item: -1 }, open: -1 }
  if (row < 0) return null
  if (ids && (key === 'ArrowRight' || key === 'Enter')) return ids.length ? { pick: { row, item: 0 }, open: row } : null
  if (key === 'Enter') return { go: rows[row].id }
  return key === 'ArrowLeft' || key === 'ArrowRight' ? { pick: { row, item: -1 }, open: shown } : null
}
// What a key typed or a frame's button pressed is to a menu that is open: the
// key, or the button by its role (docs/buttons.md): Next and Prev, or a key that
// points down or up, walk it, Action picks and opens, Back goes back. Nothing
// ('') for a key with Ctrl, Alt or Cmd, or a long press, which is the frame's.
function menuKeyOf(context) {
  const p = context.payload || {}
  if (context.event === 'keyDown') return p.ctrl === true || p.alt === true || p.meta === true ? '' : String(p.key || '')
  if (context.event !== 'button' || (p.action && p.action !== 'press')) return ''
  return { next: 'ArrowDown', down: 'ArrowDown', prev: 'ArrowUp', up: 'ArrowUp', primary: 'Enter', refresh: 'Enter', back: 'Escape' }[p.role] || ''
}
// Where a submenu `w` wide and `h` high (all of its rows) goes beside its row
// (`row`: the menu's left edge and width and the row's top, {x, w, y}) on a
// screen `W` wide whose menus have from `top` to `bottom` down: right of the
// menu where it fits, else left of it, else against the screen's right edge;
// level with its row, moved up as far as it must to end on the screen; and as
// tall as the room at most, its rows scrolling.
function subBox(row, w, h, W, top, bottom) {
  const x = row.x + row.w + w <= W ? row.x + row.w : row.x - w >= 0 ? row.x - w : Math.max(0, W - w)
  const tall = Math.min(h, bottom - top)
  return { x: Math.round(x), y: Math.round(Math.max(top, Math.min(row.y, bottom - tall))), h: Math.round(tall) }
}
// Where a box that scrolls `boxH` high, now at `at`, goes to show a row `rowH`
// high at `top` in it: as little further as shows the row whole.
function inSight(at, top, rowH, boxH) {
  if (top < at) return Math.round(top)
  return top + rowH > at + boxH ? Math.round(top + rowH - boxH) : at
}

const findScene = (app, test) => (Array.isArray(app.frame.scenes) ? app.frame.scenes.find(test) : undefined)
const storeOf = (app) => findScene(app, isStore)
const filesOf = (app) => findScene(app, isFiles)
const terminalOf = (app) => findScene(app, isTerminal)
const BAG = 'M6 7V6a6 6 0 0 1 12 0v1h2.5l-1 15h-15l-1-15ZM8 7h8V6a4 4 0 0 0-8 0Z'

// ------------------------------------------------------------ the frame's pages
//
// The frame's own pages (a scene's settings, the frame's, the scene list, the
// keyboard on the screen) in this layout's look: a theme is each
// kind of element's classes (docs/jsx-ui.md "Themes"), a string for one box or a
// list for boxes inside each other (a bevel is two or three, as a box has one
// border color). The layout keeps it in its state as `theme`, where the frame
// reads it; not on e-paper but for high contrast.
const CONTRAST = {
  page: 'bg-black text-white',
  bar: 'border-b-2 border-white',
  button: 'font-bold bg-black text-white border-2 border-white active:bg-white active:text-black',
  primary: 'font-bold bg-white text-black border-2 border-white active:bg-black active:text-white',
  selected: 'bg-white text-black border-2 border-white',
  field: 'bg-black text-white border-2 border-white placeholder:text-white focus:border-[#ffff00]',
  option: 'active:bg-white active:text-black',
  picked: 'bg-white text-black',
  switch: 'rounded-full border-2 border-white',
  switchOn: 'rounded-full bg-white border-2 border-white',
  knob: 'rounded-full bg-white',
  knobOn: 'rounded-full bg-black',
  muted: 'text-white',
  card: 'border-2 border-white',
  tile: 'bg-black text-white border-2 border-white active:bg-white active:text-black',
  tileLit: 'bg-black text-white border-4 border-[#ffff00]',
  accent: 'bg-[#ffff00]',
  keyboard: 'bg-black text-white border-t-2 border-white',
  key: 'bg-black text-white border-2 border-white active:bg-white active:text-black',
  keyMod: 'bg-black text-[#ffff00] border-2 border-white active:bg-white active:text-black',
  keyLit: 'bg-white text-black border-2 border-white',
}

function dress(app, themes, fallback) {
  const name = String(app.state.look || fallback)
  const theme = name === 'contrast' ? CONTRAST : app.frame.paper ? null : themes[name] || null
  const key = theme ? name : ''
  if ((app.state.themeOf || '') === key) return
  frameos.setState('theme', theme)
  frameos.setState('themeOf', key)
}

const THEMES = {
  light: {
    page: 'bg-[#ececec] text-[#1d1d1f]',
    bar: 'bg-[#e3e3e3] border-b-1 border-[#c8c8c8]',
    button: 'rounded-[6px] bg-white border-1 border-[#c4c4c4] active:bg-[#e2e2e2]',
    primary: 'rounded-[6px] bg-[#0a64d8] text-white border-1 border-[#0858c0] active:bg-[#0858c0]',
    selected: 'rounded-[6px] bg-[#d0d0d5] border-1 border-[#b8b8be]',
    field: 'rounded-[6px] bg-white text-[#1d1d1f] border-1 border-[#c4c4c4] focus:border-[#0a64d8] placeholder:text-[#a0a0a5]',
    option: 'rounded-[5px] active:bg-[#0a64d8] active:text-white',
    picked: 'rounded-[5px] bg-[#0a64d8] text-white',
    switch: 'rounded-full bg-[#d9d9de]',
    switchOn: 'rounded-full bg-[#34c759]',
    knob: 'rounded-full bg-white border-1 border-[#c4c4c4]',
    knobOn: 'rounded-full bg-white',
    muted: 'text-[#6e6e73]',
    card: 'rounded-[10px] bg-white border-1 border-[#dcdcdc]',
    tile: 'rounded-[12px] bg-white border-1 border-[#d0d0d0] active:bg-[#f0f0f0]',
    tileLit: 'rounded-[12px] bg-white border-2 border-[#0a64d8]',
    accent: 'bg-[#0a64d8]',
    keyboard: 'bg-[#d1d3d9] text-black',
    key: 'rounded-[6px] bg-white text-black active:bg-[#bfc3cb]',
    keyMod: 'rounded-[6px] bg-[#adb2bb] text-black active:bg-white',
    keyLit: 'rounded-[6px] bg-white text-black border-2 border-[#0a64d8]',
  },
  dark: {
    page: 'bg-[#1e1e1e] text-[#f5f5f7]',
    bar: 'bg-[#2a2a2a] border-b-1 border-black',
    button: 'rounded-[6px] bg-[#5a5a5e] active:bg-[#6e6e73]',
    primary: 'rounded-[6px] bg-[#0a84ff] text-white active:bg-[#0a64d8]',
    selected: 'rounded-[6px] bg-[#0a84ff] text-white',
    field: 'rounded-[6px] bg-[#2b2b2d] text-white border-1 border-[#3d3d40] focus:border-[#0a84ff] placeholder:text-[#8e8e93]',
    option: 'rounded-[5px] active:bg-[#0a84ff]',
    picked: 'rounded-[5px] bg-[#0a84ff] text-white',
    switch: 'rounded-full bg-[#3a3a3c]',
    switchOn: 'rounded-full bg-[#30d158]',
    knob: 'rounded-full bg-white',
    knobOn: 'rounded-full bg-white',
    muted: 'text-[#98989d]',
    card: 'rounded-[10px] bg-[#2b2b2d]',
    tile: 'rounded-[12px] bg-[#2b2b2d] border-1 border-[#3d3d40] active:bg-[#3a3a3c]',
    tileLit: 'rounded-[12px] bg-[#2b2b2d] border-2 border-[#0a84ff]',
    accent: 'bg-[#0a84ff]',
    keyboard: 'bg-[#2b2b2d] text-white',
    key: 'rounded-[6px] bg-[#6b6b6f] text-white active:bg-[#8e8e93]',
    keyMod: 'rounded-[6px] bg-[#48484a] text-white active:bg-[#6b6b6f]',
    keyLit: 'rounded-[6px] bg-white text-black',
  },
}

// Sizes are pixels of the desktop's own, smaller in proportion under 480, which has
// no room for them. The frame's render scale makes them larger (automatic: 2 on a
// 4K screen or a 10" e-paper), so the desktop grows no larger by itself.
let zoom = 1
let edge = 1 // a hairline's width
let tile = 46 // the Dock's icons, smaller when many scenes share it
const px = (n) => `${Math.round(n * zoom * 10) / 10}px`

function clock(now, twentyFour) {
  const minutes = pad(now.getMinutes())
  if (twentyFour) return `${pad(now.getHours())}:${minutes}`
  return `${now.getHours() % 12 || 12}:${minutes} ${now.getHours() < 12 ? 'AM' : 'PM'}`
}

// Three looks: glass over the wallpaper on a screen; solid on color e-paper, where
// a see-through bar dithers into noise under its words; black on white on a grey
// panel, where the colors would all be one grey.
const GLASS = {
  menu: 'bg-white/65 text-[#1d1d1f]',
  press: 'active:bg-black/10',
  window: 'bg-[#ececec] border-black/30',
  title: 'text-[#4a4a4a]',
  faint: 'text-[#a8a8a8]',
  rule: 'bg-[#d0d0d0]',
  dock: 'bg-white/30 border-white/55',
  divider: 'bg-black/20',
  dot: 'bg-[#1d1d1f]',
  drop: 'bg-[#f2f2f4] border-[#bdbdc2] text-[#1d1d1f]',
  pick: 'hover:bg-[#0a64d8] hover:text-white',
  outline: 'bg-white/25 border-white/70',
  lights: ['#ff5f57', '#febc2e', '#28c840'],
  rims: ['#e0443e', '#d9a024', '#1fa834'],
  marks: ['#7a1712', '#8a5300', '#0b6414'],
  idle: ['#d6d6d6', '#bdbdbd'],
  glyphs: 'opacity-0 group-hover:opacity-100',
  tile: '',
  lift: true,
  ruled: false,
}
const PAPER = {
  ...GLASS,
  menu: 'bg-white text-black',
  window: 'bg-white border-black',
  title: 'text-black',
  faint: 'text-[#808080]',
  rule: 'bg-black',
  dock: 'bg-white border-black',
  divider: 'bg-black',
  dot: 'bg-black',
  drop: 'bg-white border-black text-black',
  outline: 'border-black',
  lift: false,
}
const MONO = {
  ...PAPER,
  ruled: true,
  pick: 'hover:bg-black hover:text-white',
  lights: ['#ffffff', '#ffffff', '#ffffff'],
  rims: ['#000000', '#000000', '#000000'],
  marks: ['#000000', '#000000', '#000000'],
  idle: ['#ffffff', '#808080'],
  glyphs: '',
  tile: 'bg-white border-black',
}
let t = GLASS

// The wallpaper: waves of color under a deep sky, drawn on a 100 x 100 grid and
// stretched to the panel's size. It is the same element from one render to the next
// (memo), so it is laid out and drawn once.
const Wallpaper = memo(({ mono, w, h }) =>
  <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" className="w-full h-full">
    <g transform={`scale(${w / 100} ${h / 100})`}>{mono ? <MonoWaves /> : <Waves />}</g>
  </svg>
)

const MonoWaves = () => (
    <g>
      <rect x="0" y="0" width="100" height="100" fill="#dcdcdc" />
      <path fill="#c8c8c8" d="M0 44C18 34 34 50 52 44C70 38 84 30 100 36V100H0Z" />
      <path fill="#b4b4b4" d="M0 62C16 54 32 68 50 63C68 58 82 50 100 56V100H0Z" />
      <path fill="#a0a0a0" d="M0 80C20 72 40 84 60 78C78 73 90 70 100 73V100H0Z" />
    </g>
)

const Waves = () => (
    <g>
      <linearGradient id="macSky" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="100">
        <stop offset="0" stopColor="#1a2f7a" />
        <stop offset="0.45" stopColor="#3a5bd0" />
        <stop offset="1" stopColor="#6d4bd0" />
      </linearGradient>
      <linearGradient id="macWaveA" gradientUnits="userSpaceOnUse" x1="0" y1="30" x2="100" y2="60">
        <stop offset="0" stopColor="#3657e0" />
        <stop offset="1" stopColor="#7b4fe0" />
      </linearGradient>
      <linearGradient id="macWaveB" gradientUnits="userSpaceOnUse" x1="0" y1="50" x2="100" y2="70">
        <stop offset="0" stopColor="#8a3fd8" />
        <stop offset="1" stopColor="#d2459f" />
      </linearGradient>
      <linearGradient id="macWaveC" gradientUnits="userSpaceOnUse" x1="0" y1="66" x2="100" y2="86">
        <stop offset="0" stopColor="#e2508c" />
        <stop offset="1" stopColor="#f6835a" />
      </linearGradient>
      <linearGradient id="macWaveD" gradientUnits="userSpaceOnUse" x1="0" y1="80" x2="100" y2="100">
        <stop offset="0" stopColor="#f79a48" />
        <stop offset="1" stopColor="#fbcf5e" />
      </linearGradient>
      <rect x="0" y="0" width="100" height="100" fill="url(#macSky)" />
      <path fill="url(#macWaveA)" d="M0 40C18 30 34 48 52 41C70 34 84 26 100 33V100H0Z" />
      <path fill="url(#macWaveB)" d="M0 57C16 48 31 63 49 58C67 53 81 44 100 51V100H0Z" />
      <path fill="url(#macWaveC)" d="M0 73C20 65 38 79 58 73C76 67 88 63 100 67V100H0Z" />
      <path fill="url(#macWaveD)" d="M0 88C22 82 44 93 66 87C82 83 92 80 100 82V100H0Z" />
    </g>
)

// The menu bar's icons, in its text color.
const Mark = () => (
  <svg viewBox="0 0 46 54" className={`w-[${px(14)}] h-[${px(16)}]`}>
    <path fill="currentColor" d="M0 0H46V5H5V30H0ZM26 49H41V32H46V54H26Z" />
    <rect x="7" y="36" width="12" height="11" rx="1.4" fill="currentColor" />
    <rect x="20" y="24" width="12" height="11" rx="1.4" fill="currentColor" />
    <rect x="33" y="12" width="12.5" height="11.5" rx="1.4" fill="currentColor" />
  </svg>
)

const Toggles = () => (
  <svg viewBox="0 0 18 15" className={`w-[${px(17)}] h-[${px(14)}]`}>
    <rect x="0.6" y="0.6" width="16.8" height="5.8" rx="2.9" fill="none" stroke="currentColor" strokeWidth="1.1" />
    <circle cx="13.9" cy="3.5" r="1.9" fill="currentColor" />
    <rect x="0.6" y="8.6" width="16.8" height="5.8" rx="2.9" fill="none" stroke="currentColor" strokeWidth="1.1" />
    <circle cx="4.1" cy="11.5" r="1.9" fill="currentColor" />
  </svg>
)

// The Wi-Fi fan, its arcs lit by the signal; nothing on a frame that cannot tell.
function Wifi({ rssi }) {
  if (rssi === undefined) return null
  // On no network: the fan faint, a line through it.
  const level = rssi === null ? 0 : rssi >= -60 ? 3 : rssi >= -72 ? 2 : 1
  const arc = (lit) => (lit ? 1 : 0.3)
  return (
    <svg viewBox="0 0 20 15" className={`w-[${px(18)}] h-[${px(14)}]`}>
      <circle cx="10" cy="12.6" r="1.7" fill="currentColor" fillOpacity={arc(level >= 1)} />
      <path d="M6.8 9.5A4.5 4.5 0 0 1 13.2 9.5" fill="none" stroke="currentColor" strokeOpacity={arc(level >= 1)} strokeWidth="1.8" strokeLinecap="round" />
      <path d="M4 6.6A8.5 8.5 0 0 1 16 6.6" fill="none" stroke="currentColor" strokeOpacity={arc(level >= 2)} strokeWidth="1.8" strokeLinecap="round" />
      <path d="M1.2 3.8A12.5 12.5 0 0 1 18.8 3.8" fill="none" stroke="currentColor" strokeOpacity={arc(level >= 3)} strokeWidth="1.8" strokeLinecap="round" />
      {level ? null : <path d="M4 13.6L16 1.4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />}
    </svg>
  )
}

function Battery({ percent, mono }) {
  if (typeof percent !== 'number') return null
  const low = percent <= 15 && !mono
  return (
    <svg viewBox="0 0 27 13" className={`w-[${px(26)}] h-[${px(13)}]`}>
      <rect x="0.6" y="0.6" width="23" height="11.8" rx="3.6" fill="none" stroke="currentColor" strokeOpacity="0.5" strokeWidth="1.2" />
      <rect x="2.2" y="2.2" width={Math.max(1.5, (19.8 * Math.min(100, percent)) / 100)} height="8.6" rx="2" fill={low ? '#ff3b30' : 'currentColor'} />
      <path d="M25 4.4C26.2 4.8 26.6 5.6 26.6 6.5C26.6 7.4 26.2 8.2 25 8.6Z" fill="currentColor" fillOpacity="0.5" />
    </svg>
  )
}

// A word or an icon in the menu bar, lit while pressed or while its menu is open.
// A submenu's mark, at the right of its row.
const Chevron = () => (
  <svg viewBox="0 0 6 10" className={`shrink-0 w-[${px(6)}] h-[${px(10)}]`}>
    <path d="M1 1L5 5L1 9" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)

const Menu = ({ className = '', lit = false, onClick, onPointerMove, children }) => (
  <div
    className={`flex items-center shrink-0 h-[${px(22)}] gap-[${px(9)}] px-[${px(8)}] rounded-[${px(5)}] whitespace-nowrap ${
      lit ? 'bg-black/15' : t.press
    } ${className}`}
    onClick={onClick}
    onPointerMove={onPointerMove}
  >
    {children}
  </div>
)

// A traffic light. Its glyph shows while the pointer is over the three of them,
// and always on a grey panel, where the three are alike. A window behind has them
// grey.
const Light = ({ index, dim = false, onClick, children }) => (
  <div className={`flex p-[${px(4)}]`} onClick={onClick}>
    <svg viewBox="0 0 12 12" className={`w-[${px(12)}] h-[${px(12)}]`}>
      <circle cx="6" cy="6" r="5.6" fill={dim ? t.idle[0] : t.lights[index]} stroke={dim ? t.idle[1] : t.rims[index]} strokeWidth="0.7" />
    </svg>
    <svg viewBox="0 0 12 12" className={`absolute top-[${px(4)}] left-[${px(4)}] w-[${px(12)}] h-[${px(12)}] ${t.glyphs}`}>
      {children}
    </svg>
  </div>
)

const Lights = ({ dim, onClose, onMinimize, onZoom }) => (
  <div className="group flex flex-1 basis-0 min-w-0 items-center">
    <Light index={0} dim={dim} onClick={onClose}>
      <path d="M3.9 3.9L8.1 8.1M8.1 3.9L3.9 8.1" stroke={t.marks[0]} strokeWidth="1.2" strokeLinecap="round" />
    </Light>
    <Light index={1} dim={dim} onClick={onMinimize}>
      <path d="M3.2 6H8.8" stroke={t.marks[1]} strokeWidth="1.3" strokeLinecap="round" />
    </Light>
    <Light index={2} dim={dim} onClick={onZoom}>
      <path d="M3.5 3.5H7.3L3.5 7.3ZM8.5 8.5H4.7L8.5 4.7Z" fill={t.marks[2]} />
    </Light>
  </div>
)

// No shadows to be had: two see-through rings under the window, deeper at the
// bottom, lift it off the wallpaper. On paper and grey panels its line does that.
const Lifted = ({ children }) =>
  t.lift ? (
    <div className={`flex flex-col flex-1 min-h-0 rounded-[${px(13)}] bg-black/10 pt-[${px(1)}] px-[${px(1)}] pb-[${px(3)}]`}>
      <div className={`flex flex-col flex-1 min-h-0 rounded-[${px(12)}] bg-black/10 pb-[${px(1)}]`}>{children}</div>
    </div>
  ) : (
    children
  )

// The window: rounded corners, a title bar with the lights and the name in the
// middle, and a strip at the bottom as deep as the corners are round, which keeps
// the square scene off them.
const Window = ({ title, onClose, onMinimize, onZoom, children }) => (
  <div className={`flex flex-col flex-1 min-h-0 rounded-[${px(11)}] border-[${edge}px] ${t.window}`}>
    <div className={`flex items-center shrink-0 h-[${px(30)}] px-[${px(8)}]`}>
      <Lights onClose={onClose} onMinimize={onMinimize} onZoom={onZoom} />
      <span className={`shrink min-w-0 truncate font-semibold ${t.title}`}>{title}</span>
      <div className="flex-1 basis-0" />
    </div>
    <div className={`shrink-0 h-[${edge}px] ${t.rule}`} />
    <div className="flex flex-col flex-1 min-h-0">{children}</div>
    <div className={`shrink-0 h-[${px(10)}]`} />
  </div>
)

const GEAR =
  'M29.4 13.2L29.8 9.1L34.2 9.1L34.6 13.2L37.9 13.9L40 10.4L43.9 12.3L42.5 16.1L45.1 18.3L48.6 16L51.3 19.4L48.3 22.3L49.8 25.3L53.8 24.8L54.8 29L50.9 30.3L50.9 33.7L54.8 35L53.8 39.2L49.8 38.7L48.3 41.7L51.3 44.6L48.6 48L45.1 45.7L42.5 47.9L43.9 51.7L40 53.6L37.9 50.1L34.6 50.8L34.2 54.9L29.8 54.9L29.4 50.8L26.1 50.1L24 53.6L20.1 51.7L21.5 47.9L18.9 45.7L15.4 48L12.7 44.6L15.7 41.7L14.2 38.7L10.2 39.2L9.2 35L13.1 33.7L13.1 30.3L9.2 29L10.2 24.8L14.2 25.3L15.7 22.3L12.7 19.4L15.4 16L18.9 18.3L21.5 16.1L20.1 12.3L24 10.4L26.1 13.9ZM41 32A9 9 0 1 0 23 32A9 9 0 1 0 41 32Z'

// The gear at the right of a scene's title bar: its settings.
const GearButton = ({ active, onClick }) => (
  <div
    className={`flex items-center justify-center w-[${px(26)}] h-[${px(22)}] rounded-[${px(5)}] ${t.press} ${active ? t.title : t.faint}`}
    onClick={onClick}
  >
    <svg viewBox="6 6 52 52" className={`w-[${px(15)}] h-[${px(15)}]`}>
      <path fill="currentColor" d={GEAR} />
    </svg>
  </div>
)

// The Dock's icons: a rounded square each, with a dot under the ones that are open.
const Tile = ({ className, children }) => (
  <div
    className={`flex items-center justify-center w-[${px(tile)}] h-[${px(tile)}] rounded-[${px((tile * 11) / 46)}] ${
      t.tile ? `border-[${edge}px] ${t.tile}` : className
    }`}
  >
    {children}
  </div>
)

const DockItem = ({ open, onClick, children }) => (
  <div className={`flex flex-col items-center gap-[${px(3)}] active:opacity-60`} onClick={onClick}>
    {children}
    <div className={`w-[${px(4)}] h-[${px(4)}] rounded-full ${open ? t.dot : ''}`} />
  </div>
)

const SCENE_COLORS = ['#ff6b6b', '#ffd166', '#2ec4b6', '#4cc9f0', '#f72585', '#a3e635', '#ffa94d', '#9775fa', '#63e6be']
// A scene's own icon in the Dock of a desktop: its first letter, on a color by its
// place in the frame's list.
const SCENE_TILES = [
  ['#ffa8a8', '#f03e3e'],
  ['#ffe066', '#f59f00'],
  ['#63e6be', '#0ca678'],
  ['#74c0fc', '#1c7ed6'],
  ['#f783ac', '#d6336c'],
  ['#c0eb75', '#66a80f'],
  ['#ffc078', '#f76707'],
  ['#b197fc', '#7048e8'],
  ['#66d9e8', '#1098ad'],
]
const inner = (n) => px((tile * n) / 46)

const ScenesIcon = ({ mono }) => (
  <Tile className="bg-gradient-to-b from-[#5d6577] to-[#23262f]">
    <svg viewBox="0 0 30 30" className={`w-[${inner(28)}] h-[${inner(28)}]`}>
      {SCENE_COLORS.map((color, i) => (
        <rect x={(i % 3) * 11} y={Math.floor(i / 3) * 11} width="8" height="8" rx="2.2" fill={mono ? '#000000' : color} />
      ))}
    </svg>
  </Tile>
)

const SettingsIcon = ({ mono }) => (
  <Tile className="bg-gradient-to-b from-[#ececf0] to-[#8e8e96]">
    <svg viewBox="6 6 52 52" className={`w-[${inner(38)}] h-[${inner(38)}]`}>
      <path fill={mono ? '#000000' : '#3a3a3e'} d={GEAR} />
      <circle cx="32" cy="32" r="5" fill="none" stroke={mono ? '#000000' : '#3a3a3e'} strokeWidth="2" />
    </svg>
  </Tile>
)

// The frame's own page: a picture in a frame.
const FrameIcon = ({ mono }) => (
  <Tile className="bg-gradient-to-b from-[#fbfbfd] to-[#d6d6dc]">
    <svg viewBox="0 0 40 32" className={`w-[${inner(33)}] h-[${inner(27)}]`}>
      <rect x="0" y="0" width="40" height="32" rx="1.5" fill={mono ? '#000000' : '#6b4a33'} />
      <rect x="3" y="3" width="34" height="26" fill="#ffffff" />
      <rect x="6.5" y="6.5" width="27" height="19" fill={mono ? '#ffffff' : '#8fd0ff'} stroke={mono ? '#000000' : 'none'} />
      <circle cx="26.5" cy="12" r="2.6" fill={mono ? '#000000' : '#ffd43b'} />
      <path d="M6.5 25.5V20.5C11 16.5 15 16 19 19.5C22.5 17.5 28 17.5 33.5 21.5V25.5Z" fill={mono ? '#000000' : '#40c057'} />
    </svg>
  </Tile>
)

// The scene store: a bag on blue.
const StoreTile = ({ mono }) => (
  <Tile className="bg-gradient-to-b from-[#5ac8fa] to-[#0a6cff]">
    <svg viewBox="0 0 24 24" className={`w-[${inner(26)}] h-[${inner(26)}]`}>
      <path fill={mono ? '#000000' : '#ffffff'} d={BAG} />
    </svg>
  </Tile>
)

// Files: a picture on warm paper.
const FilesTile = ({ mono }) => (
  <Tile className="bg-gradient-to-b from-[#fff4d6] to-[#f2c66d]">
    <svg viewBox="0 0 32 26" className={`w-[${inner(30)}] h-[${inner(24)}]`}>
      <rect x="1" y="1" width="30" height="24" rx="2" fill="#ffffff" stroke={mono ? '#000000' : '#8a6a2a'} strokeWidth="1.4" />
      <rect x="4" y="4" width="24" height="18" fill={mono ? '#ffffff' : '#8fd0ff'} stroke={mono ? '#000000' : 'none'} />
      <path d="M4 22L12 12L18 18L22 14L28 22Z" fill={mono ? '#000000' : '#40c057'} />
      <circle cx="22" cy="8.5" r="2.4" fill={mono ? '#000000' : '#ffd43b'} />
    </svg>
  </Tile>
)

// The terminal: a prompt on a dark screen.
const TerminalIcon = ({ mono }) => (
  <Tile className="bg-gradient-to-b from-[#4a4a50] to-[#1c1c1e]">
    <svg viewBox="0 0 30 30" className={`w-[${inner(30)}] h-[${inner(30)}]`}>
      <path d="M6 9L12 15L6 21" fill="none" stroke={mono ? '#000000' : '#ffffff'} strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M15 22H24" fill="none" stroke={mono ? '#000000' : '#ffffff'} strokeWidth="2.6" strokeLinecap="round" />
    </svg>
  </Tile>
)

// A scene in the Dock: its own icon (ownIcon), else its first letter.
const SceneIcon = ({ name, scene, colors = ['#64d2ff', '#0a6cff'] }) => (
  <Tile className={`bg-gradient-to-b from-[${colors[0]}] to-[${colors[1]}]`}>
    <span className={`flex font-bold text-[${inner(24)}] ${t.tile ? 'text-black' : 'text-white'}`}>
      {ownIcon(scene, inner(28)) || (String(name).trim()[0] || 'F').toUpperCase()}
    </span>
  </Tile>
)

// ---------------------------------------------------------------- the desktop
//
// What it keeps, in the layout's state (it goes along from scene to scene, and
// is gone at a restart): `wins`, the windows open in the order they were
// opened, each {id, x, y, w, h, z, max, min, snap}, in the desktop's pixels (x to
// h is the window's own box, kept while it fills the desktop or is snapped to a
// half of it, `snap` 'l' or 'r'; a built-in scene's also its `title`); `boxes`,
// where each scene's window was when it closed, by scene id; `last`, the
// scene that had the focus at the last render; `asked`, the scene this layout last
// brought forward itself; `gone`, the scene whose window was just closed; `menu`,
// the menu open in the menu bar; `full`, `peek` and `drag`, a move or a size in
// progress.

const winsOf = (app) => (Array.isArray(app.state.wins) ? app.state.wins : [])
const topZ = (wins) => wins.reduce((z, w) => Math.max(z, w.z || 0), 0)

// What a window's frame takes around its scene: the border, the title bar and its
// rule, the strip at the bottom, and the rings under it on glass.
const chromeW = () => 2 * edge + (t.lift ? 2 * zoom : 0)
const chromeH = () => 3 * edge + Math.round(40 * zoom) + (t.lift ? 5 * zoom : 0)

function clamp(win, deskW, deskH) {
  const minW = Math.min(deskW, Math.round(160 * zoom))
  const minH = Math.min(deskH, Math.round(100 * zoom))
  win.w = Math.round(Math.max(minW, Math.min(win.w, deskW)))
  win.h = Math.round(Math.max(minH, Math.min(win.h, deskH)))
  // A title bar stays where the pointer can get at it.
  const grip = Math.round(48 * zoom)
  win.x = Math.round(Math.max(grip - win.w, Math.min(win.x, deskW - grip)))
  win.y = Math.round(Math.max(0, Math.min(win.y, deskH - Math.round(30 * zoom))))
  return win
}

// The windows' boxes are in the desktop's pixels, and the desktop is the
// panel over the render scale: a new scale, a turn or a resized browser window
// gives it another size, and boxes made for the old one sat small in a corner
// or off the glass (2026-11-16). `room` is the desktop they were made for; on
// another, each window, and each closed one's box, keeps its place and size as
// a share of the desktop.
function refit(app, wins, fresh, deskW, deskH) {
  const room = app.state.room
  if (room && room.w === deskW && room.h === deskH) return wins
  frameos.setState('room', { w: deskW, h: deskH })
  if (fresh || !room || !(room.w > 0 && room.h > 0)) return wins
  const fit = (b) =>
    clamp({ ...b, x: (b.x * deskW) / room.w, y: (b.y * deskH) / room.h, w: (b.w * deskW) / room.w, h: (b.h * deskH) / room.h }, deskW, deskH)
  const boxes = {}
  for (const [id, box] of Object.entries(boxesOf(app))) if (box) boxes[id] = fit(box)
  frameos.setState('boxes', boxes)
  const fitted = wins.map((w) => (w ? fit(w) : w))
  frameos.setState('wins', fitted)
  return fitted
}

const boxesOf = (app) => (app.state.boxes && typeof app.state.boxes === 'object' ? app.state.boxes : {})

// A closed window's box, for when its scene opens again.
function keep(app, win) {
  const { x, y, w, h, max, snap } = win
  frameos.setState('boxes', { ...boxesOf(app), [win.id]: { x, y, w, h, max, snap } })
}

// The scene's own area in a new window, in a desktop's pixels like every size
// here: its own size where it says one (`windowSize` in app.frame.scenes, its
// settings.windowSize, `WxH`), with `own` set, else 800 x 480, a 7.5-inch
// frame's. Every desktop of windows has this same function.
function ownSize(app, id) {
  const scene = Array.isArray(app.frame.scenes) ? app.frame.scenes.find((s) => s.id === id) : null
  const mine = scene ? /^(\d+)x(\d+)$/.exec(String(scene.windowSize || '')) : null
  const w = mine ? Number(mine[1]) : 800
  const h = mine ? Number(mine[2]) : 480
  return { w: Math.round(w * zoom), h: Math.round(h * zoom), own: !!mine }
}

// Where a new window w by h goes in `area` ({x, y, w, h}): all of it on bare
// desktop where it fits, clear of the windows shown (`shown`, their boxes) and of
// what the desktop keeps clear (`clear`: its icons). Where nothing is free, off
// the icons if it can be, then where it covers the least of the windows, a title
// bar (`bar` high) counting five times over, so no window opens right over
// another's title bar. The spots tried are the area's corners and thirds, `gap`
// beside each box and a title bar down from each window, each a sum over the
// boxes: a few hundred with a few windows open, and only when one opens, cheap
// enough for an ESP32. The highest free spot wins, then the leftmost. Every
// desktop of windows has this same function (docs/scene-layouts.md "Windows").
function freeSpot(w, h, area, shown, clear, bar, gap) {
  // `gap` from the area's edges too, where the window leaves room for it.
  const roomX = Math.max(0, area.w - w)
  const roomY = Math.max(0, area.h - h)
  const left = area.x + Math.min(gap, roomX / 2)
  const top = area.y + Math.min(gap, roomY / 2)
  const right = area.x + roomX - Math.min(gap, roomX / 2)
  const bottom = area.y + roomY - Math.min(gap, roomY / 2)
  const xs = []
  const ys = []
  const put = (list, v, lo, hi) => {
    const at = Math.round(Math.max(lo, Math.min(v, hi)))
    if (list.indexOf(at) < 0) list.push(at)
  }
  for (let i = 0; i <= 3; i++) {
    put(xs, left + ((right - left) * i) / 3, left, right)
    put(ys, top + ((bottom - top) * i) / 3, top, bottom)
  }
  for (const b of shown.concat(clear)) {
    put(xs, b.x + b.w + gap, left, right)
    put(xs, b.x - w - gap, left, right)
    put(ys, b.y + b.h + gap, top, bottom)
    put(ys, b.y - h - gap, top, bottom)
  }
  for (const b of shown) {
    put(xs, b.x + bar, left, right)
    put(ys, b.y + bar, top, bottom)
  }
  xs.sort((a, b) => a - b)
  ys.sort((a, b) => a - b)
  // How much of a box's top `down` pixels a window at x, y covers.
  const covered = (x, y, b, down) => {
    const across = Math.min(x + w, b.x + b.w) - Math.max(x, b.x)
    const deep = Math.min(y + h, b.y + down) - Math.max(y, b.y)
    return across > 0 && deep > 0 ? across * deep : 0
  }
  let best = null
  for (const y of ys)
    for (const x of xs) {
      let icons = 0
      for (const b of clear) icons += covered(x, y, b, b.h)
      let cost = 0
      for (const b of shown) cost += covered(x, y, b, b.h) + 4 * covered(x, y, b, Math.min(bar, b.h))
      if (icons === 0 && cost === 0) return { x, y }
      if (!best || icons < best.icons || (icons === best.icons && cost < best.cost)) best = { x, y, icons, cost }
    }
  return { x: best.x, y: best.y }
}

function placed(app, id, wins, deskW, deskH) {
  const win = { id, z: topZ(wins) + 1 }
  // Where it was when it closed, if it was open before.
  const kept = boxesOf(app)[id]
  if (kept) return clamp({ ...kept, ...win }, deskW, deskH)
  // Otherwise its scene's size, its frame around it, all of it on the desktop
  // and as little of it as can be over the windows open (freeSpot).
  const size = ownSize(app, id)
  const shown = wins.filter((other) => !other.min)
  // A scene's own size that does not fit is made smaller, its shape kept, once
  // another window is open: the first one still fills the desktop, below.
  const room = size.own ? Math.min((deskW - (chromeW())) / size.w, (deskH - (chromeH())) / size.h) : 1
  const shrink = room >= 1 || !shown.length ? 1 : 0.85 * room
  const w = Math.round(size.w * shrink) + chromeW()
  const h = Math.round(size.h * shrink) + chromeH()
  // Where it does not fit, the first window fills the desktop, which is what the
  // frame looked like before anything else was opened, and the next ones take
  // most of it.
  const fits = w <= deskW && h <= deskH
  const box = fits ? { w, h } : { w: Math.round(deskW * 0.62), h: Math.round(deskH * 0.62) }
  const boxes = shown.map((other) => boxOf(other, deskW, deskH))
  const at = freeSpot(box.w, box.h, { x: 0, y: 0, w: deskW, h: deskH }, boxes, [], Math.round(30 * zoom) + edge, Math.round(8 * zoom))
  return clamp({ ...win, ...at, ...box, max: !fits && !shown.length }, deskW, deskH)
}

// Where each window is, for a desktop chosen in this one's place (`openPlaces`,
// handed over with `openScenes`): by scene id, its box as a share of the whole
// picture, so a desktop whose bars are elsewhere puts it where it was on the glass.
const share = (v) => Math.round(v * 10000) / 10000
function keepPlaces(app, wins, desk, width, height) {
  const places = {}
  for (const w of wins)
    places[w.id] = {
      x: share((desk.x + w.x) / width), y: share((desk.y + w.y) / height),
      w: share(w.w / width), h: share(w.h / height),
      max: !!w.max, snap: w.snap || null, min: !!w.min,
    }
  if (JSON.stringify(places) !== JSON.stringify(app.state.openPlaces || {})) frameos.setState('openPlaces', places)
}
function carriedPlace(app, id, desk, width, height) {
  const p = app.state.openPlaces && app.state.openPlaces[id]
  if (!p || ![p.x, p.y, p.w, p.h].every((v) => typeof v === 'number' && isFinite(v))) return null
  const snap = p.snap === 'l' || p.snap === 'r' ? p.snap : undefined
  return { x: p.x * width - desk.x, y: p.y * height - desk.y, w: p.w * width, h: p.h * height, max: p.max === true, snap, min: p.min === true }
}

// What another desktop had open when this layout was chosen in its place (its
// `openScenes`, handed over by the runtime: docs/scene-layouts.md "Windows"): a
// window each, where it was there (`openPlaces`), or where there is room
// (freeSpot), in that order, so the one that had the focus is on top.
function opened(app, names, titleOf, deskW, deskH, desk, width, height) {
  const wins = []
  for (const id of Array.isArray(app.state.openScenes) ? app.state.openScenes : []) {
    if (typeof id !== 'string' || wins.some((w) => w.id === id) || !(names[id] || isSystem(id))) continue
    const there = carriedPlace(app, id, desk, width, height)
    const win = there ? clamp({ ...there, id, z: topZ(wins) + 1 }, deskW, deskH) : placed(app, id, wins, deskW, deskH)
    if (isSystem(id)) win.title = titleOf(id, names)
    wins.push(win)
  }
  return wins
}

// What is open, the one with the focus last: what a layout chosen in this one's
// place opens (`openScenes`).
function keepOpen(app, wins, current) {
  const order = wins
    .filter((w) => w.id !== current)
    .sort((a, b) => (a.z || 0) - (b.z || 0))
    .map((w) => w.id)
  if (wins.some((w) => w.id === current)) order.push(current)
  if (JSON.stringify(order) !== JSON.stringify(app.state.openScenes || [])) frameos.setState('openScenes', order)
}

// A window of the desktop where its state puts it, or where the drag of it under
// way (`drag`, its press's time) has it now: a move sets the window's own signal
// (`liveOf`), and only this runs again, not get(), the desktop's whole
// JavaScript. The drag's end puts the box in the state, and a signal left from a
// drag before is no box of this one's.
const live = {}
const liveOf = (id) => live[id] || (live[id] = signal(null))
// The drag under way, a move or a size ({id, mode, t, x, y, from, own, docked,
// at}): a signal, not the state, so a press runs no get() (a desktop's whole
// JavaScript, 150 to 230 ms on an 800x480 ESP32-S3); the windows and the outline
// read it. Let go, the window's place goes into the state.
const dragging = signal(null)
// What reads the drag under way, a component of its own: only it runs again.
const Live = ({ draw }) => draw()
// What a window holds, read again only when it changed: a move runs Placed
// and nothing under it (on an ESP32-S3 the window's whole tree was read again
// at every move).
const Kept = memo(({ children }) => children)
const Placed = ({ id, box, h = 0, className = '', handlers = {}, children }) => {
  const d = dragging.value
  const drag = d && d.mode === 'move' && d.id === id ? d.t || 0 : 0
  const moved = liveOf(id).value
  const at = drag && moved && moved.drag === drag ? moved.box : box
  return (
    <div className={`absolute left-[${at.x}px] top-[${at.y}px] w-[${at.w}px] h-[${h || at.h}px]${className}`} {...handlers}>
      <Kept>{children}</Kept>
    </div>
  )
}

// Where a window is drawn: its own box, the whole desktop, or a half of it.
function boxOf(win, deskW, deskH) {
  const half = Math.round(deskW / 2)
  if (win.max) return { x: 0, y: 0, w: deskW, h: deskH }
  if (win.snap === 'l') return { x: 0, y: 0, w: half, h: deskH }
  if (win.snap === 'r') return { x: half, y: 0, w: deskW - half, h: deskH }
  return { x: win.x, y: win.y, w: win.w, h: win.h }
}

// What a press, a key or a menu does to the windows. Each one reads the state
// afresh: a drag's moves come faster than renders.
function actions(app) {
  const current = app.frame.sceneId
  const update = (id, change) => {
    const next = winsOf(app).map((w) => (w.id === id ? { ...w, ...change(w) } : w))
    frameos.setState('wins', next)
  }
  // Every window this layout brings forward goes through here, so a built-in
  // scene that loses the focus some other way is known to have gone back.
  const go = (id) => {
    frameos.setState('asked', id)
    frameos.dispatch('setCurrentScene', { sceneId: id })
  }
  const focus = (id) => {
    frameos.setState('menu', null)
    update(id, () => ({ min: false }))
    if (id !== current) go(id)
  }
  const open = (id) => {
    frameos.setState('menu', null)
    if (winsOf(app).some((w) => w.id === id)) return focus(id)
    if (id !== current) go(id)
    else if (app.state.gone === id) frameos.setState('gone', null)
  }
  // Read when a handler runs, not when it was drawn: a press before it may have
  // brought another window forward.
  const showing = () => app.frame.sceneId
  const windowOf = (id) => winsOf(app).find((w) => w.id === id)
  // The scene window on top: what the menu bar's Settings is for, and what a
  // built-in scene opens over.
  const topScene = () =>
    winsOf(app)
      .filter((w) => !isSystem(w.id) && !w.min)
      .sort((a, b) => (b.z || 0) - (a.z || 0))[0]
  // A built-in scene opens over a scene. Over another built-in one, that one stays
  // open in its window, and the scene window on top comes forward to open it over;
  // with none, the built-in one goes back where it came from, its window closed.
  // Either way the focus is this layout's doing (`asked`): one left open keeps its
  // window.
  const overAScene = () => {
    const now = showing()
    if (!isSystem(now)) return
    const top = topScene()
    if (top) return go(top.id)
    // None: it goes back, done, and its window with it.
    frameos.setState('wins', winsOf(app).filter((w) => w.id !== now))
    frameos.dispatch(commandOf(now))
  }
  // A scene's settings, from the gear on its title bar: a window of their own,
  // opened over the scene's window brought forward first; open already, that
  // window comes forward as it was left.
  const sceneSettings = (id) => {
    frameos.setState('menu', null)
    if (windowOf(settingsOf(id))) return focus(settingsOf(id))
    if (id !== showing()) go(id)
    frameos.dispatch('sceneSettings', {})
    frameos.setState('asked', settingsOf(id))
  }
  // The menu bar's Settings: the scene in front's, or the one on top under a
  // built-in scene's window.
  const frontSettings = () => {
    const now = showing()
    const id = isSystem(now) ? (topScene() || {}).id : now
    if (id) sceneSettings(id)
    else frameos.setState('menu', null)
  }
  // A built-in scene of the frame's, one window each: System Settings (the frame's
  // page: the mark's menu, the status icons, the Dock), and Launchpad.
  // Open already, it comes forward as it was left.
  const builtIn = (id, command, payload) => () => {
    frameos.setState('menu', null)
    if (windowOf(id)) return focus(id)
    overAScene()
    frameos.dispatch(command, payload)
    frameos.setState('asked', id)
  }
  const controlPanel = builtIn(SETTINGS, 'sceneSettings', { page: 'frame' })
  const launchpad = builtIn(SWITCHER, 'sceneSwitcher', {})
  // The window in front went away: the next one down takes the focus.
  const nextAfter = (id, skip = [id]) =>
    winsOf(app)
      .filter((w) => !skip.includes(w.id) && !w.min)
      .sort((a, b) => (b.z || 0) - (a.z || 0))[0]
  const minimize = (id) => {
    frameos.setState('menu', null)
    update(id, () => ({ min: true }))
    const next = id === current ? nextAfter(id) : null
    if (next) go(next.id)
  }
  // A window closed, a scene's settings with it. The one in front: the next one
  // down takes the focus, as when it is put away, whatever scene it was opened
  // from. With none left the desktop is bare: a scene stays the frame's with no
  // window, and a built-in one goes back as its own Cancel does, the scene it
  // lands on opening no window either (app.frame.wentBack).
  const close = (id) => {
    const ids = isSystem(id) ? [id] : [id, settingsOf(id)]
    const front = ids.includes(current)
    const next = front ? nextAfter(current, ids) : null
    const win = winsOf(app).find((w) => w.id === id)
    if (win) keep(app, win)
    frameos.setState('wins', winsOf(app).filter((w) => !ids.includes(w.id)))
    if (!front) return
    frameos.setState('full', false)
    if (next) return go(next.id)
    frameos.setState('gone', current)
    if (isSystem(current)) frameos.dispatch(commandOf(current))
  }
  const toggleMax = (id) => {
    frameos.setState('menu', null)
    update(id, (w) => ({ max: !w.max, snap: null }))
  }
  const toggleFull = () => {
    frameos.setState('menu', null)
    frameos.setState('peek', false)
    frameos.setState('full', !on(app.state.full))
  }
  // Alt+Tab: the window that had the focus before this one, so twice comes back;
  // with Shift, the one at the bottom, so every window comes round in turn.
  const cycle = (back) => {
    const others = winsOf(app)
      .filter((w) => w.id !== current)
      .sort((a, b) => (b.z || 0) - (a.z || 0))
    const next = back ? others[others.length - 1] : others[0]
    if (next) focus(next.id)
    return !!next
  }
  return {
    update, focus, open, sceneSettings, frontSettings, controlPanel, launchpad, minimize, close, toggleMax,
    toggleFull, cycle,
  }
}

// What a built-in scene's window is called before it has shown its page here.
const titleOf = (id, names) => {
  const scene = settingsFor(id)
  if (scene) return `${names[scene] || scene} Settings`
  return id === SWITCHER ? 'Launchpad' : 'System Settings'
}

// What a built-in scene's window is called, by the page it shows.
function systemTitle(app, names) {
  const scene = settingsFor(app.frame.sceneId)
  if (scene) return `${names[scene] || app.state.openedOver || scene} Settings`
  if (app.frame.sceneId === SWITCHER) return 'Launchpad'
  const page = app.frame.sceneName
  if (page === 'Frame settings') return 'System Settings'
  if (page === 'Layout settings') return 'Desktop & Dock'
  return app.state.openedOver ? `${app.state.openedOver} Settings` : 'Settings'
}

function desktop(app, now, width, height, mono) {
  const scale = app.frame.scale || 1
  const builtIn = app.frame.systemScene === true
  const current = app.frame.sceneId
  const names = {}
  for (const scene of app.frame.scenes) names[scene.id] = scene.name || scene.id
  if (!builtIn && current && !names[current]) names[current] = app.frame.sceneName || current
  const store = storeOf(app)
  const files = filesOf(app)
  const terminal = terminalOf(app)
  const programs = app.frame.scenes.filter((scene) => !isFrameApp(scene))
  // The Dock: Launchpad, the scenes open (the scene store, Files and
  // the terminal among them), a divider and System Settings, its icons smaller
  // where they would not fit across. Sized for what was open at the last render
  // and room for a few more, so a window opened does not move the desktop's edge.
  const docked = on(app.state.showDock)
  const openCount = Array.isArray(app.state.openScenes) ? app.state.openScenes.length : 0
  const count = Math.min(app.frame.scenes.length, Math.max(8, openCount + 1)) + 2
  tile = Math.max(20, Math.min(46, Math.floor((width / zoom - 40) / count - 7)))
  const menuH = Math.round(26 * zoom)
  const dockH = docked ? Math.round((tile + 23) * zoom) + 2 * edge : 0
  const deskTop = menuH
  const deskW = width
  const deskH = Math.max(1, height - menuH - dockH)

  // Whatever brought a scene forward (a window, the Dock, a menu, the scene list, a
  // button, the API), its window is open and on top, and the one it took the
  // focus from is next below it. A built-in scene's window is named by what it
  // shows while it has the focus, and closes once it has gone back by itself: the
  // focus left it for a scene, and not because this layout moved it. One that
  // opened another (the gear in a scene's settings opening System Settings) did
  // not go back, and stays open.
  // A layout just chosen in another desktop's place has no windows of its own yet:
  // it opens what that one had open.
  const fresh = !Array.isArray(app.state.wins)
  const saved = refit(app, fresh ? opened(app, names, titleOf, deskW, deskH, { x: 0, y: deskTop }, width, height) : winsOf(app), fresh, deskW, deskH)
  const wins = saved.filter((w) => w && (names[w.id] || isSystem(w.id)))
  let changed = fresh ? wins.length > 0 : wins.length !== saved.length
  if (current) {
    // The focus only came back here, from a built-in scene that went back by
    // itself (its Close, its Cancel, its timeout): a window closed stays closed
    // and one put away stays away. A scene chosen, from anywhere, opens, and so
    // does the first one a desktop just made shows.
    const quiet = !!app.state.last && app.state.last !== current && app.frame.wentBack === true
    let win = wins.find((w) => w.id === current)
    if (!win && app.state.gone !== current && !quiet) {
      win = placed(app, current, wins, deskW, deskH)
      wins.push(win)
      changed = true
    }
    if (win && builtIn && win.title !== systemTitle(app, names)) {
      win.title = systemTitle(app, names)
      changed = true
    }
    if (app.state.last !== current) {
      if (win && win.min && !quiet) win.min = false
      const before = wins.find((w) => w.id === app.state.last)
      if (before && isSystem(before.id) && !keptOpen(app, before.id, current)) {
        keep(app, before)
        wins.splice(wins.indexOf(before), 1)
      } else if (before) before.z = topZ(wins) + 1
      if (quiet && !win) frameos.setState('gone', current)
      else if (app.state.gone && app.state.gone !== current) frameos.setState('gone', null)
      if (app.state.asked) frameos.setState('asked', null)
      frameos.setState('last', current)
      changed = true
      // Nothing of its own to show: the window on top takes the focus, as when
      // the one in front is closed.
      if (quiet && (!win || win.min)) {
        const top = wins.filter((w) => !w.min && w.id !== current).sort((a, b) => (b.z || 0) - (a.z || 0))[0]
        if (top) {
          frameos.setState('asked', top.id)
          frameos.dispatch('setCurrentScene', { sceneId: top.id })
        }
      }
    }
  }
  // Where only so many scenes run at once (app.frame.windows, an ESP32's few),
  // one more closes the one that had the focus longest ago, its box kept.
  const most = app.frame.windows
  if (most > 0) {
    const others = wins.filter((w) => !isSystem(w.id) && w.id !== current).sort((a, b) => (a.z || 0) - (b.z || 0))
    const room = most - (current && !isSystem(current) && wins.some((w) => w.id === current) ? 1 : 0)
    const gone = others.slice(0, Math.max(0, others.length - room))
    if (gone.length) {
      const boxes = { ...boxesOf(app) }
      for (const win of gone) {
        const { x, y, w, h, max, snap } = win
        boxes[win.id] = { x, y, w, h, max, snap }
        wins.splice(wins.indexOf(win), 1)
      }
      frameos.setState('boxes', boxes)
      changed = true
    }
  }
  if (changed) frameos.setState('wins', wins)
  keepOpen(app, wins, current)
  keepPlaces(app, wins, { x: 0, y: deskTop }, width, height)
  for (const win of wins) if (isSystem(win.id)) names[win.id] = win.title || titleOf(win.id, names)

  const focused = wins.find((w) => w.id === current && !w.min)
  const full = !!focused && on(app.state.full)
  const menu = app.state.menu || null
  const {
    update, focus, open, sceneSettings, frontSettings, controlPanel, launchpad, minimize, close, toggleMax,
    toggleFull,
  } = actions(app)

  // A press on a title bar moves the window, one on its edge sizes it from that
  // edge; the moves that follow are captured by what was pressed. Let go at the
  // top of the desktop, a moved window fills it, at the left or right edge it
  // takes that half; dragged away again, it has its own size back.
  const startDrag = (drawn, mode) => (e) => {
    // As it is now, not as it was drawn: a size may have come since.
    const win = winsOf(app).find((w) => w.id === drawn.id) || drawn
    const box = boxOf(win, deskW, deskH)
    const docked = !!(win.max || win.snap)
    // A half sized from its edge is a window of that size from then on.
    if (docked && mode !== 'move') update(win.id, () => ({ ...box, snap: null }))
    dragging.value = {
      id: win.id,
      mode,
      t: Date.now(),
      x: e.x,
      y: e.y,
      from: box,
      own: { w: win.w, h: win.h },
      docked: docked && mode === 'move',
      at: null,
    }
    if (win.id !== current) focus(win.id)
  }
  const dragTo = (e) => {
    const drag = dragging.peek()
    // No drag under way (a move before the press, as a touch panel's edge
    // rules deliver one): nothing changed, nothing to draw.
    if (!drag || !e.buttons) return false
    const dx = (e.x - drag.x) / scale
    const dy = (e.y - drag.y) / scale
    if (drag.mode === 'move') {
      const x = e.x / scale
      const y = e.y / scale - deskTop
      const at = y <= 2 ? 'max' : x <= 2 ? 'l' : x >= deskW - 3 ? 'r' : null
      if (drag.docked) {
        // A press that does not move leaves it be (a double click sizes it back).
        if (Math.abs(dx) + Math.abs(dy) < 8 * zoom) return
        // Its own size, with the pointer as far across the title bar as it was.
        const across = (drag.x / scale - drag.from.x) / drag.from.w
        const from = { x: drag.x / scale - across * drag.own.w, y: drag.from.y, w: drag.own.w, h: drag.own.h }
        dragging.value = { ...drag, at, docked: false, from }
        update(drag.id, () => ({ ...clamp({ ...from, x: from.x + dx, y: from.y + dy }, deskW, deskH), max: false, snap: null }))
        return
      }
      // Into a side or out of it: its outline is drawn (Live), and the window
      // follows at the next move.
      if (at !== drag.at) return void (dragging.value = { ...drag, at })
      // The window's own signal: it alone draws again (Placed).
      const f = drag.from
      liveOf(drag.id).value = { drag: drag.t, box: clamp({ ...f, x: f.x + dx, y: f.y + dy }, deskW, deskH) }
      return
    }
    const f = drag.from
    update(drag.id, () => {
      const box = { ...f }
      if (drag.mode.includes('l')) {
        box.x = Math.min(f.x + dx, f.x + f.w - 80 * zoom)
        box.w = f.w - (box.x - f.x)
      }
      if (drag.mode.includes('r')) box.w = f.w + dx
      if (drag.mode.includes('t')) {
        box.y = Math.max(0, Math.min(f.y + dy, f.y + f.h - 60 * zoom))
        box.h = f.h - (box.y - f.y)
      }
      if (drag.mode.includes('b')) box.h = f.h + dy
      return clamp(box, deskW, deskH)
    })
  }
  const endDrag = () => {
    const drag = dragging.peek()
    dragging.value = null
    // Where the drag left it, into the state: a whole get() (no signal set).
    const moved = drag ? liveOf(drag.id).peek() : null
    if (moved && moved.drag === drag.t) update(drag.id, () => ({ x: moved.box.x, y: moved.box.y }))
    if (drag && drag.mode === 'move' && drag.at && !drag.docked) {
      update(drag.id, () => (drag.at === 'max' ? { max: true, snap: null } : { max: false, snap: drag.at }))
    }
  }
  const corner = 14 * zoom
  // "Show window" off, a window has no title bar, only its rounded edge: its top
  // edge, where the bar was, moves it (a double click there zooms it), its other
  // edges and its corners size it, and the Dock and the Window menu bring it
  // forward and put it away.
  const bars = app.state.showWindow !== false && app.state.showWindow !== 'false'
  const edgeOf = (e) => {
    const x = e.localX < corner ? 'l' : e.localX > e.width - corner ? 'r' : ''
    const y = e.localY < corner ? 't' : e.localY > e.height - corner ? 'b' : ''
    if (!bars && y === 't' && !x) return 'move'
    return y + x || 'b'
  }
  const sizing = (win) => ({
    onPointerDown: (e) => {
      const mode = edgeOf(e)
      if (win.max && mode !== 'move') return false
      startDrag(win, mode)(e)
    },
    onPointerMove: dragTo,
    onPointerUp: endDrag,
    ...(bars ? {} : { onDoubleClick: (e) => (edgeOf(e) === 'move' ? toggleMax(win.id) : false) }),
  })
  const moving = (win) => ({
    onPointerDown: startDrag(win, 'move'),
    onPointerMove: dragTo,
    onPointerUp: endDrag,
    onDoubleClick: () => toggleMax(win.id),
  })

  const windowOf = (win) => {
    const active = win.id === current
    const box = boxOf(win, deskW, deskH)
    return (
      <Placed
        id={win.id}
        box={box}
        className={` flex flex-col${win.max ? '' : ` cursor-resize-[${corner}px]`}`}
        handlers={win.max && bars ? {} : sizing(win)}
      >
        <Lifted>
          <div className={`flex flex-col flex-1 min-h-0 rounded-[${px(11)}] border-[${edge}px] ${t.window}`}>
            {bars ? (
              <div className={`flex items-center shrink-0 h-[${px(30)}] px-[${px(8)}]`} {...moving(win)}>
                <Lights
                  dim={!active}
                  onClose={() => close(win.id)}
                  onMinimize={() => minimize(win.id)}
                  onZoom={() => toggleMax(win.id)}
                />
                <span className={`shrink min-w-0 truncate font-semibold ${active ? t.title : t.faint}`}>{names[win.id]}</span>
                <div className="flex flex-1 basis-0 min-w-0 justify-end">
                  {isSystem(win.id) ? null : <GearButton active={active} onClick={() => sceneSettings(win.id)} />}
                </div>
              </div>
            ) : (
              <div className={`shrink-0 h-[${px(10)}]`} />
            )}
            {bars ? <div className={`shrink-0 h-[${edge}px] ${t.rule}`} /> : null}
            <div className="relative flex flex-col flex-1 min-h-0">
              {active ? <yield /> : hidden.has(win.id) ? null : <Scene id={win.id} />}
              {/* A press on a window behind brings it forward, and is only that. */}
              {active ? null : <div className="absolute inset-0" onPointerDown={() => focus(win.id)} />}
            </div>
            <div className={`shrink-0 h-[${px(10)}]`} />
          </div>
        </Lifted>
      </Placed>
    )
  }

  // Where a window let go now would go: a rounded outline over the windows.
  const outline = () => {
    const drag = dragging.value
    if (!drag || drag.mode !== 'move' || !drag.at || drag.docked) return null
    const b = boxOf({ max: drag.at === 'max', snap: drag.at }, deskW, deskH)
    const inset = Math.round(4 * zoom)
    return (
      <div
        className={`absolute left-[${b.x + inset}px] top-[${b.y + inset}px] w-[${b.w - 2 * inset}px] h-[${b.h - 2 * inset}px] rounded-[${px(11)}] border-[${Math.max(2, edge * 2)}px] ${t.outline}`}
      />
    )
  }

  // The Scenes menu: the frame's scenes (a category a row whose scenes open in
  // a submenu beside it, as a hierarchical menu's), the frame's own apps and
  // Launchpad. The row the keys are on is lit as the one under the pointer is,
  // and while it is, the pointer lights none; a category whose submenu shows
  // stays lit.
  const scenesDrop = (Item, Rule, Drop, Dot) => {
    const rows = macRows(app)
    const dropH = deskH + dockH - Math.round(4 * zoom)
    const pick = pickOf(app)
    const sub = openOf(app, rows)
    const keyRow = pick && pick.item < 0 ? pick.row : -1
    const rowH = Math.round(24 * zoom * 10) / 10
    const rule = edge + 2 * Math.round(4 * zoom * 10) / 10
    const pad = edge + Math.round(5 * zoom * 10) / 10
    const programs = rows.findIndex((row) => !row.ids && (row.id[0] === '#' || isFrameApp(row.scene)))
    const whole = Math.round(rows.length * rowH + rule + 2 * pad)
    if (keyRow >= 0) menuScroll = inSight(menuScroll, keyRow * rowH + (keyRow >= programs ? rule : 0), rowH, Math.min(whole, dropH) - 2 * pad)
    // The pointer resting on a row opens its submenu, or closes the one open,
    // where every row shows (a row that takes the pointer's moves would hold a
    // finger that drags the list) and the panel is quick enough to follow it.
    const hovers = whole <= dropH && app.frame.fast !== false
    const rest = (r) =>
      hovers
        ? (e) => {
            if (e.buttons) return false
            const want = rows[r].ids ? rows[r].title : null
            if ((app.state.sub || null) === want && pick === null) return false
            frameos.setState('sub', want)
            frameos.setState('menuPick', null)
          }
        : undefined
    const isOpen = (id) => wins.some((w) => w.id === id)
    const row = (r) => {
      const item = rows[r]
      const lit = keyRow === r || sub === r
      if (item.ids)
        return (
          <Item
            onClick={() => (frameos.setState('sub', item.title), frameos.setState('menuPick', null))}
            onPointerMove={rest(r)}
            picked={lit}
            free={pick === null}
          >
            <Dot shown={false} />
            <span className="flex-1 truncate">{item.title}</span>
            <Chevron />
          </Item>
        )
      if (item.id === LAUNCHPAD_ROW)
        return (
          <Item onClick={launchpad} onPointerMove={rest(r)} picked={lit} free={pick === null}>
            <Dot shown={false} />
            Launchpad
          </Item>
        )
      return (
        <Item onClick={() => open(item.id)} onPointerMove={rest(r)} picked={lit} free={pick === null}>
          <Dot shown={isOpen(item.id)} />
          {ownIcon(item.scene, px(14))}
          <span className="flex-1 truncate">{names[item.id]}</span>
        </Item>
      )
    }
    // The submenu beside its row, right of the menu where the bar leaves room
    // for it (Scenes starts at most `reach` across, the name before it cut
    // short), else over the menu's right side.
    const dropW = Math.round(230 * zoom)
    const subW = Math.round(220 * zoom)
    const reach = Math.round((6 + 30 + 176) * zoom)
    const at = sub >= 0 && sub < programs ? sub : -1
    let beside = null
    if (at >= 0) {
      const group = rows[at]
      const item = pick && pick.row === at ? pick.item : -1
      const box = subBox({ x: 0, w: dropW, y: at * rowH - menuScroll }, subW, group.ids.length * rowH + 2 * pad, Infinity, 0, dropH)
      const x = reach + dropW + subW <= width ? dropW - Math.round(3 * zoom) : Math.max(-Math.round(56 * zoom), width - reach - subW)
      if (item >= 0) subScroll = inSight(subScroll, item * rowH, rowH, box.h - 2 * pad)
      beside = (
        <div className={`absolute left-[${x}px] top-[${box.y}px] w-[${subW}px] flex flex-col`} onPointerDown={() => {}}>
          <div
            className={`flex flex-col max-h-[${box.h}px] py-[${px(5)}] rounded-[${px(8)}] border-[${edge}px] overflow-y-auto ${t.drop}`}
            scrollTop={subScroll}
            onScroll={(e) => {
              subScroll = e.scrollTop
              return false
            }}
          >
            {group.scenes.map((scene, i) => (
              <Item onClick={() => open(scene.id)} picked={i === item} free={item < 0}>
                <Dot shown={isOpen(scene.id)} />
                {ownIcon(scene, px(14))}
                <span className="flex-1 truncate">{names[scene.id]}</span>
              </Item>
            ))}
          </div>
        </div>
      )
    }
    return (
      <Drop w={230} scroll={{ at: menuScroll, to: (y) => (menuScroll = y) }} beside={beside}>
        {rows.flatMap((_, r) => [...(r === programs ? [<Rule />] : []), row(r)])}
      </Drop>
    )
  }

  // The menu bar, over everything: the mark's menu, the name of the window in
  // front, Scenes, Settings and Window, and the status icons with the clock. A
  // menu open goes over to another title the pointer moves onto.
  const menuBar = () => {
    const toggle = (id) => () => openMenu(menu === id ? null : id)
    const slide = (id) => (menu && menu !== id ? () => openMenu(id) : undefined)
    const Item = ({ onClick, onPointerMove, picked, free = true, children }) => (
      <div
        className={`flex items-center shrink-0 gap-[${px(8)}] h-[${px(24)}] mx-[${px(5)}] px-[${px(9)}] rounded-[${px(5)}] whitespace-nowrap ${
          picked ? t.pick.replace(/hover:/g, '') : free ? t.pick : ''
        }`}
        onClick={onClick}
        onPointerMove={onPointerMove}
      >
        {children}
      </div>
    )
    const Rule = () => <div className={`shrink-0 h-[${edge}px] mx-[${px(10)}] my-[${px(4)}] ${t.rule}`} />
    // A category's name over its scenes (grouped()).
    const Heading = ({ children }) => (
      <div className={`flex items-center shrink-0 h-[${px(22)}] mx-[${px(5)}] px-[${px(9)}] text-[${px(12)}] font-semibold ${t.faint}`}>
        {children}
      </div>
    )
    // A menu takes a press itself: the cover under it closes the menu on a press,
    // and a render before the release would take the item away from the click.
    // Its items scroll where they do not fit, under a finger too; a max-h
    // holds a box only in a column, hence the column around it.
    // `scroll`: the box's own scroll kept (`at`, `to`), for a menu the keys walk;
    // `beside`: what goes beside it, a submenu.
    const dropH = deskH + dockH - Math.round(4 * zoom)
    const Drop = ({ w, scroll, beside, children }) => (
      <div className={`absolute left-0 top-[${px(24)}] w-[${Math.round(w * zoom)}px] flex flex-col`} onPointerDown={() => {}}>
        <div
          className={`flex flex-col max-h-[${dropH}px] py-[${px(5)}] rounded-[${px(8)}] border-[${edge}px] overflow-y-auto ${t.drop}`}
          {...(scroll ? { scrollTop: scroll.at, onScroll: (e) => (scroll.to(e.scrollTop), false) } : {})}
        >
          {children}
        </div>
        {beside}
      </div>
    )
    const Dot = ({ shown }) => (
      <div className={`shrink-0 w-[${px(6)}] h-[${px(6)}] rounded-full ${shown ? t.dot : ''}`} />
    )
    return (
      <div
        className={`absolute left-0 top-0 w-full h-[${menuH}px] flex items-center px-[${px(6)}] ${t.menu} ${
          t.ruled ? `border-b-${edge} border-black` : ''
        }`}
      >
        <Menu lit={menu === 'mark'} onClick={toggle('mark')} onPointerMove={slide('mark')}>
          <Mark />
          {menu === 'mark' ? (
            <Drop w={210}>
              <Item onClick={controlPanel}>System Settings…</Item>
              {store ? <Item onClick={() => open(store.id)}>Scene Store…</Item> : null}
              {terminal ? <Item onClick={() => open(terminal.id)}>Terminal</Item> : null}
              <Item onClick={launchpad}>Launchpad</Item>
            </Drop>
          ) : null}
        </Menu>
        <span className={`shrink min-w-0 max-w-[${px(176)}] truncate font-bold px-[${px(8)}]`}>{names[current] || 'FrameOS'}</span>
        <Menu lit={menu === 'scenes'} onClick={toggle('scenes')} onPointerMove={slide('scenes')}>
          Scenes
          {menu === 'scenes' ? scenesDrop(Item, Rule, Drop, Dot) : null}
        </Menu>
        <Menu onClick={frontSettings} onPointerMove={slide(null)}>
          Settings
        </Menu>
        <Menu lit={menu === 'window'} onClick={toggle('window')} onPointerMove={slide('window')}>
          Window
          {menu === 'window' ? (
            <Drop w={230}>
              {focused ? (
                <Item onClick={() => minimize(focused.id)}>
                  <Dot shown={false} />
                  Minimize
                </Item>
              ) : null}
              {focused ? (
                <Item onClick={() => toggleMax(focused.id)}>
                  <Dot shown={false} />
                  Zoom
                </Item>
              ) : null}
              {focused ? (
                <Item onClick={toggleFull}>
                  <Dot shown={false} />
                  {full ? 'Exit Full Screen' : 'Enter Full Screen'}
                </Item>
              ) : null}
              {focused ? <Rule /> : null}
              {wins.map((win) => (
                <Item onClick={() => focus(win.id)}>
                  <Dot shown={win.id === current} />
                  <span className={`flex-1 truncate ${win.min ? 'italic' : ''}`}>{names[win.id]}</span>
                </Item>
              ))}
            </Drop>
          ) : null}
        </Menu>
        <div className="flex-1" />
        <Menu onClick={controlPanel} onPointerMove={slide(null)}>
          <Toggles />
          <Wifi rssi={app.frame.wifiRssi} />
          <Battery percent={app.frame.batteryPercent} mono={mono} />
          {width >= 640 * Math.max(zoom, 1) ? <span>{`${DAYS[now.getDay()]} ${now.getDate()} ${MONTHS[now.getMonth()]}`}</span> : null}
          <span>{clock(now, on(app.state.twentyFourHour))}</span>
        </Menu>
      </div>
    )
  }

  // The Dock, along the bottom: Launchpad, the scenes that have a window, a dot
  // under each, then the scene store, Files and the terminal when they
  // have one, and System Settings. Launchpad opens the others.
  const dock = () => {
    const isOpen = (id) => wins.some((w) => w.id === id)
    return (
      <div className={`absolute left-0 bottom-0 w-full h-[${dockH}px] flex justify-center items-start`}>
        <div
          className={`flex items-end gap-[${px(7)}] mt-[${px(2)}] px-[${px(7)}] pt-[${px(6)}] pb-[${px(3)}] rounded-[${px(18)}] border-[${edge}px] ${t.dock}`}
        >
          <DockItem open={isOpen(SWITCHER)} onClick={launchpad}>
            <ScenesIcon mono={mono} />
          </DockItem>
          {programs.map((scene, i) =>
            isOpen(scene.id) ? (
              <DockItem open={true} onClick={() => open(scene.id)}>
                <SceneIcon name={names[scene.id]} scene={scene} colors={SCENE_TILES[i % SCENE_TILES.length]} />
              </DockItem>
            ) : null,
          )}
          {store && isOpen(store.id) ? (
            <DockItem open={isOpen(store.id)} onClick={() => open(store.id)}>
              <StoreTile mono={mono} />
            </DockItem>
          ) : null}
          {files && isOpen(files.id) ? (
            <DockItem open={isOpen(files.id)} onClick={() => open(files.id)}>
              <FilesTile mono={mono} />
            </DockItem>
          ) : null}
          {terminal && isOpen(terminal.id) ? (
            <DockItem open={isOpen(terminal.id)} onClick={() => open(terminal.id)}>
              <TerminalIcon mono={mono} />
            </DockItem>
          ) : null}
          <div className={`self-stretch w-[${edge}px] mx-[${px(2)}] mb-[${px(7)}] ${t.divider}`} />
          <DockItem open={isOpen(SETTINGS)} onClick={controlPanel}>
            <SettingsIcon mono={mono} />
          </DockItem>
        </div>
      </div>
    )
  }

  const cover = menu ? (
    <div className="absolute inset-0" onPointerDown={() => frameos.setState('menu', null)} onClick={() => {}} />
  ) : null

  if (full) {
    // The panel is the window's. The pointer at the top edge brings the menu bar;
    // moved back over the window, it goes again, unless a menu is open.
    const peek = on(app.state.peek) || !!menu
    return (
      <div className={`relative w-full h-full bg-black text-[${px(14)}]`}>
        <div className="absolute inset-0 flex flex-col">
          <yield />
        </div>
        {!peek ? (
          <div className="absolute left-0 top-0 w-full h-[2px]" onPointerMove={() => frameos.setState('peek', true)} />
        ) : menu ? null : (
          <div
            className={`absolute left-0 top-[${menuH}px] w-full h-[${Math.max(1, height - menuH)}px]`}
            onPointerMove={() => frameos.setState('peek', false)}
          />
        )}
        {cover}
        {peek ? menuBar() : null}
      </div>
    )
  }

  const shown = wins.filter((w) => !w.min && !(focused && w.id === focused.id)).sort((a, b) => (a.z || 0) - (b.z || 0))
  if (focused) shown.push(focused)
  const hidden = hiddenUnder(shown, (w) => boxOf(w, deskW, deskH))
  return (
    <div className={`relative w-full h-full text-[${px(14)}]`}>
      <Wallpaper mono={mono} w={Math.round(width)} h={Math.round(height)} />
      <div className={`absolute left-0 top-[${deskTop}px] w-[${deskW}px] h-[${deskH}px]`}>
        {shown.map(windowOf)}
        <Live draw={outline} />
      </div>
      {docked ? dock() : null}
      {cover}
      {menuBar()}
    </div>
  )
}

// The Scenes menu's rows (scenesDrop()), as the keys walk them (cascadeKey): the
// scenes (a category's {title, ids, scenes}, its submenu, or the scenes
// themselves where none has a category), the frame's own apps and Launchpad.
const LAUNCHPAD_ROW = '#launchpad'
function macRows(app) {
  const frameApps = [storeOf(app), filesOf(app), terminalOf(app)].filter(Boolean)
  const programs = cascaded(app.frame.scenes.filter((scene) => !isFrameApp(scene))).map((row) =>
    row.title ? { title: row.title, ids: row.scenes.map((scene) => scene.id), scenes: row.scenes } : { id: row.id, scene: row },
  )
  return [...programs, ...frameApps.map((scene) => ({ id: scene.id, scene })), { id: LAUNCHPAD_ROW }]
}
// Where the keys are in the Scenes menu (`menuPick`, {row, item}), and the row
// whose submenu shows (`sub`, its category's name), -1 for none.
function pickOf(app) {
  const pick = app.state.menuPick
  return pick && typeof pick === 'object' && typeof pick.row === 'number' ? pick : null
}
const openOf = (app, rows) => (app.state.sub ? rows.findIndex((row) => row.title === app.state.sub) : -1)
// Where the Scenes menu and the submenu open are scrolled to, as the boxes last
// told it.
let menuScroll = 0
let subScroll = 0
// A menu of the bar opened (or none), with no row picked and no submenu open.
function openMenu(id) {
  frameos.setState('menuPick', null)
  frameos.setState('sub', null)
  frameos.setState('menu', id)
}
// In the Scenes menu, the keys and a frame's buttons walk its rows and its
// submenus (cascadeKey), and Enter opens the row or the scene picked.
function menuKey(app, key) {
  const rows = macRows(app)
  const open = openOf(app, rows)
  const next = cascadeKey(rows, pickOf(app), open, key)
  if (!next) return false
  if (next.pick) {
    if (next.open !== open) subScroll = 0
    frameos.setState('menuPick', next.pick)
    frameos.setState('sub', next.open >= 0 ? rows[next.open].title : null)
    return true
  }
  const a = actions(app)
  if (next.go === LAUNCHPAD_ROW) a.launchpad()
  else a.open(next.go)
  return true
}

// Ctrl+F2 opens the Scenes menu (a Mac's key to the menu bar) and closes it
// again, and its arrows walk it and its submenus (menuKey), as a frame's buttons
// do while it is open (menuKeyOf: Back closes a submenu, then the menu). F11
// gives the panel to the window in front and takes it back; Escape closes a menu
// and leaves the full screen; Alt+Tab (or Cmd+Tab) brings the window before
// forward (Shift: the one at the bottom), Alt+F4 or Cmd+W closes the one in front
// and Cmd+M puts it away. The scene heard the key first.
export function onEvent(app, context) {
  if (!Array.isArray(app.frame.scenes) || !windowsOn(app)) return false
  const payload = context.payload || {}
  const key = payload.key
  if (context.event === 'button') {
    if (app.state.menu !== 'scenes') return false
    const walked = menuKeyOf(context)
    if (menuKey(app, walked)) return true
    if (walked !== 'Escape') return false
    frameos.setState('menu', null)
    return true
  }
  if (context.event !== 'keyDown') return false
  if (key === 'F2' && payload.ctrl === true && payload.repeat !== true) {
    openMenu(app.state.menu === 'scenes' ? null : 'scenes')
    return true
  }
  if (app.state.menu === 'scenes' && menuKey(app, menuKeyOf(context))) return true
  if (key === 'F11') {
    frameos.setState('peek', false)
    frameos.setState('full', !on(app.state.full))
    return true
  }
  if (key === 'Escape' && (app.state.menu || on(app.state.full))) {
    frameos.setState('menu', null)
    frameos.setState('full', false)
    return true
  }
  const alt = payload.alt === true
  const cmd = payload.meta === true
  if (key === 'Tab' && (alt || cmd)) return actions(app).cycle(payload.shift === true)
  if (!app.frame.sceneId) return false
  if ((key === 'F4' && alt) || ((key === 'w' || key === 'W') && cmd)) {
    actions(app).close(app.frame.sceneId)
    return true
  }
  if ((key === 'm' || key === 'M') && cmd) {
    actions(app).minimize(app.frame.sceneId)
    return true
  }
  return false
}

// The windows wholly under a window above them (`wins` from the bottom up): their
// scenes are not drawn at all. A scene under something painted is a picture,
// and a picture on the desktop draws the whole desktop again for each frame of
// the window in front (1.9 fps for an animation on an ESP32, 2026-11-19).
function hiddenUnder(wins, boxIn) {
  const boxes = wins.map(boxIn)
  const hidden = new Set()
  wins.forEach((win, i) => {
    const b = boxes[i]
    for (let j = i + 1; j < wins.length; j++) {
      const a = boxes[j]
      if (a.x <= b.x && a.y <= b.y && a.x + a.w >= b.x + b.w && a.y + a.h >= b.y + b.h) {
        hidden.add(win.id)
        break
      }
    }
  })
  return hidden
}

// One scene at a time (windows off), the window around the frame's scene put
// away or closed (`keys`, in the state) stays so while the scene list or the
// settings show over it and when the focus only comes back to it
// (app.frame.wentBack), and shows again for a scene chosen, this one included,
// as a window does on the desktop. Where the frame keeps no layout from scene to
// scene (a preview, with no app.frame.scenes), the scene list opened from the
// desktop shows it again (`reopen`). Every desktop of windows has these same two.
function arrive(app, keys) {
  const current = app.frame.sceneId
  if (app.state.last === current) return
  frameos.setState('last', current)
  if (app.frame.systemScene === true || app.frame.wentBack === true) return
  for (const key of keys) if (app.state[key] === true) frameos.setState(key, false)
}
function reopen(app, keys) {
  if (Array.isArray(app.frame.scenes)) return
  for (const key of keys) if (app.state[key] === true) frameos.setState(key, false)
}

// Windows, or one scene at a time in the desktop's look (`windowMode`). Automatic
// is windows where the frame runs its scenes side by side without a limit (a Pi,
// the browser) or four at once, on a screen of 640x480 or more either way up,
// and one scene where it runs one or two (app.frame.windows: an ESP32 with 8 MB,
// where a window behind the one in front costs memory and frames, and a desktop
// of two is mostly the one in front) or the screen is smaller (a 480x480 panel
// has no room for a window beside another). An install from before, whose
// `windows` switch was turned off, stays off.
const windowsOn = (app) => {
  const mode = app.state.windowMode
  if (mode === 'on') return true
  if (mode === 'off' || app.state.windows === false || app.state.windows === 'false') return false
  const most = app.frame.windows
  const long = Math.max(app.frame.width || 0, app.frame.height || 0)
  const short = Math.min(app.frame.width || 0, app.frame.height || 0)
  return !(most > 0 && most <= 2) && long >= 640 && short >= 480
}

export function get(app) {
  // app.frame's size is the panel's over the render scale, before the frame's rotation.
  const turned = (app.frame.rotate || 0) % 180 !== 0
  const width = turned ? app.frame.height : app.frame.width
  const height = turned ? app.frame.width : app.frame.height
  const shortSide = Math.min(app.frame.width, app.frame.height)
  zoom = shortSide >= 480 ? 1 : shortSide / 480
  edge = Math.max(1, Math.round(zoom))
  tile = 46
  const mono = app.frame.color === false
  t = mono ? MONO : app.frame.paper ? PAPER : GLASS
  const now = new Date()
  dress(app, THEMES, 'light')
  // The clock changes on the minute: nothing to draw until then.
  frameos.setNextSleep(60 - now.getSeconds())
  if (Array.isArray(app.frame.scenes) && windowsOn(app)) return desktop(app, now, width, height, mono)
  // One scene at a time: nothing else is open, nothing for another layout to open.
  if (Array.isArray(app.state.openScenes) && app.state.openScenes.length) frameos.setState('openScenes', [])
  // The date and the Window menu need room: the scene's name gives way first.
  const roomy = width >= 640 * Math.max(zoom, 1)
  const name = app.frame.sceneName || 'FrameOS'
  const builtIn = app.frame.systemScene === true
  const settingsOpen = builtIn && name.includes('settings')
  const frameOpen = settingsOpen && name.startsWith('Frame')
  const listOpen = builtIn && !settingsOpen
  // Put away, the window's icon in the Dock brings it back; closed, it has none,
  // and Scenes opens a scene again (arrive).
  const KEYS = ['minimized', 'closed']
  arrive(app, KEYS)
  const closed = app.state.closed === true
  // The scene a built-in one opened over keeps its icon in the Dock.
  const scene = closed ? '' : builtIn ? app.state.openedOver || '' : name
  const title = listOpen ? 'Launchpad' : frameOpen ? 'System Settings' : settingsOpen ? 'Settings' : name
  const minimized = !builtIn && (closed || app.state.minimized === true)
  const zoomed = app.state.zoomed === true
  const framed = on(app.state.showWindow) && !zoomed
  const docked = on(app.state.showDock)
  // A built-in scene's own command, again, goes back to the scene it opened over.
  const closeBuiltIn = () => frameos.dispatch(settingsOpen ? 'sceneSettings' : 'sceneSwitcher')
  const openList = () => (reopen(app, KEYS), frameos.dispatch('sceneSwitcher', { swap: true }))
  const openSettings = () => frameos.dispatch('sceneSettings')
  const openFrame = () => frameos.dispatch('sceneSettings', { page: 'frame' })
  const toggleZoom = () => frameos.setState('zoomed', !zoomed)
  const showScene = builtIn
    ? () => (frameos.setState('minimized', false), closeBuiltIn())
    : minimized
    ? () => frameos.setState('minimized', false)
    : zoomed
    ? toggleZoom
    : () => frameos.setState('minimized', true)
  return (
    <div className="relative w-full h-full">
      <Wallpaper mono={mono} w={Math.round(width)} h={Math.round(height)} />
      <div className={`absolute inset-0 flex flex-col text-[${px(14)}]`}>
        <div className={`flex items-center shrink-0 h-[${px(26)}] px-[${px(6)}] ${t.menu} ${t.ruled ? `border-b-${edge} border-black` : ''}`}>
          <Menu onClick={openFrame}>
            <Mark />
          </Menu>
          <span className={`shrink min-w-0 truncate font-bold px-[${px(8)}]`}>{title}</span>
          <Menu onClick={openList}>Scenes</Menu>
          <Menu onClick={openSettings}>Settings</Menu>
          {roomy && !closed ? <Menu onClick={minimized ? showScene : toggleZoom}>Window</Menu> : null}
          <div className="flex-1" />
          <Menu onClick={openFrame}>
            <Toggles />
            <Wifi rssi={app.frame.wifiRssi} />
            <Battery percent={app.frame.batteryPercent} mono={mono} />
            {roomy ? <span>{`${DAYS[now.getDay()]} ${now.getDate()} ${MONTHS[now.getMonth()]}`}</span> : null}
            <span>{clock(now, on(app.state.twentyFourHour))}</span>
          </Menu>
        </div>
        {minimized ? (
          <div className="flex-1" />
        ) : framed ? (
          <div className={`flex flex-col flex-1 min-h-0 px-[${px(18)}] pt-[${px(12)}] ${docked ? `pb-[${px(6)}]` : `pb-[${px(18)}]`}`}>
            <Lifted>
              <Window
                title={title}
                onClose={builtIn ? closeBuiltIn : () => frameos.setState('closed', true)}
                onMinimize={builtIn ? closeBuiltIn : () => frameos.setState('minimized', true)}
                onZoom={toggleZoom}
              >
                <yield />
              </Window>
            </Lifted>
          </div>
        ) : (
          <yield />
        )}
        {docked ? (
          <div className={`flex items-end self-center shrink-0 gap-[${px(7)}] mt-[${px(2)}] mb-[${px(5)}] px-[${px(7)}] pt-[${px(6)}] pb-[${px(3)}] rounded-[${px(18)}] border-[${edge}px] ${t.dock}`}>
            <DockItem open={listOpen} onClick={openList}>
              <ScenesIcon mono={mono} />
            </DockItem>
            <DockItem open={settingsOpen && !frameOpen} onClick={openSettings}>
              <SettingsIcon mono={mono} />
            </DockItem>
            <DockItem open={frameOpen} onClick={openFrame}>
              <FrameIcon mono={mono} />
            </DockItem>
            {scene ? <div className={`self-stretch w-[${edge}px] mx-[${px(2)}] mb-[${px(7)}] ${t.divider}`} /> : null}
            {scene ? (
              <DockItem open={true} onClick={showScene}>
                <SceneIcon name={scene} />
              </DockItem>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  )
}
