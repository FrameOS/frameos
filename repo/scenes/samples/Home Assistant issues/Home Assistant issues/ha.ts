// What the scene knows of a Home Assistant, with nothing drawn: asking it what
// is wrong, what that means, and the ignore list.
//
//   POST /api/template                      entities, devices, areas and repairs
//   GET  /api/config/config_entries/entry   the integrations and their state
//
// Never GET /api/states: it is every entity of the house, megabytes on a big
// one. The template picks out the few that may be a problem.

export type Server = { url: string; token: string }
type Reply = { status: number; body: string; error: string }

// The account's Home Assistant, or null when either half is missing.
export function serverOf(state: any): Server | null {
  // Typed into the scene's settings, else the owner's saved ones. The saved
  // token goes to the saved address alone, never to one typed here.
  const typed = String(state.url || '').trim()
  let url = String(typed || frameos.getSetting('homeAssistant', 'url') || '').trim()
  const token = String(state.accessToken || (typed ? '' : frameos.getSetting('homeAssistant', 'accessToken')) || '').trim()
  if (!url || !token) return null
  if (!/^https?:\/\//i.test(url)) url = `http://${url}`
  return { url: url.replace(/\/+$/, '').replace(/\/api$/, ''), token }
}

function ask(server: Server, path: string, body?: any): Reply {
  const reply = frameos.httpRequest(server.url + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${server.token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    timeoutMs: 20000,
  })
  if (!reply.status) return { status: 0, body: '', error: reply.error || 'no answer' }
  return { status: reply.status, body: reply.body || '', error: reply.status >= 400 ? `HTTP ${reply.status}` : '' }
}

function problemText(server: Server, reply: Reply) {
  if (reply.status === 401 || reply.status === 403) {
    // Only an administrator may render a template; the same token may be good
    // for everything else.
    if (ask(server, '/api/').status === 200) return 'The access token belongs to a user who is not an administrator. Make one as an administrator.'
    return 'Home Assistant refused the access token. Make a new one and save it in the Home Assistant settings.'
  }
  if (reply.error.startsWith('Local network access is off'))
    return `${reply.error}. Turn it on in the frame's settings to reach ${server.url}.`
  if (!reply.status) return `Could not reach Home Assistant at ${server.url}: ${reply.error}`
  if (reply.status === 400) return `Home Assistant could not answer: ${reply.body.slice(0, 160)}`
  return `Home Assistant answered ${reply.error}`
}

// ---------------------------------------------------------------- the question

export type Rules = { silentHours: number; lowBattery: number; updates: boolean }

const ON_IS_BAD = ['smoke', 'gas', 'carbon_monoxide', 'moisture', 'heat', 'safety', 'problem', 'tamper', 'battery']

// One JSON list a line. `up` are the devices with an entity that is there,
// `fresh` those with one that reported lately; an entity of no device is
// looked at by itself, and never called silent. Home Assistant answers 256 KB at
// most, so of what can be many (a house with its network down) 600 are told.
export const templateOf = (rules: Rules) => `
{%- set cut = now() - timedelta(hours=${rules.silentHours > 0 ? rules.silentHours : 876000}) -%}
{%- set up = states | rejectattr('state', 'eq', 'unavailable') | map(attribute='entity_id') | map('device_id') | unique | list -%}
{%- set fresh = states | selectattr('last_reported', 'gt', cut) | map(attribute='entity_id') | map('device_id') | unique | list -%}
{%- set ns = namespace(n=0) -%}
{%- macro row(s, kind, value, at) -%}
{%- if kind not in ['on', 'battery'] -%}{%- set ns.n = ns.n + 1 -%}{%- endif -%}
{%- if kind in ['on', 'battery'] or ns.n <= 600 -%}
{%- set d = device_id(s.entity_id) -%}
{{ [kind, s.entity_id, s.name, d, (device_attr(d, 'name_by_user') or device_attr(d, 'name')) if d else none, area_name(s.entity_id), value, at | int, config_entry_id(s.entity_id), d in up] | to_json }}
{% endif -%}
{%- endmacro -%}
{%- for s in states if not is_hidden_entity(s.entity_id) -%}
{%- set c = s.attributes.device_class -%}
{%- if s.state == 'unavailable' -%}{{ row(s, 'off', s.attributes.restored | default(false), as_timestamp(s.last_changed)) }}
{%- elif s.domain == 'binary_sensor' -%}
{%- if (s.state == 'on' and c in ${JSON.stringify(ON_IS_BAD)}) or (s.state == 'off' and c == 'connectivity') -%}{{ row(s, 'on', c, as_timestamp(s.last_changed)) }}{%- endif -%}
{%- elif s.domain == 'sensor' -%}
{%- if c == 'battery' -%}
{%- if s.state | float(100) <= ${rules.lowBattery} -%}{{ row(s, 'battery', s.state | float(100), 0) }}{%- endif -%}
{%- elif c == 'timestamp' and s.entity_id.endswith('_last_seen') -%}
{%- if as_timestamp(s.state, 9999999999) < as_timestamp(cut) -%}{{ row(s, 'quiet', none, as_timestamp(s.state)) }}{%- endif -%}
{%- elif s.attributes.state_class == 'measurement' and is_number(s.state) -%}
{%- set d = device_id(s.entity_id) -%}
{%- if d and d not in fresh and device_attr(d, 'entry_type') != 'service' -%}{{ row(s, 'quiet', none, as_timestamp(s.last_reported)) }}{%- endif -%}
{%- endif -%}
{%- elif s.domain == 'update' and s.state == 'on' and ${rules.updates ? 'true' : 'false'} -%}{{ row(s, 'update', s.attributes.latest_version, 0) }}
{%- endif -%}
{%- endfor -%}
{%- for i in issues().values() if not i.dismissed_version -%}{{ ['repair', i.domain, i.issue_id, i.severity | default('warning')] | to_json }}
{% endfor -%}
{{ ['count', states | count, [ns.n - 600, 0] | max] | to_json }}`

// ---------------------------------------------------------------- the answer

export type Kind = 'integration' | 'alarm' | 'unavailable' | 'silent' | 'battery' | 'problem' | 'repair' | 'update'
export const SEVERITIES = ['Critical', 'Warning', 'Notice']
export type Issue = {
  key: string; kind: Kind; id: string; name: string
  area: string // '' for what is in no room of the house
  room: string // the heading it goes under
  severity: number // an index of SEVERITIES
  text: string // what is wrong, short
  since: number // when it began, 0 where that is not known
  more: string // Home Assistant's own words, or which entities
}
// `settled`: every integration has finished starting, so what is not listed is
// really gone.
export type Found = { at: number; issues: Issue[]; entities: number; untold: number; entriesUnread: boolean; settled: boolean }

export const KIND_NAMES: Record<Kind, string> = {
  integration: 'Failed setup', alarm: 'Alarms', unavailable: 'Being unavailable', silent: 'Not reporting', battery: 'Battery',
  problem: 'Problems', repair: 'This repair', update: 'Updates',
}
export const INTEGRATIONS = 'Integrations'
export const REPAIRS = 'Repairs'

const CLASSES: Record<string, [Kind, string, number]> = {
  smoke: ['alarm', 'Smoke detected', 0], gas: ['alarm', 'Gas detected', 0], carbon_monoxide: ['alarm', 'Carbon monoxide detected', 0],
  moisture: ['alarm', 'Water detected', 0], heat: ['alarm', 'Heat alarm', 0], safety: ['alarm', 'Unsafe', 0],
  problem: ['problem', 'Reports a problem', 1], tamper: ['problem', 'Tampered with', 1], connectivity: ['problem', 'Disconnected', 1],
  battery: ['battery', 'Battery low', 1],
}
const ENTRY_STATES: Record<string, string> = {
  setup_error: 'Failed to set up', setup_retry: 'Not working, trying again', migration_error: 'Failed to migrate', failed_unload: 'Failed to unload',
}

const words = (id: string) => {
  const text = id.replace(/[_-]+/g, ' ').trim()
  return text.charAt(0).toUpperCase() + text.slice(1)
}

// The lines of the template and the integrations, as problems: one of a kind
// for a device, whatever the number of its entities, and none for the entities
// of an integration that is itself listed.
export function issuesOf(lines: any[][], entries: any[]): Issue[] {
  const issues: Issue[] = []
  const failed: Record<string, boolean> = {}
  for (const e of entries) {
    // Its entities are not there yet, which is no problem of theirs.
    if (e.state === 'setup_in_progress') failed[e.entry_id] = true
    const what = ENTRY_STATES[e.state]
    if (!what || e.disabled_by || e.source === 'ignore') continue
    failed[e.entry_id] = true
    issues.push({
      key: `integration:${e.entry_id}`, kind: 'integration', id: e.entry_id, name: String(e.title || words(String(e.domain))), area: '', room: INTEGRATIONS,
      severity: 0, text: what, since: 0, more: String(e.reason || '').slice(0, 200),
    })
  }
  const byKey: Record<string, Issue & { names: string[]; gone: boolean; level: number; whole: boolean }> = {}
  for (const line of lines) {
    if (line[0] === 'repair') {
      const [, domain, id, severity] = line
      issues.push({
        key: `repair:${domain}.${id}`, kind: 'repair', id: `${domain}.${id}`, name: words(id), area: '', room: REPAIRS,
        severity: severity === 'warning' ? 1 : 0, text: `Repair for ${words(domain)}`, since: 0, more: 'Open Settings, Repairs in Home Assistant.',
      })
      continue
    }
    const [row, entity, name, device, deviceName, area, value, at, entry, up] = line
    if (row === 'count' || (failed[entry] && row !== 'update')) continue
    const [kind, words1, severity1]: [Kind, string, number] = row === 'on' ? CLASSES[value] || ['problem', 'Reports a problem', 1]
      : row === 'off' ? ['unavailable', 'Unavailable', 0]
      : row === 'quiet' ? ['silent', 'Not heard from', 1]
      : row === 'battery' ? ['battery', '', value <= 5 ? 0 : 1]
      : ['update', `Update to ${value ?? 'a new version'}`, 2]
    const id = String(device || entity)
    const key = `${kind}:${id}`
    let issue = byKey[key]
    if (!issue) {
      issue = byKey[key] = {
        key, kind, id, name: String(deviceName || name), area: String(area || ''), room: String(area || 'No area'),
        severity: severity1, text: words1, since: 0, more: '', names: [], gone: true, level: 101, whole: !device || !up,
      }
      issues.push(issue)
    } else if (kind === 'alarm' || kind === 'problem') {
      if (!issue.text.includes(words1)) issue.text += `, ${words1.toLowerCase()}`
    }
    issue.severity = Math.min(issue.severity, severity1)
    issue.names.push(String(name))
    // The latest word of a silent device, the start of anything else.
    issue.since = !issue.since || kind === 'silent' ? Math.max(issue.since, at * 1000) : at ? Math.min(issue.since, at * 1000) : issue.since
    if (row === 'off' && value !== true) issue.gone = false
    if (row === 'battery') issue.level = Math.min(issue.level, value)
  }
  for (const key in byKey) {
    const issue = byKey[key]
    const { names, gone, level, whole } = issue
    if (issue.kind === 'unavailable') {
      if (gone) {
        issue.severity = 2
        issue.text = 'Left behind, no integration provides it'
        issue.since = 0
      } else if (!whole) {
        issue.severity = 1
        issue.text = names.length === 1 ? 'One entity is unavailable' : `${names.length} entities are unavailable`
      }
      if (names.length > 1 || names[0] !== issue.name) issue.more = names.slice(0, 6).join(', ') + (names.length > 6 ? ` and ${names.length - 6} more` : '')
    } else if (issue.kind === 'battery' && level <= 100) issue.text = level <= 1 ? 'Battery empty' : `Battery at ${Math.round(level)}%`
    delete (issue as any).names
    delete (issue as any).gone
    delete (issue as any).level
    delete (issue as any).whole
  }
  // What is unavailable is quiet too: said once.
  return issues.filter((issue) => issue.kind !== 'silent' || !byKey[`unavailable:${issue.id}`])
}

// Asks it all. Answers what stopped it, or ''.
export function readServer(server: Server, rules: Rules): { found: Found | null; problem: string } {
  const reply = ask(server, '/api/template', { template: templateOf(rules) })
  if (reply.status !== 200) return { found: null, problem: problemText(server, reply) }
  const lines: any[][] = []
  for (const line of reply.body.split('\n')) if (line.startsWith('[')) lines.push(JSON.parse(line))
  const answer = ask(server, '/api/config/config_entries/entry')
  const entriesUnread = answer.status !== 200
  const entries = entriesUnread ? [] : JSON.parse(answer.body)
  const count = lines.find((line) => line[0] === 'count')
  return {
    found: {
      at: Date.now(), issues: issuesOf(lines, entries), entities: count ? count[1] : 0, untold: count ? count[2] : 0, entriesUnread,
      settled: !entriesUnread && !entries.some((e) => e.state === 'setup_in_progress'),
    },
    problem: '',
  }
}

const HOUR = 3600000
export function lasting(ms: number): string {
  const hours = Math.floor(ms / HOUR)
  if (hours < 1) return `${Math.max(1, Math.floor(ms / 60000))} min`
  if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'}`
  return `${Math.floor(hours / 24)} days`
}

// "Unavailable for 3 hours", "Not heard from in 2 days", "Battery at 12%".
export function textOf(issue: Issue, now: number): string {
  if (!issue.since) return issue.text
  if (issue.kind === 'silent') return `${issue.text} in ${lasting(now - issue.since)}`
  return issue.kind === 'unavailable' || issue.kind === 'alarm' ? `${issue.text} for ${lasting(now - issue.since)}` : issue.text
}

// Silent for a week is as good as gone.
export const severityOf = (issue: Issue, now: number) => (issue.kind === 'silent' && now - issue.since > 168 * HOUR ? 0 : issue.severity)

const compare = (a: string, b: string) => {
  const x = a.toLowerCase(), y = b.toLowerCase()
  return x < y ? -1 : x > y ? 1 : 0
}
export type Group = { title: string; issues: Issue[] }

// The list in its groups: by severity, the areas in order in each, or by area,
// the worst first in each.
export function grouped(issues: Issue[], sortBy: string): Group[] {
  const byArea = sortBy === 'area'
  const sorted = issues.slice().sort((a, b) =>
    byArea
      ? compare(a.room, b.room) || a.severity - b.severity || compare(a.name, b.name)
      : a.severity - b.severity || compare(a.room, b.room) || compare(a.name, b.name))
  const groups: Group[] = []
  for (const issue of sorted) {
    const title = byArea ? issue.room : SEVERITIES[issue.severity]
    if (groups[groups.length - 1]?.title !== title) groups.push({ title, issues: [] })
    groups[groups.length - 1].issues.push(issue)
  }
  return groups
}

// ---------------------------------------------------------------- the ignore list

// One a line in the Ignored setting, so it can be read and edited there too:
//   device: <id or name> | note              everything about a device or entity
//   area: <name>       | note                everything in an area
//   battery: <id or name> | note             one kind of problem of a device
//   silent: <id or name> | until=fixed | ..  until the problem is gone
//   battery: <id or name> | until=2026-12-30T10:00:00.000Z | ..
// A line with none of those words in front is a device's name.
export type Rule = { what: string; ref: string; until: string; note: string }

const WHATS = ['device', 'area', ...Object.keys(KIND_NAMES)]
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
  rule.what === 'area' ? same(rule.ref, issue.area, issue.area || issue.room)
    : (rule.what === 'device' || rule.what === issue.kind) && same(rule.ref, issue.id, issue.name)

const expired = (rule: Rule, now: number) => {
  if (!rule.until || rule.until === 'fixed') return false
  const at = Date.parse(rule.until)
  return Number.isFinite(at) && at <= now
}
export const isIgnored = (issue: Issue, rules: Rule[], now: number) =>
  rules.some((rule) => !expired(rule, now) && ruleCovers(rule, issue))

// The rules still wanted after a read: not one whose time is over, nor
// one "until fixed" whose problem is gone.
// While integrations are still starting nothing is known to be fixed.
export const keepRules = (rules: Rule[], issues: Issue[], now: number, settled: boolean): Rule[] =>
  rules.filter((rule) => !expired(rule, now) && (rule.until !== 'fixed' || !settled || issues.some((issue) => ruleCovers(rule, issue))))

export function ruleText(rule: Rule, now: number): string {
  const what = rule.what === 'device' ? 'Everything' : rule.what === 'area' ? 'The whole area' : KIND_NAMES[rule.what as Kind]
  if (rule.until === 'fixed') return `${what}, until fixed`
  const at = rule.until ? Date.parse(rule.until) : NaN
  return Number.isFinite(at) ? `${what}, for ${lasting(at - now)} more` : what
}
