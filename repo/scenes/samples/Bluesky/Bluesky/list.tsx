// A long list, drawn a little at a time.
//
// On a screen that follows a finger the list is one column that scrolls
// (docs/jsx-ui.md, "Scrolling and clipping"): every row is measured once at
// its width (frameos.measure, the layout's own), the rows near what shows
// are built (half a screen above, most of one below: what a flick needs
// before the next render, and no more, since every row built is memory a
// small board has for the posts' pictures) and the rest are two spacers of the
// height they add up to, so the box scrolls as if it held them all and the
// frame keeps a thousand nodes, not tens of thousands. Its onScroll keeps
// where the reader is and asks for a render only when they come near the
// edge of what is built, or near the end of what was read (the next page
// is read then). A row the list starts or loses above the reader (newer
// posts let go to keep memory) moves the scroll by its height, so what they
// read stays where it was.
//
// On e-paper there is no scrolling: the rows that fit whole are a page,
// with Previous and Next under it. A row's pictures are at most a little
// under half the page tall, and smaller still where that lets the row fit
// the room left on the page (a third of the page at the least), so a tall
// picture does not leave a page with one post on it. Where a row still does
// not fit and the room left is worth it, its top shows there and the next
// page starts with it whole. The frame's keys walk a mark down the page and
// on to the next, its knob and a swipe turn pages.
import { ask, touch } from './nav'
import { Icon } from './ui'
import type { Sizes, Theme } from './ui'

// `el` draws the row `w` wide, its pictures at most `most` tall when that is
// given; `fits` says it has pictures a smaller `most` makes shorter.
export type Row = { k: string; el: (w: number, most?: number) => any; open?: () => void; fits?: boolean }
export type ListBox = {
  view: string
  w: number
  h: number
  rows: Row[]
  // There is more to read after the last row.
  more: boolean
  // Start at the top (a list read again, another view in this place).
  reset?: boolean
  // What the rows' heights depend on besides the width.
  sig: string
  // A round panel: no scroll bar (the runtime's, along the rim, is a short
  // stroke there once the list is long).
  round?: boolean
  t: Theme
  z: Sizes
}

// Every row's height, measured once at its width and the sizes it was
// drawn at (its pictures at most `most` tall), kept in the frame's memory.
function measured(row: Row, w: number, sig: string, most?: number): number {
  const key = `${w}|${sig}`
  let kept = frameos.recall('heights') as any
  if (!kept || kept.sig !== key || Object.keys(kept.h || {}).length > 600) kept = { sig: key, h: {} }
  const name = most ? `${row.k}@${most}` : row.k
  let h = kept.h[name]
  if (!(h > 0)) {
    h = 80
    try {
      h = Math.max(1, Math.ceil(frameos.measure(row.el(w, most), { width: w }).height))
    } catch (error) {
      frameos.log(`Bluesky: could not measure a row: ${error}`)
    }
    kept.h[name] = h
    frameos.remember('heights', kept)
  }
  return h
}
const heightsOf = (rows: Row[], w: number, sig: string, most?: number) => rows.map((row) => measured(row, w, sig, most))

function offsetsOf(heights: number[]) {
  const offs = [0]
  for (const h of heights) offs.push(offs[offs.length - 1] + h)
  return offs
}
// The row a height down the list is in.
function rowAt(offs: number[], y: number) {
  let lo = 0
  let hi = offs.length - 2
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (offs[mid] <= y) lo = mid
    else hi = mid - 1
  }
  return Math.max(0, lo)
}

type Kept = { top: number; key: string; at: number; from: number; to: number; total: number; win: [string, number][] }
const keptOf = (view: string): Kept => ((frameos.recall('lists') as any) || {})[view] || { top: 0, key: '', at: 0, from: 0, to: 0, total: 0, win: [] }
function keep(view: string, kept: Kept) {
  const all = (frameos.recall('lists') as any) || {}
  const names = Object.keys(all)
  if (names.length > 16 && !(view in all)) delete all[names[0]]
  all[view] = kept
  frameos.remember('lists', all)
}
// A list's place for a view that is not drawn now (where Back returns to).
export function forget(view: string) {
  const all = (frameos.recall('lists') as any) || {}
  if (view in all) {
    delete all[view]
    frameos.remember('lists', all)
  }
}

// The scrolled box: called by the list's onScroll with where it got to.
function scrolled(view: string, top: number, h: number, more: boolean) {
  const kept = keptOf(view)
  kept.top = top
  for (const [key, at] of kept.win) {
    if (at > top) break
    kept.key = key
    kept.at = at
  }
  keep(view, kept)
  touch()
  if (more && top + h > kept.total - 1.5 * h) {
    ask(`more:${view}`)
    return true
  }
  if (kept.from > 0 && top < kept.from + h * 0.25) return true
  if (kept.to < kept.total && top + h > kept.to - h * 0.25) return true
  return false
}

// The value given the box's scrollTop: none while the box is where the
// finger left it (the runtime keeps a box's scroll, between pulls too, and a
// value it has not seen in a new process would move it); one to move it (a
// list read again from its top, rows above the reader that came or went,
// another view in the box's place). The same value twice in a row would not
// move it again, so the second is a hair off.
function scrollValue(view: string, top: number, force: boolean) {
  const box = (frameos.recall('box') as any) || {}
  if (box.view === view && !force) {
    if (box.last !== null) frameos.remember('box', { view, last: null })
    return undefined
  }
  const value = box.last === top ? top + 0.01 : top
  frameos.remember('box', { view, last: value })
  return value
}

// How much is built past what shows, in heights of the box.
const ABOVE = 0.5
const BELOW = 0.75
export function scrollingList(b: ListBox, className: string) {
  const heights = heightsOf(b.rows, b.w, b.sig)
  const offs = offsetsOf(heights)
  const total = offs[offs.length - 1]
  const kept = keptOf(b.view)
  let top = b.reset ? 0 : kept.top
  let force = !!b.reset
  if (!b.reset && kept.key) {
    const i = b.rows.findIndex((row) => row.k === kept.key)
    if (i >= 0 && offs[i] !== kept.at) {
      top += offs[i] - kept.at
      force = true
    }
  }
  top = Math.max(0, Math.min(top, Math.max(0, total - b.h)))
  const a = b.rows.length ? rowAt(offs, Math.max(0, top - b.h * ABOVE)) : 0
  let e = b.rows.length ? rowAt(offs, top + (1 + BELOW) * b.h) + 1 : 0
  e = Math.min(b.rows.length, Math.max(e, a))
  const at = b.rows.length ? rowAt(offs, top) : 0
  const win: [string, number][] = []
  for (let i = a; i < e; i++) win.push([b.rows[i].k, offs[i]])
  keep(b.view, { top, key: b.rows[at]?.k || '', at: offs[at] || 0, from: offs[a], to: offs[e], total, win })
  const value = scrollValue(b.view, top, force)
  const built: any[] = [<div className={`h-[${offs[a]}px] shrink-0`} />]
  // On a round panel the box's own words are clear, and so is the bar
  // the runtime paints in their color; the rows have the page's.
  const ink = b.round ? b.t.text : ''
  for (let i = a; i < e; i++) built.push(<div className={`h-[${heights[i]}px] shrink-0 overflow-hidden ${ink}`}>{b.rows[i].el(b.w)}</div>)
  built.push(<div className={`h-[${total - offs[e]}px] shrink-0`} />)
  return (
    <div className={`${className} overflow-y-auto ${b.round ? 'text-transparent' : ''}`} scrollTop={value} onScroll={(ev: any) => scrolled(b.view, Number(ev?.scrollTop) || 0, b.h, b.more)}>
      {built}
    </div>
  )
}

// ---------------------------------------------------------------- pages

type Page = { start: number; end: number; hist: number[]; mark: number; n: number }
const pageOf = (view: string): Page => ((frameos.recall('pages') as any) || {})[view] || { start: 0, end: 0, hist: [], mark: 0, n: 0 }
function keepPage(view: string, page: Page) {
  const all = (frameos.recall('pages') as any) || {}
  const names = Object.keys(all)
  if (names.length > 16 && !(view in all)) delete all[names[0]]
  all[view] = page
  frameos.remember('pages', all)
}
// How many rows are left after the page showing (for reading on in time).
export function rowsLeft(view: string) {
  const page = pageOf(view)
  return page.n - page.end
}

// Moves asked for the page: a page on (1) or back (-1), the mark down
// (`mark:1`) or up, the marked row opened.
export type PageMoves = { turn: number; mark: number; open: boolean }
export function pagedList(b: ListBox, moves: PageMoves, keyed: boolean) {
  const barH = b.z.s(46)
  const room = b.h - barH
  // Pictures at most this tall, so two or three posts share a page ...
  const most = Math.round(room * 0.45)
  // ... and no smaller than this to fit the room a page has left.
  const least = Math.round(room / 3)
  const heights = heightsOf(b.rows, b.w, b.sig, most)
  const n = b.rows.length
  let page = pageOf(b.view)
  if (b.reset) page = { start: 0, end: 0, hist: [], mark: 0, n }
  // A row that does not fit `left`, its pictures made smaller to fit it:
  // [their height, the row's], or null. The row less its pictures is what
  // it measures with pictures `low` tall, less `low`.
  const smaller = (i: number, left: number): number[] | null => {
    const row = b.rows[i]
    if (!row.fits) return null
    const low = Math.max(8, Math.round(least / 2))
    const cap = left - (measured(row, b.w, b.sig, low) - low)
    if (cap < least || cap >= most) return null
    const h = measured(row, b.w, b.sig, cap)
    return h <= left ? [cap, h] : null
  }
  // The rows from `start` that make a page, those drawn smaller, and the
  // room left at its foot.
  type Laid = { end: number; fit: Record<number, number[]>; left: number }
  const lay = (start: number): Laid => {
    let end = start
    let used = 0
    const fit: Record<number, number[]> = {}
    while (end < n) {
      let h = heights[end]
      if (used + h > room) {
        const shrunk = smaller(end, room - used)
        if (shrunk) {
          fit[end] = shrunk
          h = shrunk[1]
        } else if (end > start) break
      }
      used += h
      end++
    }
    return { end, fit, left: room - used }
  }
  let start = Math.max(0, Math.min(page.start, Math.max(0, n - 1)))
  let laid = lay(start)
  let end = laid.end
  let mark = Math.max(start, Math.min(page.mark, end - 1))
  const forward = () => {
    if (end >= n) return false
    page.hist = [...page.hist, start].slice(-60)
    start = end
    laid = lay(start)
    end = laid.end
    return true
  }
  const backward = () => {
    if (!start) return false
    const back = page.hist.length ? page.hist[page.hist.length - 1] : 0
    page.hist = page.hist.slice(0, -1)
    start = Math.min(back, start - 1)
    laid = lay(start)
    end = laid.end
    return true
  }
  for (let i = 0; i < Math.abs(moves.turn); i++) {
    if (moves.turn > 0 ? forward() : backward()) mark = start
  }
  for (let i = 0; i < Math.abs(moves.mark); i++) {
    if (moves.mark > 0) {
      if (mark + 1 < end) mark++
      else if (forward()) mark = start
    } else if (mark > start) mark--
    else if (backward()) mark = end - 1
  }
  page = { start, end, hist: page.hist, mark, n }
  keepPage(b.view, page)
  if (moves.open && b.rows[mark]?.open) {
    b.rows[mark].open!()
    frameos.remember('again', true)
  }
  const { t, z } = b
  const rows: any[] = []
  for (let i = start; i < end; i++) {
    const marked = keyed && i === mark
    const fit = laid.fit[i]
    const h = Math.min(fit ? fit[1] : heights[i], room)
    rows.push(
      <div className={`relative h-[${h}px] shrink-0 overflow-hidden`}>
        {b.rows[i].el(b.w, fit ? fit[0] : most)}
        {marked ? <div className={`absolute left-0 top-0 w-[${z.s(6)}px] h-[${h}px] ${t.look === 'color' ? 'bg-[#208bfe]' : t.look === 'ink' ? 'bg-[#0000ff]' : 'bg-black'}`} /> : null}
      </div>,
    )
  }
  // The next row's top, in room left that is worth it.
  if (end < n && end > start && laid.left >= Math.max(room / 5, z.s(60))) {
    rows.push(
      <div className={`relative h-[${laid.left}px] shrink-0 overflow-hidden`}>
        {b.rows[end].el(b.w, most)}
      </div>,
    )
  }
  const older = end < n || b.more
  const button = (on: boolean, icon: string, text: string, by: number, right?: boolean) => (
    <div onClick={on ? () => ask(`turn:${b.view}:${by}`) : undefined}
      className={`flex items-center gap-[${z.s(6)}px] rounded-full px-[${z.s(14)}px] py-[${z.s(7)}px] ${on ? t.button : t.muted} ${on ? '' : 'opacity-40'}`}>
      {right ? null : <Icon name={icon} size={z.s(16)} />}
      <span className={`text-[${z.s(14)}px] font-semibold`}>{text}</span>
      {right ? <Icon name={icon} size={z.s(16)} /> : null}
    </div>
  )
  return (
    <div className={`flex flex-col w-[${b.w}px] h-[${b.h}px]`}>
      <div onSwipe={(ev: any) => (ev?.direction === 'up' ? ask(`turn:${b.view}:1`) : ev?.direction === 'down' ? ask(`turn:${b.view}:-1`) : null)}
        className={`flex flex-col w-[${b.w}px] h-[${room}px] overflow-hidden`}>
        {rows}
      </div>
      <div className={`flex items-center justify-between h-[${barH}px] px-[${z.s(8)}px] border-t ${t.line}`}>
        {button(start > 0, 'back', 'Previous', -1)}
        <span className={`text-[${z.s(13)}px] ${t.muted}`}>{`Page ${page.hist.length + 1}`}</span>
        {button(older, 'next', 'Next', 1, true)}
      </div>
    </div>
  )
}
