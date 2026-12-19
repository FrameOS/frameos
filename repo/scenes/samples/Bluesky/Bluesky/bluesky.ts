// Talking to Bluesky. Signed out, the frame reads Bluesky's public AppView,
// which answers without an account; signed in, it reads and writes through
// the account's own server (its PDS), which passes app.bsky.* reads on to
// the AppView with the account's mutes, blocks and follows applied, and
// chat.bsky.* to Bluesky's chat service when asked by header.
//
// public.api.bsky.app is the cached endpoint Bluesky asks "public web" uses
// to call (docs.bsky.app "Rate Limits": generous limits, no sign-in). Every
// read here is one small page (10 to 25 items), cut down at once to what the
// scene draws (a post is about a kilobyte then), so nothing big stays in
// memory.
//
// Pictures come from Bluesky's own CDN at the sizes it offers: avatars as
// its 128 px thumbnail, a post's pictures as its feed thumbnail (1000 px at
// most) and, for a big panel, its full size. Each is asked for as JPEG
// (`@jpeg`), which the frame decodes a strip at a time at the size it is
// drawn; the CDN's default WebP would be decoded whole.

export const API = 'https://public.api.bsky.app/xrpc'
// Where an account on Bluesky's own servers signs in (its "entryway").
export const ENTRYWAY = 'https://bsky.social'
// Where a did:plc names its server.
export const PLC = 'https://plc.directory'
// Bluesky's chat service, named to the PDS in the atproto-proxy header.
export const CHAT = 'did:web:api.bsky.chat#bsky_chat'
export const CDN = 'https://cdn.bsky.app/img/'
export const WEB = 'https://bsky.app'
// Bluesky's own Discover feed: what the frame shows when no feed is named.
export const DISCOVER = 'at://did:plc:z72i7hdynmk6r22z27h6tvur/app.bsky.feed.generator/whats-hot'

// Labels that make a post or an account one for adults (docs.bsky.app,
// "Moderation": porn, sexual, nudity, graphic-media; nsfw, suggestive and
// gore are their older names).
export const ADULT = ['porn', 'sexual', 'nudity', 'graphic-media', 'gore', 'nsfw', 'suggestive']
const ADULT_NAME: Record<string, string> = { nsfw: 'porn', suggestive: 'sexual', gore: 'graphic-media' }
// What Bluesky's app does with each when the account has said nothing.
const ADULT_DEFAULT: Record<string, string> = { porn: 'hide', sexual: 'warn', nudity: 'ignore', 'graphic-media': 'warn' }

// ---------------------------------------------------------------- requests

export type Reply = { status: number; data?: any; error?: string; headers?: Record<string, string> }

// The query string; a list is the parameter once per value, as XRPC takes it.
export function query(values: Record<string, any>) {
  const parts: string[] = []
  for (const key of Object.keys(values)) {
    const value = values[key]
    for (const one of Array.isArray(value) ? value : [value]) {
      if (one !== undefined && one !== null && one !== '') parts.push(`${key}=${encodeURIComponent(String(one))}`)
    }
  }
  return parts.join('&')
}

// Where the calls go: the public AppView, or the account's PDS with its
// token. `renew` gets a new token when Bluesky says the one sent ran out.
type Link = { base: string; token: string; renew: null | (() => string) }
let link: Link = { base: API, token: '', renew: null }
export function useLink(pds: string, token: string, renew: null | (() => string)) {
  link = pds && token ? { base: `${pds}/xrpc`, token, renew } : { base: API, token: '', renew: null }
}
export const signedIn = () => !!link.token

export type CallOptions = {
  // A POST with this body (as JSON); `post` a POST with none.
  body?: any
  post?: boolean
  // Another server (a sign-in, a DID document), and the token to send there.
  base?: string
  auth?: string | false
  // The service the PDS passes the call on to (the chat's).
  proxy?: string
}
const hostOf = (base: string) => (/^[a-z]+:\/\/([^/]+)/i.exec(base) || [])[1] || base

// One call. Never throws: a failure is its status (0 when nothing answered)
// and the reason. After a server asked the frame to slow down, nothing is
// sent to it until the time it named (an hour at most). A token that ran
// out is renewed once and the call made again.
export function call(method: string, params: Record<string, any> = {}, options: CallOptions = {}): Reply {
  const base = options.base || link.base
  const slowKey = `slow:${hostOf(base)}`
  const slow = Number(frameos.recall(slowKey) || 0)
  if (slow > Date.now()) return { status: 429, data: null, headers: { 'ratelimit-reset': String(Math.ceil(slow / 1000)) } }
  const token = options.auth === false ? '' : typeof options.auth === 'string' ? options.auth : options.base ? '' : link.token
  const send = (bearer: string) => {
    const qs = query(params)
    const url = `${base}/${method}${qs ? `?${qs}` : ''}`
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (bearer) headers.Authorization = `Bearer ${bearer}`
    if (options.proxy) headers['atproto-proxy'] = options.proxy
    const request: any = { method: options.body !== undefined || options.post ? 'POST' : 'GET', headers, timeoutMs: 15000 }
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json'
      request.body = JSON.stringify(options.body)
    }
    try {
      return frameos.httpRequest(url, request)
    } catch (error) {
      return { status: 0, error: String((error && error.message) || error) }
    }
  }
  let reply: any = send(token)
  // A token that ran out (400 ExpiredToken), or one the server no longer
  // takes (401: its key changed), is renewed once; a 400 InvalidToken is a
  // token that may not do this (chat without the right app password).
  const body = String((reply && reply.body) || '')
  const stale = reply && (reply.status === 400 || reply.status === 401) && /"ExpiredToken"/.test(body)
  const refused = reply && reply.status === 401 && /"(InvalidToken|AuthMissing|AuthRequired)"/.test(body)
  if (reply && token && !options.auth && link.renew && (stale || refused)) {
    const fresh = link.renew()
    if (fresh) reply = send(fresh)
  }
  if (!reply || !reply.status) {
    const error = String((reply && reply.error) || 'no answer')
    frameos.log(`Bluesky: ${method} failed: ${error}`)
    return { status: 0, error }
  }
  let data: any = null
  try {
    data = reply.body ? JSON.parse(reply.body) : null
  } catch (error) {
    data = null
  }
  const headers = reply.headers || {}
  if (reply.status === 429) {
    const reset = Number(headers['ratelimit-reset']) * 1000
    const until = reset > Date.now() ? reset : Date.now() + 5 * 60000
    frameos.remember(slowKey, Math.min(until, Date.now() + 3600000))
  }
  return { status: reply.status, data, headers }
}

// What went wrong, in words a person reads on the frame.
export function problemOf(reply: Reply, what = ''): string {
  const message = String(reply.data?.message || '')
  const error = String(reply.data?.error || '')
  if (!reply.status) {
    const why = String(reply.error || '')
    if (/^Local network access is off/i.test(why))
      return 'This frame may not reach the network the scene asked for: turn on "Local network access" in the frame\'s settings.'
    if (/timed? ?out/i.test(why)) return 'Bluesky did not answer in time. The frame tries again soon.'
    return 'Could not reach Bluesky. Is the frame online? It tries again soon.'
  }
  if (reply.status === 429) {
    const reset = Number(reply.headers?.['ratelimit-reset'])
    // An hour at most, as the wait kept above.
    const minutes = Number.isFinite(reset) && reset > 0 ? Math.min(60, Math.max(1, Math.ceil((reset * 1000 - Date.now()) / 60000))) : 5
    return `Bluesky asks the frame to slow down. It tries again in ${minutes} minute${minutes === 1 ? '' : 's'}.`
  }
  if (error === 'AccountTakedown') return 'Bluesky has taken this account down. Its posts can still be read signed out.'
  if (error === 'AccountDeactivated') return 'This account is deactivated. Turn it back on at bsky.app to use it here.'
  if (error === 'BlockedActor' || error === 'BlockedByActor') return 'One of you blocked the other, so Bluesky does not show this.'
  if (reply.status === 400 && /profile not found|resolve handle|could not find user|actor not found/i.test(message))
    return `No Bluesky account ${what || 'by that name'}.`
  if (reply.status === 400 && /could not find feed|feed not found|unknown feed/i.test(message))
    return `Bluesky has no such feed${what ? ` (${what})` : ''}.`
  if (reply.status === 400 && /list not found|could not find list/i.test(message)) return `Bluesky has no such list${what ? ` (${what})` : ''}.`
  if (reply.status === 400 && /not found/i.test(message)) return `Bluesky could not find ${what || 'that'}.`
  if (reply.status === 401 || reply.status === 403) return signedIn() ? 'Bluesky did not let this account do that.' : 'Bluesky shows that only to people signed in.'
  if (reply.status >= 500) return `Bluesky is having trouble (HTTP ${reply.status}). The frame tries again in a few minutes.`
  return `Bluesky answered HTTP ${reply.status}${message ? `: ${message.slice(0, 80)}` : ''}.`
}

// ---------------------------------------------------------------- feeds

// One line of the Feeds setting, understood: the account's Following
// timeline (`following`), its notifications, a person's posts (`author`), a
// feed (`feed`, an at:// URI of a feed generator), a list's posts (`list`),
// today's trending topics (`trending`), or a line that is none of these.
export type Source = {
  kind: 'following' | 'notifications' | 'author' | 'feed' | 'list' | 'trending' | 'bad'
  // A handle or DID (author), or an at:// URI (feed, list) whose authority may
  // still be a handle (resolved before it is read).
  ref: string
  // What the tab says before Bluesky has told the frame a name.
  label: string
  line: string
}

const HANDLE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i
const DID = /^did:(plc|web):[a-z0-9._:%-]+$/i
export const isActor = (text: string) => DID.test(text) || (HANDLE.test(text) && /\.[a-z]{2,}$/i.test(text))
export const isDid = (text: string) => DID.test(text)

export function sourceOf(line: string): Source {
  const text = line.trim().replace(/^@/, '')
  const lower = text.toLowerCase()
  if (lower === 'discover' || lower === 'whats-hot') return { kind: 'feed', ref: DISCOVER, label: 'Discover', line }
  if (lower === 'trending') return { kind: 'trending', ref: 'trending', label: 'Trending', line }
  if (lower === 'following' || lower === 'timeline') return { kind: 'following', ref: 'following', label: 'Following', line }
  if (lower === 'notifications') return { kind: 'notifications', ref: 'notifications', label: 'Notifications', line }
  const link = /^(?:https?:\/\/)?(?:www\.)?bsky\.app\/profile\/([^/?#\s]+)(?:\/(feed|lists|post)\/([^/?#\s]+))?\/?(?:[?#].*)?$/i.exec(text)
  if (link) {
    const actor = decodeURIComponent(link[1])
    if (link[2] === 'feed') return { kind: 'feed', ref: `at://${actor}/app.bsky.feed.generator/${link[3]}`, label: link[3], line }
    if (link[2] === 'lists') return { kind: 'list', ref: `at://${actor}/app.bsky.graph.list/${link[3]}`, label: 'List', line }
    if (link[2] === 'post') return { kind: 'bad', ref: '', label: 'A post', line }
    if (isActor(actor)) return { kind: 'author', ref: actor, label: `@${actor}`, line }
  }
  const at = /^at:\/\/([^/\s]+)(?:\/([a-z.]+)\/([^/\s]+))?$/i.exec(text)
  if (at) {
    if (!at[2]) return isActor(at[1]) ? { kind: 'author', ref: at[1], label: `@${at[1]}`, line } : { kind: 'bad', ref: '', label: 'Not a feed', line }
    if (at[2] === 'app.bsky.feed.generator') return { kind: 'feed', ref: text, label: at[3], line }
    if (at[2] === 'app.bsky.graph.list') return { kind: 'list', ref: text, label: 'List', line }
    return { kind: 'bad', ref: '', label: 'Not a feed', line }
  }
  if (isActor(text)) return { kind: 'author', ref: text, label: `@${text}`, line }
  return { kind: 'bad', ref: '', label: 'Not a feed', line }
}

// The Feeds setting, a line each (at most 8); empty when it names none.
export function linesOf(text: string): Source[] {
  const lines = String(text || '')
    .split(/\r?\n|,/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
  return lines.map(sourceOf).slice(0, 8)
}
// The tabs: the Feeds setting's lines; else the account's pinned feeds and
// lists (Following first, where it is pinned); else Discover.
export function sourcesOf(text: string, pinned?: Saved[] | null): Source[] {
  const lines = linesOf(text)
  if (lines.length) return lines
  if (pinned && pinned.length) {
    const tabs: Source[] = []
    for (const one of pinned) {
      if (one.t === 'timeline') tabs.push({ kind: 'following', ref: 'following', label: 'Following', line: '' })
      else if (one.t === 'feed' && atParts(one.v)) tabs.push({ kind: 'feed', ref: one.v, label: one.v === DISCOVER ? 'Discover' : atParts(one.v)!.rkey, line: '' })
      else if (one.t === 'list' && atParts(one.v)) tabs.push({ kind: 'list', ref: one.v, label: 'List', line: '' })
    }
    if (tabs.length) return tabs.slice(0, 8)
  }
  if (pinned) return [{ kind: 'following', ref: 'following', label: 'Following', line: '' }]
  return [{ kind: 'feed', ref: DISCOVER, label: 'Discover', line: '' }]
}

// An at:// URI's parts.
export function atParts(uri: string) {
  const found = /^at:\/\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(uri || '')
  return found ? { authority: found[1], collection: found[2], rkey: found[3] } : null
}

// A handle as its DID, one request (kept by the caller).
export function resolveHandle(handle: string): { did?: string; problem?: string } {
  if (DID.test(handle)) return { did: handle }
  const reply = call('com.atproto.identity.resolveHandle', { handle }, { base: API })
  if (reply.status === 200 && reply.data?.did) return { did: String(reply.data.did) }
  return { problem: problemOf(reply, `@${handle}`) }
}

// What a link someone pasted into the "Open" setting points at: a post (its
// at:// URI, the author maybe still a handle), a person, a feed, or (any
// other words) a search.
export type Target = { kind: 'post' | 'profile' | 'feed' | 'list' | 'search'; ref: string; actor?: string; rkey?: string }
export function targetOf(text: string): Target | null {
  const raw = String(text || '').trim()
  const clean = raw.replace(/^@/, '')
  if (!clean) return null
  const post = /^(?:https?:\/\/)?(?:www\.)?bsky\.app\/profile\/([^/?#\s]+)\/post\/([^/?#\s]+)/i.exec(clean)
  if (post) return { kind: 'post', ref: `at://${decodeURIComponent(post[1])}/app.bsky.feed.post/${post[2]}`, actor: decodeURIComponent(post[1]), rkey: post[2] }
  const at = /^at:\/\/([^/\s]+)\/app\.bsky\.feed\.post\/([^/\s]+)$/i.exec(clean)
  if (at) return { kind: 'post', ref: clean, actor: at[1], rkey: at[2] }
  const source = sourceOf(clean)
  if (source.kind === 'author') return { kind: 'profile', ref: source.ref }
  if (source.kind === 'feed' || source.kind === 'list') return { kind: source.kind, ref: source.ref }
  if (/^https?:\/\//i.test(clean) || /^at:\/\//i.test(clean)) return null
  return { kind: 'search', ref: raw.slice(0, 200) }
}

// ---------------------------------------------------------------- what is shown

// The account's (or, signed out, the frame's) rules for what to leave out:
// whether anything for adults may show, what each adult label does (hide,
// warn: the pictures hidden, show), muted words, posts the account hid.
export type Muted = { v: string; tag: boolean; others: boolean }
export type Mod = { adult: boolean; labels: Record<string, string>; muted: Muted[]; hidden: string[]; signedIn: boolean }
export const modOf = (adult: boolean, prefs?: Prefs | null, signedIn = false): Mod => ({
  adult: adult && (prefs ? prefs.adult : true),
  labels: prefs ? prefs.labels : adult ? { porn: 'show', sexual: 'show', nudity: 'show', 'graphic-media': 'show' } : {},
  muted: prefs ? prefs.muted : [],
  hidden: prefs ? prefs.hidden : [],
  signedIn,
})

// A person as the scene draws them: DID, handle, name, avatar (the 128 px
// thumbnail's address).
export type Person = { d: string; h: string; n: string; v: string }
// A piece of a post's text: plain, a link (`l`, its address), a mention
// (`m`, the DID) or a tag (`t`).
export type Piece = [string, '' | 'l' | 'm' | 't', string?]
export type Picture = { s: string; w: number; h: number; alt: string; video?: boolean }
export type Card = { u: string; t: string; d: string; s: string }
// A post quoted in another: the same as a post, its own embeds left to one
// picture, or why it is not shown (`gone`).
export type Quote = { u: string; a: Person; p: Piece[]; at: number; i: Picture[]; x?: Card; gone?: string; feed?: { n: string; by: string; u: string } }
export type Ref = { u: string; c: string }
export type Post = {
  u: string
  // Its CID (what a like, a repost or a reply names with the URI).
  c?: string
  a: Person
  p: Piece[]
  at: number
  i: Picture[]
  x?: Card
  q?: Quote
  n: [number, number, number, number]
  // Reposted by (a name); replying to (a handle); a content warning.
  r?: string
  to?: string
  w?: boolean
  // The thread it answers (the root), for a reply to it.
  rt?: Ref
  // The account's like and repost of it (their records' URIs).
  lk?: string
  rp?: string
}

// The CDN address at one of its sizes, as JPEG. Anything else stays as it is.
export function sized(url: string, preset: string) {
  if (!url || url.indexOf(CDN) !== 0) return url || ''
  const rest = url.slice(CDN.length)
  const parts = rest.split('/')
  if (parts.length < 4) return url
  parts[0] = preset
  const joined = parts.join('/')
  return CDN + (joined.indexOf('@') > 0 ? joined.replace(/@[a-z]+$/, '@jpeg') : `${joined}@jpeg`)
}

function labelValues(list: any): string[] {
  return Array.isArray(list) ? list.map((label) => String(label?.val || '')).filter(Boolean) : []
}
// Every label on a post and its author: the moderation service's, the
// author's own on the record and on the profile.
export function labelsOf(post: any): string[] {
  return [
    ...labelValues(post?.labels),
    ...labelValues(post?.record?.labels?.values),
    ...labelValues(post?.value?.labels?.values),
    ...labelValues(post?.author?.labels),
  ]
}
// Why a post or an account is not shown on the frame ('' when it is, 'warn'
// when it is with its pictures hidden): `!hide` (Bluesky's moderation took
// it down), `!no-unauthenticated` (its author asked to be seen only by
// people signed in, which the frame is not when signed out), a label for
// adults the rules hide.
export function hiddenBy(labels: string[], mod: Mod | boolean): string {
  const rules = typeof mod === 'boolean' ? modOf(mod) : mod
  if (labels.indexOf('!hide') >= 0) return 'hidden'
  if (labels.indexOf('!no-unauthenticated') >= 0 && !rules.signedIn) return 'signedIn'
  let warn = labels.indexOf('!warn') >= 0
  for (const label of labels) {
    if (ADULT.indexOf(label) < 0) continue
    if (!rules.adult) return 'adult'
    const name = ADULT_NAME[label] || label
    const seen = rules.labels[name] || ADULT_DEFAULT[name] || 'warn'
    if (seen === 'hide') return 'adult'
    if (seen === 'warn') warn = true
  }
  return warn ? 'warn' : ''
}

// A muted word in a post's text or tags (a word as a whole word, a phrase
// anywhere, a tag-only one among its tags).
export function mutedIn(text: string, tags: string[], mod: Mod, following: boolean): boolean {
  if (!mod.muted.length) return false
  const lower = text.toLowerCase()
  const tagSet = tags.map((tag) => tag.toLowerCase().replace(/^#/, ''))
  for (const word of mod.muted) {
    if (word.others && following) continue
    const v = word.v.replace(/^#/, '')
    if (tagSet.indexOf(v) >= 0) return true
    if (word.tag) continue
    if (/\s/.test(v) || !/^[\p{L}\p{N}_-]+$/u.test(v)) {
      if (lower.indexOf(v) >= 0) return true
    } else {
      const at = lower.indexOf(v)
      if (at >= 0 && new RegExp(`(^|[^\\p{L}\\p{N}_])${v.replace(/[-]/g, '\\-')}($|[^\\p{L}\\p{N}_])`, 'u').test(lower)) return true
    }
  }
  return false
}

export function personOf(author: any): Person {
  return {
    d: String(author?.did || ''),
    h: String(author?.handle || ''),
    n: String(author?.displayName || '').trim(),
    v: author?.avatar ? sized(String(author.avatar), 'avatar_thumbnail') : '',
  }
}

// The text cut at its facets. Bluesky counts a facet's start and end in
// UTF-8 bytes; JavaScript's strings count UTF-16 units, so the bytes are
// counted along the text once.
export function piecesOf(text: string, facets: any): Piece[] {
  const marks: { from: number; to: number; kind: 'l' | 'm' | 't'; value: string }[] = []
  for (const facet of Array.isArray(facets) ? facets : []) {
    const from = Number(facet?.index?.byteStart)
    const to = Number(facet?.index?.byteEnd)
    const feature = Array.isArray(facet?.features) ? facet.features[0] || {} : {}
    const type = String(feature.$type || '')
    if (!(to > from) || !Number.isFinite(from)) continue
    if (type.endsWith('#link')) marks.push({ from, to, kind: 'l', value: String(feature.uri || '') })
    else if (type.endsWith('#mention')) marks.push({ from, to, kind: 'm', value: String(feature.did || '') })
    else if (type.endsWith('#tag')) marks.push({ from, to, kind: 't', value: String(feature.tag || '') })
  }
  if (!marks.length) return text ? [[text, '']] : []
  marks.sort((a, b) => a.from - b.from)
  // The UTF-16 index of each byte offset a facet names.
  const wanted: Record<number, number> = {}
  for (const mark of marks) {
    wanted[mark.from] = -1
    wanted[mark.to] = -1
  }
  let bytes = 0
  let index = 0
  while (index <= text.length) {
    if (wanted[bytes] === -1) wanted[bytes] = index
    if (index === text.length) break
    const code = text.codePointAt(index) || 0
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
    index += code >= 0x10000 ? 2 : 1
  }
  const pieces: Piece[] = []
  let at = 0
  for (const mark of marks) {
    const from = wanted[mark.from]
    const to = wanted[mark.to]
    if (from < at || to <= from || to > text.length) continue
    if (from > at) pieces.push([text.slice(at, from), ''])
    pieces.push([text.slice(from, to), mark.kind, mark.value])
    at = to
  }
  if (at < text.length) pieces.push([text.slice(at), ''])
  return pieces
}
export const plainOf = (pieces: Piece[]) => pieces.map((piece) => piece[0]).join('')

const num = (value: any) => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
function timeOf(record: any, indexedAt: any) {
  const made = Date.parse(String(record?.createdAt || ''))
  const seen = Date.parse(String(indexedAt || ''))
  if (Number.isFinite(made) && Number.isFinite(seen)) return Math.min(made, seen)
  return Number.isFinite(made) ? made : Number.isFinite(seen) ? seen : 0
}

// A post's pictures, link card and video, from its embed view.
function mediaOf(embed: any): { i: Picture[]; x?: Card } {
  const type = String(embed?.$type || '')
  if (type === 'app.bsky.embed.images#view') {
    const images = Array.isArray(embed.images) ? embed.images.slice(0, 4) : []
    return {
      i: images.map((image) => ({
        s: String(image.thumb || ''),
        w: num(image.aspectRatio?.width) || 1,
        h: num(image.aspectRatio?.height) || 1,
        alt: String(image.alt || '').slice(0, 300),
      })),
    }
  }
  if (type === 'app.bsky.embed.video#view') {
    return { i: embed.thumbnail ? [{ s: String(embed.thumbnail), w: num(embed.aspectRatio?.width) || 16, h: num(embed.aspectRatio?.height) || 9, alt: String(embed.alt || '').slice(0, 300), video: true }] : [] }
  }
  if (type === 'app.bsky.embed.external#view' && embed.external?.uri) {
    const external = embed.external
    return { i: [], x: { u: String(external.uri), t: String(external.title || '').slice(0, 200), d: String(external.description || '').slice(0, 300), s: String(external.thumb || '') } }
  }
  return { i: [] }
}

// A quoted record (`app.bsky.embed.record#view`'s `record`).
function quoteOf(record: any, mod: Mod): Quote | undefined {
  if (!record) return undefined
  const type = String(record.$type || '')
  const blank = { u: String(record.uri || ''), a: { d: '', h: '', n: '', v: '' }, p: [] as Piece[], at: 0, i: [] as Picture[] }
  if (type === 'app.bsky.embed.record#viewNotFound') return { ...blank, gone: 'The quoted post was deleted.' }
  if (type === 'app.bsky.embed.record#viewBlocked') return { ...blank, gone: 'The quoted post is not shown.' }
  if (type === 'app.bsky.embed.record#viewDetached') return { ...blank, gone: 'Its author took the quote off this post.' }
  if (type === 'app.bsky.feed.defs#generatorView')
    return { ...blank, feed: { n: String(record.displayName || 'A feed'), by: String(record.creator?.handle || ''), u: String(record.uri || '') } }
  if (type !== 'app.bsky.embed.record#viewRecord') return undefined
  const why = hiddenBy(labelsOf(record), mod)
  if (why && why !== 'warn')
    return { ...blank, gone: why === 'adult' ? 'The quoted post is labeled for adults.' : why === 'signedIn' ? 'Its author shows the quoted post only to people signed in.' : 'The quoted post is not shown here.' }
  const embeds = Array.isArray(record.embeds) ? record.embeds : []
  let media: { i: Picture[]; x?: Card } = { i: [] }
  for (const embed of embeds) {
    const type = String(embed?.$type || '')
    const found = type === 'app.bsky.embed.recordWithMedia#view' ? mediaOf(embed.media) : mediaOf(embed)
    if (found.i.length || found.x) {
      media = found
      break
    }
  }
  return {
    u: String(record.uri || ''),
    a: personOf(record.author),
    p: piecesOf(String(record.value?.text || '').slice(0, 600), record.value?.facets),
    at: timeOf(record.value, record.indexedAt),
    i: why === 'warn' ? [] : media.i.slice(0, 1),
    x: media.x,
  }
}

// Why a post view is left out ('' when it is shown, 'warn' when its pictures
// are): its labels, its author muted or blocked, a muted word, hidden.
export function leftOut(post: any, mod: Mod): string {
  const why = hiddenBy(labelsOf(post), mod)
  if (why && why !== 'warn') return why
  const viewer = post?.author?.viewer || {}
  if (viewer.muted || viewer.blocking || viewer.blockedBy) return 'muted'
  if (mod.hidden.length && mod.hidden.indexOf(String(post?.uri || '')) >= 0) return 'muted'
  if (mod.muted.length) {
    const record = post?.record || {}
    const tags = [...(Array.isArray(record.tags) ? record.tags : [])]
    for (const facet of Array.isArray(record.facets) ? record.facets : []) {
      for (const feature of Array.isArray(facet?.features) ? facet.features : []) if (feature?.tag) tags.push(String(feature.tag))
    }
    if (mutedIn(String(record.text || ''), tags, mod, !!viewer.following)) return 'muted'
  }
  return why
}

// A post view (`app.bsky.feed.defs#postView`) cut to what the scene draws,
// or null when it is not to be shown.
export function postOf(post: any, mod: Mod | boolean): Post | null {
  const rules = typeof mod === 'boolean' ? modOf(mod) : mod
  if (!post || !post.uri || !post.author) return null
  const why = leftOut(post, rules)
  if (why && why !== 'warn') return null
  const embed = post.embed || {}
  const type = String(embed.$type || '')
  let media: { i: Picture[]; x?: Card } = { i: [] }
  let quote: Quote | undefined
  if (type === 'app.bsky.embed.recordWithMedia#view') {
    media = mediaOf(embed.media)
    quote = quoteOf(embed.record?.record, rules)
  } else if (type === 'app.bsky.embed.record#view') quote = quoteOf(embed.record, rules)
  else media = mediaOf(embed)
  const out: Post = {
    u: String(post.uri),
    a: personOf(post.author),
    p: piecesOf(String(post.record?.text || ''), post.record?.facets),
    at: timeOf(post.record, post.indexedAt),
    i: media.i,
    n: [num(post.replyCount), num(post.repostCount), num(post.likeCount), num(post.quoteCount)],
  }
  if (post.cid) out.c = String(post.cid)
  if (media.x) out.x = media.x
  if (quote) out.q = quote
  if (why === 'warn') out.w = true
  const root = post.record?.reply?.root
  if (root?.uri && root?.cid) out.rt = { u: String(root.uri), c: String(root.cid) }
  if (post.viewer?.like) out.lk = String(post.viewer.like)
  if (post.viewer?.repost) out.rp = String(post.viewer.repost)
  return out
}

// A feed's item: the post, who reposted it, whom it answers.
export function itemOf(item: any, mod: Mod | boolean): Post | null {
  const rules = typeof mod === 'boolean' ? modOf(mod) : mod
  const post = postOf(item?.post, rules)
  if (!post) return null
  const reason = item?.reason
  if (String(reason?.$type || '').endsWith('#reasonRepost')) {
    const why = hiddenBy(labelValues(reason.by?.labels), rules)
    if (why && why !== 'warn') return null
    post.r = String(reason.by?.displayName || reason.by?.handle || 'someone').trim()
  }
  const parent = item?.reply?.parent
  if (parent?.author?.handle) post.to = String(parent.author.handle)
  else if (item?.post?.record?.reply) post.to = '?'
  return post
}

// ---------------------------------------------------------------- reading

export type Page = { posts: Post[]; cursor: string; hidden: number }

function pageOf(feed: any[], cursor: any, mod: Mod, item = true): Page {
  const posts: Post[] = []
  let hidden = 0
  for (const each of feed) {
    const post = item ? itemOf(each, mod) : postOf(each, mod)
    if (post) posts.push(post)
    else hidden++
  }
  return { posts, cursor: String(cursor || ''), hidden }
}

// One page of a feed, a person's posts, a list or the account's Following
// timeline (`source.ref` resolved to a DID where it is a feed or a list).
export function readPage(source: { kind: string; ref: string }, cursor: string, limit: number, mod: Mod | boolean): { page?: Page; problem?: string } {
  const rules = typeof mod === 'boolean' ? modOf(mod) : mod
  const reply =
    source.kind === 'following'
      ? call('app.bsky.feed.getTimeline', { limit, cursor })
      : source.kind === 'author'
        ? call('app.bsky.feed.getAuthorFeed', { actor: source.ref, limit, cursor, filter: 'posts_and_author_threads' })
        : source.kind === 'list'
          ? call('app.bsky.feed.getListFeed', { list: source.ref, limit, cursor })
          : call('app.bsky.feed.getFeed', { feed: source.ref, limit, cursor })
  if (reply.status !== 200 || !Array.isArray(reply.data?.feed)) {
    const what = source.kind === 'author' ? `@${source.ref}` : ''
    return { problem: problemOf(reply, what) }
  }
  return { page: pageOf(reply.data.feed, reply.data.cursor, rules) }
}

// Posts that say these words, the most liked first. Signed out, Bluesky
// answers this only to people signed in.
export function readSearch(q: string, cursor: string, limit: number, mod: Mod, latest = false): { page?: Page; problem?: string } {
  const reply = call('app.bsky.feed.searchPosts', { q, limit, cursor, sort: latest ? 'latest' : 'top' })
  if (reply.status !== 200 || !Array.isArray(reply.data?.posts)) {
    if (!signedIn() && (reply.status === 401 || reply.status === 403)) return { problem: 'Searching posts needs the frame signed in to Bluesky. People can be found signed out.' }
    return { problem: problemOf(reply) }
  }
  return { page: pageOf(reply.data.posts, reply.data.cursor, mod, false) }
}

// People whose name or handle says these words.
export type Someone = Person & { bio: string; fw: string; me?: boolean }
export function readPeople(q: string, limit: number, mod: Mod): { people?: Someone[]; problem?: string } {
  const reply = call('app.bsky.actor.searchActors', { q, limit })
  if (reply.status !== 200 || !Array.isArray(reply.data?.actors)) return { problem: problemOf(reply) }
  const people: Someone[] = []
  for (const actor of reply.data.actors) {
    const why = hiddenBy(labelValues(actor.labels), mod)
    if ((why && why !== 'warn') || actor.viewer?.blocking || actor.viewer?.blockedBy) continue
    people.push({ ...personOf(actor), bio: String(actor.description || '').replace(/\s+/g, ' ').trim().slice(0, 200), fw: String(actor.viewer?.following || '') })
  }
  return { people }
}

// A post and the posts around it: up to four it answers, the replies to it.
// `under`: a reply's own first answer (the thread's author's, else the
// most liked), shown under it as Bluesky's app shows a conversation.
export type Thread = { parents: Post[]; post: Post | null; replies: Post[]; under?: Record<string, Post>; gone?: string; hidden: number }
export function readThread(uri: string, mod: Mod | boolean): { thread?: Thread; problem?: string } {
  const rules = typeof mod === 'boolean' ? modOf(mod) : mod
  const reply = call('app.bsky.feed.getPostThread', { uri, depth: 2, parentHeight: 4 })
  if (reply.status === 400 && /not found/i.test(String(reply.data?.message || '')))
    return { thread: { parents: [], post: null, replies: [], gone: 'This post was deleted.', hidden: 0 } }
  if (reply.status !== 200 || !reply.data?.thread) return { problem: problemOf(reply, 'that post') }
  const top = reply.data.thread
  const type = String(top.$type || '')
  if (type.endsWith('#notFoundPost')) return { thread: { parents: [], post: null, replies: [], gone: 'This post was deleted.', hidden: 0 } }
  if (type.endsWith('#blockedPost')) return { thread: { parents: [], post: null, replies: [], gone: 'This post is not shown.', hidden: 0 } }
  const post = postOf(top.post, rules)
  if (!post) {
    const why = leftOut(top.post, rules)
    return { thread: { parents: [], post: null, replies: [], gone: goneWords(why), hidden: 1 } }
  }
  const parents: Post[] = []
  let parent = top.parent
  while (parent && parents.length < 4) {
    const shown = String(parent.$type || '').endsWith('#threadViewPost') ? postOf(parent.post, rules) : null
    if (shown) parents.unshift(shown)
    parent = parent.parent
  }
  let hidden = 0
  const replies: Post[] = []
  const author = post.a.d
  // The author's own answers first, then the most liked, as Bluesky's app
  // sorts a thread.
  const order = (a: Post, b: Post) => (a.a.d === author ? 0 : 1) - (b.a.d === author ? 0 : 1) || b.n[2] - a.n[2]
  const under: Record<string, Post> = {}
  const all = Array.isArray(top.replies) ? top.replies : []
  for (const each of all) {
    if (!String(each?.$type || '').endsWith('#threadViewPost')) continue
    const shown = postOf(each.post, rules)
    if (!shown) {
      hidden++
      continue
    }
    replies.push(shown)
    const answers: Post[] = []
    for (const sub of Array.isArray(each.replies) ? each.replies : []) {
      const one = String(sub?.$type || '').endsWith('#threadViewPost') ? postOf(sub.post, rules) : null
      if (one) answers.push(one)
    }
    if (answers.length) under[shown.u] = answers.sort(order)[0]
  }
  replies.sort(order)
  return { thread: { parents, post, replies: replies.slice(0, 25), under, hidden } }
}
export function goneWords(why: string) {
  if (why === 'adult') return 'This is labeled for adults, which this frame does not show. The Adult content setting changes that.'
  if (why === 'signedIn') return 'This person asks to be seen only by people signed in to Bluesky, so the frame leaves them out.'
  if (why === 'hidden') return 'Bluesky has taken this down.'
  if (why === 'muted') return 'The account muted or blocked this, or hid it.'
  return 'This is not shown.'
}

// A person's profile, cut to what the scene draws; with the account signed
// in, whether it follows them (its follow record's URI) and they it.
export type Profile = {
  d: string
  h: string
  n: string
  v: string
  big: string
  banner: string
  bio: string
  followers: number
  follows: number
  posts: number
  gone?: string
  fw?: string
  fb?: boolean
}
export function readProfile(actor: string, mod: Mod | boolean): { profile?: Profile; problem?: string } {
  const rules = typeof mod === 'boolean' ? modOf(mod) : mod
  const reply = call('app.bsky.actor.getProfile', { actor })
  if (reply.status !== 200 || !reply.data?.did) return { problem: problemOf(reply, `@${actor}`) }
  const data = reply.data
  let why = hiddenBy(labelValues(data.labels), rules)
  if (why === 'warn') why = ''
  if (data.viewer?.blocking || data.viewer?.blockedBy) why = 'blocked'
  return {
    profile: {
      d: String(data.did),
      h: String(data.handle || actor),
      n: String(data.displayName || '').trim(),
      v: data.avatar ? sized(String(data.avatar), 'avatar_thumbnail') : '',
      big: data.avatar ? sized(String(data.avatar), 'avatar') : '',
      banner: !why && data.banner ? sized(String(data.banner), 'banner') : '',
      bio: why ? '' : String(data.description || '').slice(0, 400),
      followers: num(data.followersCount),
      follows: num(data.followsCount),
      posts: num(data.postsCount),
      gone: why === 'blocked' ? 'One of you blocked the other.' : why ? goneWords(why) : undefined,
      fw: data.viewer?.following ? String(data.viewer.following) : undefined,
      fb: data.viewer?.followedBy ? true : undefined,
    },
  }
}

// Names for the tabs: every feed's in one request, every person's in
// another, a list's one each. Keyed by what the tab reads.
export type Name = { n: string; v: string }
export function readNames(feeds: string[], actors: string[], lists: string[]): { names: Record<string, Name>; problem?: string } {
  const names: Record<string, Name> = {}
  let problem = ''
  if (feeds.length) {
    const reply = call('app.bsky.feed.getFeedGenerators', { feeds: feeds.slice(0, 8) })
    if (reply.status === 200 && Array.isArray(reply.data?.feeds)) {
      for (const view of reply.data.feeds) names[String(view.uri)] = { n: String(view.displayName || '').trim(), v: view.avatar ? sized(String(view.avatar), 'avatar_thumbnail') : '' }
    } else problem = problemOf(reply)
  }
  if (actors.length) {
    const reply = call('app.bsky.actor.getProfiles', { actors: actors.slice(0, 8) })
    if (reply.status === 200 && Array.isArray(reply.data?.profiles)) {
      for (const view of reply.data.profiles) {
        const name = { n: String(view.displayName || view.handle || '').trim(), v: view.avatar ? sized(String(view.avatar), 'avatar_thumbnail') : '' }
        names[String(view.did)] = name
        names[String(view.handle || '').toLowerCase()] = name
      }
    } else problem = problem || problemOf(reply)
  }
  for (const list of lists.slice(0, 4)) {
    const reply = call('app.bsky.graph.getList', { list, limit: 1 })
    if (reply.status === 200 && reply.data?.list) names[list] = { n: String(reply.data.list.name || '').trim(), v: reply.data.list.avatar ? sized(String(reply.data.list.avatar), 'avatar_thumbnail') : '' }
  }
  return { names, problem: problem || undefined }
}

// Today's trending topics, each with the feed of its posts.
export type Topic = { n: string; d: string; feed: string }
export function readTrending(): { topics?: Topic[]; problem?: string } {
  const reply = call('app.bsky.unspecced.getTrendingTopics', { limit: 12 })
  if (reply.status !== 200 || !Array.isArray(reply.data?.topics)) return { problem: problemOf(reply) }
  const topics: Topic[] = []
  for (const topic of reply.data.topics) {
    const link = /^\/profile\/([^/]+)\/feed\/([^/?#]+)/.exec(String(topic.link || ''))
    if (!link) continue
    topics.push({
      n: String(topic.displayName || topic.topic || '').trim(),
      d: String(topic.description || '').trim().slice(0, 200),
      feed: `at://${link[1]}/app.bsky.feed.generator/${link[2]}`,
    })
  }
  return { topics }
}

// ---------------------------------------------------------------- the account

// What the account keeps in Bluesky's app, cut to what the frame uses: its
// pinned and saved feeds and lists (in order), whether it shows adult
// content, what each adult label does, its muted words (those not run out)
// and the posts it hid.
export type Saved = { t: string; v: string; p: boolean }
export type Prefs = { saved: Saved[]; adult: boolean; labels: Record<string, string>; muted: Muted[]; hidden: string[] }
export function readPrefs(): { prefs?: Prefs; problem?: string } {
  const reply = call('app.bsky.actor.getPreferences')
  if (reply.status !== 200 || !Array.isArray(reply.data?.preferences)) return { problem: problemOf(reply) }
  const prefs: Prefs = { saved: [], adult: false, labels: {}, muted: [], hidden: [] }
  const now = Date.now()
  for (const pref of reply.data.preferences) {
    const type = String(pref?.$type || '')
    if (type.endsWith('#savedFeedsPrefV2') && Array.isArray(pref.items)) {
      prefs.saved = pref.items.slice(0, 30).map((item) => ({ t: String(item.type || ''), v: String(item.value || ''), p: item.pinned === true }))
    } else if (type.endsWith('#adultContentPref')) prefs.adult = pref.enabled === true
    else if (type.endsWith('#contentLabelPref') && pref.label && !pref.labelerDid) {
      const name = ADULT_NAME[String(pref.label)] || String(pref.label)
      prefs.labels[name] = String(pref.visibility || 'warn')
    } else if (type.endsWith('#mutedWordsPref') && Array.isArray(pref.items)) {
      for (const word of pref.items.slice(0, 200)) {
        const ends = Date.parse(String(word?.expiresAt || ''))
        if (Number.isFinite(ends) && ends < now) continue
        const targets = Array.isArray(word?.targets) ? word.targets.map(String) : ['content']
        const v = String(word?.value || '').trim().toLowerCase()
        if (v) prefs.muted.push({ v: v.slice(0, 100), tag: targets.indexOf('content') < 0, others: word?.actorTarget === 'exclude-following' })
      }
    } else if (type.endsWith('#hiddenPostsPref') && Array.isArray(pref.items)) prefs.hidden = pref.items.slice(0, 300).map(String)
  }
  return { prefs }
}

// How many notifications the account has not seen.
export function readUnread(): number {
  const reply = call('app.bsky.notification.getUnreadCount')
  return reply.status === 200 ? num(reply.data?.count) : -1
}
export function markSeen() {
  return call('app.bsky.notification.updateSeen', {}, { body: { seenAt: new Date(Date.now()).toISOString() } }).status === 200
}

// Notifications, grouped as Bluesky's app groups them: the likes (and the
// reposts) of one post together, the new followers together; a reply, a
// mention or a quote on its own, with the post that is it. `u` is what a
// tap opens.
export type Note = { k: string; who: Person[]; n: number; at: number; unread: boolean; u: string; post?: Post; fwd?: string }
export function readNotes(cursor: string, limit: number, mod: Mod): { notes?: Note[]; cursor?: string; problem?: string } {
  const reply = call('app.bsky.notification.listNotifications', { limit, cursor })
  if (reply.status !== 200 || !Array.isArray(reply.data?.notifications)) return { problem: problemOf(reply) }
  const notes: Note[] = []
  const byKey: Record<string, Note> = {}
  const wanted: string[] = []
  for (const each of reply.data.notifications) {
    const why = hiddenBy(labelValues(each?.author?.labels), mod)
    if ((why && why !== 'warn') || each?.author?.viewer?.muted || each?.author?.viewer?.blocking) continue
    const reason = String(each.reason || '')
    const base = reason === 'like-via-repost' ? 'like' : reason === 'repost-via-repost' ? 'repost' : reason
    const grouped = base === 'like' || base === 'repost' || base === 'follow'
    const subject = String(each.reasonSubject || '')
    const key = grouped ? `${base}|${base === 'follow' ? '' : subject}` : String(each.uri)
    const at = Date.parse(String(each.indexedAt || '')) || 0
    let note = byKey[key]
    if (!note) {
      const u = base === 'follow' ? String(each.author?.did || '') : grouped ? subject : String(each.uri || '')
      note = { k: ['like', 'repost', 'follow', 'reply', 'mention', 'quote'].indexOf(base) >= 0 ? base : 'other', who: [], n: 0, at, unread: false, u }
      byKey[key] = note
      notes.push(note)
      if (base !== 'follow' && note.u.startsWith('at://') && wanted.indexOf(note.u) < 0) wanted.push(note.u)
    }
    if (note.who.length < 5 && !note.who.some((p) => p.d === each.author?.did)) note.who.push(personOf(each.author))
    note.n++
    if (!each.isRead) note.unread = true
    if (base === 'follow' && note.who.length === 1 && each.author?.viewer?.following) note.fwd = String(each.author.viewer.following)
  }
  // The posts the notes are about, 25 a request.
  const posts: Record<string, Post | null> = {}
  for (let i = 0; i < wanted.length && i < 75; i += 25) {
    const got = call('app.bsky.feed.getPosts', { uris: wanted.slice(i, i + 25) })
    if (got.status === 200 && Array.isArray(got.data?.posts)) for (const view of got.data.posts) posts[String(view.uri)] = postOf(view, mod)
  }
  const shown: Note[] = []
  for (const note of notes) {
    if (note.k === 'follow' || note.k === 'other') {
      shown.push(note)
      continue
    }
    const post = posts[note.u]
    if (post === null) continue
    if (post) note.post = post
    shown.push(note)
  }
  return { notes: shown, cursor: String(reply.data.cursor || '') }
}

// ---------------------------------------------------------------- writing

// A record made in the account's repository (a post, a like, a repost, a
// follow), or deleted by its URI.
export function makeRecord(did: string, collection: string, record: any): { uri?: string; cid?: string; problem?: string } {
  const reply = call('com.atproto.repo.createRecord', {}, { body: { repo: did, collection, record: { $type: collection, ...record } } })
  if (reply.status === 200 && reply.data?.uri) return { uri: String(reply.data.uri), cid: String(reply.data.cid || '') }
  return { problem: problemOf(reply) }
}
export function dropRecord(did: string, uri: string): { ok?: boolean; problem?: string } {
  const parts = atParts(uri)
  if (!parts) return { problem: 'Not a record.' }
  const reply = call('com.atproto.repo.deleteRecord', {}, { body: { repo: did, collection: parts.collection, rkey: parts.rkey } })
  return reply.status === 200 ? { ok: true } : { problem: problemOf(reply) }
}

// ---------------------------------------------------------------- chat

// Direct messages, through the PDS to Bluesky's chat service. An app
// password made without "Allow access to your direct messages" is refused
// there (`InvalidToken`, "Bad token method": the PDS's pipethrough).
export type Convo = { id: string; who: Person; last: string; at: number; unread: number; mine: boolean }
export type Msg = { id: string; me: boolean; p: Piece[]; at: number }
const chatDenied = (reply: Reply) => (reply.status === 400 || reply.status === 401) && /InvalidToken|token method|token scope/i.test(`${reply.data?.error} ${reply.data?.message}`)
export function readConvos(me: string, limit: number, mod: Mod): { convos?: Convo[]; denied?: boolean; problem?: string } {
  const reply = call('chat.bsky.convo.listConvos', { limit }, { proxy: CHAT })
  if (chatDenied(reply)) return { denied: true }
  if (reply.status !== 200 || !Array.isArray(reply.data?.convos)) return { problem: problemOf(reply) }
  const convos: Convo[] = []
  for (const each of reply.data.convos) {
    const other = (Array.isArray(each.members) ? each.members : []).find((m) => m.did !== me) || (each.members || [])[0]
    if (!other) continue
    const why = hiddenBy(labelValues(other.labels), mod)
    if (why && why !== 'warn') continue
    const last = each.lastMessage || {}
    convos.push({
      id: String(each.id),
      who: personOf(other),
      last: last.text ? String(last.text).replace(/\s+/g, ' ').slice(0, 140) : last.$type && String(last.$type).endsWith('deletedMessageView') ? 'Deleted message' : '',
      at: Date.parse(String(last.sentAt || '')) || 0,
      unread: num(each.unreadCount),
      mine: last.sender?.did === me,
    })
  }
  return { convos }
}
export function readMessages(id: string, me: string, limit: number): { msgs?: Msg[]; denied?: boolean; problem?: string } {
  const reply = call('chat.bsky.convo.getMessages', { convoId: id, limit }, { proxy: CHAT })
  if (chatDenied(reply)) return { denied: true }
  if (reply.status !== 200 || !Array.isArray(reply.data?.messages)) return { problem: problemOf(reply) }
  const msgs: Msg[] = []
  for (const each of reply.data.messages) {
    const deleted = String(each.$type || '').endsWith('deletedMessageView')
    if (!deleted && typeof each.text !== 'string') continue
    msgs.push({ id: String(each.id), me: each.sender?.did === me, p: deleted ? [['Deleted message', '']] : piecesOf(String(each.text).slice(0, 2000), each.facets), at: Date.parse(String(each.sentAt || '')) || 0 })
  }
  // Newest first from Bluesky: the screen reads them oldest first.
  msgs.reverse()
  return { msgs }
}
export function sendMessage(id: string, text: string, facets: any[]): { ok?: boolean; denied?: boolean; problem?: string } {
  const message: any = { text }
  if (facets.length) message.facets = facets
  const reply = call('chat.bsky.convo.sendMessage', {}, { body: { convoId: id, message }, proxy: CHAT })
  if (chatDenied(reply)) return { denied: true }
  return reply.status === 200 ? { ok: true } : { problem: problemOf(reply) }
}
export function markRead(id: string) {
  call('chat.bsky.convo.updateRead', {}, { body: { convoId: id }, proxy: CHAT })
}
