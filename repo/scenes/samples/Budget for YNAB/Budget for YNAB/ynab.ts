// Talking to YNAB: the access token, the hourly request budget, and the few
// reads the scene makes.
//
// YNAB's API (api.ynab.com/v1) takes a personal access token, made by the
// account's owner at app.ynab.com/settings/developer, as a bearer token. It
// does not run out; the owner can revoke it there. The token is the scene's
// secret field and goes nowhere but to api.ynab.com.
//
// Since 2026 YNAB calls a budget a "plan" (its API moved from /budgets to
// /plans, and the old paths still answer). The scene says "plan" too.
//
// One token may make 200 requests in any hour (a rolling window). The scene
// writes down when it made each one, asks YNAB only for what changed since
// its last read where YNAB offers that (`last_knowledge_of_server`), and
// keeps what it read on the frame's disk.
//
// Amounts are milliunits: 1000 is one dollar, one euro. A plan says how its
// currency is written (`currency_format`), and `money` writes it so.

export const API = 'https://api.ynab.com/v1'
export const TOKEN_PAGE = 'https://app.ynab.com/settings/developer'
export const HOURLY = 200
const HOUR = 3600 * 1000

// ---------------------------------------------------------------- what is kept

// What a render wrote: frameos.setState shows in app.state by the next
// render, so within one the newest value is read from here.
let wrote: Record<string, any> = {}
export function beginRender() {
  wrote = {}
}
export function kept<T>(app, key: string): T {
  let value = key in wrote ? wrote[key] : app.state[key]
  if (typeof value === 'string') {
    try {
      value = value ? JSON.parse(value) : null
    } catch (e) {
      value = null
    }
  }
  return (value && typeof value === 'object' ? value : {}) as T
}
export function keep(key: string, value: any) {
  wrote[key] = value
  frameos.setState(key, value)
}
export function textOf(app, key: string): string {
  const value = key in wrote ? wrote[key] : app.state[key]
  return typeof value === 'string' ? value.trim() : ''
}

// ---------------------------------------------------------------- the budget

// The frame's own requests in the last hour (times in seconds), what YNAB
// last said was used (`x-rate-limit: 36/200`, when it says so), and `block`:
// no request before then (ms), after a 429.
export type Budget = { log?: number[]; used?: number; usedAt?: number; block?: number }

const inHour = (log: number[] | undefined, now: number) => (log || []).filter((at) => at * 1000 > now - HOUR)

// How many of the hour's 200 are used: the frame's own count, or YNAB's when
// it said more lately (another app on the same token).
export function usedOf(budget: Budget, now: number) {
  const own = inHour(budget.log, now).length
  const said = budget.usedAt && now - budget.usedAt < 10 * 60 * 1000 ? budget.used || 0 : 0
  const since = (budget.log || []).filter((at) => budget.usedAt && at * 1000 > budget.usedAt).length
  return Math.max(own, said + since)
}

// When a request may go again after YNAB said "too many". The hour rolls:
// when the frame made most of them, a few minutes after its oldest request
// of the hour is an hour old. When it did not (another app on the same
// token), ten minutes, and the frame asks again then.
export function freeAt(budget: Budget, now: number) {
  const log = inHour(budget.log, now)
  if (log.length < HOURLY / 2) return now + 10 * 60 * 1000
  return Math.max(now + 5 * 60 * 1000, Math.min(log[0] * 1000 + HOUR + 30 * 1000, now + HOUR))
}

// ---------------------------------------------------------------- requests

export type Reply = { status: number; data?: any; error?: string; name?: string; detail?: string }
export type Api = { token: string; now: number; budget: Budget; refused?: boolean; asked: number }

export function call(api: Api, path: string): Reply {
  if (api.budget.block && api.now < api.budget.block) return { status: 429, name: 'too_many_requests' }
  api.asked++
  api.budget = { ...api.budget, log: [...inHour(api.budget.log, api.now), Math.round(api.now / 1000)] }
  const raw = frameos.httpRequest(`${API}${path}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${api.token}`, Accept: 'application/json' },
    timeoutMs: 20000,
  })
  if (!raw || !raw.status) return { status: 0, error: String((raw && raw.error) || 'no answer') }
  let body: any = null
  try {
    body = raw.body ? JSON.parse(raw.body) : null
  } catch (e) {
    body = null
  }
  const reply: Reply = { status: raw.status, data: body && body.data, name: body?.error?.name, detail: body?.error?.detail }
  const said = /^\s*(\d+)\s*\/\s*(\d+)/.exec(String((raw.headers || {})['x-rate-limit'] || ''))
  if (said) api.budget = { ...api.budget, used: Number(said[1]), usedAt: api.now }
  if (reply.status === 401) api.refused = true
  if (reply.status === 429) api.budget = { ...api.budget, block: freeAt(api.budget, api.now) }
  return reply
}

export function problemOf(reply: Reply): string {
  if (!reply.status) {
    if (/^Local network access is off/.test(reply.error || '')) {
      return 'This frame may not reach the network YNAB is on. Turn on Local network access in the frame\'s settings.'
    }
    return /timed? ?out/i.test(reply.error || '') ? 'YNAB did not answer in time.' : 'Could not reach YNAB. Is the frame online?'
  }
  if (reply.status === 401) return 'YNAB did not accept the access token.'
  if (reply.status === 403 && reply.name === 'subscription_lapsed') return 'The YNAB subscription of this account has lapsed: YNAB shares nothing until it is renewed.'
  if (reply.status === 403 && reply.name === 'trial_expired') return 'The YNAB trial of this account has ended: YNAB shares nothing until it is subscribed.'
  if (reply.status === 403 && reply.name === 'email_unconfirmed') return 'YNAB waits for the account\'s email address to be confirmed.'
  if (reply.status === 404) return 'YNAB does not know that plan any more.'
  if (reply.status === 429) return 'YNAB\'s 200 requests an hour are used up.'
  if (reply.status >= 500) return `YNAB is not answering at the moment (HTTP ${reply.status}).`
  const why = String(reply.detail || reply.name || '').slice(0, 80)
  return `YNAB answered HTTP ${reply.status}${why ? `: ${why}` : ''}.`
}

// ---------------------------------------------------------------- money

// How a plan writes its currency: the symbol, before or after, decimals and
// separators (YNAB's currency_format, kept short).
export type Cf = { s: string; first: boolean; d: number; ds: string; gs: string; show: boolean }
export const DOLLARS: Cf = { s: '$', first: true, d: 2, ds: '.', gs: ',', show: true }

export function cfOf(format: any): Cf {
  if (!format || typeof format !== 'object') return DOLLARS
  return {
    s: String(format.currency_symbol ?? '$'),
    first: format.symbol_first !== false,
    d: Number.isFinite(Number(format.decimal_digits)) ? Number(format.decimal_digits) : 2,
    ds: String(format.decimal_separator ?? '.'),
    gs: String(format.group_separator ?? ','),
    show: format.display_symbol !== false,
  }
}

// Milliunits as the plan writes money: "-$1,234.56", "1.234,56 €". `round`
// leaves out the cents of an amount of a thousand or more, where room is
// short.
export function money(milli: number, cf: Cf, options: { plus?: boolean; round?: boolean } = {}) {
  const units = Math.abs(Math.round(milli)) / 1000
  const digits = options.round && units >= 1000 ? 0 : Math.max(0, Math.min(3, cf.d))
  const [whole, part] = units.toFixed(digits).split('.')
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, cf.gs)
  const number = part ? `${grouped}${cf.ds}${part}` : grouped
  const symbol = cf.show ? cf.s : ''
  const body = !symbol ? number : cf.first ? `${symbol}${number}` : `${number} ${symbol}`
  const zero = Number(number.replace(/\D/g, '')) === 0
  const sign = milli < 0 && !zero ? '-' : options.plus && milli > 0 && !zero ? '+' : ''
  return `${sign}${body}`
}

// ---------------------------------------------------------------- plans

// `h12`: the plan writes dates the US way, so its times are on a 12-hour clock.
export type Plan = { id: string; n: string; cf: Cf; h12: boolean; mod: number; first: string; last: string; acc: string[] }

// Every plan of the account, with its currency and the months it has, and
// the ids of a few of its accounts (to tell which one is "last used").
export function readPlans(api: Api): { plans?: Plan[]; reply?: Reply } {
  const reply = call(api, '/plans?include_accounts=true')
  if (reply.status === 404) return { plans: [] }
  if (reply.status !== 200 || !reply.data) return { reply }
  const list: any[] = Array.isArray(reply.data.plans) ? reply.data.plans : []
  return {
    plans: list.map((plan) => ({
      id: String(plan.id),
      n: String(plan.name || 'Plan'),
      cf: cfOf(plan.currency_format),
      h12: /^MM/.test(String(plan.date_format?.format || '')),
      mod: Date.parse(String(plan.last_modified_on || '')) || 0,
      first: String(plan.first_month || ''),
      last: String(plan.last_month || ''),
      acc: (Array.isArray(plan.accounts) ? plan.accounts : []).slice(0, 4).map((account) => String(account.id)),
    })),
  }
}

// Which plan YNAB calls "last used": its accounts, matched to a plan's.
export function lastUsedOf(api: Api, plans: Plan[]): { id?: string; accounts?: any; reply?: Reply } {
  const reply = call(api, '/plans/last-used/accounts')
  if (reply.status !== 200 || !reply.data) return { reply }
  const ids: string[] = (reply.data.accounts || []).map((account) => String(account.id))
  const plan = plans.find((each) => each.acc.some((id) => ids.includes(id)))
  return { id: plan?.id, accounts: plan ? reply.data : undefined }
}

// ---------------------------------------------------------------- what a plan holds

// A category as the scene keeps it: its group, name, and the month's
// assigned (`b`), activity (`a`) and available (`v`) in milliunits; its
// target, if it has one: type, amount, % funded, what is still needed this
// month (`u`) and in all (`l`), the date it is due, and whether it is
// snoozed. `h`: hidden in YNAB.
export type Cat = {
  g: string
  n: string
  b: number
  a: number
  v: number
  h?: boolean
  gt?: string
  t?: number
  p?: number
  u?: number
  l?: number
  d?: string
  z?: boolean
}
export type Group = { id: string; n: string; h?: boolean; cats: string[] }
export type MonthSum = { i: number; b: number; a: number; r: number; age: number | null }
export type Account = { id: string; n: string; type: string; on: boolean; v: number; u: number; err?: boolean; closed?: boolean }

// The plan as kept on the frame's disk. `k` is YNAB's server_knowledge per
// list, for the next read to ask only what changed; `at` when each was read.
export type Book = {
  plan?: string
  groups?: Group[]
  cats?: Record<string, Cat>
  months?: Record<string, MonthSum>
  accounts?: Account[]
  k?: { c?: number; m?: number; a?: number }
  at?: { c?: number; full?: number; m?: number; a?: number }
}

const amount = (value: any) => (typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : 0)
const maybe = (value: any) => (typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : undefined)

export function catOf(cat: any, groupId: string): Cat {
  const out: Cat = { g: String(cat.category_group_id || groupId), n: String(cat.name || ''), b: amount(cat.budgeted), a: amount(cat.activity), v: amount(cat.balance) }
  if (cat.hidden) out.h = true
  if (cat.goal_type) {
    out.gt = String(cat.goal_type)
    out.t = maybe(cat.goal_target)
    out.p = maybe(cat.goal_percentage_complete)
    out.u = maybe(cat.goal_under_funded)
    out.l = maybe(cat.goal_overall_left)
    if (cat.goal_target_date || cat.goal_target_month) out.d = String(cat.goal_target_date || cat.goal_target_month)
    if (cat.goal_snoozed_at) out.z = true
  }
  return out
}

// The category groups and their categories, with the current month's
// amounts (YNAB's current month is the month in UTC). A full read (`k` 0)
// sets the order; a read since `k` brings only what changed, merged in.
export function readCategories(api: Api, plan: string, book: Book, full: boolean): { book?: Book; reply?: Reply } {
  const since = !full && book.k?.c ? `?last_knowledge_of_server=${book.k.c}` : ''
  const reply = call(api, `/plans/${plan}/categories${since}`)
  if (reply.status !== 200 || !reply.data) return { reply }
  const groups: Group[] = since ? (book.groups || []).map((group) => ({ ...group, cats: [...group.cats] })) : []
  const cats: Record<string, Cat> = since ? { ...(book.cats || {}) } : {}
  for (const group of Array.isArray(reply.data.category_groups) ? reply.data.category_groups : []) {
    const id = String(group.id)
    let at = groups.findIndex((each) => each.id === id)
    if (group.deleted || group.internal) {
      if (at >= 0) {
        for (const cat of groups[at].cats) delete cats[cat]
        groups.splice(at, 1)
      }
      continue
    }
    if (at < 0) {
      groups.push({ id, n: '', cats: [] })
      at = groups.length - 1
    }
    groups[at] = { ...groups[at], n: String(group.name || ''), h: group.hidden ? true : undefined }
    for (const cat of Array.isArray(group.categories) ? group.categories : []) {
      const catId = String(cat.id)
      const was = cats[catId]
      if (was && was.g !== String(cat.category_group_id || id)) {
        const old = groups.find((each) => each.id === was.g)
        if (old) old.cats = old.cats.filter((each) => each !== catId)
      }
      if (cat.deleted || cat.internal) {
        delete cats[catId]
        groups[at].cats = groups[at].cats.filter((each) => each !== catId)
        continue
      }
      cats[catId] = catOf(cat, id)
      const home = groups.find((each) => each.id === cats[catId].g) || groups[at]
      if (!home.cats.includes(catId)) home.cats.push(catId)
    }
  }
  const knowledge = Number(reply.data.server_knowledge) || 0
  return {
    book: {
      ...book,
      groups,
      cats,
      k: { ...(book.k || {}), c: knowledge },
      at: { ...(book.at || {}), c: api.now, full: since ? book.at?.full : api.now },
    },
  }
}

export const sumOf = (month: any): MonthSum => ({
  i: amount(month.income),
  b: amount(month.budgeted),
  a: amount(month.activity),
  r: amount(month.to_be_budgeted),
  age: typeof month.age_of_money === 'number' ? month.age_of_money : null,
})

// A month's key, "2026-12-01", and the months either side of it.
export const monthKey = (year: number, month: number) => {
  const d = new Date(Date.UTC(year, month, 1))
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-01`
}
export const monthShift = (key: string, by: number) => monthKey(Number(key.slice(0, 4)), Number(key.slice(5, 7)) - 1 + by)

// Every month's Ready to Assign, Age of Money, income, assigned and
// activity, as one list, since `k`; only the two years around now are kept.
export function readMonths(api: Api, plan: string, book: Book, around: string): { book?: Book; reply?: Reply } {
  const since = book.k?.m ? `?last_knowledge_of_server=${book.k.m}` : ''
  const reply = call(api, `/plans/${plan}/months${since}`)
  if (reply.status !== 200 || !reply.data) return { reply }
  const lo = monthShift(around, -13)
  const hi = monthShift(around, 13)
  const months: Record<string, MonthSum> = {}
  for (const key of Object.keys(book.months || {})) if (key >= lo && key <= hi) months[key] = book.months![key]
  for (const month of Array.isArray(reply.data.months) ? reply.data.months : []) {
    const key = String(month.month || '').slice(0, 10)
    if (month.deleted) delete months[key]
    else if (key >= lo && key <= hi) months[key] = sumOf(month)
  }
  return {
    book: { ...book, months, k: { ...(book.k || {}), m: Number(reply.data.server_knowledge) || 0 }, at: { ...(book.at || {}), m: api.now } },
  }
}

// A month other than the current one, whole: its summary and every
// category's amounts that month (YNAB has no "since" for this one).
export type Other = { m: string; at: number; sum: MonthSum; cats: Record<string, Cat> }
export function readMonth(api: Api, plan: string, month: string): { other?: Other; reply?: Reply } {
  const reply = call(api, `/plans/${plan}/months/${month}`)
  if (reply.status !== 200 || !reply.data?.month) return { reply }
  const data = reply.data.month
  const cats: Record<string, Cat> = {}
  for (const cat of Array.isArray(data.categories) ? data.categories : []) {
    if (!cat.deleted && !cat.internal) cats[String(cat.id)] = catOf(cat, '')
  }
  return { other: { m: month, at: api.now, sum: sumOf(data), cats } }
}

export function accountOf(account: any): Account {
  return {
    id: String(account.id),
    n: String(account.name || 'Account'),
    type: String(account.type || ''),
    on: account.on_budget !== false,
    v: amount(account.balance),
    u: amount(account.uncleared_balance),
    err: account.direct_import_in_error ? true : undefined,
    closed: account.closed ? true : undefined,
  }
}

// The accounts and their balances, since `k`.
export function mergeAccounts(book: Book, data: any, now: number): Book {
  const list: Account[] = [...(book.accounts || [])]
  for (const account of Array.isArray(data?.accounts) ? data.accounts : []) {
    const at = list.findIndex((each) => each.id === String(account.id))
    if (account.deleted) {
      if (at >= 0) list.splice(at, 1)
    } else if (at >= 0) list[at] = accountOf(account)
    else list.push(accountOf(account))
  }
  return { ...book, accounts: list, k: { ...(book.k || {}), a: Number(data?.server_knowledge) || 0 }, at: { ...(book.at || {}), a: now } }
}
export function readAccounts(api: Api, plan: string, book: Book): { book?: Book; reply?: Reply } {
  const since = book.k?.a ? `?last_knowledge_of_server=${book.k.a}` : ''
  const reply = call(api, `/plans/${plan}/accounts${since}`)
  if (reply.status !== 200 || !reply.data) return { reply }
  return { book: mergeAccounts(book, reply.data, api.now) }
}

// ---------------------------------------------------------------- transactions

// One of a category's transactions: its date, payee, memo, account,
// amount, and whether it is cleared (`c`) and approved (`ok`).
export type Tx = { id: string; d: string; p: string; m?: string; acc?: string; v: number; c?: boolean; ok?: boolean; flag?: string }
// A category's transactions in one month, newest first, at most `MOST`.
export type Txs = { cat: string; m: string; at: number; k?: number; list: Tx[] }
export const MOST = 30

const lastDay = (month: string) => {
  const d = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0))
  return `${month.slice(0, 8)}${String(d.getUTCDate()).padStart(2, '0')}`
}

// The month's transactions of one category (a split's part in it as its
// own line). The current month is read since `k` the second time.
export function readTransactions(api: Api, plan: string, cat: string, month: string, before: Txs | null, current: boolean): { txs?: Txs; reply?: Reply } {
  const same = !!before && before.cat === cat && before.m === month
  const delta = current && same && before!.k ? `&last_knowledge_of_server=${before!.k}` : ''
  const until = current ? '' : `&until_date=${lastDay(month)}`
  const reply = call(api, `/plans/${plan}/categories/${cat}/transactions?since_date=${month}${until}${delta}`)
  if (reply.status !== 200 || !reply.data) return { reply }
  const list: Tx[] = delta ? [...before!.list] : []
  for (const tx of Array.isArray(reply.data.transactions) ? reply.data.transactions : []) {
    const id = String(tx.id)
    const at = list.findIndex((each) => each.id === id)
    if (tx.deleted) {
      if (at >= 0) list.splice(at, 1)
      continue
    }
    const item: Tx = {
      id,
      d: String(tx.date || '').slice(0, 10),
      p: String(tx.payee_name || (tx.transfer_account_id ? 'Transfer' : '') || 'No payee'),
      v: amount(tx.amount),
    }
    if (tx.memo) item.m = String(tx.memo).slice(0, 80)
    if (tx.account_name) item.acc = String(tx.account_name)
    if (tx.cleared && tx.cleared !== 'uncleared') item.c = true
    if (tx.approved !== false) item.ok = true
    if (tx.flag_color) item.flag = String(tx.flag_color)
    if (at >= 0) list[at] = item
    else list.push(item)
  }
  list.sort((a, b) => (a.d === b.d ? 0 : a.d < b.d ? 1 : -1))
  const knowledge = Number(reply.data.server_knowledge)
  return { txs: { cat, m: month, at: api.now, k: Number.isFinite(knowledge) && knowledge > 0 ? knowledge : undefined, list: list.slice(0, MOST) } }
}
