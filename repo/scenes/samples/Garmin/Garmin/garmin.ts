// Talking to Garmin Connect through its Personal API.
//
// Garmin Connect's Personal API reads a person's own data with a key they
// make themselves on Garmin Connect (Settings, Personal API key), good for 30
// days to a year. The key is in the scene's settings. The frame trades it for
// an access token, good for 24 hours, with one POST, keeps the token in the
// scene's private `auth` state (on the frame's disk, never shown in its
// settings) and trades again when it is about to run out or Garmin stops
// taking it. There is no sign-in page and no refresh token, and nothing goes
// through a FrameOS server.
//
// developer.garmin.com/gc-developer-program/personal/ has the FAQ and the
// API's reference; every path below is from it.

export const HOSTS: Record<string, string> = {
  com: 'https://personal.connectapi.garmin.com',
  cn: 'https://personal.connectapi.garmin.cn',
}
export const KEY_PAGES: Record<string, string> = {
  com: 'https://connect.garmin.com/app/settings/personalApiToken',
  cn: 'https://connect.garmin.cn/app/settings/personalApiToken',
}
export const TOKEN_PATH = '/personalapitoken-service/personal-api/personal-api-key/token'

export type Settings = { key: string; server: 'com' | 'cn' }

export function settingsOf(app): Settings {
  // A key pasted with the header's word in front of it, or quoted, still works.
  const key = String(app.state.apiKey ?? '').trim().replace(/^ApiKey\s+/i, '').replace(/^["']|["']$/g, '').trim()
  return { key, server: app.state.server === 'cn' ? 'cn' : 'com' }
}
export const hostOf = (s: Settings) => HOSTS[s.server]
export const keyPageOf = (s: Settings) => KEY_PAGES[s.server]

// Which key a token was made with, without keeping the key twice: a new key
// pasted into the settings makes a new token.
export function signOf(s: Settings) {
  let h = 0x811c9dc5
  const text = `${s.server}:${s.key}`
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16)
}

// ---------------------------------------------------------------- the token

export type Auth = { token?: string; expires?: number; sign?: string; error?: string; at?: number }

// The newest auth this render wrote: frameos.setState shows in app.state by
// the next render. get() forgets it as it starts (newRender).
let written: Auth | null = null
export function newRender() {
  written = null
}

export function readAuth(app): Auth {
  let saved = app.state.auth
  if (typeof saved === 'string') {
    try {
      saved = saved ? JSON.parse(saved) : {}
    } catch (e) {
      saved = {}
    }
  }
  const stored: Auth = saved && typeof saved === 'object' ? saved : {}
  return written && (written.at || 0) >= (stored.at || 0) ? written : stored
}

function writeAuth(auth: Auth) {
  auth.at = Date.now()
  written = auth
  frameos.setState('auth', auth as any)
}

// When a token runs out: its JWT's `exp`, read without checking the
// signature (only Garmin checks that), else a day from now as the FAQ says.
export function expiryOf(token: string, now: number) {
  try {
    const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
    const exp = Number(JSON.parse(atob(part + '==='.slice((part.length + 3) % 4))).exp)
    if (exp > 0) return exp * 1000
  } catch (e) {
    // Not a JWT we can read: fall through.
  }
  return now + 24 * 3600 * 1000
}

export type Session = {
  token: string
  // Garmin refused the key: the key screen shows, with `problem`.
  keyBad: boolean
  problem: string
}

// A new token is asked for an hour before the last runs out, as Garmin's own
// client does: a render may come late.
const EARLY_MS = 3600 * 1000

// The key's token: the kept one while it has time left, else a new one.
// `force` makes a new one anyway (after a 401 on a call).
export function session(app, s: Settings, force = false): Session {
  const now = Date.now()
  const sign = signOf(s)
  let auth = readAuth(app)
  if (auth.sign !== sign) auth = {}
  if (!force && auth.token && (auth.expires || 0) > now + EARLY_MS) return { token: auth.token, keyBad: false, problem: '' }
  // A key Garmin refused is not sent again until it changes, or Try again.
  if (!force && auth.error && !auth.token) return { token: '', keyBad: true, problem: auth.error }

  const reply = frameos.httpRequest(hostOf(s) + TOKEN_PATH, {
    method: 'POST',
    headers: { Authorization: `ApiKey ${s.key}`, Accept: '*/*' },
    timeoutMs: 15000,
  })
  const kept = auth.token && (auth.expires || 0) > now ? auth.token : ''
  if (!reply.status) return { token: kept, keyBad: false, problem: `Could not reach Garmin: ${reply.error || 'no answer'}` }
  const body = String(reply.body || '').trim()
  if (reply.status === 200 && body.split('.').length === 3) {
    writeAuth({ token: body, expires: expiryOf(body, now), sign })
    return { token: body, keyBad: false, problem: '' }
  }
  if (reply.status === 400 || reply.status === 401 || reply.status === 403) {
    const error =
      'Garmin did not take this Personal API key. It may have run out (a key lasts 30 days to a year) or been deleted: make a new one on Garmin Connect and paste it into Personal API key.'
    writeAuth({ sign, error })
    return { token: '', keyBad: true, problem: error }
  }
  if (reply.status === 429) {
    holdOff(reply.headers, now)
    return { token: kept, keyBad: false, problem: slowDown(waitUntil(), now) }
  }
  return { token: kept, keyBad: false, problem: `Garmin is having trouble (HTTP ${reply.status}): the frame tries again soon.` }
}

// ---------------------------------------------------------------- the calls

// Garmin does not publish the Personal API's limits. When it says "too many"
// (429), no call is made until the time it names (Retry-After), or for a
// quarter of an hour (frameos.remember, so it holds across renders and on a
// board that starts each render afresh).
export const waitUntil = () => Number(frameos.recall('wait') || 0)
function holdOff(headers: Record<string, string> | undefined, now: number) {
  const after = Number(headers?.['retry-after'])
  frameos.remember('wait', now + (after > 0 && after < 86400 ? after * 1000 + 1000 : 15 * 60 * 1000))
}
export function slowDown(until: number, now: number) {
  const d = new Date(until)
  const at = `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`
  return until - now > 3 * 3600 * 1000
    ? `Garmin asks the frame to slow down: it reads again after ${at}.`
    : `Garmin asks the frame to slow down: it reads again at ${at}.`
}

export type Reply = { status: number; data?: any; error?: string }
export type Client = { app: any; s: Settings; token: string; keyBad?: boolean }

export function call(client: Client, path: string, retried = false): Reply {
  const now = Date.now()
  const wait = waitUntil()
  if (wait > now) return { status: 429, error: slowDown(wait, now) }
  const reply = frameos.httpRequest(hostOf(client.s) + path, {
    method: 'GET',
    headers: { Authorization: `Bearer ${client.token}`, Accept: 'application/json' },
    timeoutMs: 20000,
  })
  if (!reply.status) return { status: 0, error: `Could not reach Garmin: ${reply.error || 'no answer'}` }
  if (reply.status === 429) {
    holdOff(reply.headers, Date.now())
    return { status: 429, error: slowDown(waitUntil(), Date.now()) }
  }
  // A token that stopped working before its time: one new one, and once more.
  if (reply.status === 401 && !retried) {
    const again = session(client.app, client.s, true)
    if (!again.token) {
      client.keyBad = again.keyBad
      return { status: 401, error: again.problem || 'Garmin did not take the key.' }
    }
    client.token = again.token
    return call(client, path, true)
  }
  // 204: nothing for these days (no HRV on a watch that does not measure it).
  if (reply.status === 204) return { status: 204, data: null }
  if (reply.status >= 400) return { status: reply.status, error: apiProblem(reply.status) }
  let data: any = null
  try {
    data = reply.body ? JSON.parse(reply.body) : null
  } catch (e) {
    return { status: 502, error: 'Garmin sent something that is not JSON: the frame tries again soon.' }
  }
  return { status: reply.status, data }
}

function apiProblem(status: number) {
  if (status === 401) return 'Garmin did not take the key. Make a new one on Garmin Connect.'
  if (status === 403) return 'This key may not read your health data (403). Make a new one on Garmin Connect.'
  if (status >= 500) return `Garmin is having trouble (HTTP ${status}): the frame tries again soon.`
  return `Garmin answered HTTP ${status}.`
}
