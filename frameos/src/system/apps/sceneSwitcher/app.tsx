// The scene switcher, `system/sceneSwitcher` (docs/scene-switcher.md): every
// scene on the frame as an icon with its name, in the frame's scene list order
// grouped by category, in one list that scrolls, to tap, or to walk with the
// keys and pick. A system app (docs/system-apps.md): an ordinary JSX app whose
// interpreter is in the system runtime, so it opens however much of the heap
// the scene before it used.
//
// The dispatcher (event_loop.nim) opens it with `sceneSwitcher` and hands it
// `state.from`, the scene it was opened from; the same command while it shows
// goes back there, which is what its Close, a Back key and its idle timeout
// send. A fast panel gets the icons on a dark page; e-paper black on white
// with the highlighted tile inverted, so it reads on a one-bit panel and
// follows the keys, and the list scrolls to the tile they are on. A gear in
// the header opens the frame page (`sceneSettings {page: "frame"}`), where the
// frame offers one: the way back to the layout's choice when the switcher is
// all a layout left reachable. A search field beside the title (where the frame
// takes taps and the panel is not round) keeps the scenes whose name or
// category holds what is typed (`query`, cleared each time it opens).
//
// A tile held (a long press; the menu key on a keyboard) opens its menu: Open,
// Add to (or Remove from) favourites, and where the frame has them Update,
// Show in store, Edit code and Remove from frame (pressed twice). The
// favourites are the list's first group, in the order they were picked: the
// frame's own list, on its disk beside its layout choice and told to no plane
// (`frameos.frame('favourites')`, frame_page.nim).
//
// What it keeps is the scene's state (an ESP32 that sleeps lets its
// interpreter go between renders): the highlight, the search, when it was last
// touched, where the list is scrolled and the room it was laid out in, and the
// menu open (`menu`, the key on it `menuLit`, a remove to confirm `confirm`,
// what it asked of the store `asked`).

const GEAR =
  'M20 9L21 3L27 3L28 9L32 11L36 7L41 12L37 16L39 20L45 21L45 27L39 28L37 32L41 36L36 41L32 37' +
  'L28 39L27 45L21 45L20 39L16 37L12 41L7 36L11 32L9 28L3 27L3 21L9 20L11 16L7 12L12 7L16 11Z' +
  'M17 24a7 7 0 1 0 14 0a7 7 0 1 0 -14 0Z'
const GEAR_MARK = '\u0001' // the highlight on the gear: no scene's id is this
// A category's color for its icons, by its place in the list: icons in a folder
// are not all one color, and two categories side by side differ.
const HUES = ['#2563eb', '#d97706', '#059669', '#dc2626', '#7c3aed', '#0891b2', '#db2777', '#65a30d']
// The list is built in pieces of this many tiles, each a box at its own place
// among the list's children whatever it holds: only the pieces near where the
// list is scrolled to get their tiles, the rest are empty boxes as tall as
// theirs would be, and a tile keeps its place in the tree while the list
// scrolls. 256 tiles at once were twice the tree of 128.
const PIECE = 8
const ROUND_INSET = 12 // panel_shape.RoundInset: how far in from a round panel's rim it stays
const IDLE_FAST = 60
const IDLE_SLOW = 300
const IDLE_HOME = 3600 // the frame's home never goes back: how often it draws again unwatched
const FAVOURITES = 'Favourites' // the first group's heading
// What the host says of an update or a removal asked from a tile's menu.
const SAID = {
  last_scene: 'A frame keeps at least one scene.',
  panel_locked: 'Changes from the frame are turned off by its owner.',
  needs_owner: 'It asks for more access: update it from the control plane.',
  offline: 'The frame is offline.',
}

const div = (a, b) => Math.trunc(a / b)
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi)
const permille = (v, p) => div(v * p + 500, 1000)
const px = (name, v) => ` ${name}-[${v}px]`
const at = (x, y, w, h) => `absolute${px('left', x)}${px('top', y)}${px('w', w)}${px('h', h)}`
const square = (size) => `${px('w', size)}${px('h', size)}`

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

// ------------------------------------------------------------------ the grid

// Where the cells go on a `width` x `height` room: a folder's icon view, each
// scene an icon with its name centred under it, the cells close together from
// the left, as many across as fit; the rows that do not fit scroll, and `rows`
// is how many show. A cell is one size whatever the room (84 px at a 400 px
// unit, as a file manager's at 100%), so a bigger screen or window shows more
// of them, never larger ones. On a round panel the list is the square inside
// the circle that stays ROUND_INSET in from the rim, so no cell shows a corner
// off the glass. `unit`: what the sizes are a share of (the panel's shorter
// edge, 400 in a desktop's window). On glass with rounded corners (`corners`
// their radius) the list keeps far enough in that no cell's corner is off it,
// and the header's ends are where the glass is at its buttons' top.
function grid(width, height, round, unit, corners) {
  unit = Math.min(unit > 0 ? unit : Math.min(width, height), 480)
  const cu = Math.min(unit, 400)
  const g = { round: false, lift: 0, beside: false, listX: 0, cx: 0, cy: 0, radius: 0, side: 0 }
  g.pad = clamp(permille(unit, 35), 4, 24)
  g.gap = clamp(permille(cu, 10), 2, 8)
  g.headerH = clamp(permille(unit, 110), 18, 64)
  g.buttonH = clamp(div(g.headerH * 3, 4), 14, 48)
  g.ends = g.pad
  // The header's ends on square glass, to tell what the corners take.
  g.squareEnds = g.pad
  g.foot = 0
  if (corners > 0 && !round) {
    g.pad = Math.max(g.pad, cornerInset(corners))
    g.ends = Math.max(g.pad, pillClear(corners, div(g.headerH - g.buttonH, 2), g.buttonH))
    // A tile the keys bring into sight stops that far above the bottom too.
    g.foot = g.pad
  }
  g.headingH = clamp(permille(cu, 55), 14, 36)
  g.x0 = g.pad
  g.y0 = g.headerH + clamp(permille(unit, 25), 3, 16)
  // Under the header to the bottom edge, the whole width, so a finger anywhere
  // below the header scrolls it.
  g.listY = g.headerH
  g.listW = width
  g.listH = Math.max(height - g.headerH, 1)
  let gw = Math.max(width - 2 * g.pad, 1)
  let gh = Math.max(height - g.y0, 1)
  if (round) {
    g.round = true
    g.cx = div(width, 2)
    g.cy = div(height, 2)
    g.radius = Math.max(div(Math.min(width, height), 2) - ROUND_INSET, 8)
    // Two pixels inside the circle at its corners, whatever the rounding.
    g.side = Math.max(Math.floor(g.radius * Math.SQRT2) - 4, 8)
    g.x0 = g.cx - div(g.side, 2)
    g.y0 = g.cy - div(g.side, 2)
    g.listX = g.x0
    g.listY = g.y0
    g.listW = g.side
    g.listH = g.side
    gw = g.side
    gh = g.side
  }
  g.text = clamp(permille(cu, 30), 10, 24)
  g.inner = clamp(permille(cu, 10), 2, 8)
  g.icon = clamp(permille(cu, 100), 20, 64)
  g.tileW = Math.min(clamp(permille(cu, 210), 56, 120), gw)
  // The icon's tinted box, `inner` over and under it, the name's two lines,
  // and `inner` under them: a row's names never touch the next row's headings.
  g.tileH = 5 * g.inner + g.icon + 2 * div(g.text * 5, 4)
  if (!round && width * 4 > height * 5) {
    // Wider than 5:4 (a panel held sideways, the 5.79" strip, a landscape
    // window): each name beside its icon, a row half as tall, as many across
    // as a name of a dozen letters leaves room for, widened to fill the row.
    g.beside = true
    g.icon = clamp(permille(cu, 75), 18, 40)
    g.tileH = Math.max(g.icon + 2 * g.inner, 2 * div(g.text * 5, 4)) + 2 * g.inner
    const least = Math.min(clamp(permille(cu, 350), 104, 180), gw)
    const across = clamp(div(gw + g.gap, least + g.gap), 1, 32)
    g.tileW = div(gw + g.gap, across) - g.gap
  }
  g.cols = clamp(div(gw + g.gap, g.tileW + g.gap), 1, 32)
  g.rows = Math.max(div(gh + g.gap, g.tileH + g.gap), 1)
  // On a round panel, the columns in the middle of the square inside the circle.
  if (round) g.x0 += div(Math.max(g.side - (g.cols * (g.tileW + g.gap) - g.gap), 0), 2)
  return g
}

// A round panel's list is a lens: a tile is full size at the circle's middle
// and smaller towards its rim, a watch's list, following the finger as the list
// scrolls. `top`: the tile's top in the list. Only what is drawn shrinks: the
// cell, and what a tap there does, stay.
function lens(g, top, scroll) {
  const dy = Math.abs(g.listY + top - scroll + div(g.tileH, 2) - g.cy)
  const reach = Math.max(g.radius, 1)
  const k = clamp(1000 - div(div(650 * dy * dy, reach), reach), 550, 1000)
  if (k >= 1000) return g
  const l = { ...g }
  l.icon = Math.max(permille(g.icon, k), 8)
  l.text = Math.max(permille(g.text, k), 8)
  l.inner = Math.max(permille(g.inner, k), 1)
  l.lift = Math.max(div(g.tileH - (5 * l.inner + l.icon + 2 * div(l.text * 5, 4)), 2), 0)
  return l
}

const chordHalf = (radius, dy) => (Math.abs(dy) >= radius ? 0 : Math.floor(Math.sqrt(radius * radius - dy * dy)))
// Glass with its corners rounded off `r` round (context.cornerRadius,
// panel_shape.nim): how far in from both edges a box at a corner keeps clear,
// and how far in from a side a pill `h` tall, its top `top` from the glass's
// top or bottom, keeps its round end on the glass.
const cornerInset = (r) => Math.ceil(r * 0.35)
const pillClear = (r, top, h) => {
  const a = r - h / 2
  const b = r - top - h / 2
  return a <= 0 || b <= 0 ? 0 : Math.ceil(a - Math.sqrt(Math.max(a * a - b * b, 0)))
}

// ------------------------------------------------------------------ the model

// What it shows, read again at each run: the host's scenes in the order they
// are drawn (by category), those the search holds, whether their categories
// get headings (wherever a scene has one), the panel's look, whether there is
// a gear, and the grid of the room the last render had.
// The host's scenes in the order shown, each given its group's name as its
// category: read and grouped when the list opens, as the frame's scene list
// stands then, and kept (a cache: read again where the interpreter was let go
// between renders). Every read of app.frame.scenes lists the host's scenes
// anew, which with 256 scenes is most of a render on an ESP32.
let listed = null

// The favourites first, each a copy of its scene (`fav`, `hue`: its own
// group's color), then every scene in its group. Where no scene has a category
// the rest are All scenes under them.
function listedScenes(app) {
  if (listed === null) {
    listed = []
    const groups = grouped(Array.isArray(app.frame.scenes) ? app.frame.scenes : [])
    const loved = favourites()
    const hues = {}
    groups.forEach((group, hue) => {
      const category = group.title === null ? (loved.length ? 'All scenes' : '') : group.title === 'Other' ? '' : group.title
      for (const scene of group.scenes) {
        scene.category = category
        if (!scene.name) scene.name = scene.id
        hues[scene.id] = hue
        listed.push(scene)
      }
    })
    const lead = []
    for (const id of loved) {
      const scene = listed.find((each) => each.id === id)
      if (scene) lead.push({ ...scene, category: FAVOURITES, fav: true, hue: hues[id] })
    }
    if (!lead.length) for (const scene of listed) if (scene.category === 'All scenes') scene.category = ''
    listed = lead.concat(listed)
  }
  return listed
}

let keptGrid = ['', null]

// The scenes picked as favourites, in the order they were picked: read from
// the frame when the list opens, written at once.
let favs = null

function favourites() {
  if (favs === null) {
    favs = []
    try {
      const ids = frameos.frame('favourites', '')
      if (Array.isArray(ids)) favs = ids.filter((id) => typeof id === 'string')
    } catch (e) {
      // the page's door shut, or a runtime from before it: none
    }
  }
  return favs
}

function setFavourite(id, on) {
  favs = favourites().filter((each) => each !== id)
  if (on) favs.push(id)
  try {
    frameos.frame('favourites', JSON.stringify(favs))
  } catch (e) {
    // kept for this opening alone
  }
  listed = null
}

function model(app) {
  const query = typeof app.state.query === 'string' ? app.state.query : ''
  const needle = query.toLowerCase()
  const holds = (text) => String(text || '').toLowerCase().includes(needle)
  const all = listedScenes(app)
  const entries = needle ? all.filter((s) => !s.fav && (holds(s.name) || holds(s.category) || holds(s.id))) : all
  const paper = !!app.frame.paper
  const slow = !(app.frame.fast ?? !paper)
  // Nothing on this frame takes a tap: e-paper whose event map binds its keys
  // and nothing else (every touch preset binds its edge swipes too).
  const map = app.frame.eventMap
  const keysOnly = paper && Array.isArray(map) && map.length > 0 && map.every((rule) => rule && rule.event === 'button')
  const home = !!app.state.home
  const room = Array.isArray(app.state.room) ? app.state.room : null
  const round = !!app.frame.round
  // The same grid while the room is: a tile (Tile, a memo()) is then drawn
  // again only when what it shows changed.
  const [gw, gh, gu, gc] = room
    ? [room[0], room[1], room[2], room[3] || 0]
    : [app.frame.width, app.frame.height, unitOf(app), app.frame.cornerRadius || 0]
  const gridKey = `${gw}:${gh}:${round}:${gu}:${gc}`
  if (gridKey !== keptGrid[0]) keptGrid = [gridKey, grid(gw, gh, round, gu, gc)]
  const g = keptGrid[1]
  const m = {
    app, query, entries, paper, slow, keysOnly, home, round, g,
    headed: entries.length > 0 && entries[0].category !== '',
    // Keys alone: no gear (its page wants a finger).
    gear: !!app.frame.framePage && !keysOnly,
    opener: typeof app.state.from === 'string' ? app.state.from : '',
  }
  spots(m)
  m.menu = menuAt(m)
  return m
}

// What its sizes are a share of: the panel's shorter edge up to 480, and in a
// window on a desktop a desktop's app's 400, so its letters keep their size
// there and a bigger window shows more of it.
function unitOf(app) {
  const edge = Math.round(Math.min(app.frame.width, app.frame.height) * (app.frame.scale || 1))
  return Math.min(edge, app.frame.inWindow ? 400 : 480)
}

// Where a group starts: the favourites are one whatever their categories.
const starts = (m, i) =>
  i === 0 || m.entries[i].category !== m.entries[i - 1].category || !m.entries[i].fav !== !m.entries[i - 1].fav
const heads = (m, i) => m.headed && starts(m, i)
const rowH = (m) => m.g.tileH + m.g.gap + (m.headed ? m.g.headingH : 0)

// Every cell's place in the list, its column and its top (`m.cols`, `m.tops`:
// two arrays of numbers, not one small array a cell), row after row. Where the
// categories have headings each starts a row of its own, its heading in a strip
// above it; without them the scenes flow on in one.
function spots(m) {
  const g = m.g
  m.cols = []
  m.tops = []
  let col = 0
  let top = g.y0 - g.listY + (m.headed ? g.headingH : 0)
  for (let i = 0; i < m.entries.length; i++) {
    if (i > 0) {
      if (heads(m, i)) {
        col = 0
        top += g.tileH + g.gap + g.headingH
      } else if (col + 1 >= g.cols) {
        col = 0
        top += g.tileH + g.gap
      } else col++
    }
    m.cols.push(col)
    m.tops.push(top)
  }
}

// The highlighted tile, the first when the highlight names no scene on the
// list; the tile count for the header's gear (after the last tile for the
// keys); -1 with nothing to highlight.
function highlighted(m) {
  const id = m.app.state.highlight
  if (m.gear && (id === GEAR_MARK || !m.entries.length)) return m.entries.length
  if (!m.entries.length) return -1
  return Math.max(
    m.entries.findIndex((e) => e.id === id),
    0,
  )
}

// Somebody did something: the idle timeout starts over. Every touch moves the
// stamp, two in one millisecond included, so the press changes the state and
// the dispatcher draws after it (the contract's `if-state-changed`).
let lastTouch = 0
let pressedAt = 0 // a press anywhere, kept out of the state (onEvent's pointerDown)
const touch = () => {
  lastTouch = Math.max(Date.now(), lastTouch + 0.001)
  frameos.setState('touchedAt', lastTouch)
}

// Where the finger has the list since the last get(), kept out of the state
// while it moves (a state set runs get(), docs/jsx-ui.md "Signals"); get()
// writes it there. A scroll asked for (scrollList) is the state's again.
let liveScroll = null
let scrolledAt = 0 // ... and when, the idle timeout's touch (no state set either)
const scrolled = (m) => (liveScroll !== null ? liveScroll : typeof m.app.state.scroll === 'number' ? m.app.state.scroll : 0)

// The list scrolled to `y`. The box goes there when what is asked for changes
// (docs/jsx-ui.md "scrollTop"), so the same place asked again is written
// another way ("300.0"): a finger may have moved the box since.
function scrollList(m, y) {
  y = Math.max(Math.round(y), 0)
  liveScroll = null
  scrolledAt = 0
  const last = m.app.state.want
  frameos.setState('want', last === String(y) ? y.toFixed(1) : String(y))
  frameos.setState('scroll', y)
}

// The list scrolled as little as it takes for the tile at `index` to show, with
// its heading where it starts a category. `centred`: one out of sight comes to
// the middle of the list instead, as the scene showing does when it opens.
function reveal(m, index, centred) {
  const g = m.g
  const col = m.cols[index]
  const tileTop = m.tops[index]
  const margin = g.y0 - g.listY
  let top = tileTop - margin
  if (heads(m, index - col)) top -= g.headingH
  const bottom = tileTop + g.tileH + Math.max(margin, g.foot)
  const y = scrolled(m)
  if (centred && (top < y || bottom > y + g.listH)) {
    // To the middle, then up to where a row starts, its heading's strip with
    // it: the list's first row shows whole. Short of the end, which the list
    // scrolls no further than.
    const want = Math.min(top - div(Math.max(g.listH - (bottom - top), 0), 2), m.tops[m.tops.length - 1] + g.tileH + g.pad - g.listH)
    let to = want
    for (let i = 0; i < m.tops.length; i++) {
      if (i === 0 || m.tops[i] !== m.tops[i - 1]) {
        const rowTop = i === 0 ? 0 : m.tops[i] - g.gap - (heads(m, i) ? g.headingH : 0)
        if (rowTop <= want && bottom - rowTop <= g.listH) to = rowTop
      }
    }
    scrollList(m, Math.max(to, 0))
  } else if (top < y) scrollList(m, top)
  else if (bottom > y + g.listH) scrollList(m, bottom - g.listH)
}

// The tile at `index` (wrapping around, through the gear where there is one)
// highlighted, and scrolled into sight. The gear is in the header: the list
// stays.
function highlight(m, index) {
  const count = m.entries.length + (m.gear ? 1 : 0)
  if (count <= 0) return
  const i = ((index % count) + count) % count
  if (i === m.entries.length) frameos.setState('highlight', GEAR_MARK)
  else {
    frameos.setState('highlight', m.entries[i].id)
    reveal(m, i, false)
  }
}

// The highlight a screenful of tiles on (1) or back (-1), and the list with it:
// the frame's `forward` and `back`, and Page Down and Up. Past the last tile it
// goes to the first, and back from the first to the last.
function screenful(m, delta) {
  const n = m.entries.length
  if (!n) return
  const g = m.g
  const step = Math.max(g.cols * Math.max(div(g.rows * (g.tileH + g.gap), rowH(m)), 1), 1)
  const lit = Math.min(highlighted(m), n)
  if (delta > 0) highlight(m, lit >= n - 1 ? 0 : Math.min(lit + step, n - 1))
  else highlight(m, lit === 0 ? n - 1 : Math.max(lit - step, 0))
}

// The tile a row below (or above) the highlighted one, in its column or the
// last of a shorter row: a category starts a row of its own. Past the last row
// the tile count (the gear, or around to the first), above the first -1.
function row(m, down) {
  const n = m.entries.length
  const lit = highlighted(m)
  if (lit < 0 || lit >= n) return down ? 0 : -1
  const col = m.cols[lit]
  const top = m.tops[lit]
  let result = down ? n : -1
  let rowTop = -1
  let i = down ? lit + 1 : lit - 1
  while (i >= 0 && i < n && (rowTop < 0 || m.tops[i] === rowTop || m.tops[i] === top)) {
    if (m.tops[i] !== top) {
      rowTop = m.tops[i]
      if (m.cols[i] <= col && (down || result < 0)) result = i
    }
    i += down ? 1 : -1
  }
  return result
}

// Show the scene at `index`, or at the tile count the gear: always the frame
// page, whose first row is the settings of the scene this was opened from.
function choose(m, index) {
  if (index >= 0 && index < m.entries.length) {
    goTo(m, m.entries[index].id)
  } else if (index === m.entries.length && m.gear) {
    frameos.dispatch('sceneSettings', { page: 'frame' })
  }
}

// A scene shown, with what it is to open on (`state`: a store scene's page, a
// scene's code). On a desktop it is a launcher: the scene picked opens beside
// it and the list stays open in its window until it is closed.
function goTo(m, sceneId, state) {
  if (m.home) frameos.setState('home', null)
  if (m.menu >= 0) closeMenu()
  frameos.setState('wentBack', !Array.isArray(m.app.frame.keptOpen))
  frameos.dispatch('setCurrentScene', state ? { sceneId, state } : { sceneId })
}

// ------------------------------------------------------------------ the menu

// The tile whose menu is open, by its scene and whether it is the favourites'
// copy: its index in what shows, -1 for none or gone.
function menuAt(m) {
  const menu = m.app.state.menu
  if (!menu || typeof menu !== 'object') return -1
  return m.entries.findIndex((e) => e.id === menu.id && !e.fav === !menu.fav)
}

function openMenu(m, index) {
  const entry = m.entries[index]
  if (!entry || m.keysOnly) return
  frameos.setState('menu', { id: entry.id, fav: !!entry.fav })
  frameos.setState('menuLit', null)
  frameos.setState('confirm', null)
  frameos.setState('asked', null)
  // Lit for the keys, where the highlight names this tile (a favourite's
  // other copy is lit by its first).
  if (m.entries.findIndex((e) => e.id === entry.id) === index) frameos.setState('highlight', entry.id)
  touch()
}

function closeMenu() {
  for (const key of ['menu', 'menuLit', 'confirm', 'asked']) frameos.setState(key, null)
}

// The frame's store as its host knows it, while a menu is open: null where
// there is none (the browser preview, a plane's render, the settings on the
// screen turned off).
function storeFacts() {
  try {
    const facts = frameos.store()
    return facts && typeof facts === 'object' && !facts.previewOnly ? facts : null
  } catch (e) {
    return null
  }
}

const isApp = (scene, id, name) => !scene.fav && (scene.id === id || String(scene.name || '').trim().toLowerCase() === name)

// What the menu of the tile at `index` offers: [words, what it does].
function menuItems(m, index, facts) {
  const entry = m.entries[index]
  const loved = favourites().includes(entry.id)
  const items = [
    ['Open', () => goTo(m, entry.id)],
    [
      loved ? 'Remove from favourites' : 'Add to favourites',
      () => {
        setFavourite(entry.id, !loved)
        closeMenu()
      },
    ],
  ]
  const row = facts && Array.isArray(facts.installed) ? facts.installed.find((r) => r && r.id === entry.id) : null
  // Kept while its update runs, so the keys' place in the menu stays.
  const asked = m.app.state.asked
  const update =
    row &&
    ((asked && asked.action === 'update' && asked.id === entry.id) ||
      (Array.isArray(facts.updates) && facts.updates.some((u) => u && u.store === row.store && u.to > u.from && !u.owner)))
  if (update) items.push(['Update', () => ask('update', entry.id, { store: row.store, name: entry.name })])
  const all = listedScenes(m.app)
  const store = all.find((s) => isApp(s, 'scene-store', 'scene store'))
  if (row && store && store.id !== entry.id) items.push(['Show in store', () => goTo(m, store.id, { open: row.store })])
  const editor = all.find((s) => isApp(s, 'code-editor', 'code editor'))
  if (editor && editor.id !== entry.id) items.push(['Edit code', () => goTo(m, editor.id, { open: entry.id })])
  if (facts && (row || facts.removeAny)) {
    const sure = m.app.state.confirm === entry.id
    items.push([
      sure ? 'Tap again to remove' : 'Remove from frame',
      () => (sure ? ask('remove', entry.id, row ? { store: row.store } : { id: entry.id }) : frameos.setState('confirm', entry.id)),
    ])
  }
  return items
}

// An update or a removal, asked of the frame's store: the menu stays open,
// saying how it goes, until it is closed (a removal that went closes it).
function ask(action, id, args) {
  frameos.setState('confirm', null)
  frameos.setState('asked', { action, id })
  frameos.storeAction(action, args)
  touch()
}

function menuStatus(m, facts) {
  const asked = m.app.state.asked
  if (!asked || !facts) return ''
  if (facts.busy) return facts.busy === 'remove' ? 'Removing…' : 'Updating…'
  if (facts.error) return SAID[facts.error] || `That did not work (${facts.error}).`
  if (facts.done === 'uptodate') return 'It is the newest version already.'
  return facts.done === 'update' ? 'Updated.' : ''
}

// The keys in an open menu: a step down (1) or up (-1) its items, `pick` the
// one lit, `close`.
function menuKey(m, how) {
  const items = menuItems(m, m.menu, storeFacts())
  const n = items.length
  const lit = typeof m.app.state.menuLit === 'number' ? m.app.state.menuLit : -1
  if (how === 'pick') {
    if (lit >= 0 && lit < n) items[lit][1]()
  } else if (how === 'close') closeMenu()
  else frameos.setState('menuLit', lit < 0 ? (how > 0 ? 0 : n - 1) : (lit + how + n) % n)
  touch()
  return true
}

// The menu over the list: under its tile where there is room, else over it,
// else beside it, inside the room the list has; tapped outside, it closes.
function menuView(m, width, height, small, facts) {
  const g = m.g
  const items = menuItems(m, m.menu, facts)
  const status = menuStatus(m, facts)
  const itemH = clamp(div(g.headerH * 3, 4), 24, 48)
  const lit = typeof m.app.state.menuLit === 'number' ? m.app.state.menuLit : -1
  const minX = g.round ? g.listX : g.pad
  const maxX = g.round ? g.listX + g.side : width - g.pad
  const minY = g.round ? g.listY : g.headerH
  const maxY = g.round ? g.listY + g.side : height - g.pad
  const w = Math.min(Math.max(small * 15, 160), maxX - minX)
  const h = (items.length + (status ? 1 : 0)) * itemH + 2 * g.inner
  const left = g.x0 + m.cols[m.menu] * (g.tileW + g.gap)
  const top = g.listY + m.tops[m.menu] - scrolled(m)
  const below = top + g.tileH + g.gap
  let x = clamp(left, minX, Math.max(maxX - w, minX))
  let y = below
  if (below + h > maxY) {
    y = top - g.gap - h
    if (y < minY) {
      y = clamp(top, minY, Math.max(maxY - h, minY))
      if (left + g.tileW + g.gap + w <= maxX) x = left + g.tileW + g.gap
      else if (left - g.gap - w >= minX) x = left - g.gap - w
    }
  }
  let box = `${at(x, y, w, h)} flex flex-col${px('py', g.inner)}${px('rounded', g.inner * 2)}`
  box += m.paper ? ' bg-white text-black border-2 border-black' : ' bg-zinc-800 border border-zinc-600'
  const rows = items.map(([words, act], i) => {
    let c = `shrink-0 flex items-center truncate${px('h', itemH)}${px('px', g.pad)}${px('text', small)}`
    if (i === lit) c += m.paper ? ' bg-black text-white' : ' bg-sky-600 text-white'
    else if (!m.paper) c += ' active:bg-zinc-600'
    return (
      <div className={c} look={i === lit ? 'picked' : 'option'} onClick={() => { act(); touch() }}>
        {words}
      </div>
    )
  })
  if (status) {
    rows.push(
      <div className={`shrink-0 flex items-center truncate${px('h', itemH)}${px('px', g.pad)}${px('text', Math.max(small - 2, 10))}${m.paper ? '' : ' text-sky-300'}`} look="muted">
        {status}
      </div>,
    )
  }
  return [
    <div className={at(0, 0, width, height)} onClick={() => { closeMenu(); touch() }} />,
    <div className={box} look="card">
      {rows}
    </div>,
  ]
}

// Back to the scene it was opened from: the dispatcher knows which. The frame's
// home has none, and stays.
function leave(m) {
  if (m.home) return
  frameos.setState('wentBack', true)
  frameos.dispatch('sceneSwitcher', {})
}

// Shown: the scene it was opened from is the highlighted one, the list's first
// when there is none or it is gone (then Close goes to the first), and the list
// scrolled to it at the first render, which knows the room (a layout's hole is
// not the panel).
function opened(app) {
  // A search is for this time: opened again, every scene shows.
  frameos.setState('query', '')
  // Opened from a scene: the way back is there, home or not before.
  if (typeof app.state.from === 'string' && app.state.from && app.state.home) frameos.setState('home', null)
  const m = model(app)
  const index = m.entries.findIndex((e) => e.id === m.opener)
  if (index < 0) frameos.setState('from', '')
  scrollList(m, 0)
  highlight(m, Math.max(index, 0))
  frameos.setState('revealing', true)
  touch()
}

// ------------------------------------------------------------------- input

// A key, by its role: next / down and prev / up walk the tiles, a press one
// step (a double press two, a triple three), primary shows the highlighted
// scene (opens the frame page on the gear), back and menu go back. A long press
// is the frame's where its event map binds it; one it leaves free goes back
// from the key that opens or from back, so a board of keys alone has a way out,
// and from an arrow moves a screenful, as a scene direction does (the XTEINK
// X4 Pro's page keys, whose hold no map binds).
function pressed(m, payload) {
  const action = payload.action
  const steps = action === 'press' ? 1 : action === 'doublePress' ? 2 : action === 'triplePress' ? 3 : 0
  let role = payload.role
  if (steps > 0) {
    // A board whose keys move nothing: its key walks the tiles, and its hold
    // (the frame's Home again) opens the one it is on.
    if ((role === 'primary' || role === 'refresh') && m.app.frame.arrowless) role = 'next'
    if (role === 'next' || role === 'down') highlight(m, highlighted(m) + steps)
    else if (role === 'prev' || role === 'up') highlight(m, highlighted(m) - steps)
    else if (role === 'primary' || role === 'refresh') choose(m, highlighted(m))
    else if (role === 'back' || role === 'menu') leave(m)
    else return false
    touch()
    return true
  }
  if (action !== 'longPress') return false
  if (['primary', 'refresh', 'menu', 'back'].includes(role)) leave(m)
  else if (['next', 'down', 'prev', 'up'].includes(role)) {
    screenful(m, role === 'next' || role === 'down' ? 1 : -1)
    touch()
  } else return false
  return true
}

// A keyboard: the arrows walk the grid, Tab the tiles one by one (Shift+Tab
// back) through the gear, Page Down and Up a screenful, Enter shows, Escape
// goes back. The highlight is its one focus.
function keyed(m, payload) {
  switch (payload.code) {
    case 'Tab':
      highlight(m, highlighted(m) + (payload.shift ? -1 : 1))
      break
    case 'ArrowRight':
      highlight(m, highlighted(m) + 1)
      break
    case 'ArrowLeft':
      highlight(m, highlighted(m) - 1)
      break
    case 'ArrowDown':
      highlight(m, row(m, true))
      break
    case 'ArrowUp':
      highlight(m, row(m, false))
      break
    case 'PageDown':
      screenful(m, 1)
      break
    case 'PageUp':
      screenful(m, -1)
      break
    case 'Enter':
    case 'NumpadEnter':
    case 'Space':
      choose(m, highlighted(m))
      break
    case 'Escape':
    case 'Backspace':
      leave(m)
      break
    case 'ContextMenu':
      openMenu(m, highlighted(m))
      break
    default:
      return false
  }
  touch()
  return true
}

// A key while a tile's menu is open walks the menu: a frame's buttons by their
// role, a keyboard's arrows and Tab; it picks, or closes it.
function menuPressed(m, payload) {
  const action = payload.action
  if (action !== 'press' && action !== 'doublePress' && action !== 'triplePress') return true
  const role = payload.role
  if (role === 'next' || role === 'down') return menuKey(m, 1)
  if (role === 'prev' || role === 'up') return menuKey(m, -1)
  if (role === 'primary' || role === 'refresh') return menuKey(m, 'pick')
  if (role === 'back' || role === 'menu') return menuKey(m, 'close')
  return false
}

function menuKeyed(m, payload) {
  switch (payload.code) {
    case 'ArrowDown':
    case 'ArrowRight':
      return menuKey(m, 1)
    case 'ArrowUp':
    case 'ArrowLeft':
      return menuKey(m, -1)
    case 'Tab':
      return menuKey(m, payload.shift ? -1 : 1)
    case 'Enter':
    case 'NumpadEnter':
    case 'Space':
      return menuKey(m, 'pick')
    case 'Escape':
    case 'Backspace':
    case 'ContextMenu':
      return menuKey(m, 'close')
  }
  return false
}

let fieldKey = false // the search field heard this key first (its onKeyDown)

// What it hears changes its state alone: the dispatcher draws again when the
// state changed (the contract's `renderAfter`), so onEvent asks for nothing.
export function onEvent(app, context) {
  const payload = context.payload || {}
  switch (context.event) {
    case 'setCurrentScene': {
      // What the dispatcher says it was opened from, and that scene's settings
      // for the gear: none kept from an earlier opening.
      const state = payload.state || {}
      for (const key of ['fields', 'values']) if (!(key in state)) frameos.setState(key, null)
      return false
    }
    case 'open':
      listed = null // the frame's scenes as they are now
      favs = null
      if (app.state.menu) closeMenu()
      frameos.setState('wentBack', null)
      if (app.state.away) {
        // Brought forward from its window: where it was, scrolled and
        // highlighted as it was left.
        frameos.setState('away', null)
        touch()
      } else opened(app)
      return false
    case 'close': {
      // Sent back by the dispatcher (its command again from anyone, a layout's
      // close) is going back too.
      const done = app.state.wentBack || app.state.goneBack || !Array.isArray(app.frame.keptOpen)
      frameos.setState('goneBack', null)
      frameos.setState('wentBack', null)
      // Done: opened again by name, it knows no scene to go back to. Else the
      // focus went to a window beside it: it stays open there.
      if (done) frameos.setState('from', '')
      frameos.setState('away', done ? null : true)
      return false
    }
    case 'pointerDown':
      // Anywhere on the panel: nobody leaves it yet. Kept here, not in the
      // state: a state that changed makes the press's render a whole get(),
      // 50 to 80 ms on an ESP32-S3 at the start of every drag of the list.
      pressedAt = Date.now()
      return false
    case 'button': {
      const m = model(app)
      if (m.menu >= 0) menuPressed(m, payload)
      else pressed(m, payload)
      return false
    }
    case 'back':
    case 'forward': {
      // The frame's back leaves, as on a phone; forward and a scene direction
      // while it shows (a held arrow, said with its `direction`) move a
      // screenful of tiles on or back.
      const m = model(app)
      if (m.menu >= 0) {
        if (context.event === 'back') closeMenu()
      } else if (context.event === 'back' && !payload.direction) leave(m)
      else screenful(m, context.event === 'forward' ? 1 : -1)
      touch()
      return false
    }
    case 'keyDown': {
      const inField = fieldKey
      fieldKey = false
      const m = model(app)
      if (!inField && m.menu >= 0) menuKeyed(m, payload)
      else if (!inField) keyed(m, payload)
      else if ((payload.code === 'Enter' || payload.code === 'NumpadEnter') && m.entries.length) {
        // Enter in the search shows the scene it found (the first, or the one lit).
        choose(m, Math.max(highlighted(m), 0))
        touch()
      }
      return false
    }
  }
  return false
}

// ----------------------------------------------------------------- the picture

const measured = new Map()
const fitted = new Map()

// How large the name of a tile is set: a word wider than the room is set
// smaller, down to 9 px, never broken inside. Its letters say which words
// might be; only those are set in type to see whether they wrap. Kept by all
// it depends on: a round panel's lens asks again at every step of a scroll,
// for every tile, with a handful of sizes.
function nameSize(title, room, size, pad, paper) {
  const key = `${title}\n${room}\n${size}\n${pad}\n${paper}`
  let fit = fitted.get(key)
  if (fit === undefined) {
    fit = fitName(title, room, size, pad, paper)
    if (fitted.size > 512) fitted.clear()
    fitted.set(key, fit)
  }
  return fit
}

function fitName(title, room, size, pad, paper) {
  const perMille = paper ? 640 : 600
  for (const word of title.split(/[ -]/)) {
    const letters = [...word].length
    while (letters * size * perMille > (room - 2 * pad) * 1000 && (size > 9 || pad > 0)) {
      const classes = `leading-tight${px('text', size)}${paper ? ' font-bold' : ''}`
      const key = `${word}\n${classes}\n${room - 2 * pad}`
      let one = measured.get(key)
      if (one === undefined) {
        const h = frameos.measureText([word, 'x'], { className: classes, width: room - 2 * pad })
        one = h[0] <= h[1] * 1.5
        if (measured.size > 512) measured.clear()
        measured.set(key, one)
      }
      if (one) break
      if (size > 9) size--
      else pad = 0
    }
  }
  return [size, pad]
}

function iconSvg(path, side, box) {
  return (
    <svg viewBox={box || '0 0 24 24'} className={`shrink-0${square(side)}`}>
      <path d={path} fill="currentColor" />
    </svg>
  )
}

// The frame page's gear, round; `wide`, the header's: wider than tall, its gear
// larger. Lit while the keys are on it: inverted on e-paper, ringed on an LCD.
function gearButton(m, size, lit, button, onClick, extra) {
  let c = `shrink-0 flex items-center justify-center rounded-full${px('h', size)}`
  const wide = !extra
  c += px('w', wide ? div(size * 8, 5) : size)
  if (m.paper && lit) c += ' bg-black text-white'
  else c += button + (lit ? ' border-2 border-sky-400' : '')
  return (
    <div className={c + (extra || '')} look={lit ? 'selected' : 'button'} onClick={onClick}>
      {iconSvg(GEAR, wide ? div(size * 4, 5) : div(size * 2, 3), '0 0 48 48')}
    </div>
  )
}

// The icon of a cell: the scene's own in its category's color, else its first
// letter on a rounded square of that color; black on e-paper. Lit, a tint
// behind it; a dot at its corner when it is the scene the list was opened from.
function cellIcon(paper, entry, g, hue, lit, showing) {
  const side = g.icon + 2 * g.inner
  const color = HUES[hue % HUES.length]
  let mark
  if (entry.icon) {
    mark = (
      <div className={`flex items-center justify-center${paper ? '' : ` text-[${color}]`}`}>{iconSvg(entry.icon, g.icon)}</div>
    )
  } else {
    let b = `flex items-center justify-center font-bold${square(div(g.icon * 9, 10))}${px('rounded', div(g.icon, 5))}${px('text', div(g.icon, 2))}`
    if (!paper) b += ` text-white bg-[${color}]`
    else b += lit ? ' border-2 border-white' : ' border-2 border-black'
    mark = <div className={b}>{[...entry.name][0] || ''}</div>
  }
  let dot = null
  if (showing) {
    const d = Math.max(6, div(g.text * 2, 3))
    const fill = !paper ? ' bg-sky-400' : lit ? ' bg-white' : ' bg-black'
    dot = <div className={`absolute rounded-full${px('top', 0)}${px('left', side - d)}${square(d)}${fill}`} look="accent" />
  }
  return (
    <div
      className={`relative shrink-0 flex items-center justify-center${square(side)}${px('rounded', g.inner * 2)}${lit && !paper ? ' bg-sky-400/25' : ''}`}
    >
      {mark}
      {dot}
    </div>
  )
}

// The scene at `index`, at its spot: a folder's icon, its name centred under it
// on two lines at most. Lit for the keys, the icon gets a tint and the name a
// filled label in the theme's `picked`; on e-paper the cell is inverted.
// A tile as a component: a piece of the list built again as it scrolls runs
// only the tiles whose props changed (a whole get() of the scene list was 70
// to 80 ms on an ESP32-S3, most of it its tiles).
const Tile = memo(({ paper, entry, index, col, top, g, hue, lit, showing }) =>
  tile(paper, entry, index, col, top, g, hue, lit, showing))
let current = null // the model the last get() made: what a tile's tap acts on

function tile(paper, entry, index, col, top, g, hue, lit, showing) {
  let c = at(g.x0 - g.listX + col * (g.tileW + g.gap), top, g.tileW, g.tileH)
  c += px('gap', g.inner) + px('rounded', g.inner * 2)
  if (g.beside) c += px('px', g.inner) + ' flex flex-row items-center'
  else c += px('pt', g.inner + g.lift) + ' flex flex-col items-center'
  if (paper) c += lit ? ' bg-black text-white' : ''
  else c += ' active:bg-sky-400/15'
  // The room the name has: the cell, or beside the icon what the icon leaves.
  const room = g.beside ? g.tileW - (g.icon + 2 * g.inner) - 3 * g.inner : g.tileW
  const [size, pad] = nameSize(entry.name, room, g.text, g.beside ? Math.max(div(g.inner, 2), 1) : g.inner, paper)
  let n = g.beside ? 'min-w-0 text-left line-clamp-2 leading-tight' : 'max-w-full text-center line-clamp-2 leading-tight'
  n += px('text', size) + px('px', pad) + px('rounded', g.inner)
  if (paper) n += ' font-bold'
  else if (lit) n += ' bg-sky-600 text-white'
  return (
    <div className={c} onClick={() => tapped(current, index)} onLongPress={() => openMenu(current, index)}>
      {cellIcon(paper, entry, g, hue, lit, showing)}
      <span className={n} look={lit && !paper ? 'picked' : undefined}>
        {entry.name}
      </span>
    </div>
  )
}

// A category's name over the row it starts, small, with a rule under it across
// the row: a file manager's sections.
function heading(m, col, top, title) {
  const g = m.g
  let c = at(g.x0 - g.listX + col * (g.tileW + g.gap), top - g.headingH, g.cols * (g.tileW + g.gap) - g.gap, g.headingH - g.gap)
  c += ` flex items-end${px('px', g.inner)}${px('pb', div(g.inner, 2))}${px('text', Math.max(g.text - 1, 10))}`
  c += m.paper ? ' border-b-2 border-black' : ' border-b border-zinc-500/40'
  return (
    <div className={c}>
      <span className={`truncate font-bold${m.paper ? '' : ' text-zinc-400'}`} look="muted">
        {title || 'Other'}
      </span>
    </div>
  )
}

// A tile, Close or the gear: what it does is the next picture (a switch), so
// the handler asks for none (false).
function tapped(m, index) {
  touch()
  if (index < m.entries.length) choose(m, index)
  else if (index === m.entries.length) leave(m)
  else choose(m, m.entries.length)
  return false
}

function searched(m, value) {
  // Typed into the search: the list again, from its top, the first match lit.
  frameos.setState('query', value)
  const next = model(m.app)
  scrollList(next, 0)
  if (next.entries.length) highlight(next, 0)
  touch()
}

// A rectangular panel's header: the title, the search, the gear, Close; on a
// frame that takes no taps the title alone.
function header(m, width, size, small, button, lit) {
  const g = m.g
  const count = m.entries.length
  // The search, the gear and Close stand in one line, one height.
  const buttonH = g.buttonH
  let search = null
  if (!m.keysOnly) {
    // What rounded corners take of the header, against square glass's ends,
    // comes off the search's width, so the title keeps its room.
    let c = `shrink min-w-0 rounded-full${px('w', clamp(div(width * 2, 5) - 2 * (g.ends - g.squareEnds), 64, Math.max(small * 16, 64)))}`
    c += px('h', buttonH) + px('px', Math.max(6, small)) + px('text', small)
    c += m.paper ? ' border-2 border-black bg-white text-black' : ' bg-zinc-800 focus:bg-zinc-700 placeholder:text-zinc-500'
    search = (
      <input
        className={c}
        look="field"
        value={m.query}
        placeholder="Search"
        onChange={(e) => searched(m, e.value ?? e.target?.value ?? '')}
        onKeyDown={() => {
          fieldKey = true
          return false
        }}
      />
    )
  }
  const gear = m.gear ? gearButton(m, buttonH, lit === count, button, () => tapped(m, count + 1)) : null
  let close = null
  if (!m.keysOnly && !m.home) {
    close = (
      <div
        className={`shrink-0 flex items-center rounded-full${px('h', buttonH)}${px('px', Math.max(6, small))}${px('text', small)}${button}`}
        look="button"
        onClick={() => tapped(m, count)}
      >
        Close
      </div>
    )
  }
  return (
    <div
      className={`${at(0, 0, width, g.headerH)} flex items-center${m.paper ? ' border-b-2 border-black' : ''}${px('gap', g.gap)}${px('px', g.ends)}`}
      look="bar"
    >
      <span className={`grow truncate font-bold${px('text', size)}`}>Scenes</span>
      {search}
      {gear}
      {close}
    </div>
  )
}

// A round panel's: the list fills the square inside the circle, the title is in
// the arc above it and Close in the one below. Every box is cut to the chord it
// sits on, so no corner leaves the circle.
function roundChrome(m, size, small, button, lit) {
  const g = m.g
  const count = m.entries.length
  const gap = g.gap * 3
  const arc = g.y0 - (g.cy - g.radius)
  const h = Math.max(Math.min(clamp(div(g.headerH * 7, 10), 16, 44), arc - gap), 8)
  const top = g.y0 - div(gap, 2) - h
  const titleHalf = Math.max(chordHalf(g.radius, g.cy - top) - 2, 4)
  const closeTop = g.y0 + g.side + div(gap, 2)
  const closeHalf = Math.max(chordHalf(g.radius, closeTop + h - g.cy) - 2, 4)
  // The gear left of Close, the two centred on the chord together.
  const gearW = m.gear ? h + gap : 0
  const closeW = Math.max(Math.min(2 * closeHalf - gearW, Math.max(small * 6, 72)), 8)
  const left = g.cx - div(closeW + gearW, 2)
  return [
    <div className={`${at(g.cx - titleHalf, top, 2 * titleHalf, h)} flex items-center justify-center truncate font-bold${px('text', size)}`}>
      Scenes
    </div>,
    m.home ? null : (
      <div
        className={`${at(left + gearW, closeTop, closeW, h)} flex items-center justify-center rounded-full${px('text', small)}${button}`}
        look="button"
        onClick={() => tapped(m, count)}
      >
        Close
      </div>
    ),
    m.gear ? gearButton(m, h, lit === count, button, () => tapped(m, count + 1), ` absolute${px('left', left)}${px('top', closeTop)}`) : null,
  ]
}

let built = '' // the pieces the last render built tiles in: a scroll that keeps them needs no render
// Set by a scroll that needs other pieces built (a round panel's lens: every
// step): the list's pieces run again, alone (Pieces), no get().
const listMoved = signal(0)

// The list's pieces: only the tiles near what it shows are built, those in it
// and a row more each way. A component of its own, so a scroll into another
// piece runs it alone: a whole get() of the list was 50 ms of an ESP32-S3's
// frame on the SenseCAP Indicator, and 115 on the Advance 7.0".
const Pieces = ({ m, lit }) => {
  listMoved.value
  const g = m.g
  const count = m.entries.length
  const scroll = scrolled(m)
  built = shownPieces(m, scroll)
  const pieces = []
  let group = -1
  for (let first = 0, p = 0; first < count; first += PIECE, p++) {
    const last = Math.min(first + PIECE, count) - 1
    const top = m.tops[first] - (heads(m, first) ? g.headingH : 0)
    const bottom = m.tops[last] + g.tileH
    const shows = built[p] === '1'
    const children = []
    for (let i = first; i <= last; i++) {
      const entry = m.entries[i]
      if (!entry.fav && starts(m, i)) group++
      if (!shows) continue
      const col = m.cols[i]
      const tileTop = m.tops[i]
      if (heads(m, i)) children.push(heading(m, col, tileTop - top, entry.category))
      // A favourite in the color of its own group, with a key of its own: its
      // copy and the scene itself may be in one piece.
      children.push(
        <Tile key={entry.fav ? '*' + entry.id : entry.id} paper={m.paper} entry={entry} index={i} col={col} top={tileTop - top}
          g={g.round ? lens(g, tileTop, scroll) : g} hue={entry.fav ? entry.hue || 0 : group} lit={i === lit}
          showing={entry.id === m.opener} />
      )
    }
    pieces.push(<div className={at(0, top, g.listW, bottom - top)}>{children}</div>)
  }
  return pieces
}

function shownPieces(m, y) {
  const g = m.g
  const count = m.entries.length
  const ends = count > 0 ? m.tops[count - 1] + g.tileH : 0
  y = clamp(y, 0, Math.max(ends + (g.round ? 0 : g.pad) - g.listH, 0))
  const near = rowH(m)
  const shown = []
  for (let first = 0; first < count; first += PIECE) {
    const last = Math.min(first + PIECE, count) - 1
    const top = m.tops[first] - (heads(m, first) ? g.headingH : 0)
    const bottom = m.tops[last] + g.tileH
    shown.push(bottom >= y - near && top <= y + g.listH + near ? 1 : 0)
  }
  return shown.join('')
}

export function get(app, context) {
  const width = context.targetWidth || context.imageWidth || app.frame.width
  const height = context.targetHeight || context.imageHeight || app.frame.height
  const unit = unitOf(app)
  // The glass's rounded corners where this is the panel's whole canvas; none in
  // a window or a layout's hole.
  const corners = context.cornerRadius || 0
  const room = app.state.room
  if (!Array.isArray(room) || room[0] !== width || room[1] !== height || room[2] !== unit || (room[3] || 0) !== corners)
    frameos.setState('room', [width, height, unit, corners])
  // A tile's menu reads the frame's store while it is open; a removal it asked
  // for that went closes it, and the list is read again without the scene.
  const asked = app.state.menu ? app.state.asked : null
  const facts = app.state.menu ? storeFacts() : null
  const removed = !!asked && asked.action === 'remove' && !!facts && !facts.busy && !facts.error && facts.done === 'remove'
  if (removed) {
    setFavourite(asked.id, false)
    closeMenu()
  }
  const m = model(app)
  current = m
  if (removed) m.menu = -1 // the state says so from the next run
  if (m.opener && !m.entries.some((e) => e.id === m.opener)) {
    // Gone from the list since it opened: Close goes to the list's first.
    frameos.setState('from', '')
    m.opener = ''
  }
  if (app.state.revealing) {
    // Just opened: the scene it was opened from in sight, in the middle of the
    // list where it is further down, measured in the room this render has (a
    // layout's hole, a window), which the open did not know.
    frameos.setState('revealing', false)
    scrollList(m, 0)
    const lit = highlighted(m)
    if (lit >= 0 && lit < m.entries.length) reveal(m, lit, true)
  }
  // Back by itself once nobody has touched it for a while, but for the frame's
  // home; left open in a window, it waits for whoever brings it forward again.
  const idle = m.home ? IDLE_HOME : m.slow ? IDLE_SLOW : IDLE_FAST
  if (app.state.away) frameos.setNextSleep(idle)
  else {
    const now = Date.now()
    const touchedAt = Math.max(typeof app.state.touchedAt === 'number' ? app.state.touchedAt : now, pressedAt, scrolledAt)
    const since = (now - touchedAt) / 1000
    if (since >= idle) {
      leave(m)
      frameos.setNextSleep(idle)
    } else frameos.setNextSleep(Math.max(idle - since, 1))
  }

  const g = m.g
  const lit = highlighted(m)
  const size = clamp(div(g.headerH * 45, 100), 12, 32)
  const small = Math.max(div(size * 3, 4), 10)
  const button = m.paper ? ' border-2 border-black' : ' bg-zinc-800 active:bg-zinc-600'
  const count = m.entries.length
  // Where the finger left the list, into the state (what a get() after an
  // interpreter let go starts from).
  if (liveScroll !== null && app.state.scroll !== liveScroll) frameos.setState('scroll', liveScroll)
  if (scrolledAt > (typeof app.state.touchedAt === 'number' ? app.state.touchedAt : 0)) frameos.setState('touchedAt', scrolledAt)
  const onScroll = (e) => {
    const y = e.scrollTop ?? e.target?.scrollTop ?? 0
    // Kept out of the state: a scroll runs no get() (liveScroll, Pieces).
    liveScroll = y
    scrolledAt = Date.now()
    // The list moved under a tile's menu: it closes, as a phone's does.
    if (m.menu >= 0) {
      frameos.setState('scroll', y)
      return closeMenu()
    }
    // The pieces built still cover what shows: nothing to build again (a round
    // panel's lens changes with every step).
    if (!g.round && shownPieces(m, y) === built) return false
    listMoved.value = listMoved.peek() + 1
  }
  let empty = null
  if (!count) {
    const c = g.round ? at(g.listX, g.listY, g.side, g.side) : at(0, g.y0, width, Math.max(height - g.y0, 1))
    empty = (
      <div className={`${c} flex items-center justify-center text-center${px('text', size)}`}>
        {m.query ? 'No scenes match.' : 'No scenes installed yet.'}
      </div>
    )
  }
  // E-paper's white and black; an LCD's dark page covers every pixel, so a press
  // repaints only what it changed. The list first: its place in the tree is
  // what its scroll is kept by.
  return (
    <div className={m.paper ? 'bg-white text-black' : 'bg-zinc-950 text-white'} look="page">
      <div
        className={`${at(g.listX, g.listY, g.listW, g.listH)} overflow-y-auto${g.round ? '' : px('pb', g.pad)}`}
        scrollTop={typeof app.state.want === 'string' ? app.state.want : '0'}
        onScroll={onScroll}
      >
        <Pieces m={m} lit={lit} />
      </div>
      {g.round ? roundChrome(m, size, small, button, lit) : header(m, width, size, small, button, lit)}
      {empty}
      {m.menu >= 0 ? menuView(m, width, height, small, facts) : null}
    </div>
  )
}
