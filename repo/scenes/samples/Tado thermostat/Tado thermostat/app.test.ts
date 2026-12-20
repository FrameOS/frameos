import { get, onEvent, readGap, settled, stepped } from './app'
import { CLIENT_ID, quotaFrom, terminationOf } from './tado'
import { THEMES, themeName, themeOf, tint } from './ui'

// The answers are shaped as tado° gives them: the device code flow
// (support.tado.com, "How do I authenticate to access the REST API"), a V3+
// home on my.tado.com (zones, zone state, overlay) and a tado X home on
// hops.tado.com (rooms, manualControl, resumeSchedule).
const NOW = new Date(2026, 11, 19, 18, 0, 0).getTime()
// The test's clock, held for the whole test: a press between two at()
// calls is stamped on it too, never on today's clock.
let clockAt = NOW
const realNow = Date.now
beforeEach(() => {
  clockAt = NOW
  Date.now = () => clockAt
})
afterEach(() => {
  Date.now = realNow
})
function at<T>(when: number, run: () => T): T {
  clockAt = when
  return run()
}

// Every text in a drawn tree, joined (function components run as JSX is made).
function textOf(node: any): string {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  if (typeof node.type === 'function') return textOf(node.type(node.props || {}))
  return textOf(node.props?.children)
}
// Whether a drawn tree has an element of this type anywhere.
function hasTag(node: any, tag: string): boolean {
  if (node === null || node === undefined || typeof node !== 'object') return false
  if (Array.isArray(node)) return node.some((each) => hasTag(each, tag))
  if (typeof node.type === 'function') return hasTag(node.type(node.props || {}), tag)
  return node.type === tag || hasTag(node.props?.children, tag)
}
const form = (body: string) => {
  const out: Record<string, string> = {}
  for (const part of String(body || '').split('&')) {
    const [k, v] = part.split('=')
    out[decodeURIComponent(k)] = decodeURIComponent(v || '')
  }
  return out
}

const DEVICE = {
  device_code: 'XjE5S3d0dWJ3dWJLQTBE',
  expires_in: 300,
  interval: 5,
  user_code: '7BQ5ZQ',
  verification_uri: 'https://login.tado.com/oauth2/device',
  verification_uri_complete: 'https://login.tado.com/oauth2/device?user_code=7BQ5ZQ',
}
const TOKENS = { access_token: 'eyJ.access', expires_in: 599, refresh_token: 'refresh-1', scope: 'offline_access', token_type: 'Bearer', userId: 'u1' }
const LIMITS = { 'ratelimit-policy': '"perday";q=100;w=86400', ratelimit: '"perday";r=87' }
const ME = { id: 'u1', homes: [{ id: 1234, name: 'Rue du Pont' }] }
const HOME = { id: 1234, name: 'Rue du Pont', temperatureUnit: 'CELSIUS', generation: 'PRE_LINE_X' }
const ZONES = [
  { id: 1, name: 'Living room', type: 'HEATING', devices: [{ serialNo: 'VA1' }] },
  { id: 2, name: 'Bedroom', type: 'HEATING' },
  { id: 3, name: 'Hot Water', type: 'HOT_WATER' },
]
const zoneState = (extra: any = {}) => ({
  tadoMode: 'HOME',
  setting: { type: 'HEATING', power: 'ON', temperature: { celsius: 21.0, fahrenheit: 69.8 } },
  overlayType: null,
  overlay: null,
  openWindow: null,
  nextScheduleChange: { start: '2026-12-19T21:00:00Z', setting: { type: 'HEATING', power: 'ON', temperature: { celsius: 18.0 } } },
  link: { state: 'ONLINE' },
  activityDataPoints: { heatingPower: { type: 'PERCENTAGE', percentage: 35.0, timestamp: '2026-12-19T16:58:00Z' } },
  sensorDataPoints: {
    insideTemperature: { celsius: 20.4, fahrenheit: 68.72, timestamp: '2026-12-19T16:58:00Z', type: 'TEMPERATURE' },
    humidity: { type: 'PERCENTAGE', percentage: 48.2, timestamp: '2026-12-19T16:58:00Z' },
  },
  ...extra,
})

type Answers = Record<string, (url: string, options: any) => any>
// A tado° that answers as asked, with its budget headers on the API.
function tado(answers: Answers = {}) {
  const api = (body: any, status = 200) => mock.response(status, body, { headers: { ...LIMITS } })
  return mock.httpRequest((url: string, options: any) => {
    const method = options?.method || 'GET'
    for (const key of Object.keys(answers)) if (`${method} ${url}`.includes(key)) return answers[key](url, options)
    if (url.endsWith('/oauth2/device_authorize')) return mock.json(DEVICE)
    if (url.endsWith('/oauth2/token')) return mock.json(TOKENS)
    if (url.endsWith('/api/v2/me')) return api(ME)
    if (url.endsWith('/api/v2/homes/1234')) return api(HOME)
    if (url.endsWith('/api/v2/homes/1234/zones')) return api(ZONES)
    if (url.endsWith('/zones/1/state')) return api(zoneState())
    if (url.endsWith('/zoneStates')) return api({ zoneStates: { '1': zoneState(), '2': zoneState({ activityDataPoints: { heatingPower: { percentage: 0 } } }) } })
    if (method === 'PUT' && url.endsWith('/overlay')) return api({ type: 'MANUAL', setting: JSON.parse(options.body).setting, termination: { typeSkillBasedApp: 'NEXT_TIME_BLOCK', projectedExpiry: '2026-12-19T21:00:00Z' } })
    if (method === 'DELETE' && url.endsWith('/overlay')) return api('', 204)
    return mock.response(404, { errors: [{ code: 'notFound' }] })
  })
}
// Signed in: the refresh token in the secret field, the access token beside
// it in the private `auth`, tagged with the end of the token it came from.
const signedIn = (extra: any = {}) => ({
  signIn: 'refresh-1',
  auth: { access: 'eyJ.access', expires: NOW + 500 * 1000, of: 'refresh-1', at: 1 },
  ...extra,
})
const known = (extra: any = {}) =>
  signedIn({
    place: { id: '1234', name: 'Rue du Pont', x: false, unit: 'C', rooms: [{ id: '1', n: 'Living room' }, { id: '2', n: 'Bedroom' }], at: NOW - 1000 },
    ...extra,
  })
const urls = (http: any) => http.calls.map(([url, o]: any) => `${o?.method || 'GET'} ${url}`)
const button = (role: string, action = 'press') => makeContext({ event: 'button', payload: { label: 'KEY', role, action } })

describe('the sign-in', () => {
  it('asks tado° for a code and shows it with a QR code, then asks again every 5 seconds', () => {
    const http = tado()
    const app = makeApp({ state: {} })
    const tree = at(NOW, () => get(app, makeContext()))
    const [url, options] = http.calls[0]
    expect(url).toBe('https://login.tado.com/oauth2/device_authorize')
    expect(form(options.body)).toEqual({ client_id: CLIENT_ID, scope: 'offline_access' })
    expect(app.state.auth).toMatchObject({ device: DEVICE.device_code, code: '7BQ5ZQ', link: DEVICE.verification_uri_complete, every: 5 })
    expect(textOf(tree)).toContain('7BQ5ZQ')
    expect(app.nextSleep).toBe(5)
  })

  it('waits while the person has not allowed the frame, and goes on to the home once they have', () => {
    let allowed = false
    const http = tado({
      'POST https://login.tado.com/oauth2/token': (url, o) =>
        allowed ? mock.json(TOKENS) : mock.response(400, { error: 'authorization_pending', error_description: 'Authorization pending' }),
    })
    const app = makeApp({ state: { room: 'Living room' } })
    at(NOW, () => get(app, makeContext()))
    at(NOW + 6000, () => get(app, makeContext()))
    expect(app.state.auth.device).toBe(DEVICE.device_code)
    const poll = http.calls.find(([url]) => url.endsWith('/oauth2/token'))
    expect(form(poll[1].body)).toEqual({ client_id: CLIENT_ID, device_code: DEVICE.device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' })
    allowed = true
    const tree = at(NOW + 12000, () => get(app, makeContext()))
    // The refresh token goes into the secret field, the access token stays private.
    expect(app.state.signIn).toBe('refresh-1')
    expect(app.state.auth).toMatchObject({ access: 'eyJ.access', of: 'refresh-1' })
    expect(app.state.auth.refresh).toBe(undefined)
    expect(app.state.auth.device).toBe(undefined)
    expect(urls(http)).toContain('GET https://my.tado.com/api/v2/me')
    expect(textOf(tree)).toContain('Living room')
  })

  it('stops when the code runs out, and starts again on a press', () => {
    const http = tado({ 'oauth2/token': () => mock.response(400, { error: 'expired_token' }) })
    const app = makeApp({ state: {} })
    at(NOW, () => get(app, makeContext()))
    const tree = at(NOW + 6000, () => get(app, makeContext()))
    expect(app.state.auth.ended).toBe('expired')
    expect(textOf(tree)).toContain('ran out')
    at(NOW + 60000, () => get(app, makeContext()))
    expect(http.calls.filter(([url]) => url.endsWith('device_authorize')).length).toBe(1)
    expect(onEvent(app, button('primary'))).toBe(true)
    at(NOW + 61000, () => get(app, makeContext()))
    expect(http.calls.filter(([url]) => url.endsWith('device_authorize')).length).toBe(2)
  })

  it('renews the access token with the refresh token and keeps the new refresh token', () => {
    const http = tado({ 'oauth2/token': () => mock.json({ ...TOKENS, access_token: 'eyJ.new', refresh_token: 'refresh-2' }) })
    const app = makeApp({ state: known({ room: 'Living room', auth: { access: 'old', expires: NOW - 1000, of: 'refresh-1' } }) })
    at(NOW, () => get(app, makeContext()))
    const refresh = http.calls.find(([url]) => url.endsWith('/oauth2/token'))
    expect(form(refresh[1].body)).toEqual({ client_id: CLIENT_ID, grant_type: 'refresh_token', refresh_token: 'refresh-1' })
    // tado° hands out a new refresh token each time: the field follows it.
    expect(app.state.signIn).toBe('refresh-2')
    expect(app.state.auth).toMatchObject({ access: 'eyJ.new', of: 'refresh-2' })
    const read = http.calls.find(([url]) => url.endsWith('/zones/1/state'))
    expect(read[1].headers.Authorization).toBe('Bearer eyJ.new')
  })

  it('shows the sign-in again when tado° has ended it', () => {
    tado({ 'oauth2/token': () => mock.response(400, { error: 'invalid_grant' }) })
    const app = makeApp({ state: known({ room: 'Living room', signIn: 'gone', auth: { access: 'old', expires: NOW - 1000, of: 'gone' } }) })
    const tree = at(NOW, () => get(app, makeContext()))
    expect(app.state.auth).toEqual({ ended: 'signedOut', of: '' })
    expect(app.state.signIn).toBe('')
    expect(textOf(tree)).toContain('signed this frame out')
  })

  it('signs out when the sign-in field is emptied, and asks for a new code', () => {
    const http = tado()
    const app = makeApp({ state: known({ room: 'Living room', signIn: '' }) })
    const tree = at(NOW, () => get(app, makeContext()))
    expect(urls(http)).toEqual(['POST https://login.tado.com/oauth2/device_authorize'])
    expect(app.state.auth.access).toBe(undefined)
    expect(textOf(tree)).toContain('7BQ5ZQ')
  })

  it('signs in with a token pasted into the field, not the access token of the one before', () => {
    const http = tado({ 'oauth2/token': () => mock.json({ ...TOKENS, access_token: 'eyJ.pasted', refresh_token: 'pasted-2' }) })
    const app = makeApp({ state: known({ room: 'Living room', signIn: 'pasted-1' }) })
    at(NOW, () => get(app, makeContext()))
    const refresh = http.calls.find(([url]) => url.endsWith('/oauth2/token'))
    expect(form(refresh[1].body).refresh_token).toBe('pasted-1')
    expect(app.state.signIn).toBe('pasted-2')
    const read = http.calls.find(([url]) => url.endsWith('/zones/1/state'))
    expect(read[1].headers.Authorization).toBe('Bearer eyJ.pasted')
  })

  it('moves a sign-in kept the old way into the field', () => {
    const http = tado()
    const app = makeApp({ state: known({ room: 'Living room', signIn: '', auth: { access: 'eyJ.access', expires: NOW + 500000, refresh: 'old-way' } }) })
    at(NOW, () => get(app, makeContext()))
    expect(app.state.signIn).toBe('old-way')
    expect(app.state.auth).toMatchObject({ access: 'eyJ.access', of: 'old-way' })
    expect(app.state.auth.refresh).toBe(undefined)
    // Its access token still works, now and at the next render: no sign-in request.
    at(NOW + 60000, () => onEvent(app, button('primary')))
    at(NOW + 60000, () => get(app, makeContext()))
    expect(urls(http)).toEqual([
      'GET https://my.tado.com/api/v2/homes/1234/zones/1/state',
      'GET https://my.tado.com/api/v2/homes/1234/zones/1/state',
    ])
  })
})

describe('a room', () => {
  it('reads the home once and then only the room, and draws it', () => {
    const http = tado()
    const app = makeApp({ state: signedIn({ room: 'living ROOM' }) })
    const tree = at(NOW, () => get(app, makeContext()))
    expect(urls(http)).toEqual([
      'GET https://my.tado.com/api/v2/me',
      'GET https://my.tado.com/api/v2/homes/1234',
      'GET https://my.tado.com/api/v2/homes/1234/zones',
      'GET https://my.tado.com/api/v2/homes/1234/zones/1/state',
    ])
    expect(app.state.place).toMatchObject({ id: '1234', x: false, unit: 'C', rooms: [{ id: '1', n: 'Living room' }, { id: '2', n: 'Bedroom' }] })
    expect(app.state.last.rooms['1']).toMatchObject({ t: 20.4, h: 48.2, set: 21, heat: 35, manual: null, next: { set: 18 } })
    const text = textOf(tree)
    expect(text).toContain('Living room')
    expect(text).toContain('Heating to')
    expect(text).toContain('20.4°')
    expect(text).toContain('48%')
    // The next render a minute later reads nothing: tado°'s 100 a day.
    at(NOW + 60000, () => get(app, makeContext()))
    expect(http.calls.length).toBe(4)
  })

  it('paces its reads to the daily limit tado° states', () => {
    // Before tado° has said what the account may do: 100 a day.
    expect(Math.round(readGap(600000, {}) / 1000)).toBe(1016)
    expect(Math.round(readGap(600000, { q: 100, w: 86400, r: 80 }) / 1000)).toBe(1016)
    // With Auto-Assist the setting rules.
    expect(readGap(600000, { q: 20000, w: 86400, r: 19000 })).toBe(600000)
    expect(readGap(600000, { q: 100, w: 86400, r: 10 })).toBe(3600000)
    // 25 requests left (10 to spend) and 10 hours to go: one read an hour.
    expect(Math.round(readGap(600000, { q: 100, w: 86400, r: 25, t: 36000, at: NOW }, NOW) / 1000)).toBe(3600)
    // The same an hour later: 9 hours over 10.
    expect(Math.round(readGap(600000, { q: 100, w: 86400, r: 25, t: 36000, at: NOW }, NOW + 3600000) / 1000)).toBe(3240)
    expect(quotaFrom(LIMITS, {}, NOW)).toEqual({ q: 100, w: 86400, r: 87, t: undefined, at: NOW })
    expect(quotaFrom({ ratelimit: '"perday";r=0;t=3600' }, {}, NOW)).toMatchObject({ r: 0, t: 3600, block: NOW + 3600000 })
  })

  it('stops asking once the limit is reached, and says until when', () => {
    const http = tado({ 'zones/1/state': () => mock.response(429, { errors: [{ code: 'tooManyRequests' }] }, { headers: { ratelimit: '"perday";r=0;t=7200' } }) })
    const app = makeApp({ state: known({ room: 'Living room' }) })
    const tree = at(NOW, () => get(app, makeContext()))
    expect(app.state.quota).toMatchObject({ r: 0, block: NOW + 7200000 })
    expect(textOf(tree)).toContain('requests a day are used up')
    at(NOW + 3600000, () => get(app, makeContext()))
    expect(http.calls.length).toBe(1)
  })
})

describe('the knob', () => {
  const ready = (extra: any = {}) =>
    known({ room: 'Living room', last: { rooms: { '1': { t: 20.4, h: 48, set: 21, heat: 0, win: false, away: false, offline: false, manual: null, next: null, at: NOW } } }, ...extra })

  it('turns the temperature by a step a detent and sends it once the knob stops', () => {
    const http = tado()
    const app = makeApp({ state: ready() })
    at(NOW, () => get(app, makeContext()))
    expect(at(NOW + 100, () => onEvent(app, button('next')))).toBe(true)
    expect(at(NOW + 200, () => onEvent(app, button('next')))).toBe(true)
    expect(at(NOW + 300, () => onEvent(app, button('prev')))).toBe(true)
    const tree = at(NOW + 400, () => get(app, makeContext()))
    expect(textOf(tree)).toContain('21')
    expect(textOf(tree)).toContain('.5')
    expect(http.calls.length).toBe(0)
    expect(app.nextSleep).toBeGreaterThan(3)
    at(NOW + 4400, () => get(app, makeContext()))
    expect(urls(http)).toEqual(['PUT https://my.tado.com/api/v2/homes/1234/zones/1/overlay'])
    expect(JSON.parse(http.calls[0][1].body)).toEqual({
      setting: { type: 'HEATING', power: 'ON', temperature: { celsius: 21.5 } },
      termination: { typeSkillBasedApp: 'NEXT_TIME_BLOCK' },
    })
    expect(app.state.last.rooms['1']).toMatchObject({ set: 21.5, manual: { kind: 'NEXT_TIME_BLOCK' } })
  })

  it('sends at once on e-paper, where the frame gathers a turn into one render', () => {
    const http = tado()
    const app = makeApp({ state: ready({ lasts: '2h' }), frame: { fast: false } })
    at(NOW, () => get(app, makeContext()))
    onEvent(app, button('prev'))
    at(NOW + 1000, () => get(app, makeContext()))
    expect(JSON.parse(http.calls[0][1].body)).toEqual({
      setting: { type: 'HEATING', power: 'ON', temperature: { celsius: 20.5 } },
      termination: { typeSkillBasedApp: 'TIMER', durationInSeconds: 7200 },
    })
  })

  it('cancels a change on Back before it is sent', () => {
    const http = tado()
    const app = makeApp({ state: ready() })
    at(NOW, () => get(app, makeContext()))
    at(NOW + 100, () => onEvent(app, button('next')))
    expect(onEvent(app, makeContext({ event: 'back' }))).toBe(true)
    at(NOW + 5000, () => get(app, makeContext()))
    expect(http.calls.length).toBe(0)
  })

  it('keeps a change tado° did not take on the dial, and sends it again when asked', () => {
    let refuse = true
    const http = tado({
      'PUT https://my.tado.com': (url, o) =>
        refuse ? mock.response(400, { error: 'method_not_allowed' }) : mock.response(200, { type: 'MANUAL' }, { headers: LIMITS }),
    })
    const app = makeApp({ state: ready() })
    at(NOW, () => get(app, makeContext()))
    at(NOW + 100, () => onEvent(app, button('next')))
    const tree = at(NOW + 4200, () => get(app, makeContext()))
    expect(http.calls.length).toBe(1)
    expect(textOf(tree)).toContain('Not sent')
    expect(textOf(tree)).toContain('method_not_allowed')
    expect(textOf(tree)).toContain('21')
    expect(textOf(tree)).toContain('.5')
    // Not sent again by itself: each try is one of the day's requests.
    at(NOW + 60000, () => get(app, makeContext()))
    expect(http.calls.length).toBe(1)
    refuse = false
    expect(onEvent(app, button('primary'))).toBe(true)
    at(NOW + 61000, () => get(app, makeContext()))
    expect(http.calls.length).toBe(2)
    expect(app.state.last.rooms['1'].set).toBe(21.5)
  })

  it('waits for the finger to lift before sending a change dragged round the ring', () => {
    const http = tado()
    const app = makeApp({ state: ready() })
    at(NOW, () => get(app, makeContext()))
    frameos.remember('pending', { room: '1', set: 23, at: NOW })
    frameos.remember('dragging', NOW + 4000)
    at(NOW + 5000, () => get(app, makeContext()))
    expect(http.calls.length).toBe(0)
    frameos.remember('dragging', null)
    at(NOW + 5100, () => get(app, makeContext()))
    expect(JSON.parse(http.calls[0][1].body).setting.temperature).toEqual({ celsius: 23 })
  })

  it('asks tado° nothing while the ring is dragged, though a read is due, and reads once the change has gone', () => {
    const http = tado()
    const stale = NOW - 2 * 3600 * 1000
    const app = makeApp({
      state: ready({ last: { rooms: { '1': { t: 20.4, h: 48, set: 21, heat: 0, win: false, away: false, offline: false, manual: null, next: null, at: stale } } } }),
    })
    // A finger down on the ring: every render of the drag draws the dial alone.
    frameos.remember('pending', { room: '1', set: 22, at: NOW })
    frameos.remember('dragging', NOW)
    for (let ms = 0; ms <= 3000; ms += 250) {
      frameos.remember('pending', { room: '1', set: 22 + ms / 1000, at: NOW + ms })
      frameos.remember('dragging', NOW + ms)
      const tree = at(NOW + ms, () => get(app, makeContext()))
      // No glow under the dial while the finger is on it: the steps draw less.
      expect(hasTag(tree, 'radialGradient')).toBe(false)
    }
    expect(http.calls.length).toBe(0)
    // Lifted: still nothing until the dial has been still for a while.
    frameos.remember('dragging', null)
    const lifted = at(NOW + 3100, () => get(app, makeContext()))
    expect(hasTag(lifted, 'radialGradient')).toBe(true)
    expect(http.calls.length).toBe(0)
    // Then the change, as one request, and no read beside it.
    at(NOW + 7100, () => get(app, makeContext()))
    expect(urls(http)).toEqual(['PUT https://my.tado.com/api/v2/homes/1234/zones/1/overlay'])
    expect(JSON.parse(http.calls[0][1].body).setting.temperature).toEqual({ celsius: 25 })
  })

  it('tries a read that failed again after a while, not on every render', () => {
    let down = true
    const http = tado({ 'zones/1/state': () => (down ? mock.response(503, 'Service Unavailable') : mock.response(200, zoneState(), { headers: LIMITS })) })
    const stale = NOW - 2 * 3600 * 1000
    const app = makeApp({
      state: ready({ last: { rooms: { '1': { t: 20.4, h: 48, set: 21, heat: 0, win: false, away: false, offline: false, manual: null, next: null, at: stale } } } }),
    })
    at(NOW, () => get(app, makeContext()))
    expect(http.calls.length).toBe(1)
    // A tap's renders meanwhile ask nothing.
    at(NOW + 1000, () => onEvent(app, button('next')))
    at(NOW + 1000, () => onEvent(app, makeContext({ event: 'back' })))
    at(NOW + 2000, () => get(app, makeContext()))
    at(NOW + 9000, () => get(app, makeContext()))
    expect(http.calls.length).toBe(1)
    down = false
    at(NOW + 31000, () => get(app, makeContext()))
    expect(http.calls.length).toBe(2)
    expect(app.state.last.rooms['1'].at).toBe(NOW + 31000)
  })

  it('goes back to the schedule on a press of the knob when set by hand', () => {
    const http = tado()
    const state = ready()
    state.last.rooms['1'].manual = { kind: 'MANUAL', until: null }
    const app = makeApp({ state })
    at(NOW, () => get(app, makeContext()))
    expect(onEvent(app, button('primary'))).toBe(true)
    at(NOW + 500, () => get(app, makeContext()))
    expect(urls(http)).toEqual(['DELETE https://my.tado.com/api/v2/homes/1234/zones/1/overlay', 'GET https://my.tado.com/api/v2/homes/1234/zones/1/state'])
  })

  it('leaves the keys to the buttons on the screen when the knob setting is off', () => {
    tado()
    const app = makeApp({ state: ready({ knob: false }) })
    at(NOW, () => get(app, makeContext()))
    expect(onEvent(app, button('next'))).toBe(false)
    expect(onEvent(app, button('next', 'longPress'))).toBe(false)
  })

  it('steps, turns off below the lowest, and starts from the room when turned on', () => {
    const v = { lo: 5, hi: 25, step: 0.5, f: false, t: 19.3 }
    expect(stepped(21, 1, v)).toBe(21.5)
    expect(stepped(20.7, 1, v)).toBe(21)
    expect(stepped(20.7, -1, v)).toBe(20.5)
    expect(stepped(25, 1, v)).toBe(25)
    expect(stepped(5, -1, v)).toBe(null)
    expect(stepped(null, -1, v)).toBe(null)
    expect(stepped(null, 1, v)).toBe(19)
    // Fahrenheit: a whole degree a step.
    const f = { ...v, f: true }
    expect(Math.round(stepped(21, 1, f)! * 1.8 + 32)).toBe(70)
    expect(Math.round(stepped(21, -1, f)! * 1.8 + 32)).toBe(69)
    expect(terminationOf('manual')).toEqual({ type: 'MANUAL', seconds: 0 })
  })

  it('lets a setting made by hand give way to the schedule when it ends', () => {
    const r = { t: 20, h: 40, set: 23, heat: 0, win: false, away: false, offline: false, manual: { kind: 'TIMER', until: NOW - 1 }, next: { at: NOW - 1000, set: 18 }, at: NOW - 60000 }
    expect(settled(r, NOW)).toMatchObject({ set: 18, manual: null })
  })
})

describe('every room', () => {
  it('shows every room as a tile when no room is named, and opens the one picked', () => {
    const http = tado()
    const app = makeApp({ state: known() })
    const tree = at(NOW, () => get(app, makeContext()))
    expect(urls(http)).toEqual(['GET https://my.tado.com/api/v2/homes/1234/zoneStates'])
    const text = textOf(tree)
    expect(text).toContain('Pick a room')
    expect(text).toContain('Living room')
    expect(text).toContain('Bedroom')
    // Next and Prev walk the tiles: the scene leaves them to the keys.
    expect(onEvent(app, button('next'))).toBe(false)
    frameos.remember('picked', '2')
    const room = at(NOW + 1000, () => get(app, makeContext()))
    expect(textOf(room)).toContain('Bedroom')
    expect(onEvent(app, makeContext({ event: 'back' }))).toBe(true)
    expect(app.state.picked).toBe('')
  })

  it('says so when the named room is not in the home', () => {
    tado()
    const app = makeApp({ state: known({ room: 'Attic' }) })
    const tree = at(NOW, () => get(app, makeContext()))
    expect(textOf(tree)).toContain('No room called')
  })
})

describe('tado X', () => {
  const ROOMS = [
    {
      id: 1, name: 'Kitchen',
      sensorDataPoints: { insideTemperature: { value: 19.6 }, humidity: { percentage: 55 } },
      setting: { power: 'ON', temperature: { value: 20 } },
      manualControlTermination: null, heatingPower: { percentage: 0 }, connection: { state: 'CONNECTED' },
      nextScheduleChange: { start: '2026-12-19T22:00:00Z', setting: { power: 'ON', temperature: { value: 17 } } },
    },
  ]
  it('reads a LINE_X home on hops.tado.com and sets a room with manualControl', () => {
    const http = tado({
      'api/v2/homes/1234': () => mock.response(200, { ...HOME, generation: 'LINE_X' }, { headers: LIMITS }),
      'GET https://hops.tado.com/homes/1234/rooms': () => mock.response(200, ROOMS, { headers: LIMITS }),
      'POST https://hops.tado.com': () => mock.response(200, {}, { headers: LIMITS }),
    })
    const app = makeApp({ state: signedIn({ room: 'Kitchen', lasts: 'manual' }) })
    const tree = at(NOW, () => get(app, makeContext()))
    expect(app.state.place).toMatchObject({ x: true, rooms: [{ id: '1', n: 'Kitchen' }] })
    // The rooms came with the home: no second read.
    expect(urls(http).filter((url) => url.includes('hops')).length).toBe(1)
    expect(textOf(tree)).toContain('19.6°')
    at(NOW, () => onEvent(app, button('next')))
    at(NOW + 4200, () => get(app, makeContext()))
    const [url, options] = http.calls[http.calls.length - 1]
    expect(url).toBe('https://hops.tado.com/homes/1234/rooms/1/manualControl')
    expect(JSON.parse(options.body)).toEqual({ setting: { power: 'ON', temperature: { value: 20.5 } }, termination: { type: 'MANUAL' } })
  })
})

describe('themes', () => {
  const screen = { color: true, paper: false }
  const look = (state: any, frame: any = screen, when = NOW) => themeOf({ state, frame }, when)

  it('dresses a screen in the theme picked, Midnight when none or an unknown one is', () => {
    expect(look({}).page).toContain('#0b1120')
    expect(look({ theme: 'nothing' }).page).toContain('#0b1120')
    for (const name of Object.keys(THEMES)) {
      const t = look({ theme: name })
      expect(t.look).toBe('color')
      expect(t.page).toContain(THEMES[name].page[0])
    }
  })

  it('goes from Daylight to Midnight by the clock in Day and night', () => {
    const day = new Date(2026, 11, 19, 12, 0, 0).getTime()
    const evening = new Date(2026, 11, 19, 20, 30, 0).getTime()
    expect(themeName({ state: { theme: 'dayNight' } }, day)).toBe('daylight')
    expect(themeName({ state: { theme: 'dayNight' } }, evening)).toBe('midnight')
  })

  it('writes words in deeper colors on a light page, and none in Mono', () => {
    const dark = look({ theme: 'midnight' })
    const light = look({ theme: 'daylight' })
    expect(tint(dark, 20)).toBe('text-[#facc15]')
    expect(tint(light, 20)).not.toBe('text-[#facc15]')
    expect(tint(look({ theme: 'mono' }), 20)).toBe('')
    expect(look({ theme: 'mono' }).accent(25)).toBe('#ffffff')
  })

  it('puts color e-paper in its inks, on white for a light theme, and a panel with no color in black and white', () => {
    const paper = { color: true, paper: true }
    expect(look({ theme: 'midnight' }, paper).page).toBe('bg-black text-white')
    expect(look({ theme: 'sand' }, paper).page).toBe('bg-white text-black')
    // Yellow ink is for the dial, never for words on white.
    expect(tint(look({ theme: 'sand' }, paper), 21)).toBe('text-[#ff0000]')
    expect(look({ theme: 'mono' }, paper).look).toBe('high')
    expect(look({ theme: 'neon' }, { color: false, paper: true }).look).toBe('high')
    expect(look({ theme: 'neon', contrast: 'high' }).look).toBe('high')
  })
})
