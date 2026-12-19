// A tiling desktop: every scene opened is a tile, all of them running at once, none
// over another (so each is drawn straight into its part of the panel, at its own
// pace). The tiles keep their places in the arrangement the top bar's button steps
// through (its glyph is the one in use): the first large on the left and the rest in
// a column, the first on top and the rest in a row, an even grid, columns, rows.
// Drag the gap between tiles to move that split (kept per arrangement). A press
// anywhere in a tile is that scene's at once (a button in it works on the first
// press) and gives it the focus, which its bar's color marks. Drag a tile by its
// bar onto another, bar or picture, to swap the two. A tile's
// bar has a gear for its scene's settings, which open as a tile of their own (one a
// scene, several at once), a cross that closes it, and on the focused tile a corner
// that gives it the whole desktop until pressed again. The top bar's + lists the
// frame's scenes to open (a new tile, at the end), a category of them a row that
// opens in place with its scenes under it (one at a time; the arrows and a
// frame's buttons walk it: cascadeKey, menuKeyOf), its names give a tile the focus
// where it is, its bag opens the scene store and its prompt the terminal where the
// frame has them, and its gear opens the frame's settings (Control Panel). The frame's
// own scenes (a scene's settings, the frame's, the scene list) are
// tiles too, with a plain icon for a gear, and close when they go back by
// themselves (Save, Cancel, a scene picked). Chosen in another desktop's place (the
// frame page's Layout), it opens what that one had open, as tiles. Where only so
// many scenes run at once (app.frame.windows, an ESP32's few), one more opened
// closes the tile opened longest ago.
//
// On a frame that runs one scene at a time (the preview of one scene: no
// app.frame.scenes), it is a bar above the scene.
const pad = (n) => String(n).padStart(2, '0')
const on = (value) => value === true || value === 'true'

// Drawn, not typed: a font need not have these. MORE and LESS: a category in the
// + list, shut and open.
const MORE = 'M3 1.5L7 5L3 8.5Z'
const LESS = 'M1.5 3L8.5 3L5 7Z'
const Glyph = ({ d, color, size }) => (
  <svg viewBox="0 0 10 10" className={`w-[${size}px] h-[${size}px]`}>
    <path fill="none" stroke={color} strokeWidth="1.4" d={d} />
  </svg>
)
const CLOSE = 'M1.5 1.5L8.5 8.5M8.5 1.5L1.5 8.5'
const GROW = 'M1 4V1H4M6 1H9V4M9 6V9H6M4 9H1V6'
const SHRINK = 'M4 1V4H1M9 4H6V1M6 9V6H9M1 6H4V9'
const GEAR = 'M5 1.2V2.6M5 7.4V8.8M1.2 5H2.6M7.4 5H8.8M2.3 2.3L3.3 3.3M6.7 6.7L7.7 7.7M7.7 2.3L6.7 3.3M3.3 6.7L2.3 7.7M3.4 5a1.6 1.6 0 1 0 3.2 0a1.6 1.6 0 1 0 -3.2 0'
const PROMPT = 'M1.5 2.5L4.5 5L1.5 7.5M5.5 8H9'
const GRID = 'M1 1H4V4H1ZM6 1H9V4H6ZM1 6H4V9H1ZM6 6H9V9H6Z'
const GEAR_FILLED =
  'M20 9L21 3L27 3L28 9L32 11L36 7L41 12L37 16L39 20L45 21L45 27L39 28L37 32L41 36L36 41L32 37L28 39L27 45L21 45L20 39L16 37L12 41L7 36L11 32L9 28L3 27L3 21L9 20L11 16L7 12L12 7L16 11ZM17 24a7 7 0 1 0 14 0a7 7 0 1 0 -14 0Z'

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

const THEMES = {}

const seenOf = (app) => (Array.isArray(app.state.seen) ? app.state.seen.filter((id) => typeof id === 'string') : [])
// Of the tiles `open`, the one that had the focus last (`seen`), else the last one.
const latest = (seen, open) => [...seen].reverse().find((id) => open.includes(id)) || open[open.length - 1] || null
const openOf = (app) => (Array.isArray(app.state.open) ? app.state.open : [])
const isSystem = (id) => typeof id === 'string' && id.startsWith('system/')
// A built-in scene the focus left is still open beside the scene showing, its
// page and edits as they were, unless it went back by itself: the host says
// which (app.frame.keptOpen). Before 2026.11.14 a layout guessed: open if it
// moved the focus itself (`asked`) or to another built-in scene.
const keptOpen = (app, id, current) =>
  Array.isArray(app.frame.keptOpen) ? app.frame.keptOpen.includes(id) : isSystem(current) || app.state.asked === current
// The frame's own scenes (the contract's `scenes.*`). On a desktop every scene's
// settings are a scene of their own, this and the scene's id (`scenes.settingsWindow`);
// the plain settings id is the frame's page. The command that opens a built-in
// scene sends it back.
const SETTINGS = 'system/sceneSettings'
const SWITCHER = 'system/sceneSwitcher'
const SETTINGS_OF = 'system/sceneSettings#'
const settingsOf = (id) => SETTINGS_OF + id
const settingsFor = (id) => (typeof id === 'string' && id.startsWith(SETTINGS_OF) ? id.slice(SETTINGS_OF.length) : null)
const commandOf = (id) => (id === SWITCHER ? 'sceneSwitcher' : 'sceneSettings')
// The scene store (docs/scene-store.md) and the terminal (docs/terminal.md) are
// scenes the frame may have, not its own: the sample's id, or the name where a
// control plane gave it another id. A desktop has an entry of its own for each,
// and leaves them out of the scene lists.
const appIs = (id, name) => (scene) =>
  !!scene && (scene.id === id || String(scene.name || '').trim().toLowerCase() === name)
const isStore = appIs('scene-store', 'scene store')
const isTerminal = appIs('terminal-app', 'terminal')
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
// Where a box that scrolls `boxH` high, now at `at`, goes to show a row `rowH`
// high at `top` in it: as little further as shows the row whole.
function inSight(at, top, rowH, boxH) {
  if (top < at) return Math.round(top)
  return top + rowH > at + boxH ? Math.round(top + rowH - boxH) : at
}

const findScene = (app, test) => (Array.isArray(app.frame.scenes) ? app.frame.scenes.find(test) : undefined)
const BAG = 'M6 7V6a6 6 0 0 1 12 0v1h2.5l-1 15h-15l-1-15ZM8 7h8V6a4 4 0 0 0-8 0Z'

const Bar = ({ app, height, children }) => {
  const now = new Date()
  return (
    <div
      className={`flex items-center h-[${height}px] gap-[${Math.round(height / 3)}px] px-[${Math.round(height / 3)}px] bg-[${app.state.barColor}] text-[${app.state.textColor}] text-[${Math.round(height * 0.55)}px]`}
    >
      {children}
      <span className="font-semibold">{`${pad(now.getHours())}:${pad(now.getMinutes())}`}</span>
    </div>
  )
}

// A raised button with a gear, as a window's title bar has one: a tile's scene's
// settings. It takes its press itself, so the bar under it starts no drag.
const GearButton = ({ size, onClick }) => (
  <div className="flex bg-[#c0c0c0] active:bg-[#909090] border-t-1 border-l-1 border-white active:border-black" onPointerDown={() => {}} onClick={onClick}>
    <div className="flex border-b-1 border-r-1 border-black active:border-white">
      <div className={`flex items-center justify-center w-[${Math.round(size * 1.25)}px] h-[${size}px] border-b-1 border-r-1 border-[#808080]`}>
        <svg viewBox="0 0 48 48" className={`w-[${Math.round(size * 0.75)}px] h-[${Math.round(size * 0.75)}px]`}>
          <path fill="#000000" d={GEAR_FILLED} />
        </svg>
      </div>
    </div>
  </div>
)

// The arrangements the top bar's button steps through, and each one's glyph.
const ARRANGEMENTS = ['side', 'top', 'grid', 'columns', 'rows']
const ARRANGEMENT_GLYPHS = {
  side: 'M1 1H5V9H1ZM6 1H9V4.5H6ZM6 5.5H9V9H6Z',
  top: 'M1 1H9V5H1ZM1 6H4.5V9H1ZM5.5 6H9V9H5.5Z',
  grid: 'M1 1H4.5V4.5H1ZM5.5 1H9V4.5H5.5ZM1 5.5H4.5V9H1ZM5.5 5.5H9V9H5.5Z',
  columns: 'M1 1H3V9H1ZM4 1H6V9H4ZM7 1H9V9H7Z',
  rows: 'M1 1H9V3H1ZM1 4H9V6H1ZM1 7H9V9H1Z',
}
const arrangementOf = (app) => (ARRANGEMENTS.includes(app.state.arrangement) ? app.state.arrangement : 'side')

// Shares of a length, one a part: the ones kept when they are as many, else even.
const sharesOf = (kept, n) =>
  Array.isArray(kept) && kept.length === n && kept.every((f) => typeof f === 'number' && f > 0) ? kept : Array.from({ length: n }, () => 1 / n)

// Where the tiles go, in the desktop's pixels, and the gaps between them that move a
// split: `along` the axis a gap moves on, `at` where it is, `lo` and `hi` the ends of
// the two parts it splits, `split` the shares kept in `splits` (the large tile's
// own, `side` or `top`; the tiles beside it, `sideRest` or `topRest`; a grid's rows,
// `grid`, and each row's tiles, `grid0`, `grid1`…), `index` its part and `count`
// how many parts share it.
function arrange(kind, ids, w, h, splits) {
  const boxes = {}
  const gaps = []
  const n = ids.length
  // `parts` of the span from `from` to `from + size`, by their shares, on an axis.
  const lay = (parts, shares, horizontal, from, size, cross, crossSize, split) => {
    let sum = 0
    parts.forEach((id, i) => {
      const a = from + Math.round(sum * size)
      sum += shares[i]
      const b = i === parts.length - 1 ? from + size : from + Math.round(sum * size)
      boxes[id] = horizontal ? { x: a, y: cross, w: b - a, h: crossSize } : { x: cross, y: a, w: crossSize, h: b - a }
      if (split && i < parts.length - 1) {
        const end = i + 1 === parts.length - 1 ? from + size : from + Math.round((sum + shares[i + 1]) * size)
        gaps.push({
          along: horizontal ? 'x' : 'y', at: b, lo: a, hi: end, total: size, from, cross, crossSize, split, index: i,
          count: parts.length,
        })
      }
    })
  }
  if (n === 1) boxes[ids[0]] = { x: 0, y: 0, w, h }
  else if (n > 1 && (kind === 'side' || kind === 'top')) {
    const across = kind === 'side'
    const main = typeof splits[kind] === 'number' ? splits[kind] : 0.6
    const size = across ? w : h
    const first = Math.round(main * size)
    boxes[ids[0]] = across ? { x: 0, y: 0, w: first, h } : { x: 0, y: 0, w, h: first }
    const rest = `${kind}Rest`
    lay(ids.slice(1), sharesOf(splits[rest], n - 1), !across, 0, across ? h : w, first, size - first, rest)
    gaps.push({ along: across ? 'x' : 'y', at: first, lo: 0, hi: size, total: size, from: 0, cross: 0, crossSize: across ? h : w, split: kind, index: -1 })
  } else if (n > 1 && kind === 'grid') {
    // As square as the count allows; the last row's tiles share what it leaves.
    const cols = Math.ceil(Math.sqrt(n))
    const rows = Math.ceil(n / cols)
    const shares = sharesOf(splits.grid, rows)
    const rowIds = Array.from({ length: rows }, (_, r) => ids.slice(r * cols, r * cols + cols))
    lay(rowIds.map((_, r) => `row${r}`), shares, false, 0, h, 0, w, 'grid')
    rowIds.forEach((row, r) => {
      const band = boxes[`row${r}`]
      delete boxes[`row${r}`]
      lay(row, sharesOf(splits[`grid${r}`], row.length), true, 0, w, band.y, band.h, `grid${r}`)
    })
  } else if (n > 1) {
    lay(ids, sharesOf(splits[kind], n), kind === 'columns', 0, kind === 'columns' ? w : h, 0, kind === 'columns' ? h : w, kind)
  }
  return { boxes, gaps }
}

export function get(app) {
  frameos.setNextSleep(60 - new Date().getSeconds())
  dress(app, THEMES, 'frameos')
  const accent = app.state.accent
  const current = app.frame.sceneId
  // app.frame's size is the panel's over the render scale, before the frame's rotation.
  const turned = (app.frame.rotate || 0) % 180 !== 0
  const width = turned ? app.frame.height : app.frame.width
  const height = turned ? app.frame.width : app.frame.height
  const barH = Math.max(22, Math.round(height * 0.05))
  if (!Array.isArray(app.frame.scenes)) {
    return (
      <div className="flex flex-col w-full h-full bg-black">
        <Bar app={app} height={barH}>
          <span className="flex-1 truncate">{app.frame.sceneName}</span>
        </Bar>
        <yield />
      </div>
    )
  }
  const scale = app.frame.scale || 1
  const tileBarH = Math.max(16, Math.round(height * 0.036))
  const glyph = Math.max(8, Math.round(tileBarH * 0.5))
  const deskW = width
  const deskH = Math.max(1, height - barH)

  const sceneNames = {}
  for (const scene of app.frame.scenes) sceneNames[scene.id] = scene.name || scene.id
  // A built-in scene's tile is named by what it shows while it has the focus; a
  // scene's own settings by their scene.
  const titles = { ...(app.state.titles || {}) }
  const owner = settingsFor(current)
  const title = owner ? `${sceneNames[owner] || owner} settings` : app.frame.sceneName
  // A layout just chosen in another desktop's place has no tiles of its own yet: it
  // opens what that one had open (its `openScenes`, handed over by the runtime:
  // docs/scene-layouts.md "Windows"), in that order, the frame's own scenes named by
  // what they are until they show their page here.
  const fresh = !Array.isArray(app.state.open)
  const carried = fresh && Array.isArray(app.state.openScenes) ? app.state.openScenes.filter((id) => typeof id === 'string') : []
  let named = false
  for (const id of carried) {
    if (!isSystem(id) || titles[id]) continue
    const scene = settingsFor(id)
    titles[id] = scene
      ? `${sceneNames[scene] || scene} settings`
      : id === SWITCHER ? 'Scene switcher' : 'Frame settings'
    named = true
  }
  if (app.frame.systemScene && titles[current] !== title) {
    titles[current] = title
    named = true
  }
  if (named) frameos.setState('titles', titles)
  const names = { ...titles, ...sceneNames }
  if (current && !names[current]) names[current] = app.frame.sceneName || current

  // The scene with the focus, however it got it, has a tile (a new one at the
  // end); what was open stays where it is. A built-in scene that lost the focus to
  // a scene without this layout asking went back by itself: its tile closes.
  // Where that desktop had them (`openPlaces`, a share of the whole picture), the
  // tiles go left to right, top to bottom: the window on the left takes the first
  // tile.
  const places = app.state.openPlaces && typeof app.state.openPlaces === 'object' ? app.state.openPlaces : {}
  const spot = (id) => {
    const p = places[id]
    return p && typeof p.x === 'number' && typeof p.y === 'number' ? [p.x, p.y] : null
  }
  const byPlace = (a, b) => {
    const [pa, pb] = [spot(a), spot(b)]
    return pa && pb ? pa[0] - pb[0] || pa[1] - pb[1] : 0
  }
  const saved = fresh ? carried.filter((id, i) => carried.indexOf(id) === i).sort(byPlace) : openOf(app)
  let open = saved.filter((id) => names[id])
  // `gone`: the scene with the focus whose tile was closed, kept with none.
  let gone = app.state.gone || null
  if (app.state.last !== current) {
    const was = app.state.last
    if (isSystem(app.state.last) && !keptOpen(app, app.state.last, current))
      open = open.filter((id) => id !== app.state.last)
    if (app.state.asked) frameos.setState('asked', null)
    // Which tiles had the focus, the latest last: a tile closed hands it back.
    const seen = seenOf(app).filter((id) => id !== app.state.last && id !== current)
    if (app.state.last) seen.push(app.state.last)
    frameos.setState('seen', seen.slice(-16))
    frameos.setState('last', current)
    // The focus only came back here, from a built-in scene that went back by
    // itself (its Close, its Cancel, its timeout): a tile closed stays closed,
    // and the tile that had the focus before takes it. A scene chosen opens.
    if (app.frame.wentBack === true && was && !open.includes(current)) {
      gone = current
      const before = latest(seen, open)
      if (before) {
        frameos.setState('asked', before)
        frameos.dispatch('setCurrentScene', { sceneId: before })
      }
    }
  }
  if (current && !open.includes(current) && gone !== current) open.push(current)
  const most = app.frame.windows
  if (most > 0) {
    let over = open.filter((id) => !isSystem(id)).length - most
    open = open.filter((id) => {
      if (over <= 0 || isSystem(id) || id === current) return true
      over -= 1
      return false
    })
  }
  if (fresh || open.length !== saved.length || open.some((id, i) => id !== saved[i])) frameos.setState('open', open)
  // What is open, in its order: what a layout chosen in this one's place opens.
  if (JSON.stringify(open) !== JSON.stringify(app.state.openScenes || [])) frameos.setState('openScenes', open)
  if (gone !== current) gone = null
  if ((app.state.gone || null) !== gone) frameos.setState('gone', gone)

  // Read when a handler runs: a press before it may have moved the focus.
  const showing = () => app.frame.sceneId
  const go = (id) => {
    frameos.setState('asked', id)
    frameos.dispatch('setCurrentScene', { sceneId: id })
  }
  // The focus, where the tile is.
  const focus = (id) => {
    frameos.setState('adding', false)
    if (id !== showing()) go(id)
    else if (app.state.gone === id) frameos.setState('gone', null)
  }
  // A tile closed, a scene's settings with it. The one with the focus: the tile
  // that had it before takes it, whatever scene it was opened from. With none
  // left the desktop is bare: a scene stays the frame's with no tile, and a
  // built-in one goes back as its own Cancel does, the scene it lands on opening
  // no tile either (app.frame.wentBack).
  const close = (id) => {
    const ids = isSystem(id) ? [id] : [id, settingsOf(id)]
    const rest = openOf(app).filter((other) => !ids.includes(other))
    frameos.setState('open', rest)
    const now = showing()
    if (!ids.includes(now)) return
    frameos.setState('zoomed', false)
    const next = latest(seenOf(app), rest)
    if (next) return go(next)
    frameos.setState('gone', now)
    if (isSystem(now)) frameos.dispatch(commandOf(now))
  }
  // A tile's gear: its scene's settings, a tile of their own, opened over the scene
  // given the focus first; open already, that tile gets the focus.
  const sceneSettings = (id) => {
    frameos.setState('adding', false)
    if (openOf(app).includes(settingsOf(id))) return focus(settingsOf(id))
    if (id !== showing()) go(id)
    frameos.dispatch('sceneSettings', {})
    frameos.setState('asked', settingsOf(id))
  }
  // The top bar's gear: the frame's settings, one tile. Over a built-in tile with
  // the focus, a scene's tile gets it first, so that one stays open.
  const controlPanel = () => {
    frameos.setState('adding', false)
    if (openOf(app).includes(SETTINGS)) return focus(SETTINGS)
    if (isSystem(showing())) {
      const scene = openOf(app).find((id) => !isSystem(id))
      if (scene) go(scene)
    }
    frameos.dispatch('sceneSettings', { page: 'frame' })
    frameos.setState('asked', SETTINGS)
  }
  // The tiles swap places.
  const swap = (a, b) => {
    const next = [...openOf(app)]
    const i = next.indexOf(a)
    const j = next.indexOf(b)
    if (i < 0 || j < 0 || i === j) return
    next[i] = b
    next[j] = a
    frameos.setState('open', next)
  }

  const zoomed = on(app.state.zoomed) && open.includes(current)
  const adding = on(app.state.adding)
  const shown = zoomed ? [current] : open
  const arrangement = arrangementOf(app)
  const splits = app.state.splits && typeof app.state.splits === 'object' ? app.state.splits : {}
  const { boxes, gaps } = arrange(arrangement, shown, deskW, deskH, splits)
  // Where each tile is, as a share of the whole picture: where a desktop of windows
  // chosen in this one's place opens them (`openPlaces`, beside `openScenes`).
  const tiles = zoomed ? arrange(arrangement, open, deskW, deskH, splits).boxes : boxes
  const here = {}
  const share = (v) => Math.round(v * 10000) / 10000
  for (const id of open) {
    const b = tiles[id]
    if (b) here[id] = { x: share(b.x / width), y: share((barH + b.y) / height), w: share(b.w / width), h: share(b.h / height), max: false, snap: null, min: false }
  }
  if (JSON.stringify(here) !== JSON.stringify(app.state.openPlaces || {})) frameos.setState('openPlaces', here)
  const nextArrangement = () => {
    frameos.setState('adding', false)
    frameos.setState('arrangement', ARRANGEMENTS[(ARRANGEMENTS.indexOf(arrangement) + 1) % ARRANGEMENTS.length])
  }
  // No tile smaller than a few of its bars.
  const least = Math.max(48, tileBarH * 4)
  // A gap between tiles, dragged: the split moves with the pointer, each part kept
  // at least `least`. It takes its press itself, so no scene under it hears one.
  const grab = Math.max(12, Math.round(12 * Math.min(1, scale)))
  const gapHandlers = (gap) => ({
    onPointerDown: () => {
      frameos.setState('adding', false)
      frameos.setState('resizing', { split: gap.split, index: gap.index })
    },
    onPointerMove: (e) => {
      const held = app.state.resizing
      if (!held || held.split !== gap.split || held.index !== gap.index || !e.buttons) return
      const p = gap.along === 'x' ? e.x / scale : e.y / scale - barH
      const at = Math.min(Math.max(p, gap.lo + least), gap.hi - least)
      if (gap.hi - gap.lo < 2 * least) return
      const kept = app.state.splits && typeof app.state.splits === 'object' ? app.state.splits : {}
      let next
      if (gap.index < 0) next = (at - gap.from) / gap.total
      else {
        next = [...sharesOf(kept[gap.split], gap.count)]
        next[gap.index] = (at - gap.lo) / gap.total
        next[gap.index + 1] = (gap.hi - at) / gap.total
      }
      frameos.setState('splits', { ...kept, [gap.split]: next })
    },
    onPointerUp: () => frameos.setState('resizing', null),
  })
  const tileAt = (x, y) => shown.find((id) => {
    const b = boxes[id]
    return b && x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h
  })

  // A tile's bar: a press there gives its tile the focus; dragged away, it is
  // carried to the tile let go over, and the two swap places. While it is held
  // over another tile, an outline says where it would go.
  const drag = app.state.drag
  const slop = Math.max(6, Math.round(tileBarH / 2))
  const barHandlers = (id) => ({
    onPointerDown: (e) => {
      frameos.setState('adding', false)
      frameos.setState('drag', { id, x: e.x, y: e.y, moved: false, at: null })
    },
    onPointerMove: (e) => {
      const held = app.state.drag
      if (!held || held.id !== id || !e.buttons) return
      const moved = held.moved || Math.abs(e.x - held.x) + Math.abs(e.y - held.y) > slop * scale
      const at = moved ? tileAt(e.x / scale, e.y / scale - barH) || null : null
      if (moved !== held.moved || at !== held.at) frameos.setState('drag', { ...held, moved, at })
    },
    onPointerUp: () => {
      const held = app.state.drag
      frameos.setState('drag', null)
      if (!held || held.id !== id) return
      if (!held.moved) focus(id)
      else if (held.at && held.at !== id) swap(id, held.at)
    },
  })

  const Tile = ({ id }) => {
    const b = boxes[id]
    const focused = id === current
    const muted = focused ? '#ffffff' : '#94a3b8'
    return (
      <div
        className={`absolute left-[${b.x}px] top-[${b.y}px] w-[${b.w}px] h-[${b.h}px] flex flex-col border-[2px] ${focused ? `border-[${accent}]` : 'border-[#334155]'}`}
      >
        <div
          className={`flex items-center h-[${tileBarH}px] gap-[${Math.round(tileBarH / 3)}px] px-[${Math.round(tileBarH / 4)}px] text-[${Math.round(tileBarH * 0.6)}px] ${focused ? `bg-[${accent}] text-white` : 'bg-[#1e293b] text-[#94a3b8]'}`}
          {...barHandlers(id)}
        >
          {isSystem(id) ? (
            <Glyph d={id === SWITCHER ? GRID : GEAR} color={muted} size={glyph} />
          ) : (
            <GearButton size={Math.round(tileBarH * 0.75)} onClick={() => sceneSettings(id)} />
          )}
          <span className="flex-1 truncate">{names[id]}</span>
          {focused ? (
            <span className="px-[2px]" onPointerDown={() => {}} onClick={() => frameos.setState('zoomed', !zoomed)}>
              <Glyph d={zoomed ? SHRINK : GROW} color="#ffffff" size={glyph} />
            </span>
          ) : null}
          <span className="px-[2px]" onPointerDown={() => {}} onClick={() => close(id)}>
            <Glyph d={CLOSE} color={muted} size={glyph} />
          </span>
        </div>
        <div className="relative flex flex-col flex-1 min-h-0">
          {/* The scene with the focus is the frame's own; a press on any other is
              that scene's, and gives it the focus too (the layout's handler on it). */}
          {/* While the + list is open the press is the list's (it may be a drag
              that scrolls it), not a tile's under it. */}
          {focused ? <yield /> : <Scene id={id} onPointerDown={adding ? undefined : () => focus(id)} />}
        </div>
      </div>
    )
  }

  // The scene store and the terminal have buttons of their own in the top bar,
  // out of the + list (addRows()).
  const store = findScene(app, isStore)
  const terminal = findScene(app, isTerminal)
  const target = drag && drag.moved && drag.at && drag.at !== drag.id ? boxes[drag.at] : null
  // The + list's rows (addRows()), the one the keys are on lit as the one under the
  // pointer is (and while it is, the pointer lights none), kept in sight.
  const rows = addRows(app)
  const pick = pickOf(app)
  const sub = subOf(app, rows)
  const keyRow = pick && pick.item < 0 ? pick.row : -1
  const free = pick === null
  const lineH = Math.round((barH * 4) / 3)
  const listH = Math.max(barH, deskH - Math.round(barH / 2))
  if (pick) {
    const at = (sub >= 0 && pick.row > sub ? rows[sub].ids.length : 0) + pick.row + (pick.item >= 0 ? pick.item + 1 : 0)
    listScroll = inSight(listScroll, at * lineH, lineH, listH - 4)
  }
  return (
    <div className="relative flex flex-col w-full h-full bg-[#0f172a]">
      <Bar app={app} height={barH}>
        <span className={`px-[${Math.round(barH / 3)}px] font-bold ${adding ? 'bg-white/20' : ''}`} onClick={() => toggleAdding(app)}>
          +
        </span>
        <div className={`flex flex-1 min-w-0 gap-[${Math.round(barH / 3)}px]`}>
          {open.map((id) => (
            <span className={`px-[${Math.round(barH / 3)}px] truncate ${id === current ? `bg-[${accent}] text-white` : 'opacity-70'}`} onClick={() => focus(id)}>
              {names[id]}
            </span>
          ))}
        </div>
        {store ? (
          <span className={`px-[${Math.round(barH / 4)}px] ${store.id === current ? `bg-[${accent}]` : ''}`} onClick={() => focus(store.id)}>
            <svg viewBox="0 0 24 24" className={`w-[${Math.round(barH * 0.6)}px] h-[${Math.round(barH * 0.6)}px]`}>
              <path fill={store.id === current ? '#ffffff' : app.state.textColor} d={BAG} />
            </svg>
          </span>
        ) : null}
        {terminal ? (
          <span className={`px-[${Math.round(barH / 4)}px] ${terminal.id === current ? `bg-[${accent}]` : ''}`} onClick={() => focus(terminal.id)}>
            <Glyph d={PROMPT} color={terminal.id === current ? '#ffffff' : app.state.textColor} size={Math.round(barH * 0.6)} />
          </span>
        ) : null}
        <span className={`px-[${Math.round(barH / 4)}px]`} onClick={nextArrangement}>
          <svg viewBox="0 0 10 10" className={`w-[${Math.round(barH * 0.6)}px] h-[${Math.round(barH * 0.6)}px]`}>
            <path fill={app.state.textColor} d={ARRANGEMENT_GLYPHS[arrangement]} />
          </svg>
        </span>
        <span className={`px-[${Math.round(barH / 4)}px]`} onClick={controlPanel}>
          <Glyph d={GEAR} color={app.state.textColor} size={Math.round(barH * 0.6)} />
        </span>
      </Bar>
      <div className="relative flex-1 min-h-0">
        {shown.map((id) => (
          <Tile id={id} />
        ))}
        {zoomed
          ? null
          : gaps.map((gap) =>
              gap.along === 'x' ? (
                <div className={`absolute left-[${gap.at - grab / 2}px] top-[${gap.cross}px] w-[${grab}px] h-[${gap.crossSize}px] cursor-col-resize`} {...gapHandlers(gap)} />
              ) : (
                <div className={`absolute left-[${gap.cross}px] top-[${gap.at - grab / 2}px] w-[${gap.crossSize}px] h-[${grab}px] cursor-row-resize`} {...gapHandlers(gap)} />
              ),
            )}
        {target ? (
          <div className={`absolute left-[${target.x}px] top-[${target.y}px] w-[${target.w}px] h-[${target.h}px] border-[4px] border-white`} />
        ) : null}
      </div>
      {/* The + list, as tall as the desktop at most (a column that tall, which
          takes no press itself, holds it): what does not fit scrolls, a finger
          dragging it and a wheel turning it. It takes a press itself (a box that
          scrolls is dragged all the same), or a tile's bar under it would. A
          category is a row that opens in place, its scenes under it. */}
      {adding ? (
        <div className={`absolute left-[${Math.round(barH / 3)}px] top-[${barH}px] h-[${listH}px] flex flex-col items-start`}>
        <div
          className={`flex flex-col min-h-0 min-w-[30vw] overflow-y-auto bg-[#1e293b] text-white text-[${Math.round(barH * 0.55)}px] border-[2px] border-[#334155]`}
          scrollTop={listScroll}
          onScroll={(e) => {
            listScroll = e.scrollTop
            return false
          }}
          onPointerDown={() => {}}
        >
          {rows.length ? (
            rows.flatMap((row, r) => {
              const line = (key, inset, picked, onClick, children) => (
                <span
                  className={`flex items-center shrink-0 h-[${lineH}px] gap-[${Math.round(barH / 3)}px] pl-[${Math.round(barH / 2 + inset)}px] pr-[${Math.round(barH / 2)}px] ${
                    picked ? 'bg-[#334155]' : free ? 'hover:bg-[#334155]' : ''
                  }`}
                  onClick={onClick}
                >
                  {children}
                </span>
              )
              if (!row.ids) return [line(row.id, 0, keyRow === r, () => focus(row.id), [ownIcon(row.scene, `${Math.round(barH * 0.6)}px`), <span>{row.scene.name || row.id}</span>])]
              const shut = sub !== r
              return [
                line(row.title, 0, keyRow === r, () => frameos.setState('sub', shut ? row.title : null), [
                  <Glyph d={shut ? MORE : LESS} color="#94a3b8" size={Math.round(barH * 0.5)} />,
                  <span className="flex-1">{row.title}</span>,
                  <span className="text-[#94a3b8]">{row.scenes.length}</span>,
                ]),
                ...(shut
                  ? []
                  : row.scenes.map((scene, i) =>
                      line(scene.id, barH * 0.8, !!pick && pick.row === r && pick.item === i, () => focus(scene.id), [
                        ownIcon(scene, `${Math.round(barH * 0.6)}px`),
                        <span>{scene.name || scene.id}</span>,
                      ]),
                    )),
              ]
            })
          ) : (
            <span className={`px-[${Math.round(barH / 2)}px] py-[${Math.round(barH / 3)}px] opacity-60`}>Every scene is open</span>
          )}
        </div>
        </div>
      ) : null}
    </div>
  )
}

// The + list's rows, as the keys walk them (cascadeKey): the scenes not open (a
// category's {title, ids, scenes}, open in place, or the scenes themselves where
// none has a category); the store and the terminal have buttons of their own.
function addRows(app) {
  const open = openOf(app)
  const closed = app.frame.scenes.filter((scene) => !open.includes(scene.id) && !isStore(scene) && !isTerminal(scene))
  return cascaded(closed).map((row) =>
    row.title ? { title: row.title, ids: row.scenes.map((scene) => scene.id), scenes: row.scenes } : { id: row.id, scene: row },
  )
}
// Where the keys are in the + list (`menuPick`, {row, item}), and the category
// open in it (`sub`, its name), -1 for none.
function pickOf(app) {
  const pick = app.state.menuPick
  return pick && typeof pick === 'object' && typeof pick.row === 'number' ? pick : null
}
const subOf = (app, rows) => (app.state.sub ? rows.findIndex((row) => row.title === app.state.sub) : -1)
// Where the + list is scrolled to, as it last told it.
let listScroll = 0
// The + list opened or closed, no row picked and no category open.
function toggleAdding(app) {
  listScroll = 0
  frameos.setState('menuPick', null)
  frameos.setState('sub', null)
  frameos.setState('adding', !on(app.state.adding))
}

// While the + list is open its arrows walk it and its categories (cascadeKey),
// Enter opens the scene picked as a tile (or a category), Escape closes a
// category and then the list, and a frame's buttons do the same (menuKeyOf).
export function onEvent(app, context) {
  if (!Array.isArray(app.frame.scenes) || !on(app.state.adding)) return false
  if (context.event !== 'keyDown' && context.event !== 'button') return false
  const key = menuKeyOf(context)
  const rows = addRows(app)
  const open = subOf(app, rows)
  const next = cascadeKey(rows, pickOf(app), open, key)
  if (next && next.pick) {
    frameos.setState('menuPick', next.pick)
    frameos.setState('sub', next.open >= 0 ? rows[next.open].title : null)
    return true
  }
  if (next && next.go) {
    frameos.setState('adding', false)
    frameos.setState('asked', next.go)
    frameos.dispatch('setCurrentScene', { sceneId: next.go })
    return true
  }
  if (key !== 'Escape') return false
  frameos.setState('adding', false)
  return true
}
