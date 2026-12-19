// Talking to a Philips Hue Bridge on the frame's network: finding it,
// pairing with it by its round link button, and its local API (the "v1"
// API, /api/<key>/...), which every Hue Bridge still serves and Hue-compatible
// bridges (diyHue, a deCONZ gateway) speak too.
//
// Pairing is the bridge's own: an app asks it for a key (POST /api) and the
// bridge says "link button not pressed" (error 101) until someone pressed the
// round button on it in the last 30 seconds; then it answers with a key that
// is the app's from then on. No account and no password. The key is the
// scene's secret field `pairing`, and it is shown in the Hue app (Settings,
// Apps) as "frameos", where it can be removed.
//
// The frame talks to the bridge over plain HTTP. The bridge's HTTPS
// certificate is signed by Philips' own authority for its bridges, not one a
// frame (or any browser) trusts, so a frame cannot check it; the newer CLIP
// API ("v2") is HTTPS only for that reason. Newer bridge software is closing
// HTTP too: such a bridge answers "HTTP access is blocked", and the scene
// says so (`blocked`). An address typed as https://... is used as it is (a
// bridge behind a proxy with a certificate the frame trusts).
//
// Nothing goes through a FrameOS server: every request is the frame's own,
// on its network. Philips' discovery service is asked once, when no address
// is set, and again only when the bridge it named stops answering.

export const DISCOVERY = 'https://discovery.meethue.com/'
// What the bridge lists this frame as: "<app>#<device>", 40 characters at most.
export const DEVICE_TYPE = 'frameos#frame'

// ---------------------------------------------------------------- what is kept

// What a render wrote: frameos.setState shows in app.state at the next
// render, so within one the newest is read from here.
let fresh: Record<string, any> = {}
export function beginRender() {
  fresh = {}
}
export function keptJson<T>(app, key: string): T {
  let value = key in fresh ? fresh[key] : app.state[key]
  if (typeof value === 'string') {
    try {
      value = value ? JSON.parse(value) : null
    } catch (e) {
      value = null
    }
  }
  return (value && typeof value === 'object' ? value : {}) as T
}
export function keptText(app, key: string): string {
  const value = key in fresh ? fresh[key] : app.state[key]
  return value === undefined || value === null ? '' : String(value).trim()
}
export function keep(key: string, value: any) {
  fresh[key] = value
  frameos.setState(key, value)
}

// ---------------------------------------------------------------- requests

export type Reply = { status: number; data?: any; error?: string }

export function request(method: string, url: string, body?: any, timeoutMs = 6000): Reply {
  const answer = frameos.httpRequest(url, {
    method,
    headers: body === undefined ? { Accept: 'application/json' } : { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    timeoutMs,
  })
  if (!answer || !answer.status) return { status: 0, error: String((answer && answer.error) || 'no answer') }
  let data: any = null
  try {
    data = answer.body ? JSON.parse(answer.body) : null
  } catch (e) {
    data = null
  }
  return { status: answer.status, data }
}

// The first error in a bridge's answer ([{"error": {type, address,
// description}}]), or null.
export function hueError(data: any): { type: number; description: string } | null {
  const list = Array.isArray(data) ? data : []
  for (const item of list) {
    if (item && item.error) return { type: Number(item.error.type) || 0, description: String(item.error.description || '') }
  }
  return null
}

// Why the bridge could not be used, in kinds the screens tell apart.
// `lan`: a cloud-managed frame with Local network access off; `blocked`: a
// bridge that no longer answers over HTTP; `unreachable`: nothing answered;
// `unpaired`: the bridge no longer knows the key; `bridge`: it answered
// with an error.
export type Problem = { kind: 'lan' | 'blocked' | 'unreachable' | 'unpaired' | 'bridge'; detail: string }

export function problemOf(reply: Reply): Problem | null {
  const error = hueError(reply.data)
  if (reply.status === 0) {
    const text = reply.error || ''
    if (/^Local network access is off/i.test(text)) return { kind: 'lan', detail: text }
    // Sent on to HTTPS, where the bridge's certificate is not one the frame trusts.
    if (/certif|ssl|tls|handshake/i.test(text)) return { kind: 'blocked', detail: text }
    return { kind: 'unreachable', detail: text }
  }
  if (reply.status === 403 || (reply.status >= 300 && reply.status < 400) || (error && /http access/i.test(error.description)))
    return { kind: 'blocked', detail: error ? error.description : `HTTP ${reply.status}` }
  if (error && error.type === 1) return { kind: 'unpaired', detail: error.description }
  if (error) return { kind: 'bridge', detail: error.description || `error ${error.type}` }
  if (reply.status === 429 || reply.status === 503) return { kind: 'bridge', detail: 'the bridge is busy' }
  if (reply.status < 200 || reply.status >= 300) return { kind: 'bridge', detail: `HTTP ${reply.status}` }
  return null
}

// ---------------------------------------------------------------- finding it

// The bridge's address as the Bridge address setting says it: an IP address
// or a name, with a port or a scheme if it needs one.
export function addressOf(text: string): { base: string; label: string } | null {
  let rest = String(text || '').trim()
  if (!rest) return null
  let scheme = 'http'
  const given = /^(https?):\/\//i.exec(rest)
  if (given) {
    scheme = given[1].toLowerCase()
    rest = rest.slice(given[0].length)
  }
  const host = rest.split('/')[0].trim()
  if (!host || /\s/.test(host)) return null
  return { base: `${scheme}://${host}`, label: host }
}

// What Philips' discovery service said: the bridges it knows behind the
// frame's internet connection. It answers few requests a client (a dozen in
// some minutes), so the answer is kept and not asked again each render.
export type Found = { at: number; bridges?: { ip: string; id: string }[]; none?: boolean; problem?: string }

export function discover(now: number): Found {
  const reply = request('GET', DISCOVERY, undefined, 10000)
  if (reply.status === 429) return { at: now, problem: "Philips' bridge finder asks the frame to wait a while." }
  if (reply.status !== 200 || !Array.isArray(reply.data)) {
    const lan = problemOf(reply)
    return { at: now, problem: reply.status ? `Philips' bridge finder answered HTTP ${reply.status}.` : `Could not reach Philips' bridge finder: ${lan ? lan.detail : reply.error}` }
  }
  const bridges = reply.data
    .filter((each) => each && typeof each.internalipaddress === 'string' && each.internalipaddress)
    .slice(0, 4)
    .map((each) => {
      // A bridge's port 443 is its HTTPS, which the frame cannot use: it
      // takes HTTP on port 80. Any other port is kept (a bridge stand-in).
      const port = Number(each.port)
      const ip = String(each.internalipaddress) + (port && port !== 443 && port !== 80 ? `:${port}` : '')
      return { ip, id: String(each.id || '') }
    })
  return bridges.length ? { at: now, bridges } : { at: now, none: true }
}

// The bridge's name and kind, from its open config (no key needed).
export function bridgeInfo(base: string): { name?: string; model?: string; problem?: Problem } {
  const reply = request('GET', `${base}/api/config`)
  const problem = problemOf(reply)
  if (problem) return { problem }
  return { name: String(reply.data?.name || 'Hue Bridge'), model: String(reply.data?.modelid || '') }
}

// ---------------------------------------------------------------- pairing

// One ask for a key: `key` once the button was pressed, `waiting` until then.
export function askForKey(base: string): { key?: string; waiting?: boolean; problem?: Problem } {
  const reply = request('POST', `${base}/api`, { devicetype: DEVICE_TYPE })
  const error = hueError(reply.data)
  if (error && error.type === 101) return { waiting: true }
  const list = Array.isArray(reply.data) ? reply.data : []
  const key = list.length && list[0] && list[0].success ? list[0].success.username : ''
  if (key) return { key: String(key) }
  const problem = problemOf(reply)
  // A 101 is the only answer that means "not yet"; type 1 here is no user to
  // lose, so it is the bridge's own word.
  if (problem && problem.kind === 'unpaired') return { problem: { kind: 'bridge', detail: problem.detail } }
  return { problem: problem || { kind: 'bridge', detail: 'the bridge gave no key' } }
}

// ---------------------------------------------------------------- reading

// A light as the scene keeps it. `k` its kind: "c" color (and white), "t" a
// white of any temperature, "d" dims only, "p" a plug (on and off only). `m`
// the color mode, `x`/`y` or `ct` the color, `b` the brightness 1 to 254,
// `r` whether the bridge reaches it.
export type Light = { n: string; k: string; on: boolean; b: number; m: string; x?: number; y?: number; ct?: number; r: boolean }
// A room or a zone: `t` "Room" or "Zone", `c` its class (Living room,
// Bedroom...), `l` its lights, `on` some on, `all` every one on.
export type Group = { n: string; t: string; c: string; l: string[]; on: boolean; all: boolean }
export type Reading = { at: number; groups: Record<string, Group>; order: string[]; lights: Record<string, Light> }

export type Api = { base: string; key: string }
const url = (api: Api, path: string) => `${api.base}/api/${api.key}/${path}`

const byNumber = (a: string, b: string) => (Number(a) || 0) - (Number(b) || 0) || (a < b ? -1 : a > b ? 1 : 0)

export function lightOf(raw: any): Light {
  const state = raw?.state || {}
  const xy = Array.isArray(state.xy) && state.xy.length === 2 ? state.xy : null
  const kind = xy ? 'c' : typeof state.ct === 'number' ? 't' : typeof state.bri === 'number' ? 'd' : 'p'
  const mode = kind === 'c' ? (state.colormode === 'ct' && typeof state.ct === 'number' ? 'ct' : 'xy') : kind === 't' ? 'ct' : ''
  const light: Light = {
    n: String(raw?.name || 'Light'),
    k: kind,
    on: state.on === true,
    b: typeof state.bri === 'number' ? state.bri : 254,
    m: mode,
    r: state.reachable !== false,
  }
  if (mode === 'xy' && xy) {
    light.x = Number(xy[0])
    light.y = Number(xy[1])
  }
  if (mode === 'ct') light.ct = Number(state.ct)
  return light
}

// The rooms and zones and every light: two requests.
export function readHome(api: Api, now: number): { reading?: Reading; problem?: Problem } {
  const groups = request('GET', url(api, 'groups'))
  const groupsProblem = problemOf(groups)
  if (groupsProblem) return { problem: groupsProblem }
  const lights = request('GET', url(api, 'lights'))
  const lightsProblem = problemOf(lights)
  if (lightsProblem) return { problem: lightsProblem }
  const reading: Reading = { at: now, groups: {}, order: [], lights: {} }
  const rawLights = lights.data && typeof lights.data === 'object' ? lights.data : {}
  for (const id of Object.keys(rawLights)) reading.lights[id] = lightOf(rawLights[id])
  const rawGroups = groups.data && typeof groups.data === 'object' ? groups.data : {}
  const rooms: string[] = []
  const zones: string[] = []
  for (const id of Object.keys(rawGroups).sort(byNumber)) {
    const raw = rawGroups[id] || {}
    // Rooms and zones are what the Hue app shows; an entertainment area or a
    // group an app made for itself is not.
    if (raw.type !== 'Room' && raw.type !== 'Zone') continue
    reading.groups[id] = {
      n: String(raw.name || `Room ${id}`),
      t: raw.type,
      c: String(raw.class || ''),
      l: (Array.isArray(raw.lights) ? raw.lights : []).map(String).filter((each) => each in reading.lights),
      on: raw.state?.any_on === true,
      all: raw.state?.all_on === true,
    }
    ;(raw.type === 'Room' ? rooms : zones).push(id)
  }
  reading.order = rooms.concat(zones)
  return { reading }
}

// ---------------------------------------------------------------- scenes

// A scene of a room or zone. `u` when it last changed (its look is read
// again then), `c` its colors, `s` what it sets each light to, compactly:
// [light, on, bri, mode, x or ct, y].
export type SceneLight = [string, number, number, string, number, number]
export type Scene = { n: string; g: string; u: string; c?: string[]; s?: SceneLight[] }

// Every scene of the rooms and zones the scene knows (GET /scenes, which
// leaves the lights' settings out).
export function readScenes(api: Api, groups: Record<string, Group>, old: Record<string, Scene>): { scenes?: Record<string, Scene>; problem?: Problem } {
  const reply = request('GET', url(api, 'scenes'), undefined, 10000)
  const problem = problemOf(reply)
  if (problem) return { problem }
  const raw = reply.data && typeof reply.data === 'object' ? reply.data : {}
  const scenes: Record<string, Scene> = {}
  for (const id of Object.keys(raw)) {
    const each = raw[id] || {}
    // A scene an app made to use once (recycle) is not one of the person's.
    if (each.type !== 'GroupScene' || each.recycle === true || !(String(each.group) in groups)) continue
    const scene: Scene = { n: String(each.name || 'Scene'), g: String(each.group), u: String(each.lastupdated || '') }
    const before = old[id]
    if (before && before.u === scene.u && before.c) {
      scene.c = before.c
      scene.s = before.s
    }
    scenes[id] = scene
  }
  return { scenes }
}

// One scene's lights (GET /scenes/<id>, its `lightstates`), kept compactly.
export function readSceneLights(api: Api, id: string): { lights?: SceneLight[]; problem?: Problem } {
  const reply = request('GET', url(api, `scenes/${id}`))
  const problem = problemOf(reply)
  if (problem) return { problem }
  const states = reply.data?.lightstates || {}
  const lights: SceneLight[] = []
  for (const light of Object.keys(states).sort(byNumber).slice(0, 16)) {
    const state = states[light] || {}
    const xy = Array.isArray(state.xy) && state.xy.length === 2 ? state.xy : null
    const bri = typeof state.bri === 'number' ? state.bri : 254
    if (xy) lights.push([light, state.on === false ? 0 : 1, bri, 'xy', Number(xy[0]), Number(xy[1])])
    else if (typeof state.ct === 'number') lights.push([light, state.on === false ? 0 : 1, bri, 'ct', state.ct, 0])
    else lights.push([light, state.on === false ? 0 : 1, bri, '', 0, 0])
  }
  return { lights }
}

// ---------------------------------------------------------------- changing

// Whether a change went through: the bridge answers each part
// ([{"success": ...}] or [{"error": ...}]).
function changed(reply: Reply): { ok: boolean; problem?: Problem } {
  const problem = problemOf(reply)
  return problem ? { ok: false, problem } : { ok: true }
}

// Sets a room or a zone (group 0 is every light): on, bri, ct, xy, scene.
export function setGroup(api: Api, group: string, body: Record<string, any>) {
  return changed(request('PUT', url(api, `groups/${group}/action`), body))
}
export function setLight(api: Api, light: string, body: Record<string, any>) {
  return changed(request('PUT', url(api, `lights/${light}/state`), body))
}
