// The taskbar of a desktop from 1998, below the scene it wraps. Start opens the
// scene list, the task button is the scene that is open, held in while it has the
// focus, the gear opens its settings, and the tray (signal, battery, clock) opens
// the frame's. The window around the scene is optional; the gear button at the left
// of its title bar opens the scene's settings too. Built-in scenes are drawn
// inside it too: while one shows, its own button is held in and the task button
// comes back out and takes you back to the scene.
//
// On a frame that runs its scenes side by side (app.frame.scenes is there), it is
// a desktop: every scene opened is a window, and they all run at once (on an ESP32
// as many as app.frame.windows says, and one more opened closes the one that had
// the focus longest ago), and chosen in another desktop's place (the frame page's
// Layout), it opens what that one had open. A window opens at its scene's own size (its
// settings.windowSize), else at 800x480, a 7.5-inch frame's, filling the desktop where that does not fit, where it
// covers the least of the windows open and the icons (all of it on bare desktop
// where there is room), and where it was when its scene opens again. The scene with the focus is the frame's own (the <yield />), the others
// are <Scene>s. Drag a title bar to move a window and an edge to size it, double
// click it (or its middle button) to fill the desktop, let it go at the top
// edge to fill it or at a side to take that half, and F11 or Start's "Full
// screen" gives the panel to the window in front; Escape or the pointer at the
// bottom edge brings the taskbar back. Start opens the frame's scenes, a folder
// for each category whose programs open in a submenu beside it (a click, or the
// pointer resting on it), with the scene store, Files and the terminal at its
// top where the frame has them, and the desktop's icons (a double click) the
// frame's own apps: Programs
// (the scene list), those three and Control Panel; a rectangle drawn on the
// desktop picks the icons it touches, and a drag puts what is picked elsewhere on
// the desktop's grid, where it stays. The taskbar lists the windows
// open, Alt+Tab goes between them. The Windows key, Ctrl+Escape, Cmd+Space or
// Alt+F1 opens Start from a keyboard, and the arrows (Right into a submenu, Left
// out of it), Enter and Escape pick from it, as a frame's buttons do. "Show
// window bar" off, the windows have their borders and no title bars. The gear button at the left of a scene's title bar opens its
// settings, bringing the window forward first. The frame's own scenes are windows
// too: each scene's settings ("Clock Properties", one window a scene, several open
// at once), the frame's ("Control Panel", one window: Start, the tray, the gear in
// a scene's settings) and the scene list open in a window of their own over the scene,
// stay open while another window has the focus, and close when they go back by
// themselves (Save, Cancel, a scene picked). Their title bars have a plain icon.
const pad = (n) => String(n).padStart(2, '0')
const on = (value) => value === true || value === 'true'

// The frame's own scenes (the contract's `scenes.settings` and `scenes.switcher`),
// and the command that opens each, which also sends it back.
const SETTINGS = 'system/sceneSettings'
// On a desktop every scene's settings are a scene of their own, this and the
// scene's id (the contract's `scenes.settingsWindow`); the plain id is the frame's
// page, Control Panel.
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

// Raised as a button is (light at the top left, dark at the bottom right, two
// lines each), sunk as a field is, and etched as a group's line.
const RAISED = [
  'bg-[#c0c0c0] active:bg-[#909090] border-t-1 border-l-1 border-white active:border-black',
  'border-b-1 border-r-1 border-black active:border-white',
  'border-b-1 border-r-1 border-[#808080] active:border-[#dfdfdf]',
]
const SUNK = ['border-t-1 border-l-1 border-[#808080]', 'border-b-1 border-r-1 border-white', 'border-t-1 border-l-1 border-black']
const THEMES = {
  standard: {
    page: 'bg-[#c0c0c0] text-black',
    bar: 'border-b-1 border-[#808080]',
    button: RAISED,
    primary: ['border-1 border-black', ...RAISED],
    selected: ['bg-[#e4e4e4] border-t-1 border-l-1 border-black', 'border-b-1 border-r-1 border-white', 'border-t-1 border-l-1 border-[#808080]'],
    field: [...SUNK, 'bg-white text-black border-b-1 border-r-1 border-[#dfdfdf] placeholder:text-[#808080]'],
    option: 'active:bg-[#000080] active:text-white',
    picked: 'bg-[#000080] text-white',
    switch: [...SUNK, 'bg-white'],
    switchOn: [...SUNK, 'bg-[#000080]'],
    knob: RAISED.slice(0, 2),
    knobOn: RAISED.slice(0, 2),
    muted: 'text-[#404040]',
    card: ['border-t-1 border-l-1 border-[#808080]', 'border-b-1 border-r-1 border-white', 'border-t-1 border-l-1 border-white', 'border-b-1 border-r-1 border-[#808080]'],
    tile: RAISED,
    tileLit: ['border-1 border-black', ...RAISED],
    accent: 'bg-[#000080]',
    keyboard: 'bg-[#c0c0c0] text-black border-t-1 border-white',
    key: RAISED,
    keyMod: RAISED,
    keyLit: ['bg-[#e4e4e4] border-t-1 border-l-1 border-black', 'border-b-1 border-r-1 border-white', 'border-t-1 border-l-1 border-[#808080]'],
  },
}

// Sizes are pixels of the desktop's own, smaller in proportion under 480, which has
// no room for them. The frame's render scale makes them larger (automatic: 2 on a
// 4K screen or a 10" e-paper), which a size given as a share of the panel could not
// do, so the desktop grows no larger by itself.
let zoom = 1
let edge = 1 // the bevels' width
const len = (n) => Math.round(n * zoom * 10) / 10
const px = (n) => `${len(n)}px`

function clock(now, twentyFour) {
  const minutes = pad(now.getMinutes())
  if (twentyFour) return `${pad(now.getHours())}:${minutes}`
  return `${now.getHours() % 12 || 12}:${minutes} ${now.getHours() < 12 ? 'AM' : 'PM'}`
}

// A box has one border color, so a bevel is three boxes inside each other.
// Pressed, the three boxes swap their light and dark edges: the button goes in.
const Raised = ({ className = '', onClick, children }) => (
  <div className={`flex bg-[#c0c0c0] active:bg-[#909090] border-t-${edge} border-l-${edge} border-white active:border-black ${className}`} onClick={onClick}>
    <div className={`flex flex-1 min-w-0 border-b-${edge} border-r-${edge} border-black active:border-white`}>
      <div className={`flex flex-1 min-w-0 items-center gap-[${px(5)}] px-[${px(6)}] border-b-${edge} border-r-${edge} border-[#808080] active:border-[#dfdfdf]`}>
        {children}
      </div>
    </div>
  </div>
)

const Sunken = ({ className = '', onClick, children }) => (
  <div className={`flex border-t-${edge} border-l-${edge} border-[#808080] active:border-black ${className}`} onClick={onClick}>
    <div className={`flex flex-1 min-w-0 border-b-${edge} border-r-${edge} border-white`}>
      <div className={`flex flex-1 min-w-0 items-center gap-[${px(6)}] px-[${px(6)}]`}>{children}</div>
    </div>
  </div>
)

// A button that stays in while what it stands for is open.
const Toggle = ({ pressed, className = '', onClick, children }) =>
  pressed ? (
    <Sunken className={`bg-[#e4e4e4] active:bg-[#909090] ${className}`} onClick={onClick}>
      {children}
    </Sunken>
  ) : (
    <Raised className={className} onClick={onClick}>
      {children}
    </Raised>
  )

const Logo = () => (
  <svg viewBox="0 0 46 54" className={`w-[${px(20)}] h-[${px(23)}]`}>
    <path fill="#111418" d="M0 0H46V5H5V30H0ZM26 49H41V32H46V54H26Z" />
    <rect x="7" y="36" width="12" height="11" rx="1.4" fill="#1c7c66" />
    <rect x="20" y="24" width="12" height="11" rx="1.4" fill="#8baa3a" />
    <rect x="33" y="12" width="12.5" height="11.5" rx="1.4" fill="#c8a247" />
  </svg>
)

const WindowIcon = () => (
  <svg viewBox="0 0 16 16" className={`w-[${px(16)}] h-[${px(16)}]`}>
    <rect x="0.5" y="1.5" width="15" height="13" fill="#ffffff" stroke="#000000" />
    <rect x="1" y="2" width="14" height="3" fill="#000080" />
  </svg>
)

const Gear = ({ size = 18 }) => (
  <svg viewBox="0 0 48 48" className={`w-[${px(size)}] h-[${px(size)}]`}>
    <path
      fill="#404040"
      d="M20 9L21 3L27 3L28 9L32 11L36 7L41 12L37 16L39 20L45 21L45 27L39 28L37 32L41 36L36 41L32 37L28 39L27 45L21 45L20 39L16 37L12 41L7 36L11 32L9 28L3 27L3 21L9 20L11 16L7 12L12 7L16 11ZM17 24a7 7 0 1 0 14 0a7 7 0 1 0 -14 0Z"
    />
  </svg>
)

// A prompt in a black window: the terminal.
const TerminalIcon = ({ size = 16 }) => (
  <svg viewBox="0 0 16 16" className={`w-[${px(size)}] h-[${px(size)}]`}>
    <rect x="0.5" y="1.5" width="15" height="13" fill="#000000" stroke="#808080" />
    <path fill="none" stroke="#c0c0c0" strokeWidth="1.4" d="M3 5L6 8L3 11M7.5 11.5H12" />
  </svg>
)

// The scene store: a shopping bag.
const StoreIcon = ({ size = 16 }) => (
  <svg viewBox="0 0 24 24" className={`w-[${px(size)}] h-[${px(size)}]`}>
    <path fill="#1084d0" stroke="#000000" strokeWidth="1.2" strokeLinejoin="round" d={BAG} />
  </svg>
)

// The gear on a title bar's button, black like the other buttons' glyphs.
const GearGlyph = () => (
  <svg viewBox="0 0 48 48" className={`w-[${px(12)}] h-[${px(12)}]`}>
    <path
      fill="#000000"
      d="M20 9L21 3L27 3L28 9L32 11L36 7L41 12L37 16L39 20L45 21L45 27L39 28L37 32L41 36L36 41L32 37L28 39L27 45L21 45L20 39L16 37L12 41L7 36L11 32L9 28L3 27L3 21L9 20L11 16L7 12L12 7L16 11ZM17 24a7 7 0 1 0 14 0a7 7 0 1 0 -14 0Z"
    />
  </svg>
)

// The title bar's small buttons.
const TitleButton = ({ onClick, children }) => (
  <div className={`flex bg-[#c0c0c0] active:bg-[#909090] border-t-${edge} border-l-${edge} border-white active:border-black`} onClick={onClick}>
    <div className={`flex border-b-${edge} border-r-${edge} border-black active:border-white`}>
      <div className={`flex items-center justify-center w-[${px(20)}] h-[${px(16)}] border-b-${edge} border-r-${edge} border-[#808080] active:border-[#dfdfdf]`}>
        {children}
      </div>
    </div>
  </div>
)

const MaximizeGlyph = () => (
  <svg viewBox="0 0 10 10" className={`w-[${px(9)}] h-[${px(9)}]`}>
    <rect x="0.5" y="0.5" width="9" height="9" fill="none" stroke="#000000" />
    <rect x="0" y="0" width="10" height="2.4" fill="#000000" />
  </svg>
)

// Two windows, one behind the other: the window is maximized, and this sizes it back.
const RestoreGlyph = () => (
  <svg viewBox="0 0 10 10" className={`w-[${px(9)}] h-[${px(9)}]`}>
    <path fill="none" stroke="#000000" d="M2.5 2.5V0.5H9.5V6.5H7.5" />
    <rect x="2.5" y="0" width="7.5" height="1.6" fill="#000000" />
    <rect x="0.5" y="3.5" width="7" height="6" fill="none" stroke="#000000" />
    <rect x="0" y="3" width="8" height="1.6" fill="#000000" />
  </svg>
)

const CloseGlyph = () => (
  <svg viewBox="0 0 10 10" className={`w-[${px(9)}] h-[${px(9)}]`}>
    <path fill="none" stroke="#000000" strokeWidth="1.8" d="M1 1L9 9M9 1L1 9" />
  </svg>
)

const MinimizeGlyph = () => (
  <svg viewBox="0 0 10 10" className={`w-[${px(9)}] h-[${px(9)}]`}>
    <rect x="1" y="7.5" width="6" height="2" fill="#000000" />
  </svg>
)

// A window's title bar: the window in front's is blue, the others' gray. A scene's
// has a button with a gear where the icon goes, which opens its settings
// (`onSettings`); a built-in scene's keeps its plain icon.
const TitleBar = ({ title, icon = <WindowIcon />, active = true, maximized = false, onSettings, onMinimize, onMaximize, onClose, ...drag }) => (
  <div
    className={`flex items-center h-[${px(24)}] gap-[${px(3)}] px-[${px(3)}] bg-gradient-to-r ${active ? 'from-[#000080] to-[#1084d0] text-white' : 'from-[#808080] to-[#b5b5b5] text-[#c0c0c0]'}`}
    {...drag}
  >
    {onSettings ? (
      <TitleButton onClick={onSettings}>
        <GearGlyph />
      </TitleButton>
    ) : (
      icon
    )}
    <span className="flex-1 font-bold truncate">{title}</span>
    <TitleButton onClick={onMinimize}>
      <MinimizeGlyph />
    </TitleButton>
    <TitleButton onClick={onMaximize}>{maximized ? <RestoreGlyph /> : <MaximizeGlyph />}</TitleButton>
    <TitleButton onClick={onClose}>
      <CloseGlyph />
    </TitleButton>
  </div>
)

// A window's borders: four bevels, three pixels of gray inside them. `className`
// places it; `frame` are its own handlers (a press on the border sizes it).
const Frame = ({ className = '', frame = {}, children }) => (
  <div className={`flex flex-col bg-[#c0c0c0] border-t-${edge} border-l-${edge} border-[#dfdfdf] ${className}`} {...frame}>
    <div className={`flex flex-col flex-1 min-h-0 border-b-${edge} border-r-${edge} border-black`}>
      <div className={`flex flex-col flex-1 min-h-0 border-t-${edge} border-l-${edge} border-white`}>
        <div className={`flex flex-col flex-1 min-h-0 gap-[${px(2)}] p-[${px(2)}] border-b-${edge} border-r-${edge} border-[#808080]`}>
          {children}
        </div>
      </div>
    </div>
  </div>
)

// A window of the desktop where its state puts it, or where the drag of it under
// way (`drag`, its press's time) has it now: a move sets the window's own signal
// (`liveOf`), and only this runs again, not get(), which on an ESP32-S3 is a
// desktop's whole JavaScript (150 to 230 ms a move on an 800x480 board). The
// drag's end puts the box in the state, and a signal left from a drag before is
// no box of this one's.
const live = {}
const liveOf = (id) => live[id] || (live[id] = signal(null))
// The drag under way, a move or a size ({id, mode, t, x, y, from, own, docked,
// at}): a signal, not the state, so a press runs no get() (a desktop's whole
// JavaScript, 150 to 230 ms on an 800x480 ESP32-S3); the windows and the outline
// read it. Let go, the window's place goes into the state.
const dragging = signal(null)
// What reads the drag under way, a component of its own: only it runs again.
const Live = ({ draw }) => draw()
// The window's frame and what it holds, read again only when they changed: a
// move runs Placed and nothing under it (on an ESP32-S3 the window's whole tree
// was read again at every move).
const Framed = memo(Frame)
const Placed = ({ id, box, resize = '', frame, children }) => {
  const d = dragging.value
  const drag = d && d.mode === 'move' && d.id === id ? d.t || 0 : 0
  const moved = liveOf(id).value
  const at = drag && moved && moved.drag === drag ? moved.box : box
  return (
    <div className={`absolute flex left-[${at.x}px] top-[${at.y}px] w-[${at.w}px] h-[${at.h}px]`}>
      <Framed className={`flex-1 min-w-0${resize}`} frame={frame}>
        {children}
      </Framed>
    </div>
  )
}

// A window around the scene: its borders, and a title bar with the scene's name.
const Window = ({ title, icon, onSettings, onMinimize, onClose, children }) => (
  <Frame className="flex-1 min-h-0">
    <TitleBar title={title} icon={icon} onSettings={onSettings} onMinimize={onMinimize} onClose={onClose} />
    <div className="flex flex-col flex-1 min-h-0">{children}</div>
  </Frame>
)

// Four bars for the Wi-Fi signal, nothing on a frame that cannot tell.
function Signal({ rssi }) {
  if (rssi === null) {
    // On no network: the bars grey, a cross over them.
    return (
      <svg viewBox="0 0 18 15" className={`w-[${px(18)}] h-[${px(15)}]`}>
        {[6, 9, 12, 15].map((height, i) => (
          <rect x={i * 5} y={15 - height} width={3} height={height} fill="#808080" />
        ))}
        <path d="M1 1L6 6M6 1L1 6" fill="none" stroke="#c00000" strokeWidth={1.6} />
      </svg>
    )
  }
  if (typeof rssi !== 'number') return null
  const level = rssi >= -55 ? 4 : rssi >= -65 ? 3 : rssi >= -75 ? 2 : 1
  return (
    <div className={`flex items-end gap-[${px(2)}] h-[${px(15)}]`}>
      {[6, 9, 12, 15].map((height, i) => (
        <div className={`w-[${px(3)}] h-[${px(height)}] ${i < level ? 'bg-black' : 'bg-[#808080]'}`} />
      ))}
    </div>
  )
}

function Battery({ percent }) {
  if (typeof percent !== 'number') return null
  return (
    <svg viewBox="0 0 22 12" className={`w-[${px(22)}] h-[${px(12)}]`}>
      <rect x="0.5" y="0.5" width="18" height="11" fill="none" stroke="#000000" />
      <rect x="19" y="4" width="3" height="4" fill="#000000" />
      <rect x="2" y="2" width={(15 * percent) / 100} height="8" fill={percent > 15 ? '#000000' : '#800000'} />
    </svg>
  )
}

const Tray = ({ app, now, onClick = () => frameos.dispatch('sceneSettings', { page: 'frame' }) }) => (
  <Sunken className="shrink-0 active:bg-[#909090]" onClick={onClick}>
    <Signal rssi={app.frame.wifiRssi} />
    <Battery percent={app.frame.batteryPercent} />
    <span className="whitespace-nowrap">{clock(now, on(app.state.twentyFourHour))}</span>
  </Sunken>
)

// The gray bar along the bottom: Start, what is open, the tray.
const Taskbar = ({ className = '', children }) => (
  <div className={`bg-[#c0c0c0] border-t-${edge} border-[#dfdfdf] ${className}`}>
    <div className={`flex items-stretch h-[${px(40)}] gap-[${px(4)}] p-[${px(3)}] border-t-${edge} border-white`}>{children}</div>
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
// icons and icons being dragged; `full`, `menu`, `peek` and `drag`, a move or a
// size in progress; `menuPick`, where in Start the keys are ({row, item}), and
// `sub`, the category whose submenu shows. Kept on disk, in a field:
// `iconSpots`, where the icons are.

const winsOf = (app) => (Array.isArray(app.state.wins) ? app.state.wins : [])
const topZ = (wins) => wins.reduce((z, w) => Math.max(z, w.z || 0), 0)

function clamp(win, deskW, deskH) {
  const minW = Math.min(deskW, Math.round(160 * zoom))
  const minH = Math.min(deskH, Math.round(100 * zoom))
  win.w = Math.round(Math.max(minW, Math.min(win.w, deskW)))
  win.h = Math.round(Math.max(minH, Math.min(win.h, deskH)))
  // A title bar stays where the pointer can get at it.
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

function placed(app, id, wins, deskW, deskH, clear) {
  const win = { id, z: topZ(wins) + 1 }
  // Where it was when it closed, if it was open before.
  const kept = boxesOf(app)[id]
  if (kept) return clamp({ ...kept, ...win }, deskW, deskH)
  // Otherwise its scene's size, its borders and title bar around it, all of it
  // on the desktop and as little of it as can be over the windows open and the
  // icons (freeSpot).
  const size = ownSize(app, id)
  const shown = wins.filter((other) => !other.min)
  // A scene's own size that does not fit is made smaller, its shape kept, once
  // another window is open: the first one still fills the desktop, below.
  const room = size.own ? Math.min((deskW - (4 * edge + Math.round(4 * zoom))) / size.w, (deskH - (4 * edge + Math.round(30 * zoom))) / size.h) : 1
  const shrink = room >= 1 || !shown.length ? 1 : 0.85 * room
  const w = Math.round(size.w * shrink) + 4 * edge + Math.round(4 * zoom)
  const h = Math.round(size.h * shrink) + 4 * edge + Math.round(30 * zoom)
  // Where it does not fit, the first window fills the desktop, which is what the
  // frame looked like before anything else was opened, and the next ones take
  // most of it.
  const fits = w <= deskW && h <= deskH
  const box = fits ? { w, h } : { w: Math.round(deskW * 0.62), h: Math.round(deskH * 0.62) }
  const boxes = shown.map((other) => boxOf(other, deskW, deskH))
  const at = freeSpot(box.w, box.h, { x: 0, y: 0, w: deskW, h: deskH }, boxes, clear, Math.round(28 * zoom), Math.round(8 * zoom))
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
function opened(app, names, titleOf, deskW, deskH, width, height, clear) {
  const wins = []
  const desk = { x: 0, y: 0 }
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

// Where a window is drawn: its own box, the whole desktop, or a half of it.
function boxOf(win, deskW, deskH) {
  const half = Math.round(deskW / 2)
  if (win.max) return { x: 0, y: 0, w: deskW, h: deskH }
  if (win.snap === 'l') return { x: 0, y: 0, w: half, h: deskH }
  if (win.snap === 'r') return { x: half, y: 0, w: deskW - half, h: deskH }
  return { x: win.x, y: win.y, w: win.w, h: win.h }
}

// What a press, a key or the Start menu does to the windows. Each one reads the
// state afresh: a drag's moves come faster than renders.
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
  // A scene's settings, from the gear on its title bar: a window of their own,
  // opened over the scene's window brought forward first; open already, that
  // window comes forward as it was left.
  const sceneSettings = (id) => {
    frameos.setState('menu', false)
    if (windowOf(settingsOf(id))) return focus(settingsOf(id))
    if (id !== showing()) go(id)
    frameos.dispatch('sceneSettings', {})
    frameos.setState('asked', settingsOf(id))
  }
  // The frame's settings, one window: Start's Control Panel, the tray, the gear in
  // a scene's settings.
  const controlPanel = () => {
    frameos.setState('menu', false)
    if (windowOf(SETTINGS)) return focus(SETTINGS)
    overAScene()
    frameos.dispatch('sceneSettings', { page: 'frame' })
    frameos.setState('asked', SETTINGS)
  }
  // The desktop's Programs: the scene list, one window.
  const programs = () => {
    frameos.setState('menu', false)
    if (windowOf(SWITCHER)) return focus(SWITCHER)
    overAScene()
    frameos.dispatch('sceneSwitcher')
    frameos.setState('asked', SWITCHER)
  }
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
  return { update, focus, open, sceneSettings, controlPanel, programs, minimize, close, toggleMax, toggleFull, cycle }
}

// A scene on the desktop: a picture in a frame.
const SceneIcon = ({ size = 32 }) => (
  <svg viewBox="0 0 32 32" className={`w-[${px(size)}] h-[${px(size)}]`}>
    <rect x="1" y="3" width="30" height="26" fill="#8b5a2b" stroke="#000000" />
    <rect x="5" y="7" width="22" height="18" fill="#87ceeb" stroke="#3b2410" />
    <path fill="#2e8b57" d="M5 25L12 15L17 21L21 17L27 25Z" />
    <circle cx="22" cy="11" r="2.5" fill="#ffd700" />
  </svg>
)

// The scene list on the desktop: a folder.
const FolderIcon = ({ size = 32 }) => (
  <svg viewBox="0 0 32 32" className={`w-[${px(size)}] h-[${px(size)}]`}>
    <path fill="#c8a000" stroke="#000000" d="M2.5 7.5H12.5L15 10H29.5V27.5H2.5Z" />
    <path fill="#ffe680" stroke="#000000" d="M2.5 12.5H29.5V27.5H2.5Z" />
  </svg>
)

// A built-in scene's window has the gear, the frame's own apps this desktop's
// drawings of them (the store's bag, Files' picture, the terminal's prompt) even
// when they have an icon of their own, a scene with an icon of its own that one
// (ownIcon), and the others the window.
let storeId = null
let filesId = null
let terminalId = null
let frameScenes = []
function iconOf(id) {
  if (isSystem(id)) return <Gear />
  if (id === storeId) return <StoreIcon />
  if (id === filesId) return <SceneIcon size={16} />
  if (id === terminalId) return <TerminalIcon />
  return ownIcon(frameScenes.find((scene) => scene.id === id), px(16)) || <WindowIcon />
}

// What a built-in scene's window is called before it has shown its page here.
const titleOf = (id, names) => {
  const scene = settingsFor(id)
  if (scene) return `${names[scene] || scene} Properties`
  return id === SWITCHER ? 'Programs' : 'Control Panel'
}

// What a built-in scene's window is called, by the page it shows.
function systemTitle(app, names) {
  const scene = settingsFor(app.frame.sceneId)
  if (scene) return `${names[scene] || app.state.openedOver || scene} Properties`
  if (app.frame.sceneId === SWITCHER) return 'Programs'
  const page = app.frame.sceneName
  if (page === 'Frame settings') return 'Control Panel'
  if (page === 'Layout settings') return 'Display Properties'
  return app.state.openedOver ? `${app.state.openedOver} Properties` : 'Properties'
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
  storeId = store ? store.id : null
  filesId = files ? files.id : null
  terminalId = terminal ? terminal.id : null
  frameScenes = app.frame.scenes
  const frameApps = [store, files, terminal].filter(Boolean)
  const programs = app.frame.scenes.filter((scene) => !isFrameApp(scene))
  const taskH = Math.round(40 * zoom) + 2 * edge
  const deskW = width
  const deskH = Math.max(1, height - taskH)
  // The desktop's icons (icons()): Programs, the frame's own apps and Control
  // Panel, in columns from the top left, or where each was dragged to on that
  // grid (arranged). A new window keeps clear of them where it can.
  const iconW = Math.round(80 * zoom)
  const iconH = Math.round(72 * zoom)
  const perColumn = Math.max(1, Math.floor((deskH - 8 * zoom) / iconH))
  const iconIds = [SWITCHER, ...frameApps.map((scene) => scene.id), SETTINGS]
  const cells = []
  const columns = Math.max(Math.floor((deskW - 8 * zoom) / iconW), Math.ceil(iconIds.length / perColumn))
  for (let c = 0; c < columns; c++)
    for (let r = 0; r < perColumn; r++)
      cells.push({ key: `${c}:${r}`, x: Math.round(8 * zoom + c * iconW), y: Math.round(8 * zoom + r * iconH) })
  const iconAt = arranged(iconIds, spotsOf(app), cells)
  const clear = iconColumns(iconAt, iconW, iconH)

  // Whatever brought a scene forward (a window, Start, an icon, the scene list, a
  // button, the API), its window is open and on top, and the one it took the
  // focus from is next below it. A built-in scene's window is named by what it
  // shows while it has the focus, and closes once it has gone back by itself: the
  // focus left it for a scene, and not because this layout moved it. One that
  // opened another (the gear in a scene's settings opening Control Panel) did not
  // go back, and stays open.
  // A layout just chosen in another desktop's place has no windows of its own yet:
  // it opens what that one had open.
  const fresh = !Array.isArray(app.state.wins)
  const saved = refit(app, fresh ? opened(app, names, titleOf, deskW, deskH, width, height, clear) : winsOf(app), fresh, deskW, deskH)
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
  keepPlaces(app, wins, { x: 0, y: 0 }, width, height)
  for (const win of wins) if (isSystem(win.id)) names[win.id] = win.title || titleOf(win.id, names)

  const focused = wins.find((w) => w.id === current && !w.min)
  const full = !!focused && on(app.state.full)
  const startMenu = on(app.state.menu)
  // Start opens at the top of its programs.
  if (!startMenu) menuScroll = 0
  const { update, focus, open, sceneSettings, controlPanel, programs: sceneList, minimize, close, toggleMax, toggleFull } =
    actions(app)

  // A press on a title bar moves the window, one on its border sizes it from
  // that edge; the moves that follow are captured by what was pressed. Let go
  // at the top of the desktop, a moved window fills it, at the left or right
  // edge it takes that half; dragged away again, it has its own size back.
  const startDrag = (drawn, mode) => (e) => {
    if (app.state.picked) frameos.setState('picked', null)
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
      const y = e.y / scale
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
  // "Show window bar" off, a window has no title bar, only its border: its top
  // edge, where the bar was, moves it (a double click there fills the desktop
  // and back), its other edges and its corners size it, and the taskbar brings
  // it forward and puts it away.
  const bars = app.state.showWindowBar !== false && app.state.showWindowBar !== 'false'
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
        resize={win.max ? '' : ` cursor-resize-[${corner}px]`}
        frame={win.max && bars ? { onPointerDown: () => false } : sizing(win)}
      >
        {bars ? (
          <TitleBar
            title={names[win.id]}
            icon={iconOf(win.id)}
            active={active}
            maximized={win.max}
            onSettings={isSystem(win.id) ? undefined : () => sceneSettings(win.id)}
            onMinimize={() => minimize(win.id)}
            onMaximize={() => toggleMax(win.id)}
            onClose={() => close(win.id)}
            {...moving(win)}
          />
        ) : null}
        <div className="relative flex flex-col flex-1 min-h-0">
          {active ? <yield /> : hidden.has(win.id) ? null : <Scene id={win.id} />}
          {/* A press on a window behind brings it forward, and is only that. */}
          {active ? null : <div className="absolute inset-0" onPointerDown={() => focus(win.id)} />}
        </div>
      </Placed>
    )
  }

  // Where a window let go now would go: its outline, four bars, over the windows.
  const outline = () => {
    const drag = dragging.value
    if (!drag || drag.mode !== 'move' || !drag.at || drag.docked) return null
    const b = boxOf({ max: drag.at === 'max', snap: drag.at }, deskW, deskH)
    const t = Math.max(2, Math.round(3 * zoom))
    const bar = (x, y, w, h) => <div className={`absolute left-[${x}px] top-[${y}px] w-[${w}px] h-[${h}px] bg-[#404040]`} />
    return [bar(b.x, b.y, b.w, t), bar(b.x, b.y + b.h - t, b.w, t), bar(b.x, b.y, t, b.h), bar(b.x + b.w - t, b.y, t, b.h)]
  }

  // The icons on the desktop (arranged): a click picks one, a double click opens
  // it, a rectangle drawn around some picks those, and a drag moves what is
  // picked (iconPointer).
  const point = iconPointer(app, iconAt, iconW, iconH, cells, Math.round(8 * zoom))
  const icons = () => {
    // The frame's own apps, not its scenes (Start has those): the scene list, the
    // store, Files and the terminal where the frame has them, and
    // the frame's settings.
    const items = [
      { id: SWITCHER, label: 'Programs', icon: <FolderIcon />, go: sceneList },
      ...(store ? [{ id: store.id, label: names[store.id], icon: <StoreIcon size={32} />, go: () => open(store.id) }] : []),
      ...(files ? [{ id: files.id, label: names[files.id], icon: <SceneIcon />, go: () => open(files.id) }] : []),
      ...(terminal ? [{ id: terminal.id, label: names[terminal.id], icon: <TerminalIcon size={32} />, go: () => open(terminal.id) }] : []),
      { id: SETTINGS, label: 'Control Panel', icon: <Gear size={32} />, go: controlPanel },
    ]
    return items.map((item) => {
      const cell = iconAt[item.id]
      const off = point.offset(item.id)
      const picked = point.picked.includes(item.id)
      return (
        <div
          className={`absolute left-[${cell.x + off.x}px] top-[${cell.y + off.y}px] w-[${iconW}px] h-[${iconH}px] flex flex-col items-center gap-[${px(4)}]`}
          {...point.icon(item.id, item.go)}
        >
          {item.icon}
          <span
            className={`max-w-[${iconW}px] px-[${px(2)}] truncate text-white text-[${px(13)}] ${picked ? 'bg-[#000080]' : ''}`}
          >
            {item.label}
          </span>
        </div>
      )
    })
  }

  if (full) {
    // The panel is the window's. The pointer at the bottom edge peeks at the
    // taskbar; moved back over the window, the taskbar goes again, unless Start
    // is open over it.
    const peek = on(app.state.peek) || startMenu
    return (
      <div className="relative w-full h-full bg-[#008080] text-black">
        <div className="absolute inset-0 flex flex-col">
          <yield />
        </div>
        {!peek ? (
          <div className="absolute left-0 bottom-0 w-full h-[2px]" onPointerMove={() => frameos.setState('peek', true)} />
        ) : startMenu ? null : (
          <div className={`absolute left-0 top-0 w-full h-[${deskH}px]`} onPointerMove={() => frameos.setState('peek', false)} />
        )}
        {startMenu ? <div className="absolute inset-0" onPointerDown={() => frameos.setState('menu', false)} onClick={() => {}} /> : null}
        {startMenu ? menu() : null}
        {peek ? bar() : null}
      </div>
    )
  }

  const shown = wins.filter((w) => !w.min && !(focused && w.id === focused.id)).sort((a, b) => (a.z || 0) - (b.z || 0))
  if (focused) shown.push(focused)
  const hidden = hiddenUnder(shown, (w) => boxOf(w, deskW, deskH))
  return (
    <div className={`relative flex flex-col w-full h-full bg-[#008080] text-black text-[${px(16)}]`}>
      <div className="relative flex-1 min-h-0" {...point.desk}>
        {icons()}
        <Band band={app.state.band} />
        {shown.map(windowOf)}
        <Live draw={outline} />
      </div>
      {startMenu ? <div className="absolute inset-0" onPointerDown={() => frameos.setState('menu', false)} onClick={() => {}} /> : null}
      {startMenu ? menu() : null}
      {bar()}
    </div>
  )

  function bar() {
    const taskW = Math.round(Math.min(160 * zoom, Math.max(48 * zoom, (width - 220 * zoom) / Math.max(1, wins.length))))
    return (
      <Taskbar className={full ? 'absolute left-0 bottom-0 w-full' : ''}>
        <Toggle pressed={startMenu} className="shrink-0" onClick={() => toggleStart(app)}>
          <Logo />
          <span className="font-bold whitespace-nowrap">Start</span>
        </Toggle>
        <div className={`flex flex-1 min-w-0 gap-[${px(4)}]`}>
          {wins.map((win) => {
            const front = win.id === current && !win.min
            return (
              <Toggle
                pressed={front}
                className={`w-[${taskW}px] min-w-0`}
                onClick={() => (front ? minimize(win.id) : focus(win.id))}
              >
                {iconOf(win.id)}
                <span className="flex-1 font-bold truncate">{names[win.id]}</span>
              </Toggle>
            )
          })}
        </div>
        <Tray app={app} now={now} onClick={controlPanel} />
      </Taskbar>
    )
  }

  function menu() {
    // The row the keys are on (startRows()) is lit as the one under the pointer
    // is, and while it is, the pointer lights none: one row is lit, as in Windows.
    // A category whose submenu shows stays lit beside it. The pointer moved over
    // the menu has the rows back.
    const rows = startRows(app)
    const pick = pickOf(app)
    const sub = openOf(app, rows)
    const keyRow = pick && pick.item < 0 ? pick.row : -1
    const lit = pick === null ? 'hover:bg-[#000080] hover:text-white' : ''
    const Item = ({ onClick, onPointerMove, picked, children }) => (
      <div
        className={`flex items-center gap-[${px(8)}] h-[${px(30)}] px-[${px(8)}] ${picked ? 'bg-[#000080] text-white' : lit}`}
        onClick={onClick}
        onPointerMove={onPointerMove}
      >
        {children}
      </div>
    )
    const Rule = () => (
      <div className={`flex flex-col py-[${px(3)}]`}>
        <div className={`h-[${edge}px] bg-[#808080]`} />
        <div className={`h-[${edge}px] bg-white`} />
      </div>
    )
    // Start's rows: the frame's own apps, the programs (a folder a category, or
    // the scenes where none has one), Full screen and Control Panel.
    const first = frameApps.length
    const shelf = rows.slice(first, rows.length - 2)
    const menuW = Math.round(Math.min(width - 8 * zoom, 240 * zoom))
    // The frame's own apps on top, as an update service was, over a rule; the
    // programs under them scroll where they do not fit.
    const whole = Math.round((30 * (shelf.length + 2 + first) + 22 + (first ? 8 : 0)) * zoom)
    const menuH = Math.min(Math.round(deskH - 8 * zoom), whole)
    // The row picked kept in sight in the programs' box: as tall as the menu less
    // its bevels, padding, rules and the rows above and below it, scrolled from
    // where it was left as little as shows the row.
    const rule = 2 * len(3) + 2 * edge
    const boxH = menuH - 4 * edge - 2 * len(2) - (first + 2) * len(30) - (first ? 2 : 1) * rule
    const inBox = (row) => row >= first && row < first + shelf.length
    if (inBox(keyRow)) menuScroll = inSight(menuScroll, (keyRow - first) * len(30), len(30), boxH)
    // The pointer resting on a row opens its submenu, or closes the one open, where
    // every row shows (a row that takes the pointer's moves would hold a finger
    // that drags the list) and the panel is quick enough to follow it.
    const hovers = whole <= menuH && app.frame.fast !== false
    const rest = (row) =>
      hovers
        ? (e) => {
            if (e.buttons) return false
            const want = rows[row].ids ? rows[row].title : null
            if ((app.state.sub || null) === want && pick === null) return false
            frameos.setState('sub', want)
            frameos.setState('menuPick', null)
          }
        : undefined
    const toSub = (row) => () => {
      frameos.setState('sub', rows[row].title)
      frameos.setState('menuPick', null)
    }
    const Arrow = ({ on: shown }) => (
      <svg viewBox="0 0 4 7" className={`shrink-0 w-[${px(4)}] h-[${px(7)}]`}>
        <path d="M0 0L4 3.5L0 7Z" fill={shown ? '#ffffff' : '#000000'} />
      </svg>
    )
    const row = (r) => {
      const item = rows[r]
      if (item.ids)
        return (
          <Item onClick={toSub(r)} onPointerMove={rest(r)} picked={keyRow === r || sub === r}>
            <FolderIcon size={16} />
            <span className="flex-1 truncate">{item.title}</span>
            <Arrow on={keyRow === r || sub === r} />
          </Item>
        )
      if (item.id === FULL_ROW)
        return (
          <Item onClick={toggleFull} onPointerMove={rest(r)} picked={keyRow === r}>
            <MaximizeGlyph />
            <span className="flex-1 truncate">Full screen</span>
          </Item>
        )
      if (item.id === PANEL_ROW)
        return (
          <Item onClick={controlPanel} onPointerMove={rest(r)} picked={keyRow === r}>
            <Gear />
            <span className="flex-1 truncate">Control Panel</span>
          </Item>
        )
      return (
        <Item onClick={() => open(item.id)} onPointerMove={rest(r)} picked={keyRow === r}>
          {r < first ? iconOf(item.id) : ownIcon(item.scene, px(16)) || <WindowIcon />}
          <span className="flex-1 truncate">{names[item.id] || item.id}</span>
        </Item>
      )
    }
    const top = Math.round(height - (taskH - edge) - menuH)
    // The menu takes a press itself: the cover under it closes the menu on a press,
    // and a render before the release would take the item away from the click.
    return [
      <Frame
        className={`absolute left-[${px(2)}] bottom-[${taskH - edge}px] w-[${menuW}px] h-[${menuH}px]`}
        frame={{
          onPointerDown: () => {},
          ...(pick === null ? {} : { onPointerMove: () => frameos.setState('menuPick', null) }),
        }}
      >
        <div className="flex flex-1 min-h-0">
          <div className={`flex flex-col justify-end w-[${px(24)}] bg-gradient-to-b from-[#000080] to-[#1084d0] text-white font-bold text-[${px(13)}]`}>
            <span className={`px-[${px(4)}] pb-[${px(6)}]`}>98</span>
          </div>
          <div className="flex flex-col flex-1 min-w-0">
            {rows.slice(0, first).map((_, r) => row(r))}
            {first ? <Rule /> : null}
            <div
              className="flex flex-col flex-1 min-h-0 overflow-y-auto"
              scrollTop={menuScroll}
              onScroll={(e) => {
                menuScroll = e.scrollTop
                return false
              }}
            >
              {shelf.map((_, i) => row(first + i))}
            </div>
            <Rule />
            {row(rows.length - 2)}
            {row(rows.length - 1)}
          </div>
        </div>
      </Frame>,
      // A category's submenu beside its row, over the taskbar where it must be: its
      // programs, scrolling where they are more than the screen.
      inBox(sub)
        ? submenu(rows[sub], pick && pick.row === sub ? pick.item : -1, {
            x: len(2),
            w: menuW - len(3),
            y: top + 2 * edge + len(2) + first * len(30) + (first ? rule : 0) + (sub - first) * len(30) - menuScroll - 2 * edge - len(2),
          })
        : null,
    ]
  }

  function submenu(group, item, at) {
    const subW = Math.round(Math.min(width - 8 * zoom, 220 * zoom))
    const box = subBox(at, subW, group.ids.length * len(30) + 4 * edge + 2 * len(2), width, 0, height)
    if (item >= 0) subScroll = inSight(subScroll, item * len(30), len(30), box.h - 4 * edge - 2 * len(2))
    const lit = item < 0 ? 'hover:bg-[#000080] hover:text-white' : ''
    return (
      <Frame
        className={`absolute left-[${box.x}px] top-[${box.y}px] w-[${subW}px] h-[${box.h}px]`}
        frame={{
          onPointerDown: () => {},
          ...(item < 0 ? {} : { onPointerMove: () => frameos.setState('menuPick', null) }),
        }}
      >
        <div
          className="flex flex-col flex-1 min-h-0 overflow-y-auto"
          scrollTop={subScroll}
          onScroll={(e) => {
            subScroll = e.scrollTop
            return false
          }}
        >
          {group.scenes.map((scene, i) => (
            <div
              className={`flex items-center shrink-0 gap-[${px(8)}] h-[${px(30)}] px-[${px(8)}] ${i === item ? 'bg-[#000080] text-white' : lit}`}
              onClick={() => open(scene.id)}
            >
              {ownIcon(scene, px(16)) || <WindowIcon />}
              <span className="flex-1 truncate">{names[scene.id] || scene.id}</span>
            </div>
          ))}
        </div>
      </Frame>
    )
  }
}

// Start's rows in the order it lists them (menu()), as the keys walk them
// (cascadeKey): the frame's own apps, the programs (a category's {title, ids,
// scenes}, its submenu, or the scenes themselves where none has a category),
// Full screen and Control Panel.
const FULL_ROW = '#full'
const PANEL_ROW = '#panel'
function startRows(app) {
  const frameApps = [storeOf(app), filesOf(app), terminalOf(app)].filter(Boolean)
  const programs = cascaded(app.frame.scenes.filter((scene) => !isFrameApp(scene))).map((row) =>
    row.title ? { title: row.title, ids: row.scenes.map((scene) => scene.id), scenes: row.scenes } : { id: row.id, scene: row },
  )
  return [...frameApps.map((scene) => ({ id: scene.id })), ...programs, { id: FULL_ROW }, { id: PANEL_ROW }]
}
// Where the keys are in Start (`menuPick`, {row, item}), and the row whose
// submenu shows (`sub`, its category's name), -1 for none.
function pickOf(app) {
  const pick = app.state.menuPick
  return pick && typeof pick === 'object' && typeof pick.row === 'number' ? pick : null
}
const openOf = (app, rows) => (app.state.sub ? rows.findIndex((row) => row.title === app.state.sub) : -1)
// Where the programs' box in Start and the submenu open are scrolled to, as the
// boxes last told it.
let menuScroll = 0
let subScroll = 0

// Start opened or closed: on the desktop its menu, with no row picked and no
// submenu open; one scene at a time the scene list, as its button does.
const ONE_SCENE_KEYS = ['minimized', 'closed']
function toggleStart(app) {
  if (Array.isArray(app.frame.scenes) && windowsOn(app)) {
    frameos.setState('menuPick', null)
    frameos.setState('sub', null)
    frameos.setState('menu', !on(app.state.menu))
  } else {
    reopen(app, ONE_SCENE_KEYS)
    frameos.dispatch('sceneSwitcher', { swap: true })
  }
  return true
}

// In Start, the keys and a frame's buttons walk its rows and its submenus
// (cascadeKey), and Enter opens the row or the program picked.
function startKey(app, key) {
  const rows = startRows(app)
  const open = openOf(app, rows)
  const next = cascadeKey(rows, pickOf(app), open, key)
  if (!next) return false
  if (next.pick) {
    if (next.open !== open) subScroll = 0
    frameos.setState('menuPick', next.pick)
    frameos.setState('sub', next.open >= 0 ? rows[next.open].title : null)
    return true
  }
  const { open: openScene, toggleFull, controlPanel } = actions(app)
  if (next.go === FULL_ROW) toggleFull()
  else if (next.go === PANEL_ROW) controlPanel()
  else openScene(next.go)
  return true
}

// Start from a keyboard: the Windows key pressed and let go alone, Ctrl+Escape
// (Windows' own), Cmd+Space or Super+Space (a Mac's search, Omarchy's menu) and
// Alt+F1 (GNOME's and KDE's menu) open it and close it again, its arrows walk
// it and its submenus (startKey), and so do a frame's buttons while it is open
// (menuKeyOf: Back closes a submenu, then Start). On the desktop, F11 gives the
// panel to the window in front and takes it back; Escape closes Start and leaves
// the full screen; Alt+Tab brings the window before forward (Shift: the one at
// the bottom), Alt+F4 closes the one in front. The scene heard the key first.
let metaAlone = false
export function onEvent(app, context) {
  const payload = context.payload || {}
  const key = payload.key
  const desk = Array.isArray(app.frame.scenes) && windowsOn(app)
  if (context.event === 'button') {
    if (!desk || !on(app.state.menu)) return false
    const walked = menuKeyOf(context)
    if (startKey(app, walked)) return true
    if (walked !== 'Escape') return false
    frameos.setState('menu', false)
    return true
  }
  if (context.event === 'keyUp') {
    const alone = key === 'Meta' && metaAlone
    metaAlone = false
    return alone ? toggleStart(app) : false
  }
  if (context.event !== 'keyDown') return false
  // Any other key while it is down makes the Windows key a modifier.
  if (key !== 'Meta') metaAlone = false
  else if (payload.repeat !== true) metaAlone = !payload.ctrl && !payload.alt && !payload.shift
  const space = payload.code === 'Space' || key === ' '
  if (payload.repeat !== true && ((key === 'Escape' && payload.ctrl) || (space && payload.meta) || (key === 'F1' && payload.alt))) {
    return toggleStart(app)
  }
  if (!desk) return false
  if (on(app.state.menu) && startKey(app, menuKeyOf(context))) return true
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
  if (key === 'F4' && alt && app.frame.sceneId) {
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
  const now = new Date()
  dress(app, THEMES, 'standard')
  // The clock changes on the minute: nothing to draw until then.
  frameos.setNextSleep(60 - now.getSeconds())
  if (Array.isArray(app.frame.scenes) && windowsOn(app)) return desktop(app, now, width, height)
  // One scene at a time: nothing else is open, nothing for another layout to open.
  if (Array.isArray(app.state.openScenes) && app.state.openScenes.length) frameos.setState('openScenes', [])
  // The words beside the gear need room: nothing else gives way for them.
  const roomy = width >= 640 * Math.max(zoom, 1)
  const name = app.frame.sceneName || 'FrameOS'
  const builtIn = app.frame.systemScene === true
  const controlPanel = builtIn && name.includes('settings')
  const startMenu = builtIn && !controlPanel
  // Minimized, the window's task button brings it back; closed, it has none, and
  // Start opens a scene again (arrive).
  const KEYS = ONE_SCENE_KEYS
  arrive(app, KEYS)
  const closed = app.state.closed === true
  // The window a built-in scene opened over: its task button stays, and takes
  // you back to it, shown.
  const openWindow = closed ? null : builtIn ? app.state.openedOver : name
  const title = controlPanel ? 'Control Panel' : startMenu ? 'Programs' : name
  const minimized = !builtIn && (closed || app.state.minimized === true)
  const toggle = () => frameos.setState('minimized', !minimized)
  // A built-in scene's own command, again, goes back to the scene it opened over.
  const closeBuiltIn = () => frameos.dispatch(controlPanel ? 'sceneSettings' : 'sceneSwitcher')
  const taskWidth = Math.round(Math.min(160 * zoom, width * 0.34))
  return (
    <div className={`flex flex-col w-full h-full bg-[#008080] text-black text-[${px(16)}]`}>
      {minimized ? (
        <div className="flex-1" />
      ) : on(app.state.showWindowBar) ? (
        <Window
          title={title}
          icon={builtIn ? <Gear /> : <WindowIcon />}
          onSettings={builtIn ? undefined : () => frameos.dispatch('sceneSettings')}
          onMinimize={builtIn ? closeBuiltIn : toggle}
          onClose={builtIn ? closeBuiltIn : () => frameos.setState('closed', true)}
        >
          <yield />
        </Window>
      ) : (
        <yield />
      )}
      <Taskbar>
        <Toggle pressed={startMenu} className="shrink-0" onClick={() => (reopen(app, KEYS), frameos.dispatch('sceneSwitcher', { swap: true }))}>
          <Logo />
          <span className="font-bold whitespace-nowrap">Start</span>
        </Toggle>
        {openWindow ? (
          <Toggle
            pressed={!builtIn && !minimized}
            className={`w-[${taskWidth}px] min-w-0`}
            onClick={builtIn ? () => (frameos.setState('minimized', false), closeBuiltIn()) : toggle}
          >
            <WindowIcon />
            <span className="flex-1 font-bold truncate">{openWindow}</span>
          </Toggle>
        ) : null}
        <Toggle pressed={controlPanel} className="shrink-0" onClick={() => frameos.dispatch('sceneSettings')}>
          <Gear />
          {roomy ? <span className="whitespace-nowrap">Control Panel</span> : null}
        </Toggle>
        <div className="flex-1" />
        <Tray app={app} now={now} />
      </Taskbar>
    </div>
  )
}
