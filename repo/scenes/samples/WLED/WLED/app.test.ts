import { asSet, findByName, get, onEvent, stepped, stopsOf } from './app'
import { lightFrom, pageOf, presetsFrom, usesOf } from './wled'
import { levelAt } from './ui'

// The answers are shaped as WLED's JSON API gives them (kno.wled.ge, "JSON
// API", and wled00/json.cpp of WLED 0.14.4 and main): /json/si, /json/eff,
// /json/pal, /json/fxdata, /json/palx, /json/live, /presets.json and a POST
// to /json/state with "v": true.
const T0 = Date.UTC(2026, 11, 19, 18, 0, 0)
function when<T>(ms: number, run: () => T): T {
  const real = Date.now
  Date.now = () => ms
  try {
    return run()
  } finally {
    Date.now = real
  }
}

// The words of a drawn tree, components called the way the runtime calls them.
function words(tree: any): string {
  const out: string[] = []
  const stack = [tree]
  while (stack.length) {
    const node = stack.pop()
    if (node === null || node === undefined || typeof node === 'boolean') continue
    if (typeof node === 'string' || typeof node === 'number') out.push(String(node))
    else if (Array.isArray(node)) for (let i = node.length - 1; i >= 0; i--) stack.push(node[i])
    else if (typeof node.type === 'function') stack.push(node.type(node.props || {}))
    else if (node.props) stack.push(node.props.children)
  }
  return out.join(' ')
}

const EFFECTS = Array.from({ length: 60 }, (_, i) => `Effect ${i}`)
Object.assign(EFFECTS, { 0: 'Solid', 2: 'Breathe', 9: 'Rainbow', 38: 'Aurora', 50: 'RSVD', 53: 'Black Hole' })
const FXDATA = EFFECTS.map(() => '')
Object.assign(FXDATA, { 0: '', 2: '!;!,!;!;01', 9: '!,Size;;!', 38: '!,!;1,2,3;!;;sx=24,pal=50', 53: '!,!;;;2', 56: '!,!;!;!;1v;pal=35' })
const PALETTES = ['Default', '* Random Cycle', '* Color 1', '* Colors 1&2', '* Color Gradient', '* Colors Only', 'Party', 'Cloud', 'Lava', 'Ocean', 'Forest', 'Rainbow']
const PRESETS = JSON.stringify({
  '0': {},
  '1': { n: 'Warm white', on: true, bri: 140, seg: [{ id: 0, fx: 0, col: [[255, 170, 90], [0, 0, 0], [0, 0, 0]] }] },
  '2': { n: 'Aurora', on: true, bri: 178, seg: [{ id: 0, fx: 38, pal: 50, n: 'a "quoted" {name}' }] },
  '3': { n: 'Fire', ql: 'F', on: true, seg: [{ id: 0, fx: 66 }] },
  '9': { n: 'Evening rotation', playlist: { ps: [2, 3], dur: [300, 300], transition: [7, 7], repeat: 0, end: 1 } },
})

const baseState = () => ({
  on: true, bri: 191, transition: 7, ps: 2, pl: -1, nl: { on: false, dur: 60, mode: 1, tbri: 0, rem: -1 }, mainseg: 0,
  seg: [{ id: 0, start: 0, stop: 60, len: 60, on: true, bri: 255, col: [[255, 120, 40], [10, 0, 60], [0, 160, 255]], fx: 38, sx: 24, ix: 160, pal: 9, sel: true }],
})
const baseInfo = (name: string, extra: any = {}) => ({
  ver: '0.14.4', vid: 2405180, name, arch: 'esp32', mac: 'a1b2c3d4e5f6', live: false, lm: '', fxcount: EFFECTS.length, palcount: PALETTES.length,
  cpalcount: 0, fs: { u: 24, t: 983, pmt: 1765000000 }, leds: { count: 60, pwr: 840, fps: 42, maxpwr: 2000 }, ...extra,
})

type Box = { name: string; state: any; info: any; live?: boolean; old?: boolean; down?: string }
// Controllers by host, answering as WLED does; anything else a 501.
function wled(boxes: Record<string, Partial<Box>>) {
  const all: Record<string, Box> = {}
  for (const host of Object.keys(boxes)) {
    const box = boxes[host]
    all[host] = { name: box.name || 'Living room shelf', state: box.state || baseState(), info: box.info || baseInfo(box.name || 'Living room shelf'), ...box } as Box
  }
  return mock.httpRequest((url: string, options: any) => {
    const m = /^http:\/\/([^/]+)(\/[^?]*)(\?.*)?$/.exec(url)
    const box = m && all[m[1]]
    if (!box) return { status: 0, headers: {}, body: '', error: 'HTTP request failed: http://' + (m ? m[1] : url) }
    if (box.down) return { status: 0, headers: {}, body: '', error: box.down }
    const path = m[2]
    const method = options?.method || 'GET'
    if (method === 'POST' && path === '/json/state') {
      const change = JSON.parse(options.body)
      const state = box.state
      if (change.on === 't') state.on = !state.on
      else if (typeof change.on === 'boolean') state.on = change.on
      if (change.bri) state.bri = change.bri
      if (change.ps) state.ps = change.ps
      if (change.seg) Object.assign(state.seg[0], change.seg)
      return change.v ? mock.json(state) : mock.json({ success: true })
    }
    if (path === '/json/si' && !box.old) return mock.json({ state: box.state, info: box.info })
    if (path === '/json' && box.old) return mock.json({ state: box.state, info: box.info, effects: EFFECTS, palettes: PALETTES })
    if (path === '/json/eff') return mock.json(EFFECTS)
    if (path === '/json/pal') return mock.json(PALETTES)
    if (path === '/json/fxdata' && !box.old) return mock.json(FXDATA)
    if (path === '/json/palx' && !box.old) {
      const page = Number((m[3] || '').replace(/\D/g, '')) || 0
      const p: Record<string, any> = {}
      for (let id = page * 8; id < Math.min(PALETTES.length, page * 8 + 8); id++) p[id] = id === 2 ? ['c1'] : [[0, id * 20, 0, 0], [255, 0, 0, id * 20]]
      return mock.json({ m: 1, p })
    }
    if (path === '/json/palx' && box.old) return mock.json(PALETTES)
    if (path === '/json/live' && box.live) return mock.json({ leds: Array.from({ length: 60 }, (_, i) => (i % 2 ? '00FF20' : '000000')), n: 1 })
    if (path === '/presets.json') return mock.response(200, PRESETS)
    return mock.json({ error: 4 }, 501)
  })
}
const HOST = '10.0.0.5'
const calls = (http: any) => http.calls.map(([url, o]: any) => `${o?.method || 'GET'} ${url.replace(/^http:\/\/[^/]+/, '')}`)
const posts = (http: any) => http.calls.filter(([, o]: any) => o?.method === 'POST').map(([, o]: any) => JSON.parse(o.body))
const button = (role: string) => makeContext({ event: 'button', payload: { pin: 0, label: 'KEY', role, action: 'press' } })
const render = (app: any, ms: number) => when(ms, () => get(app, makeContext()))

describe('setting up', () => {
  it('shows how to connect a controller, and asks nothing of the network', () => {
    const http = wled({})
    const app = makeApp({ state: { address: '' } })
    const tree = render(app, T0)
    expect(http.calls.length).toBe(0)
    expect(words(tree)).toContain('Connect your WLED lights')
    expect(words(tree)).toContain('Local network access')
  })
})

describe('one controller', () => {
  it('reads the state, the names once, the palette shown and the LEDs, and asks again for the LEDs soon', () => {
    const http = wled({ [HOST]: { live: true } })
    const app = makeApp({ state: { address: HOST } })
    const tree = render(app, T0)
    expect(calls(http)).toEqual(['GET /json/si', 'GET /json/eff', 'GET /json/pal', 'GET /json/fxdata', 'GET /json/palx?page=1', 'GET /json/live', 'GET /presets.json'])
    const text = words(tree)
    for (const word of ['Living room shelf', 'Aurora', 'Ocean', '75%', 'Live', 'Speed']) expect(text).toContain(word)
    expect(app.nextSleep).toBe(2)
    expect(Object.keys(app.state.catalogs)).toEqual(['2405180/60/12'])
    // Two seconds on: only the LEDs again; the state after ten.
    http.calls.length = 0
    render(app, T0 + 2100)
    expect(calls(http)).toEqual(['GET /json/live'])
    http.calls.length = 0
    render(app, T0 + 12000)
    expect(calls(http)).toEqual(['GET /json/si', 'GET /json/live'])
  })

  it('draws the strip as set where the controller does not share its LEDs, and asks for them again only after a day', () => {
    const http = wled({ [HOST]: {} })
    const app = makeApp({ state: { address: HOST } })
    const tree = render(app, T0)
    expect(words(tree)).toContain('As set')
    expect(app.nextSleep).toBe(null)
    http.calls.length = 0
    render(app, T0 + 20000)
    expect(calls(http)).not.toContain('GET /json/live')
    expect(app.state.lights[HOST].noLive).toBe(T0)
    http.calls.length = 0
    render(app, T0 + 25 * 3600 * 1000)
    expect(calls(http)).toContain('GET /json/live')
  })

  it('on e-paper reads everything at each refresh and sleeps the scene interval', () => {
    const http = wled({ [HOST]: { live: true } })
    const app = makeApp({ state: { address: HOST }, frame: { fast: false, paper: true } })
    render(app, T0)
    expect(app.nextSleep).toBe(null)
    http.calls.length = 0
    render(app, T0 + 300 * 1000)
    expect(calls(http)).toEqual(['GET /json/si', 'GET /json/live'])
  })

  it('reads a WLED older than /json/si and /json/fxdata through /json, and says its palettes have no colors', () => {
    const http = wled({ [HOST]: { old: true, info: baseInfo('Porch', { ver: '0.13.3', vid: 2208222 }) } })
    const app = makeApp({ state: { address: HOST } })
    const tree = render(app, T0)
    expect(calls(http).slice(0, 2)).toEqual(['GET /json/si', 'GET /json'])
    expect(calls(http)).not.toContain('GET /json/eff')
    expect(words(tree)).toContain('Porch')
    expect(words(tree)).toContain('Aurora')
    expect(app.state.lights[HOST].noSi).toBe(true)
    const list = makeApp({ state: { address: HOST, view: 'palettes', catalogs: app.state.catalogs, lights: app.state.lights } })
    const palettes = render(list, T0 + 1000)
    expect(words(palettes)).toContain('does not send its palettes')
    expect(words(palettes)).toContain('Forest')
  })
})

describe('the knob and the keys', () => {
  it('gathers presses on a screen and sends the brightness once they stop', () => {
    const http = wled({ [HOST]: {} })
    const app = makeApp({ state: { address: HOST } })
    render(app, T0)
    http.calls.length = 0
    expect(when(T0 + 100, () => onEvent(app, button('next')))).toBe(true)
    expect(when(T0 + 150, () => onEvent(app, button('next')))).toBe(true)
    const tree = render(app, T0 + 200)
    expect(posts(http)).toEqual([])
    expect(words(tree)).toContain('90%')
    expect(app.nextSleep).toBeLessThan(0.4)
    render(app, T0 + 600)
    expect(posts(http)).toEqual([{ on: true, bri: 229, v: true }])
  })

  it('sends at once on e-paper, and turns the lights off below the lowest step', () => {
    const state = { ...baseState(), bri: 26 }
    const http = wled({ [HOST]: { state } })
    const app = makeApp({ state: { address: HOST }, frame: { fast: false } })
    render(app, T0)
    when(T0 + 100, () => onEvent(app, button('prev')))
    const tree = render(app, T0 + 120)
    expect(posts(http)).toEqual([{ on: false, v: true }])
    expect(words(tree)).toContain('Off')
  })

  it('switches the lights on and off with the Action key', () => {
    const http = wled({ [HOST]: {} })
    const app = makeApp({ state: { address: HOST } })
    render(app, T0)
    when(T0 + 100, () => onEvent(app, button('primary')))
    const tree = render(app, T0 + 120)
    expect(posts(http)).toEqual([{ on: 't', v: true }])
    expect(words(tree)).toContain('Off')
  })

  it('leaves the keys to the buttons on the screen when the knob setting is off', () => {
    wled({ [HOST]: {} })
    const app = makeApp({ state: { address: HOST, knob: false } })
    render(app, T0)
    expect(onEvent(app, button('next'))).toBe(false)
    expect(onEvent(app, button('primary'))).toBe(false)
  })

  it('walks a grid of effects with the keys, a page at a time, and plays the one picked', () => {
    const http = wled({ [HOST]: {} })
    const app = makeApp({ state: { address: HOST, view: 'effects' } })
    const tree = render(app, T0)
    expect(words(tree)).toContain('Aurora')
    expect(words(tree)).not.toContain('Black Hole')
    expect(words(tree)).not.toContain('RSVD')
    // The first press rings the effect playing, the next moves on.
    when(T0 + 100, () => onEvent(app, button('next')))
    when(T0 + 200, () => onEvent(app, button('next')))
    render(app, T0 + 300)
    when(T0 + 400, () => onEvent(app, button('primary')))
    render(app, T0 + 500)
    const sent = posts(http)
    expect(sent.length).toBe(1)
    expect(sent[0].seg.fxdef).toBe(true)
    expect(EFFECTS[sent[0].seg.fx]).toBe('Breathe')
    expect(when(T0 + 600, () => onEvent(app, button('back')))).toBe(true)
    expect(words(render(app, T0 + 700))).toContain('Brightness')
  })
})

describe('the settings, for a frame without input', () => {
  it('does a change once and empties the fields: one request for the lot', () => {
    const http = wled({ [HOST]: {} })
    const app = makeApp({ state: { address: HOST, turn: 'on', brightness: '40', effect: 'rainbow', palette: 'lava', color: '#FF8800' } })
    const tree = render(app, T0)
    expect(posts(http)).toEqual([{ on: true, bri: 102, seg: { col: [[255, 136, 0]], fx: 9, fxdef: true, pal: 8 }, v: true }])
    for (const name of ['turn', 'brightness', 'effect', 'palette', 'color']) expect(app.state[name]).toBe('')
    expect(words(tree)).toContain('Living room shelf: 40%, color #ff8800, effect Rainbow, palette Lava.')
    // Not again at the next render.
    render(app, T0 + 1000)
    expect(posts(http).length).toBe(1)
  })

  it('applies a preset by its name before the rest', () => {
    const http = wled({ [HOST]: {} })
    const app = makeApp({ state: { address: HOST, preset: 'evening', turn: 'off' } })
    render(app, T0)
    expect(posts(http)).toEqual([{ ps: 9, v: true }, { on: false, v: true }])
    expect(app.state.preset).toBe('')
  })

  it('says what it could not find, and still empties the field', () => {
    const http = wled({ [HOST]: {} })
    const app = makeApp({ state: { address: HOST, effect: 'disco', color: 'orange' } })
    const tree = render(app, T0)
    expect(posts(http)).toEqual([])
    expect(words(tree)).toContain('has no effect called "disco"')
    expect(words(tree)).toContain('"orange" is not a color like #ff8800')
    expect(app.state.effect).toBe('')
    expect(app.state.color).toBe('')
  })

  it('shows the controller and the screen the settings name, until something is picked on the frame', () => {
    const http = wled({ [HOST]: { live: true }, '10.0.0.6': { name: 'Kitchen cabinets', info: baseInfo('Kitchen cabinets', { mac: 'f6e5d4c3b2a1' }) } })
    const app = makeApp({ state: { address: `${HOST}, 10.0.0.6`, controller: 'kitchen' } })
    expect(words(render(app, T0))).toContain('Kitchen cabinets')
    when(T0 + 100, () => onEvent(app, button('back')))
    expect(words(render(app, T0 + 200))).toContain('2 controllers')
    expect(JSON.parse(app.state.picked)).toEqual({ who: '', view: 'main' })
    // The setting changed: it wins again.
    app.state.controller = '1'
    expect(words(render(app, T0 + 300))).toContain('Living room shelf')
    expect(app.state.picked).toBe('')
    expect(http.calls.length).toBeGreaterThan(0)
  })

  it('walks the controllers by itself when a cycle is set', () => {
    wled({ [HOST]: {}, '10.0.0.6': { name: 'Kitchen cabinets', info: baseInfo('Kitchen cabinets', { mac: 'f6e5d4c3b2a1' }) } })
    const app = makeApp({ state: { address: `${HOST}, 10.0.0.6`, cycle: 5, liveEvery: 0 } })
    const slot = 5 * 60000
    const start = Math.ceil(T0 / slot) * slot
    const first = words(render(app, start + 1000))
    const second = words(render(app, start + slot + 1000))
    expect([first.includes('Kitchen cabinets'), second.includes('Kitchen cabinets')].sort()).toEqual([false, true])
    expect(app.nextSleep).toBe(299)
  })
})

describe('trouble', () => {
  it('says when nothing answers, and waits before it asks again', () => {
    const http = wled({})
    const app = makeApp({ state: { address: '10.0.0.9' } })
    const tree = render(app, T0)
    expect(words(tree)).toContain('Nothing answered at 10.0.0.9')
    http.calls.length = 0
    render(app, T0 + 3000)
    expect(http.calls.length).toBe(0)
    render(app, T0 + 6000)
    expect(calls(http)).toEqual(['GET /json/si'])
  })

  it("passes on the runtime's words when the frame keeps scenes off the home network", () => {
    const blocked = 'Local network access is off for this frame, so 10.0.0.5 cannot be reached. Turn on local network access in the frame settings.'
    wled({ [HOST]: { down: blocked } })
    const app = makeApp({ state: { address: HOST } })
    expect(words(render(app, T0))).toContain(blocked)
  })

  it('keeps showing the last reading when a controller stops answering', () => {
    const boxes: any = { [HOST]: {} }
    wled(boxes)
    const app = makeApp({ state: { address: HOST } })
    render(app, T0)
    wled({ [HOST]: { down: 'HTTP request failed: http://10.0.0.5' } })
    const tree = render(app, T0 + 60000)
    expect(words(tree)).toContain('Aurora')
    expect(words(tree)).toContain('Not reachable')
    expect(words(tree)).toContain('Living room shelf did not answer')
  })
})

describe('reading WLED', () => {
  it('reads presets.json an entry at a time, playlists marked, sorted by name', () => {
    expect(presetsFrom(PRESETS)).toEqual([
      [2, 'Aurora', '', 0],
      [9, 'Evening rotation', '', 1],
      [3, 'Fire', 'F', 0],
      [1, 'Warm white', '', 0],
    ])
  })

  it("knows what an effect uses from its metadata", () => {
    expect(usesOf('!,!;1,2,3;!;;sx=24,pal=50', 38)).toEqual({ sx: 'Speed', ix: 'Intensity', slots: [0, 1, 2], pal: true, d2: false, sound: false, defPal: 50 })
    expect(usesOf('', 0)).toMatchObject({ sx: null, ix: null, slots: [0], pal: false })
    expect(usesOf('!,!;;;2', 53)).toMatchObject({ d2: true, pal: false, slots: [] })
    expect(usesOf('Fade,Count;!,,Bg;!;1v', 7)).toMatchObject({ sx: 'Fade', ix: 'Count', slots: [0, 2], sound: true })
    expect(usesOf(null, 7)).toMatchObject({ slots: [0, 1, 2], pal: true })
  })

  it('finds the palx page of built-in, custom and usermod palettes', () => {
    const light = lightFrom(baseState(), baseInfo('x', { palcount: 71, cpalcount: 3 }), T0)
    expect(pageOf(9, light, 8)).toBe(1)
    expect(pageOf(253, light, 8)).toBe(9)
    const sixteen = lightFrom(baseState(), baseInfo('x', { ver: '16.0.1', palcount: 76, cpalcount: 3, umpalnames: ['Lamp', 'Sky'] }), T0)
    expect(pageOf(254, sixteen, 5)).toBe(14)
    expect(pageOf(198, sixteen, 5)).toBe(15)
  })

  it('finds names as typed, by the start, by a part, or by number', () => {
    const items: [number, string][] = [[3, 'Colors 1&2'], [8, 'Lava'], [50, 'Aurora'], [51, 'Aurora 2']]
    expect(findByName(items, 'aurora')).toEqual([50, 'Aurora'])
    expect(findByName(items, 'Aur')).toEqual([50, 'Aurora'])
    expect(findByName(items, 'colors 1 2')).toEqual([3, 'Colors 1&2'])
    expect(findByName(items, '51')).toEqual([51, 'Aurora 2'])
    expect(findByName(items, 'ocean')).toBe(null)
  })

  it('steps the brightness by tens, and draws the strip from the palette or the colors', () => {
    expect(stepped(true, 191, 1)).toEqual({ on: true, bri: 204 })
    expect(stepped(true, 191, -1)).toEqual({ on: true, bri: 179 })
    expect(stepped(false, 191, 1)).toEqual({ on: true, bri: 191 })
    const light = lightFrom(baseState(), baseInfo('x'), T0)
    const uses = usesOf('!,!;1,2,3;!;;sx=24,pal=50', 38)
    const strip = asSet(light, uses, stopsOf('00ff0000,ff0000ff', light), 3)
    expect(strip).toEqual(['ff0000', '800080', '0000ff'])
    expect(asSet({ ...light, fx: 0 }, usesOf('', 0), [], 2)).toEqual(['ff7828', 'ff7828'])
    expect(levelAt(100, 10, 200)).toBeCloseTo(0.5, 2)
    expect(levelAt(100, 100, 200)).toBe(null)
  })
})
