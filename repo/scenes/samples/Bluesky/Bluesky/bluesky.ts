// Talking to Bluesky: its public AppView, which answers without an account.
//
// public.api.bsky.app is the cached endpoint Bluesky asks "public web" uses
// to call (docs.bsky.app "Rate Limits": generous limits, no sign-in). Every
// call here is a GET of one small page (10 to 15 posts), read straight from
// the frame. What a page holds is cut down at once to what the scene draws
// (a post is about a kilobyte then), so nothing big stays in memory.
//
// Pictures come from Bluesky's own CDN at the sizes it offers: avatars as
// its 128 px thumbnail, a post's pictures as its feed thumbnail (1000 px at
// most) and, for a big panel, its full size. Each is asked for as JPEG
// (`@jpeg`), which the frame decodes a strip at a time at the size it is
// drawn; the CDN's default WebP would be decoded whole.

export const API = 'https://public.api.bsky.app/xrpc'
export const CDN = 'https://cdn.bsky.app/img/'
export const WEB = 'https://bsky.app'
// Bluesky's own Discover feed: what the frame shows when no feed is named.
export const DISCOVER = 'at://did:plc:z72i7hdynmk6r22z27h6tvur/app.bsky.feed.generator/whats-hot'

// Labels that make a post or an account one for adults (docs.bsky.app,
// "Moderation": porn, sexual, nudity, graphic-media; gore is the older
// name of the last).
export const ADULT = ['porn', 'sexual', 'nudity', 'graphic-media', 'gore']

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

// One GET of the AppView. Never throws: a failure is its status (0 when
// nothing answered) and the reason. After Bluesky asked the frame to slow
// down, nothing is sent until the time it named (an hour at most).
export function call(method: string, params: Record<string, any>): Reply {
  const slow = Number(frameos.recall('slowUntil') || 0)
  if (slow > Date.now()) return { status: 429, data: null, headers: { 'ratelimit-reset': String(Math.ceil(slow / 1000)) } }
  const url = `${API}/${method}?${query(params)}`
  let reply: any = null
  try {
    reply = frameos.httpRequest(url, { method: 'GET', headers: { Accept: 'application/json' }, timeoutMs: 15000 })
  } catch (error) {
    reply = { status: 0, error: String((error && error.message) || error) }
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
    frameos.remember('slowUntil', Math.min(until, Date.now() + 3600000))
  }
  return { status: reply.status, data, headers }
}

// What went wrong, in words a person reads on the frame.
export function problemOf(reply: Reply, what = ''): string {
  const message = String(reply.data?.message || '')
  if (!reply.status) {
    const why = String(reply.error || '')
    if (/^Local network access is off/i.test(why))
      return 'This frame may not reach the network the scene asked for: turn on "Local network access" in the frame\'s settings.'
    if (/timed? ?out/i.test(why)) return 'Bluesky did not answer in time. The frame tries again soon.'
    return 'Could not reach Bluesky. Is the frame online? It tries again soon.'
  }
  if (reply.status === 429) {
    const reset = Number(reply.headers?.['ratelimit-reset'])
    const minutes = Number.isFinite(reset) && reset > 0 ? Math.max(1, Math.ceil((reset * 1000 - Date.now()) / 60000)) : 5
    return `Bluesky asks the frame to slow down. It tries again in ${minutes} minute${minutes === 1 ? '' : 's'}.`
  }
  if (reply.status === 400 && /profile not found|resolve handle|could not find user|actor not found/i.test(message))
    return `No Bluesky account ${what || 'by that name'}.`
  if (reply.status === 400 && /could not find feed|feed not found|unknown feed/i.test(message))
    return `Bluesky has no such feed${what ? ` (${what})` : ''}.`
  if (reply.status === 400 && /list not found|could not find list/i.test(message)) return `Bluesky has no such list${what ? ` (${what})` : ''}.`
  if (reply.status === 400 && /not found/i.test(message)) return `Bluesky could not find ${what || 'that'}.`
  if (reply.status === 401 || reply.status === 403) return 'Bluesky shows that only to people signed in.'
  if (reply.status >= 500) return `Bluesky is having trouble (HTTP ${reply.status}). The frame tries again in a few minutes.`
  return `Bluesky answered HTTP ${reply.status}${message ? `: ${message.slice(0, 80)}` : ''}.`
}

// ---------------------------------------------------------------- feeds

// One line of the Feeds setting, understood: a person's posts (`author`), a
// feed (`feed`, an at:// URI of a feed generator), a list's posts (`list`),
// today's trending topics (`trending`), or a line that is none of these.
export type Source = {
  kind: 'author' | 'feed' | 'list' | 'trending' | 'bad'
  // A handle or DID (author), or an at:// URI (feed, list) whose authority may
  // still be a handle (resolved before it is read).
  ref: string
  // What the tab says before Bluesky has told the frame a name.
  label: string
  line: string
}

const HANDLE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i
const DID = /^did:(plc|web):[a-z0-9._:%-]+$/i
const isActor = (text: string) => DID.test(text) || (HANDLE.test(text) && /\.[a-z]{2,}$/i.test(text))

export function sourceOf(line: string): Source {
  const text = line.trim().replace(/^@/, '')
  const lower = text.toLowerCase()
  if (lower === 'discover' || lower === 'whats-hot') return { kind: 'feed', ref: DISCOVER, label: 'Discover', line }
  if (lower === 'trending') return { kind: 'trending', ref: 'trending', label: 'Trending', line }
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

// The Feeds setting, a line each; Discover when it names none. At most 8.
export function sourcesOf(text: string): Source[] {
  const lines = String(text || '')
    .split(/\r?\n|,/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
  const sources = lines.map(sourceOf).slice(0, 8)
  return sources.length ? sources : [{ kind: 'feed', ref: DISCOVER, label: 'Discover', line: '' }]
}

// An at:// URI's parts.
export function atParts(uri: string) {
  const found = /^at:\/\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(uri || '')
  return found ? { authority: found[1], collection: found[2], rkey: found[3] } : null
}

// A handle as its DID, one request (kept by the caller).
export function resolveHandle(handle: string): { did?: string; problem?: string } {
  if (DID.test(handle)) return { did: handle }
  const reply = call('com.atproto.identity.resolveHandle', { handle })
  if (reply.status === 200 && reply.data?.did) return { did: String(reply.data.did) }
  return { problem: problemOf(reply, `@${handle}`) }
}

// What a link someone pasted into the "Open" setting points at: a post (its
// at:// URI, the author maybe still a handle), a person, or a feed.
export type Target = { kind: 'post' | 'profile' | 'feed' | 'list'; ref: string; actor?: string; rkey?: string }
export function targetOf(text: string): Target | null {
  const clean = String(text || '').trim().replace(/^@/, '')
  if (!clean) return null
  const post = /^(?:https?:\/\/)?(?:www\.)?bsky\.app\/profile\/([^/?#\s]+)\/post\/([^/?#\s]+)/i.exec(clean)
  if (post) return { kind: 'post', ref: `at://${decodeURIComponent(post[1])}/app.bsky.feed.post/${post[2]}`, actor: decodeURIComponent(post[1]), rkey: post[2] }
  const at = /^at:\/\/([^/\s]+)\/app\.bsky\.feed\.post\/([^/\s]+)$/i.exec(clean)
  if (at) return { kind: 'post', ref: clean, actor: at[1], rkey: at[2] }
  const source = sourceOf(clean)
  if (source.kind === 'author') return { kind: 'profile', ref: source.ref }
  if (source.kind === 'feed' || source.kind === 'list') return { kind: source.kind, ref: source.ref }
  return null
}

// ---------------------------------------------------------------- posts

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
export type Post = {
  u: string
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
// Why a post or an account is not shown on the frame, or '' when it is:
// `!hide` (Bluesky's moderation took it down), `!no-unauthenticated` (its
// author asked to be seen only by people signed in, as the frame is not),
// or a label for adults while those are hidden.
export function hiddenBy(labels: string[], adult: boolean): string {
  if (labels.indexOf('!hide') >= 0) return 'hidden'
  if (labels.indexOf('!no-unauthenticated') >= 0) return 'signedIn'
  if (!adult && labels.some((label) => ADULT.indexOf(label) >= 0)) return 'adult'
  return ''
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
function quoteOf(record: any, adult: boolean): Quote | undefined {
  if (!record) return undefined
  const type = String(record.$type || '')
  const blank = { u: String(record.uri || ''), a: { d: '', h: '', n: '', v: '' }, p: [] as Piece[], at: 0, i: [] as Picture[] }
  if (type === 'app.bsky.embed.record#viewNotFound') return { ...blank, gone: 'The quoted post was deleted.' }
  if (type === 'app.bsky.embed.record#viewBlocked') return { ...blank, gone: 'The quoted post is not shown.' }
  if (type === 'app.bsky.embed.record#viewDetached') return { ...blank, gone: 'Its author took the quote off this post.' }
  if (type === 'app.bsky.feed.defs#generatorView')
    return { ...blank, feed: { n: String(record.displayName || 'A feed'), by: String(record.creator?.handle || ''), u: String(record.uri || '') } }
  if (type !== 'app.bsky.embed.record#viewRecord') return undefined
  const why = hiddenBy(labelsOf(record), adult)
  if (why) return { ...blank, gone: why === 'adult' ? 'The quoted post is labeled for adults.' : 'The quoted post is not shown here.' }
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
    i: media.i.slice(0, 1),
    x: media.x,
  }
}

// A post view (`app.bsky.feed.defs#postView`) cut to what the scene draws,
// or null when it is not to be shown.
export function postOf(post: any, adult: boolean): Post | null {
  if (!post || !post.uri || !post.author) return null
  const labels = labelsOf(post)
  if (hiddenBy(labels, adult)) return null
  const embed = post.embed || {}
  const type = String(embed.$type || '')
  let media: { i: Picture[]; x?: Card } = { i: [] }
  let quote: Quote | undefined
  if (type === 'app.bsky.embed.recordWithMedia#view') {
    media = mediaOf(embed.media)
    quote = quoteOf(embed.record?.record, adult)
  } else if (type === 'app.bsky.embed.record#view') quote = quoteOf(embed.record, adult)
  else media = mediaOf(embed)
  const out: Post = {
    u: String(post.uri),
    a: personOf(post.author),
    p: piecesOf(String(post.record?.text || ''), post.record?.facets),
    at: timeOf(post.record, post.indexedAt),
    i: media.i,
    n: [num(post.replyCount), num(post.repostCount), num(post.likeCount), num(post.quoteCount)],
  }
  if (media.x) out.x = media.x
  if (quote) out.q = quote
  if (labels.indexOf('!warn') >= 0) out.w = true
  return out
}

// A feed's item: the post, who reposted it, whom it answers.
export function itemOf(item: any, adult: boolean): Post | null {
  const post = postOf(item?.post, adult)
  if (!post) return null
  const reason = item?.reason
  if (String(reason?.$type || '').endsWith('#reasonRepost')) {
    if (hiddenBy(labelValues(reason.by?.labels), adult)) return null
    post.r = String(reason.by?.displayName || reason.by?.handle || 'someone').trim()
  }
  const parent = item?.reply?.parent
  if (parent?.author?.handle) post.to = String(parent.author.handle)
  else if (item?.post?.record?.reply) post.to = '?'
  return post
}

// ---------------------------------------------------------------- reading

export type Page = { posts: Post[]; cursor: string; hidden: number }

// One page of a feed, a person's posts or a list (`source.ref` resolved to a
// DID where it is a feed or a list).
export function readPage(source: { kind: string; ref: string }, cursor: string, limit: number, adult: boolean): { page?: Page; problem?: string } {
  const reply =
    source.kind === 'author'
      ? call('app.bsky.feed.getAuthorFeed', { actor: source.ref, limit, cursor, filter: 'posts_and_author_threads' })
      : source.kind === 'list'
        ? call('app.bsky.feed.getListFeed', { list: source.ref, limit, cursor })
        : call('app.bsky.feed.getFeed', { feed: source.ref, limit, cursor })
  if (reply.status !== 200 || !Array.isArray(reply.data?.feed)) {
    const what = source.kind === 'author' ? `@${source.ref}` : ''
    return { problem: problemOf(reply, what) }
  }
  const posts: Post[] = []
  let hidden = 0
  for (const item of reply.data.feed) {
    const post = itemOf(item, adult)
    if (post) posts.push(post)
    else hidden++
  }
  return { page: { posts, cursor: String(reply.data.cursor || ''), hidden } }
}

// A post and the posts around it: up to four it answers, the replies to it.
export type Thread = { parents: Post[]; post: Post | null; replies: Post[]; gone?: string; hidden: number }
export function readThread(uri: string, adult: boolean): { thread?: Thread; problem?: string } {
  const reply = call('app.bsky.feed.getPostThread', { uri, depth: 1, parentHeight: 4 })
  if (reply.status === 400 && /not found/i.test(String(reply.data?.message || '')))
    return { thread: { parents: [], post: null, replies: [], gone: 'This post was deleted.', hidden: 0 } }
  if (reply.status !== 200 || !reply.data?.thread) return { problem: problemOf(reply, 'that post') }
  const top = reply.data.thread
  const type = String(top.$type || '')
  if (type.endsWith('#notFoundPost')) return { thread: { parents: [], post: null, replies: [], gone: 'This post was deleted.', hidden: 0 } }
  if (type.endsWith('#blockedPost')) return { thread: { parents: [], post: null, replies: [], gone: 'This post is not shown.', hidden: 0 } }
  const post = postOf(top.post, adult)
  if (!post) {
    const why = hiddenBy(labelsOf(top.post), adult)
    return { thread: { parents: [], post: null, replies: [], gone: goneWords(why), hidden: 1 } }
  }
  const parents: Post[] = []
  let parent = top.parent
  while (parent && parents.length < 4) {
    const shown = String(parent.$type || '').endsWith('#threadViewPost') ? postOf(parent.post, adult) : null
    if (shown) parents.unshift(shown)
    parent = parent.parent
  }
  let hidden = 0
  const replies: Post[] = []
  const author = post.a.d
  const all = Array.isArray(top.replies) ? top.replies : []
  for (const each of all) {
    if (!String(each?.$type || '').endsWith('#threadViewPost')) continue
    const shown = postOf(each.post, adult)
    if (shown) replies.push(shown)
    else hidden++
  }
  // The author's own answers first, then the most liked, as Bluesky's app
  // sorts a thread.
  replies.sort((a, b) => (a.a.d === author ? 0 : 1) - (b.a.d === author ? 0 : 1) || b.n[2] - a.n[2])
  return { thread: { parents, post, replies: replies.slice(0, 25), hidden } }
}
export function goneWords(why: string) {
  if (why === 'adult') return 'This is labeled for adults, which this frame does not show. The Adult content setting changes that.'
  if (why === 'signedIn') return 'This person asks to be seen only by people signed in to Bluesky, so the frame leaves them out.'
  if (why === 'hidden') return 'Bluesky has taken this down.'
  return 'This is not shown.'
}

// A person's profile, cut to what the scene draws.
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
}
export function readProfile(actor: string, adult: boolean): { profile?: Profile; problem?: string } {
  const reply = call('app.bsky.actor.getProfile', { actor })
  if (reply.status !== 200 || !reply.data?.did) return { problem: problemOf(reply, `@${actor}`) }
  const data = reply.data
  const why = hiddenBy(labelValues(data.labels), adult)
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
      gone: why ? goneWords(why) : undefined,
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
