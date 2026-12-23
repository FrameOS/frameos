// A desktop from 2000 around the scene it wraps: the scene in a window with a
// yellow tab, the Deskbar in the top right corner and a few icons under it. The
// Deskbar's gem opens the scene list, its tray (signal, battery, clock) the frame's
// page, and below them the running scene puts its window away and brings it back,
// and Settings opens its settings. The tab's close box closes the scene to the
// list, its zoom box fills the desktop with the window and back, and a double tap
// on the tab hides the window. On a narrow panel the Deskbar runs along the top,
// with no room for the icons. Built-in scenes are drawn in the window too.
//
// On a frame that runs its scenes side by side (app.frame.scenes is there), it is
// a desktop: every scene opened is a window, and they all run at once (on an ESP32
// as many as app.frame.windows says, and one more opened closes the one that had
// the focus longest ago), and chosen in another desktop's place (the frame page's
// Layout), it opens what that one had open. A window opens at its scene's own size (its
// settings.windowSize), else at 800x480, a 7.5-inch frame's, filling the desktop beside the Deskbar where that does
// not fit, where it covers the least of the windows open and the icons (all of
// it on bare desktop where there is room), and where it was when its scene opens
// again. The scene with the focus is
// the frame's own (the <yield />, its tab yellow), the others are <Scene>s (their
// tabs grey). Drag a tab to move a window and its frame to size it, a double click
// on the tab puts it away, the zoom box fills the desktop with it, and let go at
// the top edge it fills it, at a side it takes that half. The Deskbar lists the
// windows open (a click brings one forward, or puts the one in front away), its gem
// opens the Be menu (the frame's scenes, the scene store, Files and
// the terminal where the frame has them, Preferences; a category of scenes is a
// folder row with an arrow whose submenu opens beside the menu, by a tap, the
// pointer resting on it, the arrows or a frame's buttons: cascadeKey, menuKeyOf,
// Ctrl+Escape opens the menu), and the icons under it (a
// double click) the frame's own apps: Frame (Preferences), Scenes (the scene
// list) and those three; a rectangle drawn on the desktop picks the icons it
// touches, and a drag puts what is picked elsewhere, where it stays. F11 or the Be
// menu's "Full screen" gives the panel to the window in front (Escape takes it
// back, and the pointer at the top edge brings the Deskbar). Alt+Tab goes between
// windows, Alt+W closes the one in front. Show window off, a window has no tab,
// only its frame, and its top edge moves it. The gear box on a scene's tab opens its
// settings ("Clock Settings", a window a scene, several open at once); the frame's
// own scenes open in windows of their own over the scene, stay open while another
// window has the focus, and close when they go back by themselves (Save, Cancel, a
// scene picked).
const pad = (n) => String(n).padStart(2, '0')
const on = (value) => value === true || value === 'true'

// The frame's own scenes (the contract's `scenes.settings` and `scenes.switcher`),
// and the command that opens each, which also sends it back.
const SETTINGS = 'system/sceneSettings'
// On a desktop every scene's settings are a scene of their own, this and the
// scene's id (the contract's `scenes.settingsWindow`); the plain id is the frame's
// page, Preferences.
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

// A button: a dark outline, lit along its top and left inside it.
const BUTTON = ['rounded-[4px] border-1 border-[#6c6c6c] bg-[#e8e8e8] active:bg-[#b8b8b8]', 'rounded-[3px] border-t-1 border-l-1 border-white']
const SUNK = ['border-t-1 border-l-1 border-[#989898]', 'border-b-1 border-r-1 border-white']
const THEMES = {
  beos: {
    page: 'bg-[#d8d8d8] text-black',
    bar: 'border-b-1 border-[#989898]',
    button: BUTTON,
    primary: ['rounded-[5px] border-2 border-black bg-[#e8e8e8] active:bg-[#b8b8b8]', 'rounded-[3px] border-t-1 border-l-1 border-white'],
    selected: ['rounded-[4px] border-1 border-[#6c6c6c] bg-[#b8b8b8]', 'rounded-[3px] border-b-1 border-r-1 border-white'],
    field: [SUNK[0], 'bg-white text-black border-b-1 border-r-1 border-white placeholder:text-[#989898]'],
    option: 'active:bg-[#989898]',
    picked: 'bg-[#336698] text-white',
    switch: [...SUNK, 'bg-white'],
    switchOn: [...SUNK, 'bg-[#336698]'],
    knob: ['bg-[#d8d8d8] border-1 border-[#6c6c6c]', 'border-t-1 border-l-1 border-white'],
    knobOn: ['bg-[#d8d8d8] border-1 border-[#6c6c6c]', 'border-t-1 border-l-1 border-white'],
    muted: 'text-[#505050]',
    card: SUNK,
    tile: ['border-1 border-[#6c6c6c] bg-[#e8e8e8] active:bg-[#b8b8b8]', 'border-t-1 border-l-1 border-white'],
    tileLit: ['border-2 border-[#ffcb00] bg-[#e8e8e8]', 'border-t-1 border-l-1 border-white'],
    accent: 'bg-[#ffcb00]',
    keyboard: 'bg-[#d8d8d8] text-black border-t-1 border-[#989898]',
    key: BUTTON,
    keyMod: ['rounded-[4px] border-1 border-[#6c6c6c] bg-[#c8c8c8] active:bg-[#b8b8b8]', 'rounded-[3px] border-t-1 border-l-1 border-white'],
    keyLit: ['rounded-[4px] border-1 border-[#6c6c6c] bg-[#ffcb00]', 'rounded-[3px] border-t-1 border-l-1 border-[#fff0a0]'],
  },
}

// Sizes are pixels of the desktop's own, smaller in proportion under 480, which has
// no room for them. The frame's render scale makes them larger (automatic: 2 on a
// 4K screen or a 10" e-paper), so the desktop grows no larger by itself.
let zoom = 1
let edge = 1 // the bevels' width
const px = (n) => `${Math.round(n * zoom * 10) / 10}px`

function clock(now, twentyFour) {
  const minutes = pad(now.getMinutes())
  if (twentyFour) return `${pad(now.getHours())}:${minutes}`
  return `${now.getHours() % 12 || 12}:${minutes} ${now.getHours() < 12 ? 'AM' : 'PM'}`
}

// The colors of the time. On e-paper the light grey is white, as a dithered grey
// is a field of dots there, and the bevels' shade is black. A window behind has a
// grey tab.
const R5 = {
  desk: 'bg-[#336698]',
  panel: '#d8d8d8',
  pressed: '#b8b8b8',
  light: '#ffffff',
  shade: '#989898',
  line: '#6c6c6c',
  tab: '#ffcb00',
  tabLight: '#fff0a0',
  tabShade: '#c49600',
  idleTab: '#e0e0e0',
  idleShade: '#a0a0a0',
  boxes: ['#fffbe2', '#f0b400'],
  idleBoxes: ['#ffffff', '#c4c4c4'],
  pick: 'hover:bg-[#9a9a9a]',
}
const PAPER = {
  ...R5,
  panel: '#ffffff',
  pressed: '#ffffff',
  shade: '#000000',
  line: '#000000',
  tabShade: '#000000',
  idleTab: '#ffffff',
  idleShade: '#000000',
  idleBoxes: ['#ffffff', '#ffffff'],
  pick: 'hover:bg-black hover:text-white',
}
const MONO = { ...R5, desk: 'bg-[#4a4a4a]', line: '#000000', shade: '#7a7a7a', pick: 'hover:bg-black hover:text-white' }
let c = R5

// A box has one border color, so a bevel is two boxes inside each other: light
// at the top and the left, shade at the bottom and the right. Pressed, they swap.
const Bevel = ({ pressed = false, className = '', inner = '', onClick, children }) => (
  <div
    className={`flex border-t-${edge} border-l-${edge} border-[${pressed ? c.shade : c.light}] ${className}`}
    onClick={onClick}
  >
    <div
      className={`flex flex-1 min-w-0 min-h-0 border-b-${edge} border-r-${edge} border-[${pressed ? c.light : c.shade}] ${
        pressed ? `bg-[${c.pressed}]` : `bg-[${c.panel}] active:bg-[${c.pressed}]`
      } ${inner}`}
    >
      {children}
    </div>
  </div>
)

// The Deskbar's menu: a cut gem.
const Gem = () => (
  <svg viewBox="0 0 24 20" className={`w-[${px(28)}] h-[${px(23)}]`}>
    <path d="M6 1H18L23 7L12 19L1 7Z" fill="#3a78d8" />
    <path d="M8 1H16L18 7H6Z" fill="#b4d8ff" />
    <path d="M6 1H8L6 7H1Z" fill="#78b2f6" />
    <path d="M16 1H18L23 7H18Z" fill="#2c66c4" />
    <path d="M1 7H6L12 19Z" fill="#2858ab" />
    <path d="M6 7H18L12 19Z" fill="#4f92ea" />
    <path d="M18 7H23L12 19Z" fill="#1c4690" />
    <path d="M6 1H18L23 7L12 19L1 7Z" fill="none" stroke="#0f2a5e" strokeWidth="0.9" strokeLinejoin="round" />
    <path d="M19.5 0.5L20.2 2.3L22 3L20.2 3.7L19.5 5.5L18.8 3.7L17 3L18.8 2.3Z" fill="#ffffff" />
  </svg>
)

// The open scene in the Deskbar: a window of its own, yellow tab and all.
const SceneGlyph = () => (
  <svg viewBox="0 0 16 16" className={`w-[${px(16)}] h-[${px(16)}] shrink-0`}>
    <rect x="0.5" y="0.5" width="9" height="4" fill="#ffcb00" stroke="#000000" />
    <rect x="0.5" y="4.5" width="15" height="11" fill="#d8d8d8" stroke="#000000" />
    <rect x="2.5" y="6.5" width="11" height="7" fill="#336698" stroke="#6c6c6c" />
  </svg>
)

const GEAR = 'M7 0.5H9L9.4 2.6L10.9 3.2L12.6 1.9L14.1 3.4L12.8 5.1L13.4 6.6L15.5 7V9L13.4 9.4L12.8 10.9L14.1 12.6L12.6 14.1L10.9 12.8L9.4 13.4L9 15.5H7L6.6 13.4L5.1 12.8L3.4 14.1L1.9 12.6L3.2 10.9L2.6 9.4L0.5 9V7L2.6 6.6L3.2 5.1L1.9 3.4L3.4 1.9L5.1 3.2L6.6 2.6ZM10.5 8A2.5 2.5 0 1 0 5.5 8A2.5 2.5 0 1 0 10.5 8Z'

const SettingsGlyph = () => (
  <svg viewBox="0 0 16 16" className={`w-[${px(16)}] h-[${px(16)}] shrink-0`}>
    <path d={GEAR} fill="#9a9a9a" stroke="#000000" strokeWidth="0.8" strokeLinejoin="round" />
  </svg>
)

// A category in the Be menu: a folder, as Tracker's.
const FolderGlyph = () => (
  <svg viewBox="0 0 16 16" className={`w-[${px(16)}] h-[${px(16)}] shrink-0`}>
    <path d="M1 4.5H6L7.5 3H12.5V5H15V13.5H1Z" fill="#f6d36a" stroke="#3a2a08" strokeWidth="0.9" strokeLinejoin="round" />
    <path d="M1 6.5H15" stroke="#d9a22a" strokeWidth="1" />
  </svg>
)

// The terminal: a prompt on a black screen.
const TerminalGlyph = ({ size = 16 }) => (
  <svg viewBox="0 0 16 16" className={`w-[${px(size)}] h-[${px(size)}] shrink-0`}>
    <rect x="0.5" y="1.5" width="15" height="13" fill="#000000" stroke="#6c6c6c" />
    <path fill="none" stroke="#30e060" strokeWidth="1.4" d="M3 5L6 8L3 11M7.5 11.5H12" />
  </svg>
)

// The scene store: a shopping bag.
const StoreGlyph = ({ size = 16 }) => (
  <svg viewBox="0 0 24 24" className={`w-[${px(size)}] h-[${px(size)}] shrink-0`}>
    <path d={BAG} fill="#ffcb00" stroke="#000000" strokeWidth="1.3" strokeLinejoin="round" />
  </svg>
)

// Files: a picture.
const PictureGlyph = ({ size = 16 }) => (
  <svg viewBox="0 0 16 16" className={`w-[${px(size)}] h-[${px(size)}] shrink-0`}>
    <rect x="0.5" y="2.5" width="15" height="11" fill="#87ceeb" stroke="#000000" />
    <path fill="#2e8b57" d="M1 13L6 7L9.5 10.5L11.5 8.5L15 13Z" />
    <circle cx="11.5" cy="5.5" r="1.4" fill="#ffd700" />
  </svg>
)

// A window's glyph: a built-in scene's gear, this desktop's own for the
// frame's own apps (the store's bag, Files' picture, the terminal's prompt) even
// when they have an icon of their own, a scene's own icon (ownIcon), else a
// window.
let storeId = null
let filesId = null
let terminalId = null
let frameScenes = []
function glyphOf(id) {
  if (isSystem(id)) return <SettingsGlyph />
  if (id === storeId) return <StoreGlyph />
  if (id === filesId) return <PictureGlyph />
  if (id === terminalId) return <TerminalGlyph />
  return ownIcon(frameScenes.find((scene) => scene.id === id), px(16)) || <SceneGlyph />
}

// Four bars for the Wi-Fi signal and the battery, nothing on a frame that cannot tell.
function Signal({ rssi }) {
  if (rssi === null) {
    // On no network: the bars grey, a cross over them.
    return (
      <svg viewBox="0 0 15 12" className={`w-[${px(15)}] h-[${px(12)}]`}>
        {[4, 6, 9, 12].map((height, i) => (
          <rect x={i * 4} y={12 - height} width={3} height={height} fill={c.shade} />
        ))}
        <path d="M0.8 0.8L5.2 5.2M5.2 0.8L0.8 5.2" fill="none" stroke="#c00000" strokeWidth={1.6} />
      </svg>
    )
  }
  if (typeof rssi !== 'number') return null
  const level = rssi >= -55 ? 4 : rssi >= -65 ? 3 : rssi >= -75 ? 2 : 1
  return (
    <div className={`flex items-end gap-[${px(1)}] h-[${px(12)}]`}>
      {[4, 6, 9, 12].map((height, i) => (
        <div className={`w-[${px(3)}] h-[${px(height)}] ${i < level ? 'bg-black' : `bg-[${c.shade}]`}`} />
      ))}
    </div>
  )
}

function Battery({ percent }) {
  if (typeof percent !== 'number') return null
  return (
    <svg viewBox="0 0 10 16" className={`w-[${px(8)}] h-[${px(13)}]`}>
      <rect x="3" y="0" width="4" height="2" fill="#000000" />
      <rect x="0.5" y="1.5" width="9" height="14" fill="#ffffff" stroke="#000000" />
      <rect x="2" y={3 + (11 * (100 - Math.min(100, percent))) / 100} width="6" height={(11 * Math.min(100, percent)) / 100} fill={percent > 15 ? '#30b030' : '#d02020'} />
    </svg>
  )
}

// A running scene in the Deskbar.
const Team = ({ pressed, dim, label, onClick, className = '', children }) => (
  <Bevel pressed={pressed} className={className} inner={`items-center gap-[${px(6)}] px-[${px(6)}] h-[${px(24)}]`} onClick={onClick}>
    {children}
    <span className={`truncate min-w-0 ${dim ? `text-[${c.shade}]` : ''}`}>{label}</span>
  </Bevel>
)

// The tray: sunk into the Deskbar, with the signal, the battery and the clock.
const Tray = ({ app, now, className = '', onClick }) => (
  <Bevel className={className} inner={`items-center p-[${px(3)}]`} onClick={onClick}>
    <div className={`flex flex-1 border-t-${edge} border-l-${edge} border-[${c.shade}]`}>
      <div className={`flex flex-1 items-center gap-[${px(5)}] h-[${px(18)}] px-[${px(5)}] border-b-${edge} border-r-${edge} border-[${c.light}]`}>
        <Signal rssi={app.frame.wifiRssi} />
        <Battery percent={app.frame.batteryPercent} />
        <div className="flex-1" />
        <span className="whitespace-nowrap">{clock(now, on(app.state.twentyFourHour))}</span>
      </div>
    </div>
  </Bevel>
)

// The tab's boxes, raised a little from the yellow (from the grey on a window
// behind). Each look has its own gradient: one id is one gradient in the picture.
const BoxGradient = ({ active }) => (
  <linearGradient id={active ? 'beBoxOn' : 'beBoxOff'} gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="13" y2="13">
    <stop offset="0" stopColor={(active ? c.boxes : c.idleBoxes)[0]} />
    <stop offset="1" stopColor={(active ? c.boxes : c.idleBoxes)[1]} />
  </linearGradient>
)
const boxFill = (active) => (active ? 'url(#beBoxOn)' : 'url(#beBoxOff)')
const boxLine = (active) => (active ? c.tabShade : c.idleShade)

const CloseBox = ({ active = true, onClick }) => (
  <div className={`flex p-[${px(2)}]`} onClick={onClick}>
    <svg viewBox="0 0 13 13" className={`w-[${px(13)}] h-[${px(13)}]`}>
      <BoxGradient active={active} />
      <rect x="0.5" y="0.5" width="12" height="12" fill={boxFill(active)} stroke={boxLine(active)} />
      <path d="M1.5 11V1.5H11" fill="none" stroke="#ffffff" />
    </svg>
  </div>
)

const ZoomBox = ({ active = true, onClick }) => (
  <div className={`flex p-[${px(2)}]`} onClick={onClick}>
    <svg viewBox="0 0 13 13" className={`w-[${px(13)}] h-[${px(13)}]`}>
      <BoxGradient active={active} />
      <rect x="3.5" y="3.5" width="9" height="9" fill={boxFill(active)} stroke={boxLine(active)} />
      <rect x="0.5" y="0.5" width="7" height="7" fill={boxFill(active)} stroke={boxLine(active)} />
      <path d="M1.5 6V1.5H6" fill="none" stroke="#ffffff" />
    </svg>
  </div>
)

// The scene's settings, a box like the others with a gear in it.
const GearBox = ({ active = true, onClick }) => (
  <div className={`flex p-[${px(2)}]`} onClick={onClick}>
    <svg viewBox="0 0 13 13" className={`w-[${px(13)}] h-[${px(13)}]`}>
      <BoxGradient active={active} />
      <rect x="0.5" y="0.5" width="12" height="12" fill={boxFill(active)} stroke={boxLine(active)} />
      <path d={GEAR} fill="#7a7a7a" stroke="#000000" strokeWidth="0.9" transform="translate(2 2) scale(0.5625)" />
    </svg>
  </div>
)

// The frame: grey, lit at the top left and shaded at the bottom right, around the
// scene. `frame` are its own handlers (a press on it sizes the window).
const Frame = ({ frame = {}, className = '', children }) => (
  <div className={`flex flex-col flex-1 min-h-0 border-[${edge}px] border-[${c.line}] ${className}`} {...frame}>
    <div className={`flex flex-col flex-1 min-h-0 border-t-${edge} border-l-${edge} border-[${c.light}]`}>
      <div className={`flex flex-col flex-1 min-h-0 p-[${px(3)}] border-b-${edge} border-r-${edge} border-[${c.shade}] bg-[${c.panel}]`}>
        <div className={`flex flex-col flex-1 min-h-0 border-t-${edge} border-l-${edge} border-[${c.shade}]`}>
          <div className={`flex flex-col flex-1 min-h-0 border-b-${edge} border-r-${edge} border-[${c.light}]`}>{children}</div>
        </div>
      </div>
    </div>
  </div>
)

// The tab: as wide as its title, on the top left of the frame, yellow on the window
// in front. `drag` are its own handlers (a press on it moves the window).
const Tab = ({ title, active = true, onClose, onSettings, onZoom, drag = {} }) => (
  <div className={`flex self-start max-w-full border-t-${edge} border-l-${edge} border-r-${edge} border-[${c.line}]`}>
    <div className={`flex flex-1 min-w-0 border-t-${edge} border-l-${edge} border-[${active ? c.tabLight : c.light}]`}>
      <div
        className={`flex flex-1 min-w-0 items-center h-[${px(22)}] gap-[${px(4)}] pl-[${px(2)}] pr-[${px(2)}] border-r-${edge} border-[${
          active ? c.tabShade : c.idleShade
        }] bg-[${active ? c.tab : c.idleTab}]`}
        {...drag}
      >
        <CloseBox active={active} onClick={onClose} />
        <span className={`font-bold truncate min-w-0 px-[${px(4)}]`}>{title}</span>
        {onSettings ? <GearBox active={active} onClick={onSettings} /> : null}
        <ZoomBox active={active} onClick={onZoom} />
      </div>
    </div>
  </div>
)

// The window of a frame that wraps one scene: the tab, then the frame.
const Window = ({ title, onClose, onZoom, onHide, children }) => (
  <div className="flex flex-col flex-1 min-w-0 min-h-0">
    <Tab title={title} onClose={onClose} onZoom={onZoom} drag={{ onDoubleClick: onHide }} />
    <Frame>{children}</Frame>
  </div>
)

// Tracker's icons, drawn from above and to the side as they were.
const DiskIcon = () => (
  <svg viewBox="2 4 28 24" className={`w-[${px(42)}] h-[${px(36)}]`}>
    <path d="M3 13L16 7L29 13L16 19Z" fill="#ececec" />
    <path d="M3 13L16 19V26L3 20Z" fill="#b4b4b4" />
    <path d="M16 19L29 13V20L16 26Z" fill="#8c8c8c" />
    <path d="M5.5 18.2L13.5 22" stroke="#5a5a5a" strokeWidth="1.2" />
    <path d="M21 19.2L25 17.3" stroke="#2ee05a" strokeWidth="1.6" />
    <path d="M3 13L16 7L29 13V20L16 26L3 20ZM3 13L16 19L29 13M16 19V26" fill="none" stroke="#202020" strokeWidth="0.9" strokeLinejoin="round" />
  </svg>
)

const FolderIcon = ({ children }) => (
  <svg viewBox="2 4 28 24" className={`w-[${px(42)}] h-[${px(36)}]`}>
    <path d="M3 15L9 12L12 13.4L17 11L29 17L15 24Z" fill="#f6d36a" />
    <path d="M3 15L15 24V27L3 18Z" fill="#d9a22a" />
    <path d="M15 24L29 17V20L15 27Z" fill="#b8841a" />
    <path d="M3 15L9 12L12 13.4L17 11L29 17V20L15 27L3 18ZM3 15L15 24L29 17M15 24V27" fill="none" stroke="#3a2a08" strokeWidth="0.9" strokeLinejoin="round" />
    {children}
  </svg>
)

// A picture on a folder: Files'.
const Picture = () => (
  <g>
    <path d="M10 13.5L20 9V15L10 19.5Z" fill="#87ceeb" stroke="#202020" strokeWidth="0.8" />
    <path d="M10.5 18.8L14 15.2L16.5 16.6L19.5 13.8V14.8L10.5 18.8Z" fill="#2e8b57" />
  </g>
)

// `press`: the handlers of an icon on the desktop (iconPointer), in place of
// `onClick` and `onDoubleClick`.
const DesktopIcon = ({ label, picked = false, className = '', onClick, onDoubleClick, press, children }) => (
  <div
    className={`flex flex-col items-center gap-[${px(2)}] w-[${px(88)}] py-[${px(4)}] active:bg-black/25 ${className}`}
    {...(press || { onClick, onDoubleClick })}
  >
    {children}
    <span
      className={`max-w-[${px(86)}] truncate text-[${px(13)}] whitespace-nowrap px-[${px(2)}] ${picked ? 'bg-white text-black' : 'text-white'}`}
    >
      {label}
    </span>
  </div>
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
// brought forward itself; `gone`, the scene whose window was just closed; `picked`,
// the desktop icons picked; `band` and `iconDrag`, a rectangle being drawn around
// icons and icons being dragged; `menu`, the Be menu open; `full`, `peek` and
// `drag`, a move or a size in progress. Kept on disk, in a field: `iconSpots`,
// where the icons are.

const winsOf = (app) => (Array.isArray(app.state.wins) ? app.state.wins : [])
const topZ = (wins) => wins.reduce((z, w) => Math.max(z, w.z || 0), 0)

// What a window takes around its scene: the tab over the frame, and the frame's
// three bevels and its grey.
const chromeW = () => 6 * edge + 2 * Math.round(3 * zoom)
const chromeH = () => 8 * edge + 2 * Math.round(3 * zoom) + Math.round(22 * zoom)

function clamp(win, deskW, deskH) {
  const minW = Math.min(deskW, Math.round(160 * zoom))
  const minH = Math.min(deskH, Math.round(100 * zoom))
  win.w = Math.round(Math.max(minW, Math.min(win.w, deskW)))
  win.h = Math.round(Math.max(minH, Math.min(win.h, deskH)))
  // A tab stays where the pointer can get at it.
  const grip = Math.round(48 * zoom)
  win.x = Math.round(Math.max(grip - win.w, Math.min(win.x, deskW - grip)))
  win.y = Math.round(Math.max(0, Math.min(win.y, deskH - Math.round(24 * zoom))))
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

// A new window's box: `area` is where it should fit (the desktop beside the
// Deskbar), `desk` where it may go, `clear` what it keeps clear of where it can
// (Tracker's icons).
function placed(app, id, wins, area, desk, clear) {
  const win = { id, z: topZ(wins) + 1 }
  // Where it was when it closed, if it was open before.
  const kept = boxesOf(app)[id]
  if (kept) return clamp({ ...kept, ...win }, desk.w, desk.h)
  // Otherwise its scene's size, its tab and frame around it, all of it beside
  // the Deskbar and as little of it as can be over the windows open and the
  // icons (freeSpot).
  const size = ownSize(app, id)
  const shown = wins.filter((other) => !other.min)
  // A scene's own size that does not fit is made smaller, its shape kept, once
  // another window is open: the first one still fills the desktop, below.
  const room = size.own ? Math.min((area.w - (chromeW())) / size.w, (area.h - (chromeH())) / size.h) : 1
  const shrink = room >= 1 || !shown.length ? 1 : 0.85 * room
  const w = Math.round(size.w * shrink) + chromeW()
  const h = Math.round(size.h * shrink) + chromeH()
  // Where it does not fit, the first window fills the desktop, which is what the
  // frame looked like before anything else was opened, and the next ones take
  // most of it.
  const fits = w <= area.w && h <= area.h
  const box = fits ? { w, h } : { w: Math.round(area.w * 0.62), h: Math.round(area.h * 0.62) }
  const boxes = shown.map((other) => boxOf(other, area))
  const at = freeSpot(box.w, box.h, { x: 0, y: 0, w: area.w, h: area.h }, boxes, clear, Math.round(24 * zoom), Math.round(8 * zoom))
  return clamp({ ...win, ...at, ...box, max: !fits && !shown.length }, desk.w, desk.h)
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
function opened(app, names, titleOf, area, desk, width, height, clear) {
  const wins = []
  for (const id of Array.isArray(app.state.openScenes) ? app.state.openScenes : []) {
    if (typeof id !== 'string' || wins.some((w) => w.id === id) || !(names[id] || isSystem(id))) continue
    const there = carriedPlace(app, id, desk, width, height)
    const win = there ? clamp({ ...there, id, z: topZ(wins) + 1 }, desk.w, desk.h) : placed(app, id, wins, area, desk, clear)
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

// Where a window is drawn: its own box, the whole of `area`, or a half of it.
function boxOf(win, area) {
  const half = Math.round(area.w / 2)
  if (win.max) return { x: 0, y: 0, w: area.w, h: area.h }
  if (win.snap === 'l') return { x: 0, y: 0, w: half, h: area.h }
  if (win.snap === 'r') return { x: half, y: 0, w: area.w - half, h: area.h }
  return { x: win.x, y: win.y, w: win.w, h: win.h }
}

// What a press, a key or the Be menu does to the windows. Each one reads the state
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
    frameos.setState('menu', false)
    update(id, () => ({ min: false }))
    if (id !== current) go(id)
  }
  const open = (id) => {
    frameos.setState('menu', false)
    if (winsOf(app).some((w) => w.id === id)) return focus(id)
    if (id !== current) go(id)
    else if (app.state.gone === id) frameos.setState('gone', null)
  }
  // Read when a handler runs, not when it was drawn: a press before it may have
  // brought another window forward.
  const showing = () => app.frame.sceneId
  const windowOf = (id) => winsOf(app).find((w) => w.id === id)
  // A built-in scene opens over a scene. Over another built-in one, that one stays
  // open in its window, and the scene window on top comes forward to open it over;
  // with none, the built-in one goes back where it came from, its window closed.
  // Either way the focus is this layout's doing (`asked`): one left open keeps its
  // window.
  const overAScene = () => {
    const now = showing()
    if (!isSystem(now)) return
    const top = winsOf(app)
      .filter((w) => !isSystem(w.id) && !w.min)
      .sort((a, b) => (b.z || 0) - (a.z || 0))[0]
    if (top) return go(top.id)
    // None: it goes back, done, and its window with it.
    frameos.setState('wins', winsOf(app).filter((w) => w.id !== now))
    frameos.dispatch(commandOf(now))
  }
  // A scene's settings, from the gear box on its tab: a window of their own,
  // opened over the scene's window brought forward first; open already, that
  // window comes forward as it was left.
  const sceneSettings = (id) => {
    frameos.setState('menu', false)
    if (windowOf(settingsOf(id))) return focus(settingsOf(id))
    if (id !== showing()) go(id)
    frameos.dispatch('sceneSettings', {})
    frameos.setState('asked', settingsOf(id))
  }
  // A built-in scene of the frame's, one window each: Preferences (the frame's
  // page: the Be menu, the tray, the disk icon), and Scenes. Open
  // already, it comes forward as it was left.
  const builtIn = (id, command, payload) => () => {
    frameos.setState('menu', false)
    if (windowOf(id)) return focus(id)
    overAScene()
    frameos.dispatch(command, payload)
    frameos.setState('asked', id)
  }
  const controlPanel = builtIn(SETTINGS, 'sceneSettings', { page: 'frame' })
  const sceneList = builtIn(SWITCHER, 'sceneSwitcher', {})
  // The window in front went away: the next one down takes the focus.
  const nextAfter = (id, skip = [id]) =>
    winsOf(app)
      .filter((w) => !skip.includes(w.id) && !w.min)
      .sort((a, b) => (b.z || 0) - (a.z || 0))[0]
  const minimize = (id) => {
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
  const toggleMax = (id) => update(id, (w) => ({ max: !w.max, snap: null }))
  const toggleFull = () => {
    frameos.setState('menu', false)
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
  return { update, focus, open, sceneSettings, controlPanel, sceneList, minimize, close, toggleMax, toggleFull, cycle }
}

// What a built-in scene's window is called before it has shown its page here.
const titleOf = (id, names) => {
  const scene = settingsFor(id)
  if (scene) return `${names[scene] || scene} Settings`
  return id === SWITCHER ? 'Scenes' : 'Preferences'
}

// What a built-in scene's window is called, by the page it shows.
function systemTitle(app, names) {
  const scene = settingsFor(app.frame.sceneId)
  if (scene) return `${names[scene] || app.state.openedOver || scene} Settings`
  if (app.frame.sceneId === SWITCHER) return 'Scenes'
  const page = app.frame.sceneName
  if (page === 'Frame settings') return 'Preferences'
  if (page === 'Layout settings') return 'Appearance'
  return app.state.openedOver ? `${app.state.openedOver} Settings` : 'Settings'
}

// ------------------------------------------------------------ the desktop's icons
//
// The icons stand on a grid: `cells` are the places an icon can go, each {key,
// x, y} (its box's corner on the desktop), in the order icons fill them. An icon
// dragged stays where it was let go: from the first drag on, the layout keeps
// every icon's cell by its id in `iconSpots`, a field kept on disk. An icon keeps
// its cell while the grid has it and no icon before it took it; the others take
// the first free cells in order, so a desktop no icon was ever dragged on has
// its columns as it always had, and an icon new to it (the store installed)
// takes a cell no other has. Every desktop with icons has these same functions
// (docs/scene-layouts.md "Windows", its "Icons").
function arranged(ids, spots, cells) {
  const at = {}
  const taken = {}
  const byKey = {}
  for (const cell of cells) byKey[cell.key] = cell
  for (const id of ids) {
    const cell = byKey[spots[id]]
    if (cell && !taken[cell.key]) {
      at[id] = cell
      taken[cell.key] = true
    }
  }
  let next = 0
  for (const id of ids) {
    if (at[id]) continue
    while (next < cells.length - 1 && taken[cells[next].key]) next++
    at[id] = cells[next]
    taken[cells[next].key] = true
  }
  return at
}

// The icons' cells kept (`iconSpots`: a field on disk comes back as its text).
function spotsOf(app) {
  let spots = app.state.iconSpots
  if (typeof spots === 'string') {
    try {
      spots = JSON.parse(spots)
    } catch (e) {
      spots = null
    }
  }
  return spots && typeof spots === 'object' && !Array.isArray(spots) ? spots : {}
}

// The icons picked (`picked`, their ids; before 2026.11.28 one id, or null).
function pickedOf(app) {
  const picked = app.state.picked
  return Array.isArray(picked) ? picked : typeof picked === 'string' ? [picked] : []
}

// The icons a rectangle drawn on the desktop touches (`band`, from x0, y0 to
// x1, y1 either way round), each icon's box `w` by `h` from its cell's corner.
function banded(band, at, w, h) {
  const left = Math.min(band.x0, band.x1)
  const top = Math.min(band.y0, band.y1)
  const right = Math.max(band.x0, band.x1)
  const bottom = Math.max(band.y0, band.y1)
  return Object.keys(at).filter((id) => {
    const cell = at[id]
    return cell.x < right && cell.x + w > left && cell.y < bottom && cell.y + h > top
  })
}

// Where icons dragged `dx`, `dy` go (`moving`, the one held first): each to the
// free cell nearest where it was let go, the others staying where they are.
// What comes back is every icon's cell, the new `iconSpots`.
function dropped(at, moving, dx, dy, cells) {
  const spots = {}
  const taken = {}
  for (const id of Object.keys(at)) {
    spots[id] = at[id].key
    if (!moving.includes(id)) taken[at[id].key] = true
  }
  for (const id of moving) {
    const from = at[id]
    if (!from) continue
    let best = from
    let far = Infinity
    for (const cell of cells) {
      if (taken[cell.key]) continue
      const ax = cell.x - from.x - dx
      const ay = cell.y - from.y - dy
      if (ax * ax + ay * ay < far) {
        far = ax * ax + ay * ay
        best = cell
      }
    }
    taken[best.key] = true
    spots[id] = best.key
  }
  return spots
}

// What a new window keeps clear of: each column of icons, from its top icon to
// its bottom one (the icons' boxes `w` by `h`).
function iconColumns(at, w, h) {
  const columns = {}
  for (const id of Object.keys(at)) {
    const cell = at[id]
    const box = columns[cell.x]
    if (!box) {
      columns[cell.x] = { x: cell.x, y: cell.y, w, h }
      continue
    }
    const bottom = Math.max(box.y + box.h, cell.y + h)
    box.y = Math.min(box.y, cell.y)
    box.h = bottom - box.y
  }
  return Object.keys(columns).map((x) => columns[x])
}

// What the pointer does on the desktop and its icons (`at`, `w`, `h` and `cells`
// as above; `slop`, how far a press goes before it drags an icon). On bare
// desktop (`desk`) a press that moves draws a rectangle (`band`, drawn by Band)
// and picks every icon it touches, those picked before kept with Ctrl or Shift,
// and a click there picks none. A press on an icon (`icon(id, go)`) picks it,
// with Ctrl or Shift one more (or one less), and dragged it moves every icon
// picked (`iconDrag`, its `dx`, `dy`), each let go into the free cell nearest
// (dropped). A click on one picks it alone, a double click opens it (`go`). A
// press lost without its release (a `pointerCancel`) lets go: the rectangle
// goes, and icons being dragged stay where they were. A move with nothing held
// asks for no render: a mouse passing over draws nothing, unless a rectangle or
// a drag is still going, whose release never came. Nor does a press on a slow
// panel (e-paper): its click or its first move draws what it did, one refresh
// and not two.
function iconPointer(app, at, w, h, cells, slop) {
  const scale = app.frame.scale || 1
  const more = (e) => e.ctrl === true || e.shift === true || e.meta === true
  const pressed = app.frame.fast === false ? false : undefined
  const desk = {
    onPointerDown: (e) => {
      if (e.button > 0) return false
      const keep = more(e) ? pickedOf(app) : []
      frameos.setState('band', { x0: e.localX, y0: e.localY, x1: e.localX, y1: e.localY, keep })
      frameos.setState('picked', keep)
      return pressed
    },
    onPointerMove: (e) => {
      const band = app.state.band
      if (!e.buttons) {
        // A runtime before 2026.11.17 hands no element a lost press: it ends
        // at the next move over the desktop.
        if (!band && !app.state.iconDrag) return false
        frameos.setState('band', null)
        frameos.setState('iconDrag', null)
        return
      }
      if (!band) return false
      const next = { ...band, x1: e.localX, y1: e.localY }
      const keep = Array.isArray(band.keep) ? band.keep : []
      frameos.setState('band', next)
      frameos.setState('picked', keep.concat(banded(next, at, w, h).filter((id) => !keep.includes(id))))
    },
    onPointerUp: () => {
      const band = app.state.band
      if (!band) return false
      frameos.setState('band', null)
      // One that never moved was never drawn.
      if (band.x1 === band.x0 && band.y1 === band.y0) return false
    },
    onClick: (e) => {
      if (!more(e)) frameos.setState('picked', [])
    },
  }
  const icon = (id, go) => ({
    onPointerDown: (e) => {
      if (e.button > 0) return false
      const picked = pickedOf(app)
      const next = !more(e)
        ? picked.includes(id)
          ? picked
          : [id]
        : picked.includes(id)
          ? picked.filter((other) => other !== id)
          : picked.concat([id])
      frameos.setState('picked', next)
      frameos.setState('iconDrag', next.includes(id) ? { id, x: e.x, y: e.y, dx: 0, dy: 0, on: false } : null)
      return pressed
    },
    onPointerMove: (e) => {
      const drag = app.state.iconDrag
      if (!drag || drag.id !== id || !e.buttons) return false
      const dx = (e.x - drag.x) / scale
      const dy = (e.y - drag.y) / scale
      if (!drag.on && Math.abs(dx) + Math.abs(dy) < slop) return false
      frameos.setState('iconDrag', { ...drag, dx, dy, on: true })
    },
    onPointerUp: (e) => {
      const drag = app.state.iconDrag
      if (!drag) return false
      frameos.setState('iconDrag', null)
      if (!drag.on) return false
      // A press lost on the way (pointerCancel): they stay where they were.
      if (e.type !== 'pointerUp') return
      const moving = [id].concat(pickedOf(app).filter((other) => other !== id))
      frameos.setState('iconSpots', dropped(at, moving, drag.dx, drag.dy, cells))
    },
    onClick: (e) => {
      if (!more(e)) frameos.setState('picked', [id])
    },
    onDoubleClick: () => {
      frameos.setState('picked', [])
      go()
    },
  })
  // How far an icon is drawn from its cell: the icons picked follow a drag.
  const drag = app.state.iconDrag
  const picked = pickedOf(app)
  const offset = (id) => (drag && drag.on && picked.includes(id) ? { x: Math.round(drag.dx), y: Math.round(drag.dy) } : { x: 0, y: 0 })
  return { desk, icon, picked, offset }
}

// The rectangle a drag on bare desktop draws: a dotted line, black on white,
// over the icons and under the windows, as a desktop draws it.
function Band({ band }) {
  if (!band || typeof band.x0 !== 'number') return null
  const x = Math.round(Math.min(band.x0, band.x1))
  const y = Math.round(Math.min(band.y0, band.y1))
  const w = Math.round(Math.abs(band.x1 - band.x0))
  const h = Math.round(Math.abs(band.y1 - band.y0))
  if (w < 2 || h < 2) return null
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className={`absolute left-[${x}px] top-[${y}px] w-[${w}px] h-[${h}px]`}>
      <rect x="0.5" y="0.5" width={w - 1} height={h - 1} fill="none" stroke="#ffffff" />
      <rect x="0.5" y="0.5" width={w - 1} height={h - 1} fill="none" stroke="#000000" strokeDasharray="2 2" />
    </svg>
  )
}

function desktop(app, now, width, height, corner) {
  const scale = app.frame.scale || 1
  const builtIn = app.frame.systemScene === true
  const current = app.frame.sceneId
  const names = {}
  for (const scene of app.frame.scenes) names[scene.id] = scene.name || scene.id
  if (!builtIn && current && !names[current]) names[current] = app.frame.sceneName || current
  const store = storeOf(app)
  const files = filesOf(app)
  const terminal = terminalOf(app)
  storeId = store ? store.id : null
  filesId = files ? files.id : null
  terminalId = terminal ? terminal.id : null
  frameScenes = app.frame.scenes
  const frameApps = [store, files, terminal].filter(Boolean)
  const programs = app.frame.scenes.filter((scene) => !isFrameApp(scene))
  // The Deskbar stands in the top right corner, over the desktop, and a window
  // filling the desktop leaves its column; on a narrow panel it runs along the top
  // and the desktop is under it.
  const barW = Math.round(156 * zoom)
  const barH = corner ? 0 : Math.round(28 * zoom) + 3 * edge
  const desk = { x: 0, y: barH, w: width, h: Math.max(1, height - barH) }
  const area = { w: corner ? Math.max(1, width - barW) : desk.w, h: desk.h }
  // Tracker's icons (icons()) go under the Deskbar and, as it grows a row a
  // window, on in columns to its left, or where each was dragged to on that grid
  // (arranged): `under` cells in the Deskbar's column from its foot (`top`), then
  // columns of cells leftwards from it. A new window keeps clear of where they go
  // there, every one out from under it, where it can: placed when the Deskbar was
  // short, it would cover them once it is long.
  const margin = Math.round(14 * zoom)
  const slot = Math.round(66 * zoom)
  const iconW = Math.round(88 * zoom)
  const perColumn = Math.max(1, Math.floor((desk.h - margin) / slot))
  const iconIds = [SETTINGS, SWITCHER, ...frameApps.map((scene) => scene.id)]
  const showIcons = corner && on(app.state.showIcons)
  const cellsUnder = (under, top) => {
    const cells = []
    for (let r = 0; r < under; r++) cells.push({ key: `0:${r}`, x: Math.round(width - barW + (barW - iconW) / 2), y: top + r * slot })
    const columns = Math.max(Math.floor((width - barW) / (iconW + 4 * zoom)), Math.ceil(iconIds.length / perColumn))
    for (let c = 1; c <= columns; c++)
      for (let r = 0; r < perColumn; r++)
        cells.push({ key: `${c}:${r}`, x: Math.round(width - barW - c * (iconW + 4 * zoom)), y: margin + r * slot })
    return cells
  }
  const clear = showIcons ? iconColumns(arranged(iconIds, spotsOf(app), cellsUnder(0, 0)), iconW, slot) : []

  // Whatever brought a scene forward (a window, the Deskbar, the Be menu, an icon,
  // a button, the API), its window is open and on top, and the one it took the
  // focus from is next below it. A built-in scene's window is named by what it
  // shows while it has the focus, and closes once it has gone back by itself: the
  // focus left it for a scene, and not because this layout moved it. One that
  // opened another (the gear in a scene's settings opening Preferences) did not
  // go back, and stays open.
  // A layout just chosen in another desktop's place has no windows of its own yet:
  // it opens what that one had open.
  const fresh = !Array.isArray(app.state.wins)
  const saved = refit(app, fresh ? opened(app, names, titleOf, area, desk, width, height, clear) : winsOf(app), fresh, desk.w, desk.h)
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
      win = placed(app, current, wins, area, desk, clear)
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
  keepPlaces(app, wins, desk, width, height)
  for (const win of wins) if (isSystem(win.id)) names[win.id] = win.title || titleOf(win.id, names)

  const focused = wins.find((w) => w.id === current && !w.min)
  const full = !!focused && on(app.state.full)
  const menu = on(app.state.menu)
  // How far down the Deskbar reaches with `n` windows: the gem, the tray and a
  // row a window, the panel's height at most (its windows scroll).
  const reach = (n) => (corner ? Math.min(height, Math.round(56 * zoom) + 7 * edge + n * (Math.round(24 * zoom) + 2 * edge)) : barH)
  const deskbarH = reach(wins.length)
  const iconTop = deskbarH + margin
  const cells = cellsUnder(Math.max(0, Math.floor((desk.h - iconTop) / slot)), iconTop)
  const iconAt = arranged(iconIds, spotsOf(app), cells)
  const point = iconPointer(app, iconAt, iconW, slot, cells, Math.round(8 * zoom))
  const { update, focus, open, sceneSettings, controlPanel, sceneList, minimize, close, toggleMax, toggleFull } =
    actions(app)

  // A press on a tab moves the window, one on its frame sizes it from that edge;
  // the moves that follow are captured by what was pressed. Let go at the top of
  // the desktop, a moved window fills it, at the left or right edge it takes that
  // half; dragged away again, it has its own size back.
  const startDrag = (drawn, mode) => (e) => {
    if (app.state.picked) frameos.setState('picked', null)
    // As it is now, not as it was drawn: a size may have come since.
    const win = winsOf(app).find((w) => w.id === drawn.id) || drawn
    const box = boxOf(win, area)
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
      const y = e.y / scale - desk.y
      const at = y <= 2 ? 'max' : x <= 2 ? 'l' : x >= desk.w - 3 ? 'r' : null
      if (drag.docked) {
        // A press that does not move leaves it be.
        if (Math.abs(dx) + Math.abs(dy) < 8 * zoom) return
        // Its own size, with the pointer as far across the tab as it was.
        const across = Math.min(1, (drag.x / scale - drag.from.x) / drag.own.w)
        const from = { x: drag.x / scale - across * drag.own.w, y: drag.from.y, w: drag.own.w, h: drag.own.h }
        dragging.value = { ...drag, at, docked: false, from }
        update(drag.id, () => ({ ...clamp({ ...from, x: from.x + dx, y: from.y + dy }, desk.w, desk.h), max: false, snap: null }))
        return
      }
      // Into a side or out of it: its outline is drawn (Live), and the window
      // follows at the next move.
      if (at !== drag.at) return void (dragging.value = { ...drag, at })
      // The window's own signal: it alone draws again (Placed).
      const f = drag.from
      liveOf(drag.id).value = { drag: drag.t, box: clamp({ ...f, x: f.x + dx, y: f.y + dy }, desk.w, desk.h) }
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
      return clamp(box, desk.w, desk.h)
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
  const corner14 = 14 * zoom
  // "Show window" off, a window has no tab, only its frame: its top edge, where
  // the tab was, moves it (a double click there puts it away), its other edges and
  // its corners size it, and the Deskbar brings it forward and puts it away.
  const tabs = app.state.showWindow !== false && app.state.showWindow !== 'false'
  const edgeOf = (e) => {
    const x = e.localX < corner14 ? 'l' : e.localX > e.width - corner14 ? 'r' : ''
    const y = e.localY < corner14 ? 't' : e.localY > e.height - corner14 ? 'b' : ''
    if (!tabs && y === 't' && !x) return 'move'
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
    ...(tabs ? {} : { onDoubleClick: (e) => (edgeOf(e) === 'move' ? minimize(win.id) : false) }),
  })
  // A double click on the tab puts the window away, as it did.
  const moving = (win) => ({
    onPointerDown: startDrag(win, 'move'),
    onPointerMove: dragTo,
    onPointerUp: endDrag,
    onDoubleClick: () => minimize(win.id),
  })

  // Only the tab and the frame take the pointer: beside the tab, a press goes to
  // what is behind it.
  const windowOf = (win) => {
    const active = win.id === current
    const box = boxOf(win, area)
    return (
      <Placed id={win.id} box={box} className=" flex flex-col">
        {tabs ? (
          <Tab
            title={names[win.id]}
            active={active}
            onClose={() => close(win.id)}
            onSettings={isSystem(win.id) ? undefined : () => sceneSettings(win.id)}
            onZoom={() => toggleMax(win.id)}
            drag={moving(win)}
          />
        ) : null}
        <Frame
          frame={win.max && tabs ? { onPointerDown: () => false } : sizing(win)}
          className={win.max ? '' : `cursor-resize-[${corner14}px]`}
        >
          <div className="relative flex flex-col flex-1 min-h-0">
            {active ? <yield /> : hidden.has(win.id) ? null : <Scene id={win.id} />}
            {/* A press on a window behind brings it forward, and is only that. */}
            {active ? null : <div className="absolute inset-0" onPointerDown={() => focus(win.id)} />}
          </div>
        </Frame>
      </Placed>
    )
  }

  // Where a window let go now would go: its outline, four bars, over the windows.
  const outline = () => {
    const drag = dragging.value
    if (!drag || drag.mode !== 'move' || !drag.at || drag.docked) return null
    const b = boxOf({ max: drag.at === 'max', snap: drag.at }, area)
    const w = Math.max(2, Math.round(3 * zoom))
    const bar = (x, y, bw, bh) => <div className={`absolute left-[${x}px] top-[${y}px] w-[${bw}px] h-[${bh}px] bg-[${c.tab}]`} />
    return [bar(b.x, b.y, b.w, w), bar(b.x, b.y + b.h - w, b.w, w), bar(b.x, b.y, w, b.h), bar(b.x + b.w - w, b.y, w, b.h)]
  }

  // Tracker's icons, in the corner's column under the Deskbar and on leftwards
  // where they do not fit: the frame's disk (Preferences), then the scenes. A click
  // picks one, a double click opens it, a rectangle drawn around some picks those,
  // and a drag moves what is picked (iconPointer). The Deskbar grows a row a
  // window, so the corner's column starts under where it reaches at this render,
  // moving down as windows open, and the columns to its left start at the top,
  // clear of the Deskbar's column: no window opened ever puts the Deskbar over an
  // icon.
  const icons = () => {
    if (!showIcons) return null
    // The frame's own apps, not its scenes (the Be menu has those): its disk (the
    // frame's settings), the scene list, and the store, Files and
    // the terminal where the frame has them.
    const items = [
      { id: SETTINGS, label: 'Frame', icon: <DiskIcon />, go: controlPanel },
      { id: SWITCHER, label: 'Scenes', icon: <FolderIcon />, go: sceneList },
      ...frameApps.map((scene) => ({
        id: scene.id,
        label: names[scene.id],
        // The frame's own apps: this desktop's drawings, whatever icon they have.
        icon:
          scene.id === storeId ? (
            <StoreGlyph size={34} />
          ) : scene.id === terminalId ? (
            <TerminalGlyph size={34} />
          ) : (
            <FolderIcon>
              <Picture />
            </FolderIcon>
          ),
        go: () => open(scene.id),
      })),
    ]
    return items.map((item) => {
      const cell = iconAt[item.id]
      const off = point.offset(item.id)
      return (
        <DesktopIcon
          label={item.label}
          picked={point.picked.includes(item.id)}
          className={`absolute left-[${cell.x + off.x}px] top-[${cell.y + off.y}px]`}
          press={point.icon(item.id, item.go)}
        >
          {item.icon}
        </DesktopIcon>
      )
    })
  }

  // The Deskbar: the gem (the Be menu), the tray (Preferences) and the windows
  // open, the one in front pressed in and the ones put away dimmed.
  const teams = () =>
    wins.map((win) => {
      const front = win.id === current && !win.min
      return (
        <Team
          pressed={front}
          dim={win.min}
          label={names[win.id]}
          className={corner ? '' : 'min-w-0 shrink'}
          onClick={() => (front ? minimize(win.id) : focus(win.id))}
        >
          {glyphOf(win.id)}
        </Team>
      )
    })
  const gem = (className, inner) => (
    <Bevel pressed={menu} className={className} inner={inner} onClick={() => toggleMenu(app)}>
      <Gem />
    </Bevel>
  )
  const deskbar = () =>
    corner ? (
      <div className={`absolute right-0 top-0 w-[${barW}px] flex flex-col border-l-${edge} border-b-${edge} border-[${c.line}]`}>
        {gem('', `items-center justify-center h-[${px(32)}]`)}
        <Tray app={app} now={now} onClick={controlPanel} />
        {/* The windows open, down to the panel's bottom: more scroll. */}
        <div className={`flex flex-col max-h-[${Math.max(1, height - reach(0))}px] overflow-y-auto`}>{teams()}</div>
      </div>
    ) : (
      <div className={`absolute left-0 top-0 w-full h-[${barH}px] flex items-stretch border-b-${edge} border-[${c.line}] bg-[${c.panel}]`}>
        {gem('shrink-0', `items-center justify-center w-[${px(46)}]`)}
        <div className="flex flex-1 min-w-0">{teams()}</div>
        <Tray app={app} now={now} className="shrink-0" onClick={controlPanel} />
      </div>
    )

  // The Be menu, beside the Deskbar in the corner, under the gem along the top:
  // the frame's scenes (a category a row whose scenes open in a submenu beside
  // it, to the left of the menu in the corner), then the frame's own apps. The
  // row the keys are on is lit as the one under the pointer is, and while it is,
  // the pointer lights none; a category whose submenu shows stays lit.
  const beMenu = () => {
    const rows = beRows(app, !!focused)
    const pick = pickOf(app)
    const sub = openOf(app, rows)
    const keyRow = pick && pick.item < 0 ? pick.row : -1
    const rowH = Math.round(24 * zoom * 10) / 10
    const litBy = c.pick.replace(/hover:/g, '')
    const Item = ({ onClick, onPointerMove, picked, free, children }) => (
      <div
        className={`flex items-center shrink-0 gap-[${px(6)}] h-[${px(24)}] px-[${px(8)}] whitespace-nowrap ${picked ? litBy : free ? c.pick : ''}`}
        onClick={onClick}
        onPointerMove={onPointerMove}
      >
        {children}
      </div>
    )
    const Rule = () => (
      <div className={`flex flex-col shrink-0 py-[${px(3)}]`}>
        <div className={`h-[${edge}px] bg-[${c.shade}]`} />
        <div className={`h-[${edge}px] bg-[${c.light}]`} />
      </div>
    )
    const Arrow = () => (
      <svg viewBox="0 0 4 7" className={`shrink-0 w-[${px(4)}] h-[${px(7)}]`}>
        <path d="M0 0L4 3.5L0 7Z" fill="currentColor" />
      </svg>
    )
    const menuW = Math.round(Math.min(width - 8 * zoom, 210 * zoom))
    const x = corner ? width - barW - menuW : 0
    const top = corner ? 0 : barH
    const rule = 2 * Math.round(3 * zoom * 10) / 10 + 2 * edge
    // The scenes are the rows before the first of the frame's own (Preferences is
    // always there).
    const programs = rows.findIndex((row) => !row.ids && (row.id[0] === '#' || isFrameApp(row.scene)))
    const whole = Math.round(rows.length * rowH + (focused ? 2 : 1) * rule + 2 * edge + 2 * Math.round(2 * zoom * 10) / 10)
    const boxH = Math.min(desk.h, whole)
    const ruled = (r) => (r >= programs ? rule : 0) + (rows[r].id === FULL_ROW ? rule : 0)
    if (keyRow >= 0) menuScroll = inSight(menuScroll, keyRow * rowH + ruled(keyRow), rowH, boxH - 2 * edge)
    // The pointer resting on a row opens its submenu, or closes the one open,
    // where every row shows (a row that takes the pointer's moves would hold a
    // finger that drags the list) and the panel is quick enough to follow it.
    const hovers = whole <= desk.h && app.frame.fast !== false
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
            <FolderGlyph />
            <span className="flex-1 truncate">{item.title}</span>
            <Arrow />
          </Item>
        )
      const [glyph, label, go] =
        item.id === PREFS_ROW
          ? [<SettingsGlyph />, 'Preferences', controlPanel]
          : item.id === LIST_ROW
            ? [<SceneGlyph />, 'Scenes', sceneList]
            : item.id === FULL_ROW
              ? [<SceneGlyph />, 'Full screen', toggleFull]
              : [r < programs ? ownIcon(item.scene, px(16)) || <SceneGlyph /> : glyphOf(item.id), names[item.id], () => open(item.id)]
      return (
        <Item onClick={go} onPointerMove={rest(r)} picked={lit} free={pick === null}>
          {glyph}
          <span className="flex-1 truncate">{label}</span>
        </Item>
      )
    }
    const at = sub >= 0 && sub < programs ? sub : -1
    // The menu takes a press itself: the cover under it closes the menu on a press,
    // and a render before the release would take the item away from the click.
    return [
      <div className={`absolute left-[${x}px] top-[${top}px] w-[${menuW}px] flex flex-col`} onPointerDown={() => {}}>
        {/* What does not fit scrolls, under a finger too; a max-h holds a box
            only in a column, hence the column around it. */}
        <div
          className={`flex flex-col max-h-[${desk.h}px] py-[${px(2)}] overflow-y-auto border-[${edge}px] border-[${c.line}] bg-[${c.panel}]`}
          scrollTop={menuScroll}
          onScroll={(e) => {
            menuScroll = e.scrollTop
            return false
          }}
        >
          {rows.flatMap((_, r) => [
            ...(r === programs || (focused && rows[r].id === FULL_ROW) ? [<Rule />] : []),
            row(r),
          ])}
        </div>
      </div>,
      at >= 0 ? beSub(rows[at], pick && pick.row === at ? pick.item : -1, { x, w: menuW, y: top + at * rowH - menuScroll }) : null,
    ]
  }
  // A category's submenu, its scenes, as the Be menu draws them.
  const beSub = (group, item, row) => {
    const rowH = Math.round(24 * zoom * 10) / 10
    const subW = Math.round(Math.min(width - 8 * zoom, 190 * zoom))
    const pad = 2 * edge + 2 * Math.round(2 * zoom * 10) / 10
    const box = subBox(row, subW, group.ids.length * rowH + pad, width, 0, height)
    if (item >= 0) subScroll = inSight(subScroll, item * rowH, rowH, box.h - pad)
    const litBy = c.pick.replace(/hover:/g, '')
    return (
      <div className={`absolute left-[${box.x}px] top-[${box.y}px] w-[${subW}px] flex flex-col`} onPointerDown={() => {}}>
        <div
          className={`flex flex-col max-h-[${box.h}px] py-[${px(2)}] overflow-y-auto border-[${edge}px] border-[${c.line}] bg-[${c.panel}]`}
          scrollTop={subScroll}
          onScroll={(e) => {
            subScroll = e.scrollTop
            return false
          }}
        >
          {group.scenes.map((scene, i) => (
            <div
              className={`flex items-center shrink-0 gap-[${px(6)}] h-[${px(24)}] px-[${px(8)}] whitespace-nowrap ${i === item ? litBy : item < 0 ? c.pick : ''}`}
              onClick={() => open(scene.id)}
            >
              {ownIcon(scene, px(16)) || <SceneGlyph />}
              <span className="flex-1 truncate">{names[scene.id]}</span>
            </div>
          ))}
        </div>
      </div>
    )
  }

  const cover = menu ? (
    <div className="absolute inset-0" onPointerDown={() => frameos.setState('menu', false)} onClick={() => {}} />
  ) : null

  if (full) {
    // The panel is the window's. The pointer at the top edge brings the Deskbar;
    // moved back over the window, it goes again, unless the Be menu is open.
    const peek = on(app.state.peek) || menu
    return (
      <div className={`relative w-full h-full ${c.desk} text-black text-[${px(13)}]`}>
        <div className="absolute inset-0 flex flex-col">
          <yield />
        </div>
        {!peek ? (
          <div className="absolute left-0 top-0 w-full h-[2px]" onPointerMove={() => frameos.setState('peek', true)} />
        ) : menu ? null : (
          <div
            className={`absolute left-0 top-[${deskbarH + Math.round(16 * zoom)}px] w-full h-[${Math.max(1, height - deskbarH - Math.round(16 * zoom))}px]`}
            onPointerMove={() => frameos.setState('peek', false)}
          />
        )}
        {cover}
        {menu ? beMenu() : null}
        {peek ? deskbar() : null}
      </div>
    )
  }

  const shown = wins.filter((w) => !w.min && !(focused && w.id === focused.id)).sort((a, b) => (a.z || 0) - (b.z || 0))
  if (focused) shown.push(focused)
  const hidden = hiddenUnder(shown, (w) => boxOf(w, area))
  return (
    <div className={`relative w-full h-full ${c.desk} text-black text-[${px(13)}]`}>
      <div
        className={`absolute left-0 top-[${desk.y}px] w-[${desk.w}px] h-[${desk.h}px]`}
        {...(showIcons ? point.desk : { onClick: () => frameos.setState('picked', null) })}
      >
        {icons()}
        <Band band={app.state.band} />
        {shown.map(windowOf)}
        <Live draw={outline} />
      </div>
      {cover}
      {menu ? beMenu() : null}
      {deskbar()}
    </div>
  )
}

// The Be menu's rows (beMenu()), as the keys walk them (cascadeKey): the scenes
// (a category's {title, ids, scenes}, its submenu, or the scenes themselves where
// none has a category), the frame's own apps, Preferences, Scenes, and Full
// screen while a window is in front.
const PREFS_ROW = '#prefs'
const LIST_ROW = '#list'
const FULL_ROW = '#full'
function beRows(app, focused) {
  const frameApps = [storeOf(app), filesOf(app), terminalOf(app)].filter(Boolean)
  const programs = cascaded(app.frame.scenes.filter((scene) => !isFrameApp(scene))).map((row) =>
    row.title ? { title: row.title, ids: row.scenes.map((scene) => scene.id), scenes: row.scenes } : { id: row.id, scene: row },
  )
  const own = frameApps.map((scene) => ({ id: scene.id, scene }))
  return [...programs, ...own, { id: PREFS_ROW }, { id: LIST_ROW }, ...(focused ? [{ id: FULL_ROW }] : [])]
}
// Where the keys are in the Be menu (`menuPick`, {row, item}), and the row whose
// submenu shows (`sub`, its category's name), -1 for none.
function pickOf(app) {
  const pick = app.state.menuPick
  return pick && typeof pick === 'object' && typeof pick.row === 'number' ? pick : null
}
const openOf = (app, rows) => (app.state.sub ? rows.findIndex((row) => row.title === app.state.sub) : -1)
// Where the Be menu and the submenu open are scrolled to, as the boxes last told it.
let menuScroll = 0
let subScroll = 0
// The Be menu opened or closed, with no row picked and no submenu open.
function toggleMenu(app) {
  frameos.setState('menuPick', null)
  frameos.setState('sub', null)
  frameos.setState('menu', !on(app.state.menu))
  return true
}
// In the Be menu, the keys and a frame's buttons walk its rows and its submenus
// (cascadeKey), and Enter opens the row or the scene picked.
function menuKey(app, key) {
  const current = app.frame.sceneId
  const rows = beRows(app, winsOf(app).some((w) => w.id === current && !w.min))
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
  if (next.go === PREFS_ROW) a.controlPanel()
  else if (next.go === LIST_ROW) a.sceneList()
  else if (next.go === FULL_ROW) a.toggleFull()
  else a.open(next.go)
  return true
}

// Ctrl+Escape opens the Be menu and closes it again, as it opens Haiku's, and
// its arrows walk it and its submenus (menuKey), as a frame's buttons do while
// it is open (menuKeyOf: Back closes a submenu, then the menu). F11 gives the
// panel to the window in front and takes it back; Escape closes the Be menu and
// leaves the full screen; Alt+Tab brings the window before forward (Shift: the
// one at the bottom), Alt+W (or Alt+F4) closes the one in front. The scene heard
// the key first.
export function onEvent(app, context) {
  if (!Array.isArray(app.frame.scenes) || !windowsOn(app)) return false
  const payload = context.payload || {}
  const key = payload.key
  if (context.event === 'button') {
    if (!on(app.state.menu)) return false
    const walked = menuKeyOf(context)
    if (menuKey(app, walked)) return true
    if (walked !== 'Escape') return false
    frameos.setState('menu', false)
    return true
  }
  if (context.event !== 'keyDown') return false
  if (key === 'Escape' && payload.ctrl === true && payload.repeat !== true) return toggleMenu(app)
  if (on(app.state.menu) && menuKey(app, menuKeyOf(context))) return true
  if (key === 'F11') {
    frameos.setState('peek', false)
    frameos.setState('full', !on(app.state.full))
    return true
  }
  if (key === 'Escape' && (on(app.state.menu) || on(app.state.full))) {
    frameos.setState('menu', false)
    frameos.setState('full', false)
    return true
  }
  const alt = payload.alt === true
  if (key === 'Tab' && alt) return actions(app).cycle(payload.shift === true)
  if (alt && (key === 'F4' || key === 'w' || key === 'W') && app.frame.sceneId) {
    actions(app).close(app.frame.sceneId)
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
  c = app.frame.color === false ? MONO : app.frame.paper ? PAPER : R5
  dress(app, THEMES, 'beos')
  // The Deskbar stands in the corner where there is room beside the window, and
  // runs along the top where there is not; the icons need the corner's column.
  const corner = width >= 600 * Math.max(zoom, 1)
  const now = new Date()
  // The clock changes on the minute: nothing to draw until then.
  frameos.setNextSleep(60 - now.getSeconds())
  if (Array.isArray(app.frame.scenes) && windowsOn(app)) return desktop(app, now, width, height, corner)
  // One scene at a time: nothing else is open, nothing for another layout to open.
  if (Array.isArray(app.state.openScenes) && app.state.openScenes.length) frameos.setState('openScenes', [])
  const name = app.frame.sceneName || 'FrameOS'
  const builtIn = app.frame.systemScene === true
  const settingsOpen = builtIn && name.includes('settings')
  const listOpen = builtIn && !settingsOpen
  // Hidden, the window's row in the Deskbar brings it back; closed, it has none,
  // and the Be menu opens a scene again (arrive).
  const KEYS = ['hidden', 'closed']
  arrive(app, KEYS)
  const closed = app.state.closed === true
  // The scene a built-in one opened over keeps its place in the Deskbar.
  const scene = closed ? '' : builtIn ? app.state.openedOver || '' : name
  const title = listOpen
    ? 'Scenes'
    : settingsOpen
    ? name.startsWith('Frame')
      ? 'Preferences'
      : 'Settings'
    : name
  const hidden = !builtIn && (closed || app.state.hidden === true)
  const zoomed = app.state.zoomed === true
  const framed = on(app.state.showWindow)
  // A built-in scene's own command, again, goes back to the scene it opened over.
  const closeBuiltIn = () => frameos.dispatch(settingsOpen ? 'sceneSettings' : 'sceneSwitcher')
  const openList = () => (reopen(app, KEYS), frameos.dispatch('sceneSwitcher', { swap: true }))
  const openSettings = () => frameos.dispatch('sceneSettings')
  const openFrame = () => frameos.dispatch('sceneSettings', { page: 'frame' })
  const showScene = builtIn ? () => (frameos.setState('hidden', false), closeBuiltIn()) : () => frameos.setState('hidden', !hidden)
  const content = hidden ? (
    <div className="flex-1" />
  ) : framed ? (
    <div className={`flex flex-col flex-1 min-w-0 min-h-0 ${zoomed ? '' : `p-[${px(12)}]`}`}>
      <Window
        title={title}
        onClose={builtIn ? closeBuiltIn : () => frameos.setState('closed', true)}
        onZoom={() => frameos.setState('zoomed', !zoomed)}
        onHide={builtIn ? closeBuiltIn : () => frameos.setState('hidden', true)}
      >
        <yield />
      </Window>
    </div>
  ) : (
    <yield />
  )
  const sceneTeam = scene ? (
    <Team pressed={false} dim={hidden} label={scene} onClick={showScene} className={corner ? '' : 'min-w-0 shrink'}>
      <SceneGlyph />
    </Team>
  ) : null
  const settingsTeam = (
    <Team pressed={settingsOpen} label="Settings" onClick={openSettings} className="shrink-0">
      <SettingsGlyph />
    </Team>
  )
  if (!corner) {
    return (
      <div className={`flex flex-col w-full h-full ${c.desk} text-black text-[${px(13)}]`}>
        <div className={`flex items-stretch shrink-0 border-b-${edge} border-[${c.line}]`}>
          <Bevel pressed={listOpen} className="shrink-0" inner={`items-center justify-center w-[${px(46)}] h-[${px(28)}]`} onClick={openList}>
            <Gem />
          </Bevel>
          {sceneTeam}
          {settingsTeam}
          <div className={`flex-1 bg-[${c.panel}]`} />
          <Tray app={app} now={now} className="shrink-0" onClick={openFrame} />
        </div>
        {content}
      </div>
    )
  }
  return (
    <div className={`flex w-full h-full ${c.desk} text-black text-[${px(13)}]`}>
      {content}
      <div className={`flex flex-col items-center shrink-0 w-[${px(156)}]`}>
        <div className={`flex flex-col self-stretch border-l-${edge} border-b-${edge} border-[${c.line}]`}>
          <Bevel pressed={listOpen} inner={`items-center justify-center h-[${px(32)}]`} onClick={openList}>
            <Gem />
          </Bevel>
          <Tray app={app} now={now} onClick={openFrame} />
          {sceneTeam}
          {settingsTeam}
        </div>
        {on(app.state.showIcons) ? (
          <div className={`flex flex-col items-center gap-[${px(8)}] pt-[${px(14)}]`}>
            <DesktopIcon label="Frame" onClick={openFrame}>
              <DiskIcon />
            </DesktopIcon>
            <DesktopIcon label="Scenes" onClick={openList}>
              <FolderIcon />
            </DesktopIcon>
            <DesktopIcon label="Settings" onClick={openSettings}>
              <FolderIcon>
                <path d={GEAR} fill="#a8a8a8" stroke="#202020" strokeWidth="0.8" transform="translate(9.5 3.5) scale(0.8)" />
              </FolderIcon>
            </DesktopIcon>
          </div>
        ) : null}
      </div>
    </div>
  )
}
