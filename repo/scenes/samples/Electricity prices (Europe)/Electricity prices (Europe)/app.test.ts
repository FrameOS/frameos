import { get, onEvent, pricesDue } from './app'
import { groupOf, zoneOf } from './energycharts'
import { barsOf, bestWindows, dayStart, levelOf, parseTime, priceText, shownPrice, startingNow } from './prices'

// The answers are shaped as api.energy-charts.info gives them (checked with
// curl on 2026-12-19): /price as unix_seconds + price in EUR/MWh a quarter
// hour, /public_power as unix_seconds + production_types, /signal as
// unix_seconds + share + signal. The days are the test's own time zone's.
const DAY = new Date(2026, 11, 19).getTime()
const H = 3600000
const realNow = Date.now
afterEach(() => {
  Date.now = realNow
})
const setClock = (ms: number) => {
  Date.now = () => ms
}

// A day of quarter-hour prices: dear at 18:00, cheapest around 13:00, below
// zero tomorrow at noon.
const priceAt = (unix: number) => {
  const d = new Date(unix * 1000)
  const hour = d.getHours() + d.getMinutes() / 60
  const tomorrow = unix * 1000 >= DAY + 86400000
  return Math.round((90 + 80 * Math.exp(-((hour - 18) ** 2) / 4) - (tomorrow ? 130 : 70) * Math.exp(-((hour - 13) ** 2) / 3)) * 100) / 100
}
// One number of a URL's query (QuickJS has no URLSearchParams).
const param = (url: string, name: string) => Number((new RegExp(`[?&]${name}=([^&]*)`).exec(url) || [])[1])
// /price up to `until` (ms): what is published so far.
function priceReply(url: string, until: number, license = 'CC BY 4.0 (creativecommons.org/licenses/by/4.0) from Bundesnetzagentur | SMARD.de') {
  const start = param(url, 'start')
  const end = Math.min(param(url, 'end'), until / 1000 - 1)
  const unix: number[] = []
  for (let t = start; t <= end; t += 900) unix.push(t)
  if (!unix.length) return mock.response(404, '"no content available"')
  return mock.json({ license_info: license, unix_seconds: unix, price: unix.map(priceAt), unit: 'EUR / MWh', deprecated: false })
}
function powerReply(url: string) {
  const end = param(url, 'end')
  const unix: number[] = []
  for (let t = end - 86400; t <= end - 5400; t += 900) unix.push(t)
  const flat = (v: number) => unix.map(() => v)
  return mock.json({
    unix_seconds: unix,
    production_types: [
      { name: 'Cross border electricity trading', data: flat(-1500) },
      { name: 'Hydro pumped storage consumption', data: flat(-700) },
      { name: 'Fossil brown coal / lignite', data: flat(6000) },
      { name: 'Fossil coal-derived gas', data: flat(400) },
      { name: 'Fossil gas', data: flat(5600) },
      { name: 'Wind onshore', data: flat(20000) },
      { name: 'Wind offshore', data: flat(5000) },
      { name: 'Solar', data: flat(3000) },
      { name: 'Biomass', data: flat(4000) },
      { name: 'Load', data: flat(50000) },
      { name: 'Renewable share of load', data: flat(64.5) },
    ],
    deprecated: false,
  })
}
function signalReply(empty = false) {
  const unix: number[] = []
  if (!empty) for (let t = DAY / 1000; t < DAY / 1000 + 2 * 86400; t += 900) unix.push(t)
  return mock.json({ unix_seconds: unix, share: unix.map(() => 72.4), signal: unix.map(() => 2), substitute: false, deprecated: false })
}
// Energy-Charts as a whole, tomorrow's prices out from `published`.
function api(published = DAY + 2 * 86400000, signalEmpty = false) {
  return mock.httpRequest((url: string) => {
    if (url.indexOf('/price?') > 0) return priceReply(url, published)
    if (url.indexOf('/public_power?') > 0) return powerReply(url)
    if (url.indexOf('/signal?') > 0) return signalReply(signalEmpty)
    return mock.response(404, '{"detail":"Not Found"}')
  })
}

// The words a drawn tree shows, one string each.
function words(tree: any, into: string[] = []): string[] {
  if (tree === null || tree === undefined || typeof tree === 'boolean') return into
  if (typeof tree === 'string' || typeof tree === 'number') {
    into.push(String(tree))
    return into
  }
  if (Array.isArray(tree)) {
    for (const each of tree) words(each, into)
    return into
  }
  if (typeof tree.type === 'function') return words(tree.type(tree.props || {}), into)
  return words(tree.props && tree.props.children, into)
}
const shows = (tree: any) => words(tree).join(' | ')
const render = (app: any, extra: any = {}) => get(app, makeContext(extra))

describe('prices', () => {
  it('adds the add-on and VAT to the market price, in cents or as traded', () => {
    expect(shownPrice(100, { unit: 'ct', addOn: 0, vat: 0 })).toBeCloseTo(10, 6)
    expect(shownPrice(100, { unit: 'ct', addOn: 18, vat: 19 })).toBeCloseTo(33.32, 6)
    expect(shownPrice(-20, { unit: 'mwh', addOn: 0, vat: 0 })).toBeCloseTo(-20, 6)
    expect(priceText(-1.94, 'ct')).toBe('\u22121.9')
    expect(priceText(112.4, 'mwh')).toBe('112')
  })

  it('reads a time as written, and nothing else', () => {
    const now = DAY + 10 * H
    expect(parseTime('18:30', now)).toBe(DAY + 18.5 * H)
    expect(parseTime('tomorrow 07:00', now)).toBe(DAY + 31 * H)
    expect(parseTime('7 pm', now)).toBe(DAY + 19 * H)
    expect(parseTime('soon', now)).toBeNull()
  })

  it('makes hourly bars of quarter hours, ranked within each day', () => {
    const s: number[] = []
    for (let t = DAY / 1000; t < DAY / 1000 + 2 * 86400; t += 900) s.push(t)
    const prices = { z: 'DE-LU', at: DAY, s, p: s.map(priceAt), cc: true }
    const quarters = barsOf(prices, { unit: 'ct', addOn: 0, vat: 0 }, DAY, false)
    const hours = barsOf(prices, { unit: 'ct', addOn: 0, vat: 0 }, DAY, true)
    expect(quarters).toHaveLength(192)
    expect(hours).toHaveLength(48)
    expect(hours[18].of).toBe(24)
    expect(hours[18].rank).toBe(24)
    // Tomorrow noon is below zero: its word says so.
    const noon = hours[24 + 13]
    expect(noon.market).toBeLessThan(0)
    expect(levelOf(noon).word).toBe('Below zero')
  })

  it('finds the cheapest stretch from now, done by a time when asked', () => {
    const s: number[] = []
    for (let t = DAY / 1000; t < DAY / 1000 + 2 * 86400; t += 900) s.push(t)
    const prices = { z: 'DE-LU', at: DAY, s, p: s.map(priceAt), cc: true }
    const settings = { unit: 'ct', addOn: 0, vat: 0 }
    const now = DAY + 15 * H
    const best = bestWindows(prices, settings, now, 2, null, 4)
    // Tomorrow around 13:00 is cheapest (below zero).
    expect(best[0].t).toBeGreaterThan(DAY + 35 * H)
    expect(best[0].t).toBeLessThan(DAY + 38 * H)
    expect(best[0].end - best[0].t).toBe(2 * H)
    // Windows do not overlap.
    expect(best[1].t >= best[0].end || best[1].end <= best[0].t).toBe(true)
    // Done by 07:00 tomorrow: the night instead.
    const byMorning = bestWindows(prices, settings, now, 2, DAY + 31 * H, 4)
    expect(byMorning[0].end).toBeLessThanOrEqual(DAY + 31 * H)
    expect(startingNow(prices, settings, now, 2)).toBeGreaterThan(best[0].avg)
  })

  it('sorts the sources Energy-Charts names', () => {
    expect(groupOf('Fossil coal-derived gas')).toBe('gas')
    expect(groupOf('Fossil brown coal / lignite')).toBe('lignite')
    expect(groupOf('Cross border electricity trading')).toBe('imports')
    expect(groupOf('Hydro pumped storage consumption')).toBe('')
    expect(groupOf('Renewable share of load')).toBe('')
    expect(zoneOf('DK2').country).toBe('dk')
    expect(zoneOf('IT-Sicily').country).toBe('it')
  })
})

describe('reading Energy-Charts', () => {
  it('reads today and tomorrow once, then draws from what it kept', () => {
    setClock(DAY + 14 * H + 20 * 60000)
    const http = api()
    const app = makeApp({ state: { zone: 'DE-LU' } })
    const first = shows(render(app))
    expect(http.calls).toHaveLength(1)
    const url = String(http.calls[0][0])
    expect(url).toBe(`https://api.energy-charts.info/price?bzn=DE-LU&start=${DAY / 1000}&end=${DAY / 1000 + 2 * 86400 - 1}`)
    expect(first).toContain('Germany and Luxembourg')
    expect(first).toContain('Tomorrow')
    expect(first).toContain('Bundesnetzagentur')
    setClock(DAY + 15 * H)
    render(app)
    expect(http.calls).toHaveLength(1)
    // The next draw is due when the slot now ends.
    expect(app.nextSleep).toBeLessThanOrEqual(15 * 60 + 3)
  })

  it('asks for tomorrow again in the afternoon until it is in', () => {
    setClock(DAY + 13 * H)
    const http = api(DAY + 86400000)
    const app = makeApp({ state: { zone: 'AT' } })
    const drawn = shows(render(app))
    expect(drawn).toContain("Tomorrow's prices come in the early afternoon")
    setClock(DAY + 13 * H + 10 * 60000)
    render(app)
    expect(http.calls).toHaveLength(1)
    setClock(DAY + 13 * H + 21 * 60000)
    render(app)
    expect(http.calls).toHaveLength(2)
    const kept = typeof app.state.prices === 'string' ? JSON.parse(app.state.prices) : app.state.prices
    expect(pricesDue(kept, 'AT', DAY + 10 * H, false)).toBe(false)
    expect(pricesDue(kept, 'AT', DAY + 13 * H + 45 * 60000, false)).toBe(true)
    expect(pricesDue(kept, 'DE-LU', DAY + 10 * H, false)).toBe(true)
  })

  it('waits as long as a "too many requests" says', () => {
    setClock(DAY + 9 * H)
    const http = mock.httpRequest(() => mock.response(429, 'Too Many Requests', { headers: { 'retry-after': '120' } }))
    const app = makeApp({ state: {} })
    expect(shows(render(app))).toContain('wait 2 min')
    expect(app.nextSleep).toBe(121)
    setClock(DAY + 9 * H + 60000)
    render(app)
    expect(http.calls).toHaveLength(1)
    setClock(DAY + 9 * H + 125000)
    render(app)
    expect(http.calls).toHaveLength(2)
  })

  it('says when the network is down, and tries again on a press', () => {
    setClock(DAY + 9 * H)
    const http = mock.httpRequest(() => ({ status: 0, headers: {}, body: '', error: 'HTTP request failed: https://api.energy-charts.info (timed out)' }))
    const app = makeApp({ state: {} })
    const drawn = shows(render(app))
    expect(drawn).toContain("Could not reach Energy-Charts (timed out). Check the frame's network.")
    expect(drawn).toContain('Try again')
    setClock(DAY + 9 * H + 60000)
    render(app)
    expect(http.calls).toHaveLength(1)
    // The Action key on a page in trouble is Try again.
    expect(onEvent(app, makeContext({ event: 'button', payload: { role: 'primary', action: 'press' } }))).toBe(true)
    render(app)
    expect(http.calls).toHaveLength(2)
  })

  it('names the switch to turn on when the network is local', () => {
    setClock(DAY + 9 * H)
    mock.httpRequest(() => ({ status: 0, headers: {}, body: '', error: 'Local network access is off for this frame: 10.0.0.2' }))
    expect(shows(render(makeApp({ state: {} })))).toContain('Turn on Local network access')
  })

  it('says a zone has no prices, and reads again when the zone changes', () => {
    setClock(DAY + 9 * H)
    const http = mock.httpRequest(() => mock.response(404, '"no content available"'))
    const app = makeApp({ state: { zone: 'HR' } })
    expect(shows(render(app))).toContain('Energy-Charts has no prices for Croatia (HR) for today yet.')
    api()
    app.state = { ...app.state, zone: 'SI' }
    const drawn = shows(render(app))
    expect(drawn).toContain('Slovenia')
    expect(http.calls).toHaveLength(1)
  })

  it('reads the power mix and the traffic light only while Grid now shows', () => {
    setClock(DAY + 14 * H)
    const http = api()
    const app = makeApp({ state: { view: 'prices' } })
    render(app)
    expect(http.calls.map((call: any[]) => String(call[0]).split('?')[0].split('/').pop())).toEqual(['price'])
    app.state = { ...app.state, view: 'grid' }
    const drawn = shows(render(app))
    expect(http.calls.map((call: any[]) => String(call[0]).split('?')[0].split('/').pop())).toEqual(['price', 'public_power', 'signal'])
    expect(String(http.calls[1][0])).toContain('country=de')
    expect(drawn).toContain('Power in Germany')
    expect(drawn).toContain('Green: a high renewable share')
    // Imports are no source of their own when the country exports.
    expect(drawn).toContain('Wind onshore')
    setClock(DAY + 14 * H + 5 * 60000)
    render(app)
    expect(http.calls).toHaveLength(3)
  })

  it('says so where a country has no traffic light', () => {
    setClock(DAY + 14 * H)
    api(DAY + 2 * 86400000, true)
    const drawn = shows(render(makeApp({ state: { view: 'grid', zone: 'NL' } })))
    expect(drawn).toContain('Power in the Netherlands')
    expect(drawn).toContain('No traffic light for this country')
  })
})

describe('the keys, the knob and the settings', () => {
  it('moves along the slots with next and prev, and back lets go', () => {
    setClock(DAY + 14 * H + 20 * 60000)
    api()
    const app = makeApp({ state: {} })
    render(app)
    const press = (role: string) => onEvent(app, makeContext({ event: 'button', payload: { role, action: 'press' } }))
    expect(press('next')).toBe(true)
    expect(press('next')).toBe(true)
    expect(shows(render(app))).toContain('Today · 14:45–15:00')
    expect(onEvent(app, makeContext({ event: 'wheel', payload: { deltaY: -1 } }))).toBe(true)
    expect(shows(render(app))).toContain('Today · 14:30–14:45')
    expect(onEvent(app, makeContext({ event: 'back', payload: {} }))).toBe(true)
    expect(shows(render(app))).toContain('Now · 14:15–14:30')
    // Nothing picked and the view the settings name: back is the frame's.
    expect(onEvent(app, makeContext({ event: 'back', payload: {} }))).toBe(false)
  })

  it('switches the view with the Action key until the setting changes', () => {
    setClock(DAY + 14 * H)
    api()
    const app = makeApp({ state: { view: 'prices', hours: '3' } })
    render(app)
    onEvent(app, makeContext({ event: 'button', payload: { role: 'primary', action: 'press' } }))
    expect(shows(render(app))).toContain('Best time to run for 3 hours')
    // A long press is the frame's.
    expect(onEvent(app, makeContext({ event: 'button', payload: { role: 'primary', action: 'longPress' } }))).toBe(false)
    // Back goes to the view the settings name, then is the frame's.
    expect(onEvent(app, makeContext({ event: 'back', payload: {} }))).toBe(true)
    expect(shows(render(app))).toContain('Low')
    expect(onEvent(app, makeContext({ event: 'back', payload: {} }))).toBe(false)
    onEvent(app, makeContext({ event: 'keyDown', payload: { key: '2' } }))
    expect(shows(render(app))).toContain('Best time to run for 3 hours')
    app.state = { ...app.state, view: 'grid' }
    expect(shows(render(app))).toContain('Power in Germany')
  })

  it('points at the time the settings name, once', () => {
    setClock(DAY + 10 * H)
    api()
    const app = makeApp({ state: { view: 'grid', slot: 'tomorrow 07:00' } })
    const drawn = shows(render(app))
    expect(drawn).toContain('Tomorrow 07:00, as the settings asked.')
    expect(drawn).toContain('Tomorrow · 07:00–07:15')
    expect(app.state.slot).toBe('')
    const bad = makeApp({ state: { slot: 'soon' } })
    expect(shows(render(bad))).toContain('is no time the frame can read')
    expect(bad.state.slot).toBe('')
  })

  it('walks the views by itself when asked to cycle', () => {
    setClock(DAY + 10 * H)
    api()
    const app = makeApp({ state: { view: 'prices', cycle: 5 } })
    expect(shows(render(app))).toContain('ct/kWh')
    setClock(DAY + 10 * H + 5 * 60000 + 1000)
    expect(shows(render(app))).toContain('Best time to run for 2 hours')
    // A press waits a whole turn.
    setClock(DAY + 10 * H + 7 * 60000)
    onEvent(app, makeContext({ event: 'button', payload: { role: 'next', action: 'press' } }))
    setClock(DAY + 10 * H + 11 * 60000)
    expect(shows(render(app))).toContain('Best time to run for 2 hours')
  })

  it('shows the estimate with an add-on and VAT', () => {
    setClock(DAY + 14 * H)
    api()
    const drawn = shows(render(makeApp({ state: { addOn: 18, vat: 19 } })))
    expect(drawn).toContain('With your add-on and VAT')
  })
})

describe('panels', () => {
  it('draws a round panel, e-paper and a small one', () => {
    setClock(DAY + 14 * H)
    api()
    const round = makeApp({ state: {}, frame: { width: 466, height: 466 } })
    expect(shows(render(round, { round: true }))).toContain('ct/kWh')
    const paper = makeApp({ state: { view: 'grid' }, frame: { width: 800, height: 480, fast: false, paper: true, color: false } })
    expect(shows(render(paper))).toContain('Renewable share ahead (filled: high)')
    const small = makeApp({ state: { view: 'best' }, frame: { width: 400, height: 300 } })
    expect(shows(render(small))).toContain('Best time to run for 2 hours')
  })
})
