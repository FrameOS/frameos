import { dewPoint, get, remembered } from './app'

const AT = new Date(2026, 11, 25, 14, 5, 0).getTime()
const SLOT = Math.floor(AT / 1000 / 900)
const realNow = Date.now
beforeEach(() => {
  Date.now = () => AT
})
afterEach(() => {
  Date.now = realNow
})

const frame = { width: 480, height: 800, climate: true, color: false }

describe('the day', () => {
  it('knows the dew point', () => {
    expect(dewPoint(20, 50)).toBeCloseTo(9.3, 1)
    expect(dewPoint(20, 100)).toBeCloseTo(20, 1)
  })
  it('keeps one reading a quarter hour, for a day', () => {
    const air = { temperature: 21.27, humidity: 45.6 }
    const day = remembered({ correction: 0, readings: [[SLOT - 96, 9, 9], [SLOT - 95, 20, 40], [SLOT + 5, 9, 9]] }, 0, SLOT, air)
    expect(day).toEqual([[SLOT - 95, 20, 40], [SLOT, 21.3, 46]])
    expect(remembered({ correction: 0, readings: day }, 0, SLOT, { temperature: 30, humidity: 1 })).toEqual(day)
  })
  it('starts anew with another correction', () => {
    expect(remembered({ correction: 0, readings: [[SLOT - 1, 23, 40]] }, -2, SLOT, { temperature: 21, humidity: 45 })).toEqual([[SLOT, 21, 45]])
  })
})

describe('the scene', () => {
  it('asks the sensor with the correction and keeps what it said', () => {
    const climate = mock.frameos('climate', () => ({ temperature: 21, humidity: 45 }))
    const app = makeApp({ frame, state: { correction: -2 } })
    get(app, makeContext())
    expect(climate).toHaveBeenCalledWith(-2)
    expect(app.state.history).toEqual({ correction: -2, readings: [[SLOT, 21, 45]] })
  })
  it('writes nothing until the next quarter hour', () => {
    mock.frameos('climate', () => ({ temperature: 21, humidity: 45 }))
    const save = mock.frameos('setState', () => undefined)
    get(makeApp({ frame, state: { history: { correction: 0, readings: [[SLOT, 21, 45]] } } }), makeContext())
    expect(save).not.toHaveBeenCalled()
  })
  it('keeps no made-up day', () => {
    const app = makeApp({ frame: { ...frame, climate: undefined } })
    expect(JSON.stringify(get(app, makeContext()))).toContain('A demo: this frame has no climate sensor')
    expect(app.state.history).toBe(undefined)
  })
  it('says so when the sensor does not answer', () => {
    mock.frameos('climate', () => null)
    expect(JSON.stringify(get(makeApp({ frame }), makeContext()))).toContain('did not answer')
  })
})
