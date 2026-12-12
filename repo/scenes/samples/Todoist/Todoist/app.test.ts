import { get, loadCache, onEvent, sync, tallyOf, toggle, viewOf } from './app'
import { buildQuery, escapeName, parseDue, plainText, problemOf, projectRef, slimTask, sortTasks } from './todoist'

// The bodies below are shaped as Todoist's API v1 reference shows them
// (developer.todoist.com/api/v1: "Tasks", "Projects", "Errors").
const TASK = {
  user_id: '1234567', id: '6XGgmFVcrG5RRjVr', project_id: '6XGgm6PHrGgMpCFX', section_id: '6fFPHV272WWh3gpW', parent_id: null,
  added_by_uid: '1234567', assigned_by_uid: '1234567', responsible_uid: '1234567', labels: ['priority'],
  deadline: { date: '2025-02-12', lang: 'en' }, duration: { amount: 30, unit: 'minute' }, is_collapsed: false, checked: false,
  is_deleted: false, added_at: '2025-01-15T10:30:00Z', completed_at: null, completed_by_uid: null, updated_at: '2025-01-17T10:30:00Z',
  due: { date: '2025-02-12', is_recurring: false, lang: 'en', string: 'tomorrow' }, priority: 1, child_order: 1, order_key: 'a1V',
  content: 'Buy milk', description: 'Pick up organic milk', note_count: 0, day_order: 1, completed_count: 3, postponed_count: 1,
}
const task = (over) => ({ ...TASK, ...over })
const PROJECT = {
  id: '6XGgm6PHrGgMpCFX', can_assign_tasks: true, can_comment: true, child_order: 1, order_key: 'a0', is_collapsed: false,
  color: 'charcoal', icon: 'lightbulb', creator_uid: '1234567', created_at: '2025-01-15T10:30:00Z', is_archived: false,
  is_deleted: false, is_favorite: false, is_frozen: false, name: 'Inbox', is_shared: false, updated_at: '2025-01-16T10:30:00Z',
  view_style: 'list', default_order: 1, default_order_key: 'a1V', description: 'Tasks for the launch plan',
  public_key: '550e8400-e29b-41d4-a716-446655440000', access: null, role: 'admin', parent_id: null, inbox_project: true,
}
const UNAUTHORIZED = { error_tag: 'UNAUTHORIZED', error_code: 477, error: 'Unauthorized', http_code: 401, error_extra: { retry_after: 3, event_id: 'abc' } }

// Saturday 28 November 2026, 10:20 in the zone the test runs in.
const NOW = new Date(2026, 10, 28, 10, 20, 0).getTime()
const MINUTE = 60000

function at<T>(when: number, run: () => T): T {
  const real = Date.now
  Date.now = () => when
  try {
    return run()
  } finally {
    Date.now = real
  }
}

// A Todoist that answers the tasks, the projects and the ticks, and keeps
// every request it was sent.
function todoist(options: { tasks?: any[]; next?: string | null; projects?: any[]; tick?: number; tasksReply?: any } = {}) {
  return mock.httpRequest((url: string, request: any) => {
    if (url.includes('/tasks/filter')) {
      return options.tasksReply ?? mock.json({ results: options.tasks ?? [TASK], next_cursor: options.next ?? null })
    }
    if (url.includes('/projects')) return mock.json({ results: options.projects ?? [PROJECT], next_cursor: null })
    if (/\/tasks\/[^/]+\/(close|reopen)$/.test(url)) return mock.response(options.tick ?? 204, '')
    return mock.response(404, { error: 'Not found', http_code: 404 })
  })
}

const TOKEN = '0123456789abcdef0123456789abcdef01234567'
const appWith = (state = {}, frame = {}) => makeApp({ state: { apiToken: TOKEN, filter: 'today | overdue', ...state }, frame })

describe('reading what Todoist sends', () => {
  it('reads the three kinds of due date', () => {
    expect(parseDue('2016-12-01')).toEqual({ d: '2016-12-01', t: 0 })
    // A floating time is the frame's own clock.
    expect(parseDue('2018-11-15T12:00:00.000000')).toEqual({ d: '2018-11-15', t: new Date(2018, 10, 15, 12, 0, 0).getTime() })
    // A fixed one is UTC.
    const fixed = parseDue('2016-12-06T13:00:00.000000Z')
    expect(fixed.t).toBe(Date.UTC(2016, 11, 6, 13, 0, 0))
    expect(parseDue(null)).toEqual({ d: '', t: 0 })
    expect(parseDue('next week')).toEqual({ d: '', t: 0 })
  })

  it('cuts a task down to what a row shows', () => {
    expect(slimTask(TASK, 0)).toEqual({ id: '6XGgmFVcrG5RRjVr', c: 'Buy milk', d: '2025-02-12', t: 0, r: false, p: 1, pr: '6XGgm6PHrGgMpCFX', o: 1 })
    const heading = slimTask(task({ content: '* Groceries', due: null, priority: 4, day_order: -1 }), 3)
    expect(heading).toMatchObject({ c: 'Groceries', x: true, p: 4, d: '', o: 1003 })
    expect(slimTask(task({ due: { date: '2026-11-28', is_recurring: true, lang: 'en', string: 'every day' } }), 0).r).toBe(true)
  })

  it('writes Markdown content as plain words', () => {
    expect(plainText('Read **[the spec](https://example.com/spec)** before `standup`')).toBe('Read the spec before standup')
  })

  it('puts overdue first, a day\'s timed tasks by time, then the rest by priority', () => {
    const tasks = [
      { id: 'a', c: 'a', d: '2026-11-28', t: 0, r: false, p: 1, pr: '', o: 1 },
      { id: 'b', c: 'b', d: '2026-11-28', t: new Date(2026, 10, 28, 16).getTime(), r: false, p: 1, pr: '', o: 2 },
      { id: 'c', c: 'c', d: '', t: 0, r: false, p: 4, pr: '', o: 3 },
      { id: 'd', c: 'd', d: '2026-11-26', t: 0, r: false, p: 1, pr: '', o: 4 },
      { id: 'e', c: 'e', d: '2026-11-28', t: new Date(2026, 10, 28, 9).getTime(), r: false, p: 1, pr: '', o: 5 },
      { id: 'f', c: 'f', d: '2026-11-28', t: 0, r: false, p: 4, pr: '', o: 6 },
    ]
    expect(sortTasks(tasks).map((each) => each.id).join('')).toBe('debfac')
  })
})

describe('the query', () => {
  it('is the Filter, narrowed to a project by its name', () => {
    expect(buildQuery('today | overdue', '')).toBe('today | overdue')
    expect(buildQuery('', '')).toBe('today | overdue')
    expect(buildQuery('today | overdue', 'Shopping list')).toBe('(today | overdue) & ##Shopping\\ list')
    expect(buildQuery('', 'Work')).toBe('##Work')
    expect(escapeName('One & Two')).toBe('One\\ \\&\\ Two')
  })

  it('takes a project as a name, an id or a link', () => {
    expect(projectRef('Work')).toEqual({ id: '', name: 'Work' })
    expect(projectRef('https://app.todoist.com/app/project/work-6Jf8VQXxpwv56VQ7')).toEqual({ id: '6Jf8VQXxpwv56VQ7', name: '' })
    expect(projectRef('6Jf8VQXxpwv56VQ7')).toEqual({ id: '6Jf8VQXxpwv56VQ7', name: '6Jf8VQXxpwv56VQ7' })
    expect(projectRef('')).toEqual({ id: '', name: '' })
  })
})

describe('a render', () => {
  it('asks Todoist for the filter, a small page, with the token', () => {
    const http = todoist()
    const app = appWith()
    at(NOW, () => get(app, makeContext()))
    const [url, request] = http.calls[0]
    expect(url).toBe('https://api.todoist.com/api/v1/tasks/filter?query=today%20%7C%20overdue&limit=60')
    expect(request.method).toBe('GET')
    expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`)
    // A task of a project not known yet: the projects, for its name.
    expect(http.calls[1][0]).toBe('https://api.todoist.com/api/v1/projects?limit=200')
    const cache = loadCache(app)
    expect(cache.tasks).toHaveLength(1)
    expect(cache.tasks[0]).toMatchObject({ id: '6XGgmFVcrG5RRjVr', c: 'Buy milk' })
    expect(cache.projects['6XGgm6PHrGgMpCFX']).toEqual(['Inbox', 'charcoal'])
    expect(cache.at).toBe(NOW)
  })

  it('asks for less on an ESP32', () => {
    const http = todoist()
    at(NOW, () => get(appWith({}, { embedded: true }), makeContext()))
    expect(http.calls[0][0]).toContain('&limit=30')
    expect(http.calls[1][0]).toContain('/projects?limit=100')
  })

  it('reads again only when the refresh interval has passed', () => {
    const http = todoist()
    const app = appWith({ refreshInterval: 900 })
    at(NOW, () => get(app, makeContext()))
    const calls = http.calls.length
    at(NOW + 5 * MINUTE, () => get(app, makeContext()))
    expect(http.calls.length).toBe(calls)
    at(NOW + 15 * MINUTE, () => get(app, makeContext()))
    expect(http.calls.length).toBe(calls + 1)
  })

  it('says when there is more than a page', () => {
    todoist({ next: '14540000435w8hj8pXXwPQJJch.X9DBH8ya2Xenok55' })
    const app = appWith()
    at(NOW, () => get(app, makeContext()))
    expect(loadCache(app).more).toBe(true)
  })

  it('narrows to a project named by its link', () => {
    const http = todoist({ projects: [PROJECT, { ...PROJECT, id: '6Jf8VQXxpwv56VQ7', name: 'Home office', color: 'berry_red', inbox_project: false }] })
    const app = appWith({ project: 'https://app.todoist.com/app/project/home-office-6Jf8VQXxpwv56VQ7' })
    at(NOW, () => get(app, makeContext()))
    expect(http.calls[0][0]).toBe('https://api.todoist.com/api/v1/projects?limit=200')
    expect(decodeURIComponent(http.calls[1][0])).toContain('query=(today | overdue) & ##Home\\ office&')
    expect(loadCache(app)).toMatchObject({ pid: '6Jf8VQXxpwv56VQ7', pname: 'Home office' })
  })
})

describe('when something goes wrong', () => {
  const kept = (over = {}) => ({
    key: '', at: NOW - 20 * MINUTE, tasks: [slimTask(TASK, 0)], more: false, projects: { '6XGgm6PHrGgMpCFX': ['Inbox', 'charcoal'] },
    pAt: NOW - 20 * MINUTE, pid: '', pname: '', err: '', stale: false, retryAt: 0, ...over,
  })
  // The cache as the last good read left it, under the key of these settings.
  const appWithKept = (over = {}) => {
    const app = appWith()
    todoist()
    at(NOW - 20 * MINUTE, () => sync(app, NOW - 20 * MINUTE))
    const cache = { ...kept(over), key: loadCache(app).key }
    app.state.cache = cache
    return app
  }

  it('says the token was refused, and keeps the tasks it had', () => {
    const app = appWithKept()
    todoist({ tasksReply: mock.response(401, UNAUTHORIZED, { headers: { 'retry-after': '3' } }) })
    at(NOW, () => get(app, makeContext()))
    const cache = loadCache(app)
    expect(cache.err).toBe("Todoist refused the API token. Check the scene's API token setting.")
    expect(cache.stale).toBe(true)
    expect(cache.tasks).toHaveLength(1)
    expect(cache.at).toBe(NOW - 20 * MINUTE)
    // Not the same token again at once.
    expect(cache.retryAt).toBe(NOW + 15 * MINUTE)
  })

  it('waits as long as Todoist asks when it is rate limited', () => {
    const app = appWithKept()
    const http = todoist({ tasksReply: mock.response(429, { error: 'Too many requests', error_code: 35, http_code: 429, error_extra: { retry_after: 300 } }) })
    at(NOW, () => get(app, makeContext()))
    expect(loadCache(app).err).toBe('Todoist asks to slow down. Trying again in 5 min.')
    expect(loadCache(app).retryAt).toBe(NOW + 300000)
    expect(app.nextSleep).toBe(300)
    const calls = http.calls.length
    at(NOW + MINUTE, () => get(app, makeContext()))
    expect(http.calls.length).toBe(calls)
  })

  it('tries again in two minutes when the network is down', () => {
    const app = appWithKept()
    todoist({ tasksReply: { status: 0, error: 'Connection timed out' } })
    at(NOW, () => get(app, makeContext()))
    expect(loadCache(app).err).toBe('Could not reach Todoist to read the tasks: Connection timed out.')
    expect(app.nextSleep).toBe(120)
    expect(loadCache(app).tasks).toHaveLength(1)
  })

  it('says what is wrong with a filter Todoist cannot read', () => {
    const reply = { status: 400, body: JSON.stringify({ error: 'Invalid argument value', error_code: 20, error_extra: { argument: 'query', expected: 'a valid filter' }, error_tag: 'INVALID_ARGUMENT_VALUE', http_code: 400 }) }
    expect(problemOf(reply, 'read the tasks').text).toBe('Todoist could not read the tasks: Invalid argument value: query a valid filter.')
  })

  it('clears the line once a read works again', () => {
    const app = appWithKept({ err: 'Todoist asks to slow down.', stale: true })
    todoist()
    at(NOW, () => get(app, makeContext()))
    expect(loadCache(app)).toMatchObject({ err: '', stale: false, at: NOW })
  })
})

describe('ticking a task off', () => {
  const ready = (frame = {}) => {
    const app = appWith({}, frame)
    todoist()
    at(NOW, () => get(app, makeContext()))
    return app
  }

  it('shows the tick at once and sends it right after', () => {
    const app = ready({ fast: true })
    const dispatch = mock.dispatch(() => undefined)
    const http = todoist()
    at(NOW, () => toggle(app, 0))
    expect(loadCache(app).tasks[0]).toMatchObject({ done: true, send: 'close' })
    expect(dispatch).toHaveBeenCalledWith('sendTicks', { hop: 1 })
    expect(http.calls).toHaveLength(0)
    // The render of the tap draws the tick and sends nothing.
    at(NOW + 50, () => get(app, makeContext()))
    expect(http.calls).toHaveLength(0)
    // The scene's own event goes round the queue once, then sends it; the
    // picture already shows it.
    expect(at(NOW + 60, () => onEvent(app, makeContext({ event: 'sendTicks', payload: { hop: 1 }, hasImage: false })))).toBe(false)
    expect(dispatch).toHaveBeenLastCalledWith('sendTicks', { hop: 2 })
    expect(http.calls).toHaveLength(0)
    expect(at(NOW + 100, () => onEvent(app, makeContext({ event: 'sendTicks', payload: { hop: 2 }, hasImage: false })))).toBe(false)
    expect(http.calls[0][0]).toBe('https://api.todoist.com/api/v1/tasks/6XGgmFVcrG5RRjVr/close')
    expect(http.calls[0][1].method).toBe('POST')
    expect(loadCache(app).tasks[0].done).toBe(true)
    expect(loadCache(app).tasks[0].send).toBeUndefined()
    expect(tallyOf(loadCache(app))).toBe('0 to do, 1 done')
  })

  it('puts the tick back when Todoist says no, and draws it', () => {
    const app = ready({ fast: true })
    mock.dispatch(() => undefined)
    at(NOW, () => toggle(app, 0))
    todoist({ tick: 503 })
    expect(at(NOW + 100, () => onEvent(app, makeContext({ event: 'sendTicks', payload: { hop: 2 }, hasImage: false })))).toBe(true)
    const cache = loadCache(app)
    expect(cache.tasks[0].done).toBe(false)
    expect(cache.err).toBe('Todoist had trouble (HTTP 503) and could not tick off "Buy milk".')
  })

  it('sends a tick left unsent with a render seconds later', () => {
    const app = ready({ fast: true })
    mock.dispatch(() => undefined)
    at(NOW, () => toggle(app, 0))
    const http = todoist()
    at(NOW + 10000, () => get(app, makeContext()))
    expect(http.calls[0][0]).toBe('https://api.todoist.com/api/v1/tasks/6XGgmFVcrG5RRjVr/close')
    expect(loadCache(app).tasks[0]).toMatchObject({ done: true })
    expect(loadCache(app).tasks[0].send).toBeUndefined()
  })

  it('sends it before the one picture on e-paper', () => {
    const app = ready({ fast: false, paper: true })
    const dispatch = mock.dispatch(() => undefined)
    const http = todoist()
    at(NOW, () => toggle(app, 0))
    expect(dispatch).toHaveBeenCalledTimes(0)
    expect(http.calls[0][0]).toBe('https://api.todoist.com/api/v1/tasks/6XGgmFVcrG5RRjVr/close')
    expect(loadCache(app).tasks[0]).toMatchObject({ done: true })
    // A second tap takes it back.
    at(NOW + 1000, () => toggle(app, 0))
    expect(http.calls[1][0]).toBe('https://api.todoist.com/api/v1/tasks/6XGgmFVcrG5RRjVr/reopen')
    expect(loadCache(app).tasks[0].done).toBe(false)
  })

  it('counts a task done elsewhere as done', () => {
    const app = ready({ fast: false })
    todoist({ tick: 404 })
    at(NOW, () => toggle(app, 0))
    expect(loadCache(app).tasks[0].done).toBe(true)
    expect(loadCache(app).err).toBe('')
  })

  it('has no ring on a task that cannot be ticked', () => {
    const app = appWith()
    todoist({ tasks: [task({ content: '* Groceries' })] })
    at(NOW, () => get(app, makeContext()))
    expect(viewOf(app, loadCache(app), NOW).rows[0].ring).toBeNull()
  })
})

describe('the list', () => {
  it('heads overdue tasks and today\'s, and marks a late time', () => {
    const app = appWith()
    todoist({
      tasks: [
        task({ id: '1', content: 'Report', due: { date: '2026-11-26', is_recurring: false, lang: 'en', string: 'Nov 26' }, priority: 4 }),
        task({ id: '2', content: 'Standup', due: { date: '2026-11-28T09:30:00.000000', is_recurring: true, lang: 'en', string: 'every weekday 9:30' } }),
        task({ id: '3', content: 'Dentist', due: { date: '2026-11-28T16:00:00.000000', is_recurring: false, lang: 'en', string: 'today 16:00' } }),
      ],
    })
    at(NOW, () => get(app, makeContext()))
    const view = viewOf(app, loadCache(app), NOW)
    expect(view.items[0]).toEqual({ head: 'Overdue', late: true })
    expect(view.items[2]).toEqual({ head: 'Today · Sat 28 Nov', late: false })
    expect(view.rows[0].parts[0].text).toBe('26 Nov')
    expect(view.rows[1].parts[0]).toMatchObject({ text: '9:30', cls: 'text-[#d1453b]' })
    expect(view.rows[1].parts[1]).toEqual({ icon: 'repeat' })
    expect(view.rows[2].parts[0]).toMatchObject({ text: '16:00', cls: 'text-slate-500' })
    expect(view.rows[0].ring.color).toBe('#d1453b')
  })

  it('asks for the token before anything else', () => {
    const http = todoist()
    const tree = get(makeApp({ state: {} }), makeContext())
    expect(http.calls).toHaveLength(0)
    expect(tree).toBeTruthy()
  })
})
