import { activeScene, briOf, get, nudged, onEvent, percentOf, roomLook } from './app'
import { DISCOVERY, addressOf, lightOf, problemOf } from './hue'
import { blendOf, colorOf, ctToXy, rgbOf } from './color'

// The answers are shaped as a Hue Bridge gives them over its local API
// ("v1", API 1.78 on a BSB002): its open /api/config, the link button's
// error 101 and the key, /groups (rooms, zones, an entertainment area),
// /lights, /scenes (without their lights) and /scenes/<id> (with them),
// and [{"success": ...}] for a change. Philips' bridge finder answers a list
// of {id, internalipaddress, port}.
const NOW = new Date(2026, 11, 19, 19, 30, 0).getTime()
// The test's clock, held for the whole test: a press between two at()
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
function at<T>(when: number, run: () => T): T {
  clockAt = when
  return run()
}

// Every text in a drawn tree, joined (function components run as JSX is made).
function textOf(node: any): string {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  if (typeof node.type === 'function') return textOf(node.type(node.props || {}))
  return textOf(node.props?.children)
}

const KEY = 'kF3vQ9xLm2TzR8wYb7NcH4dPjA6sU1eGqV5oZ0iC'
const BASE = 'http://192.168.1.20'
const API = `${BASE}/api/${KEY}`
const CONFIG = { name: 'Hue Bridge', datastoreversion: '199', swversion: '1978827000', apiversion: '1.78.0', bridgeid: '001788FFFE4A1B2C', modelid: 'BSB002' }
const color = (name: string, on: boolean, bri: number, xy: number[], extra: any = {}) => ({
  name,
  type: 'Extended color light',
  state: { on, bri, xy, ct: 366, hue: 8418, sat: 140, colormode: 'xy', reachable: true, ...extra },
})
const LIGHTS = {
  1: color('Ceiling', true, 200, [0.5927, 0.3739]),
  2: color('Floor lamp', true, 200, [0.5225, 0.4133]),
  3: { name: 'Reading lamp', type: 'Color temperature light', state: { on: false, bri: 144, ct: 447, colormode: 'ct', reachable: true } },
  4: { name: 'Hall spot', type: 'Dimmable light', state: { on: false, bri: 254, reachable: false } },
  5: { name: 'Porch lantern', type: 'On/Off plug-in unit', state: { on: true, reachable: true } },
}
const GROUPS = {
  1: { name: 'Living room', type: 'Room', class: 'Living room', lights: ['1', '2', '3'], state: { any_on: true, all_on: false } },
  2: { name: 'Hallway', type: 'Room', class: 'Hallway', lights: ['4'], state: { any_on: false, all_on: false } },
  3: { name: 'Downstairs', type: 'Zone', class: 'Downstairs', lights: ['1', '2', '3', '4'], state: { any_on: true, all_on: false } },
  4: { name: 'Garden', type: 'Room', class: 'Garden', lights: ['5', '9'], state: { any_on: true, all_on: true } },
  200: { name: 'Entertainment area 1', type: 'Entertainment', lights: ['1', '2'], state: { any_on: true, all_on: true } },
  9: { name: 'Group for an app', type: 'LightGroup', lights: ['1'], state: { any_on: true, all_on: true } },
}
const SCENES = {
  sunset1: { name: 'Savanna sunset', type: 'GroupScene', group: '1', lights: ['1', '2', '3'], recycle: false, lastupdated: '2026-11-20T18:02:11' },
  relax1: { name: 'Relax', type: 'GroupScene', group: '1', lights: ['1', '2', '3'], recycle: false, lastupdated: '2026-11-20T18:02:11' },
  bright2: { name: 'Bright', type: 'GroupScene', group: '2', lights: ['4'], recycle: false, lastupdated: '2026-11-20T18:02:11' },
  temp: { name: 'Temp', type: 'GroupScene', group: '1', lights: ['1'], recycle: true, lastupdated: '2026-12-01T10:00:00' },
  old: { name: 'Old', type: 'LightScene', lights: ['1'], recycle: false, lastupdated: '2019-01-01T10:00:00' },
}
const SCENE_LIGHTS: Record<string, any> = {
  sunset1: { 1: { on: true, bri: 200, xy: [0.5927, 0.3739] }, 2: { on: true, bri: 200, xy: [0.5225, 0.4133] }, 3: { on: false } },
  relax1: { 1: { on: true, bri: 144, ct: 447 }, 2: { on: true, bri: 144, ct: 447 }, 3: { on: true, bri: 144, ct: 447 } },
  bright2: { 4: { on: true, bri: 254 } },
}

type Answers = Record<string, (url: string, options: any) => any>
// A bridge (and the bridge finder) that answers as asked.
function bridge(answers: Answers = {}) {
  return mock.httpRequest((url: string, options: any) => {
    const method = options?.method || 'GET'
    for (const key of Object.keys(answers)) if (`${method} ${url}` === key || `${method} ${url}`.endsWith(key)) return answers[key](url, options)
    if (url === DISCOVERY) return mock.json([{ id: '001788fffe4a1b2c', internalipaddress: '192.168.1.20', port: 443 }])
    if (url === `${BASE}/api/config`) return mock.json(CONFIG)
    if (method === 'POST' && url === `${BASE}/api`) return mock.json([{ error: { type: 101, address: '', description: 'link button not pressed' } }])
    if (url === `${API}/groups`) return mock.json(GROUPS)
    if (url === `${API}/lights`) return mock.json(LIGHTS)
    if (url === `${API}/scenes`) return mock.json(SCENES)
    const scene = /\/scenes\/(\w+)$/.exec(url)
    if (scene && SCENE_LIGHTS[scene[1]]) return mock.json({ ...SCENES[scene[1]], lightstates: SCENE_LIGHTS[scene[1]] })
    if (method === 'PUT') {
      const body = JSON.parse(options.body)
      const where = url.slice(API.length)
      return mock.json(Object.keys(body).map((k) => ({ success: { [`${where}/${k}`]: body[k] } })))
    }
    return mock.json([{ error: { type: 3, address: url, description: 'resource not available' } }])
  })
}
const urls = (http: any) => http.calls.map(([url, o]: any) => `${o?.method || 'GET'} ${url}`)
const puts = (http: any) => http.calls.filter(([, o]: any) => o?.method === 'PUT').map(([url, o]: any) => [url.slice(API.length), JSON.parse(o.body)])
const button = (role: string) => makeContext({ event: 'button', payload: { label: 'KEY', role, action: 'press' } })
// A paired frame: the key in the secret field, the bridge found and named.
const paired = (extra: any = {}) => ({
  pairing: KEY,
  found: { at: NOW - 1000, bridges: [{ ip: '192.168.1.20', id: '001788fffe4a1b2c' }], name: 'Hue Bridge', of: BASE },
  ...extra,
})
const EPAPER = { fast: false, paper: true, color: true }

describe('finding the bridge and pairing', () => {
  it('asks the bridge finder once, keeps what it said, and asks the bridge for a key', () => {
    const http = bridge()
    const app = makeApp({ state: {} })
    const tree = at(NOW, () => get(app, makeContext()))
    expect(urls(http)).toEqual([`GET ${DISCOVERY}`, `GET ${BASE}/api/config`, `POST ${BASE}/api`])
    // Port 443 is the bridge's HTTPS: the frame takes HTTP on port 80.
    expect(app.state.found.bridges).toEqual([{ ip: '192.168.1.20', id: '001788fffe4a1b2c' }])
    expect(JSON.parse(http.calls[2][1].body)).toEqual({ devicetype: 'frameos#frame' })
    const text = textOf(tree)
    expect(text).toContain('Press the round button on your Hue Bridge')
    expect(text).toContain('Listening for 60 s')
    expect(app.nextSleep).toBe(2)
    // Two seconds later it asks the bridge again, and not the finder.
    at(NOW + 2000, () => get(app, makeContext()))
    expect(urls(http).slice(3)).toEqual([`POST ${BASE}/api`])
  })

  it('pairs once the button was pressed, keeps the key in the secret field and shows the lights', () => {
    let pressed = false
    const http = bridge({ [`POST ${BASE}/api`]: () => mock.json(pressed ? [{ success: { username: KEY } }] : [{ error: { type: 101, description: 'link button not pressed' } }]) })
    const app = makeApp({ state: {} })
    at(NOW, () => get(app, makeContext()))
    pressed = true
    const tree = at(NOW + 2000, () => get(app, makeContext()))
    expect(app.state.pairing).toBe(KEY)
    expect(urls(http)).toContain(`GET ${API}/groups`)
    const text = textOf(tree)
    expect(text).toContain('Living room')
    expect(text).toContain('Paired with Hue Bridge')
  })

  it('stops listening after a minute on a screen, and listens again on the Action key', () => {
    const http = bridge()
    const app = makeApp({ state: {} })
    at(NOW, () => get(app, makeContext()))
    const tree = at(NOW + 61000, () => get(app, makeContext()))
    expect(urls(http).filter((u) => u.startsWith('POST')).length).toBe(1)
    expect(textOf(tree)).toContain('Then tap here, or press the Action key')
    expect(onEvent(app, button('primary'))).toBe(true)
    at(NOW + 62000, () => get(app, makeContext()))
    expect(urls(http).filter((u) => u.startsWith('POST')).length).toBe(2)
  })

  it('asks once a render on e-paper, and then at a tap or the Action key', () => {
    const http = bridge()
    const app = makeApp({ state: {}, frame: EPAPER })
    const tree = at(NOW, () => get(app, makeContext()))
    expect(textOf(tree)).toContain('Within 30 seconds of pressing the button.')
    at(NOW + 60000, () => get(app, makeContext()))
    expect(urls(http).filter((u) => u.startsWith('POST')).length).toBe(1)
    onEvent(app, button('primary'))
    at(NOW + 70000, () => get(app, makeContext()))
    expect(urls(http).filter((u) => u.startsWith('POST')).length).toBe(2)
  })

  it('says when no bridge was found, and asks the finder again only after a while', () => {
    const http = bridge({ [`GET ${DISCOVERY}`]: () => mock.json([]) })
    const app = makeApp({ state: {} })
    const tree = at(NOW, () => get(app, makeContext()))
    expect(textOf(tree)).toContain('No Hue Bridge was found')
    at(NOW + 5 * 60000, () => get(app, makeContext()))
    expect(http.calls.length).toBe(1)
    at(NOW + 16 * 60000, () => get(app, makeContext()))
    expect(http.calls.length).toBe(2)
  })

  it('offers the other bridges the finder named, and pairs with the one picked', () => {
    const http = bridge({
      [`GET ${DISCOVERY}`]: () =>
        mock.json([
          { id: '001788fffe4a1b2c', internalipaddress: '192.168.1.20', port: 443 },
          { id: 'c42996fffe647e01', internalipaddress: '192.168.1.21', port: 443 },
        ]),
      'GET http://192.168.1.21/api/config': () => mock.json({ ...CONFIG, name: 'Shed Bridge' }),
      'POST http://192.168.1.21/api': () => mock.json([{ error: { type: 101, description: 'link button not pressed' } }]),
    })
    const app = makeApp({ state: {} })
    const tree = at(NOW, () => get(app, makeContext()))
    const chip = (function find(node: any): any {
      if (!node || typeof node !== 'object') return null
      if (Array.isArray(node)) return node.map(find).find(Boolean) || null
      if (typeof node.type === 'function') return find(node.type(node.props || {}))
      if (node.props?.onClick && textOf(node).trim() === 'Use 192.168.1.21') return node
      return find(node.props?.children)
    })(tree)
    chip.props.onClick()
    const next = at(NOW + 1000, () => get(app, makeContext()))
    expect(urls(http).slice(-2)).toEqual(['GET http://192.168.1.21/api/config', 'POST http://192.168.1.21/api'])
    expect(textOf(next)).toContain('Found Shed Bridge')
    expect(textOf(next)).toContain('Use 192.168.1.20')
  })

  it('uses the Bridge address setting as typed, with a port or https', () => {
    expect(addressOf('192.168.1.20')).toEqual({ base: 'http://192.168.1.20', label: '192.168.1.20' })
    expect(addressOf(' http://hue.local:8080/api ')).toEqual({ base: 'http://hue.local:8080', label: 'hue.local:8080' })
    expect(addressOf('https://10.0.0.5')).toEqual({ base: 'https://10.0.0.5', label: '10.0.0.5' })
    expect(addressOf('')).toBe(null)
    const http = bridge()
    const app = makeApp({ state: { bridge: '192.168.1.20' } })
    at(NOW, () => get(app, makeContext()))
    expect(urls(http)[0]).toBe(`GET ${BASE}/api/config`)
  })
})

describe('the lights', () => {
  it('reads the rooms and zones and the lights, and draws a tile for each', () => {
    const http = bridge()
    const app = makeApp({ state: paired() })
    const tree = at(NOW, () => get(app, makeContext()))
    expect(urls(http)).toEqual([`GET ${API}/groups`, `GET ${API}/lights`])
    // Rooms first, then zones; an entertainment area and an app's group are not shown.
    expect(app.state.last.order).toEqual(['1', '2', '4', '3'])
    // A light in a room that the bridge does not list is left out.
    expect(app.state.last.groups['4'].l).toEqual(['5'])
    const text = textOf(tree)
    expect(text).toContain('Living room')
    expect(text).toContain('Downstairs')
    expect(text).toContain('3 of 5 lights on')
    expect(text).toContain('79% · 2 of 3 on')
    expect(text).toContain('Not reachable')
    expect(text).not.toContain('Entertainment')
    // The next render a minute later reads them again; one sooner does not.
    at(NOW + 30000, () => get(app, makeContext()))
    expect(http.calls.length).toBe(2)
    at(NOW + 61000, () => get(app, makeContext()))
    expect(http.calls.length).toBe(4)
  })

  it('tells lights apart by what they can do', () => {
    expect(lightOf(LIGHTS[1])).toMatchObject({ k: 'c', m: 'xy', x: 0.5927, on: true, b: 200, r: true })
    expect(lightOf(LIGHTS[3])).toMatchObject({ k: 't', m: 'ct', ct: 447, on: false })
    expect(lightOf(LIGHTS[4])).toMatchObject({ k: 'd', r: false })
    expect(lightOf(LIGHTS[5])).toMatchObject({ k: 'p', on: true })
    expect(lightOf(color('Strip', true, 100, [0.3, 0.3], { colormode: 'ct', ct: 233 }))).toMatchObject({ k: 'c', m: 'ct', ct: 233 })
  })

  it('opens a room on a tap, reads its scenes and their colors, and marks the one that is on', () => {
    const http = bridge()
    const app = makeApp({ state: paired() })
    const home = at(NOW, () => get(app, makeContext()))
    // The tile's handler, as a tap on it runs.
    const tile = (function find(node: any): any {
      if (!node || typeof node !== 'object') return null
      if (Array.isArray(node)) return node.map(find).find(Boolean) || null
      if (typeof node.type === 'function') return find(node.type(node.props || {}))
      if (node.props?.onClick && textOf(node).includes('Living room')) return node
      return find(node.props?.children)
    })(home)
    tile.props.onClick()
    const tree = at(NOW + 1000, () => get(app, makeContext()))
    expect(app.state.picked).toBe('1')
    expect(urls(http)).toContain(`GET ${API}/scenes`)
    expect(urls(http)).toContain(`GET ${API}/scenes/sunset1`)
    expect(urls(http)).not.toContain(`GET ${API}/scenes/temp`)
    expect(Object.keys(app.state.scenes.list).sort()).toEqual(['bright2', 'relax1', 'sunset1'])
    expect(app.state.scenes.list.sunset1.c.length).toBeGreaterThan(0)
    const text = textOf(tree)
    expect(text).toContain('Savanna sunset')
    expect(text).toContain('Whites')
    expect(text).toContain('Colors')
    expect(text).toContain('Reading lamp')
    expect(activeScene(app.state.last, app.state.scenes.list, '1')).toBe('sunset1')
    // A scene's colors are read once, until it changes.
    const before = http.calls.length
    at(NOW + 2000, () => get(app, makeContext()))
    expect(http.calls.length).toBe(before)
  })

  it('applies a scene, a white and a color to the room shown from a tap', () => {
    const http = bridge()
    const app = makeApp({ state: paired({ room: 'Living room' }) })
    const tree = at(NOW, () => get(app, makeContext()))
    const press = (label: string) => {
      const target = (function find(node: any): any {
        if (!node || typeof node !== 'object') return null
        if (Array.isArray(node)) return node.map(find).find(Boolean) || null
        if (typeof node.type === 'function') return find(node.type(node.props || {}))
        if (node.props?.onClick && textOf(node).trim() === label) return node
        return find(node.props?.children)
      })(tree)
      target.props.onClick({})
    }
    press('Relax')
    press('Daylight')
    press('Blue')
    at(NOW + 1000, () => get(app, makeContext()))
    expect(puts(http)).toEqual([
      ['/groups/1/action', { scene: 'relax1' }],
      ['/groups/1/action', { on: true, ct: 153 }],
      ['/groups/1/action', { on: true, xy: [0.1564, 0.0812] }],
    ])
  })
})

describe('the knob and the keys', () => {
  it('steps the brightness, from where it is, and stops at the ends', () => {
    expect(nudged(79, 1, 5)).toBe(80)
    expect(nudged(79, -1, 5)).toBe(75)
    expect(nudged(80, 1, 5)).toBe(85)
    expect(nudged(3, -1, 5)).toBe(0)
    expect(nudged(0, 1, 10)).toBe(10)
    expect(nudged(98, 1, 5)).toBe(100)
    expect(percentOf(254)).toBe(100)
    expect(percentOf(1)).toBe(1)
    expect(briOf(65)).toBe(165)
    expect(briOf(100)).toBe(254)
  })

  it('turns the room shown, and sends once the knob is still on a screen', () => {
    const http = bridge()
    const app = makeApp({ state: paired({ room: 'Living room' }) })
    at(NOW, () => get(app, makeContext()))
    expect(at(NOW + 100, () => onEvent(app, button('next')))).toBe(true)
    expect(at(NOW + 200, () => onEvent(app, button('next')))).toBe(true)
    expect(at(NOW + 300, () => onEvent(app, button('prev')))).toBe(true)
    const tree = at(NOW + 400, () => get(app, makeContext()))
    expect(puts(http)).toEqual([])
    expect(textOf(tree)).toContain('80%')
    expect(app.nextSleep).toBeLessThan(1)
    at(NOW + 1400, () => get(app, makeContext()))
    expect(puts(http)).toEqual([['/groups/1/action', { on: true, bri: 203 }]])
  })

  it('sends at once on e-paper, and turns the room off below the first step', () => {
    const http = bridge()
    const app = makeApp({ state: paired({ room: 'Hallway', step: '10' }), frame: EPAPER })
    at(NOW, () => get(app, makeContext()))
    onEvent(app, button('prev'))
    at(NOW + 500, () => get(app, makeContext()))
    expect(puts(http)).toEqual([['/groups/2/action', { on: false }]])
    onEvent(app, button('next'))
    at(NOW + 1000, () => get(app, makeContext()))
    expect(puts(http)[1]).toEqual(['/groups/2/action', { on: true, bri: 25 }])
  })

  it('turns the room on and off with the Action key, and Back goes home', () => {
    const http = bridge()
    const app = makeApp({ state: paired({ picked: '1' }) })
    at(NOW, () => get(app, makeContext()))
    expect(onEvent(app, button('primary'))).toBe(true)
    at(NOW + 100, () => get(app, makeContext()))
    expect(puts(http)).toEqual([['/groups/1/action', { on: false }]])
    expect(onEvent(app, makeContext({ event: 'back' }))).toBe(true)
    const tree = at(NOW + 200, () => get(app, makeContext()))
    expect(app.state.picked).toBe('home')
    expect(textOf(tree)).toContain('Rooms')
  })

  it('cancels a turn on Back before it is sent, and leaves the keys alone on the tiles', () => {
    const http = bridge()
    const app = makeApp({ state: paired({ room: 'Living room' }) })
    at(NOW, () => get(app, makeContext()))
    onEvent(app, button('next'))
    expect(onEvent(app, makeContext({ event: 'back' }))).toBe(true)
    at(NOW + 2000, () => get(app, makeContext()))
    expect(puts(http)).toEqual([])
    const home = makeApp({ state: paired() })
    at(NOW, () => get(home, makeContext()))
    expect(onEvent(home, button('next'))).toBe(false)
  })

  it('lets the keys walk the buttons when the knob setting is off', () => {
    bridge()
    const app = makeApp({ state: paired({ room: 'Living room', knob: false }) })
    at(NOW, () => get(app, makeContext()))
    expect(onEvent(app, button('next'))).toBe(false)
    expect(onEvent(app, makeContext({ event: 'keyDown', payload: { key: 'ArrowUp' } }))).toBe(false)
    const knob = makeApp({ state: paired({ room: 'Living room' }) })
    at(NOW, () => get(knob, makeContext()))
    expect(onEvent(knob, makeContext({ event: 'keyDown', payload: { key: 'ArrowUp' } }))).toBe(true)
    expect(onEvent(knob, makeContext({ event: 'wheel', payload: { deltaY: -40 } }))).toBe(true)
  })
})

describe('the settings, for a frame with no touch and no keys', () => {
  it('sets the brightness of the Room setting once, and empties the field', () => {
    const http = bridge()
    const app = makeApp({ state: paired({ room: 'living ROOM', setBrightness: '30%' }) })
    const tree = at(NOW, () => get(app, makeContext()))
    expect(puts(http)).toEqual([['/groups/1/action', { on: true, bri: 76 }]])
    expect(app.state.setBrightness).toBe('')
    expect(textOf(tree)).toContain('Living room: 30%')
    at(NOW + 61000, () => get(app, makeContext()))
    expect(puts(http).length).toBe(1)
  })

  it('turns every light off when no room is set', () => {
    const http = bridge()
    const app = makeApp({ state: paired({ turnLights: 'off' }) })
    at(NOW, () => get(app, makeContext()))
    expect(puts(http)).toEqual([['/groups/0/action', { on: false }]])
    expect(app.state.turnLights).toBe('')
  })

  it('applies a scene by its name, in the room set or the room it names', () => {
    const http = bridge()
    const app = makeApp({ state: paired({ room: 'Living room', applyScene: 'relax' }) })
    at(NOW, () => get(app, makeContext()))
    expect(puts(http)).toEqual([['/groups/1/action', { scene: 'relax1' }]])
    const other = makeApp({ state: paired({ applyScene: 'Hallway: Bright' }) })
    const http2 = bridge()
    at(NOW, () => get(other, makeContext()))
    expect(puts(http2)).toEqual([['/groups/2/action', { scene: 'bright2' }]])
    const none = makeApp({ state: paired({ applyScene: 'Disco' }) })
    bridge()
    const tree = at(NOW, () => get(none, makeContext()))
    expect(textOf(tree)).toContain('No scene called “Disco”')
  })

  it('keeps a room opened on the frame until the Room setting changes', () => {
    bridge()
    const app = makeApp({ state: paired({ room: 'Living room', seen: 'Living room', picked: '2' }) })
    let tree = at(NOW, () => get(app, makeContext()))
    expect(textOf(tree)).toContain('Hallway')
    app.state = { ...app.state, room: 'Garden' }
    tree = at(NOW + 1000, () => get(app, makeContext()))
    expect(app.state.picked).toBe('')
    expect(textOf(tree)).toContain('Garden')
    expect(textOf(tree)).toContain('Porch lantern')
  })

  it('shows home and then each room in turn', () => {
    bridge()
    const app = makeApp({ state: paired({ cycle: 5 }) })
    const stop = 5 * 60000
    const base = Math.floor(NOW / (stop * 5)) * stop * 5
    expect(textOf(at(base, () => get(app, makeContext())))).toContain('lights on')
    expect(textOf(at(base + stop, () => get(app, makeContext())))).toContain('Showing each room in turn')
    expect(textOf(at(base + stop, () => get(app, makeContext())))).toContain('Living room')
  })
})

describe('when something is wrong', () => {
  it('pairs again when the bridge no longer knows the key', () => {
    bridge({ [`GET ${API}/groups`]: () => mock.json([{ error: { type: 1, address: '/groups', description: 'unauthorized user' } }]) })
    const app = makeApp({ state: paired() })
    const tree = at(NOW, () => get(app, makeContext()))
    expect(app.state.pairing).toBe('')
    expect(textOf(tree)).toContain('The bridge no longer knows this frame')
  })

  it('says so when the bridge refuses plain HTTP, and keeps the key', () => {
    bridge({ [`GET ${API}/groups`]: () => mock.json([{ error: { type: 1, address: '/', description: 'unauthorized user - HTTP access is blocked' } }]) })
    const app = makeApp({ state: paired() })
    const tree = at(NOW, () => get(app, makeContext()))
    expect(app.state.pairing).toBe(KEY)
    expect(textOf(tree)).toContain('no longer answers over plain HTTP')
  })

  it('tells a cloud frame to turn on Local network access', () => {
    const lan = { status: 0, error: 'Local network access is off for this frame, so 192.168.1.20 is out of reach' }
    expect(problemOf(lan)?.kind).toBe('lan')
    expect(problemOf({ status: 0, error: 'HTTP request failed: http://192.168.1.20 (timed out)' })?.kind).toBe('unreachable')
    expect(problemOf({ status: 403, data: null })?.kind).toBe('blocked')
    expect(problemOf({ status: 0, error: 'HTTP request failed: https://192.168.1.20 (TLS handshake failed: unknown CA)' })?.kind).toBe('blocked')
    expect(problemOf({ status: 200, data: [{ error: { type: 1, address: '/', description: 'unauthorized user' } }] })?.kind).toBe('unpaired')
    mock.httpRequest(() => ({ status: 0, error: lan.error }))
    const app = makeApp({ state: paired() })
    const tree = at(NOW, () => get(app, makeContext()))
    expect(textOf(tree)).toContain('Turn on Local network access')
  })

  it('keeps the lights as last read when the bridge stops answering, and says a change was not sent', () => {
    let up = true
    const http = bridge({
      [`GET ${API}/groups`]: () => (up ? mock.json(GROUPS) : { status: 0, error: 'HTTP request failed: http://192.168.1.20 (timed out)' }),
      [`PUT ${API}/groups/1/action`]: () => ({ status: 0, error: 'HTTP request failed: http://192.168.1.20 (timed out)' }),
    })
    const app = makeApp({ state: paired({ room: 'Living room' }) })
    at(NOW, () => get(app, makeContext()))
    up = false
    onEvent(app, button('primary'))
    const tree = at(NOW + 61000, () => get(app, makeContext()))
    const text = textOf(tree)
    expect(text).toContain('Not done: Bridge not reachable')
    expect(text).toContain('Could not reach the bridge at 192.168.1.20')
    expect(text).toContain('Living room')
    expect(puts(http).length).toBe(1)
    // A bridge that does not answer is asked again on the interval, not at every render.
    const asked = http.calls.length
    at(NOW + 62000, () => get(app, makeContext()))
    expect(http.calls.length).toBe(asked)
    expect(textOf(at(NOW + 63000, () => get(app, makeContext())))).toContain('Could not reach the bridge')
  })

  it('says when there are no rooms yet', () => {
    bridge({ [`GET ${API}/groups`]: () => mock.json({}) })
    const app = makeApp({ state: paired() })
    expect(textOf(at(NOW, () => get(app, makeContext())))).toContain('No rooms yet')
  })
})

describe('colors', () => {
  it('turns a Hue color (xy and brightness) and a white (mireds) into sRGB', () => {
    const red = rgbOf(colorOf({ m: 'xy', x: 0.675, y: 0.322, b: 254 }))
    expect(red[0]).toBe(255)
    expect(red[1]).toBeLessThan(40)
    const blue = rgbOf(colorOf({ m: 'xy', x: 0.1564, y: 0.0812, b: 254 }))
    expect(blue[2]).toBe(255)
    expect(blue[0]).toBeLessThan(80)
    // Candlelight is orange, daylight a cool white.
    const warm = rgbOf(colorOf({ m: 'ct', ct: 454, b: 254 }))
    const cool = rgbOf(colorOf({ m: 'ct', ct: 153, b: 254 }))
    expect(warm[0]).toBeGreaterThan(warm[2] + 120)
    expect(cool[2]).toBeGreaterThan(cool[0] - 10)
    const [x, y] = ctToXy(370)
    expect(Math.abs(x - 0.46)).toBeLessThan(0.01)
    expect(Math.abs(y - 0.41)).toBeLessThan(0.01)
    // Dimmer is darker.
    expect(rgbOf(colorOf({ m: 'ct', ct: 366, b: 30 }))[0]).toBeLessThan(rgbOf(colorOf({ m: 'ct', ct: 366, b: 254 }))[0])
  })

  it("blends a room's lights and averages their brightness", () => {
    expect(blendOf([])).toBe(null)
    const mixed = rgbOf(blendOf([{ m: 'xy', x: 0.675, y: 0.322, b: 254 }, { m: 'xy', x: 0.1564, y: 0.0812, b: 254 }])!)
    expect(mixed[0]).toBeGreaterThan(150)
    expect(mixed[2]).toBeGreaterThan(150)
    bridge()
    const app = makeApp({ state: paired() })
    at(NOW, () => get(app, makeContext()))
    const look = roomLook(app.state.last, '1')
    expect(look).toMatchObject({ on: 2, total: 3, reach: 3, level: 79, white: true, color: true })
    expect(roomLook(app.state.last, '2')).toMatchObject({ on: 0, total: 1, reach: 0, white: false })
  })
})
