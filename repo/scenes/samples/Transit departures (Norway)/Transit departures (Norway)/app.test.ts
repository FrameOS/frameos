import { get } from './app'
import { delayText, INKS, nearestInk, upcoming, whenText } from './board'
import { entur, enturStopId } from './entur'

// Saturday 28 November 2026, 15:00 UTC (16:00 in Oslo).
const NOW = Date.UTC(2026, 10, 28, 15, 0, 0)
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

// Entur's answers, shaped as api.entur.io sends them.
const FOUND = { features: [{ properties: { id: 'NSR:StopPlace:58366', name: 'Jernbanetorget', label: 'Jernbanetorget, Oslo' } }] }
const call = (realtime: boolean, aimed: string, expected: string, to: string, quay: string, code: string, mode: string, presentation: any, cancellation = false) => ({
  realtime, cancellation, aimedDepartureTime: aimed, expectedDepartureTime: expected,
  destinationDisplay: { frontText: to }, quay: { publicCode: quay },
  serviceJourney: { line: { publicCode: code, transportMode: mode, presentation } },
})
const CALLS = {
  data: {
    place: {
      name: 'Jernbanetorget',
      estimatedCalls: [
        call(false, '2026-11-28T16:10:00+01:00', '2026-11-28T16:10:00+01:00', 'Ljabru', 'D', '19', 'tram', null),
        call(true, '2026-11-28T16:02:00+01:00', '2026-11-28T16:05:00+01:00', 'Kolsås', '2', '3', 'metro', { colour: 'EC700C', textColour: 'FFFFFF' }),
        call(true, '2026-11-28T16:12:00+01:00', '2026-11-28T16:12:00+01:00', 'Grorud T', 'A', '31', 'bus', { colour: 'E60000', textColour: 'FFFFFF' }, true),
      ],
    },
  },
}

describe('Entur', () => {
  it('looks a stop up by its name, and reads its calls', () => {
    const http = mock.httpRequest((url: string, options: any) => {
      expect(options.headers['ET-Client-Name']).toBe('frameos-transitdepartures')
      if (url.indexOf('/geocoder/') > 0) {
        expect(url).toContain('text=Jernbanetorget')
        return mock.json(FOUND)
      }
      expect(options.method).toBe('POST')
      expect(JSON.parse(options.body).query).toContain('stopPlace(id: "NSR:StopPlace:58366")')
      return mock.json(CALLS)
    })
    const found = enturStopId('Jernbanetorget')
    expect(found).toEqual({ id: 'NSR:StopPlace:58366', name: 'Jernbanetorget' })
    // An id needs no lookup.
    expect(enturStopId('NSR:Quay:7203')).toEqual({ id: 'NSR:Quay:7203', name: '' })
    const stop = entur(found.id, NOW)
    expect(stop.list.map((d) => [d.line, d.color, d.to, (d.at - NOW) / MIN, d.live, d.delay, d.gone, d.where])).toEqual([
      ['3', 'EC700C', 'Kolsås', 5, true, 180, false, 'Platform 2'],
      ['19', '0B91EF', 'Ljabru', 10, false, null, false, 'Stop D'],
      ['31', 'E60000', 'Grorud T', 12, true, 0, true, 'Stop A'],
    ])
    expect(http.calls.length).toBe(2)
  })

  it('asks a quay as a quay, and says when a stop is not there', () => {
    mock.httpRequest((url: string, options: any) => {
      if (url.indexOf('/geocoder/') > 0) return mock.json({ features: [] })
      expect(JSON.parse(options.body).query).toContain('quay(id: "NSR:Quay:7203")')
      return mock.json({ data: { place: null } })
    })
    expect(() => enturStopId('Nowhere')).toThrow('no stop called "Nowhere"')
    expect(() => entur('NSR:Quay:7203', NOW)).toThrow('no stop with the id NSR:Quay:7203')
  })
})

const departure = (minutes: number) => ({ line: '3', color: 'EC700C', text: 'FFFFFF', to: 'Kolsås', at: NOW + minutes * MIN, live: true, delay: null, gone: false, where: '' })

describe('the scene', () => {
  it('looks each stop up once, and keeps it with the board', () => {
    const http = mock.httpRequest((url: string) => mock.json(url.indexOf('/geocoder/') > 0 ? FOUND : CALLS))
    const app = makeApp({ state: { stop: 'Jernbanetorget', stop2: '' } })
    const tree = at(NOW, () => get(app, makeContext()))
    expect(app.state.board.names).toEqual({ Jernbanetorget: { id: 'NSR:StopPlace:58366', name: 'Jernbanetorget' } })
    expect(textOf(tree)).toContain('Kolsås')
    frameos.remember('force', true)
    at(NOW + 60 * 1000, () => get(app, makeContext()))
    expect(http.calls.filter((c: any) => String(c[0]).indexOf('/geocoder/') > 0).length).toBe(1)
    expect(http.calls.length).toBe(3)
  })

  it('keeps the last good departures when Entur fails, and says so', () => {
    mock.httpRequest(() => mock.response(502, 'bad gateway'))
    const kept = { key: 'NSR:StopPlace:58366', at: NOW - 5 * MIN, tried: NOW - 5 * MIN, error: '', stops: [{ name: 'Jernbanetorget', list: [departure(-1), departure(3), departure(9)] }] }
    const app = makeApp({ state: { stop: 'NSR:StopPlace:58366', stop2: '', board: kept } })
    const tree = at(NOW, () => get(app, makeContext()))
    expect(app.state.board.error).toBe('HTTP 502')
    const said = textOf(tree)
    expect(said).toContain('Entur: HTTP 502.')
    expect(said.split('Kolsås').length - 1).toBe(2)
  })

  it('asks for a stop, and says what went wrong before anything came', () => {
    expect(textOf(get(makeApp({ state: { stop: '', stop2: '' } }), makeContext()))).toContain('its name as Entur knows it')
    mock.httpRequest(() => mock.json({ features: [] }))
    const app = makeApp({ state: { stop: 'Nowhere', stop2: '' } })
    expect(textOf(at(NOW, () => get(app, makeContext())))).toContain('Entur: no stop called "Nowhere".')
  })
})

describe('the board', () => {
  it('counts down, and says delays and lines as each panel shows them', () => {
    expect(whenText(NOW + 20 * 1000, NOW, false)).toEqual({ big: 'Now', unit: '' })
    expect(whenText(NOW + 4.9 * MIN, NOW, false)).toEqual({ big: '4', unit: 'min' })
    expect(whenText(NOW + 75 * MIN, NOW, true).big).toMatch(/^\d{1,2}:\d\d (am|pm)$/)
    expect([delayText(130), delayText(-61), delayText(20), delayText(null)]).toEqual(['+2', '-1', '', ''])
    expect([nearestInk('E60000'), nearestInk('FFC72C'), nearestInk('00843D'), nearestInk('0B91EF'), nearestInk('2C3E50')]).toEqual([
      INKS.red, INKS.yellow, INKS.green, INKS.blue, INKS.black,
    ])
  })

  it('leaves out what is gone, what cannot be caught on foot, and other lines', () => {
    const list = [-2, 3, 8, 15].map((m, i) => ({ ...departure(m), line: i % 2 ? '31' : '3' }))
    expect(upcoming(list, NOW, 0, []).map((d) => (d.at - NOW) / MIN)).toEqual([3, 8, 15])
    expect(upcoming(list, NOW, 5, []).map((d) => (d.at - NOW) / MIN)).toEqual([8, 15])
    expect(upcoming(list, NOW, 0, ['3']).map((d) => (d.at - NOW) / MIN)).toEqual([8])
  })
})
