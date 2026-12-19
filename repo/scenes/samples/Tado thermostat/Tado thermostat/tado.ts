// Talking to tado°: the sign-in, the daily request budget, and the few calls
// the thermostat makes.
//
// The sign-in is tado°'s own device code flow (RFC 8628), the one tado° asks
// every app outside its own to use since March 2025: the frame asks for a
// code, shows it with a QR code, and the person allows the frame on
// login.tado.com with their phone. No password ever reaches the frame. The
// refresh token it gets is kept in the scene's private `auth` state (on the
// frame's disk, never shown in its settings); it lasts 30 days and is
// replaced by a new one every time it is used, so the new one is written at
// once. Nothing goes through a FrameOS server.
//
// tado° has two kinds of home. A home of the V3+ generation is read and set
// on my.tado.com, as zones; a tado X home (its `generation` is "LINE_X") on
// hops.tado.com, as rooms. Both are one Room here.
//
// tado° counts every request: an account without its Auto-Assist
// subscription gets 100 a day. Every answer says how many are left
// (`ratelimit: "perday";r=87`), and the scene paces its reads to that.

export const LOGIN = 'https://login.tado.com/oauth2'
export const MY = 'https://my.tado.com/api/v2'
export const HOPS = 'https://hops.tado.com'
// tado°'s public client for the device code flow.
export const CLIENT_ID = '1bb50063-6b0c-4d11-bd99-387f4a91cc46'

export const query = (values: Record<string, string>) =>
  Object.keys(values).map((key) => `${key}=${encodeURIComponent(values[key])}`).join('&')

// ---------------------------------------------------------------- what is kept

// The sign-in, in the private `auth` state. `device`, `code`, `link`, `until`
// and `every` are a sign-in that is waiting for the person; `ended` says why
// the last one stopped ("expired", "denied", "signedOut"), and then the
// screen waits for a tap before it asks for a new code.
// The sign-in. Its refresh token is the scene's secret field `signIn` (shown
// as a password in the scene's settings, kept with them); the rest is the
// private `auth`, whose `of` says which refresh token its access token came
// from.
export type Auth = {
  access?: string
  expires?: number
  refresh?: string
  of?: string
  device?: string
  code?: string
  link?: string
  until?: number
  every?: number
  ended?: string
  at?: number
}

// The home, in the private `home` state: which one, which kind, its unit and
// its rooms, read once and again after a week (a room added or renamed).
export type Home = { id: string; name: string; x: boolean; unit: 'C' | 'F'; rooms: { id: string; n: string }[]; at: number }

// What the scene shows of a room. Temperatures in °C; `set` is null when the
// heating is off. `manual` is a setting made by hand that ends at `until`
// (null: when someone goes back to the schedule), `next` the schedule's next
// change.
export type Reading = {
  t: number | null
  h: number | null
  set: number | null
  heat: number
  win: boolean
  away: boolean
  offline: boolean
  manual: { kind: string; until: number | null } | null
  next: { at: number; set: number | null } | null
  at: number
}

// tado°'s budget as its last answer stated it: `q` requests in `w` seconds,
// `r` left, `t` seconds until they come back (only said once none are
// left), `block` the time before which nothing is asked.
export type Quota = { q?: number; w?: number; r?: number; t?: number; at?: number; block?: number }

// What a render wrote: frameos.setState shows in app.state by the next
// render, so within one the newest is read from here.
let written: Record<string, any> = {}
export function newRender() {
  written = {}
}
export function readKept<T>(app, key: string): T {
  if (key in written) return written[key]
  let saved = app.state[key]
  if (typeof saved === 'string') {
    try {
      saved = saved ? JSON.parse(saved) : null
    } catch (e) {
      saved = null
    }
  }
  return (saved && typeof saved === 'object' ? saved : {}) as T
}
// A text field as this render left it.
export function readText(app, key: string): string {
  const value = key in written ? written[key] : app.state[key]
  return typeof value === 'string' ? value.trim() : ''
}
export function writeKept(key: string, value: any) {
  written[key] = value
  frameos.setState(key, value)
}

// ---------------------------------------------------------------- requests

export type Reply = { status: number; data?: any; error?: string; headers?: Record<string, string> }

function parse(reply: any): Reply {
  if (!reply || !reply.status) return { status: 0, error: (reply && reply.error) || 'no answer' }
  let data: any = null
  try {
    data = reply.body ? JSON.parse(reply.body) : null
  } catch (e) {
    data = null
  }
  return { status: reply.status, data, headers: reply.headers || {} }
}

function form(url: string, values: Record<string, string>): Reply {
  return parse(
    frameos.httpRequest(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: query(values),
      timeoutMs: 15000,
    }),
  )
}

// The numbers in tado°'s RateLimit headers (draft-ietf-httpapi-ratelimit-headers):
// `ratelimit-policy: "perday";q=100;w=86400` and `ratelimit: "perday";r=87`,
// with `;t=` once none are left.
export function quotaFrom(headers: Record<string, string>, old: Quota, now: number): Quota {
  const number = (text: string | undefined, key: string) => {
    const found = new RegExp(`(?:^|[;,\\s])${key}=(\\d+)`).exec(text || '')
    return found ? Number(found[1]) : undefined
  }
  const policy = headers['ratelimit-policy']
  const limit = headers['ratelimit']
  if (!policy && !limit) return old
  const quota: Quota = { ...old, at: now }
  const q = number(policy, 'q')
  const w = number(policy, 'w')
  const r = number(limit, 'r')
  const t = number(limit, 't')
  if (q !== undefined) quota.q = q
  if (w !== undefined) quota.w = w
  if (r !== undefined) quota.r = r
  quota.t = t
  if (r === 0) quota.block = now + (t || 3600) * 1000
  return quota
}

// ---------------------------------------------------------------- the sign-in

// Starts a sign-in: a code for the person to allow on login.tado.com.
export function startSignIn(now: number): { auth?: Auth; problem?: string } {
  const reply = form(`${LOGIN}/device_authorize`, { client_id: CLIENT_ID, scope: 'offline_access' })
  const data = reply.data || {}
  if (reply.status !== 200 || !data.device_code)
    return { problem: reply.status ? `tado° would not start a sign-in (HTTP ${reply.status}).` : `Could not reach tado°: ${reply.error}` }
  const plain = String(data.verification_uri || `${LOGIN}/device`)
  return {
    auth: {
      device: String(data.device_code),
      code: String(data.user_code || ''),
      link: String(data.verification_uri_complete || `${plain}?${query({ user_code: String(data.user_code || '') })}`),
      until: now + Math.max(60, Number(data.expires_in) || 300) * 1000,
      every: Math.max(5, Number(data.interval) || 5),
    },
  }
}

function signedIn(data: any, now: number): Auth {
  return {
    access: String(data.access_token),
    // tado° says an access token lasts 10 minutes; it answers how long.
    expires: now + Math.max(60, Number(data.expires_in) || 600) * 1000,
    refresh: String(data.refresh_token || ''),
  }
}

// Asks whether the person has allowed the frame yet. `wait` while they have
// not, an auth when they have, `ended` when the code ran out or was refused.
export function pollSignIn(auth: Auth, now: number): { auth?: Auth; wait?: boolean; ended?: string; problem?: string } {
  if (!auth.device) return { ended: 'expired' }
  if (auth.until && now > auth.until) return { ended: 'expired' }
  const reply = form(`${LOGIN}/token`, {
    client_id: CLIENT_ID,
    device_code: auth.device,
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
  })
  const data = reply.data || {}
  if (reply.status === 200 && data.access_token) return { auth: signedIn(data, now) }
  const code = String(data.error || '')
  if (code === 'authorization_pending' || code === 'slow_down') return { wait: true }
  if (code === 'expired_token') return { ended: 'expired' }
  if (code === 'access_denied') return { ended: 'denied' }
  if (!reply.status) return { wait: true, problem: `Could not reach tado°: ${reply.error}` }
  return { wait: true, problem: `tado° answered HTTP ${reply.status}${code ? ` (${code})` : ''}.` }
}

// A fresh access token from the refresh token. tado° replaces the refresh
// token every time: the new one is the only one that works from now on.
export function refreshed(auth: Auth, now: number): { auth?: Auth; signedOut?: boolean; problem?: string } {
  const reply = form(`${LOGIN}/token`, { client_id: CLIENT_ID, grant_type: 'refresh_token', refresh_token: auth.refresh || '' })
  const data = reply.data || {}
  if (reply.status === 200 && data.access_token) {
    const next = signedIn(data, now)
    if (!next.refresh) next.refresh = auth.refresh
    return { auth: next }
  }
  if (reply.status === 400 || reply.status === 401) return { signedOut: true }
  if (!reply.status) return { problem: `Could not reach tado°: ${reply.error}` }
  if (reply.status === 429) return { problem: 'tado° asks to wait a little before the next sign-in.' }
  return { problem: `tado° answered HTTP ${reply.status} to the sign-in.` }
}

// ---------------------------------------------------------------- the API

// One call to tado°'s API with the access token, the budget kept up to date.
// `unauthorized` says tado° refused the token: the caller signs in again
// (with the refresh token) and tries once more.
export type Api = { token: string; quota: Quota; now: number; unauthorized?: boolean }

export function call(api: Api, method: string, url: string, body?: any): Reply {
  if (api.quota.block && api.now < api.quota.block) return { status: 429, error: 'limit' }
  const reply = parse(
    frameos.httpRequest(url, {
      method,
      headers: {
        Authorization: `Bearer ${api.token}`,
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json;charset=utf-8' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      timeoutMs: 15000,
    }),
  )
  api.quota = quotaFrom(reply.headers || {}, api.quota, api.now)
  if (reply.status === 401) api.unauthorized = true
  if (reply.status === 429) {
    const after = Number((reply.headers || {})['retry-after']) || api.quota.t || 3600
    api.quota = { ...api.quota, r: 0, block: api.now + after * 1000 }
  }
  return reply
}

const num = (value: any) => (typeof value === 'number' && Number.isFinite(value) ? value : null)
const time = (text: any) => {
  const ms = text ? Date.parse(String(text)) : NaN
  return Number.isFinite(ms) ? ms : null
}
// A temperature as tado° writes it: {celsius, fahrenheit} on my.tado.com,
// {value} (°C) on hops.tado.com.
const celsius = (temperature: any) => num(temperature?.celsius) ?? num(temperature?.value)
// A tado X room's id and name.
const roomId = (room: any) => String(room?.id ?? room?.roomId ?? '')
const roomName = (room: any) => String(room?.name || room?.roomName || `Room ${roomId(room)}`)

// The home: the one the Home setting names (or the first), its kind, its
// unit and its rooms (heating zones; hot water and air conditioning are left
// out). A tado X home's list of rooms carries their readings too.
export function readHome(api: Api, wanted: string): { home?: Home; readings?: Record<string, Reading>; problem?: string } {
  const me = call(api, 'GET', `${MY}/me`)
  if (me.status !== 200) return { problem: problemOf(me) }
  const homes: any[] = Array.isArray(me.data?.homes) ? me.data.homes : []
  if (!homes.length) return { problem: 'This tado° account has no home.' }
  const want = wanted.trim().toLowerCase()
  const picked = (want && homes.find((each) => String(each.id) === want || String(each.name || '').trim().toLowerCase() === want)) || homes[0]
  const id = String(picked.id)
  const info = call(api, 'GET', `${MY}/homes/${id}`)
  if (info.status !== 200) return { problem: problemOf(info) }
  const x = info.data?.generation === 'LINE_X'
  const unit = info.data?.temperatureUnit === 'FAHRENHEIT' ? 'F' : 'C'
  const name = String(info.data?.name || picked.name || 'Home')
  if (x) {
    const rooms = call(api, 'GET', `${HOPS}/homes/${id}/rooms`)
    if (rooms.status !== 200 || !Array.isArray(rooms.data)) return { problem: problemOf(rooms) }
    const readings: Record<string, Reading> = {}
    for (const room of rooms.data) readings[roomId(room)] = readingX(room, api.now)
    return { home: { id, name, x, unit, rooms: rooms.data.map((room) => ({ id: roomId(room), n: roomName(room) })), at: api.now }, readings }
  }
  const zones = call(api, 'GET', `${MY}/homes/${id}/zones`)
  if (zones.status !== 200 || !Array.isArray(zones.data)) return { problem: problemOf(zones) }
  const heating = zones.data.filter((zone) => zone.type === 'HEATING')
  return { home: { id, name, x, unit, rooms: heating.map((zone) => ({ id: String(zone.id), n: String(zone.name || `Zone ${zone.id}`) })), at: api.now } }
}

// A V3+ zone's state (GET .../zones/{id}/state, or one of zoneStates).
export function readingV3(state: any, now: number): Reading {
  const setting = state?.setting || {}
  const overlay = state?.overlay
  const termination = overlay?.termination || {}
  const nextChange = state?.nextScheduleChange
  return {
    t: celsius(state?.sensorDataPoints?.insideTemperature),
    h: num(state?.sensorDataPoints?.humidity?.percentage),
    set: setting.power === 'OFF' ? null : celsius(setting.temperature),
    heat: num(state?.activityDataPoints?.heatingPower?.percentage) || 0,
    win: !!(state?.openWindow || state?.openWindowDetected),
    away: state?.tadoMode === 'AWAY' && !overlay,
    offline: state?.link?.state === 'OFFLINE',
    manual: overlay
      ? { kind: String(termination.typeSkillBasedApp || termination.type || 'MANUAL'), until: time(termination.projectedExpiry || termination.expiry) }
      : null,
    next: nextChange?.start
      ? { at: time(nextChange.start) || 0, set: nextChange.setting?.power === 'OFF' ? null : celsius(nextChange.setting?.temperature) }
      : null,
    at: now,
  }
}

// A tado X room (GET hops .../rooms or .../rooms/{id}).
export function readingX(room: any, now: number): Reading {
  const setting = room?.setting || {}
  const termination = room?.manualControlTermination
  const nextChange = room?.nextScheduleChange
  return {
    t: celsius(room?.sensorDataPoints?.insideTemperature),
    h: num(room?.sensorDataPoints?.humidity?.percentage),
    set: setting.power === 'OFF' ? null : celsius(setting.temperature),
    heat: num(room?.heatingPower?.percentage) || 0,
    win: !!(room?.openWindow?.activated || room?.openWindow === true),
    away: false,
    offline: room?.connection?.state === 'DISCONNECTED',
    manual: termination ? { kind: String(termination.type || 'MANUAL'), until: time(termination.projectedExpiry) } : null,
    next: nextChange?.start
      ? { at: time(nextChange.start) || 0, set: nextChange.setting?.power === 'OFF' ? null : celsius(nextChange.setting?.temperature) }
      : null,
    at: now,
  }
}

// One room's state, or every room's (null): one request either way.
export function readRooms(api: Api, home: Home, only: string | null): { readings?: Record<string, Reading>; problem?: string } {
  const readings: Record<string, Reading> = {}
  if (home.x) {
    const reply = call(api, 'GET', only ? `${HOPS}/homes/${home.id}/rooms/${only}` : `${HOPS}/homes/${home.id}/rooms`)
    if (reply.status !== 200 || !reply.data) return { problem: problemOf(reply) }
    for (const room of Array.isArray(reply.data) ? reply.data : [reply.data]) readings[roomId(room) || String(only)] = readingX(room, api.now)
    return { readings }
  }
  if (only) {
    const reply = call(api, 'GET', `${MY}/homes/${home.id}/zones/${only}/state`)
    if (reply.status !== 200 || !reply.data) return { problem: problemOf(reply) }
    readings[only] = readingV3(reply.data, api.now)
    return { readings }
  }
  const reply = call(api, 'GET', `${MY}/homes/${home.id}/zoneStates`)
  if (reply.status !== 200 || !reply.data) return { problem: problemOf(reply) }
  const states = reply.data.zoneStates || {}
  for (const id of Object.keys(states)) readings[id] = readingV3(states[id], api.now)
  return { readings }
}

// How long a setting made on the frame lasts, as the Change lasts setting
// says: "schedule" (until the schedule's next change), "1h", "2h", "3h", or
// "manual" (until someone goes back to the schedule).
export function terminationOf(lasts: string) {
  const hours = /^(\d+)h$/.exec(lasts)
  if (hours) return { type: 'TIMER', seconds: Number(hours[1]) * 3600 }
  if (lasts === 'manual') return { type: 'MANUAL', seconds: 0 }
  return { type: 'NEXT_TIME_BLOCK', seconds: 0 }
}

// Sets a room to `target` °C (null: off) by hand.
export function setRoom(api: Api, home: Home, roomId: string, target: number | null, lasts: string): Reply {
  const end = terminationOf(lasts)
  const temperature = target === null ? undefined : Math.round(target * 10) / 10
  if (home.x) {
    return call(api, 'POST', `${HOPS}/homes/${home.id}/rooms/${roomId}/manualControl`, {
      setting: target === null ? { power: 'OFF' } : { power: 'ON', temperature: { value: temperature } },
      termination: end.seconds ? { type: end.type, durationInSeconds: end.seconds } : { type: end.type },
    })
  }
  return call(api, 'PUT', `${MY}/homes/${home.id}/zones/${roomId}/overlay`, {
    setting: target === null ? { type: 'HEATING', power: 'OFF' } : { type: 'HEATING', power: 'ON', temperature: { celsius: temperature } },
    termination: end.seconds ? { typeSkillBasedApp: end.type, durationInSeconds: end.seconds } : { typeSkillBasedApp: end.type },
  })
}

// Back to the schedule: the setting made by hand ends now.
export function resumeSchedule(api: Api, home: Home, roomId: string): Reply {
  if (home.x) return call(api, 'POST', `${HOPS}/homes/${home.id}/rooms/${roomId}/resumeSchedule`)
  return call(api, 'DELETE', `${MY}/homes/${home.id}/zones/${roomId}/overlay`)
}

export function problemOf(reply: Reply) {
  if (reply.status === 429) return "tado°'s daily limit of requests is used up."
  if (reply.status === 401) return 'tado° did not take the sign-in.'
  if (reply.status === 403) return 'tado° says this account may not do that.'
  if (reply.status === 404) return 'tado° does not know that home or room any more.'
  if (!reply.status) return `Could not reach tado°: ${reply.error}`
  // tado° says why in `errors`; a proxy in between (an editor's preview) in `error`.
  const data = reply.data || {}
  const first = Array.isArray(data.errors) ? data.errors[0] || {} : {}
  const why = String(first.title || first.code || data.error || '').slice(0, 80)
  return `tado° answered HTTP ${reply.status}${why ? `: ${why}` : ''}.`
}
