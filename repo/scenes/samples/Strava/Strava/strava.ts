// Talking to Strava: the sign-in and the API calls the scene makes.
//
// The sign-in is the person's own API application (strava.com/settings/api):
// its Client ID and Client Secret are in the scene's settings, and the
// address Strava sends the browser to after "Authorize" is pasted back into
// the Sign-in address setting. Its code is traded here for a refresh token,
// kept in the scene's private `auth` state (on the frame's disk, never shown
// in its settings), and an access token is made from it whenever the last
// one is about to run out (six hours each). Strava hands out a NEW refresh
// token with a refresh, and the old one stops working at once: the newest is
// always the one kept. Nothing goes through a FrameOS server.

export const OAUTH = 'https://www.strava.com/oauth'
export const API = 'https://www.strava.com/api/v3'

// Read the profile, and the activities everyone or followers can see.
export const SCOPE = 'read,activity:read'

// Strava lets an application send the browser to localhost, whatever its
// Authorization Callback Domain says.
export const DEFAULT_REDIRECT = 'http://localhost/exchange_token'

export type Settings = { clientId: string; clientSecret: string; redirectUri: string; signIn: string }

export function settingsOf(app): Settings {
  const text = (key: string) => String(app.state[key] ?? '').trim()
  return {
    clientId: text('clientId'),
    clientSecret: text('clientSecret'),
    redirectUri: text('redirectUri') || DEFAULT_REDIRECT,
    signIn: text('signIn'),
  }
}

export const query = (values: Record<string, string>) =>
  Object.keys(values).map((key) => `${key}=${encodeURIComponent(values[key])}`).join('&')

// The page that asks the person to let the frame in. It holds no secret and
// no state of the frame's, so the same link works wherever it is opened: the
// frame's QR code, or the editor's preview, which opens it in a tab.
export function authorizeUrl(s: Settings) {
  return `${OAUTH}/authorize?${query({
    client_id: s.clientId,
    redirect_uri: s.redirectUri,
    response_type: 'code',
    approval_prompt: 'force',
    scope: SCOPE,
  })}`
}

const decoded = (text: string) => {
  try {
    return decodeURIComponent(text)
  } catch (e) {
    return text
  }
}

// The code in what was pasted: the whole address the browser ended on
// (http://localhost/exchange_token?state=&code=...&scope=read,activity:read),
// or the code alone.
export function codeFrom(text: string) {
  const found = /[?&#]code=([^&#\s]+)/.exec(text)
  if (found) return decoded(found[1])
  return /^[0-9a-f]{30,}$/i.test(text) ? text : ''
}

// The scopes the person left ticked on Strava's page, '' when it does not say.
export function scopeIn(text: string) {
  const found = /[?&#]scope=([^&#\s]*)/.exec(text)
  return found ? decoded(found[1]) : ''
}
const deniedIn = (text: string) => /[?&#]error=access_denied/.test(text)

// ---------------------------------------------------------------- the sign-in

// Whose activities: the athlete the sign-in was for, and the units their
// profile uses (Strava sends the athlete with the first token).
export type Athlete = { id: number; name: string; units?: string }

// What the scene keeps on the frame's disk. `client` is the Client ID it was
// made with (another one signs out), `code` the last pasted code (a code
// works once: the same one pasted again, or pushed again by the control
// plane, is not traded twice), `at` when it was written.
export type Auth = {
  client?: string
  access?: string
  expires?: number
  refresh?: string
  athlete?: Athlete
  code?: string
  error?: string
  at?: number
}

// The newest auth this render wrote: frameos.setState shows in app.state by
// the next render. get() forgets it as it starts (newRender), when app.state
// has it.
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

export function writeAuth(auth: Auth) {
  auth.at = Date.now()
  written = auth
  frameos.setState('auth', auth as any)
}

type TokenReply = { ok: boolean; data?: any; error?: string; kind?: string; status?: number }

// What Strava says went wrong: its first error's resource, field and code.
function faultOf(data: any) {
  const first = Array.isArray(data?.errors) ? data.errors[0] : null
  return {
    message: String(data?.message || ''),
    resource: String(first?.resource || ''),
    field: String(first?.field || ''),
    code: String(first?.code || ''),
  }
}

function tokenRequest(s: Settings, form: Record<string, string>): TokenReply {
  const reply = frameos.httpRequest(`${OAUTH}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: query({ client_id: s.clientId, client_secret: s.clientSecret, ...form }),
    timeoutMs: 10000,
  })
  if (!reply.status) return { ok: false, error: `Could not reach Strava: ${reply.error || 'no answer'}` }
  let data: any = null
  try {
    data = reply.body ? JSON.parse(reply.body) : null
  } catch (e) {
    data = null
  }
  if (reply.status === 200 && data && data.access_token) return { ok: true, data }
  const fault = faultOf(data)
  // The sign-in is over (a revoked or replaced refresh token, an unknown
  // client), or this one attempt failed (a used code, too many requests).
  const kind = fault.resource === 'Application' ? 'client' : fault.resource === 'RefreshToken' ? 'revoked' : reply.status === 429 ? 'busy' : 'other'
  return { ok: false, kind, status: reply.status, error: tokenProblem(fault, reply.status, form.grant_type) }
}

// What a refusal at the token endpoint means to a person.
function tokenProblem(fault: ReturnType<typeof faultOf>, status: number, grant: string) {
  if (fault.resource === 'Application')
    return 'Strava does not know this Client ID and Client Secret: copy both again from strava.com/settings/api.'
  if (fault.resource === 'RefreshToken' || (grant === 'refresh_token' && (status === 400 || status === 401)))
    return 'Strava ended this sign-in (it was revoked under Settings, My Apps, or the app was reset). Sign in again.'
  if (fault.resource === 'AuthorizationCode' || grant === 'authorization_code')
    return 'That sign-in address was used already or is too old (it works once). Sign in again and paste the new one.'
  if (status === 429) return 'Strava asks to wait a little before the next sign-in.'
  return `Strava refused the sign-in: ${fault.message || `HTTP ${status}`}`
}

function fromToken(s: Settings, data: any, old: Auth, code: string): Auth {
  const athlete = data.athlete && data.athlete.id
    ? {
        id: Number(data.athlete.id),
        name: String(data.athlete.firstname || ''),
        units: data.athlete.measurement_preference ? String(data.athlete.measurement_preference) : old.athlete?.units,
      }
    : old.athlete
  const expiresAt = Number(data.expires_at) * 1000
  return {
    client: s.clientId,
    access: String(data.access_token),
    expires: expiresAt > Date.now() ? expiresAt : Date.now() + Math.max(60, Number(data.expires_in) || 21600) * 1000,
    // Always the newest: Strava stops the old one when it sends a new one.
    refresh: String(data.refresh_token || old.refresh || ''),
    athlete,
    code,
  }
}

export type Session = {
  token: string
  // Signed in, perhaps with a problem for the moment: no network. Otherwise the
  // sign-in screen shows, with the problem when there is one.
  signedIn: boolean
  problem: string
}

// A new access token is asked for this long before the last runs out: a
// render may come late, and Strava gives a new one only in its last hour.
const EARLY_MS = 10 * 60 * 1000

// Trades a pasted address for a sign-in, and an old access token for a new
// one. `force` makes a new one even when the last has time left (after a 401).
export function session(app, s: Settings, force = false): Session {
  let auth = readAuth(app)
  if (auth.client && auth.client !== s.clientId) auth = { code: auth.code }

  const pasted = s.signIn
  const code = pasted ? codeFrom(pasted) : ''
  if (pasted && (!code || code !== auth.code)) {
    const granted = scopeIn(pasted)
    if (code && granted && !/activity:read/.test(granted)) {
      auth = { ...auth, code, error: 'The frame was not allowed to see your activities. Sign in again and leave "View data about your activities" ticked.' }
    } else if (code) {
      const reply = tokenRequest(s, { code, grant_type: 'authorization_code' })
      if (reply.ok) auth = fromToken(s, reply.data, {}, code)
      // A failed new sign-in keeps one that works.
      else if (reply.status) auth = { ...auth, code, error: reply.error }
      else return { token: '', signedIn: !!auth.refresh, problem: reply.error || '' }
    } else {
      auth = {
        ...auth,
        error: deniedIn(pasted)
          ? 'You did not let the frame in on Strava\'s page. Sign in again and press "Authorize".'
          : 'The Sign-in address has no code in it: paste the whole address the browser ended on after "Authorize".',
      }
    }
    writeAuth(auth)
    frameos.setState('signIn', '')
  }

  if (!auth.refresh) return { token: '', signedIn: false, problem: auth.error || '' }
  if (!force && auth.access && (auth.expires || 0) > Date.now() + EARLY_MS)
    return { token: auth.access, signedIn: true, problem: '' }

  const reply = tokenRequest(s, { grant_type: 'refresh_token', refresh_token: auth.refresh })
  if (reply.ok) {
    auth = fromToken(s, reply.data, auth, auth.code || '')
    writeAuth(auth)
    return { token: auth.access!, signedIn: true, problem: '' }
  }
  if (reply.kind === 'revoked' || reply.kind === 'client') {
    writeAuth({ client: s.clientId, code: auth.code, error: reply.error })
    return { token: '', signedIn: false, problem: reply.error || '' }
  }
  // No network, or Strava busy: the access token may still work a while.
  if (auth.access && (auth.expires || 0) > Date.now()) return { token: auth.access, signedIn: true, problem: '' }
  return { token: '', signedIn: true, problem: reply.error || 'Could not reach Strava' }
}

// ---------------------------------------------------------------- the API

export type Reply = { status: number; data?: any; error?: string }
export type Client = { app: any; s: Settings; token: string }

// Strava's limits are its application's, per 15 minutes (at :00, :15, :30
// and :45) and per day (from midnight UTC), and every answer says how much
// of them is used. When one is used up, no call is made until it starts
// again (frameos.remember, so it holds across renders and on a board that
// starts each render afresh).
export const waitUntil = () => Number(frameos.recall('wait') || 0)

const pair = (text: any) => String(text || '').split(',').map((part) => Number(part.trim()))
export function limitsOf(headers: Record<string, string> | undefined, now: number) {
  if (!headers) return 0
  let until = 0
  for (const [usage, limit] of [
    ['x-ratelimit-usage', 'x-ratelimit-limit'],
    ['x-readratelimit-usage', 'x-readratelimit-limit'],
  ]) {
    const used = pair(headers[usage])
    const most = pair(headers[limit])
    if (used.length < 2 || most.length < 2 || !most[0] || !most[1]) continue
    if (used[1] >= most[1]) until = Math.max(until, nextUtcMidnight(now))
    else if (used[0] >= most[0]) until = Math.max(until, nextQuarter(now))
  }
  return until
}
export const nextQuarter = (now: number) => (Math.floor(now / 900000) + 1) * 900000 + 5000
export const nextUtcMidnight = (now: number) => (Math.floor(now / 86400000) + 1) * 86400000 + 5000

export function slowDown(until: number, now: number) {
  const d = new Date(until)
  const at = `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`
  return until - now > 3600000
    ? `Your Strava app used up its requests for today: the frame asks again after ${at}.`
    : `Your Strava app used up its requests for these 15 minutes: the frame asks again at ${at}.`
}

export function call(client: Client, path: string, retried = false): Reply {
  const now = Date.now()
  const wait = waitUntil()
  if (wait > now) return { status: 429, error: slowDown(wait, now) }
  const reply = frameos.httpRequest(API + path, {
    method: 'GET',
    headers: { Authorization: `Bearer ${client.token}`, Accept: 'application/json' },
    timeoutMs: 15000,
  })
  if (!reply.status) return { status: 0, error: `Could not reach Strava: ${reply.error || 'no answer'}` }
  const until = limitsOf(reply.headers, Date.now()) || (reply.status === 429 ? nextQuarter(Date.now()) : 0)
  if (until) frameos.remember('wait', until)
  if (reply.status === 429) return { status: 429, error: slowDown(until, Date.now()) }
  if (reply.status === 401 && !retried) {
    const again = session(client.app, client.s, true)
    if (!again.token) return { status: 401, error: again.problem || 'Signed out of Strava' }
    client.token = again.token
    return call(client, path, true)
  }
  let data: any = null
  try {
    data = reply.body ? JSON.parse(reply.body) : null
  } catch (e) {
    data = null
  }
  if (reply.status >= 400) return { status: reply.status, error: apiProblem(reply.status, faultOf(data)) }
  return { status: reply.status, data }
}

function apiProblem(status: number, fault: ReturnType<typeof faultOf>) {
  if (/permission/.test(fault.field) || (status === 401 && fault.code === 'missing'))
    return 'This sign-in may not see your activities. Sign in again and leave "View data about your activities" ticked.'
  if (status === 401) return 'Strava did not take the sign-in. Sign in again.'
  if (status >= 500) return `Strava is having trouble (HTTP ${status}): the frame tries again soon.`
  return `Strava answered: ${fault.message || `HTTP ${status}`}`
}
