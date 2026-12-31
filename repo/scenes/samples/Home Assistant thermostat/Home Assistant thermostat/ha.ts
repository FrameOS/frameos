// Talking to Home Assistant: where it is, the few requests the thermostat
// makes, and what their answers mean.
//
// The address and the access token are the FrameOS account's Home Assistant
// settings (frameos.getSetting, the "homeAssistant" namespace this app's
// config.json asks for). Every request goes straight from the frame to Home
// Assistant's REST API (https://developers.home-assistant.io/docs/api/rest/):
//
//   POST /api/template                        every thermostat in one small answer
//   GET  /api/states/<entity_id>              one thermostat
//   POST /api/services/climate/<service>      set_temperature, set_hvac_mode,
//                                             set_preset_mode, set_fan_mode
//   GET  /api/config                          the unit, only for a Home Assistant
//                                             too old to say it on the entity
//
// Never GET /api/states: it lists every entity of the house, megabytes on a
// big one. A service call answers the states it changed, so a change needs no
// read after it.

export type Server = { url: string; token: string }

// The account's Home Assistant, or null when either half is missing.
export function serverOf(state: any): Server | null {
  // Typed into the scene's settings, else the owner's saved ones. The saved
  // token goes to the saved address alone, never to one typed here.
  const typed = String(state.url || '').trim()
  let url = String(typed || frameos.getSetting('homeAssistant', 'url') || '').trim()
  const token = String(state.accessToken || (typed ? '' : frameos.getSetting('homeAssistant', 'accessToken')) || '').trim()
  if (!url || !token) return null
  if (!/^https?:\/\//i.test(url)) url = `http://${url}`
  url = url.replace(/\/+$/, '').replace(/\/api$/, '')
  return { url, token }
}

// scheme://host:port, for words on the screen: never a path or a token.
export const originOf = (url: string) => (/^[a-z]+:\/\/[^/?#]+/i.exec(url) || [url])[0]

// An address only the home network knows: a private IP, .local, a bare name.
export function isLocal(origin: string) {
  const host = origin.replace(/^[a-z]+:\/\//i, '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase()
  return (
    /^(10|127)\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host) || /^169\.254\./.test(host) ||
    host.endsWith('.local') || host.endsWith('.lan') || host.endsWith('.home.arpa') || !host.includes('.') || /^f[cd][0-9a-f]{2}:/.test(host) || host === '::1'
  )
}

export type Reply = { status: number; data?: any; text?: string; error?: string }

export function request(server: Server, method: string, path: string, body?: any): Reply {
  const reply = frameos.httpRequest(server.url + path, {
    method,
    headers: {
      Authorization: `Bearer ${server.token}`,
      Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    timeoutMs: 10000,
  })
  if (!reply || !reply.status) return { status: 0, error: String((reply && reply.error) || 'no answer') }
  const text = typeof reply.body === 'string' ? reply.body : ''
  let data: any = undefined
  try {
    data = text ? JSON.parse(text) : null
  } catch (e) {
    data = undefined
  }
  return { status: reply.status, data, text }
}

// ---------------------------------------------------------------- what went wrong

export type Problem = { kind: 'token' | 'admin' | 'lan' | 'network' | 'gone' | 'refused' | 'other'; text: string; short: string }

// What a failed answer means, in words for the person at the frame.
export function problemOf(server: Server, reply: Reply): Problem {
  const where = originOf(server.url)
  if (reply.status === 401 || reply.status === 403)
    return {
      kind: 'token',
      text: `Home Assistant at ${where} did not take the access token. Make a new one in your Home Assistant profile (Security, Long-lived access tokens) and paste it into FrameOS's Home Assistant settings.`,
      short: 'Token refused',
    }
  if (!reply.status) {
    const error = reply.error || ''
    if (/local network access is off/i.test(error))
      return {
        kind: 'lan',
        text: `This frame may not reach ${where} on your home network. Turn on Local network access in the frame's settings, or give FrameOS a Home Assistant address that works from anywhere (Home Assistant Cloud's, say).`,
        short: 'Local network blocked',
      }
    // The runtime's words without the address (it is said once already), and
    // none when they say nothing more than that it failed.
    const why = error.replace(/https?:\/\/\S+/g, '').replace(/[\s:.]+$/, '').trim()
    const said = why && !/^(HTTP )?request failed$/i.test(why) && why !== 'no answer' ? ` (${why})` : ''
    const home = isLocal(where)
      ? " On a frame managed by FrameOS Cloud, Local network access has to be on in the frame's settings to reach it."
      : ''
    return { kind: 'network', text: `Could not reach Home Assistant at ${where}${said}. Check that it is on and that the address is right.${home}`, short: 'No connection' }
  }
  if (reply.status === 404) return { kind: 'gone', text: 'Home Assistant does not know that thermostat.', short: 'Not found' }
  // Home Assistant says why a change was refused in `message`: a temperature
  // out of range, a mode the thermostat does not have.
  const message = String((reply.data && reply.data.message) || '').slice(0, 140)
  if (reply.status === 400 && message) return { kind: 'refused', text: message, short: 'Refused' }
  return {
    kind: 'other',
    text: `Home Assistant answered HTTP ${reply.status}${message ? `: ${message}` : ''}.`,
    short: `HTTP ${reply.status}`,
  }
}

// ---------------------------------------------------------------- a thermostat

// What the scene keeps of a climate entity: only what it draws.
// Temperatures are in Home Assistant's unit, as it sends them (it converts
// every thermostat to the unit system of the house).
export type Climate = {
  id: string
  name: string
  mode: string // the state: off, heat, cool, heat_cool, auto, dry, fan_only, unavailable, unknown
  t: number | null // the room
  one: number | null // one set point
  lo: number | null // a range: heat to
  hi: number | null // and cool to
  min: number
  max: number
  step: number // 0: Home Assistant did not say
  modes: string[]
  action: string
  preset: string
  presets: string[]
  fan: string
  fans: string[]
  h: number | null // humidity in the room
  ht: number | null // humidity it is set to
  unit: string // "°C", "°F", or "" when Home Assistant did not say
  at: number
}

const num = (value: any) => (typeof value === 'number' && Number.isFinite(value) ? value : null)
const words = (list: any, most: number) => (Array.isArray(list) ? list.slice(0, most).map((each) => String(each)) : [])

export function climateOf(entity: any, now: number): Climate {
  const a = (entity && entity.attributes) || {}
  const id = String((entity && entity.entity_id) || '')
  return {
    id,
    name: String(a.friendly_name || id.replace(/^climate\./, '').replace(/_/g, ' ')),
    mode: String((entity && entity.state) || 'unknown'),
    t: num(a.current_temperature),
    one: num(a.temperature),
    lo: num(a.target_temp_low),
    hi: num(a.target_temp_high),
    min: num(a.min_temp) ?? 7,
    max: num(a.max_temp) ?? 35,
    step: num(a.target_temp_step) || 0,
    modes: words(a.hvac_modes, 8),
    action: String(a.hvac_action || ''),
    preset: String(a.preset_mode || ''),
    presets: words(a.preset_modes, 12),
    fan: String(a.fan_mode || ''),
    fans: words(a.fan_modes, 12),
    h: num(a.current_humidity),
    ht: num(a.humidity),
    unit: String(a.temperature_unit || ''),
    at: now,
  }
}

// One thermostat's state.
export function readClimate(server: Server, id: string, now: number): { climate?: Climate; problem?: Problem } {
  const reply = request(server, 'GET', `/api/states/${encodeURIComponent(id)}`)
  if (reply.status === 200 && reply.data && reply.data.entity_id) return { climate: climateOf(reply.data, now) }
  return { problem: problemOf(server, reply) }
}

// The unit of the house, for a Home Assistant older than the climate
// entity's own `temperature_unit` (GET /api/config, read once a week).
export function readUnit(server: Server): { unit?: string; problem?: Problem } {
  const reply = request(server, 'GET', '/api/config')
  const unit = reply.data && reply.data.unit_system && reply.data.unit_system.temperature
  if (reply.status === 200 && unit) return { unit: String(unit) }
  return { problem: problemOf(server, reply) }
}

// ---------------------------------------------------------------- every thermostat

// A thermostat as the tiles show it.
export type Tile = {
  id: string
  name: string
  area: string
  mode: string
  t: number | null
  one: number | null
  lo: number | null
  hi: number | null
  action: string
  unit: string
}

// Every climate entity with its name, area, state and temperatures, as rows
// of JSON written by Home Assistant itself: one request of a few hundred
// bytes, where GET /api/states would bring the whole house. Rendering a
// template takes an administrator's token.
export const LIST_TEMPLATE = [
  '{%- set ns = namespace(rows=[]) -%}',
  '{%- for s in states.climate -%}{%- if loop.index <= 40 -%}',
  '{%- set ns.rows = ns.rows + [[s.entity_id, s.name, area_name(s.entity_id) or "", s.state,',
  ' state_attr(s.entity_id, "current_temperature"), state_attr(s.entity_id, "temperature"),',
  ' state_attr(s.entity_id, "target_temp_low"), state_attr(s.entity_id, "target_temp_high"),',
  ' state_attr(s.entity_id, "hvac_action") or "", state_attr(s.entity_id, "temperature_unit") or ""]] -%}',
  '{%- endif -%}{%- endfor -%}',
  '{{ ns.rows | to_json }}',
].join('\n')

export function tileOf(row: any[]): Tile {
  return {
    id: String(row[0] || ''),
    name: String(row[1] || row[0] || ''),
    area: String(row[2] || ''),
    mode: String(row[3] || 'unknown'),
    t: num(row[4]),
    one: num(row[5]),
    lo: num(row[6]),
    hi: num(row[7]),
    action: String(row[8] || ''),
    unit: String(row[9] || ''),
  }
}

export function listClimates(server: Server): { tiles?: Tile[]; problem?: Problem } {
  const reply = request(server, 'POST', '/api/template', { template: LIST_TEMPLATE })
  if (reply.status === 200 && Array.isArray(reply.data)) return { tiles: reply.data.filter(Array.isArray).map(tileOf).filter((tile) => tile.id) }
  if (reply.status === 401 || reply.status === 403) {
    // The template is for administrators: a token that reads states still
    // works for one thermostat named in the settings.
    const check = request(server, 'GET', '/api/')
    if (check.status === 200)
      return {
        problem: {
          kind: 'admin',
          text: "The access token belongs to a Home Assistant user who is not an administrator, so the frame cannot list the thermostats. Name one in this scene's Thermostat setting (its entity id, like climate.living_room), or use an administrator's token.",
          short: 'Name a thermostat',
        },
      }
  }
  return { problem: problemOf(server, reply) }
}

// ---------------------------------------------------------------- changes

// Calls climate.<service> for one thermostat. Home Assistant answers the
// states the call changed: the thermostat's own when it took the change at
// once, nothing when it was already so or the device answers later.
export function callClimate(server: Server, service: string, data: Record<string, any>, now: number): { ok: boolean; climate?: Climate; problem?: Problem } {
  const reply = request(server, 'POST', `/api/services/climate/${service}`, data)
  if (reply.status < 200 || reply.status >= 300) return { ok: false, problem: problemOf(server, reply) }
  const changed = Array.isArray(reply.data) ? reply.data.find((state) => state && state.entity_id === data.entity_id) : null
  return { ok: true, climate: changed ? climateOf(changed, now) : undefined }
}
