import { get, onEvent } from './app'
import { grouped, isIgnored, issuesOf, keepRules, parseRules, severityOf, templateOf, textOf } from './ha'

// The lines are shaped as Home Assistant 2026.12 answers the template.
const NOW = Date.parse('2026-12-23T12:00:00.000Z')
const realNow = Date.now
beforeEach(() => {
  Date.now = () => NOW
})
afterEach(() => {
  Date.now = realNow
})
const ago = (hours: number) => NOW / 1000 - hours * 3600
const line = (row: string, entity: string, value: any, more: any = {}) =>
  [row, entity, more.name || entity, more.device || null, more.deviceName || null, more.area || null, value, more.at || 0, more.entry || null, more.up !== false]
const entry = (id: string, state: string, more: any = {}) => ({ entry_id: id, domain: 'wled', title: 'WLED', state, reason: null, disabled_by: null, source: 'user', ...more })
const told = (lines: any[], entries: any[] = []) => issuesOf(lines, entries).map((i) => [i.kind, severityOf(i, NOW), i.name, textOf(i, NOW)])

describe('what is a problem', () => {
  it('says a device is gone once, whatever its entities', () => {
    const tv = { device: 'd1', deviceName: 'TV', at: ago(3), up: false }
    expect(told([line('off', 'a', false, tv), line('off', 'b', false, tv)])).toEqual([['unavailable', 0, 'TV', 'Unavailable for 3 hours']])
    expect(told([line('off', 'a', false, { ...tv, up: true })])).toEqual([['unavailable', 1, 'TV', 'One entity is unavailable for 3 hours']])
  })
  it('tells what was left behind from what is down', () => {
    expect(told([line('off', 'sensor.old', true)])).toEqual([['unavailable', 2, 'sensor.old', 'Left behind, no integration provides it']])
  })
  it('lists a failed integration, not its entities', () => {
    const lines = [line('off', 'light.x', true, { entry: 'e1' })]
    const issues = issuesOf(lines, [entry('e1', 'setup_retry', { reason: 'No route' }), entry('e2', 'loaded'), entry('e3', 'setup_error', { disabled_by: 'user' })])
    expect(issues.map((i) => [i.kind, i.text, i.more])).toEqual([['integration', 'Not working, trying again', 'No route']])
  })
  it('waits for an integration that is starting', () => {
    expect(told([line('off', 'light.x', true, { entry: 'e1' })], [entry('e1', 'setup_in_progress')])).toEqual([])
  })
  it('takes the worst word on a battery', () => {
    const d = { device: 'd', deviceName: 'Remote' }
    expect(told([line('on', 'x', 'battery', d), line('battery', 'y', 12, d)])).toEqual([['battery', 1, 'Remote', 'Battery at 12%']])
    expect(told([line('battery', 'y', 0, d)])).toEqual([['battery', 0, 'Remote', 'Battery empty']])
    expect(told([line('on', 'x', 'battery', d)])).toEqual([['battery', 1, 'Remote', 'Battery low']])
  })
  it('says how long a device was quiet, by its latest word', () => {
    const d = { device: 'd', deviceName: 'Attic' }
    expect(told([line('quiet', 'x', null, { ...d, at: ago(90) }), line('quiet', 'y', null, { ...d, at: ago(30) })])).toEqual([['silent', 1, 'Attic', 'Not heard from in 30 hours']])
    expect(told([line('quiet', 'x', null, { ...d, at: ago(240) })])).toEqual([['silent', 0, 'Attic', 'Not heard from in 10 days']])
    expect(told([line('quiet', 'x', null, { ...d, at: ago(90) }), line('off', 'y', false, { ...d, at: ago(2) })]).map((i) => i[0])).toEqual(['unavailable'])
  })
  it('lists alarms, repairs and updates', () => {
    expect(told([line('on', 'leak', 'moisture', { at: ago(2) }), line('update', 'fw', '2.0'), ['repair', 'homeassistant', 'country_not_configured', 'warning'], ['count', 9]])).toEqual([
      ['alarm', 0, 'leak', 'Water detected for 2 hours'], ['update', 2, 'fw', 'Update to 2.0'], ['repair', 1, 'Country not configured', 'Repair for Homeassistant'],
    ])
  })
  it('asks with the settings in the template', () => {
    const text = templateOf({ silentHours: 0, lowBattery: 15, updates: false })
    expect(text).toContain('hours=876000')
    expect(text).toContain('<= 15')
    expect(text).toContain("s.state == 'on' and false")
  })
})

describe('the ignore list and the order', () => {
  const issues = issuesOf([line('battery', 'sensor.b', 3, { name: 'Hall', area: 'Hallway' }), line('on', 'leak', 'moisture', { area: 'Cellar' })], [])
  const left = (text: string) => issues.filter((i) => !isIgnored(i, parseRules(text), NOW)).map((i) => i.kind)
  it('reads names, ids, areas and kinds', () => {
    expect(left('hall')).toEqual(['alarm'])
    expect(left('battery: sensor.b')).toEqual(['alarm'])
    expect(left('silent: sensor.b')).toEqual(['battery', 'alarm'])
    expect(left('area: cellar')).toEqual(['battery'])
  })
  it('keeps "until fixed" while Home Assistant is starting', () => {
    const rules = parseRules('battery: gone | until=fixed')
    expect(keepRules(rules, issues, NOW, true).length).toBe(0)
    expect(keepRules(rules, issues, NOW, false).length).toBe(1)
  })
  it('sorts by area', () => {
    expect(grouped(issues, 'area').map((g) => g.title)).toEqual(['Cellar', 'Hallway'])
  })
})

describe('the scene', () => {
  it('asks for its settings first', () => {
    expect(JSON.stringify(get(makeApp({ state: {} }), { imageWidth: 800, imageHeight: 480 }))).toContain('Connect Home Assistant')
  })
  it('leaves back to the frame when nothing is open', () => {
    expect(onEvent(makeApp({ state: {} }), { event: 'back', payload: {} })).toBe(false)
    expect(onEvent(makeApp({ state: { menu: { key: 'x' } } }), { event: 'back', payload: {} })).toBe(true)
  })
})
