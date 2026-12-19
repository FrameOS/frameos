// Where the frame is: a tab (Home, Libraries, Remote) with a stack of screens
// opened from it, and which thing on the screen the keys are on.

export type Tab = 'home' | 'libraries' | 'remote'
export const TABS: Tab[] = ['home', 'libraries', 'remote']

export type Screen = {
  v: 'home' | 'libraries' | 'library' | 'list' | 'item' | 'remote' | 'play'
  id?: string
  name?: string
  list?: string
  sort?: string
  artists?: boolean
  page?: number
  from?: number
  // The stop the keys are on: an id, '*' for the first, '' for none yet.
  at?: string
  auto?: boolean
  walk?: boolean
}

export type Nav = {
  tab: Tab
  stack: Screen[]
  rail: boolean
  seen: string
  touched: number
  walk?: { i: number; at: number; n: number }
}

export type Go =
  | { a: 'open'; id: string }
  | { a: 'lib'; id: string }
  | { a: 'list'; list: string; id?: string }
  | { a: 'tab'; tab: Tab }
  | { a: 'page'; by: number }
  | { a: 'sort'; sort: string }
  | { a: 'artists'; on: boolean }
  | { a: 'play'; id: string; from: number }
  | { a: 'ask'; ask: Ask }

// What a render does for a tap or a key: anything that talks to the server.
export type Ask = { do: string; id?: string; n?: number; text?: string }

export type Stop = { id: string; go: Go; row: number }

// What the last render showed, for the keys.
export type Shown = { v: string; depth: number; ids: string[]; gos: Go[]; rows: number[]; cols: number; page: number; pages: number; tabs: Tab[]; main: number }

export function rootOf(tab: Tab): Screen {
  return { v: tab === 'home' ? 'home' : tab === 'libraries' ? 'libraries' : 'remote' }
}

export function navOf(app: any): Nav | null {
  const kept = frameos.recall('nav') as Nav | undefined
  if (kept && kept.stack) return kept
  let saved = app?.state?.nav
  if (typeof saved === 'string') {
    try {
      saved = JSON.parse(saved)
    } catch (e) {
      saved = null
    }
  }
  if (!saved || !Array.isArray(saved.stack) || !saved.stack.length) return null
  // A video does not outlive the frame's memory.
  const stack = saved.stack.filter((x: Screen) => x && x.v !== 'play')
  return stack.length ? { ...saved, stack } : null
}

export function keepNav(nav: Nav, disk = true) {
  frameos.remember('nav', nav)
  if (disk) frameos.setState('nav', nav)
}

export const topOf = (nav: Nav) => nav.stack[nav.stack.length - 1]

export function ask(what: Ask) {
  const list = (frameos.recall('asks') as Ask[] | undefined) || []
  list.push(what)
  frameos.remember('asks', list.slice(-6))
  return true
}

export function takeAsks(): Ask[] {
  const list = (frameos.recall('asks') as Ask[] | undefined) || []
  if (list.length) frameos.remember('asks', null)
  return list
}

// Does what a stop does. `keys` is true when a key pressed it: the screen it
// opens then shows where the keys are from the start.
export function go(app: any, what: Go, keys = false): boolean {
  const nav = navOf(app)
  // Asks need no place: signing in has none yet.
  if (what.a === 'ask') {
    if (nav) {
      nav.touched = Date.now()
      nav.rail = false
      keepNav(nav, false)
    }
    return ask(what.ask)
  }
  if (!nav) return false
  const top = topOf(nav)
  const first = keys ? '*' : ''
  nav.touched = Date.now()
  nav.rail = false
  if (what.a === 'tab') {
    nav.tab = what.tab
    nav.stack = [{ ...rootOf(what.tab), at: first }]
  } else if (what.a === 'open') nav.stack.push({ v: 'item', id: what.id, at: first })
  else if (what.a === 'lib') nav.stack.push({ v: 'library', id: what.id, at: first })
  else if (what.a === 'list') nav.stack.push({ v: 'list', list: what.list, id: what.id, at: first })
  else if (what.a === 'play') {
    if (top.v === 'play') nav.stack.pop()
    nav.stack.push({ v: 'play', id: what.id, from: what.from })
    // The glass is the video's from this render on: a layout reads the field
    // before the scene draws (docs/scene-layouts.md "Full screen").
    frameos.setState('fullScreen', true)
  }
  else if (what.a === 'page') {
    top.page = Math.max(0, (top.page || 0) + what.by)
    top.at = keys ? (what.by < 0 ? 'last' : '*') : ''
  } else if (what.a === 'sort') {
    top.sort = what.sort
    top.page = 0
  } else if (what.a === 'artists') {
    top.artists = what.on
    top.page = 0
  }
  if (nav.stack.length > 10) nav.stack.splice(1, nav.stack.length - 10)
  keepNav(nav)
  return true
}

export function back(app: any): boolean {
  const nav = navOf(app)
  if (!nav) return false
  nav.touched = Date.now()
  if (topOf(nav).v === 'play') {
    ask({ do: 'stop' })
    frameos.setState('fullScreen', false)
  }
  if (nav.stack.length > 1) nav.stack.pop()
  else if (!nav.rail) nav.rail = true
  else return false
  keepNav(nav)
  return true
}

function shownNow(): Shown | null {
  return (frameos.recall('shown') as Shown | undefined) || null
}

// Where the keys are on the last screen drawn (-1: nowhere yet).
function indexOf(nav: Nav, shown: Shown) {
  const at = topOf(nav).at || ''
  if (at === '*') return 0
  if (at === 'last') return shown.ids.length - 1
  return shown.ids.indexOf(at)
}

function focusOn(nav: Nav, shown: Shown, i: number) {
  topOf(nav).at = shown.ids[Math.max(0, Math.min(shown.ids.length - 1, i))] || ''
  nav.touched = Date.now()
  keepNav(nav, false)
  return true
}

// next and prev: the tabs when the keys are on them, else the screen's stops,
// a page further at the end of a paged grid.
export function step(app: any, by: number): boolean {
  const nav = navOf(app)
  const shown = shownNow()
  if (!nav || !shown) return false
  if (nav.rail) {
    const i = Math.max(0, shown.tabs.indexOf(nav.tab))
    const n = shown.tabs.length || 1
    nav.tab = shown.tabs[(i + by + n) % n] || nav.tab
    nav.stack = [rootOf(nav.tab)]
    nav.touched = Date.now()
    keepNav(nav)
    return true
  }
  if (!shown.ids.length) return false
  const i = indexOf(nav, shown)
  const next = i < 0 ? (by > 0 ? 0 : shown.ids.length - 1) : i + by
  if (next >= shown.ids.length && shown.page + 1 < shown.pages) return go(app, { a: 'page', by: 1 }, true)
  if (next < 0 && shown.page > 0) return go(app, { a: 'page', by: -1 }, true)
  return focusOn(nav, shown, next)
}

// Up and down: a row of the home screen or of a grid.
export function stepRow(app: any, by: number): boolean {
  const nav = navOf(app)
  const shown = shownNow()
  if (!nav || !shown || nav.rail || !shown.ids.length) return step(app, by)
  const i = indexOf(nav, shown)
  if (shown.cols > 1) {
    const next = i < 0 ? 0 : i + by * shown.cols
    if (next >= shown.ids.length && shown.page + 1 < shown.pages) return go(app, { a: 'page', by: 1 }, true)
    if (next < 0 && shown.page > 0) return go(app, { a: 'page', by: -1 }, true)
    return focusOn(nav, shown, next)
  }
  const row = i < 0 ? (by > 0 ? -1 : shown.rows[shown.rows.length - 1] + 1) : shown.rows[i]
  let next = -1
  for (let k = 0; k < shown.rows.length; k++) {
    if (by > 0 && shown.rows[k] > row) {
      next = k
      break
    }
    if (by < 0 && shown.rows[k] < row) next = k
  }
  if (by < 0 && next >= 0) next = shown.rows.indexOf(shown.rows[next])
  if (next < 0) return true
  return focusOn(nav, shown, next)
}

// The knob's press: a tab when the keys are on the tabs; else the first press
// shows where the keys are, the next one opens it.
export function press(app: any): boolean {
  const nav = navOf(app)
  const shown = shownNow()
  if (!shown) return false
  // Signing in has no place yet: its one thing to do (a new code).
  if (!nav) return shown.main >= 0 ? go(app, shown.gos[shown.main], true) : shown.ids.length === 1 ? go(app, shown.gos[0], true) : false
  if (nav.rail) return go(app, { a: 'tab', tab: nav.tab }, true)
  if (shown.ids.length === 1) return go(app, shown.gos[0], true)
  const i = indexOf(nav, shown)
  // A screen with one thing to do (a new code) does it at the first press.
  if (i < 0 && shown.main >= 0) return go(app, shown.gos[shown.main], true)
  if (i < 0) return shown.ids.length ? focusOn(nav, shown, 0) : false
  return go(app, shown.gos[i], true)
}
