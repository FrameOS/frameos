import { get, onEvent } from './app'
import { LINK_PAGE, ordered, pictureUrl } from './plex'
import { refusal, sizeFor, upNext } from './watch'

// The answers are shaped as plex.tv and a Plex Media Server give them: the
// PIN (checked against plex.tv: 201 with id, code and expiresIn 900, and 404
// "Code not found or expired"), the resources list, and the server's JSON
// (MediaContainer with Metadata, Hub or Directory). The titles are made up.
const NOW = new Date(2026, 11, 19, 20, 0, 0).getTime()
const MIN = 60000
// The test's clock, held for the whole test: a press between two clock()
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
function clock<T>(when: number, run: () => T): T {
  clockAt = when
  return run()
}

// The words in a drawn tree, function components run as they would be.
function words(node: any): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(words).join(' ')
  if (typeof node.type === 'function') return words(node.type(node.props || {}))
  return words(node.props && node.props.children)
}
// Every picture's address in a drawn tree.
function pictures(node: any, out: string[] = []): string[] {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) pictures(child, out)
    return out
  }
  if (typeof node.type === 'function') return pictures(node.type(node.props || {}), out)
  if (node.type === 'img' && node.props && node.props.src) out.push(node.props.src)
  return pictures(node.props && node.props.children, out)
}

const SERVER = 'https://192-168-1-20.abcdef.plex.direct:32400'
const REMOTE = 'https://203-0-113-9.abcdef.plex.direct:41000'
const RELAY = 'https://10-1-2-3.abcdef.plex.direct:8443'
const RESOURCES = [
  { name: 'Phone', provides: 'client,player', clientIdentifier: 'phone', owned: true, connections: [] },
  {
    name: 'Attic', provides: 'server', clientIdentifier: 'srv1', owned: true, accessToken: 'server-token',
    connections: [
      { protocol: 'https', uri: RELAY, local: false, relay: true },
      { protocol: 'https', uri: REMOTE, local: false, relay: false },
      { protocol: 'https', uri: 'https://[fd00::5]:32400', local: true, relay: false, IPv6: true },
      { protocol: 'https', uri: SERVER, local: true, relay: false },
    ],
  },
  { name: 'Friend', provides: 'server', clientIdentifier: 'srv2', owned: false, accessToken: 'friend-token', connections: [{ protocol: 'https', uri: 'https://friend.example:32400', local: false, relay: false }] },
]
const movie = (key: string, title: string, extra: any = {}) => ({ ratingKey: key, type: 'movie', title, year: 2023, thumb: `/library/metadata/${key}/thumb/1`, duration: 6000000, ...extra })
const EPISODE = { ratingKey: '204', type: 'episode', title: 'Fog Signals', grandparentTitle: 'Harbor Street', parentIndex: 2, index: 3, grandparentThumb: '/library/metadata/200/thumb/1', duration: 2640000, viewOffset: 1260000 }
const SESSION = { ...EPISODE, User: { title: 'Sam' }, Player: { title: 'Living room TV', product: 'Plex for TV', state: 'playing', local: true } }
const SECTIONS = [{ key: '1', title: 'Movies', type: 'movie' }, { key: '2', title: 'TV Shows', type: 'show' }, { key: '9', title: 'Hidden', type: 'movie', hidden: 1 }]
const MOVIES = Array.from({ length: 40 }, (_, i) => movie(String(1000 + i), `Film ${String(i + 1).padStart(2, '0')}`))

type Answers = Record<string, (url: string, options: any) => any>
// plex.tv and one server, answering as asked; `answers` go first.
function plex(answers: Answers = {}, playing: any[] = [SESSION]) {
  return mock.httpRequest((url: string, options: any) => {
    const method = (options && options.method) || 'GET'
    for (const key of Object.keys(answers)) if (`${method} ${url}`.includes(key)) return answers[key](url, options)
    if (url.includes('plex.tv/api/v2/pins')) return mock.json({ id: 77, code: 'K7QX', expiresIn: 900, authToken: null }, method === 'POST' ? 201 : 200)
    if (url.includes('plex.tv/api/v2/resources')) return mock.json(RESOURCES)
    if (url === `${SERVER}/identity`) return mock.json({ MediaContainer: { machineIdentifier: 'srv1' } })
    if (!url.startsWith(SERVER)) return { status: 0, headers: {}, body: '', error: 'timed out' }
    const path = url.slice(SERVER.length)
    const headers = (options && options.headers) || {}
    const page = (list: any[]) => {
      const start = Number(headers['X-Plex-Container-Start'] || 0)
      const size = Number(headers['X-Plex-Container-Size'] || 50)
      return mock.response(200, { MediaContainer: { totalSize: list.length, Metadata: list.slice(start, start + size) } }, { headers: { 'x-plex-container-total-size': String(list.length) } })
    }
    if (path.startsWith('/status/sessions')) return mock.json({ MediaContainer: { size: playing.length, Metadata: playing } })
    if (path.startsWith('/hubs/continueWatching')) return mock.json({ MediaContainer: { Hub: [{ Metadata: [EPISODE, movie('1001', 'Film 02', { viewOffset: 900000 })] }] } })
    if (path.startsWith('/library/recentlyAdded')) return page(MOVIES.slice(0, 12))
    if (path === '/library/sections') return mock.json({ MediaContainer: { Directory: SECTIONS } })
    if (path.startsWith('/library/sections/1/all')) return page(MOVIES)
    if (path.startsWith('/library/metadata/200/children')) return page([{ ratingKey: '201', type: 'season', title: 'Season 1', index: 1, leafCount: 8, viewedLeafCount: 8 }, { ratingKey: '202', type: 'season', title: 'Season 2', index: 2, leafCount: 8, viewedLeafCount: 2 }])
    if (path.startsWith('/library/metadata/200')) return mock.json({ MediaContainer: { Metadata: [{ ratingKey: '200', type: 'show', title: 'Harbor Street', year: 2022, leafCount: 16, viewedLeafCount: 10, summary: 'Five strangers meet every Thursday.', Genre: [{ tag: 'Drama' }], Role: [{ tag: 'Ruth Okafor' }] }] } })
    if (path.startsWith('/library/metadata/')) {
      const key = path.split('/')[3].split('?')[0]
      const found = MOVIES.find((m) => m.ratingKey === key)
      return found ? mock.json({ MediaContainer: { Metadata: [{ ...found, summary: 'A film.', Genre: [{ tag: 'Drama' }] }] } }) : mock.response(404, '')
    }
    if (path.startsWith('/hubs/search')) return mock.json({ MediaContainer: { Hub: [{ type: 'show', Metadata: [{ ratingKey: '200', type: 'show', title: 'Harbor Street' }] }] } })
    return mock.response(404, '')
  })
}
const calls = (http: any, part: string) => http.calls.filter((call: any[]) => String(call[0]).includes(part))
const signedIn = (extra: any = {}) => ({ signIn: 'account-token', client: 'frameos-test', showPlaying: true, readEvery: 300, view: 'home', ...extra })
const render = (app: any, when = NOW, context: any = {}) => clock(when, () => get(app, makeContext(context)))
const press = (app: any, role: string, when = NOW) => clock(when, () => onEvent(app, makeContext({ event: 'button', payload: { role, action: 'press' } })))

describe('signing in', () => {
  it('asks plex.tv for a code and draws it, with a QR code to the link page', () => {
    const http = plex()
    const app = makeApp({ state: {} })
    const tree = render(app)
    const [url, options] = calls(http, '/pins')[0]
    expect(url).toBe('https://plex.tv/api/v2/pins?strong=false')
    expect(options.method).toBe('POST')
    expect(options.headers['X-Plex-Product']).toBe('FrameOS')
    expect(options.headers['X-Plex-Client-Identifier']).toMatch(/^frameos-[0-9a-f]{20}$/)
    expect(app.state.client).toBe(options.headers['X-Plex-Client-Identifier'])
    expect(app.state.auth.pin).toMatchObject({ id: 77, code: 'K7QX', until: NOW + 900000 })
    const text = words(tree)
    expect(text).toContain('plex.tv/link')
    expect(text).toContain('K 7 Q X')
    expect(text).toContain('15 more minutes')
    expect(app.nextSleep).toBe(4)
    expect(LINK_PAGE + 'K7QX').toBe('https://www.plex.tv/link/?pin=K7QX')
  })

  it('asks again every few seconds, and keeps the token once the code was entered', () => {
    const http = plex({ 'GET https://plex.tv/api/v2/pins/77': () => mock.json({ id: 77, code: 'K7QX', authToken: 'account-token' }) })
    const app = makeApp({ state: { client: 'frameos-test', auth: { pin: { id: 77, code: 'K7QX', until: NOW + 600000 } } } })
    frameos.remember('polled', NOW - 2000)
    render(app)
    expect(calls(http, '/pins/77')).toHaveLength(0)
    render(app, NOW + 3000)
    expect(calls(http, '/pins/77')).toHaveLength(1)
    expect(calls(http, '/pins/77')[0][1].headers['X-Plex-Client-Identifier']).toBe('frameos-test')
    expect(app.state.signIn).toBe('account-token')
    expect(app.state.auth).toEqual({})
    expect(calls(http, '/resources')).toHaveLength(1)
  })

  it('waits for a tap or the knob once a code ran out, then gets a new one', () => {
    const http = plex()
    const app = makeApp({ state: { client: 'frameos-test', auth: { pin: { id: 77, code: 'K7QX', until: NOW - 1000 } } } })
    expect(words(render(app))).toContain('The sign-in code ran out')
    expect(http.calls).toHaveLength(0)
    expect(words(render(app, NOW + 60000))).toContain('Get a new code')
    expect(http.calls).toHaveLength(0)
    expect(press(app, 'primary')).toBe(true)
    render(app, NOW + 61000)
    expect(calls(http, '/pins?strong=false')).toHaveLength(1)
    expect(app.state.auth.pin.code).toBe('K7QX')
  })

  it('signs out when plex.tv no longer takes the token', () => {
    plex({ '/resources': () => mock.response(401, { errors: [{ code: 1001, message: 'User could not be authenticated', status: 401 }] }) })
    const app = makeApp({ state: signedIn() })
    const text = words(render(app))
    expect(text).toContain('Plex signed this frame out')
    expect(app.state.signIn).toBe('')
    expect(app.state.auth).toEqual({ ended: 'signedOut' })
  })

  it('"Sign out, and show a new sign-in code" from the settings, once', () => {
    const http = plex()
    const app = makeApp({ state: signedIn({ action: 'signIn' }) })
    const text = words(render(app))
    expect(app.state.action).toBe('')
    expect(app.state.signIn).toBe('')
    expect(calls(http, '/pins?strong=false')).toHaveLength(1)
    expect(text).toContain('Sign in to Plex')
  })
})

describe('the server', () => {
  it('tries the home network first and the relay last, and keeps the one that answered', () => {
    expect(ordered(RESOURCES[1].connections).map((c) => c.uri)).toEqual([SERVER, REMOTE, RELAY])
    const http = plex()
    const app = makeApp({ state: signedIn() })
    render(app)
    expect(app.state.place).toMatchObject({ id: 'srv1', name: 'Attic', token: 'server-token', uri: SERVER })
    expect(app.state.place.others).toEqual(['Friend'])
    // Every read after that goes to it, with the server's own token.
    const read = calls(http, '/status/sessions')[0]
    expect(read[0]).toBe(`${SERVER}/status/sessions`)
    expect(read[1].headers['X-Plex-Token']).toBe('server-token')
    expect(read[1].headers.Accept).toBe('application/json')
  })

  it('takes the server the Server setting names, and says which there are when none is called that', () => {
    plex({ 'srv2': () => mock.json({ MediaContainer: { machineIdentifier: 'srv2' } }) })
    const app = makeApp({ state: signedIn({ server: 'friend' }) })
    render(app)
    expect(app.state.place).toMatchObject({ id: 'srv2', token: 'friend-token' })
    const other = makeApp({ state: signedIn({ server: 'Basement' }) })
    expect(words(render(other))).toContain('No server called “Basement” in this Plex account. It has Attic, Friend.')
  })

  it('says how to reach a server on the home network from a frame that may not', () => {
    const blocked = { status: 0, headers: {}, body: '', error: 'Local network access is off for this frame (network.allowLocalNetworkAccess)' }
    plex({ [`${SERVER}/identity`]: () => blocked, [`${REMOTE}/identity`]: () => blocked, [`${RELAY}/identity`]: () => blocked })
    const app = makeApp({ state: signedIn() })
    const text = words(render(app))
    expect(text).toContain('The frame may not reach the server')
    expect(text).toContain('Turn on Local network access')
    expect(text).toContain('Remote Access in Plex')
    expect(app.state.place.blocked).toBe(true)
  })

  it('says so when the account has no server', () => {
    plex({ '/resources': () => mock.json([RESOURCES[0]]) })
    const app = makeApp({ state: signedIn() })
    expect(words(render(app))).toContain('No Plex Media Server')
  })

  it('tries its other addresses when the one it used goes quiet', () => {
    let down = false
    const quiet = { status: 0, headers: {}, body: '', error: 'timed out' }
    const http = plex({
      [SERVER]: (url) => (down ? quiet : url.endsWith('/identity') ? mock.json({ MediaContainer: { machineIdentifier: 'srv1' } }) : mock.json({ MediaContainer: { Metadata: [] } })),
      [`${REMOTE}/identity`]: () => mock.json({ MediaContainer: { machineIdentifier: 'srv1' } }),
      [`${REMOTE}/status/sessions`]: () => mock.json({ MediaContainer: { Metadata: [] } }),
    })
    const app = makeApp({ state: signedIn() })
    render(app)
    expect(app.state.place.uri).toBe(SERVER)
    down = true
    render(app, NOW + 6 * MIN)
    expect(app.state.place.uri).toBe(REMOTE)
    expect(calls(http, `${REMOTE}/status/sessions`)).toHaveLength(1)
  })
})

describe('browsing', () => {
  it('draws what plays, continue watching and recently added, posters at the size laid out', () => {
    const http = plex()
    const app = makeApp({ state: signedIn() })
    frameos.remember('nav', { stack: [{ v: 'home' }], seen: JSON.stringify(['home', '', '']), touched: NOW })
    const tree = render(app)
    const text = words(tree)
    expect(text).toContain('Playing on Living room TV')
    expect(text).toContain('Harbor Street')
    expect(text).toContain('21 min of 44 min')
    expect(text).toContain('Continue watching')
    expect(text).toContain('Recently added')
    expect(text).toContain('Libraries')
    expect(text).not.toContain('Hidden')
    const urls = pictures(tree)
    expect(urls.length).toBeGreaterThan(5)
    expect(urls.every((u) => u.startsWith(`${SERVER}/photo/:/transcode?width=`) && u.includes('X-Plex-Token=server-token'))).toBe(true)
    expect(urls[0]).toContain('url=%2Flibrary%2Fmetadata%2F200%2Fthumb%2F1')
    expect(calls(http, '/hubs/continueWatching')[0][0]).toContain('excludeElements=')
    expect(pictureUrl({ uri: SERVER, token: 't' } as any, '/a', 120.4, 180)).toBe(`${SERVER}/photo/:/transcode?width=120&height=180&minSize=1&upscale=1&url=%2Fa&X-Plex-Token=t`)
  })

  it('reads only what is due: what plays at its interval, shelves every 15 minutes, libraries every 6 hours', () => {
    const http = plex({}, [])
    const app = makeApp({ state: signedIn() })
    render(app)
    const count = (part: string) => calls(http, part).length
    expect([count('/status/sessions'), count('/hubs/continueWatching'), count('/library/sections'), count('/resources')]).toEqual([1, 1, 1, 1])
    render(app, NOW + 60000)
    expect([count('/status/sessions'), count('/hubs/continueWatching')]).toEqual([1, 1])
    render(app, NOW + 5 * MIN)
    expect([count('/status/sessions'), count('/hubs/continueWatching')]).toEqual([2, 1])
    render(app, NOW + 16 * MIN)
    expect([count('/hubs/continueWatching'), count('/library/sections'), count('/resources')]).toEqual([2, 1, 1])
    expect(app.nextSleep).toBe(300)
  })

  it('puts Now playing up by itself while something plays, unless someone just pressed a key', () => {
    plex()
    const app = makeApp({ state: signedIn() })
    const text = words(render(app))
    expect(text).toContain('Now playing')
    expect(text).toContain('Plex for TV')
    expect(app.nextSleep).toBe(30)
    expect(clock(NOW + 30000, () => onEvent(app, makeContext({ event: 'back' })))).toBe(true)
    expect(words(render(app, NOW + 60000))).toContain('Continue watching')
    // Left alone ten minutes, it comes back.
    expect(words(render(app, NOW + 11 * MIN))).toContain('Now playing')
  })

  it('walks the rows with the knob and the arrow keys, opens a title, and goes back up', () => {
    const http = plex({}, [])
    const app = makeApp({ state: signedIn() })
    render(app)
    press(app, 'next')
    press(app, 'next')
    clock(NOW, () => onEvent(app, makeContext({ event: 'keyDown', payload: { key: 'ArrowDown' } })))
    // Continue watching is two titles and See all; Recently added starts at 3.
    expect(app.state.nav.stack[0].focus).toBe(3)
    press(app, 'primary')
    expect(app.state.nav.stack[1]).toMatchObject({ v: 'item', key: '1000', focus: 0 })
    const text = words(render(app))
    expect(calls(http, '/library/metadata/1000')).toHaveLength(1)
    expect(text).toContain('Film 01')
    expect(text).toContain('1 h 40 min')
    expect(onEvent(app, makeContext({ event: 'back' }))).toBe(true)
    expect(app.state.nav.stack).toHaveLength(1)
    render(app)
    expect(onEvent(app, makeContext({ event: 'back' }))).toBe(false)
  })

  it('shows a show with its seasons and what was watched', () => {
    plex({}, [])
    const app = makeApp({ state: signedIn({ view: 'title', title: 'harbor street' }) })
    const text = words(render(app))
    expect(text).toContain('Harbor Street')
    expect(text).toContain('6 of 16 not watched yet')
    expect(text).toContain('Season 1')
    expect(text).toContain('8 episodes · all watched')
    expect(text).toContain('8 episodes · 6 not watched')
    expect(text).toContain('With Ruth Okafor')
  })

  it('pages through a library the settings name, a page as big as fits', () => {
    const http = plex({}, [])
    const app = makeApp({ state: signedIn({ view: 'library', library: 'movies' }) })
    const text = words(render(app))
    expect(text).toContain('1–16 of 40')
    expect(text).toContain('Page 1 of 3')
    const read = calls(http, '/library/sections/1/all')[0]
    expect(read[1].headers['X-Plex-Container-Start']).toBe('0')
    expect(read[1].headers['X-Plex-Container-Size']).toBe('16')
    // The knob past the last title turns the page.
    app.state.nav = { ...app.state.nav, stack: [{ ...app.state.nav.stack[0], focus: 15 }] }
    frameos.remember('nav', app.state.nav)
    render(app)
    press(app, 'next')
    expect(app.state.nav.stack[0]).toMatchObject({ page: 1, focus: 0 })
    expect(words(render(app))).toContain('17–32 of 40')
    expect(calls(http, '/library/sections/1/all')[1][1].headers['X-Plex-Container-Start']).toBe('16')
  })

  it('keeps a pick made on the frame until the What to show setting changes', () => {
    plex({}, [])
    const app = makeApp({ state: signedIn({ view: 'libraries' }) })
    render(app)
    press(app, 'next')
    press(app, 'primary')
    render(app)
    expect(app.state.nav.stack.map((s: any) => s.v)).toEqual(['libraries', 'list'])
    render(app, NOW + 10 * MIN)
    expect(app.state.nav.stack).toHaveLength(2)
    app.state.view = 'recent'
    render(app, NOW + 11 * MIN)
    expect(app.state.nav.stack).toEqual([{ v: 'list', src: 'recent' }])
  })
})

describe('a frame with no input', () => {
  it('cycles through the titles, a title every so many minutes', () => {
    plex({}, [])
    const app = makeApp({ state: signedIn({ view: 'library', library: 'Movies', cycle: 5 }) })
    expect(words(render(app))).toContain('Film 01')
    expect(words(render(app))).toContain('1 of 16, the next at 20:05')
    expect(app.nextSleep).toBe(300)
    render(app, NOW + 2 * MIN)
    expect(app.nextSleep).toBe(180)
    expect(words(render(app, NOW + 5 * MIN))).toContain('Film 02')
  })

  it('does a "Do once" command at the next render, says so and empties the field', () => {
    const http = plex({}, [])
    const app = makeApp({ state: signedIn() })
    render(app)
    app.state.action = 'refresh'
    const text = words(render(app, NOW + 30000))
    expect(text).toContain('Read everything again')
    expect(app.state.action).toBe('')
    expect(calls(http, '/hubs/continueWatching')).toHaveLength(2)
    expect(calls(http, '/library/sections')).toHaveLength(2)
  })
})

describe('every panel', () => {
  it('draws in black and white where the panel has no color, and says when a code runs out on e-paper', () => {
    plex()
    const app = makeApp({ state: {}, frame: { width: 400, height: 300, color: false, paper: true, fast: false } })
    const tree = render(app)
    expect(JSON.stringify(tree)).toContain('bg-white text-black')
    expect(words(tree)).toContain('The code works until 20:15.')
    expect(app.nextSleep).toBe(5)
  })

  it('shows one title at a time on a round panel', () => {
    plex({}, [])
    const app = makeApp({ state: signedIn(), frame: { width: 466, height: 466 } })
    const tree = render(app, NOW, { round: true })
    const text = words(tree)
    expect(text).toContain('Continue watching')
    expect(text).toContain('1 of ')
    press(app, 'next')
    expect(app.state.nav.stack[0].focus).toBe(1)
  })
})

// ------------------------------------------------------------------ playing on the frame

// Plex's answers for playback, as Plex Media Server 1.43.6 gave them: the
// decision (generalDecisionCode 1000 "Direct play OK." with the part's key,
// 1001 "Direct play not available; Conversion OK.", 2000 and up refused),
// and empty 200s for the timeline, the scrobble and the transcoder's stop.
const PART = '/library/parts/55/1700000000/file.mkv'
const HARVEST = movie('1005', 'A Quiet Harvest', { viewOffset: 1520000, duration: 5820000, art: '/library/metadata/1005/art/1' })
const decided = (code: number) =>
  mock.json({ MediaContainer: { generalDecisionCode: code, generalDecisionText: code === 1000 ? 'Direct play OK.' : code === 1001 ? 'Direct play not available; Conversion OK.' : 'Neither direct play nor conversion is available.',
    Metadata: code >= 2000 ? [] : [{ Media: [{ Part: [{ key: PART, decision: code === 1000 ? 'directplay' : 'transcode' }] }] }] } })
const LEAVES = [
  { ratingKey: '210', type: 'episode', title: 'Pilot', grandparentTitle: 'Harbor Street', parentIndex: 1, index: 1, duration: 2640000, viewCount: 1 },
  { ratingKey: '211', type: 'episode', title: 'The Thursday Rule', grandparentTitle: 'Harbor Street', parentIndex: 1, index: 2, duration: 2640000, viewOffset: 600000 },
  { ratingKey: '212', type: 'episode', title: 'Low Water', grandparentTitle: 'Harbor Street', parentIndex: 1, index: 3, duration: 2640000 },
]
function playback(code = 1000, more: Answers = {}) {
  return plex({
    '/video/:/transcode/universal/decision': () => decided(code),
    '/video/:/transcode/universal/stop': () => mock.response(200, ''),
    'POST https://192-168-1-20.abcdef.plex.direct:32400/:/timeline': () => mock.response(200, ''),
    'PUT https://192-168-1-20.abcdef.plex.direct:32400/:/scrobble': () => mock.response(200, ''),
    '/library/metadata/200/allLeaves': () => mock.json({ MediaContainer: { size: 3, Metadata: LEAVES } }),
    '/library/metadata/1005': () => mock.json({ MediaContainer: { Metadata: [{ ...HARVEST, summary: 'The last apple farm in the valley.', Genre: [{ tag: 'Drama' }] }] } }),
    '/library/metadata/211': () => mock.json({ MediaContainer: { Metadata: [{ ...LEAVES[1], grandparentRatingKey: '200', parentRatingKey: '201' }] } }),
    ...more,
  })
}
// A Raspberry Pi with a screen: frameos.video plays, and the test sets what
// the runtime says of it.
function pi() {
  mock.videoInfo(() => ({ error: 'no file at that address' }))
  const seeks = mock.seekVideo(() => true)
  const released = mock.releaseVideo(() => true)
  const now = { state: 'playing', time: 0 }
  const video = mock.video((key: string, o: any) => ({ __frameosType: 'imageRef', id: 7, width: 800, height: 480, src: o.src, state: now.state, time: now.time, duration: 5820, error: '' }))
  return { video, seeks, released, now }
}
const HOME = JSON.stringify(['home', '', ''])
const playing = (key: string, at: number, extra: any = {}) =>
  signedIn({ nav: { stack: [{ v: 'home' }, { v: 'item', key }, { v: 'player', key, at }], seen: HOME, touched: NOW }, ...extra })
const param = (url: string, name: string) => decodeURIComponent((new RegExp(`[?&]${name.replace(/[-]/g, '\\-')}=([^&]*)`).exec(url) || ['', ''])[1])
const timelines = (http: any) => calls(http, '/:/timeline').map((call: any[]) => `${param(call[0], 'state')}@${param(call[0], 'time')}`)

describe('playing on the frame', () => {
  it('offers Resume and Start over on a Raspberry Pi with a screen, and one plain line where it cannot play', () => {
    playback()
    pi()
    const nav = { stack: [{ v: 'item', key: '1005' }], seen: HOME, touched: NOW }
    const text = words(render(makeApp({ state: signedIn({ nav }) })))
    expect(text).toContain('Resume from 25:20')
    expect(text).toContain('Start over')
    expect(text).toContain('Plays on this frame without sound.')
    const paper = words(render(makeApp({ state: signedIn({ nav }), frame: { fast: false, paper: true } })))
    expect(paper).not.toContain('Resume from')
    expect(paper).toContain('Playing needs a Raspberry Pi frame with a screen; e-paper shows the title only.')
    const esp32 = words(render(makeApp({ state: signedIn({ nav }), frame: { embedded: true } })))
    expect(esp32).toContain('Playing needs a Raspberry Pi frame with a screen.')
    // The browser's preview: the runtime says video plays on a Pi.
    mock.videoInfo(() => ({ error: 'Video plays on a Raspberry Pi frame, not here' }))
    const preview = words(render(makeApp({ state: signedIn({ nav }) })))
    expect(preview).toContain('Playing needs a Raspberry Pi frame with a screen.')
    expect(preview).not.toContain('Start over')
  })

  it('opens the player with the knob, asks the server for a stream the size of the panel, and plays a file that fits as it is', () => {
    const http = playback(1000)
    const { video } = pi()
    const app = makeApp({ state: signedIn({ nav: { stack: [{ v: 'item', key: '1005' }], seen: HOME, touched: NOW } }) })
    render(app)
    press(app, 'primary')
    render(app, NOW + 1000)
    press(app, 'primary')
    render(app, NOW + 2000)
    const [url, options] = calls(http, '/transcode/universal/decision')[0]
    expect(param(url, 'path')).toBe('/library/metadata/1005')
    expect(param(url, 'videoResolution')).toBe('800x480')
    expect(param(url, 'maxVideoBitrate')).toBe('1536')
    expect(param(url, 'offset')).toBe('1520')
    expect(param(url, 'protocol')).toBe('http')
    expect(param(url, 'location')).toBe('lan')
    expect(param(url, 'X-Plex-Client-Profile-Extra')).toContain('protocol=http&container=mkv&videoCodec=h264')
    expect(options.headers['X-Plex-Token']).toBe('server-token')
    expect(options.headers['X-Plex-Client-Profile-Name']).toBe('Generic')
    expect(options.headers['X-Plex-Session-Identifier']).toBe(param(url, 'session'))
    const [key, o] = video.calls[0]
    expect(key).toBe('plex')
    expect(o.src).toBe(`${SERVER}${PART}`)
    expect(o.start).toBe(1520)
    expect(o.headers['X-Plex-Token']).toBe('server-token')
    expect(o.src).not.toContain('Token')
    expect(app.state.fullScreen).toBe(true)
    expect(app.state.nav.stack[app.state.nav.stack.length - 1]).toMatchObject({ v: 'player', key: '1005', at: 1520000 })
  })

  it('plays the server\u2019s transcode when the file does not fit, from where it was left, and counts the time from there', () => {
    const http = playback(1001)
    const { video, now } = pi()
    const app = makeApp({ state: playing('1005', 1520000) })
    const tree = render(app)
    const o = video.calls[0][1]
    expect(o.src).toContain(`${SERVER}/video/:/transcode/universal/start.mkv?`)
    expect(param(o.src, 'offset')).toBe('1520')
    expect(o.start).toBe(0)
    expect(words(tree)).toContain('Plays without sound')
    // A transcode's own clock starts at 0 where the server started it.
    now.time = 65
    render(app, NOW + 2000)
    expect(words(render(app, NOW + 2100))).toContain('26:25')
    expect(calls(http, '/transcode/universal/decision')).toHaveLength(1)
  })

  it('gathers a knob turned several clicks into one seek; a transcode is let go and asked for again from there', () => {
    const http = playback(1001)
    const { video } = pi()
    const app = makeApp({ state: playing('1005', 1520000) })
    render(app)
    press(app, 'next', NOW + 2000)
    press(app, 'next', NOW + 2200)
    press(app, 'prev', NOW + 2400)
    expect(words(render(app, NOW + 2500))).toContain('26:10')
    expect(calls(http, '/transcode/universal/decision')).toHaveLength(1)
    render(app, NOW + 3400)
    expect(calls(http, '/transcode/universal/stop')).toHaveLength(1)
    const again = calls(http, '/transcode/universal/decision')
    expect(again).toHaveLength(2)
    expect(param(again[1][0], 'offset')).toBe('1570')
    expect(param(again[1][0], 'session')).toBe(param(again[0][0], 'session'))
    expect(param(video.calls[video.calls.length - 1][1].src, 'offset')).toBe('1570')
  })

  it('jumps in a file that plays as it is, with no new stream', () => {
    const http = playback(1000)
    const { seeks, now } = pi()
    const app = makeApp({ state: playing('1005', 1520000) })
    // A file's clock is the file's: it started at 1520 s.
    now.time = 1520
    render(app)
    press(app, 'next', NOW + 2000)
    render(app, NOW + 3000)
    expect(seeks.calls[0][1]).toBe(1550)
    expect(calls(http, '/transcode/universal/decision')).toHaveLength(1)
    expect(calls(http, '/transcode/universal/stop')).toHaveLength(0)
  })

  it('tells the server where it is at the start, at a pause and every 10 seconds, never at every frame', () => {
    const http = playback(1000)
    const { now } = pi()
    const app = makeApp({ state: playing('1005', 1520000) })
    now.time = 1520
    render(app)
    for (let t = 40; t < 9000; t += 40) render(app, NOW + t)
    expect(timelines(http)).toEqual(['playing@1520000'])
    now.time = 1530
    render(app, NOW + 10100)
    expect(timelines(http)).toEqual(['playing@1520000', 'playing@1530000'])
    press(app, 'primary', NOW + 11000)
    now.state = 'paused'
    render(app, NOW + 11050)
    expect(timelines(http)[2]).toBe('paused@1530000')
    const [url, options] = calls(http, '/:/timeline')[0]
    expect(param(url, 'ratingKey')).toBe('1005')
    expect(param(url, 'duration')).toBe('5820000')
    expect(options.method).toBe('POST')
    expect(options.headers['X-Plex-Session-Identifier']).toMatch(/^fos-/)
  })

  it('marks an episode watched at its end and offers the next one', () => {
    const http = playback(1000)
    const { now } = pi()
    const app = makeApp({ state: playing('211', 600000) })
    now.time = 600
    render(app)
    now.state = 'ended'
    now.time = 2640
    const tree = render(app, NOW + 5000)
    expect(timelines(http)).toEqual(['playing@600000', 'stopped@2640000'])
    expect(calls(http, '/:/scrobble')).toHaveLength(1)
    expect(param(calls(http, '/:/scrobble')[0][0], 'key')).toBe('211')
    const text = words(tree)
    expect(text).toContain('Up next')
    expect(text).toContain('S1 · E3 · Low Water')
    press(app, 'primary', NOW + 6000)
    render(app, NOW + 6100)
    expect(app.state.nav.stack[app.state.nav.stack.length - 1]).toMatchObject({ v: 'player', key: '212', at: 0 })
  })

  it('Back stops it: the video let go, the server told where it was, the transcode ended', () => {
    const http = playback(1001)
    const { released, now } = pi()
    const app = makeApp({ state: playing('1005', 1520000) })
    now.time = 30
    render(app)
    expect(press(app, 'back', NOW + 1000)).toBe(true)
    const text = words(render(app, NOW + 1100))
    expect(released.calls[0][0]).toEqual({ id: 7 })
    expect(timelines(http)).toEqual(['playing@1550000', 'stopped@1550000'])
    expect(calls(http, '/transcode/universal/stop')).toHaveLength(1)
    expect(app.state.fullScreen).toBe(false)
    expect(text).toContain('A Quiet Harvest')
  })

  it('plays a title the settings name, once, and stops it from the settings', () => {
    const http = playback(1000, { '/hubs/search': () => mock.json({ MediaContainer: { Hub: [{ type: 'movie', Metadata: [HARVEST] }] } }) })
    const { video, released } = pi()
    const app = makeApp({ state: signedIn({ play: 'a quiet harvest' }) })
    render(app)
    expect(app.state.play).toBe('')
    expect(param(calls(http, '/hubs/search')[0][0], 'query')).toBe('a quiet harvest')
    expect(app.state.nav.stack[app.state.nav.stack.length - 1]).toMatchObject({ v: 'player', key: '1005', at: 1520000 })
    expect(video.calls).toHaveLength(1)
    app.state.stop = 'stop'
    const text = words(render(app, NOW + 60000))
    expect(app.state.stop).toBe('')
    expect(released.calls).toHaveLength(1)
    expect(text).toContain('Stopped the video')
    expect(app.state.nav.stack.some((s: any) => s.v === 'player')).toBe(false)
  })

  it('"next episode of" a show plays the one started, else the first not watched', () => {
    const http = playback(1000, { '/hubs/search': () => mock.json({ MediaContainer: { Hub: [{ type: 'show', Metadata: [{ ratingKey: '200', type: 'show', title: 'Harbor Street' }] }] } }) })
    pi()
    const app = makeApp({ state: signedIn({ play: 'next episode of Harbor Street' }) })
    render(app)
    expect(param(calls(http, '/hubs/search')[0][0], 'query')).toBe('Harbor Street')
    expect(app.state.nav.stack[app.state.nav.stack.length - 1]).toMatchObject({ v: 'player', key: '211', at: 600000 })
    expect(upNext([LEAVES[0], LEAVES[2]].map((m: any) => ({ key: m.ratingKey, offset: m.viewOffset || 0, watched: !!m.viewCount } as any)))!.key).toBe('212')
  })

  it('says it cannot play here when the runtime has no video, and offers no Play after that', () => {
    playback(1000)
    mock.videoInfo(() => ({ error: 'no file at that address' }))
    mock.releaseVideo(() => true)
    mock.video(() => ({ __frameosType: 'imageRef', id: 0, state: 'error', error: 'Video plays on a Raspberry Pi frame, not here' }))
    const app = makeApp({ state: playing('1005', 1520000) })
    const text = words(render(app))
    expect(text).toContain('A Quiet Harvest did not play')
    expect(text).toContain('Playing needs a Raspberry Pi frame with a screen.')
    expect(text).not.toContain('Try again')
    press(app, 'back', NOW + 1000)
    expect(words(render(app, NOW + 1100))).not.toContain('Resume from')
  })

  it('says why Plex would not make a stream, in plain words', () => {
    playback(2000)
    pi()
    const app = makeApp({ state: playing('1005', 0) })
    expect(words(render(app))).toContain('Plex could not make a stream the frame plays: Neither direct play nor conversion is available.')
    const away = refusal({ reply: { status: 200 }, refused: 'Neither direct play nor conversion is available.' }, false)
    expect(away).toContain('Remote Watch Pass')
    expect(refusal({ reply: { status: 403 } }, true)).toContain('may not play videos from this server')
    expect(refusal({ reply: { status: 0, error: 'timed out' } }, true)).toBe('No answer from the server: timed out')
  })

  it('asks for the panel\u2019s size in even pixels, at most 1080p, and less through Plex\u2019s relay', () => {
    expect(sizeFor(800, 480, false)).toEqual({ w: 800, h: 480, kbps: 1536 })
    expect(sizeFor(480, 800, false)).toEqual({ w: 480, h: 800, kbps: 1536 })
    expect(sizeFor(3840, 2160, false)).toEqual({ w: 1920, h: 1080, kbps: 6000 })
    expect(sizeFor(1080, 1920, false)).toEqual({ w: 1080, h: 1920, kbps: 6000 })
    expect(sizeFor(466, 466, false)).toEqual({ w: 466, h: 466, kbps: 869 })
    expect(sizeFor(800, 480, true).kbps).toBe(1000)
  })

  it('leaves the frame\u2019s own playback out of its Now playing', () => {
    plex({}, [SESSION, { ...movie('1005', 'A Quiet Harvest'), Player: { title: 'FrameOS frame', product: 'FrameOS', state: 'playing', machineIdentifier: 'frameos-test' } }])
    const app = makeApp({ state: signedIn() })
    const text = words(render(app))
    expect(text).toContain('Harbor Street')
    expect(text).not.toContain('FrameOS frame')
  })
})
