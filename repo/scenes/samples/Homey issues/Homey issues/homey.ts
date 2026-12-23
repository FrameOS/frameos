// What the scene knows of a Homey, with nothing drawn: reading its devices
// (and apps), what counts as a problem, and the ignore list.

export type Homey = { base: string; key: string }
type Reply = { status: number; body: string; error: string }

export function homeyOf(app): Homey | null {
  let base = String(app.state.homeyAddress || '').trim().replace(/\/+$/, '')
  const key = String(app.state.apiKey || '').trim()
  if (!base || !key) return null
  if (!/^https?:\/\//i.test(base)) base = `http://${base}`
  return { base, key }
}

function read(homey: Homey, path: string): Reply {
  const reply = frameos.httpRequest(homey.base + path, {
    headers: { Authorization: `Bearer ${homey.key}`, Accept: 'application/json' },
    timeoutMs: 15000,
  })
  if (!reply.status) return { status: 0, body: '', error: reply.error || 'no answer' }
  return { status: reply.status, body: reply.body || '', error: reply.status >= 400 ? `HTTP ${reply.status}` : '' }
}

function problemText(homey: Homey, reply: Reply) {
  if (reply.status === 401) return "Homey refused the API key. Check the scene's Homey API key setting."
  if (reply.status === 403) return 'The API key may not view devices and zones. Allow both in Homey (Settings, API keys).'
  if (reply.error.startsWith('Local network access is off'))
    return `${reply.error}. Turn it on in the frame's settings to reach ${homey.base}.`
  if (!reply.status) return `Could not reach Homey at ${homey.base}: ${reply.error}`
  return `Homey answered ${reply.error}`
}

// Calls fn with the text of each object in {"id1": {...}, "id2": {...}}: a big
// home's device list is hundreds of KB, and parsed whole many times that.
export function eachEntry(body: string, fn: (text: string) => void) {
  let depth = 0
  let start = -1
  for (let i = 0; i < body.length; i++) {
    const c = body.charCodeAt(i)
    if (c === 34) {
      // A string: jump to its closing quote, past escaped ones.
      let end = i
      for (;;) {
        end = body.indexOf('"', end + 1)
        if (end < 0) return
        let slashes = 0
        while (body.charCodeAt(end - 1 - slashes) === 92) slashes++
        if (slashes % 2 === 0) break
      }
      i = end
    } else if (c === 123 || c === 91) {
      depth++
      if (depth === 2 && c === 123) start = i
    } else if (c === 125 || c === 93) {
      if (depth === 2 && c === 125 && start >= 0) {
        fn(body.slice(start, i + 1))
        start = -1
      }
      depth--
    }
  }
}

// ---------------------------------------------------------------- what is kept

// What the rules below need of a device, and no more. `heard` is when Homey
// last heard from it (0: it never says), `steady` whether silence means
// something: Homey tracks when it was last seen, or it measures things, which
// it reports whether or not anybody touches it.
export type Device = {
  id: string; name: string; zone: string; heard: number; steady: boolean
  off?: string; warn?: string; starting?: boolean
  battery?: number; batteryAlarm?: boolean; cells?: string; alarms?: string[]
}
export type Crash = { id: string; name: string; why: string }
export type Found = { at: number; devices: Device[]; zones: Record<string, string>; apps: Crash[]; appsUnread: boolean }

const timeOf = (value: any): number => {
  const at = typeof value === 'number' ? value : value ? Date.parse(String(value)) : 0
  return Number.isFinite(at) ? at : 0
}

// "AAA ×2" out of ["AAA", "AAA"], where the device's driver says.
export function cellsOf(batteries: any): string {
  if (!Array.isArray(batteries) || !batteries.length) return ''
  const first = String(batteries[0])
  if (first === 'INTERNAL') return 'rechargeable'
  return batteries.length > 1 ? `${first} ×${batteries.length}` : first
}

export function slimDevice(raw: any): Device {
  const caps = raw.capabilitiesObj || {}
  let heard = timeOf(raw.lastSeenAt)
  let steady = heard > 0
  const alarms: string[] = []
  const device: Device = { id: String(raw.id), name: String(raw.name || 'Unnamed device'), zone: String(raw.zone || ''), heard: 0, steady: false }
  for (const id in caps) {
    const cap = caps[id]
    if (!cap) continue
    const base = id.split('.')[0]
    heard = Math.max(heard, timeOf(cap.lastUpdated))
    if (/^(measure|meter)_/.test(base) && base !== 'measure_battery') steady = true
    if (base === 'measure_battery' && typeof cap.value === 'number')
      device.battery = Math.min(device.battery ?? 100, cap.value)
    if (base === 'alarm_battery') device.batteryAlarm = device.batteryAlarm || cap.value === true
    else if (ALARMS[base] && cap.value === true && !alarms.includes(base)) alarms.push(base)
  }
  device.heard = heard
  device.steady = steady
  if (alarms.length) device.alarms = alarms
  if (raw.available === false) device.off = String(raw.unavailableMessage || '').slice(0, 160)
  else if (raw.ready === false) device.starting = true
  if (raw.warningMessage) device.warn = String(raw.warningMessage).slice(0, 160)
  const cells = cellsOf(raw.energyObj?.batteries || raw.energy?.batteries)
  if (cells) device.cells = cells
  return device
}

// Reads it all. Answers what stopped it, or ''.
export function readHomey(homey: Homey, wantApps: boolean): { found: Found | null; problem: string } {
  const zones: Record<string, string> = {}
  let reply = read(homey, '/api/manager/zones/zone/')
  if (reply.status !== 200) return { found: null, problem: problemText(homey, reply) }
  eachEntry(reply.body, (text) => {
    const zone = JSON.parse(text)
    zones[zone.id] = String(zone.name || '')
  })
  reply = read(homey, '/api/manager/devices/device/')
  if (reply.status !== 200) return { found: null, problem: problemText(homey, reply) }
  const devices: Device[] = []
  eachEntry(reply.body, (text) => devices.push(slimDevice(JSON.parse(text))))
  const apps: Crash[] = []
  let appsUnread = false
  if (wantApps) {
    reply = read(homey, '/api/manager/apps/app/')
    appsUnread = reply.status !== 200
    if (!appsUnread)
      eachEntry(reply.body, (text) => {
        const each = JSON.parse(text)
        if (each.enabled !== false && each.crashed === true)
          apps.push({ id: String(each.id), name: String(each.name || each.id), why: String(each.crashedMessage || '').split('\n')[0].slice(0, 160) })
      })
  }
  return { found: { at: Date.now(), devices, zones, apps, appsUnread }, problem: '' }
}

// ---------------------------------------------------------------- problems

export type Kind = 'alarm' | 'unavailable' | 'silent' | 'battery' | 'warning' | 'app'
export const SEVERITIES = ['Critical', 'Warning', 'Notice']
export type Issue = {
  key: string; kind: Kind; id: string; name: string; zone: string; room: string
  severity: number // an index of SEVERITIES
  text: string // what is wrong, short
  more: string // Homey's own words, when it has any
}
export type Rules = { silentHours: number; lowBattery: number; everyDevice: boolean }

// An alarm's words when it is on, and how bad it is. Motion and an open door
// are no problem and are not here.
const ALARMS: Record<string, [string, number]> = {
  alarm_smoke: ['Smoke detected', 0], alarm_fire: ['Fire detected', 0], alarm_co: ['Carbon monoxide detected', 0],
  alarm_heat: ['Heat alarm', 0], alarm_water: ['Water detected', 0], alarm_tamper: ['Tampered with', 1],
  alarm_connectivity: ['Connection problem', 1], alarm_problem: ['Reports a problem', 1], alarm_stuck: ['Stuck', 1],
}
export const KIND_NAMES: Record<Kind, string> = {
  alarm: 'Alarms', unavailable: 'Being unavailable', silent: 'Not reporting', battery: 'Battery', warning: 'Warnings', app: 'App crashes',
}
export const APPS_ROOM = 'Homey apps'
const HOUR = 3600000

export function lasting(ms: number): string {
  const hours = Math.floor(ms / HOUR)
  if (hours < 1) return `${Math.max(1, Math.floor(ms / 60000))} min`
  if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'}`
  return `${Math.floor(hours / 24)} days`
}

export function issuesOf(found: Found, rules: Rules, now: number): Issue[] {
  const issues: Issue[] = []
  for (const d of found.devices) {
    const add = (kind: Kind, severity: number, text: string, more = '') =>
      issues.push({ key: `${kind}:${d.id}`, kind, id: d.id, name: d.name, zone: d.zone, room: found.zones[d.zone] || 'No room', severity, text, more })
    if (d.alarms) {
      const worst = Math.min(...d.alarms.map((id) => ALARMS[id][1]))
      add('alarm', worst, d.alarms.map((id) => ALARMS[id][0]).join(', '))
    }
    const silence = d.heard ? now - d.heard : 0
    const silent = rules.silentHours > 0 && (d.steady || rules.everyDevice) && silence > rules.silentHours * HOUR
    if (d.off !== undefined) add('unavailable', 0, silent ? `Unavailable, last heard ${lasting(silence)} ago` : 'Unavailable', d.off)
    // Silent for a week is as good as gone.
    else if (silent) add('silent', silence > Math.max(168, rules.silentHours * 2) * HOUR ? 0 : 1, `Not heard from in ${lasting(silence)}`)
    const cells = d.cells ? ` (${d.cells})` : ''
    if (d.battery !== undefined && d.battery <= 1) add('battery', 0, `Battery empty${cells}`)
    else if (d.battery !== undefined && d.battery <= rules.lowBattery)
      add('battery', d.battery <= 5 ? 0 : 1, `Battery at ${Math.round(d.battery)}%${cells}`)
    else if (d.batteryAlarm) add('battery', 1, `Battery low${cells}`)
    if (d.warn) add('warning', 1, 'Warning', d.warn)
    if (d.starting) add('warning', 2, 'Still starting', d.warn || '')
  }
  for (const a of found.apps)
    issues.push({ key: `app:${a.id}`, kind: 'app', id: a.id, name: a.name, zone: '', room: APPS_ROOM, severity: 0, text: 'App crashed', more: a.why })
  return issues
}

const compare = (a: string, b: string) => {
  const x = a.toLowerCase(), y = b.toLowerCase()
  return x < y ? -1 : x > y ? 1 : 0
}
export type Group = { title: string; issues: Issue[] }

// The list in its groups: by severity, the rooms in order in each, or by room,
// the worst first in each.
export function grouped(issues: Issue[], sortBy: string): Group[] {
  const byRoom = sortBy === 'room'
  const sorted = issues.slice().sort((a, b) =>
    byRoom
      ? compare(a.room, b.room) || a.severity - b.severity || compare(a.name, b.name)
      : a.severity - b.severity || compare(a.room, b.room) || compare(a.name, b.name))
  const groups: Group[] = []
  for (const issue of sorted) {
    const title = byRoom ? issue.room : SEVERITIES[issue.severity]
    if (groups[groups.length - 1]?.title !== title) groups.push({ title, issues: [] })
    groups[groups.length - 1].issues.push(issue)
  }
  return groups
}

// ---------------------------------------------------------------- the ignore list

// One a line in the Ignored setting, so it can be read and edited there too:
//   device: <id or name> | note              everything about a device or app
//   room: <id or name> | note                everything in a room
//   battery: <id or name> | note             one kind of problem of a device
//   silent: <id or name> | until=fixed | ..  until the problem is gone
//   battery: <id or name> | until=2026-12-30T10:00:00.000Z | ..
// A line with none of those words in front is a device's name.
export type Rule = { what: string; ref: string; until: string; note: string }

const WHATS = ['device', 'room', ...Object.keys(KIND_NAMES)]
export function parseRules(text: any): Rule[] {
  const rules: Rule[] = []
  for (const line of String(text || '').split('\n')) {
    const parts = line.split('|').map((part) => part.trim())
    if (!parts[0]) continue
    const colon = parts[0].indexOf(':')
    const word = parts[0].slice(0, Math.max(0, colon)).trim().toLowerCase()
    const known = WHATS.includes(word)
    const until = parts.slice(1).find((part) => part.startsWith('until='))
    rules.push({
      what: known ? word : 'device',
      ref: known ? parts[0].slice(colon + 1).trim() : parts[0],
      until: until ? until.slice(6) : '',
      note: parts.slice(1).filter((part) => part && part !== until).join(' '),
    })
  }
  return rules.filter((rule) => rule.ref)
}
export const writeRules = (rules: Rule[]): string =>
  rules.map((r) => [`${r.what}: ${r.ref}`, r.until ? `until=${r.until}` : '', r.note.replace(/[|\n]/g, ' ')].filter(Boolean).join(' | ')).join('\n')

const same = (ref: string, id: string, name: string) => ref === id || ref.toLowerCase() === name.trim().toLowerCase()
export const ruleCovers = (rule: Rule, issue: Issue): boolean =>
  rule.what === 'room' ? same(rule.ref, issue.zone || APPS_ROOM, issue.room)
    : (rule.what === 'device' || rule.what === issue.kind) && same(rule.ref, issue.id, issue.name)

const expired = (rule: Rule, now: number) => {
  if (!rule.until || rule.until === 'fixed') return false
  const at = Date.parse(rule.until)
  return Number.isFinite(at) && at <= now
}
export const isIgnored = (issue: Issue, rules: Rule[], now: number) =>
  rules.some((rule) => !expired(rule, now) && ruleCovers(rule, issue))

// The rules still wanted after Homey was read: not one whose time is over, nor
// one "until fixed" whose problem is gone.
// Where the apps were not read, nothing is known of theirs.
export const keepRules = (rules: Rule[], issues: Issue[], now: number, appsRead: boolean): Rule[] =>
  rules.filter((rule) => !expired(rule, now) && (rule.until !== 'fixed' || (rule.what === 'app' && !appsRead) || issues.some((issue) => ruleCovers(rule, issue))))

export function ruleText(rule: Rule, now: number): string {
  const what = rule.what === 'device' ? 'Everything' : rule.what === 'room' ? 'The whole room' : KIND_NAMES[rule.what as Kind]
  if (rule.until === 'fixed') return `${what}, until fixed`
  const at = rule.until ? Date.parse(rule.until) : NaN
  return Number.isFinite(at) ? `${what}, for ${lasting(at - now)} more` : what
}
