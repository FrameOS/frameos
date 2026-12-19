import { get, matchChoice, movedRange, onEvent, parseTarget, stepOf, stepped } from './app'
import { LIST_TEMPLATE, climateOf, problemOf } from './ha'

// The answers are shaped as a real Home Assistant 2026.12.2 gave them (its
// demo thermostats, read over the REST API): a state object per entity, the
// template's rows, a service call answering the states it changed, and a
// refusal as {"message": ...} with HTTP 400.
const NOW = new Date(2026, 11, 19, 18, 0, 0).getTime()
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

// Function components run, so a tree can be read and its buttons pressed.
function expand(node: any): any {
  if (node === null || node === undefined || node === false || node === true) return null
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node.type === 'function') return expand(node.type(node.props || {}))
  return { ...node, props: { ...(node.props || {}), children: expand(node.props?.children) } }
}
function textOf(node: any): string {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  return textOf(node.props?.children)
}
// The first thing to press whose words say `words`.
function press(tree: any, words: string) {
  const walk = (node: any): any => {
    if (!node || typeof node !== 'object') return null
    if (Array.isArray(node)) {
      for (const each of node) {
        const found = walk(each)
        if (found) return found
      }
      return null
    }
    if (node.props?.onClick && textOf(node).includes(words)) return node
    return walk(node.props?.children)
  }
  const found = walk(tree)
  if (!found) throw new Error(`nothing to press says "${words}"`)
  found.props.onClick({})
}

const HOME = { homeAssistant: { url: 'http://homeassistant.local:8123', accessToken: 'llat' } }
const entity = (id: string, state: string, attributes: any) => ({
  entity_id: id,
  state,
  attributes,
  last_changed: '2026-12-19T16:21:56.806857+00:00',
  last_reported: '2026-12-19T16:23:11.500023+00:00',
  last_updated: '2026-12-19T16:23:11.500023+00:00',
  context: { id: '01MA656BRB7537G7ZSQ1WYRSZV', parent_id: null, user_id: null },
})
// Three of Home Assistant's demo thermostats, as it answered for them.
const house = (): Record<string, any> => ({
  'climate.heatpump': entity('climate.heatpump', 'heat', {
    hvac_modes: ['heat', 'off'], temperature_unit: '°C', min_temp: 7.0, max_temp: 35.0, current_temperature: 25.0, temperature: 20.0,
    hvac_action: 'heating', friendly_name: 'HeatPump', supported_features: 385,
  }),
  'climate.hvac': entity('climate.hvac', 'cool', {
    hvac_modes: ['off', 'heat', 'cool', 'auto', 'dry', 'fan_only'], temperature_unit: '°C', min_temp: 7, max_temp: 35, target_temp_step: 1,
    fan_modes: ['on_low', 'on_high', 'auto_low', 'auto_high', 'off'], current_temperature: 22, temperature: 21, target_temp_high: null,
    target_temp_low: null, current_humidity: 54.2, humidity: 67.4, fan_mode: 'on_high', hvac_action: 'cooling', friendly_name: 'Hvac', supported_features: 943,
  }),
  'climate.ecobee': entity('climate.ecobee', 'heat_cool', {
    hvac_modes: ['off', 'cool', 'heat_cool', 'auto', 'dry', 'fan_only'], temperature_unit: '°F', min_temp: 45, max_temp: 95,
    fan_modes: ['on_low', 'on_high', 'auto_low', 'auto_high', 'off'], preset_modes: ['home', 'eco', 'away'], current_temperature: 73,
    target_temp_high: 77, target_temp_low: 68, fan_mode: 'auto_low', preset_mode: 'home', friendly_name: 'Ecobee', supported_features: 442,
  }),
})
const AREAS: Record<string, string> = { 'climate.heatpump': 'Downstairs', 'climate.hvac': 'Upstairs' }

type Answers = Record<string, (url: string, options: any) => any>
// A Home Assistant that answers as asked, and changes as told.
function ha(answers: Answers = {}, states = house()) {
  return mock.httpRequest((url: string, options: any) => {
    const method = options?.method || 'GET'
    for (const key of Object.keys(answers)) if (`${method} ${url}`.includes(key)) return answers[key](url, options)
    const path = url.replace('http://homeassistant.local:8123', '')
    if (options?.headers?.Authorization !== 'Bearer llat') return mock.response(401, '401: Unauthorized')
    if (method === 'POST' && path === '/api/template') {
      const rows = Object.values(states).map((s: any) => {
        const a = s.attributes
        return [s.entity_id, a.friendly_name, AREAS[s.entity_id] || '', s.state, a.current_temperature ?? null, a.temperature ?? null,
          a.target_temp_low ?? null, a.target_temp_high ?? null, a.hvac_action || '', a.temperature_unit || '']
      })
      return mock.response(200, JSON.stringify(rows), { headers: { 'content-type': 'text/plain; charset=utf-8' } })
    }
    const state = /^\/api\/states\/(.+)$/.exec(path)
    if (method === 'GET' && state) return states[state[1]] ? mock.json(states[state[1]]) : mock.response(404, { message: 'Entity not found.' })
    const service = /^\/api\/services\/climate\/(\w+)$/.exec(path)
    if (method === 'POST' && service) {
      const data = JSON.parse(options.body)
      const s = states[data.entity_id]
      if (!s) return mock.json([])
      const a = s.attributes
      if (service[1] === 'set_temperature') {
        if (data.hvac_mode) s.state = data.hvac_mode
        if (data.temperature !== undefined) a.temperature = data.temperature
        if (data.target_temp_low !== undefined) Object.assign(a, { target_temp_low: data.target_temp_low, target_temp_high: data.target_temp_high })
      }
      if (service[1] === 'set_hvac_mode') s.state = data.hvac_mode
      if (service[1] === 'set_preset_mode') a.preset_mode = data.preset_mode
      if (service[1] === 'set_fan_mode') a.fan_mode = data.fan_mode
      return mock.json([s])
    }
    return mock.response(404, { message: 'Not found' })
  })
}
const urls = (http: any) => http.calls.map(([url, o]: any) => `${o?.method || 'GET'} ${url.replace('http://homeassistant.local:8123', '')}`)
const button = (role: string) => makeContext({ event: 'button', payload: { label: 'KEY', role, action: 'press' } })
const shown = (state: any = {}, extra: any = {}) => makeApp({ state, settings: HOME, ...extra })

describe('setting up', () => {
  it('shows how to connect Home Assistant, and asks nothing of the network, until FrameOS has its address and token', () => {
    const http = ha()
    const app = makeApp({ state: {}, settings: {} })
    const tree = expand(at(NOW, () => get(app, makeContext())))
    expect(http.calls.length).toBe(0)
    expect(textOf(tree)).toContain('Connect Home Assistant')
    expect(textOf(tree)).toContain('Long-lived access tokens')
    expect(textOf(tree)).toContain('Local network access')
  })

  it('takes the address as people type it: no scheme, a slash or /api at the end', () => {
    const http = ha({ 'homeassistant.local:8123/api/states': () => mock.json(house()['climate.hvac']) })
    const app = makeApp({ state: { entity: 'climate.hvac' }, settings: { homeAssistant: { url: 'homeassistant.local:8123/api/', accessToken: 'llat' } } })
    at(NOW, () => get(app, makeContext()))
    expect(http.calls.map(([url]: any) => url)).toContain('http://homeassistant.local:8123/api/states/climate.hvac')
  })
})

describe('every thermostat', () => {
  it('lists them in one small template request, never the whole house, grouped by area', () => {
    const http = ha()
    const app = shown({})
    const tree = expand(at(NOW, () => get(app, makeContext())))
    expect(urls(http)).toEqual(['POST /api/template'])
    const [, options] = http.calls[0]
    expect(options.headers.Authorization).toBe('Bearer llat')
    expect(JSON.parse(options.body)).toEqual({ template: LIST_TEMPLATE })
    const text = textOf(tree)
    expect(text).toContain('Downstairs')
    expect(text).toContain('Upstairs')
    expect(text).toContain('Heating to 20.0°')
    expect(text).toContain('Heat/Cool 68-77°')
    expect(app.nextSleep).toBe(120)
  })

  it('opens the one tapped, and Back returns to the list', () => {
    const http = ha()
    const app = shown({})
    press(expand(at(NOW, () => get(app, makeContext()))), 'Hvac')
    const tree = expand(at(NOW + 1000, () => get(app, makeContext())))
    expect(urls(http)).toContain('GET /api/states/climate.hvac')
    expect(textOf(tree)).toContain('Cooling to')
    expect(app.state.picked).toBe('climate.hvac')
    expect(onEvent(app, makeContext({ event: 'back' }))).toBe(true)
    const list = expand(at(NOW + 2000, () => get(app, makeContext())))
    expect(textOf(list)).toContain('Pick one to set it')
  })

  it('asks for a thermostat by name when the token is not an administrator\'s', () => {
    const http = ha({ 'POST http://homeassistant.local:8123/api/template': () => mock.response(401, '401: Unauthorized'), 'GET http://homeassistant.local:8123/api/': () => mock.json({ message: 'API running.' }) })
    const tree = expand(at(NOW, () => get(shown({}), makeContext())))
    expect(textOf(tree)).toContain('not an administrator')
    expect(urls(http)).toEqual(['POST /api/template', 'GET /api/'])
  })

  it('shows each in turn for a frame nobody taps', () => {
    ha()
    const app = shown({ cycle: 5 })
    const first = expand(at(NOW, () => get(app, makeContext())))
    expect(textOf(first)).toContain('of 3')
    expect(app.nextSleep).toBeLessThan(5 * 60 + 1)
    const later = expand(at(NOW + 5 * 60000, () => get(app, makeContext())))
    expect(textOf(later)).not.toBe(textOf(first))
  })
})

describe('one thermostat', () => {
  it('reads it once, draws the room and its set point, and keeps the reading until it is due', () => {
    const http = ha()
    const app = shown({ entity: 'climate.hvac' })
    const tree = expand(at(NOW, () => get(app, makeContext())))
    const text = textOf(tree)
    expect(text).toContain('Cooling to')
    expect(text).toContain('21')
    expect(text).toContain('54%, to 67%')
    expect(app.state.last.c).toMatchObject({ id: 'climate.hvac', mode: 'cool', t: 22, one: 21, step: 1 })
    at(NOW + 60000, () => get(app, makeContext()))
    expect(urls(http).filter((u: string) => u.startsWith('GET /api/states')).length).toBe(1)
    at(NOW + 121000, () => get(app, makeContext()))
    expect(urls(http).filter((u: string) => u.startsWith('GET /api/states')).length).toBe(2)
  })

  it('finds a thermostat by its name', () => {
    const http = ha()
    const tree = expand(at(NOW, () => get(shown({ entity: 'heatpump' }), makeContext())))
    expect(urls(http)).toContain('GET /api/states/climate.heatpump')
    expect(textOf(tree)).toContain('HeatPump')
  })

  it('shows the list, saying so, when the thermostat is gone from Home Assistant', () => {
    ha()
    const app = shown({ entity: 'climate.attic' })
    const tree = expand(at(NOW, () => get(app, makeContext())))
    expect(textOf(tree)).toContain('no thermostat called "climate.attic"')
    expect(textOf(tree)).toContain('HeatPump')
  })

  it('says an unavailable thermostat is unavailable and lets the keys go', () => {
    const states = house()
    states['climate.hvac'] = entity('climate.hvac', 'unavailable', { friendly_name: 'Hvac', supported_features: 943 })
    ha({}, states)
    const app = shown({ entity: 'climate.hvac' })
    const tree = expand(at(NOW, () => get(app, makeContext())))
    expect(textOf(tree)).toContain('Unavailable')
    expect(onEvent(app, button('next'))).toBe(false)
  })
})

describe('turning it', () => {
  it('moves the set point a step a detent and sends it once the knob has stopped, using what Home Assistant answers', () => {
    const http = ha()
    const app = shown({ entity: 'climate.heatpump' })
    at(NOW, () => get(app, makeContext()))
    for (let i = 0; i < 3; i++) expect(at(NOW + 100, () => onEvent(app, button('next')))).toBe(true)
    const waiting = expand(at(NOW + 200, () => get(app, makeContext())))
    expect(textOf(waiting)).toContain('21.5')
    expect(textOf(waiting)).toContain('Set now')
    expect(urls(http).some((u: string) => u.includes('/services/'))).toBe(false)
    expect(app.nextSleep).toBeLessThan(3)
    at(NOW + 3000, () => get(app, makeContext()))
    const sent = http.calls.find(([url]: any) => url.endsWith('/api/services/climate/set_temperature'))
    expect(JSON.parse(sent[1].body)).toEqual({ entity_id: 'climate.heatpump', temperature: 21.5 })
    // The answer is the thermostat as the call left it: nothing read after.
    expect(urls(http).slice(-1)[0]).toBe('POST /api/services/climate/set_temperature')
    expect(app.state.last.c.one).toBe(21.5)
  })

  it('sends at once on e-paper', () => {
    const http = ha()
    const app = shown({ entity: 'climate.heatpump' }, { frame: { fast: false, paper: true, color: false } })
    at(NOW, () => get(app, makeContext()))
    onEvent(app, button('prev'))
    at(NOW + 500, () => get(app, makeContext()))
    expect(urls(http)).toContain('POST /api/services/climate/set_temperature')
    expect(app.state.last.c.one).toBe(19.5)
  })

  it('turns one end of a range, the knob\'s press picks the other, and the ends keep apart', () => {
    const http = ha()
    const app = shown({ entity: 'climate.ecobee' })
    at(NOW, () => get(app, makeContext()))
    onEvent(app, button('next'))
    onEvent(app, button('primary'))
    for (let i = 0; i < 12; i++) onEvent(app, button('prev'))
    at(NOW + 3000, () => get(app, makeContext()))
    const sent = http.calls.find(([url]: any) => url.endsWith('/set_temperature'))
    // °F: a degree a step. The low end went up one, the high end down to two
    // degrees above it and pushed the low end down with it.
    expect(JSON.parse(sent[1].body)).toEqual({ entity_id: 'climate.ecobee', target_temp_low: 63, target_temp_high: 65 })
  })

  it('cancels a change with Back, and leaves the keys to the screen when the knob setting is off', () => {
    const http = ha()
    const app = shown({ entity: 'climate.heatpump' })
    at(NOW, () => get(app, makeContext()))
    onEvent(app, button('next'))
    expect(onEvent(app, makeContext({ event: 'back' }))).toBe(true)
    at(NOW + 5000, () => get(app, makeContext()))
    expect(urls(http).some((u: string) => u.includes('/services/'))).toBe(false)
    const off = shown({ entity: 'climate.heatpump', knob: false })
    at(NOW, () => get(off, makeContext()))
    expect(onEvent(off, button('next'))).toBe(false)
  })

  it('keeps a refused change on the screen with Home Assistant\'s words, to try again', () => {
    let refuse = true
    const http = ha({
      'set_temperature': () => (refuse ? mock.response(400, { message: 'Provided temperature 20.5 is not valid. Accepted range is 7.0 to 20.0' }) : mock.json([])),
    })
    const app = shown({ entity: 'climate.heatpump' })
    at(NOW, () => get(app, makeContext()))
    onEvent(app, button('next'))
    const tree = expand(at(NOW + 3000, () => get(app, makeContext())))
    expect(textOf(tree)).toContain('Accepted range is 7.0 to 20.0')
    expect(textOf(tree)).toContain('Try again')
    // Not sent again by itself.
    at(NOW + 9000, () => get(app, makeContext()))
    expect(urls(http).filter((u: string) => u.endsWith('set_temperature')).length).toBe(1)
    refuse = false
    press(tree, 'Try again')
    at(NOW + 10000, () => get(app, makeContext()))
    expect(urls(http).filter((u: string) => u.endsWith('set_temperature')).length).toBe(2)
  })

  it('shows a change Home Assistant took without the new state as sent, and reads it again soon', () => {
    const states = house()
    const http = ha({ 'set_temperature': () => mock.json([]) }, states)
    const app = shown({ entity: 'climate.heatpump' })
    at(NOW, () => get(app, makeContext()))
    onEvent(app, button('next'))
    const tree = expand(at(NOW + 3000, () => get(app, makeContext())))
    expect(textOf(tree)).toContain('Waiting for the thermostat')
    expect(textOf(tree)).toContain('20.5')
    expect(app.nextSleep).toBeLessThan(6)
    states['climate.heatpump'].attributes.temperature = 20.5
    const later = expand(at(NOW + 8100, () => get(app, makeContext())))
    expect(urls(http).filter((u: string) => u.startsWith('GET /api/states')).length).toBe(2)
    expect(textOf(later)).not.toContain('Waiting for the thermostat')
  })

  it('sets a mode, a preset or a fan speed tapped on the screen', () => {
    const http = ha()
    const app = shown({ entity: 'climate.hvac' })
    press(expand(at(NOW, () => get(app, makeContext()))), 'Fan only')
    at(NOW + 1000, () => get(app, makeContext()))
    const call = http.calls.find(([url]: any) => url.endsWith('/set_hvac_mode'))
    expect(JSON.parse(call[1].body)).toEqual({ entity_id: 'climate.hvac', hvac_mode: 'fan_only' })
    press(expand(at(NOW + 1100, () => get(app, makeContext()))), 'On high')
    press(expand(at(NOW + 1200, () => get(app, makeContext()))), 'Auto low')
    at(NOW + 1300, () => get(app, makeContext()))
    expect(app.state.last.c.fan).toBe('auto_low')
  })
})

describe('the settings, for a frame with nothing to press', () => {
  it('sets a temperature and its mode in one call, says so and empties the fields', () => {
    const http = ha()
    const app = shown({ entity: 'climate.hvac', setTo: '23', mode: 'heat' })
    const tree = expand(at(NOW, () => get(app, makeContext())))
    const calls = http.calls.filter(([url]: any) => url.includes('/services/'))
    expect(calls.length).toBe(1)
    expect(JSON.parse(calls[0][1].body)).toEqual({ entity_id: 'climate.hvac', temperature: 23, hvac_mode: 'heat' })
    expect(app.state.setTo).toBe('')
    expect(app.state.mode).toBe('')
    expect(textOf(tree)).toContain('From the settings: set to 23°, Heat.')
  })

  it('sets both ends of a range, and a preset', () => {
    const http = ha()
    const app = shown({ entity: 'climate.ecobee', setTo: '66 - 75', preset: 'Away' })
    at(NOW, () => get(app, makeContext()))
    const calls = http.calls.filter(([url]: any) => url.includes('/services/')).map(([url, o]: any) => [url.split('/').pop(), JSON.parse(o.body)])
    expect(calls).toEqual([
      ['set_temperature', { entity_id: 'climate.ecobee', target_temp_low: 66, target_temp_high: 75 }],
      ['set_preset_mode', { entity_id: 'climate.ecobee', preset_mode: 'away' }],
    ])
    expect(app.state.last.c).toMatchObject({ lo: 66, hi: 75, preset: 'away' })
  })

  it('names what it could not do, does nothing else for it, and still empties the field', () => {
    const http = ha()
    const app = shown({ entity: 'climate.hvac', preset: 'eco', fan: 'ON HIGH' })
    const tree = expand(at(NOW, () => get(app, makeContext())))
    expect(textOf(tree)).toContain('Hvac has no presets')
    expect(JSON.parse(http.calls.find(([url]: any) => url.endsWith('/set_fan_mode'))[1].body).fan_mode).toBe('on_high')
    expect(app.state.preset).toBe('')
    expect(app.state.fan).toBe('')
  })

  it('needs a thermostat to show first', () => {
    const http = ha()
    const app = shown({ setTo: '21' })
    const tree = expand(at(NOW, () => get(app, makeContext())))
    expect(textOf(tree)).toContain('Pick one in the Thermostat setting first')
    expect(urls(http).some((u: string) => u.includes('/services/'))).toBe(false)
    expect(app.state.setTo).toBe('')
  })

  it('follows the Thermostat setting when it changes, over a pick made on the frame', () => {
    ha()
    const app = shown({ entity: 'climate.hvac', seenEntity: 'climate.hvac', picked: 'climate.heatpump' })
    expect(textOf(expand(at(NOW, () => get(app, makeContext()))))).toContain('HeatPump')
    app.state = { ...app.state, entity: 'climate.ecobee' }
    expect(textOf(expand(at(NOW + 1000, () => get(app, makeContext()))))).toContain('Ecobee')
    expect(app.state.picked).toBe('')
  })
})

describe('when it goes wrong', () => {
  it('says the token was refused', () => {
    ha()
    const app = makeApp({ state: { entity: 'climate.hvac' }, settings: { homeAssistant: { url: 'http://homeassistant.local:8123', accessToken: 'old' } } })
    const tree = expand(at(NOW, () => get(app, makeContext())))
    expect(textOf(tree)).toContain('refused the token')
  })

  it('asks for Local network access when the frame may not reach the house', () => {
    mock.httpRequest(() => ({ status: 0, error: 'Local network access is off for this frame (network.allowLocalNetworkAccess)' }))
    const tree = expand(at(NOW, () => get(shown({ entity: 'climate.hvac' }), makeContext())))
    expect(textOf(tree)).toContain('Turn on Local network access')
    expect(textOf(tree)).toContain('Home Assistant Cloud')
  })

  it('says Home Assistant is out of reach, and keeps the last reading on the screen when it was there before', () => {
    const http = ha()
    const app = shown({ entity: 'climate.hvac' })
    at(NOW, () => get(app, makeContext()))
    mock.httpRequest(() => ({ status: 0, error: 'HTTP request failed: http://homeassistant.local:8123' }))
    const tree = expand(at(NOW + 200000, () => get(app, makeContext())))
    expect(textOf(tree)).toContain('Could not reach Home Assistant at http://homeassistant.local:8123. Check that it is on')
    expect(textOf(tree)).toContain('Cooling to')
    expect(http.calls.length).toBe(2)
  })
})

describe('the rules', () => {
  it('steps onto the grid, within the thermostat\'s limits', () => {
    expect(stepped(21.3, 1, 0.5, 7, 35)).toBe(21.5)
    expect(stepped(21.3, -1, 0.5, 7, 35)).toBe(21)
    expect(stepped(35, 1, 0.5, 7, 35)).toBe(35)
    expect(stepOf(climateOf(house()['climate.ecobee'], NOW), '°F')).toBe(1)
    expect(stepOf(climateOf(house()['climate.heatpump'], NOW), '°C')).toBe(0.5)
    expect(movedRange(20, 21, 'lo', 1, { step: 0.5, min: 7, max: 35, gap: 1 })).toEqual({ lo: 20.5, hi: 21.5 })
  })

  it('reads a temperature or a range as people write them', () => {
    expect(parseTarget('21,5°')).toEqual({ one: 21.5 })
    expect(parseTarget('19-24')).toEqual({ lo: 19, hi: 24 })
    expect(parseTarget('24 to 19.5')).toEqual({ lo: 19.5, hi: 24 })
    expect(parseTarget('warm')).toBe(null)
    expect(matchChoice('on low', ['on_low', 'auto_low'])).toBe('on_low')
    expect(matchChoice('Eco', ['home', 'eco'])).toBe('eco')
    expect(matchChoice('boost', ['home', 'eco'])).toBe('')
  })

  it('names the address in a problem, never a path or the token', () => {
    const server = { url: 'https://ha.example.net:8123/some/path', token: 'secret-token' }
    const problem = problemOf(server, { status: 401 })
    expect(problem.text).toContain('https://ha.example.net:8123')
    expect(problem.text).not.toContain('secret-token')
    expect(problem.text).not.toContain('/some/path')
  })
})
