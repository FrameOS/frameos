import { get, onEvent, readGap, stateOf } from './app'
import { DOLLARS, cfOf, freeAt, money, problemOf, usedOf } from './ynab'

// The answers are shaped as YNAB's API gives them (api.ynab.com, its OpenAPI
// spec 1.95.0: /plans, categories, months, accounts and a category's
// transactions, each with server_knowledge where the API offers "since").
const NOW = Date.UTC(2026, 11, 19, 14, 20, 0)
const MIN = 60 * 1000
function at<T>(when: number, run: () => T): T {
  const real = Date.now
  Date.now = () => when
  try {
    return run()
  } finally {
    Date.now = real
  }
}

// Every text in a drawn tree, joined (function components run as JSX is made).
function textOf(node: any): string {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  if (typeof node.type === 'function') return textOf(node.type(node.props || {}))
  return textOf(node.props?.children)
}
// The innermost element with an onClick whose text has `text`: a tap on it.
function find(node: any, text: string): any {
  if (node === null || node === undefined || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const each of node) {
      const hit = find(each, text)
      if (hit) return hit
    }
    return null
  }
  if (typeof node.type === 'function') return find(node.type(node.props || {}), text)
  const inner = find(node.props?.children, text)
  if (inner) return inner
  return node.props?.onClick && textOf(node).includes(text) ? node : null
}
const tap = (tree: any, text: string, when = NOW) => {
  const hit = find(tree, text)
  if (!hit) throw new Error(`nothing to tap with "${text}"`)
  at(when, () => hit.props.onClick())
}

const PLAN = 'plan-home'
const USD = { iso_code: 'USD', example_format: '123,456.78', decimal_digits: 2, decimal_separator: '.', symbol_first: true, group_separator: ',', currency_symbol: '$', display_symbol: true }
const EUR = { iso_code: 'EUR', example_format: '123.456,78', decimal_digits: 2, decimal_separator: ',', symbol_first: false, group_separator: '.', currency_symbol: '€', display_symbol: true }
const plan = (id: string, name: string, extra: any = {}) => ({
  id, name, last_modified_on: '2026-12-18T09:00:00Z', first_month: '2025-01-01', last_month: '2027-01-01',
  date_format: { format: 'MM/DD/YYYY' }, currency_format: USD, accounts: [{ id: `${id}-acc` }], ...extra,
})
const cat = (id: string, group: string, name: string, b: number, a: number, v: number, extra: any = {}) => ({
  id, category_group_id: group, name, hidden: false, budgeted: b, activity: a, balance: v, goal_type: null, deleted: false, ...extra,
})
const GROUPS = [
  { id: 'g-int', name: 'Internal Master Category', hidden: false, internal: true, deleted: false, categories: [cat('c-rta', 'g-int', 'Inflow: Ready to Assign', 0, 6240000, 0, { internal: true })] },
  {
    id: 'g-bills', name: 'Bills', hidden: false, deleted: false,
    categories: [
      cat('c-rent', 'g-bills', 'Rent', 1850000, -1850000, 0, { goal_type: 'NEED', goal_target: 1850000, goal_under_funded: 0, goal_percentage_complete: 100 }),
      cat('c-phone', 'g-bills', 'Phone', 40000, -52180, -12180),
      cat('c-old', 'g-bills', 'Old gym', 0, 0, 0, { hidden: true }),
    ],
  },
  {
    id: 'g-every', name: 'Everyday', hidden: false, deleted: false,
    categories: [
      cat('c-groc', 'g-every', '🛒 Groceries', 650000, -512370, 137630),
      cat('c-car', 'g-every', 'Transportation', 140000, -88100, 51900, { goal_type: 'NEED', goal_target: 200000, goal_under_funded: 60000, goal_percentage_complete: 70 }),
    ],
  },
]
const MONTHS = [
  { month: '2026-11-01', income: 6240000, budgeted: 2680000, activity: -2500000, to_be_budgeted: 0, age_of_money: 40, deleted: false },
  { month: '2026-12-01', income: 6240000, budgeted: 2680000, activity: -2502650, to_be_budgeted: 312450, age_of_money: 41, deleted: false },
]
const ACCOUNTS = [
  { id: 'a-check', name: 'Checking', type: 'checking', on_budget: true, closed: false, balance: 4212880, uncleared_balance: 0, deleted: false },
  { id: 'a-visa', name: 'Visa', type: 'creditCard', on_budget: true, closed: false, balance: -412300, uncleared_balance: 0, direct_import_in_error: true, deleted: false },
  { id: 'a-house', name: 'Mortgage', type: 'mortgage', on_budget: false, closed: false, balance: -214880000, uncleared_balance: 0, deleted: false },
  { id: 'a-old', name: 'Old checking', type: 'checking', on_budget: true, closed: true, balance: 0, uncleared_balance: 0, deleted: false },
]
const TXS = [
  { id: 't1', date: '2026-12-16', amount: -72850, memo: 'Split with Sam', cleared: 'cleared', approved: true, account_name: 'Visa', payee_name: 'Green Grocer', deleted: false, type: 'transaction' },
  { id: 't2', date: '2026-12-18', amount: -44830, memo: null, cleared: 'uncleared', approved: false, account_name: 'Visa', payee_name: 'Corner Market', deleted: false, type: 'transaction' },
]

type Answers = Record<string, (url: string) => any>
// A YNAB that answers as asked, saying how many requests the hour has used.
function ynab(answers: Answers = {}, plans = [plan(PLAN, 'Our Home')]) {
  let n = 0
  const api = (data: any) => mock.response(200, { data }, { headers: { 'x-rate-limit': `${++n}/200` } })
  return mock.httpRequest((url: string) => {
    for (const key of Object.keys(answers)) if (url.includes(key)) return answers[key](url)
    const path = url.replace('https://api.ynab.com/v1', '').replace(/\?.*$/, '')
    if (path === '/plans') return api({ plans, default_plan: null })
    if (path === '/plans/last-used/accounts') return api({ accounts: [{ id: `${plans[plans.length - 1].id}-acc`, name: 'Checking', type: 'checking', on_budget: true, balance: 1000 }], server_knowledge: 7 })
    if (/\/categories$/.test(path)) return api({ category_groups: GROUPS, server_knowledge: 100 })
    if (/\/months$/.test(path)) return api({ months: MONTHS, server_knowledge: 100 })
    if (/\/months\/2026-11-01$/.test(path)) return api({ month: { ...MONTHS[0], categories: [cat('c-phone', 'g-bills', 'Phone', 40000, -30000, 10000)] } })
    if (/\/accounts$/.test(path)) return api({ accounts: ACCOUNTS, server_knowledge: 100 })
    if (/\/transactions$/.test(path)) return api({ transactions: TXS, server_knowledge: 100 })
    return mock.response(404, { error: { id: '404.2', name: 'resource_not_found', detail: 'Resource not found' } })
  })
}
const urls = (http: any) => http.calls.map(([url]: any) => url.replace('https://api.ynab.com/v1', ''))
const TOKEN = 'pat-0123456789abcdef'
const render = (app: any, when = NOW, context: any = {}) => at(when, () => get(app, makeContext(context)))

describe('setting up', () => {
  it('asks for a token, with a QR code to the page that makes one, and reads nothing', () => {
    const http = ynab()
    const app = makeApp({ state: {} })
    const tree = render(app)
    expect(http.calls.length).toBe(0)
    expect(textOf(tree)).toContain('YNAB access token')
    expect(textOf(tree)).toContain('app.ynab.com/settings/developer')
  })

  it('forgets what was read when the token is emptied', () => {
    ynab()
    const app = makeApp({ state: { token: TOKEN } })
    render(app)
    expect(app.state.book.cats['c-groc'].n).toBe('🛒 Groceries')
    app.state.token = ''
    render(app, NOW + MIN)
    expect(app.state.book).toBe('')
    expect(app.state.plans).toBe('')
  })
})

describe('reading the plan', () => {
  it('reads the plans, the categories and the months, and draws the month', () => {
    const http = ynab()
    const app = makeApp({ state: { token: TOKEN } })
    const tree = render(app)
    expect(urls(http)).toEqual(['/plans?include_accounts=true', `/plans/${PLAN}/categories`, `/plans/${PLAN}/months`])
    expect(http.calls[0][1].headers.Authorization).toBe(`Bearer ${TOKEN}`)
    const text = textOf(tree)
    expect(text).toContain('$312.45')
    expect(text).toContain('41 days')
    expect(text).toContain('Bills')
    expect(text).toContain('Everyday')
    // YNAB's own group and a hidden category are not shown.
    expect(text.includes('Internal Master Category')).toBe(false)
    expect(app.state.book.groups.map((g) => g.id)).toEqual(['g-bills', 'g-every'])
    expect(app.state.book.k).toEqual({ c: 100, m: 100 })
    expect(app.nextSleep).toBe(900)
  })

  it('asks nothing again before the read interval, then only what changed since', () => {
    let changed = false
    const http = ynab({
      'categories?last_knowledge_of_server=100': () =>
        mock.json({
          data: {
            category_groups: [{ id: 'g-bills', name: 'Bills', hidden: false, deleted: false, categories: [cat('c-phone', 'g-bills', 'Phone', 60000, -52180, 7820), { ...cat('c-rent', 'g-bills', 'Rent', 0, 0, 0), deleted: true }] }],
            server_knowledge: 104,
          },
        }),
      'months?last_knowledge_of_server=100': () => {
        changed = true
        return mock.json({ data: { months: [], server_knowledge: 104 } })
      },
    })
    const app = makeApp({ state: { token: TOKEN } })
    render(app)
    render(app, NOW + 5 * MIN)
    expect(http.calls.length).toBe(3)
    render(app, NOW + 16 * MIN)
    expect(urls(http).slice(3)).toEqual([`/plans/${PLAN}/categories?last_knowledge_of_server=100`, `/plans/${PLAN}/months?last_knowledge_of_server=100`])
    expect(changed).toBe(true)
    expect(app.state.book.cats['c-phone'].v).toBe(7820)
    expect(app.state.book.cats['c-rent']).toBe(undefined)
    expect(app.state.book.groups[0].cats).toEqual(['c-phone', 'c-old'])
    expect(app.state.book.k.c).toBe(104)
    // Once a day the categories are read whole, for YNAB's order.
    render(app, NOW + 25 * 60 * MIN)
    expect(urls(http)).toContain(`/plans/${PLAN}/categories`)
  })

  it('shows the plan YNAB used last when there are several and none is named', () => {
    const http = ynab({}, [plan('p1', 'Our Home'), plan('p2', 'Studio', { currency_format: EUR })])
    const app = makeApp({ state: { token: TOKEN } })
    const tree = render(app)
    expect(urls(http).slice(0, 3)).toEqual(['/plans?include_accounts=true', '/plans/last-used/accounts', '/plans/p2/categories'])
    expect(textOf(tree)).toContain('312,45 €')
    expect(textOf(tree)).toContain('Studio')
  })

  it('shows a plan by its name in any case, and says when no plan has the name', () => {
    const plans = [plan('p1', 'Our Home'), plan('p2', 'Studio')]
    let http = ynab({}, plans)
    let tree = render(makeApp({ state: { token: TOKEN, plan: 'our home' } }))
    expect(urls(http)).toEqual(['/plans?include_accounts=true', '/plans/p1/categories', '/plans/p1/months'])
    http = ynab({}, plans)
    tree = render(makeApp({ state: { token: TOKEN, plan: 'Holiday fund' } }))
    expect(textOf(tree)).toContain('No plan called “Holiday fund” in YNAB')
  })

  it('reads a month gone by whole, once, when the month goes back', () => {
    const http = ynab()
    const app = makeApp({ state: { token: TOKEN } })
    render(app)
    expect(onEvent(app, makeContext({ event: 'keyDown', payload: { key: 'ArrowLeft' } }))).toBe(true)
    const tree = render(app, NOW + MIN)
    expect(urls(http)[3]).toBe(`/plans/${PLAN}/months/2026-11-01`)
    expect(textOf(tree)).toContain('November 2026')
    expect(textOf(tree)).toContain('$10.00')
    render(app, NOW + 20 * MIN)
    expect(urls(http).filter((url) => url.includes('/months/2026-11-01')).length).toBe(1)
  })
})

describe('the views', () => {
  it('opens a group, a category and its transactions, and goes back up', () => {
    const http = ynab()
    const app = makeApp({ state: { token: TOKEN } })
    tap(render(app), 'Everyday')
    let tree = render(app, NOW + MIN)
    expect(textOf(tree)).toContain('$60.00 more needed this month')
    tap(tree, '🛒 Groceries', NOW + MIN)
    tree = render(app, NOW + 2 * MIN)
    expect(urls(http)[3]).toBe(`/plans/${PLAN}/categories/c-groc/transactions?since_date=2026-12-01`)
    const text = textOf(tree)
    expect(text).toContain('Corner Market')
    expect(text).toContain('-$72.85')
    expect(text).toContain('Split with Sam')
    expect(text.indexOf('Corner Market') < text.indexOf('Green Grocer')).toBe(true)
    expect(onEvent(app, makeContext({ event: 'back' }))).toBe(true)
    expect(textOf(render(app, NOW + 3 * MIN))).toContain('Transportation')
    expect(onEvent(app, makeContext({ event: 'button', payload: { role: 'back', action: 'press' } }))).toBe(true)
    expect(textOf(render(app, NOW + 4 * MIN))).toContain('Ready to Assign')
    // On the month, Back is the frame's.
    expect(onEvent(app, makeContext({ event: 'back' }))).toBe(false)
    // Next and previous stay the keys' walk.
    expect(onEvent(app, makeContext({ event: 'button', payload: { role: 'next', action: 'press' } }))).toBe(false)
  })

  it('reads a past month\'s transactions up to its last day', () => {
    const http = ynab()
    const app = makeApp({ state: { token: TOKEN, view: 'group', group: 'phone', month: 'previous' } })
    render(app)
    expect(urls(http)).toContain(`/plans/${PLAN}/categories/c-phone/transactions?since_date=2026-11-01&until_date=2026-11-30`)
  })

  it('shows the accounts, on budget and tracking, closed ones left out', () => {
    const http = ynab()
    const app = makeApp({ state: { token: TOKEN, view: 'accounts' } })
    const text = textOf(render(app))
    expect(urls(http)).toContain(`/plans/${PLAN}/accounts`)
    expect(text).toContain('Budget accounts')
    expect(text).toContain('Tracking accounts')
    expect(text).toContain('-$214,880.00')
    expect(text).toContain('needs attention')
    expect(text.includes('Old checking')).toBe(false)
    render(app, NOW + 16 * MIN)
    expect(urls(http)).toContain(`/plans/${PLAN}/accounts?last_knowledge_of_server=100`)
  })

  it('hides every amount when amounts are off', () => {
    ynab()
    const app = makeApp({ state: { token: TOKEN, amounts: false } })
    const text = textOf(render(app))
    expect(text.includes('$')).toBe(false)
    expect(text).toContain('Money to assign')
    expect(text).toContain('% spent')
    tap(render(app, NOW + MIN), 'Bills')
    const group = textOf(render(app, NOW + 2 * MIN))
    expect(group.includes('$')).toBe(false)
    expect(group).toContain('Overspent')
  })
})

describe('without touch or keys', () => {
  it('shows what the settings pick, and a pick on the frame until the settings change', () => {
    ynab()
    const app = makeApp({ state: { token: TOKEN, view: 'group', group: 'Bills' } })
    const tree = render(app)
    expect(textOf(tree)).toContain('Phone')
    tap(tree, 'Phone')
    expect(textOf(render(app, NOW + MIN))).toContain('Transactions in Dec')
    // The same settings deployed again do not undo the pick...
    expect(textOf(render(app, NOW + 2 * MIN))).toContain('Transactions in Dec')
    // ...new ones do.
    app.state.view = 'accounts'
    expect(textOf(render(app, NOW + 3 * MIN))).toContain('Tracking accounts')
  })

  it('says when a group or category named in the settings is not in the plan', () => {
    ynab()
    const text = textOf(render(makeApp({ state: { token: TOKEN, view: 'group', group: 'Pets' } })))
    expect(text).toContain('No group or category called “Pets”')
    expect(text).toContain('Ready to Assign')
  })

  it('walks through the month, each group and the accounts', () => {
    ynab()
    const app = makeApp({ state: { token: TOKEN, cycle: 1 } })
    expect(textOf(render(app))).toContain('Ready to Assign')
    expect(app.nextSleep).toBe(60)
    expect(textOf(render(app, NOW + 61 * 1000))).toContain('Target $1,850 funded')
    expect(app.state.turn.i).toBe(1)
    render(app, NOW + 122 * 1000)
    render(app, NOW + 183 * 1000)
    expect(app.state.turn.i).toBe(3)
    expect(textOf(render(app, NOW + 183 * 1000))).toContain('Budget accounts')
  })
})

describe('when YNAB says no', () => {
  it('shows the token was refused, and does not send it again until it changes', () => {
    const http = ynab({ '/plans': () => mock.response(401, { error: { id: '401', name: 'unauthorized', detail: 'Unauthorized' } }) })
    const app = makeApp({ state: { token: TOKEN } })
    expect(textOf(render(app))).toContain('YNAB did not accept the token')
    render(app, NOW + 30 * MIN)
    expect(http.calls.length).toBe(1)
    app.state.token = 'pat-new-token-000'
    render(app, NOW + 31 * MIN)
    expect(http.calls.length).toBe(2)
  })

  it('stops at the hour\'s limit and says when it reads again', () => {
    const http = ynab({ '/plans': () => mock.response(429, { error: { id: '429', name: 'too_many_requests', detail: 'Too many requests' } }) })
    const app = makeApp({ state: { token: TOKEN } })
    const text = textOf(render(app))
    expect(text).toContain('requests an hour are used up: the frame reads again at')
    expect(app.state.budget.block).toBe(NOW + 10 * MIN)
    render(app, NOW + 5 * MIN)
    expect(http.calls.length).toBe(1)
    render(app, NOW + 11 * MIN)
    expect(http.calls.length).toBe(2)
  })

  it('says so when the subscription has lapsed, or the account has no plans', () => {
    ynab({ '/plans': () => mock.response(403, { error: { id: '403.1', name: 'subscription_lapsed', detail: 'Subscription lapsed' } }) })
    expect(textOf(render(makeApp({ state: { token: TOKEN } })))).toContain('subscription of this account has lapsed')
    ynab({}, [])
    expect(textOf(render(makeApp({ state: { token: TOKEN } })))).toContain('no plans yet')
    ynab({ '/plans': () => mock.response(404, { error: { id: '404.1', name: 'not_found', detail: 'Not found' } }) })
    expect(textOf(render(makeApp({ state: { token: TOKEN } })))).toContain('no plans yet')
  })

  it('says what to switch on when the local network is off for the frame', () => {
    expect(problemOf({ status: 0, error: 'Local network access is off for this frame: api.ynab.com' })).toContain('Turn on Local network access')
    expect(problemOf({ status: 0, error: 'connect failed' })).toContain('Could not reach YNAB')
  })

  it('counts the hour\'s requests, its own and what YNAB says, and reads less as they run out', () => {
    const budget = { log: [NOW / 1000 - 4000, NOW / 1000 - 60, NOW / 1000 - 30], used: 150, usedAt: NOW - 45 * 1000 }
    expect(usedOf(budget, NOW)).toBe(151)
    expect(readGap(900 * 1000, 20)).toBe(900 * 1000)
    expect(readGap(900 * 1000, 170)).toBe(30 * MIN)
    const busy = { log: Array.from({ length: 150 }, (_, i) => NOW / 1000 - 3000 + i) }
    expect(freeAt(busy, NOW)).toBe(NOW + 10 * MIN + 30 * 1000)
    expect(freeAt({ log: [NOW / 1000] }, NOW)).toBe(NOW + 10 * MIN)
  })
})

describe('money', () => {
  it('writes milliunits the way the plan writes its currency', () => {
    expect(money(1234560, DOLLARS)).toBe('$1,234.56')
    expect(money(-12180, DOLLARS)).toBe('-$12.18')
    expect(money(-4, DOLLARS)).toBe('$0.00')
    expect(money(72850, DOLLARS, { plus: true })).toBe('+$72.85')
    expect(money(1850000, DOLLARS, { round: true })).toBe('$1,850')
    expect(money(-106550, cfOf(EUR))).toBe('-106,55 €')
    expect(money(1234567, cfOf({ ...USD, decimal_digits: 3, currency_symbol: 'JD', symbol_first: false }))).toBe('1,234.567 JD')
    expect(money(5000, cfOf({ ...USD, display_symbol: false }))).toBe('5.00')
  })

  it('tells how a category stands as YNAB colors it', () => {
    const base = { g: 'g', n: 'x', b: 0, a: 0, v: 0 }
    expect(stateOf({ ...base, v: -1 })).toBe('over')
    expect(stateOf({ ...base, v: 5, gt: 'NEED', u: 10 })).toBe('under')
    expect(stateOf({ ...base, v: 5, gt: 'NEED', u: 10, z: true })).toBe('avail')
    expect(stateOf({ ...base, v: 5, gt: 'NEED', u: 0 })).toBe('funded')
    expect(stateOf({ ...base, v: 0, gt: 'NEED', u: 0 })).toBe('zero')
    expect(stateOf({ ...base, v: 5 })).toBe('avail')
  })
})
