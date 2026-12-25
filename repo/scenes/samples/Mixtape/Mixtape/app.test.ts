import { NEW_PLAYER, applySettings, get, onEvent, settingsOf, sliderValue, transport } from './app'
import { chooseLayout, hitTest, plRows, toApp, toDesk } from './layout'
import { DARK } from './skinart'
import { findEnd, imageSize, isClassicSkin, parsePledit, parseRegion, parseViscolor, readDirectory, readSkin, sheetFiles, zipMembers } from './skin'
import { MAIN_AT, EQ_BAND_X, EQ_BAND_Y, PL_TOP, PL_ROW } from './sprites'
import { AUDIO_EMBEDDED, PRESETS, folderOfKey, placeOf, clock, curve, fromDb, nextIndex, parseM3u, parsePls, presetValues, prevIndex, resolve, shuffleOrder, timeDigits, titleOf, toDb, tracksOf } from './music'
import { downloadSkin, md5From, museumQuery, readPage, skinOf } from './museum'

// ------------------------------------------------------------ a tiny .wsz, made here

const bytesOf = (s: string) => Uint8Array.from(s.split('').map((c) => c.charCodeAt(0) & 255))
const textOfBytes = (b: Uint8Array) => {
  let s = ''
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i])
  return s
}
function le(n: number, size: number) {
  const out = new Uint8Array(size)
  for (let i = 0; i < size; i++) out[i] = (n >>> (8 * i)) & 255
  return out
}
function join(parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}
// A BMP's header: what the skin reader reads of a sheet without decoding it.
function bmp(w: number, h: number) {
  const head = new Uint8Array(54)
  head[0] = 0x42
  head[1] = 0x4d
  head.set(le(54 + w * Math.abs(h) * 3, 4), 2)
  head.set(le(54, 4), 10)
  head.set(le(40, 4), 14)
  head.set(le(w, 4), 18)
  head.set(le(h >>> 0, 4), 22)
  return head
}
// A ZIP of stored members, as a skin editor writes one (no compression).
function zip(entries: [string, Uint8Array][]) {
  const locals: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0
  for (const [name, data] of entries) {
    const n = bytesOf(name)
    const local = join([le(0x04034b50, 4), le(20, 2), le(0, 2), le(0, 2), le(0, 4), le(0, 4), le(data.length, 4), le(data.length, 4), le(n.length, 2), le(0, 2), n, data])
    central.push(join([le(0x02014b50, 4), le(20, 2), le(20, 2), le(0, 2), le(0, 2), le(0, 4), le(0, 4), le(data.length, 4), le(data.length, 4), le(n.length, 2), le(0, 2), le(0, 2), le(0, 2), le(0, 2), le(0, 4), le(offset, 4), n]))
    locals.push(local)
    offset += local.length
  }
  const cd = join(central)
  const end = join([le(0x06054b50, 4), le(0, 2), le(0, 2), le(entries.length, 2), le(entries.length, 2), le(cd.length, 4), le(offset, 4), le(0, 2)])
  return { bytes: join([...locals, cd, end]), entries }
}

const VISCOLOR = ['0,0,0, // background', '24,33,41, // dots'].concat(Array.from({ length: 22 }, (_, i) => `${i * 10},${200 - i * 5},${i}`)).join('\r\n')
const PLEDIT = '[Text]\r\nNormal=#00FF00\r\nCurrent=#FFFFFF\r\nNormalBG=#000000\r\nSelectedBG=#0000C6\r\nFont=Arial\r\n'
const REGION = '[Normal]\r\nNumPoints=4\r\nPointList=0,0, 275,0, 275,116, 0,116\r\n[Equalizer]\r\nNumPoints=4, 4\r\nPointList=0,0,10,0,10,10,0,10, 20,20,30,20,30,30,20,30\r\n'
const PNG_HEAD = join([Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]), le(13, 4), bytesOf('IHDR'), Uint8Array.from([0, 0, 0, 155, 0, 0, 0, 18]), new Uint8Array(6)])
const SKIN = zip([
  ['MySkin/Main.bmp', bmp(275, 116)],
  ['MySkin/CBUTTONS.BMP', bmp(136, 36)],
  ['MySkin/numbers.bmp', bmp(99, 13)],
  ['MySkin/nums_ex.bmp', bmp(108, 13)],
  ['MySkin/volume.bmp', bmp(68, 433)],
  ['MySkin/text.png', PNG_HEAD],
  ['MySkin/viscolor.txt', bytesOf(VISCOLOR)],
  ['MySkin/pledit.txt', bytesOf(PLEDIT)],
  ['MySkin/region.txt', bytesOf(REGION)],
  ['__MACOSX/MySkin/._main.bmp', bmp(1, 1)],
])
const NOT_A_SKIN = zip([['readme.txt', bytesOf('hello')], ['picture.bmp', bmp(10, 10)]])

// The frame's assets, kept in the test: files, and the members of the ZIPs.
function assets(files: Record<string, Uint8Array | string>, zips: Record<string, [string, Uint8Array][]> = {}) {
  const store: Record<string, Uint8Array> = {}
  for (const k of Object.keys(files)) store[k] = typeof files[k] === 'string' ? bytesOf(files[k] as string) : (files[k] as Uint8Array)
  const member = (path: string, entry: string) => {
    const hit = (zips[path] || []).find(([n]) => n === entry)
    return hit ? hit[1] : null
  }
  mock.assetSize((path: string) => (store[path] ? store[path].length : -1))
  mock.assetExists((path: string) => !!store[path])
  mock.readAsset((path: string, o: any = {}) => {
    if (o.entry) {
      const m = member(path, o.entry)
      if (!m) return null
      const part = o.length ? m.subarray(0, o.length) : m
      return o.text ? textOfBytes(part) : part
    }
    const b = store[path]
    if (!b) return null
    const from = o.offset || 0
    const part = b.subarray(from, o.length ? from + o.length : b.length)
    return o.text ? textOfBytes(part) : part
  })
  mock.listAssets((dir: string, o: any = {}) => {
    const prefix = dir ? dir.replace(/\/+$/, '') + '/' : ''
    const keys = Object.keys(store).filter((k) => k.startsWith(prefix))
    if (!keys.length) return o.strict ? null : []
    if (!o.shallow) return keys
    const seen: string[] = []
    for (const k of keys) {
      const rest = k.slice(prefix.length)
      const i = rest.indexOf('/')
      const item = i >= 0 ? prefix + rest.slice(0, i) + '/' : k
      if (!seen.includes(item)) seen.push(item)
    }
    return seen
  })
  return store
}

// The drawing calls, recorded; the sound, answered as the test says.
function stage(audio: (key: string, o?: any) => any = () => ({ id: 0, state: 'stopped' })) {
  const calls = { text: [] as any[], place: [] as any[], audio: [] as any[], released: 0, loads: 0 }
  mock.canvas((key?: string, w?: number, h?: number) => ({ __frameosType: 'canvas', key: key || 'render', width: w || 800, height: h || 480, fresh: true }))
  mock.draw(() => true)
  mock.clear(() => true)
  mock.text((target: any, o: any) => {
    calls.text.push(o.text)
    return true
  })
  mock.placeImage((target: any, pic: any, o: any) => {
    calls.place.push(o)
    return true
  })
  mock.loadAssetImage((path: string, o: any) => {
    calls.loads++
    return mock.image({ width: o.width, height: o.height })
  })
  mock.audio((key: string, o?: any) => {
    calls.audio.push([key, o])
    return audio(key, o)
  })
  mock.releaseVideo(() => {
    calls.released++
    return true
  })
  mock.seekVideo(() => true)
  return calls
}

const playerIn = (app: any) => (typeof app.state.player === 'string' ? JSON.parse(app.state.player) : app.state.player)
const SONGS = { 'music/02 Second.mp3': 'x', 'music/01 First.mp3': 'x', 'music/10 Tenth.flac': 'x', 'music/cover.jpg': 'x' }
const playing = (key: string, o?: any) => ({ id: 3, state: o && o.paused ? 'paused' : 'playing', time: 12, duration: 200, audible: true, meta: { bitrate: 256, rate: 48000, channels: 2 } })
const SOUND = { media: 'speaker' }

// Every text in a drawn tree, joined (function components run as JSX is made).
function textOf(node: any): string {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  if (typeof node.type === 'function') return textOf(node.type(node.props || {}))
  return textOf(node.props?.children)
}

// ------------------------------------------------------------ the skin

describe('a classic skin', () => {
  it('reads the members of a ZIP from its central directory', () => {
    const end = findEnd(SKIN.bytes.subarray(SKIN.bytes.length - 22))
    expect(end && end.count).toBe(10)
    const cd = SKIN.bytes.subarray(end!.offset, end!.offset + end!.size)
    expect(readDirectory(cd)[0]).toBe('MySkin/Main.bmp')
    assets({ 'skins/My.wsz': SKIN.bytes })
    expect(zipMembers('skins/My.wsz')!.length).toBe(10)
    expect(zipMembers('skins/missing.wsz')).toBe(null)
  })

  it('finds each sheet by name in any case and folder, nums_ex over numbers, the volume as the balance', () => {
    const { files, texts, numsEx } = sheetFiles(SKIN.entries.map(([n]) => n))
    expect(files.main).toBe('MySkin/Main.bmp')
    expect(files.cbuttons).toBe('MySkin/CBUTTONS.BMP')
    expect(files.text).toBe('MySkin/text.png')
    expect(numsEx).toBe(true)
    expect(files.numbers).toBe('MySkin/nums_ex.bmp')
    expect(files.balance).toBe('MySkin/volume.bmp')
    expect(texts.viscolor).toBe('MySkin/viscolor.txt')
    expect(isClassicSkin(SKIN.entries.map(([n]) => n))).toBe(true)
    expect(isClassicSkin(NOT_A_SKIN.entries.map(([n]) => n))).toBe(false)
  })

  it('reads a sheet size from a BMP or PNG header, top-down BMPs too', () => {
    expect(imageSize(bmp(275, 116))).toEqual([275, 116])
    expect(imageSize(bmp(68, -433))).toEqual([68, 433])
    expect(imageSize(PNG_HEAD)).toEqual([155, 18])
    expect(imageSize(bytesOf('not an image at all, really not'))).toBe(null)
  })

  it('reads viscolor.txt with its comments, and keeps its own colors for lines it lacks', () => {
    const vis = parseViscolor(VISCOLOR)
    expect(vis.length).toBe(24)
    expect(vis[0]).toBe('#000000')
    expect(vis[1]).toBe('#182129')
    expect(parseViscolor('255,0,0')[1]).toBe(DARK.vis[1])
  })

  it('reads pledit.txt and region.txt', () => {
    const pl = parsePledit(PLEDIT, { ...DARK.pl, font: '' })
    expect(pl).toMatchObject({ normal: '#00ff00', current: '#ffffff', normalbg: '#000000', selectedbg: '#0000c6' })
    const region = parseRegion(REGION)
    expect(region.main.length).toBe(1)
    expect(region.main[0]).toEqual([0, 0, 275, 0, 275, 116, 0, 116])
    expect(region.eq.length).toBe(2)
  })

  it('reads a whole skin from the assets', () => {
    assets({ 'skins/My Skin.wsz': SKIN.bytes }, { 'skins/My Skin.wsz': SKIN.entries })
    const skin = readSkin('skins/My Skin.wsz', DARK)
    expect(skin.error).toBe(undefined)
    expect(skin.name).toBe('My Skin')
    expect(skin.numsEx).toBe(true)
    expect(skin.pl.normal).toBe('#00ff00')
    expect(skin.vis[2]).toBe('#00c800')
    expect(Object.keys(skin.regions)).toContain('main')
  })

  it('says what is wrong with a file that is not a skin', () => {
    assets({ 'skins/a.wsz': 'just some text, no zip in here at all', 'skins/b.wsz': NOT_A_SKIN.bytes }, { 'skins/b.wsz': NOT_A_SKIN.entries })
    expect(readSkin('skins/a.wsz', DARK).error).toContain('not a ZIP')
    expect(readSkin('skins/b.wsz', DARK).error).toContain('no main.bmp')
  })

  it('wears its own look when the skin cannot be read, and says why', () => {
    assets({ 'skins/broken.wsz': 'nope', ...SONGS })
    const calls = stage()
    const app = makeApp({ state: { skin: 'skins/broken.wsz' } })
    get(app, makeContext())
    expect(playerIn(app).error).toContain('Not a skin')
    // Mixtape's own sheets only: no sheet of the file decoded.
    expect(calls.loads).toBe(0)
  })

  it('draws each sheet of a skin into the atlas at its own size, pixel for pixel', () => {
    assets({ 'skins/My.wsz': SKIN.bytes, ...SONGS }, { 'skins/My.wsz': SKIN.entries })
    const calls = stage()
    get(makeApp({ state: { skin: 'skins/My.wsz' } }), makeContext())
    const main = calls.place.find((o) => o.box && o.box[0] === 136 && o.box[1] === 315)
    expect(main).toMatchObject({ part: [0, 0, 275, 116], box: [136, 315, 275, 116], autoFit: false })
    // The desk goes onto the panel enlarged with sharp pixels.
    expect(calls.place[calls.place.length - 1].pixelated).toBe(true)
  })
})

// ------------------------------------------------------------ the windows

const ask = (pw: number, ph: number, more: any = {}) => ({ pw, ph, scale: 1, eq: true, pl: true, second: 'pl' as const, one: 'main' as const, windows: 'auto', ...more })

describe('where the windows go', () => {
  it('shows the main window and the playlist twice their size on an 800 x 480 panel', () => {
    const l = chooseLayout(ask(800, 480))
    expect(l.mode).toBe('pair')
    expect(l.zoom).toBe(2)
    expect(l.wins.map((w) => w.win)).toEqual(['main', 'pl'])
    expect(l.box[0]).toBe((800 - 275 * 2) / 2)
  })

  it('stacks all three windows three times their size on a 1600 x 1200 panel', () => {
    const l = chooseLayout(ask(1600, 1200))
    expect(l.mode).toBe('all')
    expect(l.zoom).toBe(3)
    expect(l.wins.map((w) => w.win)).toEqual(['main', 'eq', 'pl'])
    expect(l.wins[1].y).toBe(116)
  })

  it('takes whole numbers where two or more fit, and the exact fit below that', () => {
    expect(chooseLayout(ask(480, 800)).zoom).toBe(1.74)
    expect(chooseLayout(ask(1100, 600, { eq: false, pl: false })).zoom).toBe(4)
  })

  it('shows one window at a time on a small panel, and the one asked for', () => {
    const l = chooseLayout(ask(400, 300))
    expect(l.mode).toBe('one')
    expect(l.wins.map((w) => w.win)).toEqual(['main'])
    expect(chooseLayout(ask(400, 300, { one: 'eq' })).wins.map((w) => w.win)).toEqual(['eq'])
  })

  it('keeps the window inside a round panel', () => {
    const l = chooseLayout(ask(466, 466, { round: true }))
    const r = 233
    for (const [x, y] of [[l.box[0], l.box[1]], [l.box[0] + l.box[2], l.box[1] + l.box[3]]]) {
      expect(Math.hypot(x - r, y - r)).toBeLessThan(r + 0.5)
    }
  })

  it('follows the Windows setting', () => {
    expect(chooseLayout(ask(1600, 1200, { windows: 'one' })).wins.length).toBe(1)
    expect(chooseLayout(ask(400, 300, { windows: 'all' })).wins.length).toBe(3)
  })

  it('grows a playlist shown alone in the format steps of 25 x 29', () => {
    const pl = chooseLayout(ask(400, 300, { one: 'pl' })).wins[0]
    expect((pl.w - 275) % 25).toBe(0)
    expect((pl.h - 116) % 29).toBe(0)
    expect(pl.h).toBeGreaterThan(116)
    expect(plRows(pl)).toBe(Math.floor((pl.h - 20 - 38 - 3) / 13))
  })

  it('finds what a press is on: a button, a band, a row', () => {
    const l = chooseLayout(ask(1600, 1200))
    expect(hitTest(l, MAIN_AT.play[0] + 3, MAIN_AT.play[1] + 3)).toMatchObject({ win: 'main', part: 'play', x: 3, y: 3 })
    expect(hitTest(l, EQ_BAND_X[4] + 6, 116 + EQ_BAND_Y + 10)).toMatchObject({ win: 'eq', part: 'band', index: 4 })
    expect(hitTest(l, 40, 232 + PL_TOP + 3 + PL_ROW * 2 + 4)).toMatchObject({ win: 'pl', part: 'row', index: 2 })
    expect(hitTest(l, -5, 10)).toBe(null)
  })

  it('turns the app pixels into the skin pixels and back', () => {
    const l = chooseLayout(ask(800, 480))
    const [x, y] = toApp(l, 100, 50)
    expect(toDesk(l, x, y)).toEqual([100, 50])
  })
})

// ------------------------------------------------------------ playlists

describe('playlists and folders', () => {
  it('reads an .m3u with its titles and lengths, relative paths, Windows paths and streams', () => {
    const text = '\uFEFF#EXTM3U\r\n#EXTINF:215,Artist - Song\r\n01 song.mp3\r\n..\\other\\b.flac\r\n#EXTINF:-1,Radio\r\nhttps://radio.example/stream\r\n/music/c.ogg\r\n'
    const t = parseM3u(text, 'music/lists/road.m3u')
    expect(t.map((x) => x.src)).toEqual(['music/lists/01 song.mp3', 'music/other/b.flac', 'https://radio.example/stream', 'music/c.ogg'])
    expect(t[0]).toMatchObject({ title: 'Artist - Song', seconds: 215 })
    expect(t[2]).toMatchObject({ title: 'Radio', stream: true })
    expect(t[2].seconds).toBe(undefined)
  })

  it('reads a .pls in its own order', () => {
    const text = '[playlist]\nFile2=b.mp3\nTitle2=Two\nFile1=http://s.example:8000/live\nTitle1=Live\nLength1=-1\nLength2=180\nNumberOfEntries=2\n'
    const t = parsePls(text, 'music/x.pls')
    expect(t.map((x) => x.title)).toEqual(['Live', 'Two'])
    expect(t[0].stream).toBe(true)
    expect(t[1]).toMatchObject({ src: 'music/b.mp3', seconds: 180 })
  })

  it('plays a folder in natural order and leaves out what is not music', () => {
    const got = tracksOf('music', () => Object.keys(SONGS), () => null)
    expect(got.tracks.map((t) => t.title)).toEqual(['01 First', '02 Second', '10 Tenth'])
    expect(tracksOf('music', () => ['music/a.txt'], () => null).error).toContain('No music in music')
    expect(tracksOf('music', () => null, () => null).error).toContain('cannot be read')
  })

  it('plays one file, a stream, or says what is missing', () => {
    expect(tracksOf('music/a.mp3', () => [], () => null).tracks[0].src).toBe('music/a.mp3')
    expect(tracksOf('https://radio.example/live.aac', () => [], () => null).tracks[0]).toMatchObject({ stream: true, title: 'live (radio.example)' })
    expect(tracksOf('music/none.m3u', () => [], () => null).error).toContain('No playlist')
    expect(tracksOf('', () => [], () => null).error).toContain('Nothing to play')
  })

  it('keeps the storage of a folder and of a playlist on every song, and leaves out what this frame does not decode', () => {
    expect(tracksOf('internal:music/Mix.m3u', () => [], () => 'a.mp3\nhttps://radio.example/x').tracks.map((t) => t.src)).toEqual(['internal:music/a.mp3', 'https://radio.example/x'])
    expect(tracksOf('/', () => ['b.wav', 'Jazz/', '._b.wav', 'a.txt'], () => null).tracks).toEqual([{ src: 'b.wav', title: 'b' }])
    expect(tracksOf('x', () => ['x/a.flac', 'x/b.WAV'], () => null, AUDIO_EMBEDDED).tracks.map((t) => t.src)).toEqual(['x/b.WAV'])
    expect(titleOf('internal:a_b.wav')).toBe('a b')
    expect([folderOfKey('a.wav'), folderOfKey('internal:a.wav'), folderOfKey('x/y/a.wav')]).toEqual(['/', 'internal:', 'x/y'])
    expect(placeOf('assets:/music/')).toEqual({ storage: 'assets', path: 'music' })
  })

  it('names a song by its file and a stream by its address', () => {
    expect(titleOf('music/Some_Band - A  Song.mp3')).toBe('Some Band - A Song')
    expect(titleOf('https://ice.example.org/')).toBe('ice.example.org')
    expect(resolve('lists/x.m3u', 'C:\\Music\\a.mp3')).toBe('lists/Music/a.mp3')
  })
})

// ------------------------------------------------------------ the transport

const ORDER = { shuffle: false, repeat: true, seed: 7 }

describe('the transport', () => {
  it('goes round with repeat and stops at the end without', () => {
    expect(nextIndex(2, 3, ORDER)).toBe(0)
    expect(prevIndex(0, 3, ORDER)).toBe(2)
    expect(nextIndex(2, 3, { ...ORDER, repeat: false })).toBe(-1)
    expect(prevIndex(0, 3, { ...ORDER, repeat: false })).toBe(0)
  })

  it('shuffles every song once a round, the same way for the same seed', () => {
    const order = shuffleOrder(9, 42)
    expect([...order].sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8])
    expect(shuffleOrder(9, 42)).toEqual(order)
    let i = order[0]
    const seen = [i]
    for (let k = 0; k < 8; k++) seen.push((i = nextIndex(i, 9, { ...ORDER, shuffle: true, seed: 42 })))
    expect(seen).toEqual(order)
  })

  it('plays, pauses, goes on and stops as the buttons do', () => {
    const p = { ...NEW_PLAYER }
    const a = transport(p, 'play', 3)
    expect(a.state).toBe('playing')
    expect(transport(a, 'pause', 3).state).toBe('paused')
    expect(transport(transport(a, 'pause', 3), 'pause', 3).state).toBe('playing')
    expect(transport(a, 'stop', 3)).toMatchObject({ state: 'stopped', at: 0 })
    expect(transport(p, 'play', 0).state).toBe('stopped')
    expect(transport(a, 'next', 3).index).toBe(1)
  })

  it('asks the frame to play the song, at its volume, balance and a flat equalizer', () => {
    assets(SONGS)
    const calls = stage(playing)
    get(makeApp({ state: { volume: 60, player: { ...NEW_PLAYER, state: 'playing', balance: -50 } }, frame: { sound: SOUND } }), makeContext())
    const [key, o] = calls.audio[0]
    expect(key).toBe('player')
    expect(o).toMatchObject({ src: 'music/01 First.mp3', paused: false, volume: 0.6, balance: -0.5, bars: 19, wave: 0 })
    expect(o.eq).toEqual({ preamp: 0, bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] })
  })

  it('hands the equalizer over in dB when it is on', () => {
    assets(SONGS)
    const calls = stage(playing)
    const bands = [100, 75, 50, 25, 0, 50, 50, 50, 50, 50]
    get(makeApp({ state: { player: { ...NEW_PLAYER, state: 'playing', eqOn: true, preamp: 75, bands } } }), makeContext())
    expect(calls.audio[0][1].eq).toEqual({ preamp: 6, bands: [12, 6, 0, -6, -12, 0, 0, 0, 0, 0] })
  })

  it('goes on to the next song when one ends', () => {
    assets(SONGS)
    const calls = stage((key, o) => (o && o.src === 'music/01 First.mp3' ? { id: 3, state: 'ended', time: 200, duration: 200 } : playing(key, o)))
    const app = makeApp({ state: { player: { ...NEW_PLAYER, state: 'playing' } } })
    get(app, makeContext())
    expect(calls.audio.map(([, o]) => o.src)).toEqual(['music/01 First.mp3', 'music/02 Second.mp3'])
    expect(playerIn(app).index).toBe(1)
  })

  it('stops when the frame page stopped it, and lets the sound go when stopped', () => {
    assets(SONGS)
    stage(() => ({ id: 3, state: 'stopped' }))
    const app = makeApp({ state: { player: { ...NEW_PLAYER, state: 'playing' } } })
    get(app, makeContext())
    expect(playerIn(app).state).toBe('stopped')
    const calls = stage((key, o) => (o ? playing(key, o) : { id: 3, state: 'playing' }))
    get(app, makeContext())
    expect(calls.released).toBe(1)
  })

  it('says where it plays when the frame has no sound, and does not animate', () => {
    assets(SONGS)
    const calls = stage(() => ({ id: 0, state: 'error', error: 'No sound here' }))
    const app = makeApp({ state: { player: { ...NEW_PLAYER, state: 'playing' } }, frame: { width: 800, height: 900 } })
    const ctx = makeContext({ imageWidth: 800, imageHeight: 900 })
    get(app, ctx)
    expect(calls.text.join(' ')).toContain('plays on a frame with a speaker')
    expect(app.nextSleep).toBe(3600)
  })

  it('draws often while the spectrum moves, and asks for no spectrum on e-paper', () => {
    assets(SONGS)
    stage(playing)
    const app = makeApp({ state: { player: { ...NEW_PLAYER, state: 'playing' } }, frame: { sound: SOUND } })
    get(app, makeContext())
    expect(app.nextSleep).toBe(1 / 30)
    const board = makeApp({ state: { player: { ...NEW_PLAYER, state: 'playing' } }, frame: { sound: SOUND, embedded: true } })
    get(board, makeContext())
    expect(board.nextSleep).toBe(0.2)
    const calls = stage(playing)
    const paper = makeApp({ state: { player: { ...NEW_PLAYER, state: 'playing' } }, frame: { fast: false, paper: true, sound: SOUND } })
    get(paper, makeContext())
    expect(calls.audio[0][1]).toMatchObject({ bars: 0, wave: 0 })
    expect(paper.nextSleep).toBeGreaterThan(10)
  })
})

// ------------------------------------------------------------ the controls

describe('the controls', () => {
  it('does the settings do-once command once and empties the field', () => {
    assets(SONGS)
    stage(playing)
    const app = makeApp({ state: { command: 'next', player: { ...NEW_PLAYER, state: 'playing' } } })
    get(app, makeContext())
    expect(app.state.command).toBe('')
    expect(playerIn(app).index).toBe(1)
  })

  it('takes the frame keys: next and previous change the song, the action key plays and pauses', () => {
    assets(SONGS)
    stage(playing)
    const app = makeApp({ state: { player: { ...NEW_PLAYER, state: 'playing' } } })
    get(app, makeContext())
    expect(onEvent(app, makeContext({ event: 'button', payload: { role: 'next', label: 'RIGHT', action: 'press' } }))).toBe(true)
    get(app, makeContext())
    expect(playerIn(app).index).toBe(1)
    onEvent(app, makeContext({ event: 'button', payload: { role: 'primary', label: 'OK', action: 'press' } }))
    get(app, makeContext())
    expect(playerIn(app).state).toBe('paused')
  })

  it('turns the volume with a knob while the main window has the focus', () => {
    assets(SONGS)
    stage(playing)
    const app = makeApp({ state: { volume: 50, player: { ...NEW_PLAYER, state: 'playing' } } })
    get(app, makeContext())
    onEvent(app, makeContext({ event: 'button', payload: { role: 'next', label: 'KNOB', action: 'press' } }))
    onEvent(app, makeContext({ event: 'button', payload: { role: 'next', label: 'KNOB', action: 'press' } }))
    get(app, makeContext())
    expect(playerIn(app)).toMatchObject({ volume: 58, index: 0 })
  })

  it('knows the keyboard: z x c v b, the arrows and the wheel', () => {
    assets(SONGS)
    stage(playing)
    const app = makeApp({ state: { volume: 50, player: { ...NEW_PLAYER, state: 'stopped' } } })
    get(app, makeContext())
    const key = (k: string) => onEvent(app, makeContext({ event: 'keyDown', payload: { key: k, code: k } }))
    expect(key('x')).toBe(true)
    key('b')
    key('ArrowDown')
    onEvent(app, makeContext({ event: 'wheel', payload: { deltaY: -1 } }))
    get(app, makeContext())
    expect(playerIn(app)).toMatchObject({ state: 'playing', index: 1, volume: 50 })
    expect(key('q')).toBe(false)
  })

  it('reads a slider where it is pressed: volume, balance with its middle, a band', () => {
    expect(sliderValue('volume', 7, 5)).toBe(0)
    expect(sliderValue('volume', 61, 5)).toBe(100)
    expect(sliderValue('balance', 19, 5)).toBe(0)
    expect(sliderValue('balance', 31, 5)).toBe(100)
    expect(sliderValue('band', 7, 5.5)).toBe(100)
    expect(sliderValue('band', 7, 31)).toBe(50)
  })

  it('plays a song tapped in the playlist and drags the volume', () => {
    assets(SONGS)
    stage(playing)
    const app = makeApp({ state: { player: { ...NEW_PLAYER } } })
    const tree: any = get(app, makeContext())
    const l = chooseLayout(ask(800, 480))
    const at = (dx: number, dy: number) => {
      const [x, y] = toApp(l, dx, dy)
      return { localX: x, localY: y, buttons: 1, pointerType: 'touch' }
    }
    // The second row of the playlist, under the main window.
    tree.props.onPointerDown(at(40, 116 + PL_TOP + 3 + PL_ROW + 4))
    tree.props.onPointerUp(at(40, 116 + PL_TOP + 3 + PL_ROW + 4))
    const tree2: any = get(app, makeContext())
    expect(playerIn(app)).toMatchObject({ index: 1, state: 'playing' })
    tree2.props.onPointerDown(at(MAIN_AT.volume[0] + 7, MAIN_AT.volume[1] + 5))
    tree2.props.onPointerMove(at(MAIN_AT.volume[0] + 7 + 27, MAIN_AT.volume[1] + 5))
    tree2.props.onPointerUp(at(MAIN_AT.volume[0] + 7 + 27, MAIN_AT.volume[1] + 5))
    get(app, makeContext())
    expect(playerIn(app).volume).toBe(50)
  })

  it('opens the files with eject and lists folders, playlists and songs', () => {
    assets({ ...SONGS, 'music/Jazz/a.mp3': 'x', 'music/Mix.m3u': 'a.mp3' })
    stage(playing)
    const app = makeApp({ state: { player: { ...NEW_PLAYER } } })
    const tree: any = get(app, makeContext())
    const l = chooseLayout(ask(800, 480))
    const [x, y] = toApp(l, MAIN_AT.eject[0] + 4, MAIN_AT.eject[1] + 4)
    tree.props.onPointerDown({ localX: x, localY: y, buttons: 1 })
    tree.props.onPointerUp({ localX: x, localY: y, buttons: 0 })
    const words = textOf(get(app, makeContext()))
    expect(words).toContain('Jazz')
    expect(words).toContain('Mix.m3u')
    expect(words).toContain('01 First')
    expect(words).not.toContain('cover')
  })

  // A press on the row of the page that says `words`.
  const tap = (node: any, words: string): boolean => {
    if (!node || typeof node !== 'object') return false
    if (Array.isArray(node)) return node.some((n) => tap(n, words))
    if (typeof node.type === 'function') return tap(node.type(node.props || {}), words)
    if (tap(node.props?.children, words)) return true
    if (!node.props?.onClick || !textOf(node).includes(words)) return false
    node.props.onClick()
    return true
  }
  const files = (app: any) => {
    onEvent(app, makeContext({ event: 'keyDown', payload: { key: 'l' } }))
    return get(app, makeContext()) as any
  }

  it('starts at the top where there is no music folder, and plays a song that lies there and any other folder', () => {
    assets({ 'song.wav': 'x', 'Recordings/memo.wav': 'x', 'Recordings/more.mp3': 'x' })
    const calls = stage(playing)
    const app = makeApp({ state: { player: { ...NEW_PLAYER } } })
    let page = files(app)
    expect(textOf(page)).toContain('Recordings')
    expect(textOf(page)).not.toContain('up a folder')
    expect(tap(page, 'song')).toBe(true)
    get(app, makeContext())
    expect(playerIn(app)).toMatchObject({ source: '/', index: 0, state: 'playing' })
    expect(calls.audio.pop()![1].src).toBe('song.wav')
    page = files(app)
    tap(page, 'Recordings')
    page = get(app, makeContext())
    expect(textOf(page)).toContain('memo')
    tap(page, 'Play all')
    get(app, makeContext())
    expect(playerIn(app)).toMatchObject({ source: 'Recordings', state: 'playing' })
    expect(calls.audio.pop()![1].src).toBe('Recordings/memo.wav')
  })

  it('starts at the top where the music folder has nothing in it, and offers Play all only where there is something', () => {
    // A frame lists a folder that is not there as an empty one.
    mock.listAssets((dir: string) => (!dir || dir === '/' ? ['Empty/', 'song.wav'] : []))
    stage(playing)
    const app = makeApp({ state: { player: { ...NEW_PLAYER } } })
    let page = files(app)
    expect(textOf(page)).toContain('song')
    expect(textOf(page)).not.toContain('up a folder')
    tap(page, 'Empty')
    page = get(app, makeContext())
    expect(textOf(page)).toContain('up a folder')
    expect(textOf(page)).not.toContain('Play all')
  })

  it('lists the storages where there are two, and plays from the second', () => {
    mock.listAssets((dir: string, o: any = {}) => (o.storage === 'internal' ? (dir ? null : ['memo.wav']) : dir ? null : ['card.mp3']))
    const calls = stage(playing)
    const app = makeApp({ frame: { sound: SOUND, storages: [{ id: 'assets', name: 'TF card' }, { id: 'internal', name: 'Internal storage' }] }, state: { player: { ...NEW_PLAYER } } })
    let page = files(app)
    expect(textOf(page)).toContain('TF card')
    tap(page, 'Internal storage')
    page = get(app, makeContext())
    expect(textOf(page)).toContain('up a folder')
    tap(page, 'memo')
    get(app, makeContext())
    expect(calls.audio.pop()![1]).toMatchObject({ src: 'memo.wav', storage: 'internal' })
  })
})

describe('a file the Files app hands over', () => {
  it('plays with the rest of its folder, once', () => {
    assets({ ...SONGS, 'Memos/b.wav': 'x', 'Memos/a.wav': 'x' })
    const calls = stage(playing)
    const app = makeApp({ state: { file: 'assets:Memos/b.wav', player: { ...NEW_PLAYER } } })
    get(app, makeContext())
    expect(app.state.file).toBe('')
    expect(playerIn(app)).toMatchObject({ source: 'Memos', index: 1, state: 'playing' })
    expect(calls.audio.pop()![1].src).toBe('Memos/b.wav')
  })

  it('finds a song put in the folder since it was listed', () => {
    const store = assets({ 'Memos/a.wav': 'x' })
    const calls = stage(playing)
    const app = makeApp({ state: { source: 'Memos', player: { ...NEW_PLAYER, source: 'Memos', seen: { source: 'Memos' } } } })
    get(app, makeContext())
    store['Memos/0 new.wav'] = store['Memos/a.wav']
    app.state.file = 'assets:Memos/a.wav'
    get(app, makeContext())
    expect(calls.audio.pop()![1].src).toBe('Memos/a.wav')
    expect(playerIn(app).index).toBe(1)
  })

  it('plays alone what its folder does not list, and says why it cannot', () => {
    assets({ 'Memos/a.wav': 'x', 'Memos/b.flac': 'x' })
    const calls = stage((key, o) => ({ id: 0, state: 'error', error: 'not a sound this frame plays (MP3 or WAV)' }))
    const app = makeApp({ frame: { embedded: true, sound: SOUND }, state: { file: 'assets:Memos/b.flac', player: { ...NEW_PLAYER } } })
    get(app, makeContext({ imageWidth: 480, imageHeight: 800 }))
    expect(calls.audio.pop()![1].src).toBe('Memos/b.flac')
    expect(calls.text.join(' ')).toContain('MP3 or WAV')
  })

  it('takes a playlist, and a file at the top of the internal storage', () => {
    assets({ 'lists/Mix.m3u': '../Jazz/a.mp3' })
    const calls = stage(playing)
    get(makeApp({ state: { file: 'assets:lists/Mix.m3u', player: { ...NEW_PLAYER } } }), makeContext())
    expect(calls.audio.pop()![1].src).toBe('Jazz/a.mp3')
    mock.listAssets(() => ['memo.wav'])
    get(makeApp({ state: { file: 'internal:memo.wav', player: { ...NEW_PLAYER } } }), makeContext())
    expect(calls.audio.pop()![1]).toMatchObject({ src: 'memo.wav', storage: 'internal' })
  })
})

// ------------------------------------------------------------ the equalizer

describe('the equalizer', () => {
  it('turns slider places into dB and back, held to 12 dB', () => {
    expect(toDb(50)).toBe(0)
    expect(toDb(100)).toBe(12)
    expect(toDb(0)).toBe(-12)
    expect(toDb(150)).toBe(12)
    expect(fromDb(6)).toBe(75)
    expect(fromDb(-40)).toBe(0)
  })

  it('has presets of ten bands within 12 dB, Flat in the middle', () => {
    expect(PRESETS.length).toBeGreaterThan(8)
    for (const [name, preamp, bands] of PRESETS) {
      expect(bands.length).toBe(10)
      for (const v of bands.concat([preamp])) expect(v >= -12 && v <= 12).toBe(true)
      expect(presetValues(name)).toEqual({ preamp: fromDb(preamp), bands: bands.map(fromDb) })
    }
    expect(presetValues('Flat')!.bands.every((v) => v === 50)).toBe(true)
    expect(presetValues('No such preset')).toBe(null)
  })

  it('draws the curve through the bands, flat as a line', () => {
    const flat = curve([50, 50, 50, 50, 50, 50, 50, 50, 50, 50], 113, 19)
    expect(flat.length).toBe(113)
    expect(new Set(flat).size).toBe(1)
    const up = curve([100, 100, 100, 100, 100, 100, 100, 100, 100, 100], 113, 19)
    expect(up[0]).toBeLessThan(flat[0])
  })

  it('sets a preset from the settings and keeps what is set on the frame until the field changes', () => {
    const s = settingsOf(makeApp({ state: { equalizer: 'Rock' } }))
    const p = applySettings({ ...NEW_PLAYER }, s)
    expect(p.eqOn).toBe(true)
    expect(p.bands).toEqual(presetValues('Rock')!.bands)
    const moved = { ...p, bands: p.bands.map(() => 60) }
    expect(applySettings(moved, s).bands[0]).toBe(60)
    expect(applySettings(moved, { ...s, equalizer: 'Jazz' }).bands).toEqual(presetValues('Jazz')!.bands)
  })

  it('keeps a song its own equalizer with Auto on', () => {
    assets(SONGS)
    stage(playing)
    const own = { preamp: 60, bands: [90, 80, 70, 60, 50, 50, 50, 50, 50, 50] }
    const app = makeApp({ state: { player: { ...NEW_PLAYER, state: 'playing', eqAuto: true, eqByTrack: { 'music/02 Second.mp3': own } } } })
    get(app, makeContext())
    onEvent(app, makeContext({ event: 'keyDown', payload: { key: 'b', code: 'KeyB' } }))
    get(app, makeContext())
    expect(playerIn(app)).toMatchObject({ index: 1, preamp: 60, bands: own.bands })
  })
})

// ------------------------------------------------------------ the time

describe('the time', () => {
  it('writes a length as m:ss, h:mm:ss past an hour', () => {
    expect(clock(0)).toBe('0:00')
    expect(clock(83.9)).toBe('1:23')
    expect(clock(3725)).toBe('1:02:05')
    expect(clock(null)).toBe('')
  })

  it('shows the time gone, or the time left with a minus, and hours past 99 minutes', () => {
    expect(timeDigits(83, 300, false)).toEqual({ minus: false, digits: [0, 1, 2, 3] })
    expect(timeDigits(83, 300, true)).toEqual({ minus: true, digits: [0, 3, 3, 7] })
    expect(timeDigits(83, null, true).minus).toBe(false)
    expect(timeDigits(7325, null, false).digits).toEqual([0, 2, 0, 2])
  })
})

// ------------------------------------------------------------ the Skin Museum

// Recorded from api.webamp.org on 2026-12-19 (a part of each answer; the
// third skin is one of them marked as the museum marks a skin not for work).
const POPULAR = {
  data: {
    skins: {
      count: 105852,
      nodes: [
        { museum_url: 'https://skins.webamp.org/skin/03a967351bc69b83a3c063782997d434', screenshot_url: 'https://r2.webampskins.org/screenshots/03a967351bc69b83a3c063782997d434.png', md5: '03a967351bc69b83a3c063782997d434', download_url: 'https://r2.webampskins.org/skins/03a967351bc69b83a3c063782997d434.wsz', filename: 'Microchip_2.wsz', nsfw: false },
        { museum_url: 'https://skins.webamp.org/skin/eda35a53d88257c88c0dbf7ca9c4a98d', screenshot_url: 'https://r2.webampskins.org/screenshots/eda35a53d88257c88c0dbf7ca9c4a98d.png', md5: 'eda35a53d88257c88c0dbf7ca9c4a98d', download_url: 'https://r2.webampskins.org/skins/eda35a53d88257c88c0dbf7ca9c4a98d.wsz', filename: 'SoundLair_v1_21.wsz', nsfw: false },
        { museum_url: 'https://skins.webamp.org/skin/4b874c85014b42cf3d67cfab35e20109', screenshot_url: 'https://r2.webampskins.org/screenshots/4b874c85014b42cf3d67cfab35e20109.png', md5: '4b874c85014b42cf3d67cfab35e20109', download_url: 'https://r2.webampskins.org/skins/4b874c85014b42cf3d67cfab35e20109.wsz', filename: 'marked.wsz', nsfw: true },
      ],
    },
  },
}
const SEARCH = {
  data: {
    search_classic_skins: [
      { screenshot_url: 'https://r2.webampskins.org/screenshots/1f8214678f97b888dfab7c251c943225.png', md5: '1f8214678f97b888dfab7c251c943225', download_url: 'https://r2.webampskins.org/skins/1f8214678f97b888dfab7c251c943225.wsz', filename: 'zelda_theme_by_shermanfirst.zip', nsfw: false },
    ],
  },
}

// base64, both ways, for the downloads the test serves.
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
function toB64(b: Uint8Array) {
  let s = ''
  for (let i = 0; i < b.length; i += 3) {
    const n = (b[i] << 16) | ((b[i + 1] || 0) << 8) | (b[i + 2] || 0)
    s += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + (i + 1 < b.length ? B64[(n >> 6) & 63] : '=') + (i + 2 < b.length ? B64[n & 63] : '=')
  }
  return s
}
function fromB64(s: string) {
  const clean = s.replace(/=+$/, '')
  const out: number[] = []
  for (let i = 0; i < clean.length; i += 4) {
    const n = (B64.indexOf(clean[i]) << 18) | (B64.indexOf(clean[i + 1]) << 12) | ((B64.indexOf(clean[i + 2] || 'A') & 63) << 6) | (B64.indexOf(clean[i + 3] || 'A') & 63)
    out.push((n >> 16) & 255)
    if (i + 2 < clean.length) out.push((n >> 8) & 255)
    if (i + 3 < clean.length) out.push(n & 255)
  }
  return Uint8Array.from(out)
}

// The frame's assets as the writes land in them, and a server that answers
// ranges (or `status` for every request when there is no file).
function downloads(file: Uint8Array | null, status = 206, api: (url: string, o: any) => any = () => null) {
  const store: Record<string, Uint8Array> = {}
  const http = mock.httpRequest((url: string, o: any = {}) => {
    const answer = api(url, o)
    if (answer) return answer
    if (!file) return { status, body: 'gone', headers: {} }
    const m = /bytes=(\d+)-(\d+)/.exec((o.headers && o.headers.Range) || '')
    const a = m ? Number(m[1]) : 0
    const b = m ? Math.min(Number(m[2]), file.length - 1) : file.length - 1
    if (a >= file.length) return { status: 416, bodyBase64: '', headers: {} }
    return { status: 206, bodyBase64: toB64(file.subarray(a, b + 1)), headers: { 'content-range': `bytes ${a}-${b}/${file.length}` } }
  })
  mock.makeAssetFolder(() => true)
  mock.writeAsset((path: string, b64: string) => {
    store[path] = fromB64(b64)
    return true
  })
  mock.appendAsset((path: string, b64: string) => {
    store[path] = join([store[path], fromB64(b64)])
    return true
  })
  mock.deleteAsset((path: string) => {
    delete store[path]
    return true
  })
  mock.assetExists((path: string) => !!store[path])
  mock.assetSize((path: string) => (store[path] ? store[path].length : -1))
  mock.readAsset((path: string, o: any = {}) => {
    const b = store[path]
    if (!b) return null
    const from = o.offset || 0
    return b.subarray(from, o.length ? from + o.length : b.length)
  })
  return { store, http }
}

const popular = () => readPage('popular', { status: 200, body: JSON.stringify(POPULAR) }).skins

describe('the Winamp Skin Museum', () => {
  it('reads a page of skins with their names, screenshots and pages, leaving out what it marks NSFW', () => {
    const page = readPage('popular', { status: 200, body: JSON.stringify(POPULAR) })
    expect(page.count).toBe(105852)
    expect(page.skins.length).toBe(2)
    expect(page.skins[0]).toMatchObject({
      md5: '03a967351bc69b83a3c063782997d434',
      name: 'Microchip 2',
      shot: 'https://r2.webampskins.org/screenshots/03a967351bc69b83a3c063782997d434.png',
      page: 'https://skins.webamp.org/skin/03a967351bc69b83a3c063782997d434',
    })
  })

  it('reads a search', () => {
    const page = readPage('search', { status: 200, body: JSON.stringify(SEARCH) })
    expect(page.skins.map((s) => s.name)).toEqual(['zelda theme by shermanfirst'])
  })

  it('asks the museum in its own words: popular, random, a search, one skin', () => {
    expect(museumQuery('popular', { first: 24 }).query).toContain('sort:MUSEUM')
    expect(museumQuery('random', {}).query).toContain('filter:APPROVED')
    const search = museumQuery('search', { query: 'zelda', first: 6, offset: 12 })
    expect(search.query).toContain('nsfw:false')
    expect(search.variables).toEqual({ q: 'zelda', first: 6, offset: 12 })
    expect(museumQuery('skin', { md5: 'ABC' }).variables).toEqual({ md5: 'abc' })
    expect(museumQuery('popular', { first: 500 }).variables.first).toBe(48)
  })

  it('says kindly what went wrong', () => {
    expect(readPage('popular', null).error).toContain('did not answer')
    expect(readPage('popular', { status: 503, body: '' }).error).toContain('503')
    expect(readPage('popular', { status: 200, body: '<html>' }).error).toContain('not JSON')
    expect(readPage('popular', { status: 200, body: JSON.stringify({ errors: [{ message: 'Bad query' }] }) }).error).toContain('Bad query')
    expect(readPage('skin', { status: 200, body: JSON.stringify({ data: { fetch_skin_by_md5: null } }) }).error).toContain('no classic skin')
  })

  it('keeps only classic skins, with https files', () => {
    expect(skinOf({ md5: '03a967351bc69b83a3c063782997d434', filename: 'a.wsz', __typename: 'ModernSkin' })).toBe(null)
    expect(skinOf({ md5: 'nope' })).toBe(null)
    const s = skinOf({ md5: '03A967351BC69B83A3C063782997D434', filename: 'a.wsz', download_url: 'http://insecure.example/a.wsz' })
    expect(s!.wsz).toBe('https://r2.webampskins.org/skins/03a967351bc69b83a3c063782997d434.wsz')
  })

  it('takes a museum link, a file address or an md5', () => {
    expect(md5From('https://skins.webamp.org/skin/03a967351bc69b83a3c063782997d434/Microchip_2.wsz/')).toBe('03a967351bc69b83a3c063782997d434')
    expect(md5From('https://r2.webampskins.org/skins/EDA35A53D88257C88C0DBF7CA9C4A98D.wsz')).toBe('eda35a53d88257c88c0dbf7ca9c4a98d')
    expect(md5From(' 03a967351bc69b83a3c063782997d434 ')).toBe('03a967351bc69b83a3c063782997d434')
    expect(md5From('https://example.org/skin')).toBe('')
  })

  it('downloads a skin in pieces into the skins folder and checks it is one', () => {
    const big = zip([['main.bmp', join([bmp(275, 116), new Uint8Array(300000)])], ['cbuttons.bmp', bmp(136, 36)]])
    const { store, http } = downloads(big.bytes)
    const skin = popular()[0]
    expect(downloadSkin(skin)).toEqual({ path: 'skins/Microchip 2.wsz' })
    expect(store['skins/Microchip 2.wsz'].length).toBe(big.bytes.length)
    expect(http.calls.length).toBe(2)
    expect(http.calls[0][0]).toBe(skin.wsz)
  })

  it('keeps nothing of a download that failed', () => {
    const { store } = downloads(null, 404)
    expect(downloadSkin(popular()[0]).error).toContain('404')
    expect(Object.keys(store)).toEqual([])
  })

  it('deletes a download that is not a classic skin', () => {
    const { store } = downloads(NOT_A_SKIN.bytes)
    expect(downloadSkin(popular()[1]).error).toContain('Not a classic skin')
    expect(Object.keys(store)).toEqual([])
  })

  it('downloads the skin a settings link names once, wears it and empties the field', () => {
    const small = zip([['main.bmp', bmp(275, 116)]])
    const one = { status: 200, body: JSON.stringify({ data: { fetch_skin_by_md5: { __typename: 'ClassicSkin', ...POPULAR.data.skins.nodes[1] } } }) }
    const { store } = downloads(small.bytes, 206, (url) => (url.includes('api.webamp.org') ? one : null))
    stage()
    mock.listAssets(() => [])
    const app = makeApp({ state: { skinLink: 'https://skins.webamp.org/skin/eda35a53d88257c88c0dbf7ca9c4a98d' } })
    get(app, makeContext())
    expect(app.state.skinLink).toBe('')
    expect(playerIn(app).skin).toBe('skins/SoundLair v1 21.wsz')
    expect(Object.keys(store)).toEqual(['skins/SoundLair v1 21.wsz'])
  })
})
