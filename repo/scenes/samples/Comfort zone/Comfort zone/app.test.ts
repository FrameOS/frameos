import { get, verdict } from './app'

describe('the verdict', () => {
  it('has a word for every corner of the chart', () => {
    const word = (t: number, h: number) => verdict(t, h).word
    expect(word(22, 45)).toBe('Comfortable')
    expect(word(20, 30)).toBe('Comfortable')
    expect(word(22, 20)).toBe('Dry')
    expect(word(22, 65)).toBe('Humid')
    expect(word(17, 45)).toBe('Cool')
    expect(word(17, 20)).toBe('Cool and dry')
    expect(word(29, 65)).toBe('Warm and humid')
  })
  it('warns of mould first', () => {
    expect(verdict(17, 75).advice).toContain('mould')
    expect(verdict(17, 65).advice).not.toContain('mould')
  })
})

describe('the chart', () => {
  const drawn = (air: any, frame: any = {}, state: any = {}) => {
    mock.frameos('climate', () => air)
    return JSON.stringify(get(makeApp({ state, frame: { climate: true, ...frame } }), makeContext()))
  }
  it('says the reading in the unit asked for', () => {
    expect(drawn({ temperature: 22.4, humidity: 46 })).toContain('22.4° 46%')
    expect(drawn({ temperature: 20, humidity: 46 }, {}, { temperatureUnit: 'fahrenheit' })).toContain('68.0° 46%')
  })
  it('draws no dot without a reading, and looks again soon', () => {
    const sleep = mock.frameos('setNextSleep', () => undefined)
    expect(drawn(null)).toContain('No reading')
    expect(sleep).toHaveBeenCalledWith(30)
  })
  it('is a demo without a sensor', () => {
    expect(drawn(null, { climate: undefined })).toContain('No climate sensor')
  })
})
