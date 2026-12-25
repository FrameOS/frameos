import { get } from './app'

const AT = new Date(2026, 11, 25, 14, 5, 20).getTime()
const RealDate = Date
beforeEach(() => {
  const Fixed: any = class extends RealDate {
    constructor() {
      super(AT)
    }
  }
  Fixed.now = () => AT
  ;(globalThis as any).Date = Fixed
  mock.frameos('climate', () => ({ temperature: 21.42, humidity: 45.6 }))
})
afterEach(() => {
  ;(globalThis as any).Date = RealDate
})

const drawn = (state: any, frame: any = {}) => JSON.stringify(get(makeApp({ state, frame: { climate: true, ...frame } }), makeContext()))

describe('the clock', () => {
  it('says the time, the date and the air', () => {
    const text = drawn({})
    for (const word of ['14:05', 'Friday, December 25', '21.4°', '46%']) expect(text).toContain(word)
  })
  it('in Fahrenheit and twelve hours', () => {
    const text = drawn({ temperatureUnit: 'fahrenheit', clock: '12h' })
    expect(text).toContain('70.6°')
    expect(text).toContain('"2:05"')
  })
  it('wakes as the minute turns, or as the interval says', () => {
    const sleep = mock.frameos('setNextSleep', () => undefined)
    drawn({})
    expect(sleep.calls[0][0]).toBeCloseTo(40, 3)
    drawn({ refreshInterval: 300 })
    expect(sleep.calls[1][0]).toBeCloseTo(280, 3)
  })
  it('says it is a demo without a sensor, and nothing it does not know', () => {
    expect(drawn({}, { climate: undefined })).toContain('a demo')
    mock.frameos('climate', () => null)
    expect(drawn({})).toContain('"--"')
  })
})

describe('inside and outside', () => {
  const answers = (url: string) =>
    url.includes('geocoding') ? { results: [{ name: 'Brussels', latitude: 50.85, longitude: 4.35 }] } : { current: { temperature_2m: 3.2, relative_humidity_2m: 81 } }

  it('says whose each number is', () => {
    mock.frameos('fetchJson', answers)
    const text = drawn({ location: 'brussels' })
    for (const word of ["Inside: this frame's sensor", '21.4°', '46%', 'Outside: Brussels, online', '3.2°', '81%']) expect(text).toContain(word)
  })
  it('asks the network nothing without a place', () => {
    const fetched = mock.frameos('fetchJson', answers)
    const text = drawn({})
    expect(fetched).not.toHaveBeenCalled()
    expect(text).toContain("Inside: this frame's sensor")
    expect(text).not.toContain('Outside')
  })
  it('shows no weather it does not have, and the room all the same', () => {
    mock.frameos('fetchJson', () => { throw new Error('offline') })
    const text = drawn({ location: 'Brussels' })
    expect(text).toContain('Outside: Brussels, no answer')
    expect(text).toContain('21.4°')
    mock.frameos('fetchJson', () => ({}))
    expect(drawn({ location: 'Nowhereville' })).toContain('Outside: Nowhereville, not found')
  })
})
