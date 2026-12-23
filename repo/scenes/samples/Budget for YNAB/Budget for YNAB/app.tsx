// @name Budget for YNAB
// @background #f4efe6
// @refresh 900
// A YNAB plan (budget) on the frame, to look through: the month's Ready to
// Assign and Age of Money, what is assigned, spent and available, every
// category group with a bar of its money, a group's categories and their
// targets, a category's transactions, and the accounts. ‹ and › go from
// month to month. Read only: nothing is ever changed in YNAB.
//
// Tap a group or a category to open it, Back (a key, a swipe in from the
// left, the arrow at the top) to go up. A rotary knob or the frame's next and
// previous keys walk what there is to press, and the Action key opens it.
// A frame with no touch and no keys shows what the settings say: a group, a
// category or the accounts, a month, and can walk through all of them by
// itself.
//
// YNAB lets a token make 200 requests an hour. The scene asks only for what
// changed since its last read where YNAB offers that, reads what is shown,
// keeps it on the frame's disk, and writes down every request it makes, so
// the hour's budget is never spent by the frame alone.
import {
  DOLLARS, HOURLY, TOKEN_PAGE, beginRender, kept, keep, lastUsedOf, mergeAccounts, money, monthKey, monthShift,
  problemOf, readAccounts, readCategories, readMonth, readMonths, readPlans, readTransactions, textOf, usedOf,
} from './ynab'
import type { Account, Api, Book, Budget, Cat, Cf, MonthSum, Other, Plan, Reply, Tx, Txs } from './ynab'
import { Bar, Icon, Pill, QrCode, Ring, accountIcon, clock, dayName, dueName, monthName, monthShort, percent, sizesOf, squareIn, themeOf, worse } from './ui'
import type { Sizes, State, Theme } from './ui'

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
// Requests of the hour kept back from the reads the frame makes by itself,
// for what someone opens on it.
const KEEP_FOR_TAPS = 40
// A month gone by changes seldom: read again after this.
const PAST_FRESH = 6 * HOUR

type View = 'overview' | 'group' | 'category' | 'accounts' | 'plans'
// Where the frame is: a view, its group or category, a month ("" this one)
// and a plan picked on the frame. `from` says who put it there: the settings,
// a tap on the frame (`at` when), or the walk through the views.
type Spot = { v?: View; g?: string; c?: string; m?: string; plan?: string; from?: 'settings' | 'frame' | 'cycle'; at?: number }

type Settings = { plan: string; view: string; group: string; month: string; cycle: number; amounts: boolean; interval: number }
function settingsOf(app): Settings {
  return {
    plan: String(app.state.plan ?? '').trim(),
    view: String(app.state.view || 'overview'),
    group: String(app.state.group ?? '').trim(),
    month: String(app.state.month || 'current'),
    cycle: Math.max(0, Number(app.state.cycle) || 0),
    amounts: app.state.amounts !== false && app.state.amounts !== 'false',
    interval: Math.max(120, Number(app.state.readEvery) || 900),
  }
}

// A name as YNAB users write them ("🛒 Groceries"), for matching: letters
// and digits only, any case.
const plain = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
const same = (a: string, b: string) => !!plain(a) && plain(a) === plain(b)

// This month where the frame is, and YNAB's current month (UTC), which its
// category list has the amounts of.
const localMonth = (now: number) => monthKey(new Date(now).getFullYear(), new Date(now).getMonth())
const utcMonth = (now: number) => monthKey(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth())

// ---------------------------------------------------------------- moving about

// What the last render showed (its spot made whole, the month that is
// "this month" and the plan's first and last), for the handlers and onEvent.
type Shown = Spot & { here?: string; first?: string; last?: string; setup?: boolean }
const shownNow = (): Shown => (frameos.recall('shown') as any) || {}
const ask = (what: string) => frameos.remember('ask', what)
function go(next: Spot) {
  const { here: _here, first: _first, last: _last, setup: _setup, ...was } = shownNow()
  const spot: Spot = { ...was, ...next, from: 'frame', at: Date.now() }
  frameos.remember('spot', spot)
  frameos.setState('spot', spot)
}
const openGroup = (g: string) => go({ v: 'group', g, c: '' })
const openCategory = (c: string, g: string) => go({ v: 'category', c, g })
const openAccounts = () => go({ v: 'accounts' })
const openPlans = () => go({ v: 'plans' })
const pickPlan = (id: string) => go({ v: 'overview', plan: id, g: '', c: '', m: '' })
function toMonth(by: number) {
  const shown = shownNow()
  const base = shown.m || shown.here
  if (!base) return false
  const next = monthShift(base, by)
  if (by < 0 && shown.first && next < shown.first) return false
  if (by > 0 && shown.last && next > shown.last) return false
  go({ m: next === shown.here ? '' : next })
  return true
}
// One step up: a category to its group, anything else to the month.
function up() {
  const shown = shownNow()
  if (shown.v === 'category' && shown.g) return go({ v: 'group', c: '' })
  if (shown.v && shown.v !== 'overview') return go({ v: 'overview', c: '', g: '' })
  return false
}

export function onEvent(app, context) {
  const p = context.payload || {}
  const shown = shownNow()
  if (shown.setup) return false
  // A Back key (its press, or the `back` its frame's map makes of it) goes
  // up one view; next, previous and Action stay the keys' walk.
  const backKey = context.event === 'button' && p.role === 'back' && (!p.action || p.action === 'press')
  if (context.event === 'back' || backKey) {
    if (!shown.v || shown.v === 'overview') return false
    up()
    return true
  }
  if (context.event === 'keyDown' && !p.ctrl && !p.alt && !p.meta) {
    const key = String(p.key || '')
    if (key === 'Backspace' && shown.v && shown.v !== 'overview') {
      up()
      return true
    }
    if (key === 'ArrowLeft' && shown.v !== 'accounts' && shown.v !== 'plans') return toMonth(-1)
    if (key === 'ArrowRight' && shown.v !== 'accounts' && shown.v !== 'plans') return toMonth(1)
  }
  return false
}

// ---------------------------------------------------------------- reading

// How long between reads: the scene's own interval, longer once the hour's
// requests run low, so what someone opens on the frame can still be read.
export function readGap(intervalMs: number, used: number) {
  if (used >= HOURLY - KEEP_FOR_TAPS) return Math.max(intervalMs, 30 * MINUTE)
  return intervalMs
}

// A category's amounts this month, and how it stands.
// A target met with nothing left in it is grey, as YNAB draws it.
export function stateOf(c: Cat): State {
  if (c.v < 0) return 'over'
  const target = !!c.gt && !c.z
  if (target && (c.u || 0) > 0) return 'under'
  if (c.v === 0) return 'zero'
  return target ? 'funded' : 'avail'
}

// What a bar shows of the month's money, left to right: what is spent, what
// is still there, what a target still needs, and what is overspent.
export type Money = { spent: number; avail: number; need: number; over: number }
export function moneyOf(c: Cat): Money {
  const over = Math.max(0, -c.v)
  const outflow = Math.max(0, -c.a)
  return {
    spent: Math.max(0, outflow - over),
    avail: Math.max(0, c.v),
    need: c.gt && !c.z ? Math.max(0, c.u || 0) : 0,
    over,
  }
}
const add = (a: Money, b: Money): Money => ({ spent: a.spent + b.spent, avail: a.avail + b.avail, need: a.need + b.need, over: a.over + b.over })
const NONE: Money = { spent: 0, avail: 0, need: 0, over: 0 }
function partsOf(t: Theme, m: Money) {
  const total = m.spent + m.avail + m.need + m.over
  if (total <= 0) return []
  const f = (n: number) => n / total
  return [
    { f: f(m.spent), color: t.spent },
    { f: f(m.avail), color: t.fill.avail, thin: t.look === 'mono' },
    { f: f(m.need), color: t.look === 'color' ? '#f3dc9f' : t.look === 'ink' ? '#ffff00' : t.track },
    { f: f(m.over), color: t.fill.over },
  ]
}
// The share of the money that is spent (overspending counts as spent).
const spentShare = (m: Money) => {
  const all = m.spent + m.over + m.avail
  return all > 0 ? (m.spent + m.over) / all : 0
}

type Row = { id: string; n: string; c: Cat; state: State; m: Money }
type GroupRow = { id: string; n: string; rows: Row[]; v: number; m: Money; state: State; over: number; under: number }

// The groups and categories shown for a month: YNAB's order, hidden ones
// left out; amounts from the month's own read when it is not the current one.
function groupsFor(book: Book, amounts: Record<string, Cat> | null): GroupRow[] {
  const out: GroupRow[] = []
  for (const group of book.groups || []) {
    if (group.h) continue
    const rows: Row[] = []
    for (const id of group.cats) {
      const base = book.cats?.[id]
      if (!base || base.h) continue
      const c = amounts ? { ...base, ...(amounts[id] || { b: 0, a: 0, v: 0, gt: undefined, u: 0 }), g: base.g, n: base.n } : base
      rows.push({ id, n: base.n, c, state: stateOf(c), m: moneyOf(c) })
    }
    if (!rows.length) continue
    let m = NONE
    let state: State = 'zero'
    let v = 0
    for (const row of rows) {
      m = add(m, row.m)
      state = worse(state, row.state)
      v += row.c.v
    }
    out.push({
      id: group.id, n: group.n, rows, v, m, state,
      over: rows.filter((row) => row.state === 'over').length,
      under: rows.filter((row) => row.state === 'under').length,
    })
  }
  return out
}

type PlanList = { of?: string; at?: number; list?: Plan[]; used?: string }
type Turn = { i?: number; at?: number }

// ---------------------------------------------------------------- the render

export function get(app, context) {
  beginRender()
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const round = context.round === true
  const now = Date.now()
  const t = themeOf(app)
  const s = settingsOf(app)
  const scale = Number(app.frame.scale) || 1
  const z = sizesOf(W, H, scale)
  const asked = String(frameos.recall('ask') || '')
  if (asked) frameos.remember('ask', null)
  const base = { t, z, W, H, round, scale, show: s.amounts, corners: context.cornerRadius || 0 }

  // ------------------------------------------------ the token
  const token = textOf(app, 'token')
  const tag = token ? `${token.length}:${token.slice(-6)}` : ''
  if (!token) {
    // Signed out: what was read with the last token goes too.
    for (const key of ['plans', 'book', 'other', 'txs', 'refused']) {
      if (textOf(app, key) || Object.keys(kept(app, key)).length) keep(key, '')
    }
    frameos.remember('shown', { setup: true })
    return <Setup {...base} refused={false} />
  }
  // A token YNAB refused is not sent again until it changes, or someone asks.
  if (textOf(app, 'refused') === tag && asked !== 'retry') {
    frameos.remember('shown', { setup: true })
    return <Setup {...base} refused />
  }

  const api: Api = { token, now, budget: kept<Budget>(app, 'budget'), asked: 0 }
  const budgetBefore = JSON.stringify(api.budget)
  const problems: string[] = []
  // After YNAB could not be reached, or said "too many", nothing more is
  // asked this render: a render has 90 seconds, and the hour its 200.
  let stopped = false
  const note = (reply: Reply) => {
    const text = problemOf(reply)
    if (!problems.includes(text)) problems.push(text)
    if (!reply.status || reply.status === 429 || reply.status === 401 || reply.status === 403) stopped = true
  }
  const used = () => usedOf(api.budget, now)
  // YNAB said "too many": when the frame asks again, in the plan's clock.
  const limited = (h12: boolean) =>
    api.budget.block && now < api.budget.block
      ? `YNAB's ${HOURLY} requests an hour are used up: the frame reads again at ${clock(api.budget.block, h12)}.`
      : ''
  // `needed`: nothing of it is kept yet, or someone asked for it. Otherwise a
  // read is the frame's own, and keeps some of the hour back.
  const may = (needed: boolean) => {
    if (stopped || (api.budget.block && now < api.budget.block)) return false
    return used() < HOURLY - (needed ? 3 : KEEP_FOR_TAPS)
  }
  const refresh = asked === 'refresh' || asked === 'retry'
  const finish = () => {
    if (JSON.stringify(api.budget) !== budgetBefore) keep('budget', api.budget)
  }
  const refusedNow = () => {
    keep('refused', tag)
    finish()
    frameos.remember('shown', { setup: true })
    return <Setup {...base} refused />
  }

  // ------------------------------------------------ where to be
  const settingsKey = JSON.stringify([s.plan, s.view, s.group, s.month])
  let spot: Spot = (frameos.recall('spot') as any) || kept<Spot>(app, 'spot')
  if (textOf(app, 'seen') !== settingsKey) {
    keep('seen', settingsKey)
    spot = { from: 'settings' }
    frameos.remember('spot', spot)
    keep('spot', spot)
  }

  // ------------------------------------------------ the plans
  let plans = kept<PlanList>(app, 'plans')
  if (plans.of !== tag) plans = { of: tag }
  const knows = (name: string) => (plans.list || []).some((plan) => plan.id === name || same(plan.n, name))
  const plansDue =
    !plans.list ||
    now - (plans.at || 0) >= DAY ||
    (s.plan && !knows(s.plan) && now - (plans.at || 0) >= HOUR) ||
    (refresh && now - (plans.at || 0) >= 10 * MINUTE)
  let seeded: any = null
  if (plansDue && may(!plans.list)) {
    const read = readPlans(api)
    if (read.plans) {
      plans = { of: tag, at: now, list: read.plans, used: plans.used }
      if (read.plans.length > 1 && !s.plan && may(true)) {
        const last = lastUsedOf(api, read.plans)
        if (last.id) {
          plans.used = last.id
          seeded = last.accounts
        } else if (last.reply && last.reply.status !== 404) note(last.reply)
      }
      keep('plans', plans)
    } else if (read.reply) note(read.reply)
  }
  if (api.refused) return refusedNow()
  if (refresh && textOf(app, 'refused')) keep('refused', '')
  if (!plans.list) {
    finish()
    frameos.remember('shown', { setup: false, v: 'overview' })
    frameos.setNextSleep(api.budget.block && api.budget.block > now ? Math.round((api.budget.block - now) / 1000) + 5 : 300)
    return <Trouble {...base} text={limited(false) || problems[0] || 'Could not read your YNAB plans.'} />
  }
  if (!plans.list.length) {
    finish()
    frameos.remember('shown', { v: 'overview' })
    return <Trouble {...base} text="This YNAB account has no plans yet. Make one in YNAB, and the frame shows it at its next read." />
  }
  const find = (id?: string) => (id ? plans.list!.find((plan) => plan.id === id) : undefined)
  const named = s.plan ? plans.list.find((plan) => plan.id === s.plan || same(plan.n, s.plan)) : undefined
  const newest = plans.list.slice().sort((a, b) => b.mod - a.mod)[0]
  const plan = (spot.from === 'frame' ? find(spot.plan) : undefined) || named || find(plans.used) || newest
  const missingPlan = s.plan && !named ? s.plan : ''
  const cf: Cf = plan.cf || DOLLARS
  const h12 = !!plan.h12

  // ------------------------------------------------ the plan's lists
  let book = kept<Book>(app, 'book')
  if (book.plan !== plan.id) book = { plan: plan.id }
  if (seeded && plan.id === plans.used) book = mergeAccounts(book, seeded, now)
  const bookBefore = book
  const gap = readGap(s.interval * 1000, used())
  const stale = (at: number | undefined, fresh = gap) => !at || now - at >= fresh || (refresh && now - at >= MINUTE)

  const utc = utcMonth(now)
  const here = localMonth(now)
  if (!book.cats || stale(book.at?.c)) {
    if (may(!book.cats || refresh)) {
      const full = !book.cats || now - (book.at?.full || 0) >= DAY
      const read = readCategories(api, plan.id, book, full)
      if (read.book) book = read.book
      else if (read.reply) note(read.reply)
    }
  }
  if (!book.months || stale(book.at?.m)) {
    if (may(!book.months || refresh)) {
      const read = readMonths(api, plan.id, book, here)
      if (read.book) book = read.book
      else if (read.reply) note(read.reply)
    }
  }
  if (api.refused) return refusedNow()

  // ------------------------------------------------ the spot, resolved
  const groupsNow = groupsFor(book, null)
  const fromSettings = (): Spot => {
    const m = s.month === 'previous' ? monthShift(here, -1) : s.month === 'next' ? monthShift(here, 1) : ''
    if (s.view === 'accounts') return { v: 'accounts', m, from: 'settings' }
    if (s.view === 'group' && s.group) {
      const group = groupsNow.find((each) => same(each.n, s.group))
      if (group) return { v: 'group', g: group.id, m, from: 'settings' }
      for (const each of groupsNow) {
        const row = each.rows.find((r) => same(r.n, s.group))
        if (row) return { v: 'category', c: row.id, g: each.id, m, from: 'settings' }
      }
    }
    return { v: 'overview', m, from: 'settings' }
  }
  let missingGroup = ''
  if (spot.from !== 'frame') {
    spot = { ...fromSettings(), plan: '' }
    if (s.view === 'group' && s.group && spot.v === 'overview' && book.cats) missingGroup = s.group
  }
  // The walk through the views, for a frame nobody touches: the month, each
  // group, the accounts; a tap holds the view it opened for one turn.
  let turn = kept<Turn>(app, 'turn')
  if (s.cycle > 0 && groupsNow.length) {
    const every = s.cycle * MINUTE
    const stops: Spot[] = [{ v: 'overview' }, ...groupsNow.map((group) => ({ v: 'group' as View, g: group.id })), { v: 'accounts' }]
    const tapped = spot.from === 'frame' && spot.at && now - spot.at < every
    if (!tapped) {
      let i = typeof turn.i === 'number' ? turn.i % stops.length : 0
      let at = turn.at || now
      if (now - at >= every) {
        i = (i + 1) % stops.length
        at = now
      }
      if (i !== turn.i || at !== turn.at) {
        turn = { i, at }
        keep('turn', turn)
      }
      spot = { ...stops[i], m: fromSettings().m, from: 'cycle' }
    }
  }
  let view: View = spot.v || 'overview'
  const m = spot.m || here
  let group = view === 'group' || view === 'category' ? groupsNow.find((each) => each.id === spot.g) : undefined
  if ((view === 'group' || view === 'category') && !group && book.cats) {
    // A category opened by itself (its group from YNAB's list).
    const cat = spot.c ? book.cats[spot.c] : undefined
    group = cat ? groupsNow.find((each) => each.id === cat.g) : undefined
    if (!group) view = 'overview'
  }
  if (view === 'category' && (!spot.c || !book.cats?.[spot.c])) view = group ? 'group' : 'overview'
  if (view === 'plans' && plans.list.length < 2) view = 'overview'

  // ------------------------------------------------ the month shown
  let other = kept<Other>(app, 'other')
  let amounts: Record<string, Cat> | null = null
  let sum: MonthSum | undefined = book.months?.[m]
  if (m !== utc && book.cats && view !== 'accounts' && view !== 'plans') {
    const fresh = m < utc ? PAST_FRESH : gap
    if (other.m !== m || stale(other.at, fresh)) {
      if (may(other.m !== m || refresh)) {
        const read = readMonth(api, plan.id, m)
        if (read.other) {
          other = read.other
          keep('other', other)
        } else if (read.reply && read.reply.status === 404) {
          other = { m, at: now, sum: { i: 0, b: 0, a: 0, r: 0, age: null }, cats: {} }
        } else if (read.reply) note(read.reply)
      }
    }
    if (other.m === m) {
      amounts = other.cats
      sum = sum || other.sum
    }
  }
  const monthReady = m === utc || amounts !== null

  // ------------------------------------------------ the accounts, a category's transactions
  if (view === 'accounts' && (!book.accounts || stale(book.at?.a))) {
    if (may(!book.accounts || refresh)) {
      const read = readAccounts(api, plan.id, book)
      if (read.book) book = read.book
      else if (read.reply) note(read.reply)
    }
  }
  let txs = kept<Txs>(app, 'txs')
  if (view === 'category' && spot.c && monthReady) {
    const fresh = m < utc ? PAST_FRESH : gap
    const mine = txs.cat === spot.c && txs.m === m
    if (!mine || stale(txs.at, fresh)) {
      if (may(!mine || refresh)) {
        const read = readTransactions(api, plan.id, spot.c, m, mine ? txs : null, m >= utc)
        if (read.txs) {
          txs = read.txs
          keep('txs', txs)
        } else if (read.reply) note(read.reply)
      }
    }
  }
  if (api.refused) return refusedNow()
  if (book !== bookBefore) keep('book', book)
  finish()

  if (!book.cats) {
    frameos.setNextSleep(api.budget.block && api.budget.block > now ? Math.round((api.budget.block - now) / 1000) + 5 : 300)
    frameos.remember('shown', { v: 'overview' })
    return <Trouble {...base} text={limited(h12) || problems[0] || 'Could not read the plan.'} />
  }

  // ------------------------------------------------ what is drawn
  // A problem stays on the screen until a read goes through.
  if (limited(h12)) problems.splice(0, problems.length, ...problems.filter((p) => !/requests an hour/.test(p)), limited(h12))
  if (problems.length) frameos.remember('problems', problems)
  else if (api.asked) frameos.remember('problems', null)
  const shownProblems: string[] = problems.length ? problems : (frameos.recall('problems') as any) || []
  const notes: string[] = []
  if (missingPlan) notes.push(`No plan called “${missingPlan}” in YNAB: showing ${plan.n}.`)
  if (missingGroup) notes.push(`No group or category called “${missingGroup}” in ${plan.n}.`)

  const groups = amounts ? groupsFor(book, amounts) : groupsNow
  const usedNow = used()
  const reads = [book.at?.c, book.at?.m].filter((at) => !!at) as number[]
  const readAt = reads.length ? Math.min(...reads) : 0
  const footer = [readAt ? `Read ${clock(readAt, h12)}` : '', `${usedNow} of ${HOURLY} requests this hour`].filter(Boolean).join(' · ')

  // When to look again: the next read, the next turn of the walk.
  const at = (x?: number) => (x ? gap - (now - x) : 0)
  let wake = Math.max(30 * 1000, Math.min(at(book.at?.c), at(book.at?.m)))
  if (view === 'accounts') wake = Math.min(wake, Math.max(30 * 1000, at(book.at?.a)))
  if (s.cycle > 0 && turn.at) wake = Math.min(wake, Math.max(5000, s.cycle * MINUTE - (now - turn.at)))
  if (api.budget.block && api.budget.block > now) wake = Math.max(wake, api.budget.block - now + 5000)
  frameos.setNextSleep(Math.round(wake / 1000))

  // The month buttons stop at the plan's first and last months.
  const first = plan.first ? `${plan.first.slice(0, 7)}-01` : ''
  const last = plan.last ? `${plan.last.slice(0, 7)}-01` : ''
  const shown: Shown = { v: view, g: group?.id || '', c: view === 'category' ? spot.c : '', m: m === here ? '' : m, plan: plan.id, here, first, last }
  frameos.remember('shown', shown)
  const months = { m, here, prev: !first || monthShift(m, -1) >= first, next: !last || monthShift(m, 1) <= last }
  // The month is the fullest page; the others have room to grow more.
  const sized = view === 'overview' || H <= W * 1.2 ? z : sizesOf(W, H, scale, view === 'accounts' || view === 'plans' ? [300, 480] : [360, 480])
  const v: Look = {
    ...base, z: sized, cf, h12, plan, plans: plans.list.length, months, problems: shownProblems, notes, footer,
    ready: monthReady,
  }

  if (view === 'plans') return <Plans {...v} list={plans.list} />
  if (view === 'accounts') return <Accounts {...v} accounts={book.accounts || []} />
  if (view === 'group' && group) {
    const shown = groups.find((each) => each.id === group!.id) || group
    return <GroupView {...v} group={shown} />
  }
  if (view === 'category' && group && spot.c) {
    const shown = groups.find((each) => each.id === group!.id) || group
    const row = shown.rows.find((each) => each.id === spot.c)
    if (row) return <CategoryView {...v} group={shown} row={row} txs={txs.cat === spot.c && txs.m === m ? txs : null} />
  }
  return <Overview {...v} groups={groups} sum={sum} />
}

// ---------------------------------------------------------------- the pieces

// `corners`: how round the glass's corners are (context.cornerRadius), 0 on
// square glass. Each view keeps its page 0.35 of it from the top and bottom
// edges, and its head and footer from the sides (docs/scene-guide.md
// "Rounded corners").
type Base = { t: Theme; z: Sizes; W: number; H: number; round: boolean; scale: number; show: boolean; corners: number }
type Look = Base & {
  cf: Cf
  h12: boolean
  plan: Plan
  plans: number
  months: { m: string; here: string; prev: boolean; next: boolean }
  problems: string[]
  notes: string[]
  footer: string
  ready: boolean
}

// The room a view has: the whole canvas, or on a round panel the square
// inside the circle.
function frameOf(v: Base, children: any, rim?: any) {
  if (!v.round) return children
  const side = squareIn(v.W, v.H)
  return (
    <div className={`relative w-[${v.W}px] h-[${v.H}px] ${v.t.page}`}>
      {rim || null}
      <div className={`absolute left-[${(v.W - side) >> 1}px] top-[${(v.H - side) >> 1}px] w-[${side}px] h-[${side}px] flex flex-col`}>{children}</div>
    </div>
  )
}
const roomOf = (v: Base) => (v.round ? { w: squareIn(v.W, v.H), h: squareIn(v.W, v.H) } : { w: v.W, h: v.H })

function RoundButton({ t, z, icon, onClick, off }: { t: Theme; z: Sizes; icon: string; onClick?: () => void; off?: boolean }) {
  const size = z.s(40)
  return (
    <div onClick={off ? undefined : onClick}
      className={`flex items-center justify-center rounded-full w-[${size}px] h-[${size}px] ${off ? 'opacity-30' : ''} ${t.button}`}>
      <Icon name={icon} size={z.s(20)} />
    </div>
  )
}

// The month and the buttons either side of it.
function MonthNav(v: Look & { big?: boolean }) {
  const { t, z, months } = v
  const name = v.big ? monthName(months.m) : `${monthShort(months.m)} ${months.m.slice(0, 4)}`
  const isHere = months.m === months.here
  return (
    <div className={`flex items-center gap-[${z.s(8)}px] min-w-0`}>
      <RoundButton t={t} z={z} icon="left" onClick={() => toMonth(-1)} off={!months.prev} />
      <div onClick={isHere ? undefined : () => go({ m: '' })} className="flex flex-col min-w-0 items-center">
        <span className={`text-[${z.s(v.big ? 24 : 18)}px] font-bold leading-tight truncate`}>{name}</span>
        <span className={`text-[${z.s(12)}px] ${t.muted} truncate`}>{isHere ? 'This month' : 'Tap for this month'}</span>
      </div>
      <RoundButton t={t} z={z} icon="right" onClick={() => toMonth(1)} off={!months.next} />
    </div>
  )
}

// The head of a view that is not the month: Back, its name and what it is in.
function Head(v: Look & { title: string; sub: string; right?: any; inset?: number }) {
  const { t, z } = v
  return (
    <div className={`flex items-center gap-[${z.s(10)}px]${v.inset ? ` px-[${v.inset}px]` : ''}`}>
      <RoundButton t={t} z={z} icon="back" onClick={() => up()} />
      <div className="flex flex-col flex-1 min-w-0">
        <span className={`text-[${z.s(22)}px] font-bold leading-tight truncate`}>{v.title}</span>
        <span className={`text-[${z.s(13)}px] ${t.muted} truncate`}>{v.sub}</span>
      </div>
      {v.right || null}
    </div>
  )
}

// Problems and notes: what went wrong (a tap reads again), what was not found.
function Notes(v: Look) {
  const { t, z } = v
  const lines = [...v.problems, ...v.notes]
  if (!lines.length) return null
  return (
    <div onClick={v.problems.length ? () => ask('refresh') : undefined}
      className={`flex items-center gap-[${z.s(8)}px] rounded-[${z.s(12)}px] px-[${z.s(12)}px] py-[${z.s(7)}px] ${t.banner}`}>
      <Icon name={v.problems.length ? 'refresh' : 'alert'} size={z.s(16)} />
      <span className={`flex-1 text-[${z.s(13)}px] line-clamp-2`}>{lines.join(' ')}</span>
    </div>
  )
}

function Footer(v: Look & { inset?: number }) {
  const { t, z } = v
  return <span className={`text-[${z.s(12)}px] ${t.muted} truncate${v.inset ? ` px-[${v.inset}px]` : ''}`}>{v.footer}</span>
}

// An amount, or nothing when amounts are hidden.
const amountOr = (v: Look, milli: number, other = '') => (v.show ? money(milli, v.cf) : other)

// ---------------------------------------------------------------- the month

// Ready to Assign: green while there is money to assign, red when more was
// assigned than there is.
function rtaState(r: number): State {
  return r > 0 ? 'avail' : r < 0 ? 'over' : 'zero'
}
function rtaWords(r: number) {
  return r > 0 ? 'Money to assign' : r < 0 ? 'More assigned than there is' : 'All money assigned'
}

function Hero(v: Look & { sum?: MonthSum; row?: boolean }) {
  const { t, z, sum } = v
  const r = sum ? sum.r : 0
  const state = rtaState(r)
  const look = t.look === 'color' ? t.pill[state] : state === 'over' ? t.pill.over : t.card
  const age = sum && typeof sum.age === 'number' ? `${sum.age} day${sum.age === 1 ? '' : 's'}` : '–'
  const big = v.show ? money(r, v.cf) : rtaWords(r)
  return (
    <div className={`flex ${v.row ? 'flex-row items-center' : 'flex-col'} gap-[${z.s(8)}px] rounded-[${z.s(18)}px] px-[${z.s(16)}px] py-[${z.s(12)}px] ${look}`}>
      <div className="flex flex-col flex-1 min-w-0">
        <span className={`text-[${z.s(13)}px] uppercase font-semibold`}>Ready to Assign</span>
        <span className={`text-[${z.s(v.show ? 36 : 22)}px] font-bold leading-tight ${v.show ? 'truncate' : 'line-clamp-2'}`}>{sum ? big : '–'}</span>
      </div>
      <div className={`flex items-center gap-[${z.s(6)}px]`}>
        <Icon name="clock" size={z.s(17)} />
        <span className={`text-[${z.s(14)}px]`}>Age of Money</span>
        <span className={`text-[${z.s(14)}px] font-bold`}>{age}</span>
      </div>
    </div>
  )
}

// Assigned, activity and available for the month; with amounts hidden, how
// much of it is spent and how the targets stand.
function Stats(v: Look & { sum?: MonthSum; groups: GroupRow[]; columns: boolean }) {
  const { t, z, sum, groups } = v
  let all = NONE
  let available = 0
  let targets = 0
  let funded = 0
  let over = 0
  for (const group of groups) {
    all = add(all, group.m)
    available += group.v
    over += group.over
    for (const row of group.rows) {
      if (row.c.gt && !row.c.z) {
        targets++
        funded += Math.min(100, Math.max(0, row.c.p ?? 0))
      }
    }
  }
  const items = v.show
    ? [
        ['Assigned', sum ? money(sum.b, v.cf) : '–'],
        ['Activity', sum ? money(sum.a, v.cf) : '–'],
        ['Available', money(available, v.cf)],
      ]
    : [
        ['Spent', percent(spentShare(all))],
        ['Targets funded', targets ? `${Math.round(funded / targets)}%` : '–'],
        ['Overspent', over ? `${over} categor${over === 1 ? 'y' : 'ies'}` : 'None'],
      ]
  if (v.columns) {
    return (
      <div className={`grid grid-cols-3 gap-[${z.s(8)}px]`}>
        {items.map(([label, value]) => (
          <div className={`flex flex-col rounded-[${z.s(14)}px] px-[${z.s(10)}px] py-[${z.s(8)}px] min-w-0 ${t.card}`}>
            <span className={`text-[${z.s(12)}px] uppercase font-semibold ${t.muted} truncate`}>{label}</span>
            <span className={`text-[${z.s(17)}px] font-bold truncate`}>{value}</span>
          </div>
        ))}
      </div>
    )
  }
  return (
    <div className={`flex flex-col rounded-[${z.s(18)}px] px-[${z.s(16)}px] py-[${z.s(6)}px] ${t.card}`}>
      {items.map(([label, value], i) => (
        <div className={`flex items-center gap-[${z.s(8)}px] py-[${z.s(7)}px] ${i ? `border-t ${t.rule}` : ''}`}>
          <span className={`flex-1 text-[${z.s(14)}px] ${t.muted}`}>{label}</span>
          <span className={`text-[${z.s(17)}px] font-bold`}>{value}</span>
        </div>
      ))}
    </div>
  )
}

// How many of a group's categories are overspent or need money.
function Counts({ t, z, over, under }: { t: Theme; z: Sizes; over: number; under: number }) {
  if (!over && !under) return null
  return (
    <div className={`flex items-center gap-[${z.s(10)}px] text-[${z.s(12)}px] font-semibold`}>
      {over ? (
        <div className={`flex items-center gap-[${z.s(4)}px] ${t.ink.over}`}>
          <Icon name="alert" size={z.s(14)} />
          <span>{`${over} overspent`}</span>
        </div>
      ) : null}
      {under ? (
        <div className={`flex items-center gap-[${z.s(4)}px] ${t.ink.under}`}>
          <Icon name="target" size={z.s(14)} />
          <span>{`${under} need${under === 1 ? 's' : ''} money`}</span>
        </div>
      ) : null}
    </div>
  )
}

function GroupLine(v: Look & { group: GroupRow; w: number }) {
  const { t, z, group } = v
  const right = v.show ? money(group.v, v.cf) : `${percent(spentShare(group.m))} spent`
  return (
    <div onClick={() => openGroup(group.id)} className={`flex flex-col gap-[${z.s(5)}px] px-[${z.s(14)}px] py-[${z.s(9)}px] active:opacity-70`}>
      <div className={`flex items-center gap-[${z.s(8)}px]`}>
        <span className={`flex-1 min-w-0 text-[${z.s(16)}px] font-semibold truncate`}>{group.n}</span>
        <span className={`text-[${z.s(16)}px] font-bold ${group.v < 0 ? t.bad : ''}`}>{right}</span>
        <Icon name="right" size={z.s(16)} className={t.muted} />
      </div>
      <Bar t={t} w={v.w} h={z.s(9)} parts={partsOf(t, group.m)} />
      <Counts t={t} z={z} over={group.over} under={group.under} />
    </div>
  )
}

function GroupList(v: Look & { groups: GroupRow[]; w: number; grow: boolean }) {
  const { t, z } = v
  return (
    <div className={`${v.grow ? 'flex-1 min-h-0 overflow-y-auto' : ''} rounded-[${z.s(18)}px] ${t.card}`}>
      {v.groups.length ? (
        v.groups.map((group, i) => (
          <div className={i ? `border-t ${t.rule}` : ''}>
            <GroupLine {...v} group={group} w={v.w} />
          </div>
        ))
      ) : (
        <span className={`p-[${z.s(16)}px] text-[${z.s(15)}px] ${t.muted}`}>{v.ready ? 'This plan has no categories.' : 'Reading the month…'}</span>
      )}
    </div>
  )
}

// The categories that are overspent or need money for their targets,
// overspent first: what to look at in YNAB next.
function attentionOf(groups: GroupRow[]) {
  const rows: (Row & { g: string })[] = []
  for (const group of groups) for (const row of group.rows) if (row.state === 'over' || row.state === 'under') rows.push({ ...row, g: group.id })
  return rows.sort((a, b) => (a.state === b.state ? (a.state === 'over' ? a.c.v - b.c.v : (b.c.u || 0) - (a.c.u || 0)) : a.state === 'over' ? -1 : 1))
}
function Attention(v: Look & { groups: GroupRow[]; grow?: boolean }) {
  const { t, z } = v
  const rows = attentionOf(v.groups)
  if (!v.ready) return null
  return (
    <div className={`flex flex-col ${v.grow ? 'flex-1 min-h-0' : ''} rounded-[${z.s(18)}px] ${t.card}`}>
      <span className={`px-[${z.s(14)}px] pt-[${z.s(10)}px] pb-[${z.s(4)}px] text-[${z.s(13)}px] uppercase font-semibold ${t.muted}`}>
        {rows.length ? 'Needs attention' : 'All good'}
      </span>
      <div className={`flex flex-col ${v.grow ? 'flex-1 min-h-0 overflow-y-auto' : ''}`}>
        {rows.length ? (
          rows.map((row, i) => (
            <div onClick={() => openCategory(row.id, row.g)}
              className={`flex items-center gap-[${z.s(8)}px] px-[${z.s(14)}px] py-[${z.s(7)}px] active:opacity-70 ${i ? `border-t ${t.rule}` : ''}`}>
              <Icon name={row.state === 'over' ? 'alert' : 'target'} size={z.s(16)} className={t.ink[row.state]} />
              <div className="flex flex-col flex-1 min-w-0">
                <span className={`text-[${z.s(15)}px] font-semibold truncate`}>{row.n}</span>
                <span className={`text-[${z.s(12)}px] ${t.ink[row.state]} truncate`}>{targetWords(v, row.c)}</span>
              </div>
            </div>
          ))
        ) : (
          <div className={`flex items-center gap-[${z.s(8)}px] px-[${z.s(14)}px] pb-[${z.s(12)}px]`}>
            <Icon name="check" size={z.s(18)} className={t.good} />
            <span className={`text-[${z.s(14)}px]`}>No category is overspent, and every target has what it needs.</span>
          </div>
        )}
      </div>
    </div>
  )
}

// A group with its categories, for a canvas with room for all of them.
function GroupCard(v: Look & { group: GroupRow; w: number }) {
  const { t, z, group } = v
  const right = v.show ? money(group.v, v.cf) : `${percent(spentShare(group.m))} spent`
  return (
    <div className={`flex flex-col rounded-[${z.s(18)}px] ${t.card}`}>
      <div onClick={() => openGroup(group.id)} className={`flex items-center gap-[${z.s(8)}px] px-[${z.s(14)}px] pt-[${z.s(10)}px] pb-[${z.s(4)}px] active:opacity-70`}>
        <span className={`flex-1 min-w-0 text-[${z.s(17)}px] font-bold truncate`}>{group.n}</span>
        <span className={`text-[${z.s(16)}px] font-bold ${group.v < 0 ? t.bad : ''}`}>{right}</span>
      </div>
      {group.rows.map((row) => (
        <div onClick={() => openCategory(row.id, group.id)} className={`flex flex-col gap-[${z.s(4)}px] px-[${z.s(14)}px] py-[${z.s(6)}px] border-t ${t.rule} active:opacity-70`}>
          <div className={`flex items-center gap-[${z.s(8)}px]`}>
            <span className={`flex-1 min-w-0 text-[${z.s(14)}px] truncate`}>{row.n}</span>
            <Pill t={t} state={row.state} text={v.show ? money(row.c.v, v.cf) : wordOf(row)} size={z.s(12)} />
          </div>
          <Bar t={t} w={v.w} h={z.s(6)} parts={partsOf(t, row.m)} />
        </div>
      ))}
      <div className={`h-[${z.s(6)}px]`} />
    </div>
  )
}

function Legend({ t, z }: { t: Theme; z: Sizes }) {
  const dot = (color: string, label: string) => (
    <div className={`flex items-center gap-[${z.s(4)}px]`}>
      <div className={`w-[${z.s(10)}px] h-[${z.s(10)}px] rounded-full bg-[${color}] ${t.look === 'color' ? '' : 'border border-black'}`} />
      <span>{label}</span>
    </div>
  )
  return (
    <div className={`flex items-center gap-[${z.s(10)}px] text-[${z.s(12)}px] ${t.muted}`}>
      {dot(t.spent, 'Spent')}
      {dot(t.fill.avail, 'Available')}
      {t.look === 'mono' ? null : dot(t.look === 'color' ? '#f3dc9f' : '#ffff00', 'Needed')}
      {t.look === 'mono' ? null : dot(t.fill.over, 'Overspent')}
    </div>
  )
}

function Overview(v: Look & { groups: GroupRow[]; sum?: MonthSum }) {
  const { t, z } = v
  const { w, h } = roomOf(v)
  const m = v.round ? 0 : z.s(16)
  const e = Math.max(m, Math.ceil(v.corners * 0.35))
  const gap = z.s(v.round ? 8 : 12)
  const top = (
    <div className={`flex items-center gap-[${z.s(10)}px]${e > m ? ` px-[${e - m}px]` : ''}`}>
      <MonthNav {...v} big={!v.round && w >= 600} />
      <div className="flex-1" />
      {v.round ? null : (
        <div onClick={v.plans > 1 ? openPlans : undefined} className="flex flex-col items-end min-w-0">
          <span className={`text-[${z.s(13)}px] ${t.muted}`}>{v.plans > 1 ? 'Plan' : 'YNAB plan'}</span>
          <span className={`text-[${z.s(15)}px] font-semibold truncate max-w-[${Math.round(w * 0.3)}px]`}>{v.plan.n}</span>
        </div>
      )}
      <RoundButton t={t} z={z} icon="bank" onClick={openAccounts} />
    </div>
  )
  // Room for every category: each group a card with its categories.
  if (!v.round && w >= 1100 && h >= 640) {
    const left = z.s(340)
    const rest = w - 2 * m - gap - left
    const columns = Math.max(2, Math.min(4, Math.floor(rest / 330)))
    const cardW = Math.floor((rest - (columns - 1) * gap) / columns) - 2 * z.s(14) - 2
    return (
      <div className={`flex flex-col w-[${w}px] h-[${h}px] px-[${m}px] py-[${e}px] gap-[${gap}px] ${t.page}`}>
        {top}
        <Notes {...v} />
        <div className={`flex flex-1 min-h-0 gap-[${gap}px]`}>
          <div className={`flex flex-col w-[${left}px] gap-[${gap}px]`}>
            <Hero {...v} />
            <Stats {...v} columns={false} />
            <Attention {...v} grow />
            <Legend t={t} z={z} />
          </div>
          <div className="flex-1 min-w-0 min-h-0 overflow-y-auto">
            <div className={`grid grid-cols-${columns} gap-[${gap}px] items-start`}>
              {v.groups.map((group) => <GroupCard {...v} group={group} w={cardW} />)}
            </div>
          </div>
        </div>
        <Footer {...v} inset={e - m} />
      </div>
    )
  }
  const wide = !v.round && w >= h * 1.25
  if (wide) {
    const left = Math.round((w - 2 * m - gap) * 0.36)
    const listW = w - 2 * m - gap - left - 2 * z.s(14) - 2
    return (
      <div className={`flex flex-col w-[${w}px] h-[${h}px] px-[${m}px] py-[${e}px] gap-[${gap}px] ${t.page}`}>
        {top}
        <Notes {...v} />
        <div className={`flex flex-1 min-h-0 gap-[${gap}px]`}>
          <div className={`flex flex-col w-[${left}px] gap-[${gap}px]`}>
            <Hero {...v} />
            <Stats {...v} columns={false} />
            {h >= 560 ? <Attention {...v} grow /> : <div className="flex-1" />}
            {h >= 420 ? <Legend t={t} z={z} /> : null}
          </div>
          <div className="flex flex-col flex-1 min-w-0">
            <GroupList {...v} w={listW} grow />
          </div>
        </div>
        <Footer {...v} inset={e - m} />
      </div>
    )
  }
  const listW = w - 2 * m - 2 * z.s(14) - 2
  // Tall and square: the groups, then what needs attention, in one list
  // that scrolls.
  const ui = (
    <div className={`flex flex-col w-[${w}px] h-[${h}px] px-[${m}px] py-[${e}px] gap-[${gap}px] ${v.round ? '' : t.page}`}>
      {top}
      <Notes {...v} />
      <Hero {...v} row={w >= 420} />
      {v.round ? null : <Stats {...v} columns />}
      <div className={`flex flex-col flex-1 min-h-0 overflow-y-auto gap-[${gap}px]`}>
        <GroupList {...v} w={listW} grow={false} />
        <Attention {...v} />
      </div>
      {v.round ? null : <Footer {...v} inset={e - m} />}
    </div>
  )
  if (!v.round) return ui
  // Round: the month's money along the rim, what is spent of it in the
  // color of the bars' spent part, the rest the color of available money.
  let all = NONE
  let available = 0
  for (const group of v.groups) {
    all = add(all, group.m)
    available += group.v
  }
  const D = Math.min(v.W, v.H) - 8
  const rim = (
    <div className={`absolute left-[${(v.W - D) >> 1}px] top-[${(v.H - D) >> 1}px] w-[${D}px] h-[${D}px]`}>
      <Ring t={t} D={D} width={Math.max(5, Math.round(D * 0.022))} f={spentShare(all)}
        color={available < 0 ? t.fill.over : t.spent} track={t.look === 'color' ? '#bfe3cd' : t.track} />
    </div>
  )
  return frameOf(v, ui, rim)
}

// ---------------------------------------------------------------- a group

// What a category's line says under its name: its target and how it
// stands, or what was spent.
function targetWords(v: Look, c: Cat): string {
  const m = moneyOf(c)
  const target = c.gt && !c.z
  const due = c.d ? ` by ${dueName(c.d)}` : ''
  const needs = (c.u || 0) > 0
  if (!v.show) {
    if (c.v < 0) return 'Spent more than it had'
    if (target) return `Target ${Math.min(100, Math.max(0, c.p ?? 0))}% funded${needs ? ' · needs more' : ''}`
    return m.spent || m.avail ? `${percent(spentShare(m))} spent` : 'Nothing assigned'
  }
  if (c.v < 0) return `Overspent by ${money(-c.v, v.cf)}`
  if (target && needs) return `${money(c.u!, v.cf)} more needed this month${due ? ` · target${due}` : ''}`
  if (target) {
    const goal = c.t ? money(c.t, v.cf, { round: true }) : ''
    if (c.gt === 'TB' || c.gt === 'TBD') return (c.p ?? 0) >= 100 ? `Target of ${goal} reached` : `${percent((c.p ?? 0) / 100)} of ${goal} saved${due}`
    return `Target ${goal}${c.gt === 'MF' ? ' a month' : ''} funded`
  }
  if (m.spent) return `${money(m.spent, v.cf)} spent`
  if (c.b) return `${money(c.b, v.cf)} assigned`
  return 'Nothing assigned'
}
const STATE_WORD: Record<State, string> = { over: 'Overspent', under: 'Needs money', funded: 'Funded', avail: 'Available', zero: 'Empty' }
// A category's state in a word, for a frame that hides amounts.
const wordOf = (row: Row) => (row.state === 'zero' && row.m.spent > 0 ? 'All spent' : STATE_WORD[row.state])

function CategoryLine(v: Look & { row: Row; group: string; w: number }) {
  const { t, z, row } = v
  return (
    <div onClick={() => openCategory(row.id, v.group)} className={`flex flex-col gap-[${z.s(5)}px] px-[${z.s(14)}px] py-[${z.s(9)}px] active:opacity-70`}>
      <div className={`flex items-center gap-[${z.s(8)}px]`}>
        <span className={`flex-1 min-w-0 text-[${z.s(16)}px] font-semibold truncate`}>{row.n}</span>
        <Pill t={t} state={row.state} text={v.show ? money(row.c.v, v.cf) : wordOf(row)} size={z.s(14)} />
      </div>
      <Bar t={t} w={v.w} h={z.s(8)} parts={partsOf(t, row.m)} />
      <span className={`text-[${z.s(12)}px] ${row.state === 'over' || row.state === 'under' ? t.ink[row.state] : t.muted} truncate`}>{targetWords(v, row.c)}</span>
    </div>
  )
}

function GroupView(v: Look & { group: GroupRow }) {
  const { t, z, group } = v
  const { w, h } = roomOf(v)
  const m = v.round ? 0 : z.s(16)
  const e = Math.max(m, Math.ceil(v.corners * 0.35))
  const gap = z.s(v.round ? 8 : 12)
  const wide = !v.round && w >= h * 1.25
  const columns = wide && w >= 700 ? 2 : 1
  const listW = Math.floor((w - 2 * m - (columns - 1) * gap) / columns) - 2 * z.s(14) - 2
  const total = v.show ? money(group.v, v.cf) : `${percent(spentShare(group.m))} spent`
  const right = v.round ? null : <MonthNav {...v} />
  const rows = group.rows.map((row) => (
    <div className={`rounded-[${z.s(14)}px] ${t.card}`}>
      <CategoryLine {...v} row={row} group={group.id} w={listW} />
    </div>
  ))
  const ui = (
    <div className={`flex flex-col w-[${w}px] h-[${h}px] px-[${m}px] py-[${e}px] gap-[${gap}px] ${v.round ? '' : t.page}`}>
      <Head {...v} inset={e - m} title={group.n} sub={`${v.round ? `${monthShort(v.months.m)} · ` : ''}${v.show ? 'Available ' : ''}${total}`} right={right} />
      <Notes {...v} />
      <div className="flex-1 min-h-0 overflow-y-auto">
        <div className={`grid grid-cols-${columns} gap-[${z.s(8)}px]`}>{rows}</div>
      </div>
      {v.round ? null : (
        <div className={`flex ${w >= 600 ? 'flex-row items-center' : 'flex-col-reverse'} gap-[${z.s(8)}px]${e > m ? ` px-[${e - m}px]` : ''}`}>
          <div className="flex-1 min-w-0">
            <Footer {...v} />
          </div>
          {h >= 400 ? <Legend t={t} z={z} /> : null}
        </div>
      )}
    </div>
  )
  return frameOf(v, ui)
}

// ---------------------------------------------------------------- a category

function TxLine(v: Look & { tx: Tx }) {
  const { t, z, tx } = v
  const sub = [tx.m, tx.acc].filter(Boolean).join(' · ')
  return (
    <div className={`flex items-center gap-[${z.s(10)}px] px-[${z.s(14)}px] py-[${z.s(8)}px]`}>
      <span className={`w-[${z.s(48)}px] text-[${z.s(13)}px] ${t.muted}`}>{dayName(tx.d)}</span>
      <div className="flex flex-col flex-1 min-w-0">
        <div className={`flex items-center gap-[${z.s(5)}px] min-w-0`}>
          {tx.ok ? null : <div className={`w-[${z.s(8)}px] h-[${z.s(8)}px] rounded-full ${t.look === 'color' ? 'bg-[#3b6fd8]' : 'bg-black'}`} />}
          <span className={`text-[${z.s(15)}px] font-semibold truncate`}>{tx.p}</span>
        </div>
        {sub ? <span className={`text-[${z.s(12)}px] ${t.muted} truncate`}>{sub}</span> : null}
      </div>
      {v.show ? <span className={`text-[${z.s(15)}px] font-bold ${tx.v > 0 ? t.good : ''}`}>{money(tx.v, v.cf, { plus: true })}</span> : null}
    </div>
  )
}

function TxList(v: Look & { txs: Txs | null; fixed?: boolean }) {
  const { t, z, txs } = v
  const list = txs ? txs.list : []
  const head = (
    <div className={`flex items-center px-[${z.s(14)}px] pt-[${z.s(10)}px] pb-[${z.s(4)}px]`}>
      <span className={`flex-1 text-[${z.s(13)}px] uppercase font-semibold ${t.muted}`}>{`Transactions in ${monthShort(v.months.m)}`}</span>
      {txs && list.length ? <span className={`text-[${z.s(12)}px] ${t.muted}`}>{`${list.length}${list.length >= 30 ? '+' : ''}`}</span> : null}
    </div>
  )
  let body: any
  if (!txs) body = <span className={`px-[${z.s(14)}px] py-[${z.s(10)}px] text-[${z.s(14)}px] ${t.muted}`}>Not read yet.</span>
  else if (!list.length) body = <span className={`px-[${z.s(14)}px] py-[${z.s(10)}px] text-[${z.s(14)}px] ${t.muted}`}>None this month.</span>
  else if (!v.show) {
    body = (
      <span className={`px-[${z.s(14)}px] py-[${z.s(10)}px] text-[${z.s(14)}px] ${t.muted}`}>
        {`Amounts are hidden. ${list.length} transaction${list.length === 1 ? '' : 's'} this month, the last on ${dayName(list[0].d)}.`}
      </span>
    )
  } else body = list.map((tx, i) => <div className={i ? `border-t ${t.rule}` : ''}><TxLine {...v} tx={tx} /></div>)
  return (
    <div className={`flex flex-col ${v.fixed ? '' : 'flex-1 min-h-0'} rounded-[${z.s(18)}px] ${t.card}`}>
      {head}
      <div className={v.fixed ? 'flex flex-col' : 'flex-1 min-h-0 overflow-y-auto flex flex-col'}>{body}</div>
    </div>
  )
}

function CategoryHero(v: Look & { row: Row; compact: boolean; w: number }) {
  const { t, z, row } = v
  const c = row.c
  const target = !!c.gt && !c.z
  const share = target ? Math.min(1, Math.max(0, (c.p ?? 0) / 100)) : spentShare(row.m)
  const D = z.s(v.compact ? 74 : 96)
  const ring = (
    <div className={`relative w-[${D}px] h-[${D}px]`}>
      <Ring t={t} D={D} width={z.s(9)} f={share} color={target ? (row.state === 'under' ? t.fill.under : t.fill.funded) : row.state === 'over' ? t.fill.over : t.spent} />
      <div className={`absolute left-0 top-0 w-[${D}px] h-[${D}px] flex flex-col items-center justify-center`}>
        <span className={`text-[${z.s(v.compact ? 17 : 21)}px] font-bold leading-none`}>{percent(share)}</span>
        <span className={`text-[${z.s(11)}px] ${t.muted}`}>{target ? 'funded' : 'spent'}</span>
      </div>
    </div>
  )
  const stats = v.show
    ? [['Assigned', money(c.b, v.cf)], ['Activity', money(c.a, v.cf)]]
    : [['Spent', percent(spentShare(row.m))], ['Target', target ? `${Math.min(100, Math.max(0, c.p ?? 0))}% funded` : 'None']]
  return (
    <div className={`flex flex-col gap-[${z.s(10)}px] rounded-[${z.s(18)}px] p-[${z.s(14)}px] ${t.card}`}>
      <div className={`flex items-center gap-[${z.s(12)}px]`}>
        {ring}
        <div className={`flex flex-col flex-1 min-w-0 gap-[${z.s(4)}px] items-start`}>
          <span className={`text-[${z.s(12)}px] uppercase font-semibold ${t.muted}`}>Available</span>
          <Pill t={t} state={row.state} text={v.show ? money(c.v, v.cf) : wordOf(row)} size={z.s(v.compact ? 18 : 22)} />
          <span className={`text-[${z.s(13)}px] ${row.state === 'over' || row.state === 'under' ? t.ink[row.state] : t.muted} line-clamp-2`}>{targetWords(v, c)}</span>
        </div>
      </div>
      <Bar t={t} w={v.w} h={z.s(10)} parts={partsOf(t, row.m)} />
      <div className={`flex gap-[${z.s(12)}px]`}>
        {stats.map(([label, value]) => (
          <div className="flex flex-col flex-1 min-w-0">
            <span className={`text-[${z.s(12)}px] uppercase font-semibold ${t.muted}`}>{label}</span>
            <span className={`text-[${z.s(16)}px] font-bold truncate`}>{value}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

function CategoryView(v: Look & { group: GroupRow; row: Row; txs: Txs | null }) {
  const { t, z, row } = v
  const { w, h } = roomOf(v)
  const m = v.round ? 0 : z.s(16)
  const e = Math.max(m, Math.ceil(v.corners * 0.35))
  const gap = z.s(v.round ? 8 : 12)
  const wide = !v.round && w >= h * 1.25
  const head = <Head {...v} inset={e - m} title={row.n} sub={`${v.group.n} · ${monthName(v.months.m)}`} right={v.round || !wide ? null : <MonthNav {...v} />} />
  if (wide) {
    const left = Math.round((w - 2 * m - gap) * 0.42)
    return (
      <div className={`flex flex-col w-[${w}px] h-[${h}px] px-[${m}px] py-[${e}px] gap-[${gap}px] ${t.page}`}>
        {head}
        <Notes {...v} />
        <div className={`flex flex-1 min-h-0 gap-[${gap}px]`}>
          <div className={`flex flex-col w-[${left}px] gap-[${gap}px]`}>
            <CategoryHero {...v} compact={h < 420} w={left - 2 * z.s(14) - 2} />
          </div>
          <TxList {...v} />
        </div>
        <Footer {...v} inset={e - m} />
      </div>
    )
  }
  const ui = (
    <div className={`flex flex-col w-[${w}px] h-[${h}px] px-[${m}px] py-[${e}px] gap-[${gap}px] ${v.round ? '' : t.page}`}>
      {head}
      <Notes {...v} />
      {v.round ? (
        // A round panel: the category, then its transactions, in one list
        // that scrolls.
        <div className={`flex flex-col flex-1 min-h-0 overflow-y-auto gap-[${gap}px]`}>
          <CategoryHero {...v} compact w={w - 2 * z.s(14) - 2} />
          <TxList {...v} fixed />
        </div>
      ) : (
        <CategoryHero {...v} compact={h < 600} w={w - 2 * m - 2 * z.s(14) - 2} />
      )}
      {v.round ? null : <TxList {...v} />}
      {v.round ? null : <Footer {...v} inset={e - m} />}
    </div>
  )
  return frameOf(v, ui)
}

// ---------------------------------------------------------------- the accounts

function AccountLine(v: Look & { a: Account }) {
  const { t, z, a } = v
  return (
    <div className={`flex items-center gap-[${z.s(10)}px] px-[${z.s(14)}px] py-[${z.s(8)}px]`}>
      <Icon name={accountIcon(a.type)} size={z.s(20)} className={t.muted} />
      <div className="flex flex-col flex-1 min-w-0">
        <span className={`text-[${z.s(15)}px] font-semibold truncate`}>{a.n}</span>
        {a.err ? <span className={`text-[${z.s(12)}px] ${t.bad} truncate`}>The bank link needs attention in YNAB</span> : null}
      </div>
      {v.show ? (
        <span className={`text-[${z.s(15)}px] font-bold ${a.v < 0 ? t.bad : ''}`}>{money(a.v, v.cf)}</span>
      ) : (
        <div className={`w-[${z.s(12)}px] h-[${z.s(12)}px] rounded-full ${a.v < 0 ? (t.look === 'color' ? 'bg-[#d5473d]' : t.look === 'ink' ? 'bg-[#ff0000]' : 'bg-black') : t.look === 'color' ? 'bg-[#4dab7c]' : t.look === 'ink' ? 'bg-[#008000]' : 'border-2 border-black'}`} />
      )}
    </div>
  )
}

function AccountGroup(v: Look & { title: string; list: Account[] }) {
  const { t, z } = v
  const total = v.list.reduce((sum, a) => sum + a.v, 0)
  return (
    <div className={`flex flex-col rounded-[${z.s(18)}px] ${t.card}`}>
      <div className={`flex items-center px-[${z.s(14)}px] pt-[${z.s(10)}px] pb-[${z.s(4)}px] gap-[${z.s(8)}px]`}>
        <span className={`flex-1 text-[${z.s(13)}px] uppercase font-semibold ${t.muted}`}>{v.title}</span>
        {v.show ? <span className={`text-[${z.s(14)}px] font-bold ${total < 0 ? t.bad : ''}`}>{money(total, v.cf)}</span> : null}
      </div>
      {v.list.length ? (
        v.list.map((a, i) => <div className={i ? `border-t ${t.rule}` : ''}><AccountLine {...v} a={a} /></div>)
      ) : (
        <span className={`px-[${z.s(14)}px] pb-[${z.s(10)}px] text-[${z.s(14)}px] ${t.muted}`}>None</span>
      )}
    </div>
  )
}

function Accounts(v: Look & { accounts: Account[] }) {
  const { t, z } = v
  const { w, h } = roomOf(v)
  const m = v.round ? 0 : z.s(16)
  const e = Math.max(m, Math.ceil(v.corners * 0.35))
  const gap = z.s(v.round ? 8 : 12)
  const open = v.accounts.filter((a) => !a.closed)
  const budget = open.filter((a) => a.on)
  const tracking = open.filter((a) => !a.on)
  const worth = open.reduce((sum, a) => sum + a.v, 0)
  const wide = !v.round && w >= h * 1.25
  const sub = v.show ? `Net worth ${money(worth, v.cf)}` : `${open.length} account${open.length === 1 ? '' : 's'}`
  const lists = wide ? (
    <div className={`flex flex-1 min-h-0 gap-[${gap}px]`}>
      <div className="flex flex-col flex-1 min-w-0 overflow-y-auto">
        <AccountGroup {...v} title="Budget accounts" list={budget} />
      </div>
      <div className="flex flex-col flex-1 min-w-0 overflow-y-auto">
        <AccountGroup {...v} title="Tracking accounts" list={tracking} />
      </div>
    </div>
  ) : (
    <div className={`flex flex-col flex-1 min-h-0 overflow-y-auto gap-[${gap}px]`}>
      <AccountGroup {...v} title="Budget accounts" list={budget} />
      {tracking.length ? <AccountGroup {...v} title="Tracking accounts" list={tracking} /> : null}
    </div>
  )
  const ui = (
    <div className={`flex flex-col w-[${w}px] h-[${h}px] px-[${m}px] py-[${e}px] gap-[${gap}px] ${v.round ? '' : t.page}`}>
      <Head {...v} inset={e - m} title="Accounts" sub={`${v.plan.n} · ${sub}`} />
      <Notes {...v} />
      {v.accounts.length || !v.problems.length ? lists : <div className="flex-1" />}
      {v.round ? null : <Footer {...v} inset={e - m} />}
    </div>
  )
  return frameOf(v, ui)
}

// ---------------------------------------------------------------- the plans

function Plans(v: Look & { list: Plan[] }) {
  const { t, z } = v
  const { w, h } = roomOf(v)
  const m = v.round ? 0 : z.s(16)
  const e = Math.max(m, Math.ceil(v.corners * 0.35))
  const ui = (
    <div className={`flex flex-col w-[${w}px] h-[${h}px] px-[${m}px] py-[${e}px] gap-[${z.s(12)}px] ${v.round ? '' : t.page}`}>
      <Head {...v} inset={e - m} title="Plans" sub="Pick the plan to show" />
      <div className="flex-1 min-h-0 overflow-y-auto">
      <div className={`rounded-[${z.s(18)}px] ${t.card}`}>
        {v.list.map((plan, i) => (
          <div onClick={() => pickPlan(plan.id)} className={`flex items-center gap-[${z.s(10)}px] px-[${z.s(14)}px] py-[${z.s(11)}px] active:opacity-70 ${i ? `border-t ${t.rule}` : ''}`}>
            <Icon name={plan.id === v.plan.id ? 'check' : 'plans'} size={z.s(18)} />
            <div className="flex flex-col flex-1 min-w-0">
              <span className={`text-[${z.s(16)}px] font-semibold truncate`}>{plan.n}</span>
              {plan.mod ? <span className={`text-[${z.s(12)}px] ${t.muted}`}>{`Changed ${dayName(new Date(plan.mod).toISOString().slice(0, 10))}`}</span> : null}
            </div>
          </div>
        ))}
      </div>
      </div>
    </div>
  )
  return frameOf(v, ui)
}

// ---------------------------------------------------------------- setting up

function Setup(v: Base & { refused: boolean }) {
  const { t, z } = v
  const { w, h } = roomOf(v)
  const wide = w >= h * 1.2
  const qrMost = v.round ? Math.round(w * 0.42) : Math.round(Math.min(wide ? h * 0.55 : w * 0.42, wide ? w * 0.34 : h * 0.3))
  const step = (n: number, text: any) => (
    <div className={`flex items-start gap-[${z.s(8)}px]`}>
      <div className={`flex items-center justify-center rounded-full w-[${z.s(22)}px] h-[${z.s(22)}px] ${t.primary}`}>
        <span className={`text-[${z.s(13)}px] font-bold`}>{String(n)}</span>
      </div>
      <span className={`flex-1 text-[${z.s(15)}px] leading-snug`}>{text}</span>
    </div>
  )
  const canOpen = typeof frameos.dispatch === 'function'
  // The buttons end the page: a row along its bottom edge, whose ends keep
  // clear of the glass's rounded corners.
  const ends = v.round ? 0 : Math.max(0, Math.ceil(v.corners * 0.6) - z.s(24))
  const words = (
    <div className={`flex flex-col gap-[${z.s(10)}px] min-w-0 ${wide ? 'flex-1' : ''}`}>
      <div className={`flex items-center gap-[${z.s(8)}px] ${v.refused ? t.bad : ''}`}>
        <Icon name={v.refused ? 'alert' : 'key'} size={z.s(24)} />
        <span className={`text-[${z.s(v.round ? 19 : 24)}px] font-bold leading-tight`}>{v.refused ? 'YNAB did not accept the token' : 'Show your YNAB plan here'}</span>
      </div>
      {v.round ? (
        <span className={`text-[${z.s(14)}px] ${t.muted}`}>Make a personal access token in YNAB and paste it into this scene's setting “YNAB access token”.</span>
      ) : (
        <div className={`flex flex-col gap-[${z.s(8)}px]`}>
          {step(1, 'Scan the code, or open app.ynab.com/settings/developer and sign in.')}
          {step(2, 'Under Personal Access Tokens, choose New Token.')}
          {step(3, 'Paste the token into this scene\'s setting “YNAB access token”: in the Settings of the frame\'s scene in FrameOS, or on the frame in the scene\'s settings.')}
        </div>
      )}
      {v.round ? null : <span className={`text-[${z.s(13)}px] ${t.muted}`}>The frame only reads: it never changes anything in YNAB.</span>}
      <div className={`flex gap-[${z.s(8)}px]${ends ? ` px-[${ends}px]` : ''}`}>
        {canOpen ? (
          <div onClick={() => frameos.dispatch('sceneSettings')} className={`flex items-center gap-[${z.s(6)}px] rounded-full px-[${z.s(16)}px] py-[${z.s(8)}px] ${t.primary}`}>
            <Icon name="settings" size={z.s(16)} />
            <span className={`text-[${z.s(14)}px] font-semibold`}>Settings</span>
          </div>
        ) : null}
        {v.refused ? (
          <div onClick={() => ask('retry')} className={`flex items-center gap-[${z.s(6)}px] rounded-full px-[${z.s(16)}px] py-[${z.s(8)}px] ${t.button}`}>
            <Icon name="refresh" size={z.s(16)} />
            <span className={`text-[${z.s(14)}px] font-semibold`}>Try again</span>
          </div>
        ) : null}
      </div>
    </div>
  )
  const ui = (
    <div className={`flex ${wide ? 'flex-row' : 'flex-col'} items-center justify-center w-[${w}px] h-[${h}px] gap-[${z.s(22)}px] p-[${v.round ? 0 : z.s(24)}px] ${v.round ? '' : t.page}`}>
      <QrCode t={t} text={TOKEN_PAGE} most={qrMost} scale={v.scale} />
      {words}
    </div>
  )
  return frameOf(v, ui)
}

function Trouble(v: Base & { text: string }) {
  const { t, z } = v
  const { w, h } = roomOf(v)
  const icon = /requests an hour/.test(v.text) ? 'clock' : /no plans/.test(v.text) ? 'plans' : /reach|online|in time|network/.test(v.text) ? 'offline' : 'alert'
  const ui = (
    <div className={`flex flex-col items-center justify-center w-[${w}px] h-[${h}px] gap-[${z.s(14)}px] p-[${v.round ? 0 : z.s(24)}px] ${v.round ? '' : t.page}`}>
      <Icon name={icon} size={z.s(44)} />
      <span className={`text-[${z.s(18)}px] text-center`}>{v.text}</span>
      <div onClick={() => ask('refresh')} className={`flex items-center gap-[${z.s(8)}px] rounded-full px-[${z.s(20)}px] py-[${z.s(10)}px] ${t.primary}`}>
        <Icon name="refresh" size={z.s(18)} />
        <span className={`text-[${z.s(16)}px] font-semibold`}>Try again</span>
      </div>
    </div>
  )
  return frameOf(v, ui)
}
