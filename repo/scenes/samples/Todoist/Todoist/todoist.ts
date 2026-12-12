// Todoist's API v1 (developer.todoist.com/api/v1), the calls this scene makes:
//   GET  /api/v1/tasks/filter?query=...&limit=N   the tasks a filter finds: {results, next_cursor}
//   GET  /api/v1/projects?limit=N                 the projects, for their names and colors
//   POST /api/v1/tasks/{id}/close                 tick a task off (204; a recurring one moves on)
//   POST /api/v1/tasks/{id}/reopen                take the tick back (204)
// Every call carries "Authorization: Bearer <the API token>". Nothing lets a
// client choose the fields a task comes with, so a page is kept small (limit)
// and each task is cut down to what a row shows as soon as it is read.

export const API = 'https://api.todoist.com/api/v1'

// A task as the scene keeps it: its words, its day ("2026-11-28", "" for none)
// and time (ms, 0 for a whole day), recurring, priority (the API's: 4 is p1),
// project, its place in Todoist's order, and whether it can be ticked at all
// (a task written "* Heading" cannot). done, send and at are the frame's own:
// a tick shown, the call still to make for it, and when it was tapped.
export type Task = {
  id: string
  c: string
  d: string
  t: number
  r: boolean
  p: number
  pr: string
  o: number
  x?: boolean
  done?: boolean
  send?: 'close' | 'reopen'
  at?: number
}

export type Reply = { status: number; body?: string; error?: string; headers?: Record<string, string> }

export function call(token: string, method: string, path: string): Reply {
  const reply = frameos.httpRequest(API + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    timeoutMs: 15000,
  })
  return { status: reply.status || 0, body: reply.body, error: reply.error, headers: reply.headers }
}

const ok = (reply: Reply) => reply.status >= 200 && reply.status < 300

// ---------------------------------------------------------------- reading tasks

// Todoist's content is Markdown: a link's words, bold and code marks dropped.
export function plainText(text: string) {
  return String(text || '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|__|~~|`/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

const pad2 = (n: number) => String(n).padStart(2, '0')
const dayOfMs = (ms: number) => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

// A due date as Todoist sends it, in `due.date`: a whole day "2026-11-28", a
// floating time "2026-11-28T14:00:00" (the frame's own clock) or a fixed one
// in UTC "2026-11-28T13:00:00.000000Z". The day is the frame's.
export function parseDue(date: any): { d: string; t: number } {
  const m = /^(\d{4})-(\d\d)-(\d\d)(?:T(\d\d):(\d\d)(?::(\d\d))?(?:\.\d+)?(Z|[+-]\d\d:?\d\d)?)?$/.exec(String(date || ''))
  if (!m) return { d: '', t: 0 }
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  if (m[4] === undefined) return { d: `${m[1]}-${m[2]}-${m[3]}`, t: 0 }
  const [h, mi, s] = [Number(m[4]), Number(m[5]), Number(m[6] || 0)]
  let ms: number
  if (!m[7]) ms = new Date(y, mo - 1, d, h, mi, s).getTime()
  else {
    ms = Date.UTC(y, mo - 1, d, h, mi, s)
    if (m[7] !== 'Z') {
      const off = /([+-])(\d\d):?(\d\d)/.exec(m[7])
      if (off) ms -= (off[1] === '-' ? -1 : 1) * (Number(off[2]) * 60 + Number(off[3])) * 60000
    }
  }
  return { d: dayOfMs(ms), t: ms }
}

// One task of the API's, cut down to what a row shows.
export function slimTask(raw: any, index: number): Task {
  let text = plainText(raw.content)
  // "* Heading": a task Todoist shows without a checkbox.
  const x = /^\*\s/.test(String(raw.content || ''))
  if (x) text = text.replace(/^\*\s*/, '')
  const due = raw.due ? parseDue(raw.due.date) : { d: '', t: 0 }
  const task: Task = {
    id: String(raw.id),
    c: text || '(no title)',
    d: due.d,
    t: due.t,
    r: !!(raw.due && raw.due.is_recurring),
    p: Number(raw.priority) || 1,
    pr: String(raw.project_id || ''),
    o: typeof raw.day_order === 'number' && raw.day_order >= 0 ? raw.day_order : 1000 + index,
  }
  if (x) task.x = true
  return task
}

// The order a list of tasks reads in: overdue first, then day by day, the
// tasks with a time by their time before the rest of that day by priority,
// and those with no date last.
export function sortTasks(tasks: Task[]) {
  return [...tasks].sort((a, b) => {
    if (a.d !== b.d) {
      if (!a.d) return 1
      if (!b.d) return -1
      return a.d < b.d ? -1 : 1
    }
    if (!!a.t !== !!b.t) return a.t ? -1 : 1
    if (a.t !== b.t) return a.t - b.t
    if (a.p !== b.p) return b.p - a.p
    return a.o - b.o
  })
}

// ---------------------------------------------------------------- the query

// A project's name in a filter, as Todoist's filter syntax wants it: a space
// or a sign that means something there is written after a backslash
// ("#Shopping\ list", "#One \& Two").
export function escapeName(name: string) {
  return String(name).trim().replace(/([\\\s&|!()#@,*])/g, '\\$1')
}

// The scene's Filter, narrowed to a project and its sub-projects when the
// Project setting names one.
export function buildQuery(filter: string, projectName: string) {
  const query = String(filter || '').trim()
  const project = String(projectName || '').trim()
  if (!project) return query || 'today | overdue'
  const scope = `##${escapeName(project)}`
  return query ? `(${query}) & ${scope}` : scope
}

// The Project setting: a name as Todoist shows it, an id ("6Jf8VQXxpwv56VQ7")
// or a project's link from the web app (".../app/project/work-6Jf8VQXxpwv56VQ7").
export function projectRef(text: string): { id: string; name: string } {
  const value = String(text || '').trim()
  if (!value) return { id: '', name: '' }
  if (/^https?:\/\//i.test(value) || /todoist\.com\//i.test(value)) {
    const byQuery = /[?&]id=([0-9A-Za-z]+)/.exec(value)
    if (byQuery) return { id: byQuery[1], name: '' }
    const path = value.split(/[?#]/)[0].replace(/\/+$/, '')
    const last = path.slice(path.lastIndexOf('/') + 1)
    return { id: last.slice(last.lastIndexOf('-') + 1), name: '' }
  }
  // An id is letters and digits, sixteen of them in API v1; a name may be
  // that too, so a name is tried when no project has it as its id.
  if (/^[0-9A-Za-z]{16}$/.test(value)) return { id: value, name: value }
  return { id: '', name: value }
}

// What a title says for a filter: "Today" for Todoist's Today view's filter.
export function titleOf(filter: string, projectName: string) {
  const q = String(filter || '').trim().toLowerCase().replace(/\s+/g, ' ')
  if (projectName && (!q || q === 'today | overdue' || q === 'overdue | today')) return projectName
  if (!q || q === 'today | overdue' || q === 'overdue | today' || q === 'today') return 'Today'
  if (q === 'tomorrow') return 'Tomorrow'
  if (projectName) return projectName
  const words = String(filter).trim()
  return words.length > 28 ? `${words.slice(0, 27)}...` : words
}

// ---------------------------------------------------------------- what went wrong

// A reply that is no success, as a line for the screen, and how long to
// leave Todoist alone before asking again.
export function problemOf(reply: Reply, doing: string): { text: string; waitMs: number } {
  let message = ''
  let retryAfter = 0
  try {
    const body = reply.body ? JSON.parse(reply.body) : null
    if (body && typeof body === 'object') {
      message = String(body.error || '')
      const extra = body.error_extra || {}
      if (extra.retry_after) retryAfter = Number(extra.retry_after) || 0
      if (extra.argument && extra.expected) message = `${message}: ${extra.argument} ${extra.expected}`
      else if (extra.explanation) message = `${message}: ${extra.explanation}`
    }
  } catch (e) {
    message = String(reply.body || '').slice(0, 120)
  }
  const header = Number(reply.headers?.['retry-after'] || 0)
  if (header > retryAfter) retryAfter = header
  const status = reply.status
  if (!status) {
    const why = reply.error || 'no answer'
    if (why.startsWith('Local network access is off')) return { text: why, waitMs: 120000 }
    return { text: `Could not reach Todoist to ${doing}: ${why}.`, waitMs: 120000 }
  }
  if (status === 401) return { text: "Todoist refused the API token. Check the scene's API token setting.", waitMs: 15 * 60000 }
  if (status === 403) return { text: `Todoist would not let this token ${doing}${message ? ` (${message})` : ''}.`, waitMs: 15 * 60000 }
  if (status === 429) {
    const wait = Math.max(60, retryAfter)
    return { text: `Todoist asks to slow down. Trying again in ${Math.ceil(wait / 60)} min.`, waitMs: wait * 1000 }
  }
  if (status === 400) return { text: `Todoist could not ${doing}: ${message || 'bad request'}.`, waitMs: 15 * 60000 }
  if (status === 404) return { text: `Todoist could not ${doing}: ${message || 'not found'}.`, waitMs: 15 * 60000 }
  return { text: `Todoist had trouble (HTTP ${status}) and could not ${doing}.`, waitMs: Math.max(120, retryAfter) * 1000 }
}

// ---------------------------------------------------------------- the calls

// One page of the tasks a query finds, at most `limit` of them.
export function readTasks(token: string, query: string, limit: number): { tasks?: Task[]; more?: boolean; reply: Reply } {
  const reply = call(token, 'GET', `/tasks/filter?query=${encodeURIComponent(query)}&limit=${limit}`)
  if (!ok(reply)) return { reply }
  let data: any = null
  try {
    data = JSON.parse(reply.body || 'null')
  } catch (e) {
    return { reply: { status: 502, body: '', error: 'an answer that is no JSON' } }
  }
  const results = data && Array.isArray(data.results) ? data.results : []
  const tasks = results.slice(0, limit).map((raw: any, i: number) => slimTask(raw, i))
  return { tasks, more: !!(data && data.next_cursor), reply }
}

// The projects' names and colors, {id: [name, color]}.
export function readProjects(token: string, limit: number): { projects?: Record<string, [string, string]>; reply: Reply } {
  const reply = call(token, 'GET', `/projects?limit=${limit}`)
  if (!ok(reply)) return { reply }
  const projects: Record<string, [string, string]> = {}
  try {
    const data = JSON.parse(reply.body || 'null')
    for (const project of data && Array.isArray(data.results) ? data.results : []) {
      if (project && project.id) projects[String(project.id)] = [String(project.name || ''), String(project.color || 'charcoal')]
    }
  } catch (e) {
    return { reply: { status: 502, body: '', error: 'an answer that is no JSON' } }
  }
  return { projects, reply }
}

// Ticks a task off, or takes the tick back. A task already gone (completed
// or deleted elsewhere) is as good as ticked off.
export function sendTick(token: string, task: Task, op: 'close' | 'reopen'): Reply & { ok: boolean } {
  const reply = call(token, 'POST', `/tasks/${encodeURIComponent(task.id)}/${op}`)
  return { ...reply, ok: ok(reply) || (op === 'close' && reply.status === 404) }
}

// Todoist's project colors by name (the API's "Colors" table); a name it
// does not know is charcoal, as the docs say.
const COLORS = {
  berry_red: '#b8255f', red: '#dc4c3e', orange: '#c77100', yellow: '#b29104', olive_green: '#949c31',
  lime_green: '#65a33a', green: '#369307', mint_green: '#42a393', teal: '#148fad', sky_blue: '#319dc0',
  light_blue: '#6988a4', blue: '#4180ff', grape: '#692ec2', violet: '#ca3fee', lavender: '#a4698c',
  magenta: '#e05095', salmon: '#c9766f', charcoal: '#808080', grey: '#999999', taupe: '#8f7a69',
}
export const colorHex = (name: string) => COLORS[name] || COLORS.charcoal
