import { get } from './app'

const drawn = (air: any, state: any = {}, frame: any = {}) => {
  mock.frameos('climate', () => air)
  return JSON.stringify(get(makeApp({ state, frame: { climate: true, ...frame } }), makeContext()))
}

describe('the dials', () => {
  it('read the air', () => {
    const text = drawn({ temperature: 21.42, humidity: 45.6 })
    expect(text).toContain('21.4°')
    expect(text).toContain('46%')
    expect(text).not.toContain('a demo')
    expect(text).toContain("Inside, read by this frame's own sensor")
  })
  it('in Fahrenheit on a scale of its own', () => {
    const text = drawn({ temperature: 20, humidity: 40 }, { temperatureUnit: 'fahrenheit' })
    expect(text).toContain('68.0°')
    expect(text).toContain('FAHRENHEIT')
  })
  it('keep their hands on the scale, and off it without a reading', () => {
    expect(drawn({ temperature: 60, humidity: 100 })).not.toContain('NaN')
    expect(drawn(null)).toContain('"--"')
  })
  it('are a demo without a sensor', () => {
    expect(drawn(null, {}, { climate: undefined })).toContain('No climate sensor: a demo')
  })
})
