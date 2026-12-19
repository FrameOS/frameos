// Signing in to Bluesky with an app password.
//
// Why an app password, not "Sign in with Bluesky" (atproto OAuth): OAuth
// needs a client of its own published on the web, and every request it
// makes carries a DPoP proof, a fresh ES256 signature, which a scene's
// JavaScript has no way to make. An app password (bsky.app, Settings,
// Privacy and security, App passwords) is what third-party apps used before
// OAuth and still do: it signs in to the account without its password and
// without the email code, can do less than the password (no account
// settings, no deleting the account, direct messages only when allowed),
// and is revoked on its own.
//
// com.atproto.server.createSession is called only when no session works,
// and never twice with an account and app password Bluesky refused:
// Bluesky allows about 30 sign-ins in 5 minutes and 300 a day per account,
// and only 10 refused ones a day (`ratelimit-policy: 10;w=86400`, seen on a
// refused sign-in). A session's access token lasts a couple of hours and is
// renewed with its refresh token (com.atproto.server.refreshSession), which
// lasts about two months; the frame signs in again after that.
//
// The session is kept in a private field on the frame's disk: the account's
// DID and handle, its server (the PDS, from its DID document), and the two
// tokens. No password typed on the frame is kept.
import { API, ENTRYWAY, PLC, call, isDid } from './bluesky'

export type Session = {
  did: string
  handle: string
  // The account's own server, where its calls go, and where it signed in
  // (bsky.social for an account on Bluesky's servers; else its PDS).
  pds: string
  entry: string
  access: string
  refresh: string
  // When the access token runs out (ms).
  exp: number
  // What it was made from: the settings (with `sig` their signature) or
  // the sign-in screen, and the account as typed.
  from: 'settings' | 'frame'
  sig: string
  id: string
  at: number
  // Whether its app password may read direct messages, once known.
  chat?: boolean
}

// A signature of an account and an app password, to tell a changed one from
// the one signed in with (or refused) without keeping the password.
export function sigOf(id: string, password: string) {
  if (!id || !password) return ''
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  const text = `${id.toLowerCase()}\n${password}`
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0
  }
  return h1.toString(36) + h2.toString(36)
}

// The account as typed: a handle without its @, a DID, or an email address.
export const cleanId = (text: string) => String(text || '').trim().replace(/^@/, '').toLowerCase()
// An app password looks like xxxx-xxxx-xxxx-xxxx.
export const looksLikeAppPassword = (text: string) => /^[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/i.test(String(text || '').trim())

// When a JWT runs out (ms), from its middle part; 0 when it says nothing.
export function expOf(jwt: string): number {
  const part = String(jwt || '').split('.')[1] || ''
  const ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
  let bits = 0
  let value = 0
  let text = ''
  for (let i = 0; i < part.length; i++) {
    const n = ALPHA.indexOf(part[i] === '+' ? '-' : part[i] === '/' ? '_' : part[i])
    if (n < 0) continue
    value = (value << 6) | n
    bits += 6
    if (bits >= 8) {
      bits -= 8
      text += String.fromCharCode((value >> bits) & 0xff)
    }
  }
  try {
    const exp = Number(JSON.parse(text).exp)
    return Number.isFinite(exp) ? exp * 1000 : 0
  } catch (error) {
    return 0
  }
}

// The account's server, from its DID document.
function pdsOf(didDoc: any): string {
  const services = Array.isArray(didDoc?.service) ? didDoc.service : []
  for (const service of services) {
    if (String(service?.id || '').endsWith('#atproto_pds') && /^https:\/\/[^/]/.test(String(service.serviceEndpoint || '')))
      return String(service.serviceEndpoint).replace(/\/+$/, '')
  }
  return ''
}
const onBlueskyServers = (url: string) => /^https:\/\/[^/]+\.(bsky\.network|bsky\.social)$/i.test(url) || url === ENTRYWAY

// Where an account signs in: Bluesky's entryway for an email address, a
// bsky.social handle or an account on Bluesky's servers; else its own PDS,
// read from its DID document.
export function entryFor(id: string): { entry?: string; problem?: string } {
  if (id.indexOf('@') >= 0 || /\.bsky\.social$/.test(id)) return { entry: ENTRYWAY }
  let did = id
  if (!isDid(id)) {
    const reply = call('com.atproto.identity.resolveHandle', { handle: id }, { base: API })
    if (reply.status !== 200 || !reply.data?.did) {
      if (reply.status === 400) return { problem: `Bluesky knows no account @${id}. Check the handle, or sign in with the account's email address.` }
      return { problem: reply.status ? `Could not look up @${id} (HTTP ${reply.status}). The frame tries again soon.` : 'Could not reach Bluesky. Is the frame online?' }
    }
    did = String(reply.data.did)
  }
  const doc = did.startsWith('did:plc:')
    ? call(did, {}, { base: PLC })
    : call('did.json', {}, { base: `https://${did.slice(8).split(':').map(decodeURIComponent).join('/')}/.well-known` })
  const pds = doc.status === 200 ? pdsOf(doc.data) : ''
  if (!pds) return { problem: `Could not find the server of @${id}. The frame tries again soon.` }
  return { entry: onBlueskyServers(pds) ? ENTRYWAY : pds }
}

export type Tried = { session?: Session; problem?: string; refused?: boolean; wait?: number }

// What a refused sign-in means, in words a person reads on the frame.
function refusal(status: number, data: any, from: 'settings' | 'frame' = 'settings'): Tried {
  const error = String(data?.error || '')
  const message = String(data?.message || '')
  if (error === 'AuthFactorTokenRequired')
    return { refused: true, problem: 'This account asks for a code from email to sign in, which the frame cannot read. An app password signs in without it: make one at bsky.app/settings/app-passwords and use it here.' }
  if (error === 'AccountTakedown') return { refused: true, problem: 'Bluesky has taken this account down, so the frame cannot sign in to it.' }
  if (error === 'AccountDeactivated') return { refused: true, problem: 'This account is deactivated. Turn it back on at bsky.app, then sign in here again.' }
  if (status === 401 || error === 'AuthenticationRequired')
    return { refused: true, problem: `Bluesky did not take that account and app password (one that was revoked is refused too). Check both, or make a new one at bsky.app/settings/app-passwords.${from === 'settings' ? ' The frame does not try it again.' : ''}` }
  if (status === 429) return { problem: 'Bluesky has seen too many sign-ins for this account today. The frame waits and tries again later.' }
  if (status === 400) return { refused: true, problem: `Bluesky did not take that sign-in${message ? `: ${message.slice(0, 80)}` : ''}.` }
  if (!status) return { problem: 'Could not reach Bluesky to sign in. Is the frame online? It tries again soon.' }
  return { problem: `Bluesky could not sign in (HTTP ${status}). The frame tries again in a few minutes.` }
}

function sessionOf(data: any, entry: string, from: 'settings' | 'frame', sig: string, id: string): Session | null {
  if (!data?.accessJwt || !data?.refreshJwt || !data?.did) return null
  return {
    did: String(data.did),
    handle: String(data.handle || id),
    pds: pdsOf(data.didDoc) || entry,
    entry,
    access: String(data.accessJwt),
    refresh: String(data.refreshJwt),
    exp: expOf(String(data.accessJwt)) || Date.now() + 3600000,
    from,
    sig,
    id,
    at: Date.now(),
  }
}

// One sign-in. A deactivated account signs in but can do nothing: it is
// told as a refusal, and signed out at once.
export function signIn(id: string, password: string, from: 'settings' | 'frame'): Tried {
  const found = entryFor(id)
  if (!found.entry) return { problem: found.problem }
  const reply = call('com.atproto.server.createSession', {}, { base: `${found.entry}/xrpc`, body: { identifier: id, password: String(password).trim() } })
  if (reply.status !== 200) {
    const out = refusal(reply.status, reply.data, from)
    if (reply.status === 429) {
      const reset = Number(reply.headers?.['ratelimit-reset']) * 1000
      out.wait = reset > Date.now() ? reset : Date.now() + 3600000
    }
    frameos.log(`Bluesky: sign-in refused: HTTP ${reply.status} ${String(reply.data?.error || '')}`)
    return out
  }
  if (reply.data?.active === false) {
    const why = String(reply.data.status || '')
    const session = sessionOf(reply.data, found.entry, from, '', id)
    if (session) signOut(session)
    return refusal(401, { error: why === 'takendown' ? 'AccountTakedown' : 'AccountDeactivated' })
  }
  const session = sessionOf(reply.data, found.entry, from, from === 'settings' ? sigOf(id, password) : '', id)
  if (!session) return { problem: 'Bluesky answered the sign-in with something the frame could not read. It tries again later.' }
  frameos.log(`Bluesky: signed in as @${session.handle}`)
  return { session }
}

// A new access token from the refresh token. `gone`: the session no longer
// works (its app password revoked, or two months passed) and is let go.
export function renew(session: Session): { session?: Session; problem?: string; gone?: boolean } {
  const reply = call('com.atproto.server.refreshSession', {}, { base: `${session.entry}/xrpc`, post: true, auth: session.refresh })
  if (reply.status === 200 && reply.data?.accessJwt) {
    return {
      session: {
        ...session,
        access: String(reply.data.accessJwt),
        refresh: String(reply.data.refreshJwt || session.refresh),
        handle: String(reply.data.handle || session.handle),
        pds: pdsOf(reply.data.didDoc) || session.pds,
        exp: expOf(String(reply.data.accessJwt)) || Date.now() + 3600000,
      },
    }
  }
  const error = String(reply.data?.error || '')
  frameos.log(`Bluesky: refreshing the session failed: HTTP ${reply.status} ${error}`)
  if (error === 'AccountTakedown') return { gone: true, problem: 'Bluesky has taken this account down, so the frame signed out.' }
  if (error === 'AccountDeactivated') return { gone: true, problem: 'This account is deactivated, so the frame signed out. Turn it back on at bsky.app, then sign in here again.' }
  if (reply.status === 400 || reply.status === 401)
    return { gone: true, problem: 'The frame was signed out: its app password was revoked, or its sign-in ran out after two months. Sign in again.' }
  return { problem: reply.status === 429 ? 'Bluesky asks the frame to slow down. It tries again later.' : 'Could not reach Bluesky. Is the frame online? It tries again soon.' }
}

// Signing out: Bluesky lets the refresh token go too.
export function signOut(session: Session) {
  call('com.atproto.server.deleteSession', {}, { base: `${session.entry}/xrpc`, post: true, auth: session.refresh })
  frameos.log(`Bluesky: signed out of @${session.handle}`)
}

// Sign-ins tried, newest last: at most one a minute (a person pressing Sign
// in is not held to that), five an hour and twelve a day.
export function mayTry(tries: number[], byHand: boolean, now: number): number {
  const day = tries.filter((at) => now - at < 86400000)
  const hour = day.filter((at) => now - at < 3600000)
  const last = day.length ? day[day.length - 1] : 0
  if (day.length >= 12) return day[0] + 86400000
  if (hour.length >= 5) return hour[0] + 3600000
  if (!byHand && last && now - last < 60000) return last + 60000
  return 0
}
