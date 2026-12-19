// Talking to Plex: the sign-in, finding the server, and the few reads the
// library browser makes. Nothing goes through a FrameOS server: the frame
// asks plex.tv for a sign-in code and its servers, and the Plex Media
// Server itself for everything else.
//
// The sign-in is Plex's PIN flow (developer.plex.tv, "Authenticating with
// Plex"): the frame asks plex.tv for a short code, shows it, and the person
// enters it at plex.tv/link (or scans the QR code, which opens that page with
// the code filled in). The frame asks plex.tv every few seconds whether the
// code was taken; once it was, the answer carries the account's token. That
// token is the scene's secret field `signIn`. Plex keeps the frame under
// "Authorized Devices" in the account, where it can be taken away.
//
// The servers come from plex.tv's resources list: each server's own token
// and the addresses it can be reached at (on the home network, from the
// internet, through Plex's relay), all of them https on a plex.direct name
// with a real certificate. The frame tries them in Plex's order (local first,
// the relay last) and keeps the one that answered.

export const PLEX_TV = 'https://plex.tv/api/v2'
// The page a four letter code is entered on. The QR code opens it with the
// code filled in (the address plex.tv's own QR codes for a PIN hold).
export const LINK_PAGE = 'https://www.plex.tv/link/?pin='
export const PRODUCT = 'FrameOS'

export const query = (values: Record<string, string | number>) =>
  Object.keys(values)
    .map((key) => `${key}=${encodeURIComponent(String(values[key]))}`)
    .join('&')

// Who the frame is to Plex. `client` is the scene's own identifier, made once
// and kept privately: the sign-in code is tied to it, and Plex lists the
// frame under it.
export function plexHeaders(client: string, token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-Plex-Product': PRODUCT,
    'X-Plex-Version': '1.0',
    'X-Plex-Client-Identifier': client,
    'X-Plex-Device-Name': 'FrameOS frame',
    'X-Plex-Platform': 'FrameOS',
    'X-Plex-Device': 'Frame',
  }
  if (token) headers['X-Plex-Token'] = token
  return headers
}

// A new identifier for the frame: random, never personal.
export function newClientId() {
  let id = 'frameos-'
  for (let i = 0; i < 20; i++) id += '0123456789abcdef'[Math.floor(Math.random() * 16)]
  return id
}

// ---------------------------------------------------------------- requests

export type Reply = { status: number; data?: any; error?: string; headers?: Record<string, string> }

export function ask(url: string, options: { method?: string; headers: Record<string, string>; timeoutMs?: number }): Reply {
  const reply = frameos.httpRequest(url, {
    method: options.method || 'GET',
    headers: options.headers,
    timeoutMs: options.timeoutMs || 15000,
  })
  if (!reply || !reply.status) return { status: 0, error: String((reply && reply.error) || 'no answer') }
  let data: any = null
  try {
    data = reply.body ? JSON.parse(reply.body) : null
  } catch (e) {
    data = null
  }
  return { status: reply.status, data, headers: reply.headers || {} }
}

// A request the frame's network refused before it left: a cloud-managed
// frame keeps scenes off the home network unless its owner allows it.
export const lanBlocked = (error: string | undefined) => /local network access is off/i.test(String(error || ''))

// ---------------------------------------------------------------- the sign-in

// A sign-in waiting for the person: the PIN's id (asked about), its code
// (shown) and when it runs out.
export type Pin = { id: number; code: string; until: number }

// Asks plex.tv for a short code to enter at plex.tv/link.
export function startPin(client: string, now: number): { pin?: Pin; problem?: string } {
  const reply = ask(`${PLEX_TV}/pins?strong=false`, { method: 'POST', headers: plexHeaders(client) })
  const data = reply.data || {}
  if ((reply.status === 200 || reply.status === 201) && data.id && data.code) {
    // plex.tv answers 900 seconds today; a code is never kept less than a minute.
    const seconds = Math.max(60, Number(data.expiresIn) || 900)
    return { pin: { id: Number(data.id), code: String(data.code), until: now + seconds * 1000 } }
  }
  if (!reply.status) return { problem: `Could not reach plex.tv: ${reply.error}` }
  return { problem: `plex.tv would not start a sign-in (HTTP ${reply.status}).` }
}

// Whether the code was entered: a token once it was, `ended` when it ran out
// (plex.tv forgets a PIN that ran out: 404), nothing yet otherwise.
export function checkPin(client: string, pin: Pin, now: number): { token?: string; ended?: boolean; problem?: string } {
  if (now > pin.until) return { ended: true }
  const reply = ask(`${PLEX_TV}/pins/${pin.id}`, { headers: plexHeaders(client) })
  if (reply.status === 200) {
    const token = reply.data && reply.data.authToken
    return token ? { token: String(token) } : {}
  }
  if (reply.status === 404) return { ended: true }
  if (!reply.status) return { problem: `Could not reach plex.tv: ${reply.error}` }
  return { problem: `plex.tv answered HTTP ${reply.status}.` }
}

// ---------------------------------------------------------------- the server

export type Connection = { uri: string; local: boolean; relay: boolean }
// The server as the frame keeps it: its id (Plex's clientIdentifier), name,
// its own token, its addresses in the order they are tried, the one that
// answered last (`uri`), when the list was read (`at`) and for which sign-in
// (`of`).
export type Server = {
  id: string
  name: string
  token: string
  owned: boolean
  connections: Connection[]
  uri: string
  at: number
  of: string
  others: string[]
  // When its addresses were last tried, and whether the frame's network
  // refused one on the home network then.
  tried?: number
  blocked?: boolean
}

// Plex's order: an address on the home network first, the relay (slow, and
// limited by Plex) last; https before plain http.
export function ordered(connections: any[]): Connection[] {
  const rank = (c: any) => (c.relay ? 4 : 0) + (c.local ? 0 : 2) + (String(c.protocol || 'https') === 'https' ? 0 : 1)
  return (Array.isArray(connections) ? connections : [])
    .filter((c) => c && c.uri && !c.IPv6)
    .sort((a, b) => rank(a) - rank(b))
    .map((c) => ({ uri: String(c.uri).replace(/\/+$/, ''), local: !!c.local, relay: !!c.relay }))
}

// The account's servers (plex.tv's resources): the one `wanted` names, else
// the first the account owns, else the first shared with it.
export function findServer(
  client: string,
  token: string,
  wanted: string,
  now: number,
): { server?: Server; signedOut?: boolean; problem?: string; none?: boolean } {
  const reply = ask(`${PLEX_TV}/resources?${query({ includeHttps: 1, includeRelay: 1 })}`, { headers: plexHeaders(client, token) })
  if (reply.status === 401) return { signedOut: true }
  if (reply.status !== 200 || !Array.isArray(reply.data)) {
    if (!reply.status) return { problem: `Could not reach plex.tv: ${reply.error}` }
    return { problem: `plex.tv answered HTTP ${reply.status} when asked for your servers.` }
  }
  const servers = reply.data.filter((d: any) => String(d.provides || '').split(',').includes('server'))
  if (!servers.length) return { none: true }
  const want = wanted.trim().toLowerCase()
  const named = want ? servers.find((d: any) => String(d.name || '').trim().toLowerCase() === want || String(d.clientIdentifier) === wanted.trim()) : null
  if (want && !named) return { problem: `No server called “${wanted.trim()}” in this Plex account. It has ${servers.map((d: any) => d.name).join(', ')}.` }
  const picked = named || servers.find((d: any) => d.owned) || servers[0]
  return {
    server: {
      id: String(picked.clientIdentifier || ''),
      name: String(picked.name || 'Plex'),
      token: String(picked.accessToken || token),
      owned: !!picked.owned,
      connections: ordered(picked.connections),
      uri: '',
      at: now,
      of: '',
      others: servers.filter((d: any) => d !== picked).map((d: any) => String(d.name || '')).slice(0, 6),
    },
  }
}

// How long to wait for each kind of address before trying the next one.
const waitFor = (c: Connection) => (c.relay ? 8000 : c.local ? 3000 : 5000)

// Tries the server's addresses in order and answers the first that says it
// is this server (its /identity names it), the remembered one first.
export function connect(client: string, server: Server): { uri?: string; blocked: boolean; errors: string[] } {
  const tried: string[] = []
  const errors: string[] = []
  let blocked = false
  const list = server.uri ? [{ uri: server.uri, local: false, relay: false }, ...server.connections] : server.connections
  for (const c of list) {
    if (tried.includes(c.uri)) continue
    tried.push(c.uri)
    const reply = ask(`${c.uri}/identity`, { headers: plexHeaders(client), timeoutMs: waitFor(c) })
    const id = reply.data && reply.data.MediaContainer ? String(reply.data.MediaContainer.machineIdentifier || '') : ''
    if (reply.status === 200 && (!server.id || !id || id === server.id)) return { uri: c.uri, blocked, errors }
    if (lanBlocked(reply.error)) blocked = true
    errors.push(reply.status ? `HTTP ${reply.status}` : String(reply.error || 'no answer'))
  }
  return { blocked, errors }
}

// One read from the server, with its token. Lists ask for one page:
// `start` and `size` become Plex's container headers.
export function pms(client: string, server: Server, path: string, page?: { start: number; size: number }): Reply {
  const headers = plexHeaders(client, server.token)
  if (page) {
    headers['X-Plex-Container-Start'] = String(page.start)
    headers['X-Plex-Container-Size'] = String(page.size)
  }
  return ask(`${server.uri}${path}`, { headers })
}

// ---------------------------------------------------------------- what is kept of a title

// A title, as small as it is drawn. `thumb` and `art` are the server's own
// paths of its poster and background; `offset` how far it was watched (ms),
// `watched` whether it was seen to the end, `leaves` / `seen` a show's or a
// season's episodes and how many of them were watched.
export type Item = {
  key: string
  type: string
  title: string
  sub: string
  year: number
  thumb: string
  art: string
  duration: number
  offset: number
  watched: boolean
  leaves: number
  seen: number
  index: number
}

const num = (value: any) => (typeof value === 'number' && Number.isFinite(value) ? value : Number(value) || 0)
const text = (value: any) => (value === undefined || value === null ? '' : String(value))

// "S2 · E5" for an episode, the show for a season, the artist for an album.
function subtitleOf(m: any) {
  const type = text(m.type)
  if (type === 'episode') {
    const se = m.parentIndex !== undefined && m.index !== undefined ? `S${m.parentIndex} · E${m.index}` : ''
    return [text(m.grandparentTitle), se].filter(Boolean).join(' · ')
  }
  if (type === 'season') return text(m.parentTitle)
  if (type === 'album' || type === 'track') return text(m.parentTitle || m.grandparentTitle)
  return m.year ? String(m.year) : ''
}

export function itemOf(m: any): Item {
  const type = text(m.type)
  // An episode in a shelf shows its show's poster, as Plex's apps do.
  const poster = type === 'episode' ? m.grandparentThumb || m.parentThumb || m.thumb : type === 'season' ? m.thumb || m.parentThumb : m.thumb
  return {
    key: text(m.ratingKey),
    type,
    title: text(m.title),
    sub: subtitleOf(m),
    year: num(m.year),
    thumb: text(poster),
    art: text(m.art || m.grandparentArt || m.parentArt),
    duration: num(m.duration),
    offset: num(m.viewOffset),
    watched: num(m.viewCount) > 0,
    leaves: num(m.leafCount),
    seen: num(m.viewedLeafCount),
    index: num(m.index),
  }
}

// What a list read answers: its titles and how many there are in all.
export type Page = { items: Item[]; total: number; start: number; at: number }

function metadataOf(data: any): any[] {
  const box = (data && data.MediaContainer) || {}
  if (Array.isArray(box.Metadata)) return box.Metadata
  // A hub (continue watching) answers its titles inside a Hub.
  if (Array.isArray(box.Hub)) {
    const hub = box.Hub.find((h: any) => Array.isArray(h.Metadata) && h.Metadata.length) || box.Hub[0] || {}
    return Array.isArray(hub.Metadata) ? hub.Metadata : []
  }
  return []
}
export function pageOf(reply: Reply, start: number, now: number): Page {
  const box = (reply.data && reply.data.MediaContainer) || {}
  const items = metadataOf(reply.data).map(itemOf)
  const stated = Number((reply.headers || {})['x-plex-container-total-size'])
  const total = Number.isFinite(stated) && stated > 0 ? stated : num(box.totalSize) || start + items.length
  return { items, total, start, at: now }
}

// Lists leave out what a poster does not need (Plex treats this as a wish).
export const SLIM = `excludeFields=summary,tagline&excludeElements=${['Media', 'Genre', 'Country', 'Director', 'Writer', 'Role', 'Guid', 'Rating', 'Image', 'Collection', 'Label'].join(',')}`

// ---------------------------------------------------------------- the reads

// What plays on the server now, one entry a player.
export type Playing = Item & { show: string; episode: string; player: string; product: string; user: string; state: string; local: boolean }

export function readPlaying(client: string, server: Server, now: number): { playing?: Playing[]; reply: Reply } {
  const reply = pms(client, server, '/status/sessions')
  if (reply.status !== 200) return { reply }
  // The frame's own playback is in the list too: not shown on the frame.
  const others = metadataOf(reply.data).filter((m: any) => String((m.Player || {}).machineIdentifier || '') !== client)
  const playing = others.slice(0, 6).map((m: any) => {
    const item = itemOf(m)
    const player = m.Player || {}
    const episode = item.type === 'episode'
    return {
      ...item,
      // An episode: the show's name big, the episode under it.
      show: episode ? text(m.grandparentTitle) : '',
      episode: episode ? `${m.parentIndex !== undefined ? `S${m.parentIndex} · E${m.index} · ` : ''}${text(m.title)}` : '',
      player: text(player.title || player.product || 'A player'),
      product: text(player.product),
      user: text((m.User || {}).title),
      state: text(player.state || 'playing'),
      local: player.local === true || (m.Session || {}).location === 'lan',
    }
  })
  return { playing, reply }
}

// Continue watching: the server's hub of it, or On Deck on a server too old
// to have that hub.
export function readContinue(client: string, server: Server, size: number, now: number): { page?: Page; reply: Reply } {
  let reply = pms(client, server, `/hubs/continueWatching?count=${size}&${SLIM}`)
  if (reply.status === 404) reply = pms(client, server, `/library/onDeck?${SLIM}`, { start: 0, size })
  if (reply.status !== 200) return { reply }
  const page = pageOf(reply, 0, now)
  return { page: { ...page, items: page.items.slice(0, size) }, reply }
}

export function readRecent(client: string, server: Server, start: number, size: number, now: number): { page?: Page; reply: Reply } {
  const reply = pms(client, server, `/library/recentlyAdded?${SLIM}`, { start, size })
  return reply.status === 200 ? { page: pageOf(reply, start, now), reply } : { reply }
}

export type Library = { key: string; title: string; type: string }
export function readLibraries(client: string, server: Server): { libraries?: Library[]; reply: Reply } {
  const reply = pms(client, server, '/library/sections')
  if (reply.status !== 200) return { reply }
  const box = (reply.data && reply.data.MediaContainer) || {}
  const libraries = (Array.isArray(box.Directory) ? box.Directory : [])
    .filter((d: any) => !d.hidden)
    .slice(0, 24)
    .map((d: any) => ({ key: text(d.key), title: text(d.title), type: text(d.type) }))
  return { libraries, reply }
}

// A library's titles a page at a time, by name, or as `sort` says
// ("addedAt:desc", the newest first).
export function readLibrary(client: string, server: Server, key: string, start: number, size: number, now: number, sort = ''): { page?: Page; reply: Reply } {
  const order = sort ? `sort=${encodeURIComponent(sort)}&` : ''
  const reply = pms(client, server, `/library/sections/${encodeURIComponent(key)}/all?${order}${SLIM}`, { start, size })
  return reply.status === 200 ? { page: pageOf(reply, start, now), reply } : { reply }
}

// A title's page: what it is, and what it holds (a show's seasons, a
// season's episodes, an artist's albums, an album's tracks).
export type Details = Item & {
  summary: string
  tagline: string
  rating: number
  audience: number
  rated: string
  studio: string
  genres: string[]
  cast: string[]
  directors: string[]
  resolution: string
  show: string
  showKey: string
  parentKey: string
  children: Item[]
  more: number
  at: number
}

const tags = (list: any, most: number) => (Array.isArray(list) ? list.slice(0, most).map((t: any) => text(t.tag)).filter(Boolean) : [])

export function readDetails(client: string, server: Server, key: string, now: number): { details?: Details; reply: Reply } {
  const reply = pms(client, server, `/library/metadata/${encodeURIComponent(key)}`)
  const m = metadataOf(reply.data)[0]
  if (reply.status !== 200 || !m) return { reply: reply.status === 200 ? { status: 404 } : reply }
  const item = itemOf(m)
  // The poster of the title itself on its own page (an episode's still is a
  // picture of the episode, its show's poster is in the shelf).
  const media = Array.isArray(m.Media) ? m.Media[0] || {} : {}
  const details: Details = {
    ...item,
    thumb: text(item.type === 'episode' ? m.grandparentThumb || m.thumb : m.thumb || m.parentThumb),
    summary: text(m.summary).slice(0, 900),
    tagline: text(m.tagline),
    rating: num(m.rating),
    audience: num(m.audienceRating),
    rated: text(m.contentRating),
    studio: text(m.studio),
    genres: tags(m.Genre, 4),
    cast: tags(m.Role, 6),
    directors: tags(m.Director, 2),
    resolution: text(media.videoResolution),
    show: text(m.grandparentTitle || (item.type === 'season' ? m.parentTitle : '')),
    showKey: text(m.grandparentRatingKey || (item.type === 'season' ? m.parentRatingKey : '')),
    parentKey: text(m.parentRatingKey),
    children: [],
    more: 0,
    at: now,
  }
  if (['show', 'season', 'artist', 'album'].includes(item.type)) {
    const kids = pms(client, server, `/library/metadata/${encodeURIComponent(key)}/children?${SLIM}`, { start: 0, size: 60 })
    if (kids.status === 200) {
      const page = pageOf(kids, 0, now)
      // A show's "All episodes" entry is no season.
      details.children = page.items.filter((child) => child.key).slice(0, 60)
      details.more = Math.max(0, page.total - details.children.length)
    }
  }
  return { details, reply }
}

// The first movie, show or album whose name matches, for the Title setting.
export function search(client: string, server: Server, words: string): { item?: Item; reply: Reply } {
  const reply = pms(client, server, `/hubs/search?${query({ query: words, limit: 5 })}`)
  if (reply.status !== 200) return { reply }
  const hubs = (reply.data && reply.data.MediaContainer && reply.data.MediaContainer.Hub) || []
  const found: any[] = []
  for (const hub of Array.isArray(hubs) ? hubs : []) {
    for (const m of [...(hub.Metadata || []), ...(hub.Directory || [])]) if (m && m.ratingKey) found.push(m)
  }
  const want = words.trim().toLowerCase()
  const order = ['movie', 'show', 'artist', 'album', 'season', 'episode']
  const kinds = found.filter((m) => order.includes(String(m.type)))
  const exact = kinds.find((m) => String(m.title || '').trim().toLowerCase() === want)
  const best = exact || kinds.sort((a, b) => order.indexOf(a.type) - order.indexOf(b.type))[0]
  return best ? { item: itemOf(best), reply } : { reply: { status: 404 } }
}

// A poster or a background at exactly the size it is drawn, in panel pixels,
// made by the server's own image transcoder (never through anyone else).
export function pictureUrl(server: Server, path: string, width: number, height: number) {
  if (!path || !server.uri) return ''
  if (/^https?:/.test(path)) return path
  const w = Math.max(16, Math.round(width))
  const h = Math.max(16, Math.round(height))
  return `${server.uri}/photo/:/transcode?${query({ width: w, height: h, minSize: 1, upscale: 1, url: path, 'X-Plex-Token': server.token })}`
}

// Why a read did not go through, in a few words.
export function problemOf(reply: Reply, what = 'the server') {
  if (reply.status === 401) return `${what === 'the server' ? 'The server' : 'plex.tv'} did not take the sign-in.`
  if (reply.status === 403) return 'This Plex account may not see that.'
  if (reply.status === 404) return 'The server does not have that any more.'
  if (reply.status === 503) return 'The server is starting up.'
  if (!reply.status) return `No answer from ${what}: ${reply.error}`
  return `${what === 'the server' ? 'The server' : 'plex.tv'} answered HTTP ${reply.status}.`
}
