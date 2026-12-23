// @name Notion database
// @background #f7f7f5
// @refresh 900
// A Notion database's rows on the frame: each row's title and up to two of
// its properties (a status, a due date, a person...), the done ones left out
// as the settings say, sorted. When the Checkbox setting names a checkbox
// property, each row has a box: a tap ticks it in Notion (tap again to take
// it back).
//
// The frame asks Notion itself (notion.ts), at the scene's refresh interval
// or when Refresh is tapped, and keeps what it read last in the scene's
// private `cache` field, so the rows stay up when Notion cannot be reached
// and a line says why.
import { notionId, plan, problemOf, readRows, readSchema, sendCheck } from './notion'
import type { Row, Schema, Settings, Val } from './notion'
import { INKS, THEMES, clockText, dayKey, listScreen, relativeDay, roundScreen, setRows, setScale, setupScreen, themeOf } from './ui'
import type { Item, Part, RowView } from './ui'

const HOUR = 3600000

// Notion's own page on a color panel: its warm white and its ink.
Object.assign(THEMES.color, {
  page: 'bg-[#f7f7f5] text-[#37352f]',
  muted: 'text-[#787774]',
  head: 'text-[#787774]',
  doneText: 'text-[#a5a29b] line-through',
  button: 'bg-white text-[#5f5e5b] active:bg-[#ebeae7]',
  step: 'bg-[#37352f] text-white',
  code: 'bg-[#ebeae7] text-[#37352f]',
})

// ---------------------------------------------------------------- what is kept

// What the scene keeps between renders, in its private `cache` field (on
// disk, so a restart shows the rows at once): the rows as read last, when,
// the data source's schema, what the settings name in it, and what went
// wrong last.
export type Cache = {
  key: string
  at: number
  rows: Row[]
  more: boolean
  schema: Schema | null
  sAt: number
  shown: { p1: string; p2: string; checkbox: string }
  notes: string[]
  err: string
  // The last read failed: the rows are the ones from `at`.
  stale: boolean
  retryAt: number
}

const flag = (value: any, otherwise: boolean) => (value === undefined || value === null || value === '' ? otherwise : value === true || value === 'true')

const settingsOf = (app): Settings & { title: string } => ({
  token: String(app.state.token || '').trim(),
  database: String(app.state.database || '').trim(),
  property1: String(app.state.property1 || '').trim(),
  property2: String(app.state.property2 || '').trim(),
  checkbox: String(app.state.checkbox || '').trim(),
  hideChecked: flag(app.state.hideChecked, true),
  hideStatus: String(app.state.hideStatus ?? 'Done').trim(),
  sortBy: String(app.state.sortBy || '').trim(),
  sortOrder: app.state.sortOrder === 'descending' ? 'descending' : 'ascending',
  title: String(app.state.title || '').trim(),
})

// A short mark of the token, so a new one reads everything again without the
// token itself being kept twice.
const mark = (text: string) => {
  let h = 5381
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0
  return h.toString(36)
}
const keyOf = (s: Settings) =>
  [mark(s.token), notionId(s.database), s.property1, s.property2, s.checkbox, s.hideChecked, s.hideStatus, s.sortBy, s.sortOrder].join('|')

export function loadCache(app): Cache | null {
  let kept = app.state.cache
  if (typeof kept === 'string') {
    try {
      kept = kept ? JSON.parse(kept) : null
    } catch (e) {
      kept = null
    }
  }
  return kept && typeof kept === 'object' && Array.isArray(kept.rows) ? kept : null
}
const save = (cache: Cache) => frameos.setState('cache', cache)

// ---------------------------------------------------------------- talking to Notion

const short = (text: string) => (text.length > 30 ? `${text.slice(0, 29)}...` : text)

// Sends one tick (or its undo). A call that fails puts the tick back and
// says why; answers whether it went through.
function sendOne(token: string, cache: Cache, row: Row) {
  if (!row.send) return true
  delete row.send
  delete row.at
  const reply = cache.schema && cache.shown.checkbox ? sendCheck(token, cache.schema, cache.shown.checkbox, row, !!row.c) : { status: 0, error: 'no checkbox', ok: false }
  if (reply.ok) {
    if (!cache.stale) cache.err = ''
    return true
  }
  row.c = !row.c
  cache.err = problemOf(reply, `${row.c ? 'untick' : 'tick'} "${short(row.t)}"`).text
  return false
}

// Reads the rows again, and the schema when the database changed or every
// six hours (a property added or renamed).
function refresh(app, s: Settings, cache: Cache, now: number) {
  const id = notionId(s.database)
  const fail = (text: string, waitMs: number) => {
    cache.err = text
    cache.stale = true
    cache.retryAt = now + waitMs
  }
  if (!id) return fail("The Database setting holds no Notion id: paste the database's link (its ... menu, Copy link).", 15 * 60000)
  if (!cache.schema || cache.schema.src !== id || now - cache.sAt > 6 * HOUR) {
    const read = readSchema(s.token, id, [s.property1, s.property2])
    if (!read.schema) {
      const problem = problemOf(read.reply, 'read the database')
      return fail(problem.text, problem.waitMs)
    }
    cache.schema = read.schema
    cache.sAt = now
  }
  const shown = plan(cache.schema, s)
  cache.shown = { p1: shown.p1, p2: shown.p2, checkbox: shown.checkbox }
  cache.notes = shown.notes
  const read = readRows(s.token, cache.schema, s, cache.shown, app.frame.embedded ? 25 : 50)
  if (!read.rows) {
    const problem = problemOf(read.reply, 'read the rows')
    // A query Notion cannot read may be one of a schema that changed.
    if (read.reply.status === 400) cache.sAt = 0
    return fail(problem.text, problem.waitMs)
  }
  cache.rows = read.rows
  cache.more = !!read.more
  cache.at = now
  cache.err = ''
  cache.stale = false
  cache.retryAt = 0
}

// Everything a render does before it draws: the ticks still to send, then
// a new read when the last one is as old as the scene's refresh interval.
export function sync(app, now: number): Cache {
  const s = settingsOf(app)
  const key = keyOf(s)
  let cache = loadCache(app)
  if (!cache || cache.key !== key) {
    // The schema stays for the same token and database.
    const same = cache && cache.key.split('|').slice(0, 2).join('|') === key.split('|').slice(0, 2).join('|')
    cache = {
      key, at: 0, rows: [], more: false, schema: same ? cache.schema : null, sAt: same ? cache.sAt : 0,
      shown: { p1: '', p2: '', checkbox: '' }, notes: [], err: '', stale: false, retryAt: 0,
    }
  }
  const before = JSON.stringify(cache)
  // A tick of the last few seconds is the sendTicks event's to send, after
  // the picture that shows it.
  for (const row of cache.rows) if (row.send && !(now - (row.at || 0) < 5000)) sendOne(s.token, cache, row)
  const every = Math.max(60, Number(app.state.refreshInterval) || 900) * 1000
  if ((!cache.at || now - cache.at >= every - 30000) && now >= (cache.retryAt || 0)) refresh(app, s, cache, now)
  // Asked to wait less than the interval (no network, a busy Notion): wake
  // for it.
  if (cache.retryAt > now && cache.retryAt - now < every) frameos.setNextSleep(Math.ceil((cache.retryAt - now) / 1000))
  if (JSON.stringify(cache) !== before) save(cache)
  return cache
}

// ---------------------------------------------------------------- what a tap does

let current = null
let shownIds: string[] = []

const fastPanel = (app) => (app.frame.fast ?? !app.frame.paper) !== false

// A tap on a row's box: the tick shows at once, and Notion is told. On a
// screen that answers at once the frame draws the tick first and sends it
// right after, on the scene's own `sendTicks` event (onEvent below), which
// goes round the queue once so the picture of the tap comes first: a failure
// puts the tick back and draws a line saying why. On e-paper, where each
// picture costs a refresh, it is sent before the one picture that answers the
// tap. A tick the frame had no time to send goes with a render seconds later.
export function toggle(app, i: number) {
  const s = settingsOf(app)
  const cache = loadCache(app)
  const row = cache?.rows.find((each) => each.id === shownIds[i])
  if (!cache || !row || row.send || !cache.shown.checkbox) return
  row.c = !row.c
  row.send = true
  row.at = Date.now()
  if (fastPanel(app) && typeof frameos.dispatch === 'function') {
    save(cache)
    frameos.dispatch('sendTicks', { hop: 1 })
    return
  }
  sendOne(s.token, cache, row)
  save(cache)
}

// The ticks shown and not sent yet. A failure draws the rows again (the tick
// back, and the line); a success leaves the picture as it is.
export function onEvent(app, context) {
  if (context.event !== 'sendTicks') return false
  // Once round the queue first, behind the render that shows the tap.
  if (context.payload?.hop === 1) {
    frameos.dispatch('sendTicks', { hop: 2 })
    return false
  }
  const cache = loadCache(app)
  if (!cache || !cache.rows.some((row) => row.send)) return false
  const token = settingsOf(app).token
  let failed = false
  for (const row of cache.rows) if (row.send && !sendOne(token, cache, row)) failed = true
  save(cache)
  return failed
}

// Refresh: read the rows (and the schema) again now.
export function refreshNow(app) {
  const cache = loadCache(app)
  if (!cache) return
  cache.at = 0
  cache.sAt = 0
  cache.retryAt = 0
  save(cache)
}

// ---------------------------------------------------------------- what the rows say

// "8 to do, 2 done", or "12 rows".
export function tallyOf(cache: Cache) {
  const count = cache.rows.length
  const more = cache.more ? '+' : ''
  if (!cache.shown.checkbox) return count ? `${count}${more} ${count === 1 && !more ? 'row' : 'rows'}` : 'No rows'
  const done = cache.rows.filter((row) => row.c).length
  if (!count) return 'Nothing to do'
  return done ? `${count - done}${more} to do, ${done} done` : `${count - done}${more} to do`
}

// Notion's colors for a select's or a status's option: the chip's ground
// and, for a status, its dot (light mode).
const CHIP = {
  default: ['#ebeae7', '#a3a29e'], gray: ['#e3e2e0', '#91918e'], brown: ['#eee0da', '#a27763'], orange: ['#fadec9', '#d9730d'],
  yellow: ['#fdecc8', '#cb912f'], green: ['#dbeddb', '#448361'], blue: ['#d3e5ef', '#337ea9'], purple: ['#e8deee', '#9065b0'],
  pink: ['#f5e0e9', '#c14c8a'], red: ['#ffe2dd', '#d44c47'],
}
// On color e-paper a chip is a solid ink where Notion's color has one.
const INK_CHIP = {
  red: `bg-[${INKS.red}] text-white`, pink: `bg-[${INKS.red}] text-white`, green: `bg-[${INKS.green}] text-white`,
  blue: `bg-[${INKS.blue}] text-white`, purple: `bg-[${INKS.blue}] text-white`, yellow: `bg-[${INKS.yellow}] text-black`,
  orange: `bg-[${INKS.yellow}] text-black`,
}

function chipPart(t, text: string, color: string, status: boolean): Part {
  if (t === THEMES.color) {
    const [ground, dot] = CHIP[color.replace(/_background$/, '')] || CHIP.default
    return { text, chip: `bg-[${ground}] text-[#32302c]`, dot: status ? dot : undefined }
  }
  if (t === THEMES.inks && INK_CHIP[color]) return { text, chip: INK_CHIP[color] }
  return { text, chip: 'border border-black' }
}

function partsOf(t, value: Val | null | undefined, done: boolean, today: string, now: number, twelve: boolean): Part[] {
  if (!value) return []
  switch (value.k) {
    case 'chip':
      return [chipPart(t, value.t, value.c, !!value.s)]
    case 'chips':
      return value.l.map((option) => chipPart(t, option.t, option.c, false))
    case 'date': {
      const late = !done && (value.ms ? value.ms < now : value.d < today)
      const time = value.ms ? ` ${clockText(value.ms, twelve)}` : ''
      return [{ text: `${relativeDay(value.d, today)}${time}`, icon: 'calendar', cls: late ? t.late : t.muted }]
    }
    case 'check':
      return value.v ? [{ text: value.n, icon: 'check' }] : []
    case 'text':
      if (value.n === '@') return [{ text: value.t, icon: 'person' }]
      if (value.n === 'link') return [{ text: value.t, icon: 'link' }]
      return [{ text: value.n ? `${value.n}: ${value.t}` : value.t }]
  }
  return []
}

export function viewOf(app, cache: Cache, now: number) {
  const t = themeOf(app)
  const twelve = app.state.clock === '12'
  const today = dayKey(now)
  const ring = cache.shown.checkbox
    ? t === THEMES.color
      ? { color: '#2383e2', fill: '#ffffff', width: 2, square: true }
      : { color: t === THEMES.inks ? INKS.blue : '#000000', fill: '#ffffff', width: 3, square: true }
    : null
  const items: Item[] = []
  const rows: RowView[] = []
  const ids: string[] = []
  for (const row of cache.rows) {
    const done = !!row.c
    const parts = [...partsOf(t, row.a, done, today, now, twelve), ...partsOf(t, row.b, done, today, now, twelve)]
    rows.push({ key: row.id, text: row.t, done, ring, parts })
    ids.push(row.id)
    items.push({ row: rows.length - 1 })
  }
  return { t, items, rows, ids }
}

// ---------------------------------------------------------------- the picture

const SETUP = [
  {
    head: 'Make a connection',
    text: "A new connection in Notion's developer portal, with an API token. Copy its token into the scene's Integration token.",
    code: 'notion.so/profile/integrations',
  },
  { head: 'Share the database with it', text: 'Open the database in Notion: its ... menu, Connections, and add your connection.' },
  { head: "Paste the database's link", text: "Its ... menu, Copy link, into the scene's Database setting. Then name the properties to show." },
]

export function get(app, context) {
  current = app
  const round = context?.round === true
  const W = context?.imageWidth ?? app.frame.width
  const H = context?.imageHeight ?? app.frame.height
  const side = Math.min(W, H)
  setScale(!round && side >= 900 ? Math.min(3, Math.floor((side / 480) * 2) / 2) : 1)
  const t = themeOf(app)
  const s = settingsOf(app)
  if (!s.token || !s.database) {
    return setupScreen(t, W, H, round, 'database', 'Connect a Notion database', 'This scene shows the rows of a Notion database and needs a connection to read it.', SETUP, context?.cornerRadius || 0)
  }
  const now = Date.now()
  const cache = sync(app, now)
  if (!cache.at && cache.err) return setupScreen(t, W, H, round, 'alert', 'Could not read the database', cache.err, SETUP, context?.cornerRadius || 0)
  const view = viewOf(app, cache, now)
  shownIds = view.ids
  setRows(view.rows, (i) => toggle(current, i))
  const twelve = app.state.clock === '12'
  const problem = cache.err
    ? cache.stale && cache.at ? `${cache.err} Showing the rows from ${clockText(cache.at, twelve)}.` : cache.err
    : cache.notes.length ? `${cache.notes.join('. ')}: check the scene's settings.` : ''
  const screen = {
    t: view.t,
    title: s.title || cache.schema?.title || 'Notion',
    tally: tallyOf(cache),
    updated: cache.at ? clockText(cache.at, twelve) : '',
    problem,
    items: view.items,
    empty: cache.shown.checkbox && s.hideChecked ? 'Everything is done.' : 'No rows to show.',
    endNote: cache.more ? 'More rows in Notion' : '',
    onRefresh: () => refreshNow(current),
    corners: context?.cornerRadius || 0,
  }
  return round ? roundScreen(screen, W, H) : listScreen(screen, W, H)
}
