import { get, onEvent } from './app'
import { go } from './focus'
import { authHeader, libraries, picture, resume, serverOf, slim, stream, videoBox } from './jellyfin'

// The answers are shaped as Jellyfin 10.10 to 12.4 gives them (checked against
// a Jellyfin 12.4 server in Docker): Quick Connect's Initiate, Connect and
// AuthenticateWithQuickConnect, /Users/Me (400 for an API key), /UserViews,
// /Sessions, PlaybackInfo with a TranscodingUrl that carries ApiKey. The
// titles are made up.
const BASE = 'http://192.168.1.20:8096'
const DEVICE = 'frameos-0123456789abcdef01234567'
const TICKS = 10000000
const NOW = new Date(2026, 11, 19, 20, 0, 0).getTime()
const SEC = 1000
const MIN = 60 * SEC

let clockAt = NOW
const realNow = Date.now
beforeEach(() => {
  clockAt = NOW
  Date.now = () => clockAt
})
afterEach(() => {
  Date.now = realNow
})

// Everything a drawn tree says, function components run as the runtime would.
function textIn(node: any): string {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node !== 'object') return String(node)
  if (Array.isArray(node)) return node.map(textIn).join(' ')
  const props = node.props || {}
  if (typeof node.type === 'function') return textIn(node.type(props))
  const own = node.type === 'input' ? ` ${props.placeholder || ''} ` : ''
  return own + textIn(props.children)
}
// The address of every <img> in a drawn tree.
function imagesIn(node: any, out: any[] = []): any[] {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    node.forEach((n) => imagesIn(n, out))
    return out
  }
  if (typeof node.type === 'function') return imagesIn(node.type(node.props || {}), out)
  if (node.type === 'img' && node.props) out.push(node.props.src)
  return imagesIn(node.props && node.props.children, out)
}
const flat = (t: string) => t.replace(/\s+/g, ' ')

// What a tap on a stop of the last screen does.
function tap(app: any, id: string) {
  const shown = JSON.parse(app.memory.get('shown'))
  const i = shown.ids.indexOf(id)
  if (i < 0) throw new Error(`no stop ${id} among: ${shown.ids.join(', ')}`)
  go(app, shown.gos[i])
}
const stops = (app: any): string[] => JSON.parse(app.memory.get('shown')).ids

const ticks = (s: number) => s * TICKS
const MOVIE = { Id: 'mov-1', Type: 'Movie', Name: 'Glass Harbor', ProductionYear: 2021, RunTimeTicks: ticks(5820), MediaType: 'Video', ImageTags: { Primary: 'p1' }, BackdropImageTags: ['b1'], UserData: { PlaybackPositionTicks: ticks(1520) } }
const MOVIE2 = { Id: 'mov-2', Type: 'Movie', Name: 'Low Tide', ProductionYear: 2017, RunTimeTicks: ticks(6000), MediaType: 'Video', ImageTags: { Primary: 'p2' }, UserData: {} }
const EP = { Id: 'ep-3', Type: 'Episode', Name: 'Party Line', SeriesName: 'Signal Hill', SeriesId: 'ser-1', ParentIndexNumber: 1, IndexNumber: 3, RunTimeTicks: ticks(2700), MediaType: 'Video', SeriesPrimaryImageTag: 'sp', ParentThumbItemId: 'ser-1', ParentThumbImageTag: 'st', UserData: {} }
const EP_NEXT = { ...EP, Id: 'ep-4', Name: 'Dial Tone', IndexNumber: 4 }
const SERIES = { Id: 'ser-1', Type: 'Series', Name: 'Signal Hill', ProductionYear: 2021, ImageTags: { Primary: 'sp' }, UserData: { UnplayedItemCount: 4 }, ChildCount: 1 }
const SEASON = { Id: 'sea-1', Type: 'Season', Name: 'Season 1', IndexNumber: 1, SeriesId: 'ser-1', ImageTags: { Primary: 's1' }, UserData: { UnplayedItemCount: 2 } }
const TV = {
  Id: 'sess-tv', DeviceId: 'tv-1', DeviceName: 'Living room TV', Client: 'Jellyfin Android TV', UserName: 'sam', NowPlayingItem: EP,
  PlayState: { PositionTicks: ticks(600), IsPaused: false, CanSeek: true, VolumeLevel: 60 }, SupportsMediaControl: true, SupportsRemoteControl: true,
  Capabilities: { SupportedCommands: ['VolumeUp', 'VolumeDown', 'ToggleMute'] },
}
const OWN = { ...TV, Id: 'sess-own', DeviceId: DEVICE, DeviceName: 'FrameOS frame', Client: 'FrameOS' }
const DETAILS: Record<string, any> = {
  'mov-1': { ...MOVIE, Overview: 'A ferry captain takes one last crossing.', Genres: ['Drama'], People: [{ Name: 'Ada Brennan', Role: 'Nell', Type: 'Actor' }], OfficialRating: 'PG', CommunityRating: 7.4, Height: 1080 },
  'mov-2': { ...MOVIE2, Overview: 'A radio station at the end of the pier.' },
  'ser-1': { ...SERIES, Overview: 'A small-town telephone exchange.' },
  'ep-3': { ...EP, Overview: 'Everyone hears everything.' },
  'ep-4': { ...EP_NEXT },
}
const FOUND: Record<string, any[]> = { 'glass harbor': [MOVIE], 'low tide': [MOVIE2], 'signal hill': [SERIES, EP] }

type Answer = (url: string, o: any) => any
// One Jellyfin server at BASE. `over` answers first, by "METHOD path" in the URL.
function jelly(over: Record<string, Answer> = {}) {
  let sessions = 0
  return mock.httpRequest((url: string, o: any) => {
    const method = (o && o.method) || 'GET'
    for (const k of Object.keys(over)) if (`${method} ${url}`.indexOf(k) >= 0) return over[k](url, o)
    if (url.indexOf(BASE) !== 0) return { status: 0, headers: {}, body: '', error: 'Could not connect' }
    const path = url.slice(BASE.length)
    const auth = String((o && o.headers && o.headers.Authorization) || '')
    const token = (/Token="([^"]*)"/.exec(auth) || [])[1] || ''
    const body = o && o.body ? JSON.parse(o.body) : null
    const q = (name: string) => decodeURIComponent((new RegExp(`[?&]${name}=([^&]*)`).exec(path) || [])[1] || '')
    if (path.indexOf('/System/Info/Public') === 0) return mock.json({ ServerName: 'Den', Version: '10.11.2', Id: 'srv1', StartupWizardCompleted: true })
    if (path.indexOf('/QuickConnect/Enabled') === 0) return mock.json(true)
    if (path.indexOf('/QuickConnect/Initiate') === 0) return mock.json({ Secret: 'sec-1', Code: '482913', Authenticated: false })
    if (path.indexOf('/QuickConnect/Connect') === 0) return mock.json({ Secret: 'sec-1', Code: '482913', Authenticated: false })
    if (path.indexOf('/Users/AuthenticateWithQuickConnect') === 0) return mock.json({ User: { Id: 'u1', Name: 'sam' }, AccessToken: 'tok-qc' })
    if (path.indexOf('/Users/AuthenticateByName') === 0) return body.Pw === 'right' ? mock.json({ User: { Id: 'u1', Name: body.Username }, AccessToken: 'tok-pw' }) : mock.response(401, 'Error processing request.')
    if (!token) return mock.response(401, '')
    if (path.indexOf('/Users/Me') === 0) return token === 'api-key' ? mock.response(400, 'Not a user') : token.indexOf('tok-') === 0 ? mock.json({ Id: 'u1', Name: 'sam' }) : mock.response(401, '')
    if (token !== 'api-key' && token.indexOf('tok-') !== 0) return mock.response(401, '')
    if (path.indexOf('/Users?') === 0 || path === '/Users') return mock.json([{ Id: 'u1', Name: 'sam' }, { Id: 'u2', Name: 'kim' }])
    if (path.indexOf('/UserViews') === 0) return mock.json({ Items: [{ Id: 'lib-m', Name: 'Movies', CollectionType: 'movies', ImageTags: { Primary: 'lm' } }, { Id: 'lib-s', Name: 'Shows', CollectionType: 'tvshows' }, { Id: 'lib-b', Name: 'Books', CollectionType: 'books' }] })
    if (path.indexOf('/UserItems/Resume') === 0) return mock.json({ Items: [MOVIE] })
    if (path.indexOf('/Shows/NextUp') === 0) return mock.json({ Items: [EP] })
    if (path.indexOf('/Items/Latest') === 0) return mock.json([MOVIE2, MOVIE])
    if (path.indexOf('/Sessions?') === 0 && method === 'GET') return mock.json([TV, OWN])
    if (path.indexOf('/Sessions/') === 0 && method === 'POST') return mock.response(204, '')
    if (path.indexOf('/Videos/ActiveEncodings') === 0 && method === 'DELETE') return mock.response(204, '')
    if (path.indexOf('/Shows/ser-1/Seasons') === 0) return mock.json({ Items: [SEASON] })
    if (path.indexOf('/Shows/ser-1/Episodes') === 0) return mock.json({ Items: [EP, EP_NEXT] })
    const playback = /^\/Items\/([^/]+)\/PlaybackInfo/.exec(path)
    if (playback && method === 'POST') {
      const id = playback[1]
      sessions += 1
      const ps = `ps-${sessions}`
      if (id === 'mov-2') {
        const start = body.StartTimeTicks ? `&StartTimeTicks=${body.StartTimeTicks}` : ''
        return mock.json({ PlaySessionId: ps, MediaSources: [{ Id: id, SupportsDirectPlay: false, Container: 'mkv', TranscodingUrl: `/videos/${id}/stream.mp4?DeviceId=${DEVICE}&MediaSourceId=${id}&VideoCodec=h264&MaxWidth=800&PlaySessionId=${ps}&ApiKey=${token}${start}&TranscodeReasons=VideoCodecNotSupported` }] })
      }
      return mock.json({ PlaySessionId: ps, MediaSources: [{ Id: id, SupportsDirectPlay: true, Container: id === 'mov-1' ? 'mov,mp4,m4a,3gp,3g2,mj2' : 'mkv', MediaStreams: [{ Type: 'Video', Width: 1280, Height: 720 }] }] })
    }
    if (path.indexOf('/Items?') === 0) {
      if (q('ids')) return mock.json({ Items: [DETAILS[q('ids')]].filter(Boolean) })
      if (q('searchTerm')) return mock.json({ Items: FOUND[q('searchTerm').toLowerCase()] || [] })
      return mock.json({ Items: [MOVIE, MOVIE2], TotalRecordCount: 2 })
    }
    return mock.response(404, '')
  })
}
const asked = (http: any, part: string, method = '') =>
  http.calls.filter((c: any) => c[0].indexOf(part) >= 0 && (!method || ((c[1] && c[1].method) || 'GET') === method))

function signedIn(state: any = {}, frame: any = {}) {
  return makeApp({ state: { server: '192.168.1.20:8096', signIn: 'tok-user', client: DEVICE, ...state }, frame: { fast: true, ...frame } })
}
// A Raspberry Pi with a screen: videoInfo('') answers that it is no address.
function onAPi() {
  mock.videoInfo(() => ({ error: 'no src' }))
  const seeks = mock.seekVideo(() => true)
  const released = mock.releaseVideo(() => true)
  let state = 'playing'
  let time = 0
  const video = mock.video((key: string, o: any) => ({ __frameosType: 'imageRef', id: 7, width: 800, height: 480, src: o.src, state, time, duration: 5820, error: '' }))
  return { video, seeks, released, set: (s: string, t: number) => ((state = s), (time = t)) }
}
const render = (app: any) => get(app, makeContext())

// ------------------------------------------------------------------ the API layer

describe('the API layer', () => {
  it('reads the server address as typed, the web app address included', () => {
    expect(serverOf('192.168.1.20:8096')).toBe('http://192.168.1.20:8096')
    expect(serverOf('https://jelly.example.com/web/#/home.html')).toBe('https://jelly.example.com')
    expect(serverOf(' https://media.example.org/jellyfin/ ')).toBe('https://media.example.org/jellyfin')
    expect(serverOf('')).toBe('')
  })

  it('names the frame in the Authorization header, with a token only when it has one', () => {
    const without = authHeader(DEVICE, '')
    expect(without).toContain('MediaBrowser Client="FrameOS"')
    expect(without).toContain(`DeviceId="${DEVICE}"`)
    expect(without).toContain('Version="')
    expect(without).not.toContain('Token=')
    expect(authHeader(DEVICE, 'abc')).toContain('Token="abc"')
  })

  it('makes an episode one item with its show, place and pictures', () => {
    const it = slim({ ...EP, UserData: { PlaybackPositionTicks: ticks(90), Played: false } })
    expect(it).toMatchObject({ id: 'ep-3', type: 'Episode', series: 'Signal Hill', season: 1, episode: 3, run: 2700, at: 90 })
    expect(it.poster).toEqual({ id: 'ser-1', kind: 'Primary', tag: 'sp' })
    expect(it.wide).toEqual({ id: 'ser-1', kind: 'Thumb', tag: 'st' })
    expect(slim({ ...MOVIE, UserData: { Played: true } }).played).toBe(true)
  })

  it('asks for a picture at the size it is drawn, straight from the server and without a token', () => {
    const url = picture(BASE, { id: 'mov-1', kind: 'Primary', tag: 'p1' }, 120.4, 179.6)
    expect(url).toBe(`${BASE}/Items/mov-1/Images/Primary?fillWidth=120&fillHeight=180&quality=85&format=Jpg&tag=p1`)
    expect(picture(BASE, undefined, 10, 10)).toBe('')
  })

  it('asks for a video the size of the panel, 1080p at most, with a bitrate by its size', () => {
    expect(videoBox(800, 480)).toEqual({ w: 800, h: 480, bitrate: 1500000 })
    expect(videoBox(1280, 721)).toEqual({ w: 1280, h: 722, bitrate: 3000000 })
    expect(videoBox(3840, 2160)).toEqual({ w: 1920, h: 1080, bitrate: 6000000 })
    expect(videoBox(1080, 1920)).toEqual({ w: 1080, h: 1920, bitrate: 6000000 })
    expect(videoBox(1201, 2000)).toEqual({ w: 1080, h: 1798, bitrate: 6000000 })
  })

  it('falls back to the /Users/{id} paths of a Jellyfin 10.8 server', () => {
    const old = jelly({
      'GET http://192.168.1.20:8096/UserViews': () => mock.response(404, ''),
      'GET http://192.168.1.20:8096/UserItems/Resume': () => mock.response(404, ''),
      'GET http://192.168.1.20:8096/Users/u1/Views': () => mock.json({ Items: [{ Id: 'lib-m', Name: 'Movies', CollectionType: 'movies' }] }),
      'GET http://192.168.1.20:8096/Users/u1/Items/Resume': () => mock.json({ Items: [MOVIE] }),
    })
    const conn: any = { base: BASE, device: DEVICE, token: 'tok-user', user: 'u1' }
    expect(libraries(conn).list).toEqual([{ id: 'lib-m', name: 'Movies', kind: 'movies', pic: undefined }])
    expect(conn.old).toBe(true)
    // Known old now: straight to the old path.
    expect(resume(conn, 5).list![0].id).toBe('mov-1')
    expect(asked(old, '/UserItems/Resume').length).toBe(0)
    expect(asked(old, '/Users/u1/Items/Resume').length).toBe(1)
  })
})

// ------------------------------------------------------------------ streams

describe('streams', () => {
  it('plays a file the frame can play as it is, from the server, with the token in a header', () => {
    const http = jelly()
    const conn = { base: BASE, device: DEVICE, token: 'tok-user', user: 'u1' }
    const got = stream(conn, 'mov-1', videoBox(800, 480), 1520)
    expect(got.stream).toMatchObject({ direct: true, source: 'mov-1', session: 'ps-1' })
    expect(got.stream!.url).toBe(`${BASE}/Videos/mov-1/stream.mp4?static=true&mediaSourceId=mov-1&playSessionId=ps-1&deviceId=${DEVICE}`)
    const sent = JSON.parse(asked(http, '/PlaybackInfo', 'POST')[0][1].body)
    expect(sent.StartTimeTicks).toBe(ticks(1520))
    expect(sent.DeviceProfile.DirectPlayProfiles[0]).toMatchObject({ VideoCodec: 'h264' })
    expect(sent.DeviceProfile.TranscodingProfiles[0]).toMatchObject({ Container: 'mp4', VideoCodec: 'h264', Protocol: 'http' })
    const widths = sent.DeviceProfile.CodecProfiles[0].Conditions.map((c: any) => `${c.Property}<=${c.Value}`)
    expect(widths).toContain('Width<=800')
    expect(widths).toContain('Height<=480')
  })

  it('plays anything else as the server transcodes it, the API key taken out of the address', () => {
    jelly()
    const conn = { base: BASE, device: DEVICE, token: 'tok-user', user: 'u1' }
    const got = stream(conn, 'mov-2', videoBox(800, 480), 0)
    expect(got.stream!.direct).toBe(false)
    expect(got.stream!.url).toContain(`${BASE}/videos/mov-2/stream.mp4?`)
    expect(got.stream!.url).toContain('VideoCodec=h264')
    expect(got.stream!.url).not.toContain('tok-user')
    expect(got.stream!.url).not.toMatch(/api_?key=/i)
  })

  it('says why when the server makes no stream', () => {
    jelly({ 'POST http://192.168.1.20:8096/Items/mov-2/PlaybackInfo': () => mock.json({ ErrorCode: 'NoCompatibleStream', MediaSources: [] }) })
    const got = stream({ base: BASE, device: DEVICE, token: 'tok-user', user: 'u1' }, 'mov-2', videoBox(800, 480), 0)
    expect(got.stream).toBe(null)
    expect(got.reply.error).toBe('NoCompatibleStream')
  })
})

// ------------------------------------------------------------------ signing in

describe('signing in', () => {
  it('shows how to start, and asks nothing, until a server is set', () => {
    const http = jelly()
    const app = makeApp({ frame: { fast: true } })
    const words = flat(textIn(render(app)))
    expect(words).toContain('Jellyfin')
    expect(http.calls.length).toBe(0)
    // The frame's own name at Jellyfin, made once and kept.
    expect(app.state.client).toMatch(/^frameos-[0-9a-f]{24}$/)
  })

  it('shows a Quick Connect code and polls for it at a sensible pace', () => {
    const http = jelly()
    const app = makeApp({ state: { server: '192.168.1.20:8096' }, frame: { fast: true } })
    const words = flat(textIn(render(app)))
    expect(words).toContain('Sign in to Den')
    expect(words).toContain('4 8 2 9 1 3')
    expect(words).toContain('Quick Connect')
    expect(app.state.pending).toMatchObject({ secret: 'sec-1', code: '482913' })
    expect(app.nextSleep).toBeLessThanOrEqual(5)
    // Not asked again before five seconds.
    clockAt += 2 * SEC
    render(useApp(makeApp({ state: { ...app.state }, frame: { fast: true } })))
    expect(asked(http, '/QuickConnect/Connect').length).toBe(0)
    clockAt += 4 * SEC
    render(useApp(makeApp({ state: { ...app.state }, frame: { fast: true } })))
    expect(asked(http, '/QuickConnect/Connect?secret=sec-1').length).toBe(1)
    // The Initiate and Connect calls carry the frame's name and no token.
    expect(asked(http, '/QuickConnect/Initiate')[0][1].headers.Authorization).not.toContain('Token=')
  })

  it('keeps the token once the code is entered, and shows home', () => {
    const http = jelly({ 'GET http://192.168.1.20:8096/QuickConnect/Connect': () => mock.json({ Authenticated: true }) })
    const app = makeApp({ state: { server: '192.168.1.20:8096', client: DEVICE, pending: { base: BASE, name: 'Den', secret: 'sec-1', code: '482913', until: NOW + 9 * MIN, at: NOW - 10 * SEC } }, frame: { fast: true } })
    const words = flat(textIn(render(app)))
    expect(JSON.parse(asked(http, '/Users/AuthenticateWithQuickConnect', 'POST')[0][1].body)).toEqual({ Secret: 'sec-1' })
    expect(app.state.signIn).toBe('tok-qc')
    expect(app.state.pending).toBe(null)
    expect(app.state.place).toMatchObject({ userId: 'u1', userName: 'sam', how: 'qc' })
    expect(words).toContain('Continue watching')
  })

  it('stops polling a code that ran out, and makes a new one at a press', () => {
    const http = jelly({ 'GET http://192.168.1.20:8096/QuickConnect/Connect': () => mock.response(404, '') })
    const app = makeApp({ state: { server: '192.168.1.20:8096', client: DEVICE, pending: { base: BASE, name: 'Den', secret: 'sec-1', code: '482913', until: NOW + 9 * MIN, at: NOW - 10 * SEC } }, frame: { fast: true } })
    expect(flat(textIn(render(app)))).toContain('The code ran out')
    expect(app.state.pending.ended).toBe('expired')
    expect(app.nextSleep).toBeGreaterThan(3600)
    // The Action key: a new code.
    const next = useApp(makeApp({ state: { ...app.state }, frame: { fast: true } }))
    next.memory = app.memory
    expect(onEvent(next, { event: 'button', payload: { role: 'primary', action: 'press' } })).toBe(true)
    render(next)
    expect(asked(http, '/QuickConnect/Initiate', 'POST').length).toBe(1)
    expect(next.state.pending.ended).toBeUndefined()
  })

  it('says how to turn Quick Connect on when it is off', () => {
    const http = jelly({ 'GET http://192.168.1.20:8096/QuickConnect/Enabled': () => mock.json(false) })
    const app = makeApp({ state: { server: '192.168.1.20:8096' }, frame: { fast: true } })
    const words = flat(textIn(render(app)))
    expect(words).toContain('Quick Connect is off')
    expect(words).toContain('Dashboard, General, Quick Connect')
    expect(asked(http, '/QuickConnect/Initiate').length).toBe(0)
  })

  it('signs in with a password typed on the frame and keeps only the token', () => {
    const http = jelly()
    const app = makeApp({ state: { server: '192.168.1.20:8096', client: DEVICE }, frame: { fast: true } })
    render(app)
    tap(app, 'qc:password')
    expect(flat(textIn(render(app)))).toContain('User name')
    app.memory.set('pwName', JSON.stringify('sam'))
    app.memory.set('pwWord', JSON.stringify('wrong'))
    tap(app, 'pw:go')
    expect(flat(textIn(render(app)))).toContain('That user name and password did not work')
    app.memory.set('pwWord', JSON.stringify('right'))
    tap(app, 'pw:go')
    render(app)
    expect(JSON.parse(asked(http, '/Users/AuthenticateByName', 'POST')[1][1].body)).toEqual({ Username: 'sam', Pw: 'right' })
    expect(app.state.signIn).toBe('tok-pw')
    expect(JSON.stringify(app.state)).not.toContain('right')
    expect(app.memory.get('pwWord')).toBe('""')
  })

  it('takes an API key pasted into the field, for the user the User field names', () => {
    const http = jelly()
    const app = signedIn({ signIn: 'api-key', user: 'kim' })
    const words = flat(textIn(render(app)))
    expect(asked(http, '/Users/Me').length).toBe(1)
    expect(app.state.place).toMatchObject({ userId: 'u2', userName: 'kim', how: 'key' })
    expect(words).toContain('Signed in as kim')
    expect(asked(http, '/UserViews?userId=u2').length).toBe(1)
  })

  it('asks which user when the API key names none the server has', () => {
    jelly()
    const app = signedIn({ signIn: 'api-key', user: 'nobody' })
    const words = flat(textIn(render(app)))
    expect(words).toContain('Which user?')
    expect(words).toContain('sam, kim')
  })

  it('lets a refused sign-in of its own go and shows a new code; a pasted one stays', () => {
    jelly()
    const own = signedIn({ signIn: 'revoked', place: null, pending: { base: BASE, name: 'Den', how: 'qc' } })
    const words = flat(textIn(render(own)))
    expect(words).toContain('Jellyfin signed this frame out')
    expect(own.state.signIn).toBe('')
    const pasted = signedIn({ signIn: 'revoked' })
    expect(flat(textIn(render(pasted)))).toContain('The access token was refused')
    expect(pasted.state.signIn).toBe('revoked')
  })
})

// ------------------------------------------------------------------ the screens

describe('the screens', () => {
  it('shows what is playing, continue watching, next up and what was added', () => {
    jelly()
    const app = signedIn()
    const tree = render(app)
    const words = flat(textIn(tree))
    expect(words).toContain('Playing on Living room TV')
    expect(words).toContain('Continue watching')
    expect(words).toContain('Glass Harbor')
    expect(words).toContain('Next up')
    expect(words).toContain('Recently added in Movies')
    expect(words).not.toContain('Books')
    // The frame's own session is not listed as a player.
    expect(words).not.toContain('FrameOS frame')
    const pics = imagesIn(tree).filter((s) => typeof s === 'string')
    expect(pics.length).toBeGreaterThan(2)
    for (const p of pics) {
      expect(p.indexOf(`${BASE}/Items/`)).toBe(0)
      expect(p).toMatch(/fillWidth=\d+&fillHeight=\d+/)
      expect(p).not.toContain('tok-user')
    }
  })

  it('reads the rows again only when they are old, and players more often', () => {
    const http = jelly()
    const app = signedIn()
    render(app)
    clockAt += 2 * MIN
    render(app)
    expect(asked(http, '/UserItems/Resume').length).toBe(1)
    expect(asked(http, '/Sessions?', 'GET').length).toBe(2)
    clockAt += 14 * MIN
    render(app)
    expect(asked(http, '/UserItems/Resume').length).toBe(2)
    expect(asked(http, '/UserViews').length).toBe(1)
  })

  it('opens a title by name from the settings, with its people and episodes', () => {
    const http = jelly()
    const app = signedIn({ view: 'title', title: 'Signal Hill' })
    const words = flat(textIn(render(app)))
    expect(asked(http, 'searchTerm=Signal%20Hill').length).toBe(1)
    expect(words).toContain('A small-town telephone exchange.')
    expect(words).toContain('Season 1')
    expect(words).toContain('Play on Living room TV')
    const movie = signedIn({ view: 'title', title: 'Glass Harbor' })
    expect(flat(textIn(render(movie)))).toContain('Ada Brennan (Nell)')
  })

  it('walks the home screen with the keys and opens what they are on', () => {
    jelly()
    const app = signedIn()
    render(app)
    expect(onEvent(app, { event: 'button', payload: { role: 'next', action: 'press' } })).toBe(true)
    render(app)
    const first = JSON.parse(app.memory.get('nav')).stack[0].at
    expect(first).toBe('playing')
    onEvent(app, { event: 'keyDown', payload: { key: 'ArrowDown' } })
    render(app)
    onEvent(app, { event: 'button', payload: { role: 'primary', action: 'press' } })
    const words = flat(textIn(render(app)))
    expect(words).toContain('A ferry captain takes one last crossing.')
    // Back goes home again.
    onEvent(app, { event: 'button', payload: { role: 'back', action: 'press' } })
    expect(flat(textIn(render(app)))).toContain('Continue watching')
  })

  it('says it cannot reach the server, and why when the local network is off', () => {
    jelly({ 'GET http://192.168.1.20:8096/Users/Me': () => ({ status: 0, headers: {}, body: '', error: 'Could not connect to 192.168.1.20' }) })
    expect(flat(textIn(render(signedIn())))).toContain('Cannot reach 192.168.1.20:8096')
    jelly({ 'GET http://192.168.1.20:8096/Users/Me': () => ({ status: 0, headers: {}, body: '', error: 'Local network access is off for this frame: 192.168.1.20 is on the local network' }) })
    const words = flat(textIn(render(signedIn())))
    expect(words).toContain('Local network access is off')
    expect(words).toContain('turn on Local network access for this frame in FrameOS Cloud')
  })

  it('keeps showing what it read when the server stops answering', () => {
    let down = false
    jelly({ 'GET http://192.168.1.20:8096/UserItems/Resume': (u) => (down ? mock.response(503, '') : mock.json({ Items: [MOVIE] })) })
    const app = signedIn()
    render(app)
    down = true
    clockAt += 20 * MIN
    const words = flat(textIn(render(app)))
    expect(words).toContain('Jellyfin is starting')
    expect(words).toContain('Glass Harbor')
  })
})

// ------------------------------------------------------------------ the remote and the settings

describe('the remote and the settings', () => {
  it('pauses the player the settings name, once, and empties the field', () => {
    const http = jelly()
    const app = signedIn({ remote: 'pause', player: 'Living room TV' })
    const words = flat(textIn(render(app)))
    expect(asked(http, '/Sessions/sess-tv/Playing/Pause', 'POST').length).toBe(1)
    expect(app.state.remote).toBe('')
    expect(words).toContain('Paused on Living room TV')
  })

  it('seeks 30 seconds on from where the player is', () => {
    const http = jelly()
    render(signedIn({ remote: 'ahead30' }))
    expect(asked(http, '/Sessions/sess-tv/Playing/Seek?seekPositionTicks=6300000000', 'POST').length).toBe(1)
  })

  it('turns the sound up with a general command', () => {
    const http = jelly()
    render(signedIn({ remote: 'volumeUp' }))
    const call = asked(http, '/Sessions/sess-tv/Command', 'POST')[0]
    expect(JSON.parse(call[1].body)).toEqual({ Name: 'VolumeUp' })
  })

  it('sends a title to a TV from its page, from where it was left', () => {
    const http = jelly()
    const app = signedIn({ view: 'title', title: 'Glass Harbor' })
    render(app)
    tap(app, 'a:on')
    const words = flat(textIn(render(app)))
    expect(asked(http, '/Sessions/sess-tv/Playing?playCommand=PlayNow&itemIds=mov-1&startPositionTicks=15200000000', 'POST').length).toBe(1)
    expect(words).toContain('Playing on Living room TV')
  })

  it('signs out once from the settings and shows a new code', () => {
    const http = jelly()
    const app = signedIn({ action: 'signOut' })
    const words = flat(textIn(render(app)))
    expect(app.state.signIn).toBe('')
    expect(app.state.action).toBe('')
    expect(words).toContain('4 8 2 9 1 3')
    expect(asked(http, '/QuickConnect/Initiate').length).toBe(1)
  })

  it('reads everything again once when asked', () => {
    const http = jelly()
    const app = signedIn()
    render(app)
    const again = useApp(makeApp({ state: { ...app.state, action: 'refresh' }, frame: { fast: true } }))
    again.memory = app.memory
    render(again)
    expect(asked(http, '/UserItems/Resume').length).toBe(2)
    expect(again.state.action).toBe('')
  })

  it('walks through the titles on a cycle when nobody is at the frame', () => {
    jelly()
    const app = signedIn({ cycle: 5 })
    render(app)
    clockAt += 3 * MIN
    const words = flat(textIn(render(app)))
    expect(JSON.parse(app.memory.get('nav')).stack[1]).toMatchObject({ v: 'item', walk: true })
    expect(words).toContain('A ferry captain')
  })
})

// ------------------------------------------------------------------ playing on the frame

describe('playing on the frame', () => {
  it('offers resume and start over on a Pi, and plays the file as it is, with the token in a header', () => {
    const http = jelly()
    const pi = onAPi()
    const app = signedIn({ view: 'title', title: 'Glass Harbor' })
    const words = flat(textIn(render(app)))
    expect(words).toContain('Resume from 25:20')
    expect(words).toContain('Start over')
    expect(words).toContain('Plays on this frame without sound.')
    tap(app, 'a:resume')
    pi.set('playing', 1521)
    render(app)
    const [key, o] = pi.video.calls[0]
    expect(key).toBe('jellyfin')
    expect(o.src).toBe(`${BASE}/Videos/mov-1/stream.mp4?static=true&mediaSourceId=mov-1&playSessionId=ps-1&deviceId=${DEVICE}`)
    expect(o.start).toBe(1520)
    expect(o.headers.Authorization).toContain('Token="tok-user"')
    expect(app.state.fullScreen).toBe(true)
    const started = asked(http, '/Sessions/Playing', 'POST').filter((c: any) => c[0] === `${BASE}/Sessions/Playing`)
    expect(started.length).toBe(1)
    expect(JSON.parse(started[0][1].body)).toMatchObject({ ItemId: 'mov-1', PlaySessionId: 'ps-1', PlayMethod: 'DirectPlay', PositionTicks: ticks(1521) })
  })

  it('tells the server where it is about every ten seconds, not every frame', () => {
    const http = jelly()
    const pi = onAPi()
    const app = signedIn({ view: 'title', title: 'Glass Harbor' })
    render(app)
    tap(app, 'a:start')
    pi.set('playing', 1)
    for (let i = 0; i < 12; i++) {
      render(app)
      clockAt += SEC
    }
    const progress = asked(http, '/Sessions/Playing/Progress', 'POST')
    expect(progress.length).toBe(1)
    clockAt += 9 * SEC
    render(app)
    expect(asked(http, '/Sessions/Playing/Progress', 'POST').length).toBe(2)
  })

  it('seeks a transcode by asking the server for one that starts there', () => {
    const http = jelly()
    const pi = onAPi()
    const app = signedIn({ view: 'title', title: 'Low Tide' })
    render(app)
    tap(app, 'a:play')
    pi.set('playing', 40)
    render(app)
    expect(pi.video.calls[0][1].src).not.toContain('StartTimeTicks')
    // The knob turned twice: a minute on, gathered, then asked for once.
    onEvent(app, { event: 'button', payload: { role: 'next', action: 'press' } })
    onEvent(app, { event: 'button', payload: { role: 'next', action: 'press' } })
    render(app)
    expect(asked(http, '/Videos/ActiveEncodings', 'DELETE').length).toBe(0)
    clockAt += 2 * SEC
    pi.set('playing', 2)
    render(app)
    const stop = asked(http, '/Videos/ActiveEncodings', 'DELETE')
    expect(stop.length).toBe(1)
    expect(stop[0][0]).toContain('playSessionId=ps-1')
    const infos = asked(http, '/Items/mov-2/PlaybackInfo', 'POST')
    expect(JSON.parse(infos[1][1].body).StartTimeTicks).toBe(ticks(100))
    const last = pi.video.calls[pi.video.calls.length - 1][1]
    expect(last.src).toContain('StartTimeTicks=1000000000')
    expect(last.src).toContain('PlaySessionId=ps-2')
    expect(last.start).toBe(0)
    // Where it is: where the new stream starts, and how far into it.
    clockAt += 10 * SEC
    render(app)
    const progress = asked(http, '/Sessions/Playing/Progress', 'POST')
    expect(JSON.parse(progress[progress.length - 1][1].body)).toMatchObject({ PositionTicks: ticks(102), PlaySessionId: 'ps-2', PlayMethod: 'Transcode' })
  })

  it('pauses at a press, and stops and says so at Back', () => {
    const http = jelly()
    const pi = onAPi()
    const app = signedIn({ view: 'title', title: 'Glass Harbor' })
    render(app)
    tap(app, 'a:resume')
    pi.set('playing', 1600)
    render(app)
    onEvent(app, { event: 'button', payload: { role: 'primary', action: 'press' } })
    render(app)
    expect(pi.video.calls[pi.video.calls.length - 1][1].paused).toBe(true)
    onEvent(app, { event: 'button', payload: { role: 'back', action: 'press' } })
    const words = flat(textIn(render(app)))
    expect(pi.released.calls[0][0]).toEqual({ id: 7 })
    const stopped = asked(http, '/Sessions/Playing/Stopped', 'POST')
    expect(JSON.parse(stopped[0][1].body)).toMatchObject({ ItemId: 'mov-1', PositionTicks: ticks(1600) })
    expect(app.state.fullScreen).toBe(false)
    expect(words).toContain('Glass Harbor')
  })

  it('offers the next episode when one ends, and counts the one that ended as watched', () => {
    const http = jelly({ 'searchTerm=Party': () => mock.json({ Items: [EP] }) })
    const pi = onAPi()
    const app = signedIn({ play: 'Party Line' })
    render(app)
    pi.set('playing', 2400)
    render(app)
    pi.set('ended', 2700)
    const words = flat(textIn(render(app)))
    expect(words).toContain('Up next')
    expect(words).toContain('S1 · E4 · Dial Tone')
    const stopped = asked(http, '/Sessions/Playing/Stopped', 'POST')
    expect(JSON.parse(stopped[0][1].body)).toMatchObject({ ItemId: 'ep-3', PositionTicks: ticks(2700) })
    expect(pi.released.calls.length).toBe(1)
    // Play next: the next episode, from its start.
    tap(app, 'p:next')
    pi.set('playing', 1)
    render(app)
    expect(pi.video.calls[pi.video.calls.length - 1][1].src).toContain('/Videos/ep-4/stream.mkv')
  })

  it('plays the next episode of a show from the settings, once', () => {
    const http = jelly()
    const pi = onAPi()
    const app = signedIn({ play: 'next episode of Signal Hill' })
    render(app)
    expect(asked(http, '/Shows/NextUp?userId=u1&limit=1&enableResumable=true').length).toBe(1)
    expect(app.state.play).toBe('')
    expect(pi.video.calls[0][1].src).toContain('/Videos/ep-3/stream.mkv?static=true')
  })

  it('stops once from the settings', () => {
    jelly()
    const pi = onAPi()
    const app = signedIn({ view: 'title', title: 'Glass Harbor' })
    render(app)
    tap(app, 'a:resume')
    pi.set('playing', 1530)
    render(app)
    const again = useApp(makeApp({ state: { ...app.state, stop: 'stop' }, frame: { fast: true } }))
    again.memory = app.memory
    const words = flat(textIn(render(again)))
    expect(pi.released.calls.length).toBe(1)
    expect(again.state.stop).toBe('')
    expect(words).toContain('Stopped Glass Harbor')
  })

  it('offers no Play where video does not play, and says so', () => {
    jelly()
    mock.videoInfo(() => ({ error: 'Video plays on a Raspberry Pi frame, not here' }))
    const app = signedIn({ view: 'title', title: 'Glass Harbor', play: 'Glass Harbor' })
    const words = flat(textIn(render(app)))
    expect(stops(app)).not.toContain('a:resume')
    expect(words).toContain('Playing needs a Raspberry Pi frame with a screen.')
    expect(app.state.play).toBe('')
    // E-paper never asks.
    const probe = mock.videoInfo(() => ({ error: 'no src' }))
    const paper = signedIn({ view: 'title', title: 'Glass Harbor' }, { fast: false, paper: true })
    expect(flat(textIn(render(paper)))).toContain('e-paper shows the details only')
    expect(probe.calls.length).toBe(0)
  })

  it('shows why when a Pi will not open the stream, without giving up on video', () => {
    jelly()
    mock.videoInfo(() => ({ error: 'no src' }))
    mock.video(() => ({ __frameosType: 'imageRef', id: 0, state: 'error', error: 'Local network access is off for this frame' }))
    const app = signedIn({ view: 'title', title: 'Glass Harbor' })
    render(app)
    tap(app, 'a:start')
    const words = flat(textIn(render(app)))
    expect(words).toContain('Glass Harbor did not play')
    expect(words).toContain('Turn on Local network access')
    expect(words).toContain('Try again')
    expect(JSON.parse(app.memory.get('videoHere')).can).toBe(true)
  })
})
