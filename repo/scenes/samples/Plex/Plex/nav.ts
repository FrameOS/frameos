// Where the browser is: a stack of screens, the newest on top, and which of
// a screen's things the keys are on. It is kept two ways at once:
// frameos.remember, which the next event already sees (three presses of the
// knob before a render move three places), and the private `nav` field on
// the frame's disk, which outlives a frame that sleeps between pictures.
//
// The screens: `home` (now playing, continue watching, recently added),
// `playing` (what plays, a player at a time), `list` (a poster grid: a
// library, continue watching or recently added, a page at a time),
// `libraries`, `item` (a title's page, with its seasons or episodes) and
// `player` (a movie or an episode playing on the frame itself).

export type Screen = {
  v: 'home' | 'playing' | 'list' | 'libraries' | 'item' | 'player'
  // A list's source ("continue", "recent", "library") and a library's key
  // or, from the settings, its name.
  src?: string
  id?: string
  name?: string
  // A title's ratingKey, or, from the settings, words to find it by.
  key?: string
  find?: string
  // The player's start: where in the title (ms), and whether it already
  // played (a frame started again then takes the server's place for it).
  at?: number
  played?: boolean
  page?: number
  // What the keys are on (undefined: nothing, until a key is pressed).
  focus?: number
  // How far a shelf of the home screen was moved by its arrows.
  shift?: Record<string, number>
  // Put up by itself: because something started playing (`auto`), or by
  // the cycle through the titles (`walk`).
  auto?: boolean
  walk?: boolean
}

export type Nav = {
  stack: Screen[]
  // The settings the stack was made from: when they change, it starts over.
  seen: string
  // When someone last pressed or tapped something.
  touched: number
  // The cycle through the titles for a frame nobody touches.
  walk?: { i: number; at: number; n?: number }
}

// What a press of the knob does on each thing the keys can be on.
export type Target = {
  a: 'open' | 'list' | 'libraries' | 'playing' | 'page' | 'signIn' | 'refresh' | 'shift' | 'play'
  key?: string
  src?: string
  id?: string
  name?: string
  by?: number
  row?: number
  // Where a title starts playing (ms).
  at?: number
}

export function navNow(app?: any): Nav | null {
  const kept = frameos.recall('nav') as any
  if (kept && Array.isArray(kept.stack)) return kept
  let saved = app ? app.state.nav : null
  if (typeof saved === 'string') {
    try {
      saved = saved ? JSON.parse(saved) : null
    } catch (e) {
      saved = null
    }
  }
  return saved && Array.isArray(saved.stack) && saved.stack.length ? saved : null
}

export function keepNav(nav: Nav) {
  frameos.remember('nav', nav)
  frameos.setState('nav', nav)
}

export const topOf = (nav: Nav): Screen => nav.stack[nav.stack.length - 1]

function change(edit: (nav: Nav) => void) {
  const nav = navNow()
  if (!nav) return false
  const next: Nav = JSON.parse(JSON.stringify(nav))
  edit(next)
  next.touched = Date.now()
  keepNav(next)
  return true
}

// A screen on top of the one showing (a title opened, a library, a list).
export function push(screen: Screen) {
  return change((nav) => {
    if (nav.stack.length >= 8) nav.stack.splice(1, 1)
    nav.stack.push(screen)
  })
}

// One step up. False on the first screen: the frame's own Back is then the
// frame's.
export function back() {
  const nav = navNow()
  if (!nav || nav.stack.length < 2) return false
  return change((next) => {
    next.stack.pop()
  })
}

// The keys moved to `focus` on the top screen.
export function focusTo(focus: number) {
  return change((nav) => {
    topOf(nav).focus = focus
  })
}

// Another page of a grid; the keys land on its first or its last title.
export function turnPage(by: number, focusLast = false) {
  return change((nav) => {
    const screen = topOf(nav)
    screen.page = Math.max(0, (screen.page || 0) + by)
    screen.focus = focusLast ? 1e6 : screen.focus === undefined ? undefined : 0
  })
}

// A shelf of the home screen moved along by its arrows.
export function shiftShelf(row: string, by: number) {
  return change((nav) => {
    const screen = topOf(nav)
    const shift = { ...(screen.shift || {}) }
    shift[row] = Math.max(0, (shift[row] || 0) + by)
    screen.shift = shift
    // An arrow tapped is a finger's: the keys' place goes.
    screen.focus = undefined
  })
}

// A tap or a press that only asks for something (a new sign-in code, a read
// again), for the next render to do.
export const askFor = (what: string) => {
  frameos.remember('ask', what)
  const nav = navNow()
  if (nav) keepNav({ ...nav, touched: Date.now() })
  return true
}

// What a target does. Opened with a key, the new screen has the keys on its
// first thing; with a finger, on nothing.
export function act(target: Target | undefined, keys = false) {
  if (!target) return false
  const focus = keys ? 0 : undefined
  if (target.a === 'open') return push({ v: 'item', key: target.key, focus })
  if (target.a === 'play') {
    // The glass is the video's from this render on: a layout gives it before
    // the scene draws (docs/scene-layouts.md "Full screen").
    frameos.setState('fullScreen', true)
    return push({ v: 'player', key: target.key, at: target.at || 0 })
  }
  if (target.a === 'list') return push({ v: 'list', src: target.src, id: target.id, name: target.name, focus })
  if (target.a === 'libraries') return push({ v: 'libraries', focus })
  if (target.a === 'playing') return push({ v: 'playing', focus: target.by || 0 })
  if (target.a === 'page') return turnPage(target.by || 1)
  if (target.a === 'signIn') return askFor('signIn')
  if (target.a === 'refresh') return askFor('refresh')
  return false
}
