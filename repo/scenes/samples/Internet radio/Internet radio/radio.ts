// The station directory, the streams the frame can play, and what a stream
// says it is playing.
//
// The directory is Radio Browser (api.radio-browser.info), a free and open
// list of internet radio stations kept by the people who listen to them. Its
// documentation asks every app for three things, and the scene does them:
//
// - "Send a speaking http agent string (e.g. mycoolapp/1.4)": every request
//   says UA below.
// - Get the list of servers, randomize it and use the first, and "if a
//   request fails just retry the request with the next entry in the list".
//   A frame cannot look names up in the DNS itself, so it does what the
//   directory's own example for a browser does: it asks
//   all.api.radio-browser.info/json/servers for the list. The list is kept a
//   week on the frame's disk, shuffled once, so the frame stays on one server
//   until that one fails.
// - "Send /json/url requests for every click the user makes": a station a
//   person picks (a tap, a key, the settings) is counted once, at the render
//   after the pick (`click`). A station the frame tunes back to by itself
//   (after a restart) is no click.
//
// Nothing goes through a FrameOS server: the frame asks the directory, and
// plays each station from the station's own server.

export const ALL = 'https://all.api.radio-browser.info'
export const UA = 'FrameOS-InternetRadio/1.0'
const SERVERS_FOR_MS = 7 * 86400 * 1000
// Rows asked for a list: more than are shown, as some are left out by the
// stream rule below.
export const ASK_ROWS = 40
export const SHOW_ROWS = 30

// ---------------------------------------------------------------- a station

// A station as the scene keeps it (favorites, the station tuned to, a list
// on disk): the few fields it shows and plays, under short names.
export type Station = {
  id: string // stationuuid ('' for a stream address typed in the settings)
  n: string // name
  u: string // the stream itself (url_resolved)
  h: string // homepage
  f: string // favicon: a picture on the station's own site
  t: string // its first tags
  c: string // country code
  k: string // codec
  b: number // kilobits a second, 0 when the directory does not know
}

const text = (value: any) => (typeof value === 'string' ? value.trim() : '')

export function stationOf(raw: any): Station | null {
  if (!raw || typeof raw !== 'object') return null
  const u = text(raw.url_resolved) || text(raw.url)
  const n = text(raw.name).replace(/\s+/g, ' ')
  if (!u || !n) return null
  const tags = text(raw.tags)
    .split(',')
    .map((tag) => tag.trim())
    .filter((tag) => tag && tag.length <= 24)
    .slice(0, 3)
  return {
    id: text(raw.stationuuid),
    n: n.length > 80 ? n.slice(0, 80) : n,
    u,
    h: text(raw.homepage),
    f: /^https?:\/\//i.test(text(raw.favicon)) ? text(raw.favicon) : '',
    t: tags.join(', '),
    c: text(raw.countrycode).toUpperCase().slice(0, 2),
    k: text(raw.codec).toUpperCase(),
    b: Math.max(0, Math.round(Number(raw.bitrate) || 0)),
  }
}

// Two stations are the same one: by the directory's id, or by the stream
// for a station typed in by its address.
export const sameStation = (a: Station | null | undefined, b: Station | null | undefined) =>
  !!a && !!b && (a.id && b.id ? a.id === b.id : a.u === b.u)

// ---------------------------------------------------------------- the stream rule

// Which streams the frame plays. A station passes when:
// - its address is the sound itself: not HLS (`hls` 1, a list of pieces
//   the frame's player does not follow from the network) and not a
//   playlist file (.pls, .m3u, .m3u8, .asx, .xspf);
// - its codec is MP3 or AAC (AAC+ is AAC with its high-efficiency parts),
//   the two a Raspberry Pi's player knows; a small board plays MP3 alone;
// - it sends at most `maxKbps` (maxKbpsOf): 320 on a Raspberry Pi, 128 on
//   a small board, where every kilobit is memory and Wi-Fi time. A station
//   whose rate the directory did not measure (0) passes;
// - the directory's last check of it went through.
export const CODECS = ['MP3', 'AAC', 'AAC+']
const BOARD_KBPS = 128
export const maxKbpsOf = (frame: any) => (frame && frame.embedded ? BOARD_KBPS : 320)
const codecsFor = (maxKbps: number) => (maxKbps === BOARD_KBPS ? ['MP3'] : CODECS)

const pathOf = (url: string) => url.split(/[?#]/)[0].toLowerCase()
export const isHls = (url: string) => pathOf(url).endsWith('.m3u8')
export const isPlaylist = (url: string) => /\.(pls|m3u|m3u8|asx|xspf)$/.test(pathOf(url))

export function playable(raw: any, maxKbps: number): boolean {
  if (!raw) return false
  const url = text(raw.url_resolved) || text(raw.url)
  if (!/^https?:\/\//i.test(url)) return false
  if (Number(raw.hls) === 1 || isPlaylist(url)) return false
  if (codecsFor(maxKbps).indexOf(text(raw.codec).toUpperCase()) < 0) return false
  const kbps = Number(raw.bitrate) || 0
  if (kbps > maxKbps) return false
  return raw.lastcheckok === undefined || Number(raw.lastcheckok) === 1
}

// The stations of an answer the frame can play, as kept.
export function stationsOf(rows: any, maxKbps: number, most = SHOW_ROWS): Station[] {
  const out: Station[] = []
  if (!Array.isArray(rows)) return out
  for (const row of rows) {
    if (out.length >= most) break
    if (!playable(row, maxKbps)) continue
    const station = stationOf(row)
    if (station && !out.some((each) => sameStation(each, station))) out.push(station)
  }
  return out
}

// The first stream a playlist file names (.pls: `File1=`, .m3u: the first
// line that is no comment), or '' when it names none.
export function streamIn(playlist: string): string {
  for (const raw of String(playlist || '').split(/\r?\n/)) {
    const line = raw.trim()
    const pls = /^File\d+\s*=\s*(\S+)/i.exec(line)
    const url = pls ? pls[1] : line.startsWith('#') ? '' : line
    if (/^https?:\/\/\S+$/i.test(url)) return url
  }
  return ''
}

export const hostOf = (url: string) => {
  const found = /^https?:\/\/([^/:?#]+)/i.exec(url)
  return found ? found[1].toLowerCase() : url
}

// A station from a stream address typed in the settings: the address itself
// when it is the sound, the first stream a .pls or .m3u names (read here,
// so the frame's player gets the stream and no list of further addresses),
// never HLS. `name` names it on the screen, else the stream's own name once
// it plays, else its host.
export function stationFromStream(url: string, name: string): { station?: Station; problem?: string } {
  const address = url.trim()
  if (!/^https?:\/\/\S+$/i.test(address)) return { problem: 'A Stream URL starts with http:// or https://.' }
  if (isHls(address)) return { problem: "That address is an HLS stream (.m3u8), which the frame does not play. Look for the station's MP3 or AAC stream." }
  let stream = address
  if (isPlaylist(address)) {
    const reply = frameos.httpRequest(address, { headers: { 'User-Agent': UA }, timeoutMs: 10000 })
    stream = reply && reply.status === 200 ? streamIn(String(reply.body || '')) : ''
    if (!stream) return { problem: 'That address is a playlist, and the frame could not read a stream from it.' }
    if (isHls(stream) || isPlaylist(stream)) return { problem: 'That playlist leads to another playlist or an HLS stream, which the frame does not play.' }
  }
  return { station: { id: '', n: name.trim() || hostOf(stream), u: stream, h: '', f: '', t: '', c: '', k: '', b: 0 } }
}

// ---------------------------------------------------------------- what is playing

// A stream's own words for what it plays now (Shoutcast and Icecast send a
// StreamTitle, most often "Artist - Title"), split for the screen. Null
// when the stream says nothing useful.
export function splitSong(said: string): { artist: string; title: string } | null {
  const line = String(said || '').replace(/\s+/g, ' ').trim()
  if (!line || /^[-\s.]*$/.test(line) || /^(unknown|untitled|n\/a)$/i.test(line)) return null
  const cut = line.indexOf(' - ')
  if (cut > 0 && cut < line.length - 3) return { artist: line.slice(0, cut).trim(), title: line.slice(cut + 3).trim() }
  return { artist: '', title: line }
}

// What the frame's player says of the stream (docs/audio.md "What a sound
// says of itself"): a radio's current song is `meta.stream`, its ICY
// StreamTitle, as it changes; a file's is its tags.
export function songOf(sound: any): { artist: string; title: string } | null {
  const meta = sound && sound.meta
  if (!meta || typeof meta !== 'object') return null
  if (text(meta.stream)) return splitSong(meta.stream)
  if (text(meta.title)) return { artist: text(meta.artist), title: text(meta.title) }
  return null
}
// The spectrum of what is heard now (`bars`, 0 to 1, low to high).
export function levelsOf(sound: any): number[] | null {
  const bars = sound && sound.bars
  if (!Array.isArray(bars) || !bars.length) return null
  return bars.slice(0, 75).map((v: any) => Math.max(0, Math.min(1, Number(v) || 0)))
}

// A share of the frame's volume, on the frame's own curve (docs/audio.md
// "One volume, one mute": gain is the cube of the level), so 50% here sounds
// like 50 on the frame's volume.
export const shareOf = (percent: number) => Math.round(Math.pow(Math.max(0, Math.min(100, percent)) / 100, 3) * 1000) / 1000

// ---------------------------------------------------------------- the directory

export type Servers = { list: string[]; at: number }
// One render's way to the directory: the servers known, which one answered,
// and whether the list changed (to be kept on disk).
export type Api = { servers: Servers; changed: boolean; now: number }
export type Reply = { status: number; data?: any; error?: string }

function getJson(url: string): Reply {
  const reply = frameos.httpRequest(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, timeoutMs: 10000 })
  if (!reply || !reply.status) return { status: 0, error: (reply && reply.error) || 'no answer' }
  let data: any = null
  try {
    data = reply.body ? JSON.parse(reply.body) : null
  } catch (e) {
    return { status: reply.status, error: 'not JSON' }
  }
  return { status: reply.status, data }
}

// A shuffled copy (the directory asks for the order to be random).
export function shuffled<T>(list: T[], random = Math.random): T[] {
  const out = list.slice()
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    const swap = out[i]
    out[i] = out[j]
    out[j] = swap
  }
  return out
}

// The server names in /json/servers (one row an address: a name with an
// IPv4 and an IPv6 address is in it twice).
export function serverNames(rows: any): string[] {
  const out: string[] = []
  if (!Array.isArray(rows)) return out
  for (const row of rows) {
    const name = text(row && row.name).toLowerCase()
    if (/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(name) && out.indexOf(name) < 0) out.push(name)
  }
  return out
}

function hostsOf(api: Api): string[] {
  const kept = api.servers
  if (!kept.list.length || api.now - (kept.at || 0) > SERVERS_FOR_MS) {
    const reply = getJson(`${ALL}/json/servers`)
    const names = reply.status === 200 ? serverNames(reply.data) : []
    if (names.length) {
      api.servers = { list: shuffled(names), at: api.now }
      api.changed = true
    }
  }
  const hosts = api.servers.list.slice(0, 3)
  const all = ALL.replace('https://', '')
  if (hosts.indexOf(all) < 0) hosts.push(all)
  return hosts
}

// One request to the directory, from the first server that answers. A
// server that fails is moved to the end of the list.
export function ask(api: Api, path: string): Reply {
  let last: Reply = { status: 0, error: 'no answer' }
  for (const host of hostsOf(api)) {
    last = getJson(`https://${host}${path}`)
    if (last.status >= 200 && last.status < 500 && !(last.status === 200 && last.error)) return last
    const at = api.servers.list.indexOf(host)
    if (at >= 0) {
      api.servers = { list: api.servers.list.filter((each) => each !== host).concat([host]), at: api.servers.at }
      api.changed = true
    }
  }
  return last
}

const q = encodeURIComponent

// A list of stations: what a shelf of the list view holds.
export type Shelf = { kind: 'favorites' | 'votes' | 'clicks' | 'genre' | 'country' | 'search'; arg: string }
// What every list asks: a small board for MP3 alone, or a third of the rows
// would be left out.
const tailOf = (maxKbps: number, rows: number) =>
  `reverse=true&hidebroken=true&bitrateMax=${maxKbps}${maxKbps === BOARD_KBPS ? '&codec=MP3' : ''}&limit=${rows}`
export function searchPath(shelf: Shelf, maxKbps: number, rows = ASK_ROWS): string {
  const tail = tailOf(maxKbps, rows)
  const arg = shelf.arg.trim()
  if (shelf.kind === 'votes') return `/json/stations/search?order=votes&${tail}`
  if (shelf.kind === 'genre') return `/json/stations/search?tag=${q(arg.toLowerCase())}&tagExact=true&order=clickcount&${tail}`
  if (shelf.kind === 'country')
    return /^[a-z]{2}$/i.test(arg)
      ? `/json/stations/search?countrycode=${q(arg.toUpperCase())}&order=clickcount&${tail}`
      : `/json/stations/search?country=${q(arg)}&order=clickcount&${tail}`
  if (shelf.kind === 'search') return `/json/stations/search?name=${q(arg)}&order=clickcount&${tail}`
  return `/json/stations/search?order=clickcount&${tail}`
}

export function readShelf(api: Api, shelf: Shelf, maxKbps: number): { stations?: Station[]; problem?: string } {
  const reply = ask(api, searchPath(shelf, maxKbps))
  if (reply.status === 200 && Array.isArray(reply.data)) return { stations: stationsOf(reply.data, maxKbps) }
  return { problem: problemOf(reply) }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// The station a name in the settings means: the one whose name is exactly
// that, else the most listened whose name holds it, of those the frame can
// play. A station's id (a uuid from the directory) is that station.
export function findStation(api: Api, name: string, maxKbps: number): { station?: Station; problem?: string } {
  const wanted = name.trim()
  const path = UUID.test(wanted)
    ? `/json/stations/byuuid?uuids=${q(wanted)}`
    : `/json/stations/search?name=${q(wanted)}&order=clickcount&${tailOf(maxKbps, ASK_ROWS)}`
  const reply = ask(api, path)
  if (reply.status !== 200 || !Array.isArray(reply.data)) return { problem: problemOf(reply) }
  const stations = stationsOf(reply.data, maxKbps, ASK_ROWS)
  const exact = stations.find((each) => each.n.toLowerCase() === wanted.toLowerCase())
  const station = exact || stations[0]
  if (station) return { station }
  return {
    problem: reply.data.length
      ? `"${wanted}" has no stream this frame can play (it plays ${maxKbps === BOARD_KBPS ? 'MP3' : 'MP3 and AAC'} streams).`
      : `No station called "${wanted}" in the directory.`,
  }
}

// Counts a person's pick (the directory's /json/url, once a day a station
// and address on its side).
export function click(api: Api, id: string): boolean {
  if (!id) return false
  const reply = ask(api, `/json/url/${q(id)}`)
  return reply.status === 200 && !!reply.data && String(reply.data.ok) === 'true'
}

// The countries with the most stations, for the Countries page:
// [code, name, stations].
export type Country = [string, string, number]
const SHORT_NAMES: Record<string, string> = {
  US: 'United States',
  GB: 'United Kingdom',
  RU: 'Russia',
  KR: 'South Korea',
  KP: 'North Korea',
  IR: 'Iran',
  TW: 'Taiwan',
  VE: 'Venezuela',
  BO: 'Bolivia',
  TZ: 'Tanzania',
  MD: 'Moldova',
  SY: 'Syria',
  VN: 'Vietnam',
  LA: 'Laos',
  CD: 'DR Congo',
  NL: 'Netherlands',
  PH: 'Philippines',
  DO: 'Dominican Republic',
  AE: 'United Arab Emirates',
  CZ: 'Czechia',
}
export function countryName(code: string, name: string) {
  return SHORT_NAMES[code] || text(name).replace(/^the\s+/i, '')
}
export function countriesOf(rows: any, most = 80): Country[] {
  const out: Country[] = []
  if (!Array.isArray(rows)) return out
  for (const row of rows) {
    const code = text(row && row.iso_3166_1).toUpperCase()
    const count = Number(row && row.stationcount) || 0
    if (!/^[A-Z]{2}$/.test(code) || count <= 0) continue
    out.push([code, countryName(code, row.name), count])
    if (out.length >= most) break
  }
  return out.sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
}
export function readCountries(api: Api): { countries?: Country[]; problem?: string } {
  const reply = ask(api, '/json/countries?order=stationcount&reverse=true&hidebroken=true&limit=80')
  if (reply.status === 200 && Array.isArray(reply.data)) return { countries: countriesOf(reply.data) }
  return { problem: problemOf(reply) }
}

// Kind words for a request that did not go through.
export function problemOf(reply: Reply): string {
  const error = String(reply.error || '')
  if (/^Local network access is off/i.test(error))
    return "The frame may not reach that address: it is on your local network and this frame's Local network access is off."
  if (!reply.status) return 'The station directory could not be reached. Is the frame online?'
  if (reply.status === 429) return 'The station directory asks the frame to wait a little.'
  if (reply.status >= 500) return 'The station directory is not answering right now.'
  return `The station directory said no (HTTP ${reply.status}).`
}

// ---------------------------------------------------------------- what is kept

// Fields this render wrote: frameos.setState shows in app.state by the next
// render, so within one the newest is read from here.
let wrote: Record<string, any> = {}
export function newPass() {
  wrote = {}
}
// A private json field, as an object or a list.
export function stored<T>(app: any, key: string, empty: T): T {
  let value = key in wrote ? wrote[key] : app.state[key]
  if (typeof value === 'string') {
    try {
      value = value ? JSON.parse(value) : null
    } catch (e) {
      value = null
    }
  }
  if (Array.isArray(empty)) return (Array.isArray(value) ? value : empty) as T
  return (value && typeof value === 'object' && !Array.isArray(value) ? value : empty) as T
}
export function store(key: string, value: any) {
  wrote[key] = value
  frameos.setState(key, value)
}
