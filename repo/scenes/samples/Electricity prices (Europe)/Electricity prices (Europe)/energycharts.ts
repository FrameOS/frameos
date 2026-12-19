// Reading Energy-Charts (energy-charts.info, Fraunhofer ISE): the day-ahead
// prices of a bidding zone, the power a country makes by source, and its
// renewable share with a traffic light. Open data: no account and no key.
//
// What is asked, and how often (Energy-Charts allows a network 2 requests a
// minute on each endpoint, 20 on /signal, and answers 429 with Retry-After
// past that; the frame stays far under it):
//
// - /price: today and tomorrow in one request. Prices are set once a day, so
//   a day read is never read again: after midnight the frame already holds
//   the new day (it was "tomorrow"). Tomorrow's come in the early afternoon;
//   from 12:45 the frame asks every 20 minutes until they are in.
// - /public_power: the last 24 hours, every 15 minutes, only while the Grid
//   view shows (its numbers come in 15-minute steps, an hour or two late).
// - /signal: the renewable share of the day and its forecast, with the
//   traffic light, every 30 minutes while the Grid view shows.
//
// What is read is kept small on the frame's disk (the scene's private
// fields): the prices as two lists of numbers, the power by group of sources
// in whole MW. Nothing goes through a FrameOS server.

export const API = 'https://api.energy-charts.info'

// Every request waits this long for an answer.
const TIMEOUT_MS = 20000

// ---------------------------------------------------------------- zones

// The bidding zones Energy-Charts has day-ahead prices for, with the country
// whose power mix goes with each (Energy-Charts' country codes).
// [code, name, country]
export const ZONES: [string, string, string][] = [
  ['DE-LU', 'Germany and Luxembourg', 'de'],
  ['AT', 'Austria', 'at'],
  ['BE', 'Belgium', 'be'],
  ['BG', 'Bulgaria', 'bg'],
  ['HR', 'Croatia', 'hr'],
  ['CZ', 'Czechia', 'cz'],
  ['DK1', 'Denmark West', 'dk'],
  ['DK2', 'Denmark East', 'dk'],
  ['EE', 'Estonia', 'ee'],
  ['FI', 'Finland', 'fi'],
  ['FR', 'France', 'fr'],
  ['GR', 'Greece', 'gr'],
  ['HU', 'Hungary', 'hu'],
  ['IT-North', 'Italy North', 'it'],
  ['IT-Centre-North', 'Italy Centre-North', 'it'],
  ['IT-Centre-South', 'Italy Centre-South', 'it'],
  ['IT-South', 'Italy South', 'it'],
  ['IT-Calabria', 'Italy Calabria', 'it'],
  ['IT-Sicily', 'Italy Sicily', 'it'],
  ['IT-Sardinia', 'Italy Sardinia', 'it'],
  ['LV', 'Latvia', 'lv'],
  ['LT', 'Lithuania', 'lt'],
  ['ME', 'Montenegro', 'me'],
  ['NL', 'Netherlands', 'nl'],
  ['NO1', 'Norway East (Oslo)', 'no'],
  ['NO2', 'Norway South (Kristiansand)', 'no'],
  ['NO3', 'Norway Central (Trondheim)', 'no'],
  ['NO4', 'Norway North (Tromsø)', 'no'],
  ['NO5', 'Norway West (Bergen)', 'no'],
  ['PL', 'Poland', 'pl'],
  ['PT', 'Portugal', 'pt'],
  ['RO', 'Romania', 'ro'],
  ['RS', 'Serbia', 'rs'],
  ['SK', 'Slovakia', 'sk'],
  ['SI', 'Slovenia', 'si'],
  ['ES', 'Spain', 'es'],
  ['SE1', 'Sweden North (Luleå)', 'se'],
  ['SE2', 'Sweden Central (Sundsvall)', 'se'],
  ['SE3', 'Sweden South-Central (Stockholm)', 'se'],
  ['SE4', 'Sweden South (Malmö)', 'se'],
  ['CH', 'Switzerland', 'ch'],
]

// The countries (and the two groups) Energy-Charts has the power mix of.
export const COUNTRIES: Record<string, string> = {
  all: 'Europe', eu: 'the European Union', at: 'Austria', ba: 'Bosnia and Herzegovina', be: 'Belgium', bg: 'Bulgaria',
  hr: 'Croatia', cy: 'Cyprus', cz: 'Czechia', dk: 'Denmark', ee: 'Estonia', fi: 'Finland', fr: 'France',
  ge: 'Georgia', de: 'Germany', gr: 'Greece', hu: 'Hungary', ie: 'Ireland', it: 'Italy', xk: 'Kosovo',
  lv: 'Latvia', lt: 'Lithuania', lu: 'Luxembourg', md: 'Moldova', me: 'Montenegro', nl: 'the Netherlands',
  mk: 'North Macedonia', no: 'Norway', pl: 'Poland', pt: 'Portugal', ro: 'Romania', rs: 'Serbia', sk: 'Slovakia',
  si: 'Slovenia', es: 'Spain', se: 'Sweden', ch: 'Switzerland', ua: 'Ukraine', uk: 'the United Kingdom',
}

export function zoneOf(code: string) {
  const found = ZONES.find((zone) => zone[0] === code)
  return found ? { code: found[0], name: found[1], country: found[2] } : { code, name: code, country: '' }
}

// ---------------------------------------------------------------- what is kept

// The prices of a zone: slot starts in unix seconds (`s`) and EUR/MWh (`p`),
// read at `at`. `cc` says the zone's prices are CC BY 4.0 from SMARD.de (the
// others are for private use only, as Energy-Charts states).
export type Prices = { z: string; at: number; s: number[]; p: (number | null)[]; cc: boolean }

// The power made in a country over the last 24 hours, in whole MW per group
// of sources (GROUPS), the load, and the renewable share of the load (%).
export type Mix = { c: string; at: number; s: number[]; g: Record<string, (number | null)[]>; load: (number | null)[]; ren: (number | null)[] }

// The renewable share of the load (%) from today to the end of the forecast,
// with the traffic light (-1 congestion, 0 red, 1 yellow, 2 green).
export type Signal = { c: string; at: number; s: number[]; share: (number | null)[]; light: (number | null)[]; sub: boolean }

// A source of power as the frame groups them. Their order is the order they
// are stacked in, from the bottom: the steady ones under the ones that move.
export const GROUPS = ['nuclear', 'lignite', 'coal', 'gas', 'oil', 'other', 'bio', 'hydro', 'storage', 'windOff', 'windOn', 'solar', 'imports']
export const RENEWABLE = ['bio', 'hydro', 'windOff', 'windOn', 'solar']

// The group of one of Energy-Charts' production types, by its name (names
// vary a little between countries), or '' for what is no source of power: the
// load, the shares, what storage takes in.
export function groupOf(name: string) {
  const n = name.toLowerCase()
  if (/share|load|consumption/.test(n)) return ''
  if (n.indexOf('cross border') >= 0) return 'imports'
  if (n.indexOf('solar') >= 0) return 'solar'
  if (n.indexOf('offshore') >= 0) return 'windOff'
  if (n.indexOf('wind') >= 0) return 'windOn'
  if (/pumped storage|battery/.test(n)) return 'storage'
  if (n.indexOf('hydro') >= 0) return 'hydro'
  if (n.indexOf('biomass') >= 0) return 'bio'
  if (n.indexOf('nuclear') >= 0) return 'nuclear'
  if (/lignite|brown coal|peat|shale/.test(n)) return 'lignite'
  if (n.indexOf('gas') >= 0) return 'gas'
  if (n.indexOf('coal') >= 0) return 'coal'
  if (n.indexOf('oil') >= 0) return 'oil'
  return 'other'
}

// ---------------------------------------------------------------- requests

// A problem: `text` says it whole, `short` fits a chip; `wait` is when to ask
// again (a 429's Retry-After), `none` that Energy-Charts has nothing there.
export type Problem = { text: string; short: string; wait?: number; none?: boolean }
export type Answer<T> = { data?: T; problem?: Problem }

const LAN_OFF = 'Local network access is off for this frame'

function ask(path: string, now: number): { status: number; data?: any; problem?: Problem } {
  const reply = frameos.httpRequest(`${API}${path}`, { headers: { Accept: 'application/json' }, timeoutMs: TIMEOUT_MS })
  if (!reply || !reply.status) {
    const error = String((reply && reply.error) || 'no answer')
    if (error.indexOf(LAN_OFF) === 0)
      return { status: 0, problem: { text: 'This frame may not reach addresses on its own network, and Energy-Charts answered from one. Turn on Local network access in the frame\'s settings, or check the network.', short: 'Local network access is off' } }
    // The runtime's "HTTP request failed: <origin> (why)" said plainly, the
    // why kept; any other error as it came.
    const failed = /^HTTP request failed: \S+(?: \((.*)\))?/i.exec(error)
    const said = failed ? `${failed[1] ? ` (${failed[1]})` : ''}. Check the frame's network.` : `: ${error.replace(/\.$/, '')}.`
    return { status: 0, problem: { text: `Could not reach Energy-Charts${said}`, short: 'No connection' } }
  }
  if (reply.status === 429) {
    const after = Math.max(60, Number((reply.headers || {})['retry-after']) || 300)
    return {
      status: 429,
      problem: {
        text: `Energy-Charts asks this network to wait ${Math.ceil(after / 60)} min before it asks again (too many requests).`,
        short: 'Asked to wait',
        wait: now + after * 1000,
      },
    }
  }
  let data: any = null
  try {
    data = reply.body ? JSON.parse(reply.body) : null
  } catch (e) {
    data = null
  }
  if (reply.status === 404) return { status: 404, problem: { text: 'Energy-Charts has no data for that yet.', short: 'Nothing yet', none: true } }
  if (reply.status !== 200 || !data || typeof data !== 'object') {
    const detail = data && typeof data === 'object' && data.detail ? `: ${String(Array.isArray(data.detail) ? data.detail[0]?.msg || '' : data.detail).slice(0, 80)}` : ''
    return { status: reply.status, problem: { text: `Energy-Charts answered HTTP ${reply.status}${detail}.`, short: `HTTP ${reply.status}` } }
  }
  return { status: 200, data }
}

const num = (value: any) => (typeof value === 'number' && Number.isFinite(value) ? value : null)
const round1 = (value: number | null) => (value === null ? null : Math.round(value * 10) / 10)

// The day-ahead prices of `zone` from `from` (ms, a local midnight) for two
// days: today and, once it is out, tomorrow.
export function readPrices(zone: string, from: number, to: number, now: number): Answer<Prices> {
  const got = ask(`/price?bzn=${encodeURIComponent(zone)}&start=${Math.floor(from / 1000)}&end=${Math.floor(to / 1000) - 1}`, now)
  if (!got.data) return { problem: got.problem }
  const starts = Array.isArray(got.data.unix_seconds) ? got.data.unix_seconds : []
  const prices = Array.isArray(got.data.price) ? got.data.price : []
  const s: number[] = []
  const p: (number | null)[] = []
  for (let i = 0; i < starts.length; i++) {
    const at = num(starts[i])
    if (at === null) continue
    s.push(at)
    p.push(num(prices[i]))
  }
  if (!s.length) return { problem: { text: 'Energy-Charts has no prices for that yet.', short: 'Nothing yet', none: true } }
  const license = String(got.data.license_info || '')
  return { data: { z: zone, at: now, s, p, cc: /CC BY/i.test(license) } }
}

// The power a country made by source over the 24 hours before `now`.
export function readMix(country: string, now: number): Answer<Mix> {
  const end = Math.floor(now / 1000)
  const got = ask(`/public_power?country=${encodeURIComponent(country)}&start=${end - 24 * 3600}&end=${end}`, now)
  if (!got.data) return { problem: got.problem }
  const starts: number[] = Array.isArray(got.data.unix_seconds) ? got.data.unix_seconds : []
  const types: any[] = Array.isArray(got.data.production_types) ? got.data.production_types : []
  const g: Record<string, (number | null)[]> = {}
  let load: (number | null)[] = []
  let ren: (number | null)[] = []
  for (const type of types) {
    const name = String(type?.name || '')
    const data: any[] = Array.isArray(type?.data) ? type.data : []
    if (name === 'Load') load = data.map((v) => (num(v) === null ? null : Math.round(v)))
    else if (name === 'Renewable share of load') ren = data.map((v) => round1(num(v)))
    const group = groupOf(name)
    if (!group) continue
    const into = g[group] || (g[group] = starts.map(() => null))
    for (let i = 0; i < starts.length; i++) {
      let v = num(data[i])
      // What a country sells abroad is no source of its own power.
      if (v !== null && group === 'imports') v = Math.max(0, v)
      if (v !== null) into[i] = Math.round((into[i] || 0) + Math.max(0, v))
    }
  }
  // Its newest numbers come an hour or two late: the slots with none yet go.
  let last = starts.length - 1
  const filled = (i: number) => Object.keys(g).some((key) => g[key][i] !== null && key !== 'imports')
  while (last >= 0 && !filled(last)) last--
  if (last < 0) return { problem: { text: 'Energy-Charts has no power numbers for that country yet.', short: 'Nothing yet', none: true } }
  const n = last + 1
  for (const key of Object.keys(g)) g[key] = g[key].slice(0, n)
  return { data: { c: country, at: now, s: starts.slice(0, n), g, load: load.slice(0, n), ren: ren.slice(0, n) } }
}

// The renewable share and the traffic light, today and as far as forecast.
export function readSignal(country: string, now: number): Answer<Signal> {
  const got = ask(`/signal?country=${encodeURIComponent(country)}`, now)
  if (!got.data) return { problem: got.problem }
  const starts: any[] = Array.isArray(got.data.unix_seconds) ? got.data.unix_seconds : []
  if (!starts.length) return { problem: { text: 'Energy-Charts has no traffic light for that country.', short: 'No traffic light', none: true } }
  const share: any[] = Array.isArray(got.data.share) ? got.data.share : []
  const light: any[] = Array.isArray(got.data.signal) ? got.data.signal : []
  return {
    data: {
      c: country,
      at: now,
      s: starts.map((v) => Number(v)),
      share: starts.map((_, i) => round1(num(share[i]))),
      light: starts.map((_, i) => num(light[i])),
      sub: got.data.substitute === true,
    },
  }
}
