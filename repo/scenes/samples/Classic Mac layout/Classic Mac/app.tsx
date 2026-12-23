// A Macintosh of 1991 around the scene it wraps, in black and white: a menu bar
// with the screen's rounded corners across the top, and the scene in a window
// with a pinstriped title bar on the grey desktop. The mark's menu has About
// This Frame (the frame's page) and the scene list, File opens a scene, gets the
// info of the one in front (its settings) and closes it, and the clock opens the
// frame's page. The close box closes the scene to the list, the zoom box takes
// the window's frame off and the small gear box opens its settings. Built-in
// scenes are drawn in the window too.
//
// On a frame that runs its scenes side by side (app.frame.scenes is there), it is
// a desktop: every scene opened is a window, and they all run at once (on an ESP32
// as many as app.frame.windows says, and one more opened closes the one that had
// the focus longest ago), and chosen in another desktop's place (the frame page's
// Layout), it opens what that one had open. A window opens at its scene's own
// size (its settings.windowSize), else at 800x480, a 7.5-inch frame's, filling the
// desktop where that does not fit, where it covers the least of the windows open
// and the icons (all of it on bare desktop where there is room), and where it was
// when its scene opens again.
// The scene with the focus is the frame's own (the <yield />), the others are
// <Scene>s. Drag a title bar to move a window and an edge to size it; the zoom box
// fills the desktop, let go at the top edge it fills it, at a side it takes that
// half. A double click on a title bar rolls the window up to it (WindowShade), and
// another rolls it down. The menu bar: Scenes opens one (a category of them is a
// hierarchical menu, a row with a triangle whose submenu opens beside it, by a
// tap, the pointer resting on it, the arrows or a frame's buttons: cascadeKey,
// menuKeyOf; Ctrl+F2 opens Scenes), Special cleans up the
// windows and gives the panel to the one in front (F11 too; Escape takes it
// back), and the Application menu at its right end hides the window in front or
// the others, shows them all and brings any forward. The icons down the right of
// the desktop are the frame's own apps: its page, the scene list, the scene store,
// Files and the terminal where the frame has them (a double click); a rectangle
// drawn on the desktop picks the icons it touches, and a drag puts what is picked
// elsewhere, where it stays.
// Alt+Tab (or Cmd+Tab) goes between windows, Alt+F4 or Cmd+W closes the one in
// front, Cmd+H hides it. The gear box on a scene's title bar opens its settings
// ("Clock Info", a window a scene, several open at once); the frame's own scenes
// open in windows of their own over the scene, stay open while another window has
// the focus, and close when they go back by themselves (Save, Cancel, a scene
// picked).
const pad = (n) => String(n).padStart(2, '0')
const on = (value) => value === true || value === 'true'

// The frame's own scenes (the contract's `scenes.settings` and `scenes.switcher`),
// and the command that opens each, which also sends it back.
const SETTINGS = 'system/sceneSettings'
// On a desktop every scene's settings are a scene of their own, this and the
// scene's id (the contract's `scenes.settingsWindow`); the plain id is the frame's
// page, Control Panels.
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
// keyboard on the screen) in this layout's look: a theme is each kind of
// element's classes (docs/jsx-ui.md "Themes"), a string for one box or a list for
// boxes inside each other. The layout keeps it in its state as `theme`, where the
// frame reads it; not on e-paper but for high contrast.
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

// System 7's controls: black lines on white, rounded buttons, the default one
// in a thick ring, and what is picked inverted.
const BUTTON = 'rounded-[5px] bg-white text-black border-1 border-black active:bg-black active:text-white'
const THEMES = {
  classic: {
    page: 'bg-white text-black',
    bar: 'border-b-1 border-black',
    button: BUTTON,
    primary: ['rounded-[9px] bg-white border-[3px] border-black', 'rounded-[6px] border-1 border-white', BUTTON],
    selected: 'rounded-[5px] bg-black text-white border-1 border-black',
    field: 'bg-white text-black border-1 border-black placeholder:text-[#808080]',
    option: 'active:bg-black active:text-white',
    picked: 'bg-black text-white',
    switch: 'rounded-full bg-white border-1 border-black',
    switchOn: 'rounded-full bg-black border-1 border-black',
    knob: 'rounded-full bg-white border-1 border-black',
    knobOn: 'rounded-full bg-white border-1 border-black',
    muted: 'text-[#555555]',
    card: 'bg-white border-1 border-black',
    tile: 'bg-white text-black border-1 border-black active:bg-black active:text-white',
    tileLit: 'bg-black text-white border-1 border-black',
    accent: 'bg-black',
    keyboard: 'bg-white text-black border-t-1 border-black',
    key: 'rounded-[4px] bg-white text-black border-1 border-black active:bg-black active:text-white',
    keyMod: 'rounded-[4px] bg-[#dddddd] text-black border-1 border-black active:bg-black active:text-white',
    keyLit: 'rounded-[4px] bg-black text-white border-1 border-black',
  },
}

// Sizes are pixels of the desktop's own, smaller in proportion under 480, which has
// no room for them. The frame's render scale makes them larger (automatic: 2 on a
// 4K screen or a 10" e-paper), so the desktop grows no larger by itself.
let zoom = 1
let edge = 1 // a line's width
const px = (n) => `${Math.round(n * zoom * 10) / 10}px`
const size = (n) => Math.round(n * zoom)

function clock(now, twentyFour) {
  const minutes = pad(now.getMinutes())
  if (twentyFour) return `${pad(now.getHours())}:${minutes}`
  return `${now.getHours() % 12 || 12}:${minutes} ${now.getHours() < 12 ? 'AM' : 'PM'}`
}

// The desktop: a grey that a black-and-white panel dithers into the 50% pattern.
const DESKTOP = 'bg-[#808080]'
const DIM = 'text-[#808080]'

// The menu bar's mark, in black.
const Mark = () => (
  <svg viewBox="0 0 46 54" className={`w-[${px(12)}] h-[${px(14)}]`}>
    <path fill="currentColor" d="M0 0H46V5H5V30H0ZM26 49H41V32H46V54H26Z" />
    <rect x="7" y="36" width="12" height="11" rx="1.4" fill="currentColor" />
    <rect x="20" y="24" width="12" height="11" rx="1.4" fill="currentColor" />
    <rect x="33" y="12" width="12.5" height="11.5" rx="1.4" fill="currentColor" />
  </svg>
)

// The screen's rounded corners, black, over the menu bar's two ends.
const Corner = ({ right }) => {
  const r = size(8)
  return (
    <svg viewBox="0 0 8 8" className={`absolute top-0 ${right ? 'right-0' : 'left-0'} w-[${r}px] h-[${r}px]`}>
      <path fill="#000000" d={right ? 'M8 0V8A8 8 0 0 0 0 0Z' : 'M0 0H8A8 8 0 0 0 0 8Z'} />
    </svg>
  )
}

// A check mark: the face has no glyph for one.
const Check = () => (
  <svg viewBox="0 0 10 10" className={`w-[${px(10)}] h-[${px(10)}]`}>
    <path d="M1 5.5L4 8.5L9 1.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
  </svg>
)
// The diamond a menu puts by what is open.
const Diamond = () => (
  <svg viewBox="0 0 10 10" className={`w-[${px(8)}] h-[${px(8)}]`}>
    <path d="M5 0L10 5L5 10L0 5Z" fill="currentColor" />
  </svg>
)

const GEAR =
  'M29.4 13.2L29.8 9.1L34.2 9.1L34.6 13.2L37.9 13.9L40 10.4L43.9 12.3L42.5 16.1L45.1 18.3L48.6 16L51.3 19.4L48.3 22.3L49.8 25.3L53.8 24.8L54.8 29L50.9 30.3L50.9 33.7L54.8 35L53.8 39.2L49.8 38.7L48.3 41.7L51.3 44.6L48.6 48L45.1 45.7L42.5 47.9L43.9 51.7L40 53.6L37.9 50.1L34.6 50.8L34.2 54.9L29.8 54.9L29.4 50.8L26.1 50.1L24 53.6L20.1 51.7L21.5 47.9L18.9 45.7L15.4 48L12.7 44.6L15.7 41.7L14.2 38.7L10.2 39.2L9.2 35L13.1 33.7L13.1 30.3L9.2 29L10.2 24.8L14.2 25.3L15.7 22.3L12.7 19.4L15.4 16L18.9 18.3L21.5 16.1L20.1 12.3L24 10.4L26.1 13.9ZM41 32A9 9 0 1 0 23 32A9 9 0 1 0 41 32Z'

// A title bar's box: a square on white, cut out of the stripes. Close is empty,
// zoom has a small square in its corner, and the scene's settings a gear.
const BoxButton = ({ kind, onClick }) => (
  <div className={`flex items-center px-[${px(2)}] py-[${px(2)}] bg-white`} onClick={onClick}>
    <svg viewBox="0 0 11 11" className={`w-[${px(11)}] h-[${px(11)}]`}>
      <rect x="0.5" y="0.5" width="10" height="10" fill="#ffffff" stroke="#000000" strokeWidth="1" />
      {kind === 'zoom' ? <rect x="0.5" y="0.5" width="6" height="6" fill="none" stroke="#000000" strokeWidth="1" /> : null}
      {kind === 'gear' ? (
        <g transform="translate(1.5 1.5) scale(0.16)">
          <path fill="#000000" d={GEAR} transform="translate(-7 -7)" />
        </g>
      ) : null}
    </svg>
  </div>
)

// Six black lines across an active title bar.
const Stripes = ({ h }) => {
  const top = Math.round((h - 11 * edge) / 2)
  return (
    <div className={`absolute left-[${edge}px] right-[${edge}px] top-[${top}px] flex flex-col gap-[${edge}px]`}>
      {[0, 1, 2, 3, 4, 5].map(() => (
        <div className={`h-[${edge}px] bg-black`} />
      ))}
    </div>
  )
}

// A title bar: the stripes and the boxes while its window is in front, the title
// on its white gap in the middle; plain white, the title grey, behind.
const TitleBar = ({ title, active, onClose, onZoom, onSettings, drag = {} }) => {
  const h = size(19)
  const side = size(onSettings ? 38 : 21)
  return (
    <div className={`relative shrink-0 h-[${h}px]`} {...drag}>
      {active ? <Stripes h={h} /> : null}
      <div className={`absolute left-0 top-0 w-full h-[${h}px] flex items-center px-[${px(6)}]`}>
        <div className={`flex items-center shrink-0 w-[${side}px]`}>
          {active && onClose ? <BoxButton kind="close" onClick={onClose} /> : null}
        </div>
        <div className="flex flex-1 basis-0 min-w-0 justify-center">
          <span className={`min-w-0 truncate px-[${px(6)}] bg-white font-bold ${active ? 'text-black' : DIM}`}>{title}</span>
        </div>
        <div className={`flex items-center justify-end shrink-0 w-[${side}px]`}>
          {active && onSettings ? <BoxButton kind="gear" onClick={onSettings} /> : null}
          {active && onZoom ? <BoxButton kind="zoom" onClick={onZoom} /> : null}
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------- the icons
//
// 32 x 32 in black and white, inverted while picked.
const DiskIcon = ({ ink, paper }) => (
  <svg viewBox="0 0 32 32" className={`w-[${px(32)}] h-[${px(32)}]`}>
    <rect x="1.5" y="9.5" width="29" height="14" rx="1.5" fill={paper} stroke={ink} strokeWidth="1" />
    <path d="M1.5 19.5H30.5" stroke={ink} strokeWidth="1" />
    <rect x="5" y="21" width="3" height="1" fill={ink} />
    <path d="M18 12.5H28M18 15H28" stroke={ink} strokeWidth="1" />
  </svg>
)

const FolderIcon = ({ ink, paper }) => (
  <svg viewBox="0 0 32 32" className={`w-[${px(32)}] h-[${px(32)}]`}>
    <path d="M1.5 8.5H12.5L14.5 6.5H20.5L22.5 8.5H30.5V27.5H1.5Z" fill={paper} stroke={ink} strokeWidth="1" />
    <path d="M1.5 11.5H30.5" stroke={ink} strokeWidth="1" />
  </svg>
)

const StoreIcon = ({ ink, paper }) => (
  <svg viewBox="0 0 32 32" className={`w-[${px(32)}] h-[${px(32)}]`}>
    <rect x="0" y="0" width="32" height="32" fill={paper} fillOpacity="0" />
    <g transform="translate(4 3) scale(1)">
      <path d={BAG} fill={ink} />
    </g>
  </svg>
)

const FilesIcon = ({ ink, paper }) => (
  <svg viewBox="0 0 32 32" className={`w-[${px(32)}] h-[${px(32)}]`}>
    <rect x="2.5" y="5.5" width="27" height="21" fill={paper} stroke={ink} strokeWidth="1" />
    <path d="M3 26L12 15L18 21L22 17L29 26Z" fill={ink} />
    <circle cx="22.5" cy="11" r="2.5" fill={ink} />
  </svg>
)

const TerminalIcon = ({ ink, paper }) => (
  <svg viewBox="0 0 32 32" className={`w-[${px(32)}] h-[${px(32)}]`}>
    <rect x="2.5" y="4.5" width="27" height="21" rx="2" fill={ink} stroke={ink} strokeWidth="1" />
    <path d="M7 10L11 14L7 18" fill="none" stroke={paper} strokeWidth="1.6" />
    <path d="M13 19H19" stroke={paper} strokeWidth="1.6" />
    <path d="M9 28.5H23" stroke={ink} strokeWidth="1" />
  </svg>
)

// The Application menu's small icon of the window in front: a scene's window,
// the scene list's folder or the frame's disk.
// A window's small icon in the menus: its scene's own (ownIcon), else a folder
// for the scene list, a disk for the frame and a window for the others.
const SmallIcon = ({ id, scene }) => ownIcon(scene, px(16)) || (
  <svg viewBox="0 0 16 16" className={`w-[${px(16)}] h-[${px(16)}]`}>
    {id === SWITCHER ? (
      <path d="M1.5 4.5H6.5L7.5 3.5H10.5L11.5 4.5H14.5V13.5H1.5Z" fill="#ffffff" stroke="#000000" strokeWidth="1" />
    ) : id === SETTINGS ? (
      <g>
        <rect x="1.5" y="4.5" width="13" height="7" rx="1" fill="#ffffff" stroke="#000000" strokeWidth="1" />
        <path d="M1.5 9.5H14.5" stroke="#000000" strokeWidth="1" />
      </g>
    ) : (
      <g>
        <rect x="1.5" y="2.5" width="13" height="11" fill="#ffffff" stroke="#000000" strokeWidth="1" />
        <path d="M1.5 5.5H14.5M3 3.5H13M3 4.5H13" stroke="#000000" strokeWidth="1" />
      </g>
    )}
  </svg>
)

// A category in the Scenes menu: a folder, in the menu's ink.
const SmallFolder = () => (
  <svg viewBox="0 0 16 16" className={`w-[${px(16)}] h-[${px(16)}]`}>
    <path d="M1.5 4.5H6.5L7.5 3.5H10.5L11.5 4.5H14.5V13.5H1.5Z" fill="none" stroke="currentColor" strokeWidth="1" />
    <path d="M1.5 6.5H14.5" stroke="currentColor" strokeWidth="1" />
  </svg>
)

// ------------------------------------------------------------- the menu bar
//
// Menus are {id, title, items, right}; an item is {label, onClick, mark}, a rule
// is null, and {heading} names the group of items under it, dimmed. A title is inverted while its menu is open; a menu open goes over to
// another title the pointer moves onto. An item with `more` has a submenu (a
// hierarchical menu's triangle at its right), its items `sub` while it is `open`,
// drawn beside it: right of the menu where the bar leaves room (the menu's title
// starts `reach` across at most), else over its right side. An item `picked` is
// where the keys are, inverted as the one under the pointer is, and while one is,
// the pointer inverts none; `onRest` is what the pointer resting on an item does,
// where every item of the menu shows and the panel is quick.
const ruleOf = () => edge + 2 * Math.round(3 * zoom * 10) / 10
// Where the menu open and its submenu are scrolled to, as the boxes last told it.
let menuScroll = 0
let subScroll = 0
// A menu of the bar opened (or none), with no item picked and no submenu open.
function openMenu(id) {
  menuScroll = 0
  frameos.setState('menuPick', null)
  frameos.setState('sub', null)
  frameos.setState('menu', id)
}
function MenuBar({ app, menus, width, height, corners }) {
  const open = app.state.menu || null
  const menuH = size(20)
  const toggle = (id) => () => openMenu(open === id ? null : id)
  const slide = (id) => (open && open !== id ? () => openMenu(id) : undefined)
  const itemH = size(18)
  const rule = ruleOf()
  const pad = edge + Math.round(2 * zoom * 10) / 10
  const boxH = Math.max(itemH, height - menuH - size(8))
  const keyed = (items) => items.some((item) => item && item.picked)
  const Triangle = () => (
    <svg viewBox="0 0 5 9" className={`shrink-0 w-[${px(5)}] h-[${px(9)}]`}>
      <path d="M0 0L5 4.5L0 9Z" fill="currentColor" />
    </svg>
  )
  const rows = (items, hovers, free) =>
    items.map((item) =>
      item && item.heading ? (
        <div className={`flex items-center shrink-0 h-[${itemH}px] pl-[${px(8)}] pr-[${px(12)}] whitespace-nowrap ${DIM}`}>
          <span className="flex-1 min-w-0 truncate">{item.heading}</span>
        </div>
      ) : item ? (
        <div
          className={`flex items-center shrink-0 h-[${itemH}px] pr-[${px(item.more ? 6 : 12)}] whitespace-nowrap ${item.dim ? DIM : ''} ${
            item.picked || item.open ? 'bg-black text-white' : free ? 'hover:bg-black hover:text-white' : ''
          }`}
          onClick={item.onClick}
          onPointerMove={hovers ? item.onRest : undefined}
        >
          <div className={`flex items-center justify-center shrink-0 w-[${size(18)}px]`}>
            {item.mark === 'check' ? <Check /> : item.mark === 'diamond' ? <Diamond /> : null}
          </div>
          {item.icon ? <div className={`flex shrink-0 mr-[${px(6)}]`}>{item.icon}</div> : null}
          <span className="flex-1 min-w-0 truncate">{item.label}</span>
          {item.more ? <Triangle /> : null}
        </div>
      ) : (
        <div className={`shrink-0 h-[${edge}px] my-[${px(3)}] bg-[#808080]`} />
      ),
    )
  // Where each item starts in its box, and the box kept on the one picked.
  const topsOf = (items) => {
    let y = 0
    return items.map((item) => {
      const at = y
      y += item ? itemH : rule
      return at
    })
  }
  const Box = ({ x, y, w, maxH, at, to, children }) => (
    <div
      className={`absolute left-[${x}px] top-[${y}px] w-[${w}px] flex flex-col bg-black pr-[${edge}px] pb-[${edge}px]`}
      onPointerDown={() => {}}
    >
      <div
        className={`flex flex-col w-full max-h-[${maxH}px] overflow-y-auto py-[${px(2)}] bg-white text-black border-[${edge}px] border-black`}
        scrollTop={at}
        onScroll={(e) => (to(e.scrollTop), false)}
      >
        {children}
      </div>
    </div>
  )
  return (
    <div className={`absolute left-0 top-0 w-full h-[${menuH}px] flex items-center px-[${px(8)}] bg-white text-black border-b-${edge} border-black`}>
      {menus.map((menu) => {
        if (menu.spacer) return <div className="flex-1" />
        const lit = open === menu.id
        let drop = null
        if (lit && menu.items) {
          const tops = topsOf(menu.items)
          const whole = tops.length ? tops[tops.length - 1] + (menu.items[tops.length - 1] ? itemH : rule) : 0
          const shown = Math.min(boxH, whole + 2 * pad)
          const picked = menu.items.findIndex((item) => item && item.picked)
          if (picked >= 0) menuScroll = inSight(menuScroll, tops[picked], itemH, shown - 2 * pad)
          const hovers = whole + 2 * pad <= boxH && app.frame.fast !== false
          const w = size(menu.w || 200) + edge
          const at = menu.items.findIndex((item) => item && item.open && item.sub)
          let beside = null
          if (at >= 0) {
            const sub = menu.items[at].sub
            const subW = size(menu.subW || 200) + edge
            const reach = size(menu.reach || 0)
            const subTops = topsOf(sub)
            const box = subBox({ x: 0, w, y: tops[at] - menuScroll }, subW, sub.length * itemH + 2 * pad + edge, Infinity, 0, height - menuH + edge)
            const subPicked = sub.findIndex((item) => item && item.picked)
            if (subPicked >= 0) subScroll = inSight(subScroll, subTops[subPicked], itemH, box.h - 2 * pad - edge)
            const x = reach + w + subW <= width ? w - edge : Math.max(-size(48), width - reach - subW)
            beside = (
              <Box x={x} y={box.y} w={subW} maxH={box.h - edge} at={subScroll} to={(y) => (subScroll = y)}>
                {rows(sub, false, !keyed(sub))}
              </Box>
            )
          }
          drop = (
            <div
              className={`absolute ${menu.right ? 'right-0' : 'left-0'} top-[${menuH - edge}px] w-[${w}px] flex flex-col bg-black pr-[${edge}px] pb-[${edge}px]`}
              onPointerDown={() => {}}
            >
              <div
                className={`flex flex-col w-full max-h-[${boxH}px] overflow-y-auto py-[${px(2)}] bg-white text-black border-[${edge}px] border-black`}
                scrollTop={menuScroll}
                onScroll={(e) => {
                  menuScroll = e.scrollTop
                  return false
                }}
              >
                {rows(menu.items, hovers, !keyed(menu.items) && !(at >= 0 && keyed(menu.items[at].sub)))}
              </div>
              {beside}
            </div>
          )
        }
        return (
          <div
            className={`relative flex items-center shrink-0 h-[${menuH - edge}px] px-[${px(8)}] gap-[${px(6)}] whitespace-nowrap ${
              lit ? 'bg-black text-white' : 'active:bg-black active:text-white'
            }`}
            onClick={menu.items ? toggle(menu.id) : menu.onClick}
            onPointerMove={menu.items ? slide(menu.id) : slide(null)}
          >
            {menu.title}
            {drop}
          </div>
        )
      })}
      {corners ? <Corner /> : null}
      {corners ? <Corner right /> : null}
    </div>
  )
}

// ---------------------------------------------------------------- the desktop
//
// What it keeps, in the layout's state (it goes along from scene to scene, and
// is gone at a restart): `wins`, the windows open in the order they were
// opened, each {id, x, y, w, h, z, max, min, snap, shade}, in the desktop's
// pixels (x to h is the window's own box, kept while it fills the desktop or is
// snapped to a half of it, `snap` 'l' or 'r'; `shade` rolled up to its title bar;
// a built-in scene's also its `title`); `boxes`, where each scene's window was
// when it closed, by scene id; `last`, the scene that had the focus at the last
// render; `asked`, the scene this layout last brought forward itself; `gone`, the
// scene whose window was just closed; `menu`, the menu open in the menu bar;
// `picked`, the desktop icons picked; `band` and `iconDrag`, a rectangle being
// drawn around icons and icons being dragged; `full`, `peek` and `drag`, a move
// or a size in progress. Kept on disk, in a field: `iconSpots`, where the icons
// are.

const winsOf = (app) => (Array.isArray(app.state.wins) ? app.state.wins : [])
const topZ = (wins) => wins.reduce((z, w) => Math.max(z, w.z || 0), 0)

// What a window's frame takes around its scene: the border, the title bar and its
// rule, and the shadow at its right and bottom.
const chromeW = () => 3 * edge
const chromeH = () => 4 * edge + size(19)
const shadeH = () => 3 * edge + size(19)

function clamp(win, deskW, deskH) {
  const minW = Math.min(deskW, size(160))
  const minH = Math.min(deskH, size(100))
  win.w = Math.round(Math.max(minW, Math.min(win.w, deskW)))
  win.h = Math.round(Math.max(minH, Math.min(win.h, deskH)))
  // A title bar stays where the pointer can get at it.
  const grip = size(48)
  win.x = Math.round(Math.max(grip - win.w, Math.min(win.x, deskW - grip)))
  win.y = Math.round(Math.max(0, Math.min(win.y, deskH - size(19))))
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

// Where the nth window cascades to: down and right from the top left.
function cascade(n, w, h, deskW, deskH) {
  const step = size(22) * (n % 6)
  return { x: Math.min(size(24) + step, deskW - w), y: Math.min(size(12) + step, deskH - h) }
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

function placed(app, id, wins, deskW, deskH, clear) {
  const win = { id, z: topZ(wins) + 1 }
  // Where it was when it closed, if it was open before.
  const kept = boxesOf(app)[id]
  if (kept) return clamp({ ...kept, ...win }, deskW, deskH)
  // Otherwise its scene's size, its frame around it, all of it on the desktop
  // and as little of it as can be over the windows open (a rolled up one only
  // its title bar) and the icons (freeSpot).
  const own = ownSize(app, id)
  const shown = wins.filter((other) => !other.min)
  // A scene's own size that does not fit is made smaller, its shape kept, once
  // another window is open: the first one still fills the desktop, below.
  const room = own.own ? Math.min((deskW - (chromeW())) / own.w, (deskH - (chromeH())) / own.h) : 1
  const shrink = room >= 1 || !shown.length ? 1 : 0.85 * room
  const w = Math.round(own.w * shrink) + chromeW()
  const h = Math.round(own.h * shrink) + chromeH()
  // Where it does not fit, the first window fills the desktop, which is what the
  // frame looked like before anything else was opened, and the next ones take
  // most of it.
  const fits = w <= deskW && h <= deskH
  const box = fits ? { w, h } : { w: Math.round(deskW * 0.62), h: Math.round(deskH * 0.62) }
  const boxes = shown.map((other) => ({ ...boxOf(other, deskW, deskH), ...(other.shade ? { h: shadeH() } : {}) }))
  const at = freeSpot(box.w, box.h, { x: 0, y: 0, w: deskW, h: deskH }, boxes, clear, size(22), size(8))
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
function opened(app, names, titleOf, deskW, deskH, desk, width, height, clear) {
  const wins = []
  for (const id of Array.isArray(app.state.openScenes) ? app.state.openScenes : []) {
    if (typeof id !== 'string' || wins.some((w) => w.id === id) || !(names[id] || isSystem(id))) continue
    const there = carriedPlace(app, id, desk, width, height)
    const win = there ? clamp({ ...there, id, z: topZ(wins) + 1 }, deskW, deskH) : placed(app, id, wins, deskW, deskH, clear)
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
    update(id, () => ({ min: false, shade: false }))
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
  // The scene window on top: what Get Info is for, and what a built-in scene
  // opens over.
  const topScene = () =>
    winsOf(app)
      .filter((w) => !isSystem(w.id) && !w.min && !w.shade)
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
  // A scene's settings, from the gear box on its title bar or Get Info: a window
  // of their own, opened over the scene's window brought forward first; open
  // already, that window comes forward as it was left.
  const sceneSettings = (id) => {
    frameos.setState('menu', null)
    if (windowOf(settingsOf(id))) return focus(settingsOf(id))
    if (id !== showing()) go(id)
    frameos.dispatch('sceneSettings', {})
    frameos.setState('asked', settingsOf(id))
  }
  // File's Get Info: the scene in front's, or the one on top under a built-in
  // scene's window.
  const frontSettings = () => {
    const now = showing()
    const id = isSystem(now) ? (topScene() || {}).id : now
    if (id) sceneSettings(id)
    else frameos.setState('menu', null)
  }
  // A built-in scene of the frame's, one window each: Control Panels (the frame's
  // page: About This Frame, the clock, the disk) and the scene list. Open
  // already, it comes forward as it was left.
  const builtIn = (id, command, payload) => () => {
    frameos.setState('menu', null)
    frameos.setState('picked', null)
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
      .filter((w) => !skip.includes(w.id) && !w.min && !w.shade)
      .sort((a, b) => (b.z || 0) - (a.z || 0))[0]
  const minimize = (id) => {
    frameos.setState('menu', null)
    update(id, () => ({ min: true }))
    const next = id === current ? nextAfter(id) : null
    if (next) go(next.id)
  }
  // WindowShade: rolled up to its title bar, the next window takes the focus;
  // rolled down, it takes it back.
  const toggleShade = (id) => {
    frameos.setState('menu', null)
    const win = windowOf(id)
    if (!win) return
    if (win.shade) return focus(id)
    update(id, () => ({ shade: true }))
    const next = id === current ? nextAfter(id) : null
    if (next) go(next.id)
  }
  // The Application menu's Hide Others and Show All.
  const hideOthers = () => {
    frameos.setState('menu', null)
    const front = showing()
    frameos.setState('wins', winsOf(app).map((w) => (w.id === front ? w : { ...w, min: true })))
  }
  const showAll = () => {
    frameos.setState('menu', null)
    frameos.setState('wins', winsOf(app).map((w) => ({ ...w, min: false })))
  }
  // A window closed, a scene's settings with it. The one in front: the next one
  // down takes the focus, as when it is put away, whatever scene it was opened
  // from. With none left the desktop is bare: a scene stays the frame's with no
  // window, and a built-in one goes back as its own Cancel does, the scene it
  // lands on opening no window either (app.frame.wentBack).
  const close = (id) => {
    frameos.setState('menu', null)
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
    update, focus, open, sceneSettings, frontSettings, controlPanel, sceneList, minimize, toggleShade, hideOthers,
    showAll, close, toggleMax, toggleFull, cycle,
  }
}

// What a built-in scene's window is called before it has shown its page here.
const titleOf = (id, names) => {
  const scene = settingsFor(id)
  if (scene) return `${names[scene] || scene} Info`
  return id === SWITCHER ? 'Scenes' : 'Control Panels'
}

// What a built-in scene's window is called, by the page it shows.
function systemTitle(app, names) {
  const scene = settingsFor(app.frame.sceneId)
  if (scene) return `${names[scene] || app.state.openedOver || scene} Info`
  if (app.frame.sceneId === SWITCHER) return 'Scenes'
  const page = app.frame.sceneName
  if (page === 'Frame settings') return 'Control Panels'
  if (page === 'Layout settings') return 'Desktop'
  return app.state.openedOver ? `${app.state.openedOver} Info` : 'Settings'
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

function desktop(app, now, width, height) {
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
  const sceneOf = (id) => app.frame.scenes.find((scene) => scene.id === id)
  const menuH = size(20)
  const deskTop = menuH
  const deskW = width
  const deskH = Math.max(1, height - menuH)
  // The icons down the right of the desktop, in columns leftwards (icons()): the
  // frame's page, the scene list and the frame's own apps, or where each was
  // dragged to on that grid (arranged). A new window keeps clear of them where it
  // can.
  const iconW = size(84)
  const iconH = size(62)
  const perColumn = Math.max(1, Math.floor((deskH - size(8)) / iconH))
  const iconIds = [SETTINGS, SWITCHER, ...[store, files, terminal].filter(Boolean).map((scene) => scene.id)]
  const cells = []
  const columns = Math.max(Math.floor((deskW - size(4)) / iconW), Math.ceil(iconIds.length / perColumn))
  for (let c = 0; c < columns; c++)
    for (let r = 0; r < perColumn; r++) cells.push({ key: `${c}:${r}`, x: deskW - size(4) - (c + 1) * iconW, y: size(10) + r * iconH })
  const iconAt = arranged(iconIds, spotsOf(app), cells)
  const clear = iconColumns(iconAt, iconW, iconH)

  // Whatever brought a scene forward (a window, a menu, an icon, the scene list, a
  // button, the API), its window is open and on top, and the one it took the
  // focus from is next below it. A built-in scene's window is named by what it
  // shows while it has the focus, and closes once it has gone back by itself: the
  // focus left it for a scene, and not because this layout moved it. One that
  // opened another (the gear in a scene's settings opening Control Panels) did
  // not go back, and stays open.
  // A layout just chosen in another desktop's place has no windows of its own yet:
  // it opens what that one had open.
  const fresh = !Array.isArray(app.state.wins)
  const saved = refit(app, fresh ? opened(app, names, titleOf, deskW, deskH, { x: 0, y: deskTop }, width, height, clear) : winsOf(app), fresh, deskW, deskH)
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
      win = placed(app, current, wins, deskW, deskH, clear)
      wins.push(win)
      changed = true
    }
    if (win && builtIn && win.title !== systemTitle(app, names)) {
      win.title = systemTitle(app, names)
      changed = true
    }
    if (app.state.last !== current) {
      if (win && (win.min || win.shade) && !quiet) {
        win.min = false
        win.shade = false
      }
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
      if (quiet && (!win || win.min || win.shade)) {
        const top = wins.filter((w) => !w.min && !w.shade && w.id !== current).sort((a, b) => (b.z || 0) - (a.z || 0))[0]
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

  const focused = wins.find((w) => w.id === current && !w.min && !w.shade)
  const full = !!focused && on(app.state.full)
  const menu = app.state.menu || null
  const {
    update, focus, open, sceneSettings, frontSettings, controlPanel, sceneList, minimize, toggleShade, hideOthers,
    showAll, close, toggleMax, toggleFull,
  } = actions(app)

  // A press on a title bar moves the window, one on its edge sizes it from that
  // edge; the moves that follow are captured by what was pressed. Let go at the
  // top of the desktop, a moved window fills it, at the left or right edge it
  // takes that half; dragged away again, it has its own size back. A rolled-up
  // window only comes to the top: a double click rolls it down.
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
    if (win.shade) update(win.id, () => ({ z: topZ(winsOf(app)) + 1 }))
    else if (win.id !== current) focus(win.id)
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
        // A press that does not move leaves it be (a double click rolls it up).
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
  const edgeOf = (e) => {
    const x = e.localX < corner ? 'l' : e.localX > e.width - corner ? 'r' : ''
    const y = e.localY < corner ? 't' : e.localY > e.height - corner ? 'b' : ''
    return y + x || 'b'
  }
  const sizing = (win) => ({
    onPointerDown: (e) => startDrag(win, edgeOf(e))(e),
    onPointerMove: dragTo,
    onPointerUp: endDrag,
  })
  const moving = (win) => ({
    onPointerDown: startDrag(win, 'move'),
    onPointerMove: dragTo,
    onPointerUp: endDrag,
    onDoubleClick: () => toggleShade(win.id),
  })

  // A window: a black line around it and a shadow at its right and bottom (the
  // black under it, showing past its edge), the title bar and a rule, and the
  // scene. Rolled up, the title bar alone.
  const windowOf = (win) => {
    const active = win.id === current && !win.shade
    const box = boxOf(win, deskW, deskH)
    return (
      <Placed
        id={win.id}
        box={box}
        h={win.shade ? shadeH() : 0}
        className={` flex flex-col bg-black pr-[${edge}px] pb-[${edge}px]${win.max || win.shade ? '' : ` cursor-resize-[${corner}px]`}`}
        handlers={win.max || win.shade ? { onPointerDown: () => false } : sizing(win)}
      >
        <div className={`flex flex-col flex-1 min-h-0 bg-white border-[${edge}px] border-black`}>
          <TitleBar
            title={names[win.id]}
            active={active}
            onClose={() => close(win.id)}
            onZoom={() => toggleMax(win.id)}
            onSettings={isSystem(win.id) ? undefined : () => sceneSettings(win.id)}
            drag={moving(win)}
          />
          {win.shade ? null : <div className={`shrink-0 h-[${edge}px] bg-black`} />}
          {win.shade ? null : (
            <div className="relative flex flex-col flex-1 min-h-0">
              {active ? <yield /> : hidden.has(win.id) ? null : <Scene id={win.id} />}
              {/* A press on a window behind brings it forward, and is only that. */}
              {active ? null : <div className="absolute inset-0" onPointerDown={() => focus(win.id)} />}
            </div>
          )}
        </div>
      </Placed>
    )
  }

  // Where a window let go now would go: a grey outline over the windows.
  const outline = () => {
    const drag = dragging.value
    if (!drag || drag.mode !== 'move' || !drag.at || drag.docked) return null
    const b = boxOf({ max: drag.at === 'max', snap: drag.at }, deskW, deskH)
    const inset = size(3)
    return (
      <div
        className={`absolute left-[${b.x + inset}px] top-[${b.y + inset}px] w-[${b.w - 2 * inset}px] h-[${b.h - 2 * inset}px] border-[${Math.max(2, edge * 2)}px] border-black`}
      />
    )
  }

  // The frame's own apps down the right of the desktop, in columns leftwards: a
  // click picks one, a double click opens it, a rectangle drawn around some picks
  // those, and a drag moves what is picked (iconPointer).
  const point = iconPointer(app, iconAt, iconW, iconH, cells, size(8))
  const icons = () => {
    const items = [
      { id: SETTINGS, label: 'Frame', Icon: DiskIcon, go: controlPanel },
      { id: SWITCHER, label: 'Scenes', Icon: FolderIcon, go: sceneList },
      ...(store ? [{ id: store.id, label: names[store.id], Icon: StoreIcon, go: () => open(store.id) }] : []),
      ...(files ? [{ id: files.id, label: names[files.id], Icon: FilesIcon, go: () => open(files.id) }] : []),
      ...(terminal ? [{ id: terminal.id, label: names[terminal.id], Icon: TerminalIcon, go: () => open(terminal.id) }] : []),
    ]
    return items.map((item) => {
      const cell = iconAt[item.id]
      const off = point.offset(item.id)
      const picked = point.picked.includes(item.id)
      const Icon = item.Icon
      return (
        <div
          className={`absolute left-[${cell.x + off.x}px] top-[${cell.y + off.y}px] w-[${iconW}px] h-[${iconH}px] flex flex-col items-center gap-[${px(3)}]`}
          {...point.icon(item.id, item.go)}
        >
          <Icon ink={picked ? '#ffffff' : '#000000'} paper={picked ? '#000000' : '#ffffff'} />
          <span
            className={`max-w-[${iconW}px] px-[${px(2)}] truncate text-[${px(12)}] ${picked ? 'bg-black text-white' : 'bg-white text-black'}`}
          >
            {item.label}
          </span>
        </div>
      )
    })
  }

  // The menu bar: the mark's menu, File, Scenes and Special, the clock and the
  // Application menu at the right end.
  const isOpen = (id) => wins.some((w) => w.id === id)
  const frontId = focused ? focused.id : current
  const appsHere = [store, files, terminal].filter(Boolean)
  // The Scenes menu: the frame's scenes (a category an item whose scenes open in
  // its submenu, a folder with the hierarchical menu's triangle) and the frame's
  // own apps (MenuBar: `more`, `sub`, `picked`, `onRest`).
  const scenesItems = () => {
    const rows = macRows(app)
    const pick = pickOf(app)
    const sub = openOf(app, rows)
    const keyRow = pick && pick.item < 0 ? pick.row : -1
    const rest = (r) => (e) => {
      if (e.buttons) return false
      const want = rows[r].ids ? rows[r].title : null
      if ((app.state.sub || null) === want && pick === null) return false
      frameos.setState('sub', want)
      frameos.setState('menuPick', null)
    }
    const sceneItem = (scene, r, picked) => ({
      label: names[scene.id],
      icon: isFrameApp(scene) ? null : ownIcon(scene, px(16)),
      onClick: () => open(scene.id),
      onRest: r === null ? undefined : rest(r),
      mark: isOpen(scene.id) ? 'diamond' : null,
      picked,
    })
    const items = rows.map((row, r) =>
      row.ids
        ? {
            label: row.title,
            icon: <SmallFolder />,
            more: true,
            onClick: () => (frameos.setState('sub', row.title), frameos.setState('menuPick', null)),
            onRest: rest(r),
            picked: keyRow === r,
            open: sub === r,
            sub: sub === r ? row.scenes.map((scene, i) => sceneItem(scene, null, !!pick && pick.row === r && pick.item === i)) : null,
          }
        : sceneItem(row.scene, r, keyRow === r),
    )
    const first = rows.findIndex((row) => !row.ids && isFrameApp(row.scene))
    if (first > 0) items.splice(first, 0, null)
    return items
  }
  const menus = [
    {
      id: 'mark',
      title: <Mark />,
      w: 210,
      items: [
        { label: 'About This Frame…', onClick: controlPanel },
        null,
        ...appsHere.map((scene) => ({ label: names[scene.id], onClick: () => open(scene.id), mark: isOpen(scene.id) ? 'diamond' : null })),
        { label: 'Scenes…', onClick: sceneList },
      ],
    },
    {
      id: 'file',
      title: 'File',
      w: 190,
      items: [
        { label: 'Open Scene…', onClick: sceneList },
        { label: 'Close Window', onClick: () => (focused ? close(focused.id) : frameos.setState('menu', null)), dim: !focused },
        null,
        { label: 'Get Info', onClick: frontSettings },
      ],
    },
    {
      id: 'scenes',
      title: 'Scenes',
      w: 220,
      reach: 100,
      items: menu === 'scenes' ? scenesItems() : [],
    },
    {
      id: 'special',
      title: 'Special',
      w: 200,
      items: [
        {
          label: 'Clean Up Windows',
          onClick: () => {
            frameos.setState('menu', null)
            // Bottom to top, the window in front last: the one most down and right.
            const all = winsOf(app)
            const order = all
              .slice()
              .sort((a, b) => (a.id === current) - (b.id === current) || (a.z || 0) - (b.z || 0))
              .map((w) => w.id)
            frameos.setState(
              'wins',
              all.map((w) => {
                const at = cascade(order.indexOf(w.id), w.w, w.h, deskW, deskH)
                return clamp({ ...w, ...at, max: false, snap: null }, deskW, deskH)
              }),
            )
          },
        },
        { label: full ? 'Exit Full Screen' : 'Full Screen', onClick: toggleFull, dim: !focused },
      ],
    },
    { spacer: true },
    { id: 'clock', title: clock(now, on(app.state.twentyFourHour)), onClick: controlPanel },
    {
      id: 'app',
      title: <SmallIcon id={frontId} scene={sceneOf(frontId)} />,
      right: true,
      w: 220,
      items: [
        {
          label: `Hide ${names[frontId] || 'Window'}`,
          onClick: () => (focused ? minimize(focused.id) : frameos.setState('menu', null)),
          dim: !focused,
        },
        { label: 'Hide Others', onClick: hideOthers },
        { label: 'Show All', onClick: showAll },
        null,
        ...wins.map((win) => ({
          label: names[win.id],
          icon: <SmallIcon id={win.id} scene={sceneOf(win.id)} />,
          onClick: () => focus(win.id),
          mark: win.id === current ? 'check' : null,
          dim: !!win.min,
        })),
      ],
    },
  ]

  const cover = menu ? (
    <div className="absolute inset-0" onPointerDown={() => frameos.setState('menu', null)} onClick={() => {}} />
  ) : null

  if (full) {
    // The panel is the window's. The pointer at the top edge brings the menu bar;
    // moved back over the window, it goes again, unless a menu is open.
    const peek = on(app.state.peek) || !!menu
    return (
      <div className={`relative w-full h-full bg-black text-[${px(13)}]`}>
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
        {peek ? <MenuBar app={app} menus={menus} width={width} height={height} /> : null}
      </div>
    )
  }

  const shown = wins.filter((w) => !w.min && !(focused && w.id === focused.id)).sort((a, b) => (a.z || 0) - (b.z || 0))
  if (focused) shown.push(focused)
  const hidden = hiddenUnder(shown, (w) => (w.shade ? { ...boxOf(w, deskW, deskH), h: shadeH() } : boxOf(w, deskW, deskH)))
  return (
    <div className={`relative w-full h-full ${DESKTOP} text-black text-[${px(13)}]`}>
      <div className={`absolute left-0 top-[${deskTop}px] w-[${deskW}px] h-[${deskH}px]`} {...point.desk}>
        {icons()}
        <Band band={app.state.band} />
        {shown.map(windowOf)}
        <Live draw={outline} />
      </div>
      {cover}
      <MenuBar app={app} menus={menus} width={width} height={height} corners />
    </div>
  )
}

// The Scenes menu's items (scenesItems()), as the keys walk them (cascadeKey):
// the scenes (a category's {title, ids, scenes}, its submenu, or the scenes
// themselves where none has a category), then the frame's own apps.
function macRows(app) {
  const frameApps = [storeOf(app), filesOf(app), terminalOf(app)].filter(Boolean)
  const programs = cascaded(app.frame.scenes.filter((scene) => !isFrameApp(scene))).map((row) =>
    row.title ? { title: row.title, ids: row.scenes.map((scene) => scene.id), scenes: row.scenes } : { id: row.id, scene: row },
  )
  return [...programs, ...frameApps.map((scene) => ({ id: scene.id, scene }))]
}
// Where the keys are in the Scenes menu (`menuPick`, {row, item}), and the row
// whose submenu shows (`sub`, its category's name), -1 for none.
function pickOf(app) {
  const pick = app.state.menuPick
  return pick && typeof pick === 'object' && typeof pick.row === 'number' ? pick : null
}
const openOf = (app, rows) => (app.state.sub ? rows.findIndex((row) => row.title === app.state.sub) : -1)
// In the Scenes menu, the keys and a frame's buttons walk its items and its
// submenus (cascadeKey), and Enter opens the scene picked.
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
  actions(app).open(next.go)
  return true
}

// Ctrl+F2 opens the Scenes menu (a Mac's key to the menu bar) and closes it
// again, and its arrows walk it and its submenus (menuKey), as a frame's buttons
// do while it is open (menuKeyOf: Back closes a submenu, then the menu). F11
// gives the panel to the window in front and takes it back; Escape closes a menu
// and leaves the full screen; Alt+Tab (or Cmd+Tab) brings the window before
// forward (Shift: the one at the bottom), Alt+F4 or Cmd+W closes the one in front
// and Cmd+H hides it. The scene heard the key first.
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
  if ((key === 'h' || key === 'H') && cmd) {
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
  const now = new Date()
  dress(app, THEMES, 'classic')
  // The clock changes on the minute: nothing to draw until then.
  frameos.setNextSleep(60 - now.getSeconds())
  if (Array.isArray(app.frame.scenes) && windowsOn(app)) return desktop(app, now, width, height)
  // One scene at a time: nothing else is open, nothing for another layout to open.
  if (Array.isArray(app.state.openScenes) && app.state.openScenes.length) frameos.setState('openScenes', [])
  const name = app.frame.sceneName || 'FrameOS'
  const builtIn = app.frame.systemScene === true
  const settingsOpen = builtIn && name.includes('settings')
  const frameOpen = settingsOpen && name.startsWith('Frame')
  const listOpen = builtIn && !settingsOpen
  const title = listOpen ? 'Scenes' : frameOpen ? 'Control Panels' : settingsOpen ? 'Settings' : name
  const zoomed = app.state.zoomed === true
  // Closed, the window is gone and Open Scene… opens a scene again (arrive).
  const KEYS = ['closed']
  arrive(app, KEYS)
  const closed = !builtIn && app.state.closed === true
  const menuH = size(20)
  // A built-in scene's own command, again, goes back to the scene it opened over.
  const closeBuiltIn = () => frameos.dispatch(settingsOpen ? 'sceneSettings' : 'sceneSwitcher')
  const shut = () => frameos.setState('menu', null)
  const closeWindow = builtIn ? () => (shut(), closeBuiltIn()) : () => (shut(), frameos.setState('closed', true))
  const openList = () => (shut(), reopen(app, KEYS), frameos.dispatch('sceneSwitcher', { swap: true }))
  const openSettings = () => (shut(), frameos.dispatch('sceneSettings'))
  const openFrame = () => (shut(), frameos.dispatch('sceneSettings', { page: 'frame' }))
  const toggleZoom = () => (shut(), frameos.setState('zoomed', !zoomed))
  const menus = [
    {
      id: 'mark',
      title: <Mark />,
      w: 210,
      items: [{ label: 'About This Frame…', onClick: openFrame }, null, { label: 'Scenes…', onClick: openList }],
    },
    {
      id: 'file',
      title: 'File',
      w: 190,
      items: [
        { label: 'Open Scene…', onClick: openList },
        { label: 'Close Window', onClick: closed ? shut : closeWindow, dim: closed },
        null,
        { label: 'Get Info', onClick: builtIn ? shut : openSettings, dim: builtIn },
      ],
    },
    { id: 'special', title: 'Special', w: 200, items: [{ label: zoomed ? 'Show Window' : 'Hide Window Frame', onClick: toggleZoom }] },
    { spacer: true },
    { id: 'clock', title: clock(now, on(app.state.twentyFourHour)), onClick: openFrame },
  ]
  const menu = app.state.menu || null
  return (
    <div className={`relative w-full h-full ${DESKTOP} text-black text-[${px(13)}]`}>
      <div className={`absolute left-0 top-[${menuH}px] w-full h-[${Math.max(1, height - menuH)}px] flex flex-col ${zoomed ? '' : `p-[${px(10)}]`}`}>
        {closed ? null : zoomed ? (
          <yield />
        ) : (
          <div className={`flex flex-col flex-1 min-h-0 bg-black pr-[${edge}px] pb-[${edge}px]`}>
            <div className={`flex flex-col flex-1 min-h-0 bg-white border-[${edge}px] border-black`}>
              <TitleBar
                title={title}
                active={true}
                onClose={closeWindow}
                onZoom={toggleZoom}
                onSettings={builtIn ? undefined : openSettings}
                drag={{ onDoubleClick: toggleZoom }}
              />
              <div className={`shrink-0 h-[${edge}px] bg-black`} />
              <div className="flex flex-col flex-1 min-h-0">
                <yield />
              </div>
            </div>
          </div>
        )}
      </div>
      {menu ? <div className="absolute inset-0" onPointerDown={shut} onClick={() => {}} /> : null}
      <MenuBar app={app} menus={menus} width={width} height={height} corners />
    </div>
  )
}
