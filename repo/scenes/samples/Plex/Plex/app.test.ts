import { get, onEvent } from './app'
import { LINK_PAGE, ordered, pictureUrl } from './plex'

// The answers are shaped as plex.tv and a Plex Media Server give them: the
// PIN (checked against plex.tv: 201 with id, code and expiresIn 900, and 404
// "Code not found or expired"), the resources list, and the server's JSON
// (MediaContainer with Metadata, Hub or Directory). The titles are made up.
const NOW = new Date(2026, 11, 19, 20, 0, 0).getTime()
const MIN = 60000
function clock<T>(when: number, run: () => T): T {
  const was = Date.now
  Date.now = () => when
  try {
    return run()
  } finally {
    Date.now = was
  }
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
