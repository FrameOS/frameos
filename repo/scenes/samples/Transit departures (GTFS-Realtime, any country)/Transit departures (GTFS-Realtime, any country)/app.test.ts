import { get } from './app'
import { delayText, INKS, nearestInk, upcoming, whenText } from './board'
import { FeedScanner, parseLines } from './gtfsrt'

// Saturday 28 November 2026, 15:00 UTC (10:00 in Boston).
const NOW = Date.UTC(2026, 10, 28, 15, 0, 0)
const S = NOW / 1000
const MIN = 60 * 1000

function at<T>(when: number, run: () => T): T {
  const real = Date.now
  Date.now = () => when
  try {
    return run()
  } finally {
    Date.now = real
  }
}

// Every string in a JSX tree, to see what a render says.
function textOf(node: any): string {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  if (typeof node.type === 'function') return textOf(node.type(node.props || {}))
  return textOf(node.props?.children)
}

// ---------------------------------------------------------------- protobuf by hand
const chr = (n: number) => String.fromCharCode(n)
const vint = (value: number): string => {
  let out = ''
  let n = value
  while (n >= 128) {
    out += chr((n % 128) | 128)
    n = Math.floor(n / 128)
  }
  return out + chr(n)
}
// A negative int32, as protobuf writes it: ten bytes of two's complement.
const negative = (value: number): string => {
  let v = (BigInt(1) << BigInt(64)) + BigInt(value)
  let out = ''
  while (v >= BigInt(128)) {
    out += chr(Number(v & BigInt(127)) | 128)
    v = v >> BigInt(7)
  }
  return out + chr(Number(v))
}
const num = (field: number, n: number) => vint(field * 8) + vint(n)
const int = (field: number, n: number) => vint(field * 8) + (n < 0 ? negative(n) : vint(n))
const len = (field: number, body: string) => vint(field * 8 + 2) + vint(body.length) + body
const event = (time: number, extra = '') => num(2, time) + extra
const update = (stop: string, departure: string | null, arrival: string | null = null, extra = '') =>
  len(2, len(4, stop) + (arrival !== null ? len(2, arrival) : '') + (departure !== null ? len(3, departure) : '') + extra)
const tripUpdate = (route: string, direction: number, updates: string[], extra = '') =>
  len(3, len(1, len(1, 'trip-' + route) + len(5, route) + num(6, direction)) + updates.join('') + extra)
const entity = (id: string, body: string) => len(2, len(1, id) + body)
const feed = (entities: string[]) => len(1, len(1, '2.0') + num(3, S - 20)) + entities.join('')

// The body as the runtime hands it to onChunk: bytes 0x80 to 0x9f as Windows-1252's characters.
const CP = [0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021, 0x2c6, 0x2030, 0x160, 0x2039, 0x152, 0x8d, 0x17d, 0x8f,
  0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x2dc, 0x2122, 0x161, 0x203a, 0x153, 0x9d, 0x17e, 0x178]
const as1252 = (bytes: string) => bytes.replace(/[\x80-\x9f]/g, (c) => chr(CP[c.charCodeAt(0) - 0x80]))
const pieces = (text: string, size: number) => {
  const out: string[] = []
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size))
  return out
}

const FEED = feed([
  // Red to Alewife (direction 1) from 70076 in 4 min, 2 min late by its delay.
  entity('e1', tripUpdate('Red', 1, [update('70074', event(S + 120)), update('70076', event(S + 240, int(1, 120))), update('70078', null, event(S + 400))])),
  // Red to Ashmont from 70075, a minute early by its timetable time.
  entity('e2', tripUpdate('Red', 0, [update('70075', event(S + 600, num(4, S + 660))), update('70073', event(S + 700))])),
  // A trip that ends at 70075: no departure from there.
  entity('e3', tripUpdate('Red', 0, [update('70077', event(S + 60)), update('70075', null, event(S + 300))])),
  // A deleted entity, and a stop of another board.
  len(2, len(1, 'e4') + num(2, 1) + len(3, len(1, len(5, 'Red')) + update('70075', event(S + 200)))),
  entity('e5', tripUpdate('47', 0, [update('1123', event(S + 900, int(1, -60)))])),
  // A canceled trip (schedule_relationship 3), and one that skips 70076.
  entity('e6', len(3, len(1, len(5, 'Orange') + num(4, 3)) + update('70076', event(S + 1200)))),
  entity('e7', tripUpdate('Red', 1, [update('70076', event(S + 1500), null, num(5, 1)), update('70080', event(S + 1600))])),
])

describe('a GTFS-Realtime feed read as it streams in', () => {
  it('finds the departures at the stops asked for, whatever the pieces', () => {
    const lines = parseLines('Red | Red | #da291c | Ashmont/Braintree | Alewife\n# a comment\n47 | 47')
    for (const size of [1, 7, 64, 100000]) {
      const scanner = new FeedScanner([['70075', '70076'], ['1123']], lines, NOW)
      for (const piece of pieces(as1252(FEED), size)) scanner.push(piece)
      const scan = scanner.end()
      expect(scan.entities).toBe(7)
      expect(scan.feedTime).toBe(S - 20)
      const here = scan.stops[0].list
      expect(here.map((d) => [d.line, d.to, d.at, d.delay, d.gone])).toEqual([
        ['Red', 'Alewife', (S + 240) * 1000, 120, false],
        ['Red', 'Ashmont/Braintree', (S + 600) * 1000, -60, false],
        ['Orange', '', (S + 1200) * 1000, null, true],
        ['Red', 'Alewife', (S + 1500) * 1000, null, true],
      ])
      expect(here[0].color).toBe('DA291C')
      expect(scan.stops[1].list.map((d) => [d.line, d.delay])).toEqual([['47', -60]])
    }
  })

  it('reads a body that is one character a byte, and refuses what is no feed', () => {
    const scanner = new FeedScanner([['70075']], {}, NOW)
    scanner.push(FEED, true)
    expect(scanner.end().stops[0].list.length).toBe(1)
    expect(() => new FeedScanner([['1']], {}, NOW).push('<html><body>Not found</body></html>')).toThrow('not a GTFS-Realtime feed')
    expect(() => new FeedScanner([['1']], {}, NOW).end()).toThrow('the feed was empty')
  })

  it('reads the lines table', () => {
    expect(parseLines('Green-B | B | 00843D | Boston College | Government Center\nX|')).toEqual({
      'Green-B': { label: 'B', color: '00843D', to: ['Boston College', 'Government Center'] },
      X: { label: 'X', color: '', to: ['', ''] },
    })
  })
})

describe('the board', () => {
  it('counts down, and says delays and lines as each panel shows them', () => {
    expect(whenText(NOW + 20 * 1000, NOW, false)).toEqual({ big: 'Now', unit: '' })
    expect(whenText(NOW + 4.9 * MIN, NOW, false)).toEqual({ big: '4', unit: 'min' })
    expect(whenText(NOW + 75 * MIN, NOW, true).big).toMatch(/^\d{1,2}:\d\d (am|pm)$/)
    expect([delayText(130), delayText(-61), delayText(20), delayText(null)]).toEqual(['+2', '-1', '', ''])
    expect([nearestInk('DA291C'), nearestInk('FFC72C'), nearestInk('00843D'), nearestInk('003DA5'), nearestInk('7C878E')]).toEqual([
      INKS.red, INKS.yellow, INKS.green, INKS.blue, INKS.black,
    ])
  })

  it('leaves out what is gone, what cannot be caught on foot, and other lines', () => {
    const list = [-2, 3, 8, 15].map((m, i) => ({ line: i % 2 ? '47' : 'Red', color: '', text: '', to: '', at: NOW + m * MIN, live: true, delay: null, gone: false, where: '' }))
    expect(upcoming(list, NOW, 0, []).map((d) => (d.at - NOW) / MIN)).toEqual([3, 8, 15])
    expect(upcoming(list, NOW, 5, []).map((d) => (d.at - NOW) / MIN)).toEqual([8, 15])
    expect(upcoming(list, NOW, 0, ['red']).map((d) => (d.at - NOW) / MIN)).toEqual([8])
  })
})

describe('the scene on a GTFS-Realtime feed', () => {
  const realFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = realFetch
  })
  const STATE = { stop: 'Home = 70076', feedUrl: 'https://example.com/tu.pb', lines: 'Red | Red | #DA291C | Ashmont | Alewife' }

  it('streams the feed where the runtime hands it over in pieces', () => {
    const fake: any = (url: string, init: any) => {
      expect(url).toBe('https://example.com/tu.pb')
      const info: any = { status: 200, headers: {}, done: false, bytes: 0 }
      for (const piece of pieces(as1252(FEED), 16)) init.onChunk(piece, info)
      info.done = true
      init.onChunk('', info)
      return Promise.resolve({ ok: true })
    }
    fake.chunks = true
    globalThis.fetch = fake
    const app = makeApp({ state: STATE })
    const tree = at(NOW, () => get(app, makeContext()))
    expect(app.state.board.stops[0].list.map((d: any) => [d.line, d.to, d.color])).toEqual([
      ['Red', 'Alewife', 'DA291C'],
      ['Orange', '', ''],
      ['Red', 'Alewife', 'DA291C'],
    ])
    const said = textOf(tree)
    expect(said).toContain('Home')
    expect(said).toContain('Canceled')
  })

  it('draws the last ones while the feed comes in between renders, then again', () => {
    let onChunk: any = null
    const fake: any = (url: string, init: any) => {
      onChunk = init.onChunk
      return new Promise(() => {})
    }
    fake.chunks = true
    globalThis.fetch = fake
    const dispatch = mock.dispatch(() => undefined)
    const app = makeApp({ state: STATE })
    const tree = at(NOW, () => get(app, makeContext()))
    expect(textOf(tree)).toContain('Loading departures from GTFS-Realtime')
    at(NOW + 2000, () => {
      onChunk(as1252(FEED), { status: 200, headers: {}, done: false })
      onChunk('', { status: 200, headers: {}, done: true })
    })
    expect(dispatch.calls).toEqual([['render']])
    expect(app.state.board.stops[0].list.length).toBe(3)
  })

  it('reads a feed whole on a runtime without pieces, and a big one not on a board', () => {
    const fake: any = () => Promise.reject(new Error('not this way'))
    globalThis.fetch = fake
    const http = mock.httpRequest((url: string, options: any) => {
      if (options.method === 'HEAD') return { status: 200, headers: { 'content-length': '2000000' }, body: '' }
      expect(options.base64).toBe(true)
      return { status: 200, headers: {}, bodyBase64: btoa(FEED) }
    })
    const pi = makeApp({ state: STATE })
    at(NOW, () => get(pi, makeContext()))
    expect(pi.state.board.error).toBe('')
    expect(pi.state.board.stops[0].list.length).toBe(3)
    const board = makeApp({ state: STATE, frame: { embedded: true } })
    at(NOW, () => get(board, makeContext()))
    expect(board.state.board.error).toContain('this feed is 1953 KB, too big for this frame to read at once')
    expect(http.calls.filter((call: any) => call[1].method === 'HEAD').length).toBe(1)
  })
})

describe('the scene, set up', () => {
  it('asks for a feed, then a stop, and says what went wrong before anything came', () => {
    expect(textOf(get(makeApp({ state: { feedUrl: '', stop: '70076' } }), makeContext()))).toContain('any agency')
    expect(textOf(get(makeApp({ state: { feedUrl: 'https://example.com/tu.pb', stop: '' } }), makeContext()))).toContain('the stop_id the feed uses')
    const realFetch = globalThis.fetch
    const fake: any = (url: string, init: any) => {
      init.onChunk('<html><body>Gone</body></html>', { status: 200, headers: {}, done: false })
      return Promise.resolve({ ok: true })
    }
    fake.chunks = true
    globalThis.fetch = fake
    try {
      const app = makeApp({ state: { feedUrl: 'https://example.com/tu.pb', stop: '70076' } })
      const said = textOf(at(NOW, () => get(app, makeContext())))
      expect(said).toContain('GTFS-Realtime: not a GTFS-Realtime feed')
      // The stop's first id, until it is given a name.
      fake.chunks = true
      globalThis.fetch = (url: string, init: any) => {
        for (const piece of pieces(as1252(FEED), 4096)) init.onChunk(piece, { status: 200, headers: {}, done: false })
        init.onChunk('', { status: 200, headers: {}, done: true })
        return Promise.resolve({ ok: true })
      }
      ;(globalThis.fetch as any).chunks = true
      frameos.remember('force', true)
      expect(textOf(at(NOW + 1000, () => get(app, makeContext())))).toContain('Stop 70076')
    } finally {
      globalThis.fetch = realFetch
    }
  })
})
