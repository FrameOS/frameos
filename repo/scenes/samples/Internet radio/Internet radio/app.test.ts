import { GENRES, dialOf, get, nextSleep, onEvent, shelfTitle, sleepStep, soundHere, statusOf, stepFrom, withFavorite } from './app'
import {
  ALL, UA, ask, countriesOf, findStation, isHls, isPlaylist, levelsOf, maxKbpsOf, playable, searchPath, serverNames, shareOf,
  shuffled, songOf, splitSong, stationFromStream, stationOf, stationsOf, streamIn,
} from './radio'
import { ICONS, initialsOf, levelCells, levelPalette, themeOf, tileColor } from './ui'

// Real answers of Radio Browser (de1.api.radio-browser.info, 2026-12-19),
// cut to the fields the scene reads: stations from a search for "jazz", the
// most listened (two of them HLS), one in OGG, one at 320 kbps in AAC and one
// whose rate the directory did not measure.
const STATIONS = [
  {"stationuuid": "d28420a4-eccf-47a2-ace1-088c7e7cb7e0", "name": "101 SMOOTH JAZZ", "url": "http://www.101smoothjazz.com/101-smoothjazz.m3u", "url_resolved": "http://jking.cdnstream1.com/b22139_128mp3", "homepage": "http://101smoothjazz.com/", "favicon": "http://101smoothjazz.com/favicon.ico", "tags": "easy listening,jazz,smooth jazz", "country": "The United States Of America", "countrycode": "US", "language": "english", "votes": 93832, "codec": "MP3", "bitrate": 192, "hls": 0, "lastcheckok": 1, "clickcount": 1935},
  {"stationuuid": "9610c519-0601-11e8-ae97-52543be04c81", "name": ".977 Smooth Jazz", "url": "http://playerservices.streamtheworld.com/pls/977_SMOOJAZZ.pls", "url_resolved": "http://26353.live.streamtheworld.com/977_SMOOJAZZ_SC", "homepage": "http://www.977music.com/", "favicon": "", "tags": "jazz,smooth jazz", "country": "The United States Of America", "countrycode": "US", "language": "english", "votes": 22070, "codec": "MP3", "bitrate": 128, "hls": 0, "lastcheckok": 1, "clickcount": 135},
  {"stationuuid": "96237848-0601-11e8-ae97-52543be04c81", "name": "Jazz Lounge", "url": "http://eu8.fastcast4u.com:5068/;", "url_resolved": "http://eu8.fastcast4u.com:5068/;", "homepage": "http://shoutcast.flashradio.info/#/Jazz/1292701/", "favicon": "", "tags": "320kbps,classic jazz,jazz,smooth jazz", "country": "Malaysia", "countrycode": "MY", "language": "english", "votes": 18277, "codec": "MP3", "bitrate": 320, "hls": 0, "lastcheckok": 1, "clickcount": 124},
  {"stationuuid": "961f9f7f-0601-11e8-ae97-52543be04c81", "name": "Jazz London Radio", "url": "http://radio.canstream.co.uk:8075/live.mp3", "url_resolved": "http://radio.canstream.co.uk:8075/live.mp3", "homepage": "http://www.jazzlondonradio.com/", "favicon": "https://www.jazzlondonradio.com/images/favicon.ico", "tags": "jazz", "country": "The United Kingdom Of Great Britain And Northern Ireland", "countrycode": "GB", "language": "", "votes": 12808, "codec": "MP3", "bitrate": 256, "hls": 0, "lastcheckok": 1, "clickcount": 147},
  {"stationuuid": "5b9ceedf-eb85-11e9-a96c-52543be04c81", "name": "FIP Jazz", "url": "http://icecast.radiofrance.fr/fipjazz-hifi.aac", "url_resolved": "http://icecast.radiofrance.fr/fipjazz-hifi.aac", "homepage": "https://www.fip.fr/jazz/webradio", "favicon": "https://www.fip.fr/dist/favicons/logo-120.png", "tags": "aac,jazz,public radio,radio france", "country": "France", "countrycode": "FR", "language": "french", "votes": 11380, "codec": "AAC", "bitrate": 192, "hls": 0, "lastcheckok": 1, "clickcount": 147},
  {"stationuuid": "042d3140-227c-4fac-9387-4903b692d5f2", "name": "RTL", "url": "https://live.m6radio.quortex.io/webM89Hc99XApzgfhXNX8ASN5/grouprtl/national/short/audio-64000/index.m3u8", "url_resolved": "https://live.m6radio.quortex.io/webM89Hc99XApzgfhXNX8ASN5/grouprtl/national/short/audio-64000/index.m3u8", "homepage": "https://www.rtl.fr/", "favicon": "https://duckduckgo.com/i/035a5e15d396c67a.png", "tags": "généraliste", "country": "France", "countrycode": "FR", "language": "", "votes": 3632, "codec": "AAC", "bitrate": 64, "hls": 1, "lastcheckok": 1, "clickcount": 3028},
  {"stationuuid": "fb1fd397-78fd-11ea-8a3b-52543be04c81", "name": "Power POP", "url": "https://listen.powerapp.com.tr/powerpop/128/chunks.m3u8", "url_resolved": "https://listen.powerapp.com.tr/powerpop/128/chunks.m3u8", "homepage": "https://www.powerapp.com.tr/powerpop/", "favicon": "https://www.powerapp.com.tr/i/favicov2/apple-icon-120x120.png?v=817", "tags": "00s,70s,80s,90s,pop,rock", "country": "Türkiye", "countrycode": "TR", "language": "turkish", "votes": 11689, "codec": "UNKNOWN", "bitrate": 0, "hls": 1, "lastcheckok": 1, "clickcount": 1287},
  {"stationuuid": "02b19b6c-e106-47ac-9628-39c5c5b591ac", "name": "KRAL FM", "url": "https://dygedge2.radyotvonline.net/kralfm/playlist.m3u8", "url_resolved": "https://dygedge2.radyotvonline.net/kralfm/playlist.m3u8", "homepage": "https://www.kralmuzik.com.tr/", "favicon": "https://www.kralmuzik.com.tr/app/themes/kral/assets/images/kralmuzik_logo.png?v=2", "tags": "", "country": "Türkiye", "countrycode": "TR", "language": "", "votes": 580, "codec": "AAC", "bitrate": 128, "hls": 1, "lastcheckok": 1, "clickcount": 1073},
  {"stationuuid": "e35e3676-58e2-48ba-94bf-e32cc024b7cb", "name": " Nightwave Plaza ", "url": "https://radio.plaza.one/ogg", "url_resolved": "https://radio.plaza.one/ogg", "homepage": "https://plaza.one/", "favicon": "", "tags": "ambient,chillwave,citypop,disco,electronic,elevatormusic,futurefunk,japanesedisco,lofi,mallsoft,plunderphonics,retrowave,signalwave,slowed,synthwave,vaporwave", "country": "The Russian Federation", "countrycode": "RU", "language": "english", "votes": 55, "codec": "OGG", "bitrate": 64, "hls": 0, "lastcheckok": 1, "clickcount": 65},
  {"stationuuid": "9617a958-0601-11e8-ae97-52543be04c81", "name": "Radio Paradise Main Mix (EU) 320k AAC", "url": "http://stream-uk1.radioparadise.com/aac-320", "url_resolved": "http://stream-uk1.radioparadise.com/aac-320", "homepage": "https://radioparadise.com/", "favicon": "https://radioparadise.com/apple-touch-icon.png", "tags": "california,eclectic,free,internet,non-commercial,paradise,radio", "country": "The United States Of America", "countrycode": "US", "language": "english", "votes": 327395, "codec": "AAC", "bitrate": 320, "hls": 0, "lastcheckok": 1, "clickcount": 1472},
  {"stationuuid": "96494925-0601-11e8-ae97-52543be04c81", "name": "RFE/RL Radio Farda", "url": "http://rfe21.akacast.akamaistream.net/7/751/437779/v1/ibb.akacast.akamaistream.net/rfe21", "url_resolved": "http://rfe21.akacast.akamaistream.net/7/751/437779/v1/ibb.akacast.akamaistream.net/rfe21", "homepage": "http://www.radiofarda.com/", "favicon": "http://www.radiofarda.com//Content/responsive/RFE/img/webApp/favicon.ico", "tags": "music,news,persian,rfe-rl,talk", "country": "Czechia", "countrycode": "CZ", "language": "persian", "votes": 104400, "codec": "MP3", "bitrate": 0, "hls": 0, "lastcheckok": 1, "clickcount": 254},
]
const JAZZ = STATIONS.slice(0, 5)
const HLS = STATIONS.filter((each) => each.hls === 1)
const OGG = STATIONS.find((each) => each.codec === 'OGG')!
const HIFI = STATIONS.find((each) => each.bitrate === 320 && each.codec === 'AAC')!
const UNMEASURED = STATIONS.find((each) => each.bitrate === 0 && each.hls === 0)!
// all.api.radio-browser.info/json/servers: one row an address, so a server
// with IPv4 and IPv6 is in it twice.
const SERVERS = [
  { ip: '91.98.4.78', name: 'de1.api.radio-browser.info' },
  { ip: '2a01:4f8:1c1d:699::1', name: 'de1.api.radio-browser.info' },
]
const COUNTRIES = [
  { name: 'The United States Of America', iso_3166_1: 'US', stationcount: 12318 },
  { name: 'Germany', iso_3166_1: 'DE', stationcount: 6807 },
  { name: 'France', iso_3166_1: 'FR', stationcount: 3157 },
  { name: 'The Russian Federation', iso_3166_1: 'RU', stationcount: 2440 },
]
// A real .pls (cut to three entries) and a real .m3u, as stations' sites serve them.
const PLS = '[playlist]\nFile1=http://29319.live.streamtheworld.com:80/977_SMOOJAZZ_SC\nFile2=http://29319.live.streamtheworld.com:3690/977_SMOOJAZZ_SC\nTitle1=One\nNumberOfEntries=3\n'
const M3U = '#EXTM3U\n#EXTINF:0, One\nhttp://jking.cdnstream1.com/b22139_128mp3\n'

const NOW = new Date(2026, 11, 19, 21, 0, 0).getTime()
function when<T>(ms: number, run: () => T): T {
  const real = Date.now
  Date.now = () => ms
  try {
    return run()
  } finally {
    Date.now = real
  }
}

// The words of a drawn tree, joined.
function words(node: any): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(words).join(' ')
  return words(node.props && node.props.children)
}
// The <Scene>s in a tree, by their props.
function scenesIn(node: any, out: any[] = []): any[] {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const each of node) scenesIn(each, out)
    return out
  }
  if (node.type === Scene) out.push(node.props || {})
  scenesIn(node.props && node.props.children, out)
  return out
}
// Everything with an onClick: its words, and the icon it draws.
function pressables(node: any, out: any[] = []): any[] {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const each of node) pressables(each, out)
    return out
  }
  const props = node.props || {}
  if (typeof props.onClick === 'function') out.push({ text: words(node), icons: iconsIn(node), onClick: props.onClick })
  pressables(props.children, out)
  return out
}
function iconsIn(node: any, out: string[] = []): string[] {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const each of node) iconsIn(each, out)
    return out
  }
  const d = node.props && node.props.d
  for (const name of Object.keys(ICONS)) if (ICONS[name] === d) out.push(name)
  iconsIn(node.props && node.props.children, out)
  return out
}
function press(tree: any, what: string) {
  const found = pressables(tree).find((each) => each.text.includes(what) || each.icons[0] === what)
  if (!found) throw new Error(`nothing to press says ${what}`)
  return found.onClick()
}

// A Radio Browser that answers as it does, and counts what it is asked.
type Answers = Record<string, (url: string) => any>
function directory(answers: Answers = {}) {
  return mock.httpRequest((url: string) => {
    for (const key of Object.keys(answers)) if (url.includes(key)) return answers[key](url)
    if (url === `${ALL}/json/servers`) return mock.json(SERVERS)
    if (url.includes('/json/stations/byuuid')) return mock.json(STATIONS.filter((each) => url.includes(each.stationuuid)))
    if (url.includes('/json/stations/search')) return mock.json(STATIONS)
    if (url.includes('/json/countries')) return mock.json(COUNTRIES)
    const clicked = /\/json\/url\/([^?]+)/.exec(url)
    if (clicked) {
      const station = STATIONS.find((each) => each.stationuuid === clicked[1])
      return mock.json({ ok: 'true', message: 'retrieved station url', stationuuid: clicked[1], name: station?.name, url: station?.url })
    }
    if (url.endsWith('.pls')) return mock.response(200, PLS)
    return mock.response(404, 'not found')
  })
}
const asked = (http: any, part: string) => http.calls.filter(([url]: any) => url.includes(part)).length

// A frame with a speaker: frameos.audio answers as a Pi's player does. Its
// stop time is kept as the mixer keeps it: left out it stays, null or 0
// clears it, and once it has come the sound is stopped (and has none) until
// a seek starts it again.
function speaker(ref: any = {}) {
  const kept = { stopAt: null as number | null, stopped: false }
  const audio = mock.fn((key: string, options: any) => {
    if (!kept.stopped && kept.stopAt && Date.now() >= kept.stopAt) {
      kept.stopped = true
      kept.stopAt = null
    }
    if (options && 'stopAt' in options && !kept.stopped) kept.stopAt = options.stopAt || null
    return {
      __frameosType: 'audio', id: 1, audio: key, source: `internet-radio/${key}`, src: options?.src, state: kept.stopped ? 'stopped' : 'playing',
      live: true, duration: null, audible: !kept.stopped, background: options?.background !== false, stopAt: kept.stopAt,
      mixer: { volume: 100, muted: false }, meta: { stream: 'Ella Fitzgerald - Misty', name: 'Some station' },
      bars: options?.bars ? [0.2, 0.9, 0.5, 0.1] : undefined, ...ref,
    }
  })
  const release = mock.fn(() => {
    kept.stopAt = null
    kept.stopped = false
    return true
  })
  const seek = mock.fn(() => {
    kept.stopped = false
    return true
  })
  frameos.audio = audio
  frameos.releaseVideo = release
  frameos.seekVideo = seek
  return { audio, release, seek, kept }
}
const lastAsked = (audio: any) => audio.calls[audio.calls.length - 1][1]
const PI = { sceneId: 'internet-radio', fast: true, paper: false, color: true, video: true, sound: { volume: 60, muted: false, feedback: 'speaker', media: 'speaker' } }
const EPAPER = { ...PI, fast: false, paper: true }
const piApp = (state: any = {}, frame: any = PI) => makeApp({ state, frame })
const tunedTo = (raw: any, on = true) => ({ tuned: { s: stationOf(raw), on } })
const button = (role: string) => makeContext({ event: 'button', payload: { label: 'KEY', role, action: 'press' } })

describe('stations', () => {
  it('keeps the fields it shows and plays, under short names', () => {
    const station = stationOf({ ...JAZZ[0], name: '  A   name ', favicon: 'data:image/png;base64,AAAA' })!
    expect(station).toEqual({
      id: JAZZ[0].stationuuid, n: 'A name', u: JAZZ[0].url_resolved, h: JAZZ[0].homepage, f: '',
      t: 'easy listening, jazz, smooth jazz', c: 'US', k: 'MP3', b: 192,
    })
    expect(stationOf({ name: 'No stream' })).toBe(null)
  })

  it('plays a direct MP3 or AAC stream, never HLS, a playlist or another codec', () => {
    for (const each of JAZZ) expect(playable(each, 320)).toBe(true)
    for (const each of HLS) expect(playable(each, 320)).toBe(false)
    expect(playable(OGG, 320)).toBe(false)
    expect(playable({ ...JAZZ[0], url_resolved: 'http://example.com/live.pls' }, 320)).toBe(false)
    expect(playable({ ...JAZZ[0], lastcheckok: 0 }, 320)).toBe(false)
    expect(isHls('https://a.example/x/index.m3u8?token=1')).toBe(true)
    expect(isPlaylist('http://a.example/977.PLS')).toBe(true)
    expect(isPlaylist('http://a.example/live.mp3')).toBe(false)
  })

  it('holds a small board to 128 kbps, a Pi to 320, and lets an unmeasured rate through', () => {
    expect(maxKbpsOf({ embedded: true })).toBe(128)
    expect(maxKbpsOf({ embedded: false })).toBe(320)
    expect(playable(HIFI, 320)).toBe(true)
    expect(playable(HIFI, 128)).toBe(false)
    expect(playable(UNMEASURED, 128)).toBe(true)
    // An ESP32 plays no AAC.
    expect(playable({ ...HIFI, bitrate: 64 }, 320)).toBe(true)
    expect(playable({ ...HIFI, bitrate: 64 }, 128)).toBe(false)
    const kept = stationsOf(STATIONS, 128).map((each) => each.n)
    expect(kept).not.toContain(HIFI.name)
    expect(stationsOf(STATIONS, 128).map((each) => each.b)).toEqual([128, 0])
    expect(stationsOf(STATIONS, 320, 3).length).toBe(3)
  })

  it('shows every station the directory sends that the frame can play, once each, in its order', () => {
    const doubled = STATIONS.concat([STATIONS[0]])
    const kept = stationsOf(doubled, 320)
    expect(kept.map((each) => each.id)).toEqual(STATIONS.filter((each) => playable(each, 320)).map((each) => each.stationuuid))
  })

  it('reads the first stream of a .pls and of an .m3u', () => {
    expect(streamIn(PLS)).toBe('http://29319.live.streamtheworld.com:80/977_SMOOJAZZ_SC')
    expect(streamIn(M3U)).toBe('http://jking.cdnstream1.com/b22139_128mp3')
    expect(streamIn('#EXTM3U\n')).toBe('')
  })

  it('draws initials on a color the same each time for a station without a picture', () => {
    expect(initialsOf('Harbor Lights Radio')).toBe('HL')
    expect(initialsOf('.123 Night Jazz')).toBe('1N')
    expect(initialsOf('AB/CD Radio One')).toBe('AC')
    expect(initialsOf('Kiosk')).toBe('KI')
    const t = themeOf({ frame: PI, state: {} })
    expect(tileColor(t, 'Some station')).toBe(tileColor(t, 'Some station'))
  })
})

describe('what plays', () => {
  it('splits a stream title into artist and title, and says nothing of an empty one', () => {
    expect(splitSong('Ella Fitzgerald - Misty')).toEqual({ artist: 'Ella Fitzgerald', title: 'Misty' })
    expect(splitSong('The morning news')).toEqual({ artist: '', title: 'The morning news' })
    expect(splitSong(' - ')).toBe(null)
    expect(splitSong('Unknown')).toBe(null)
  })

  it("reads the stream's StreamTitle, then a file's tags, and the bars", () => {
    expect(songOf({ meta: { stream: 'A - B', title: 'File' } })).toEqual({ artist: 'A', title: 'B' })
    expect(songOf({ meta: { title: 'Track', artist: 'Band' } })).toEqual({ artist: 'Band', title: 'Track' })
    expect(songOf({ state: 'playing' })).toBe(null)
    expect(levelsOf({ bars: [0.5, 2, -1, 'x'] })).toEqual([0.5, 1, 0, 0])
    expect(levelsOf({})).toBe(null)
  })

  it("gives the radio's volume the frame's own curve", () => {
    expect(shareOf(100)).toBe(1)
    expect(shareOf(50)).toBe(0.125)
    expect(shareOf(0)).toBe(0)
    expect(shareOf(150)).toBe(1)
  })

  it('says why a frame plays nothing, before it tries', () => {
    speaker()
    expect(soundHere({ frame: PI }).ok).toBe(true)
    expect(soundHere({ frame: { ...PI, embedded: true, sound: { ...PI.sound, media: '' } } }).why).toContain('no speaker for the radio')
    expect(soundHere({ frame: { ...PI, video: false } }).ok).toBe(true)
    expect(soundHere({ frame: { ...PI, sound: { ...PI.sound, media: '' } } }).why).toContain('No speaker is connected')
  })

  it("puts a local stream's refusal in plain words", () => {
    const tuned = { s: stationOf(JAZZ[0]), on: true }
    const status = statusOf(tuned, { state: 'error', error: 'Local network access is off for this frame: 192.168.1.5' }, { ok: true, why: '' })
    expect(status.problem).toContain("Local network access is off. Turn it on in the frame's settings")
    expect(statusOf(tuned, { state: 'ended' }, { ok: true, why: '' }).text).toBe('Off the air')
    expect(statusOf(tuned, { state: 'loading' }, { ok: true, why: '' }).text).toBe('Tuning in')
  })
})

describe('the directory', () => {
  it('takes each server once from /json/servers, and shuffles without losing any', () => {
    expect(serverNames(SERVERS)).toEqual(['de1.api.radio-browser.info'])
    expect(serverNames([{ name: 'bad host/../x' }, { name: 'at1.api.radio-browser.info' }])).toEqual(['at1.api.radio-browser.info'])
    let seed = 0.3
    const mixed = shuffled(['a', 'b', 'c', 'd'], () => (seed = (seed * 7.1) % 1))
    expect(mixed.slice().sort()).toEqual(['a', 'b', 'c', 'd'])
  })

  it('asks for the servers first, says who it is, and asks one of them', () => {
    const http = directory()
    const api = { servers: { list: [], at: 0 }, changed: false, now: NOW }
    const reply = ask(api, '/json/stations/search?order=votes')
    expect(reply.status).toBe(200)
    expect(http.calls[0][0]).toBe(`${ALL}/json/servers`)
    expect(http.calls[1][0]).toBe('https://de1.api.radio-browser.info/json/stations/search?order=votes')
    expect(http.calls[1][1].headers['User-Agent']).toBe(UA)
    expect(api.changed).toBe(true)
    expect(api.servers).toEqual({ list: ['de1.api.radio-browser.info'], at: NOW })
  })

  it('goes to the next server when one fails, and keeps the list a week', () => {
    const http = directory({ 'https://de1.': () => mock.response(503, 'down') })
    const api = { servers: { list: ['de1.api.radio-browser.info', 'fi1.api.radio-browser.info'], at: NOW - 3600 * 1000 }, changed: false, now: NOW }
    const reply = ask(api, '/json/countries')
    expect(reply.status).toBe(200)
    expect(http.calls.map(([url]: any) => url)).toEqual([
      'https://de1.api.radio-browser.info/json/countries',
      'https://fi1.api.radio-browser.info/json/countries',
    ])
    expect(api.servers.list).toEqual(['fi1.api.radio-browser.info', 'de1.api.radio-browser.info'])
    const later = { servers: api.servers, changed: false, now: NOW + 8 * 86400 * 1000 }
    ask(later, '/json/countries')
    expect(asked(http, '/json/servers')).toBe(1)
  })

  it('asks for what each list shows, never a broken station or one over the rate', () => {
    expect(searchPath({ kind: 'votes', arg: '' }, 320)).toBe('/json/stations/search?order=votes&reverse=true&hidebroken=true&bitrateMax=320&limit=40')
    expect(searchPath({ kind: 'clicks', arg: '' }, 128)).toContain('order=clickcount&reverse=true&hidebroken=true&bitrateMax=128&codec=MP3&limit=40')
    expect(searchPath({ kind: 'genre', arg: 'Hip Hop' }, 320)).toContain('tag=hip%20hop&tagExact=true&order=clickcount')
    expect(searchPath({ kind: 'country', arg: 'de' }, 320)).toContain('countrycode=DE&order=clickcount')
    expect(searchPath({ kind: 'country', arg: 'Germany' }, 320)).toContain('country=Germany&order=clickcount')
    expect(searchPath({ kind: 'search', arg: 'jazz & blues' }, 320)).toContain('name=jazz%20%26%20blues&order=clickcount')
  })

  it('finds a station by its exact name first, by its id, and says when none plays', () => {
    directory()
    const api = { servers: { list: ['de1.api.radio-browser.info'], at: NOW }, changed: false, now: NOW }
    expect(findStation(api, JAZZ[3].name.toLowerCase(), 320).station!.id).toBe(JAZZ[3].stationuuid)
    expect(findStation(api, JAZZ[4].stationuuid, 320).station!.n).toBe(JAZZ[4].name)
    directory({ '/json/stations/search': () => mock.json(HLS) })
    expect(findStation(api, 'pop', 320).problem).toContain('has no stream this frame can play')
    directory({ '/json/stations/search': () => mock.json([]) })
    expect(findStation(api, 'nothing like it', 320).problem).toBe('No station called "nothing like it" in the directory.')
  })

  it('names the countries plainly, in order', () => {
    expect(countriesOf(COUNTRIES).map((each) => each[1])).toEqual(['France', 'Germany', 'Russia', 'United States'])
  })

  it('plays a playlist address by its first stream, and refuses HLS', () => {
    const http = directory()
    const found = stationFromStream('http://playerservices.example.com/pls/STATION.pls', '')
    expect(found.station!.u).toBe('http://29319.live.streamtheworld.com:80/977_SMOOJAZZ_SC')
    expect(found.station!.n).toBe('29319.live.streamtheworld.com')
    expect(http.calls[0][1].headers['User-Agent']).toBe(UA)
    expect(stationFromStream('https://a.example/live/index.m3u8', '').problem).toContain('HLS')
    expect(stationFromStream('ftp://a.example/live', '').problem).toContain('http://')
  })
})

describe('the list', () => {
  it('shows the top voted at the first render, and keeps it on the frame for six hours', () => {
    const http = directory()
    const app = piApp()
    const tree = when(NOW, () => get(app, makeContext()))
    expect(asked(http, 'order=votes')).toBe(1)
    expect(words(tree)).toContain('Top voted')
    expect(words(tree)).toContain(JAZZ[4].name)
    expect(words(tree)).not.toContain(OGG.name.trim())
    expect(app.state.listed.items.length).toBe(stationsOf(STATIONS, 320).length)
    expect(app.state.servers.list).toEqual(['de1.api.radio-browser.info'])
    when(NOW + 3600 * 1000, () => get(app, makeContext()))
    expect(asked(http, 'order=votes')).toBe(1)
    when(NOW + 7 * 3600 * 1000, () => get(app, makeContext()))
    expect(asked(http, 'order=votes')).toBe(2)
  })

  it('keeps the last list when the directory is down, says so, and asks again a minute later', () => {
    let down = false
    const http = directory({ '/json/stations': () => (down ? mock.response(0, '', { error: 'connection refused' }) : mock.json(STATIONS)) })
    const app = piApp()
    when(NOW, () => get(app, makeContext()))
    down = true
    const tree = when(NOW + 7 * 3600 * 1000, () => get(app, makeContext()))
    expect(words(tree)).toContain('The station directory could not be reached')
    expect(words(tree)).toContain('as of 21:00')
    expect(words(tree)).toContain(JAZZ[0].name)
    expect(app.nextSleep).toBe(60)
    const before = asked(http, '/json/stations')
    when(NOW + 7 * 3600 * 1000 + 20000, () => get(app, makeContext()))
    expect(asked(http, '/json/stations')).toBe(before)
    when(NOW + 7 * 3600 * 1000 + 61000, () => get(app, makeContext()))
    expect(asked(http, '/json/stations')).toBeGreaterThan(before)
  })

  it('browses a genre and a country from their pages', () => {
    const http = directory()
    const app = piApp()
    let tree = when(NOW, () => get(app, makeContext()))
    press(tree, 'Genres')
    tree = when(NOW, () => get(app, makeContext()))
    expect(words(tree)).toContain('World music')
    press(tree, 'Jazz')
    tree = when(NOW, () => get(app, makeContext()))
    expect(asked(http, 'tag=jazz&tagExact=true')).toBe(1)
    press(tree, 'Countries')
    tree = when(NOW, () => get(app, makeContext()))
    expect(words(tree)).toContain('United States')
    press(tree, 'Germany')
    tree = when(NOW, () => get(app, makeContext()))
    expect(asked(http, 'countrycode=DE')).toBe(1)
    expect(words(tree)).toContain('Germany')
    expect(GENRES.length).toBeGreaterThan(20)
  })

  it('asks the settings first: a genre named there, until one is picked on the frame', () => {
    const http = directory()
    const app = piApp({ list: 'genre', genre: 'Jazz' })
    let tree = when(NOW, () => get(app, makeContext()))
    expect(asked(http, 'tag=jazz')).toBe(1)
    expect(words(tree)).toContain('Jazz')
    press(tree, 'Most listened')
    tree = when(NOW, () => get(app, makeContext()))
    expect(words(tree)).toContain('Most listened')
    tree = when(NOW + 1000, () => get(app, makeContext()))
    expect(words(tree)).toContain('Most listened')
    app.state.genre = 'news'
    tree = when(NOW + 2000, () => get(app, makeContext()))
    expect(asked(http, 'tag=news')).toBe(1)
    expect(shelfTitle({ kind: 'country', arg: 'fr' }, [])).toBe('FR')
  })
})

describe('playing', () => {
  it('plays a station tapped in the list, counts the pick once, and plays in the background', () => {
    const http = directory()
    const { audio } = speaker()
    const app = piApp({ volume: 50 })
    let tree = when(NOW, () => get(app, makeContext()))
    press(tree, JAZZ[4].name)
    tree = when(NOW + 1000, () => get(app, makeContext()))
    expect(http.calls.filter(([url]: any) => url.endsWith(`/json/url/${JAZZ[4].stationuuid}`)).length).toBe(1)
    const [key, options] = audio.calls[audio.calls.length - 1]
    expect(key).toBe('radio')
    expect(options).toMatchObject({ src: JAZZ[4].url_resolved, volume: 0.125, background: true, paused: false })
    // The levels are no part of this render's: a copy of the scene draws them.
    expect(options.bars).toBe(undefined)
    expect(scenesIn(tree)).toMatchObject([{ id: 'internet-radio', part: 'levels', bg: '#0b1324', accent: '#fbbf24' }])
    expect(words(tree)).toContain('On air')
    expect(words(tree)).toContain('Misty')
    expect(words(tree)).toContain('Ella Fitzgerald')
    expect(app.state.tuned.s.id).toBe(JAZZ[4].stationuuid)
    when(NOW + 2000, () => get(app, makeContext()))
    expect(asked(http, '/json/url/')).toBe(1)
  })

  it('stops with the play button, which lets the stream go', () => {
    directory()
    const { release } = speaker()
    const app = piApp(tunedTo(JAZZ[0]))
    let tree = when(NOW, () => get(app, makeContext()))
    press(tree, 'stop')
    tree = when(NOW + 1000, () => get(app, makeContext()))
    expect(release.calls).toEqual([[{ id: 1 }]])
    expect(app.state.tuned.on).toBe(false)
    expect(words(tree)).toContain('Stopped')
    expect(pressables(tree).some((each) => each.icons[0] === 'play')).toBe(true)
  })

  it('shows a radio stopped on the frame page as stopped, and starts it again with Play', () => {
    directory()
    const { audio, seek } = speaker({ state: 'stopped', id: 1 })
    const app = piApp(tunedTo(JAZZ[0]))
    let tree = when(NOW, () => get(app, makeContext()))
    expect(app.state.tuned.on).toBe(false)
    expect(words(tree)).toContain('Stopped')
    press(tree, 'play')
    audio.mockImplementation((key: string, options: any) => ({ __frameosType: 'audio', id: 1, state: seek.calls.length ? 'loading' : 'stopped', src: options.src }))
    tree = when(NOW + 1000, () => get(app, makeContext()))
    expect(seek.calls.length).toBe(1)
    expect(seek.calls[0][1]).toBe(0)
    expect(words(tree)).toContain('Tuning in')
  })

  it('tunes through the favorites with the keys, and plays and stops with the Action key', () => {
    directory()
    speaker()
    const favorites = JAZZ.slice(0, 3).map(stationOf)
    const app = piApp({ ...tunedTo(JAZZ[0]), favorites })
    when(NOW, () => get(app, makeContext()))
    expect(onEvent(app, button('next'))).toBe(true)
    expect(app.state.tuned.s.id).toBe(JAZZ[1].stationuuid)
    expect(onEvent(app, button('prev'))).toBe(true)
    expect(onEvent(app, button('prev'))).toBe(true)
    expect(app.state.tuned.s.id).toBe(JAZZ[2].stationuuid)
    expect(onEvent(app, button('primary'))).toBe(true)
    expect(app.state.tuned.on).toBe(false)
    app.state.keys = false
    expect(onEvent(app, button('next'))).toBe(false)
    expect(stepFrom([], null, 1)).toBe(null)
    expect(dialOf([favorites[0]], [favorites[1], favorites[2]]).length).toBe(2)
  })

  it('goes back to the list, and from the list out of the scene', () => {
    directory()
    speaker()
    const app = piApp(tunedTo(JAZZ[0]))
    const tree = when(NOW, () => get(app, makeContext()))
    expect(words(tree)).toContain('On air')
    expect(onEvent(app, makeContext({ event: 'back' }))).toBe(true)
    const list = when(NOW + 1000, () => get(app, makeContext()))
    expect(words(list)).toContain('Top voted')
    expect(words(list)).toContain('On air')
    expect(onEvent(app, makeContext({ event: 'back' }))).toBe(false)
  })

  it('keeps a favorite with the heart, on the disk', () => {
    directory()
    speaker()
    const app = piApp(tunedTo(JAZZ[1]))
    let tree = when(NOW, () => get(app, makeContext()))
    press(tree, 'heartLine')
    expect(app.state.favorites.map((each: any) => each.id)).toEqual([JAZZ[1].stationuuid])
    tree = when(NOW + 1000, () => get(app, makeContext()))
    press(tree, 'heart')
    expect(app.state.favorites).toEqual([])
    const many = STATIONS.map(stationOf).filter((x) => x) as any[]
    let kept: any[] = []
    for (let i = 0; i < 70; i++) kept = withFavorite(kept, { ...many[i % many.length], id: `id-${i}` })
    expect(kept.length).toBe(60)
  })

  it('sets its share of the volume with - and +, the arrow keys and the wheel', () => {
    directory()
    const { audio } = speaker()
    const app = piApp({ ...tunedTo(JAZZ[0]), volume: 80 })
    let tree = when(NOW, () => get(app, makeContext()))
    press(tree, 'louder')
    expect(app.state.volume).toBe(90)
    onEvent(app, makeContext({ event: 'keyDown', payload: { key: 'ArrowDown' } }))
    onEvent(app, makeContext({ event: 'wheel', payload: { deltaY: 100 } }))
    expect(app.state.volume).toBe(75)
    tree = when(NOW + 1000, () => get(app, makeContext()))
    expect(words(tree)).toContain('75%')
    expect(audio.calls[audio.calls.length - 1][1].volume).toBe(shareOf(75))
  })

  it('hands the sleep timer to the frame, and shows the stop time the radio has', () => {
    directory()
    const { audio, kept } = speaker()
    const app = piApp({ ...tunedTo(JAZZ[0]), levels: false })
    let tree = when(NOW, () => get(app, makeContext()))
    expect('stopAt' in lastAsked(audio)).toBe(false)
    when(NOW, () => press(tree, 'Sleep'))
    tree = when(NOW + 1000, () => get(app, makeContext()))
    expect(lastAsked(audio).stopAt).toBe(NOW + 15 * 60000)
    expect(words(tree)).toContain('Stops 21:15')
    expect(app.nextSleep).toBe(10)
    // A render with no press leaves it as it is.
    tree = when(NOW + 2000, () => get(app, makeContext()))
    expect('stopAt' in lastAsked(audio)).toBe(false)
    expect(kept.stopAt).toBe(NOW + 15 * 60000)
    expect(app.state).not.toHaveProperty('sleep')
  })

  it('walks the timer 15, 30, 60, 90 and off, and clears it with null', () => {
    directory()
    const { audio, kept } = speaker()
    const app = piApp({ ...tunedTo(JAZZ[0]), levels: false })
    let tree = when(NOW, () => get(app, makeContext()))
    const seen: any[] = []
    for (let i = 0; i < 5; i++) {
      when(NOW + i * 1000, () => press(tree, 'timer'))
      tree = when(NOW + i * 1000 + 500, () => get(app, makeContext()))
      seen.push(lastAsked(audio).stopAt)
    }
    expect(seen.map((at) => (at ? Math.round((at - NOW) / 60000) : at))).toEqual([15, 30, 60, 90, null])
    expect(kept.stopAt).toBe(null)
    expect(words(tree)).toContain('Sleep')
    expect(words(tree)).not.toContain('Stops')
    expect([0, 15, 30, 60, 90].map(nextSleep)).toEqual([15, 30, 60, 90, 0])
    expect(sleepStep(NOW + 14.5 * 60000, NOW)).toBe(15)
    expect(sleepStep(NOW + 3 * 60000, NOW)).toBe(0)
    expect(sleepStep(0, NOW)).toBe(0)
  })

  it('shows a stop time set on the frame page, and sets none for a radio that is not playing', () => {
    directory()
    const { audio } = speaker({ stopAt: NOW + 45 * 60000 })
    const app = piApp(tunedTo(JAZZ[0]))
    const tree = when(NOW, () => get(app, makeContext()))
    expect(words(tree)).toContain('Stops 21:45')
    const off = piApp(tunedTo(JAZZ[0], false))
    let stopped = when(NOW, () => get(off, makeContext()))
    when(NOW, () => press(stopped, 'Sleep'))
    off.state.command = 'sleep30'
    stopped = when(NOW + 1000, () => get(off, makeContext()))
    expect(words(stopped)).toContain('The radio is not playing')
    expect(audio.calls.every(([, options]: any) => options.src !== JAZZ[0].url_resolved || !('stopAt' in options) || off.state.tuned.on)).toBe(true)
  })

  it('is stopped by the frame at its time while another scene shows, and plays again with Play', () => {
    directory()
    const { audio, seek, release } = speaker()
    const app = piApp({ ...tunedTo(JAZZ[0]), command: 'sleep30' })
    when(NOW, () => get(app, makeContext()))
    expect(lastAsked(audio).stopAt).toBe(NOW + 30 * 60000)
    // The scene is away for an hour; the mixer stops the radio at its time.
    let tree = when(NOW + 60 * 60000, () => get(app, makeContext()))
    expect(words(tree)).toContain('Stopped')
    expect(words(tree)).toContain('The sleep timer stopped the radio')
    expect(app.state.tuned.on).toBe(false)
    expect(seek.calls.length).toBe(0)
    expect(release.calls.length).toBe(0)
    // It stays stopped, with no stop time, and the stopped stream is let go;
    // Play starts it again.
    tree = when(NOW + 61 * 60000, () => get(app, makeContext()))
    expect(words(tree)).not.toContain('The sleep timer stopped the radio')
    expect(words(tree)).toContain('Sleep')
    expect(release.calls.length).toBe(1)
    press(tree, 'play')
    tree = when(NOW + 62 * 60000, () => get(app, makeContext()))
    expect(words(tree)).toContain('On air')
    expect(lastAsked(audio).src).toBe(JAZZ[0].url_resolved)
    expect('stopAt' in lastAsked(audio)).toBe(false)
    expect(app.state.tuned.on).toBe(true)
  })

  it('draws no levels on e-paper and looks for a new song every half minute', () => {
    directory()
    const { audio } = speaker()
    const app = piApp(tunedTo(JAZZ[0]), EPAPER)
    const tree = when(NOW, () => get(app, makeContext()))
    expect(audio.calls[0][1].bars).toBe(undefined)
    expect(app.nextSleep).toBe(30)
    expect(words(tree)).toContain('Misty')
    expect(scenesIn(tree)).toEqual([])
    // A fast panel: the levels are their own part, and the rest looks for a new song every ten seconds.
    const fast = piApp(tunedTo(JAZZ[0]))
    expect(scenesIn(when(NOW, () => get(fast, makeContext()))).length).toBe(1)
    expect(fast.nextSleep).toBe(10)
  })

  it("draws the levels as a part of itself: cells 30 times a second, from the sound it only reads", () => {
    const { audio } = speaker()
    const drawn: any[] = []
    frameos.pixels = mock.fn((cells: Uint8Array, palette: number[], options: any) => {
      drawn.push({ cells: Array.from(cells), palette, options })
      return { __frameosType: 'pixels' }
    })
    const part = makeApp({ state: { part: 'levels', cell: 2, bg: '#0b1324', accent: '#fbbf24' }, frame: PI })
    get(part, makeContext({ imageWidth: 30, imageHeight: 20 }))
    expect(audio.calls).toEqual([['radio', { bars: 40 }]])
    expect(part.nextSleep).toBe(1 / 30)
    expect(drawn[0].options).toEqual({ width: 15, height: 10, pixelSize: 2 })
    expect(drawn[0].palette).toEqual([0x0b1324, 0xfbbf24, levelPalette('#0b1324', '#fbbf24')[2]])
    // The first of the four bars is at 0.2 of its ten rows, the second at 0.9.
    const column = (x: number) => Array.from({ length: 10 }, (_, y) => drawn[0].cells[y * 15 + x])
    expect(column(0)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 1, 1])
    expect(column(4)).toEqual([0, 1, 1, 1, 1, 1, 1, 1, 1, 1])
    expect(column(3)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
    // Nothing plays: low dim bars, and a look once a second.
    speaker({ state: 'stopped' })
    get(part, makeContext({ imageWidth: 30, imageHeight: 20 }))
    expect(part.nextSleep).toBe(1)
    expect(drawn[1].cells.filter((each: number) => each === 1).length).toBe(0)
    expect(drawn[1].cells.filter((each: number) => each === 2).length).toBeGreaterThan(0)
  })

  it('lays the levels out in whole cells, three to a bar and one between', () => {
    const cells = levelCells([1, 0], 7, 4)
    const rows = [0, 1, 2, 3].map((y) => Array.from(cells.slice(y * 7, y * 7 + 7)))
    expect(rows).toEqual([
      [1, 1, 1, 0, 0, 0, 0],
      [1, 1, 1, 0, 0, 0, 0],
      [1, 1, 1, 0, 0, 0, 0],
      [1, 1, 1, 0, 1, 1, 1],
    ])
    expect(levelPalette('#000000', '#ffffff')).toEqual([0, 0xffffff, 0x727272])
  })
})

describe('the settings', () => {
  it('plays a station named in the settings once, and a pick on the frame holds until it changes', () => {
    const http = directory()
    const { audio } = speaker()
    const app = piApp({ station: JAZZ[3].name })
    let tree = when(NOW, () => get(app, makeContext()))
    expect(audio.calls[0][1].src).toBe(JAZZ[3].url_resolved)
    expect(words(tree)).toContain(`From the settings: playing ${JAZZ[3].name}`)
    onEvent(app, button('next'))
    when(NOW + 1000, () => get(app, makeContext()))
    expect(app.state.tuned.s.id).not.toBe(JAZZ[3].stationuuid)
    tree = when(NOW + 2000, () => get(app, makeContext()))
    expect(app.state.tuned.s.id).not.toBe(JAZZ[3].stationuuid)
    expect(words(tree)).not.toContain('From the settings')
    expect(asked(http, '/json/url/')).toBe(2)
  })

  it('plays a stream address with no directory in the way, by the name it sends', () => {
    const http = directory()
    const { audio } = speaker({ meta: { name: 'Harbor Lights FM', stream: '' } })
    const app = piApp({ streamUrl: 'https://stream.example.org/live.aac' })
    const tree = when(NOW, () => get(app, makeContext()))
    expect(audio.calls[0][1].src).toBe('https://stream.example.org/live.aac')
    expect(words(tree)).toContain('Harbor Lights FM')
    expect(asked(http, '/json/url/')).toBe(0)
  })

  it('does a "Do once" command at the next render, says so, and empties the field', () => {
    directory()
    const { release } = speaker()
    const app = piApp(tunedTo(JAZZ[0]))
    when(NOW - 1000, () => get(app, makeContext()))
    app.state.command = 'stop'
    let tree = when(NOW, () => get(app, makeContext()))
    expect(release.calls).toEqual([[{ id: 1 }]])
    expect(app.state.command).toBe('')
    expect(app.state.tuned.on).toBe(false)
    expect(words(tree)).toContain('From the settings: Stopped')
    app.state.command = 'play'
    when(NOW + 1000, () => get(app, makeContext()))
    expect(app.state.tuned.on).toBe(true)
    app.state.command = 'sleep30'
    tree = when(NOW + 2000, () => get(app, makeContext()))
    expect(words(tree)).toContain('The radio stops in 30 minutes')
    app.state.command = 'sleepOff'
    when(NOW + 2500, () => get(app, makeContext()))
    app.state.command = 'dance'
    tree = when(NOW + 3000, () => get(app, makeContext()))
    expect(words(tree)).toContain('"dance" is not something the radio does')
    expect(release.calls.length).toBe(1)
  })
})

describe('frames that play nothing', () => {
  it('browses and keeps favorites where there is no sound, and says where the radio plays', () => {
    const http = directory()
    const audio = mock.fn(() => ({ state: 'error' }))
    frameos.audio = audio
    const app = piApp(tunedTo(JAZZ[0]), { fast: false, paper: true, color: false, embedded: true, sound: { volume: 60, muted: false, feedback: 'buzzer', media: '' } })
    let tree = when(NOW, () => get(app, makeContext()))
    expect(audio.calls.length).toBe(0)
    expect(words(tree)).toContain('No sound here')
    expect(words(tree)).toContain('no speaker for the radio')
    onEvent(app, makeContext({ event: 'back' }))
    tree = when(NOW + 1000, () => get(app, makeContext()))
    expect(words(tree)).toContain(JAZZ[0].name)
    expect(asked(http, '/json/stations/search')).toBe(1)
    expect(themeOf(app).look).toBe('high')
  })

  it("plays on a buzzer that is the frame's output for media", () => {
    directory()
    const { audio } = speaker()
    const app = piApp(tunedTo(JAZZ[0]), { fast: false, paper: true, color: false, embedded: true, sound: { volume: 60, muted: false, feedback: 'buzzer', media: 'buzzer' } })
    when(NOW, () => get(app, makeContext()))
    expect(audio.calls.length > 0).toBe(true)
  })

  it('says a speaker is missing, and that a local stream needs Local network access', () => {
    directory()
    speaker({ state: 'error', error: 'Local network access is off for this frame', live: false })
    const lan = piApp({ streamUrl: 'http://192.168.1.20:8000/stream.mp3' })
    expect(words(when(NOW, () => get(lan, makeContext())))).toContain("this frame's Local network access is off")
    const quiet = piApp(tunedTo(JAZZ[0]), { ...PI, sound: { volume: 60, muted: false, feedback: '', media: '' } })
    expect(words(when(NOW, () => get(quiet, makeContext())))).toContain('No speaker is connected')
  })
})

describe('glass', () => {
  it('keeps its buttons clear of the rounded corners of a watch, and no further in on square glass', () => {
    directory()
    speaker()
    const watch = { ...PI, width: 410, height: 502, cornerRadius: 114 }
    const square = when(NOW, () => get(piApp({}, watch), makeContext()))
    const rounded = when(NOW, () => get(piApp({}, watch), makeContext({ cornerRadius: 114 })))
    // Math.ceil(114 * 0.35): 40 px in from every edge, where the page keeps 12 on square glass.
    expect(square.props.className).toContain('p-[12px]')
    expect(rounded.props.className).toContain('p-[40px]')
    const playing = when(NOW, () => get(piApp(tunedTo(JAZZ[0]), watch), makeContext({ cornerRadius: 114 })))
    expect(words(playing)).toContain(JAZZ[0].name)
    expect(playing.props.className).toContain('p-[40px]')
  })
})
