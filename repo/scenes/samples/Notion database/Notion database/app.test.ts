import { get, loadCache, onEvent, tallyOf, toggle, viewOf } from './app'
import { notionId, plan, queryBody, queryPath, readDate, readValue, slimSchema } from './notion'

// The bodies below are shaped as Notion's API reference shows them, version
// 2025-09-03 (developers.notion.com: "Retrieve a database", "Retrieve a data
// source", "Query a data source", "Page", "Page property values", "Status codes").
const DB = '248104cd-477e-80fd-b757-e945d38000bd'
const DS = 'bc1211ca-e3f1-4939-ae34-5260b16f627c'
const text = (content: string) => [{
  type: 'text', text: { content, link: null },
  annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' },
  plain_text: content, href: null,
}]
const DATABASE = {
  object: 'database', id: DB, title: text('Launch tasks'),
  parent: { type: 'page_id', page_id: '255104cd-477e-808c-b279-d39ab803a7d2' }, is_inline: false, in_trash: false,
  created_time: '2025-08-07T10:11:07.504-07:00', last_edited_time: '2025-08-10T15:53:11.386-07:00',
  data_sources: [{ id: DS, name: 'Launch tasks' }], icon: null, cover: null,
}
const SOURCE = {
  object: 'data_source', id: DS, created_time: '2021-07-08T23:50:00.000Z', last_edited_time: '2021-07-08T23:50:00.000Z',
  title: text('Launch tasks'),
  properties: {
    'In stock': { id: 'fk%5EY', name: 'In stock', type: 'checkbox', checkbox: {} },
    Title: { id: 'title', name: 'Title', type: 'title', title: {} },
    Status: {
      id: 'Z%3ClH', name: 'Status', type: 'status',
      status: {
        options: [
          { id: 'o1', name: 'Not started', color: 'default', description: null },
          { id: 'o2', name: 'In progress', color: 'blue', description: null },
          { id: 'o3', name: 'Done', color: 'green', description: null },
          { id: 'o4', name: 'Won\'t do', color: 'gray', description: null },
        ],
        groups: [
          { id: 'g1', name: 'To-do', color: 'gray', option_ids: ['o1'] },
          { id: 'g2', name: 'In progress', color: 'blue', option_ids: ['o2'] },
          { id: 'g3', name: 'Complete', color: 'green', option_ids: ['o3', 'o4'] },
        ],
        default_option: 'o1',
      },
    },
    'Due date': { id: 'M%3BBw', name: 'Due date', type: 'date', date: {} },
    Owner: { id: '%3EuNz', name: 'Owner', type: 'people', people: {} },
  },
  parent: { type: 'database_id', database_id: DB },
  database_parent: { type: 'page_id', page_id: '98ad959b-2b6a-4774-80ee-00246fb0ea9b' },
}
const page = (id: string, title: string, status: string, due: string | null, ticked: boolean) => ({
  object: 'page', id, created_time: '2026-11-20T09:00:00.000Z', last_edited_time: '2026-11-27T16:12:00.000Z', in_trash: false,
  is_locked: false, url: `https://app.notion.com/p/${id.replace(/-/g, '')}`, public_url: null, icon: null, cover: null,
  parent: { type: 'data_source_id', data_source_id: DS, database_id: DB },
  created_by: { object: 'user', id: 'u1' }, last_edited_by: { object: 'user', id: 'u1' },
  properties: {
    'Due date': { id: 'M%3BBw', type: 'date', date: due ? { start: due, end: null, time_zone: null } : null },
    Status: { id: 'Z%3ClH', type: 'status', status: { id: 'x', name: status, color: status === 'In progress' ? 'blue' : 'default' } },
    'In stock': { id: 'fk%5EY', type: 'checkbox', checkbox: ticked },
    Title: { id: 'title', type: 'title', title: text(title) },
  },
})
const PAGES = [
  page('be633bf1-dfa0-436d-b259-571129a590e5', 'Bug bash', 'Not started', '2023-02-23', false),
  // Nine this morning where the test runs: past at NOW (10:20) in every zone.
  page('be633bf1-dfa0-436d-b259-571129a590e6', 'Write the launch post', 'In progress', new Date(2026, 10, 28, 9, 0, 0).toISOString(), false),
]
const list = (results: any[], more = false) => ({
  object: 'list', results, next_cursor: more ? 'cursor-2' : null, has_more: more, type: 'page_or_data_source', page_or_data_source: {},
})
const error = (status: number, code: string, message: string) => ({ object: 'error', status, code, message, request_id: 'req-1' })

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

// A Notion that answers the database, the data source, the query and the
// writes, and keeps every request it was sent.
function notion(options: { database?: any; source?: any; query?: any; patch?: any } = {}) {
  return mock.httpRequest((url: string) => {
    if (url.includes('/databases/')) return options.database ?? mock.json(DATABASE)
    if (/\/data_sources\/[^/?]+\/query/.test(url)) return options.query ?? mock.json(list(PAGES))
    if (url.includes('/data_sources/')) return options.source ?? mock.json(SOURCE)
    if (url.includes('/pages/')) return options.patch ?? mock.json(PAGES[0])
    return mock.response(400, error(400, 'invalid_request_url', 'Invalid request URL.'))
  })
}

const TOKEN = 'ntn_000000000000000000000000000000000000000000000'
const LINK = `https://www.notion.so/acme/Launch-tasks-${DB.replace(/-/g, '')}?v=148104cd477e80bb928f000ce197ddf2`
const appWith = (state = {}, frame = {}) =>
  makeApp({ state: { token: TOKEN, database: LINK, property1: 'Status', property2: 'Due date', checkbox: 'In stock', ...state }, frame })

describe('ids', () => {
  it('finds the database in a link or an id', () => {
    expect(notionId(LINK)).toBe(DB)
    expect(notionId('https://www.notion.so/248104cd477e80fdb757e945d38000bd?v=148104cd477e80bb928f000ce197ddf2')).toBe(DB)
    expect(notionId('https://app.notion.com/p/Launch-tasks-248104cd477e80fdb757e945d38000bd')).toBe(DB)
    expect(notionId('https://www.notion.so/acme/Launch-tasks-248104cd477e80fdb757e945d38000bd?v=1&p=a8aec43384f447ed84390e8e42c2e089&pm=s')).toBe(DB)
    expect(notionId(DB)).toBe(DB)
    expect(notionId('248104CD477E80FDB757E945D38000BD')).toBe(DB)
    expect(notionId(`collection://${DS}`)).toBe(DS)
    expect(notionId('Launch tasks')).toBe('')
    expect(notionId('')).toBe('')
  })
})

describe('reading what Notion sends', () => {
  it('reads dates with and without a time', () => {
    expect(readDate('2023-02-23')).toEqual({ d: '2023-02-23', ms: 0 })
    expect(readDate('2026-11-28T09:00:00.000+01:00').ms).toBe(Date.UTC(2026, 10, 28, 8, 0, 0))
    expect(readDate('2026-11-28T09:00:00.000Z').ms).toBe(Date.UTC(2026, 10, 28, 9, 0, 0))
    expect(readDate('2026-11-28T09:00:00').ms).toBe(new Date(2026, 10, 28, 9, 0, 0).getTime())
    expect(readDate('soon')).toBeNull()
  })

  it('reads each kind of property value as a row draws it', () => {
    expect(readValue('Status', { id: 'a', type: 'status', status: { id: 'x', name: 'Not started', color: 'default' } })).toEqual({ k: 'chip', t: 'Not started', c: 'default', s: 1 })
    expect(readValue('Kind', { id: 'a', type: 'select', select: { id: 'x', name: 'Bug', color: 'red' } })).toEqual({ k: 'chip', t: 'Bug', c: 'red' })
    expect(readValue('Tags', { id: 'a', type: 'multi_select', multi_select: [{ id: '1', name: 'TypeScript', color: 'purple' }, { id: '2', name: 'JavaScript', color: 'yellow' }] }))
      .toEqual({ k: 'chips', l: [{ t: 'TypeScript', c: 'purple' }, { t: 'JavaScript', c: 'yellow' }] })
    expect(readValue('Done', { id: 'a', type: 'checkbox', checkbox: true })).toEqual({ k: 'check', v: true, n: 'Done' })
    expect(readValue('Estimate', { id: 'a', type: 'number', number: 2.5 })).toEqual({ k: 'text', t: '2.5', n: 'Estimate' })
    expect(readValue('Owner', { id: 'a', type: 'people', people: [{ object: 'user', id: 'u', name: 'Ana Silva' }, { object: 'user', id: 'v' }] })).toEqual({ k: 'text', t: 'Ana Silva', n: '@' })
    expect(readValue('Site', { id: 'a', type: 'url', url: 'https://www.frameos.net/docs' })).toEqual({ k: 'text', t: 'frameos.net', n: 'link' })
    expect(readValue('Notes', { id: 'a', type: 'rich_text', rich_text: text('Call  back\nlater') })).toEqual({ k: 'text', t: 'Call back later' })
    expect(readValue('ID', { id: 'a', type: 'unique_id', unique_id: { number: 42, prefix: 'TASK' } })).toEqual({ k: 'text', t: 'TASK-42' })
    expect(readValue('Days', { id: 'a', type: 'formula', formula: { type: 'number', number: 16 } })).toEqual({ k: 'text', t: '16', n: 'Days' })
    expect(readValue('Total', { id: 'a', type: 'rollup', rollup: { type: 'number', number: 8, function: 'sum' } })).toEqual({ k: 'text', t: '8', n: 'Total' })
    expect(readValue('Blocked by', { id: 'a', type: 'relation', relation: [{ id: 'p1' }, { id: 'p2' }], has_more: false })).toEqual({ k: 'text', t: '2', n: 'Blocked by' })
    expect(readValue('Due', { id: 'a', type: 'date', date: null })).toBeNull()
    expect(readValue('Status', { id: 'a', type: 'status', status: null })).toBeNull()
  })

  it('keeps of the schema what the scene reads', () => {
    const slim = slimSchema(SOURCE, ['Status'])
    expect(slim.titleName).toBe('Title')
    expect(slim.props['In stock']).toEqual({ id: 'fk%5EY', type: 'checkbox' })
    expect(slim.props.Status.opts).toEqual({ 'Not started': 'default', 'In progress': 'blue', Done: 'green', "Won't do": 'gray' })
    expect(slim.props.Status.groups.Complete).toEqual(['Done', "Won't do"])
  })
})

describe('the query', () => {
  const schema = { ds: DS, src: DB, title: 'Launch tasks', titleName: 'Title', props: slimSchema(SOURCE, ['Status']).props }
  const settings = (over = {}) => ({
    token: TOKEN, database: LINK, property1: 'Status', property2: 'Due date', checkbox: 'In stock', hideChecked: true,
    hideStatus: 'Done', sortBy: '', sortOrder: 'ascending', ...over,
  })

  it('leaves out the ticked rows and the done ones, soonest first', () => {
    const shown = plan(schema, settings())
    expect(queryBody(schema, settings(), shown, 25)).toEqual({
      page_size: 25,
      filter: { and: [{ property: 'In stock', checkbox: { equals: false } }, { property: 'Status', status: { does_not_equal: 'Done' } }] },
      sorts: [{ property: 'Due date', direction: 'ascending' }],
    })
  })

  it('takes a whole status group, and ignores a status that is not there', () => {
    const s = settings({ hideChecked: false, hideStatus: 'complete, Archived' })
    expect(queryBody(schema, s, plan(schema, s), 25).filter).toEqual({
      and: [{ property: 'Status', status: { does_not_equal: 'Done' } }, { property: 'Status', status: { does_not_equal: "Won't do" } }],
    })
    const none = settings({ hideChecked: false, hideStatus: '' })
    expect(queryBody(schema, none, plan(schema, none), 25).filter).toBeUndefined()
  })

  it('sorts by a property, or by when rows were made or changed', () => {
    const byStatus = settings({ sortBy: 'status', sortOrder: 'descending' })
    expect(queryBody(schema, byStatus, plan(schema, byStatus), 25).sorts).toEqual([{ property: 'Status', direction: 'descending' }])
    const edited = settings({ sortBy: 'edited', sortOrder: 'descending' })
    expect(queryBody(schema, edited, plan(schema, edited), 25).sorts).toEqual([{ timestamp: 'last_edited_time', direction: 'descending' }])
    const plainRows = settings({ property1: 'Owner', property2: '' })
    expect(queryBody(schema, plainRows, plan(schema, plainRows), 25).sorts).toEqual([{ timestamp: 'created_time', direction: 'descending' }])
  })

  it('asks only for the properties a row draws, by their ids as Notion wrote them', () => {
    expect(queryPath(schema, plan(schema, settings()))).toBe(`/data_sources/${DS}/query?filter_properties=title&filter_properties=Z%3ClH&filter_properties=M%3BBw&filter_properties=fk%5EY`)
  })

  it('finds a property by the start of its name, and says which names are not there', () => {
    expect(plan(schema, settings({ property1: 'status', property2: 'Due' }))).toMatchObject({ p1: 'Status', p2: 'Due date', notes: [] })
    const shown = plan(schema, settings({ property2: 'Deadline', checkbox: 'Status' }))
    expect(shown.notes).toEqual(['No property called "Deadline"', '"Status" is no checkbox'])
    expect(shown.checkbox).toBe('')
  })
})

describe('a render', () => {
  it('finds the data source of the database, then asks for a page of rows', () => {
    const http = notion()
    const app = appWith()
    at(NOW, () => get(app, makeContext()))
    expect(http.calls.map((call) => `${call[1].method} ${call[0].split('?')[0]}`)).toEqual([
      `GET https://api.notion.com/v1/databases/${DB}`,
      `GET https://api.notion.com/v1/data_sources/${DS}`,
      `POST https://api.notion.com/v1/data_sources/${DS}/query`,
    ])
    const [, request] = http.calls[2]
    expect(request.headers).toMatchObject({ Authorization: `Bearer ${TOKEN}`, 'Notion-Version': '2025-09-03', 'Content-Type': 'application/json' })
    expect(JSON.parse(request.body).page_size).toBe(50)
    const cache = loadCache(app)
    expect(cache.schema.title).toBe('Launch tasks')
    expect(cache.rows).toEqual([
      { id: 'be633bf1-dfa0-436d-b259-571129a590e5', t: 'Bug bash', c: false, a: { k: 'chip', t: 'Not started', c: 'default', s: 1 }, b: { k: 'date', d: '2023-02-23', ms: 0 } },
      {
        id: 'be633bf1-dfa0-436d-b259-571129a590e6', t: 'Write the launch post', c: false, a: { k: 'chip', t: 'In progress', c: 'blue', s: 1 },
        b: { k: 'date', d: '2026-11-28', ms: new Date(2026, 10, 28, 9, 0, 0).getTime() },
      },
    ])
    expect(tallyOf(cache)).toBe('2 to do')
  })

  it('takes a data source\'s own id', () => {
    const http = notion({ database: mock.response(404, error(404, 'object_not_found', `Could not find database with ID: ${DS}.`)) })
    const app = appWith({ database: DS })
    at(NOW, () => get(app, makeContext()))
    expect(http.calls[1][0]).toBe(`https://api.notion.com/v1/data_sources/${DS}`)
    expect(http.calls[2][0]).toContain(`/data_sources/${DS}/query?`)
    expect(loadCache(app).rows).toHaveLength(2)
  })

  it('asks for less on an ESP32, and reads the schema again only every few hours', () => {
    const http = notion()
    const app = appWith({ refreshInterval: 900 }, { embedded: true })
    at(NOW, () => get(app, makeContext()))
    expect(JSON.parse(http.calls[2][1].body).page_size).toBe(25)
    at(NOW + 5 * MINUTE, () => get(app, makeContext()))
    expect(http.calls).toHaveLength(3)
    at(NOW + 15 * MINUTE, () => get(app, makeContext()))
    expect(http.calls).toHaveLength(4)
    expect(http.calls[3][0]).toContain('/query?')
  })

  it('says when there are more rows than a page', () => {
    notion({ query: mock.json(list(PAGES, true)) })
    const app = appWith({ checkbox: '' })
    at(NOW, () => get(app, makeContext()))
    expect(tallyOf(loadCache(app))).toBe('2+ rows')
  })

  it('marks a date that has passed on a row still to do', () => {
    notion()
    const app = appWith()
    at(NOW, () => get(app, makeContext()))
    const view = viewOf(app, loadCache(app), NOW)
    expect(view.rows[0].parts[1]).toMatchObject({ text: '23 Feb 2023', cls: 'text-[#d1453b]' })
    expect(view.rows[1].parts[1]).toMatchObject({ text: 'Today 9:00', cls: 'text-[#d1453b]' })
    expect(view.rows[0].ring).toMatchObject({ square: true })
  })
})

describe('when something goes wrong', () => {
  it('says the database is not shared with the connection', () => {
    const notFound = mock.response(404, error(404, 'object_not_found', `Could not find database with ID: ${DB}. Make sure the relevant pages and databases are shared with your connection "Frame".`))
    notion({ database: notFound, source: mock.response(404, error(404, 'object_not_found', `Could not find data_source with ID: ${DB}.`)) })
    const app = appWith()
    at(NOW, () => get(app, makeContext()))
    expect(loadCache(app).err).toContain('share the database with your connection')
    expect(loadCache(app).rows).toHaveLength(0)
  })

  it('says the token was refused, and keeps the rows it had', () => {
    notion()
    const app = appWith()
    at(NOW, () => get(app, makeContext()))
    const http = notion({ query: mock.response(401, { ...error(401, 'unauthorized', 'API token is invalid.'), additional_data: { reason: 'token_invalid' } }) })
    at(NOW + 20 * MINUTE, () => get(app, makeContext()))
    const cache = loadCache(app)
    expect(http.calls).toHaveLength(1)
    expect(cache.err).toBe("Notion refused the integration token. Check the scene's Integration token setting.")
    expect(cache.stale).toBe(true)
    expect(cache.rows).toHaveLength(2)
    expect(cache.at).toBe(NOW)
  })

  it('waits as long as Notion asks when it is rate limited', () => {
    notion()
    const app = appWith()
    at(NOW, () => get(app, makeContext()))
    notion({ query: mock.response(429, error(429, 'rate_limited', 'You have been rate limited. Please try again later.'), { headers: { 'retry-after': '120' } }) })
    at(NOW + 20 * MINUTE, () => get(app, makeContext()))
    expect(loadCache(app).err).toBe('Notion asks to slow down. Trying again in 2 min.')
    expect(app.nextSleep).toBe(120)
  })

  it('tries again in two minutes when the network is down', () => {
    notion()
    const app = appWith()
    at(NOW, () => get(app, makeContext()))
    notion({ query: { status: 0, error: 'Connection timed out' } })
    at(NOW + 20 * MINUTE, () => get(app, makeContext()))
    expect(loadCache(app).err).toBe('Could not reach Notion to read the rows: Connection timed out.')
    expect(app.nextSleep).toBe(120)
  })

  it('reads the schema again after a query Notion could not read', () => {
    notion()
    const app = appWith()
    at(NOW, () => get(app, makeContext()))
    notion({ query: mock.response(400, error(400, 'validation_error', 'Could not find property with name or id: Due date')) })
    at(NOW + 20 * MINUTE, () => get(app, makeContext()))
    expect(loadCache(app).err).toBe('Notion could not read the rows: Could not find property with name or id: Due date')
    expect(loadCache(app).sAt).toBe(0)
  })
})

describe('ticking a row', () => {
  const ready = (frame = {}) => {
    const app = appWith({}, frame)
    notion()
    at(NOW, () => get(app, makeContext()))
    return app
  }

  it('shows the tick at once and sends it right after', () => {
    const app = ready({ fast: true })
    const dispatch = mock.dispatch(() => undefined)
    const http = notion()
    at(NOW, () => toggle(app, 0))
    expect(loadCache(app).rows[0]).toMatchObject({ c: true, send: true })
    expect(dispatch).toHaveBeenCalledWith('sendTicks', { hop: 1 })
    at(NOW + 50, () => get(app, makeContext()))
    expect(http.calls).toHaveLength(0)
    expect(at(NOW + 60, () => onEvent(app, makeContext({ event: 'sendTicks', payload: { hop: 1 }, hasImage: false })))).toBe(false)
    expect(dispatch).toHaveBeenLastCalledWith('sendTicks', { hop: 2 })
    expect(at(NOW + 100, () => onEvent(app, makeContext({ event: 'sendTicks', payload: { hop: 2 }, hasImage: false })))).toBe(false)
    const [url, request] = http.calls[0]
    expect(url).toBe('https://api.notion.com/v1/pages/be633bf1-dfa0-436d-b259-571129a590e5?filter_properties=fk%5EY')
    expect(request.method).toBe('PATCH')
    expect(JSON.parse(request.body)).toEqual({ properties: { 'In stock': { checkbox: true } } })
    expect(loadCache(app).rows[0].c).toBe(true)
    expect(loadCache(app).rows[0].send).toBeUndefined()
    expect(tallyOf(loadCache(app))).toBe('1 to do, 1 done')
  })

  it('puts the tick back when the connection may not change pages', () => {
    const app = ready({ fast: true })
    mock.dispatch(() => undefined)
    at(NOW, () => toggle(app, 0))
    notion({ patch: mock.response(403, error(403, 'restricted_resource', 'API token does not have access to this resource.')) })
    expect(at(NOW + 100, () => onEvent(app, makeContext({ event: 'sendTicks', payload: { hop: 2 }, hasImage: false })))).toBe(true)
    const cache = loadCache(app)
    expect(cache.rows[0].c).toBe(false)
    expect(cache.err).toBe('Notion would not let this connection tick "Bug bash": give it the capability in its settings (API token does not have access to this resource.).')
  })

  it('sends it before the one picture on e-paper, and takes it back on a second tap', () => {
    const app = ready({ fast: false, paper: true })
    const http = notion()
    at(NOW, () => toggle(app, 0))
    expect(JSON.parse(http.calls[0][1].body)).toEqual({ properties: { 'In stock': { checkbox: true } } })
    at(NOW + 1000, () => toggle(app, 0))
    expect(JSON.parse(http.calls[1][1].body)).toEqual({ properties: { 'In stock': { checkbox: false } } })
    expect(loadCache(app).rows[0].c).toBe(false)
  })

  it('has no box without a checkbox property', () => {
    notion()
    const app = appWith({ checkbox: '' })
    at(NOW, () => get(app, makeContext()))
    expect(viewOf(app, loadCache(app), NOW).rows[0].ring).toBeNull()
    const http = notion()
    at(NOW, () => toggle(app, 0))
    expect(http.calls).toHaveLength(0)
  })
})

describe('setup', () => {
  it('asks for the token and the database before anything else', () => {
    const http = notion()
    expect(get(makeApp({ state: { token: TOKEN } }), makeContext())).toBeTruthy()
    expect(get(makeApp({ state: { database: LINK } }), makeContext())).toBeTruthy()
    expect(http.calls).toHaveLength(0)
  })
})
