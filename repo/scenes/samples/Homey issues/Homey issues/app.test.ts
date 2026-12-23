import { get, onEvent } from './app'
import { eachEntry, grouped, isIgnored, issuesOf, keepRules, parseRules, slimDevice, writeRules } from './homey'

const NOW = Date.parse('2026-12-23T12:00:00.000Z')
const realNow = Date.now
beforeEach(() => {
  Date.now = () => NOW
})
afterEach(() => {
  Date.now = realNow
})
const hoursAgo = (hours: number) => new Date(NOW - hours * 3600000).toISOString()
const cap = (value: any, hours = 1) => ({ value, lastUpdated: hoursAgo(hours) })
const device = (id: string, more: any) => ({ id, name: id, zone: 'k', available: true, ready: true, capabilitiesObj: {}, ...more })
const LIMITS = { silentHours: 24, lowBattery: 20, everyDevice: false }
const foundOf = (...devices: any[]) => ({ at: NOW, devices: devices.map(slimDevice), zones: { k: 'Kitchen', a: 'Attic' }, apps: [], appsUnread: false })
const check = (raw: any, limits = LIMITS) => issuesOf(foundOf(raw), limits, NOW).map((i) => [i.kind, i.severity, i.text])

describe('what is a problem', () => {
  it('leaves a healthy device alone', () => {
    expect(check(device('ok', { lastSeenAt: hoursAgo(1), capabilitiesObj: { measure_battery: cap(90), alarm_motion: cap(true) } }))).toEqual([])
  })
  it('says a battery is low, and empty', () => {
    expect(check(device('b', { capabilitiesObj: { measure_battery: cap(12) }, energyObj: { batteries: ['AAA', 'AAA'] } }))).toEqual([['battery', 1, 'Battery at 12% (AAA ×2)']])
    expect(check(device('b', { capabilitiesObj: { measure_battery: cap(0) } }))).toEqual([['battery', 0, 'Battery empty']])
    expect(check(device('b', { capabilitiesObj: { alarm_battery: cap(true) } }))).toEqual([['battery', 1, 'Battery low']])
  })
  it('says a device went quiet, worse after a week', () => {
    expect(check(device('t', { capabilitiesObj: { measure_temperature: cap(20, 30) } }))).toEqual([['silent', 1, 'Not heard from in 30 hours']])
    expect(check(device('t', { lastSeenAt: hoursAgo(240) }))).toEqual([['silent', 0, 'Not heard from in 10 days']])
    expect(check(device('t', { lastSeenAt: hoursAgo(2), capabilitiesObj: { measure_temperature: cap(20, 90) } }))).toEqual([])
  })
  it('expects no report of a device that only speaks when used', () => {
    const quiet = device('switch', { capabilitiesObj: { onoff: cap(false, 900), measure_battery: cap(80, 900) } })
    expect(check(quiet)).toEqual([])
    expect(check(quiet, { ...LIMITS, everyDevice: true }).length).toBe(1)
    expect(check(device('never', {}), { ...LIMITS, everyDevice: true })).toEqual([])
  })
  it('says unavailable once, not also quiet', () => {
    expect(check(device('u', { available: false, unavailableMessage: 'No route', lastSeenAt: hoursAgo(72) }))).toEqual([['unavailable', 0, 'Unavailable, last heard 3 days ago']])
  })
  it('puts water before a warning', () => {
    const issues = issuesOf(foundOf(device('w', { warningMessage: 'Weak signal' }), device('leak', { zone: 'a', capabilitiesObj: { 'alarm_water.left': cap(true) } })), LIMITS, NOW)
    expect(grouped(issues, 'severity').map((g) => g.title)).toEqual(['Critical', 'Warning'])
    expect(grouped(issues, 'room').map((g) => g.title)).toEqual(['Attic', 'Kitchen'])
  })
})

describe('the ignore list', () => {
  const issues = () => issuesOf(foundOf(device('id-1', { name: 'Hall sensor', warningMessage: 'x', capabilitiesObj: { measure_battery: cap(5) } })), LIMITS, NOW)
  const left = (text: string) => issues().filter((i) => !isIgnored(i, parseRules(text), NOW)).map((i) => i.kind)
  it('reads ids, names, rooms and kinds', () => {
    expect(left('')).toEqual(['battery', 'warning'])
    expect(left('hall sensor')).toEqual([])
    expect(left('device: id-1 | Hall sensor')).toEqual([])
    expect(left('room: kitchen')).toEqual([])
    expect(left('battery: id-1')).toEqual(['warning'])
  })
  it('lets a rule run out', () => {
    expect(left(`battery: id-1 | until=${hoursAgo(-1)}`)).toEqual(['warning'])
    expect(left(`battery: id-1 | until=${hoursAgo(1)}`)).toEqual(['battery', 'warning'])
  })
  it('drops "until fixed" once fixed, and keeps the rest as written', () => {
    const text = 'battery: id-1 | until=fixed | Hall sensor\nsilent: id-1 | until=fixed\ndevice: gone'
    expect(writeRules(parseRules(text))).toBe(text)
    expect(keepRules(parseRules(text), issues(), NOW, true).map((r) => r.what)).toEqual(['battery', 'device'])
    expect(keepRules(parseRules('app: x | until=fixed'), [], NOW, false).length).toBe(1)
  })
})

describe('the scene', () => {
  it('reads entries whose text has braces and quotes in it', () => {
    const seen: string[] = []
    eachEntry(JSON.stringify({ a: { name: 'a "}{" b\\' }, b: { list: [{ x: 1 }] } }), (text) => seen.push(text))
    expect(seen.map((text) => JSON.parse(text))).toEqual([{ name: 'a "}{" b\\' }, { list: [{ x: 1 }] }])
  })
  it('asks for its settings first', () => {
    const app = makeApp({ state: {} })
    expect(JSON.stringify(get(app, { imageWidth: 800, imageHeight: 480 }))).toContain('Connect your Homey')
  })
  it('leaves back to the frame when nothing is open', () => {
    expect(onEvent(makeApp({ state: {} }), { event: 'back', payload: {} })).toBe(false)
    expect(onEvent(makeApp({ state: { menu: { key: 'x' } } }), { event: 'back', payload: {} })).toBe(true)
  })
})
