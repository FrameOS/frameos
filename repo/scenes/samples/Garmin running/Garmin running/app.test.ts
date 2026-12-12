import { get } from './app'
import { signOf } from './garmin'
import { effectWord, labelWord, pace, raceTime, readCache, slimDetail, slimRun, stopwatch, vo2Of, weekStart, weeksOf, yearOf } from './running'

// The bodies below are shaped as Garmin's Personal API reference
// (developer.garmin.com/gc-developer-program/personal/swagger-docs) documents
// them: SummarizedActivityDTO lists, VO2MaxDTO days, user profile settings.
const HOST = 'https://personal.connectapi.garmin.com'
const TOKEN_URL = `${HOST}/personalapitoken-service/personal-api/personal-api-key/token`
const KEY = 'gcpak_7f3a9c21e4b84d5f9a0c6e2b1d8f4a73'

// Saturday 28 November 2026, 10:00 in the zone the test runs in.
const NOW = new Date(2026, 10, 28, 10, 0, 0).getTime()
function at<T>(when: number, run: () => T): T {
  const real = Date.now
  Date.now = () => when
  try {
    return run()
  } finally {
    Date.now = real
  }
}
const b64url = (text: string) => btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const TOKEN = `${b64url('{"alg":"RS256"}')}.${b64url(JSON.stringify({ exp: Math.floor((NOW + 24 * 3600 * 1000) / 1000) }))}.c2ln`

const pad = (n: number) => String(n).padStart(2, '0')
const dayAgo = (days: number) => {
  const d = new Date(2026, 10, 28 - days, 12)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

// A SummarizedActivityDTO, `days` before Saturday the 28th.
let nextId = 21500000000
function run(days: number, name: string, km: number, perKm: number, extra: Record<string, any> = {}) {
  const day = dayAgo(days)
  return {
    activityId: nextId++,
    activityName: name,
    description: null,
    startTimeLocal: `${day} 07:12:00`,
    startTimeGMT: `${day} 06:12:00`,
    activityType: { typeId: 1, typeKey: 'running', parentTypeId: 17 },
    eventType: { typeId: 9, typeKey: 'uncategorized' },
    distance: km * 1000 + 0.4,
    duration: km * perKm + 0.6,
    elapsedDuration: km * perKm + 40,
    movingDuration: km * perKm - 10,
    elevationGain: 48,
    elevationLoss: 47,
    averageSpeed: 1000 / perKm,
    maxSpeed: 4.6,
    calories: 640,
    averageHR: 162.4,
    maxHR: 178,
    averageRunningCadenceInStepsPerMinute: 175.8,
    maxRunningCadenceInStepsPerMinute: 192,
    avgStrideLength: 114.2,
    avgGroundContactTime: 236.3,
    avgVerticalOscillation: 8.68,
    avgVerticalRatio: 7.6,
    aerobicTrainingEffect: 3.8,
    anaerobicTrainingEffect: 1.6,
    aerobicTrainingEffectMessage: 'IMPROVING_AEROBIC_FITNESS_2',
    anaerobicTrainingEffectMessage: 'MAINTAINING_ANAEROBIC_BASE_1',
    trainingEffectLabel: 'TEMPO',
    activityTrainingLoad: 168.3,
    hrTimeInZone_1: 120.2,
    hrTimeInZone_2: 540.9,
    hrTimeInZone_3: 840,
    hrTimeInZone_4: 1290.4,
    hrTimeInZone_5: 140,
    vO2MaxValue: 52,
    isPR: false,
    steps: 8540,
    ownerDisplayName: 'b6e1c0e2-1d2b-4c3a-9f00-6a7b8c9d0e1f',
    comments: [],
    hasPolyline: true,
    beginTimestamp: 1795791720000,
    sportTypeId: 1,
    ...extra,
  }
}
// Newest first, as Garmin answers: this week's three (from Monday the 23rd),
// then two a week back to January.
const RUNS = [run(1, 'Tempo by the canal', 10.2, 287), run(3, 'Easy recovery', 6.3, 335), run(4, 'Brussels Running', 8.2, 318)]
for (let days = 6; days < 330; days += 4) RUNS.push(run(days, 'Brussels Running', 8, 320))
const YEAR_RUNS = RUNS.filter((r) => r.startTimeLocal >= '2026-01-01')
const VO2 = [
  { generic: { calendarDate: dayAgo(60), vo2MaxPreciseValue: 51.1, vo2MaxValue: 51 }, cycling: null },
  { generic: { calendarDate: dayAgo(30), vo2MaxPreciseValue: 51.6, vo2MaxValue: 52 } },
  { generic: { calendarDate: dayAgo(1), vo2MaxPreciseValue: 52.4, vo2MaxValue: 52 } },
]
const PROFILE = { measurementSystem: 'metric', firstDayOfWeek: { dayId: 2, dayName: 'monday', sortOrder: 2, isPossibleFirstDay: true } }

const params = (url: string) => {
  const out: Record<string, string> = {}
  for (const part of (url.split('?')[1] || '').split('&')) {
    const [k, v] = part.split('=')
    if (k) out[k] = decodeURIComponent(v || '')
  }
  return out
}
type Answer = (url: string, options: any) => any
// A Garmin that answers the list as asked: the runs between startDate and
// endDate, newest first, `limit` of them from `start`.
function garmin(answers: { runs?: any[]; paths?: Record<string, Answer> } = {}) {
  return mock.httpRequest((url: string, options: any) => {
    if (url === TOKEN_URL) return { status: 200, headers: {}, body: TOKEN }
    const path = url.replace(HOST, '')
    for (const prefix of Object.keys(answers.paths || {})) if (path.startsWith(prefix)) return answers.paths![prefix](path, options)
    if (path.startsWith('/userprofile-service/userprofile/settings')) return mock.json(PROFILE)
    if (path.startsWith('/activitylist-service/activities/search/activities')) {
      const p = params(path)
      const list = (answers.runs || RUNS).filter((r) => r.startTimeLocal.slice(0, 10) >= p.startDate && r.startTimeLocal.slice(0, 10) <= p.endDate)
      return mock.json(list.slice(Number(p.start), Number(p.start) + Number(p.limit)))
    }
    if (path.startsWith('/metrics-service/metrics/maxmet/daily/')) return mock.json(VO2)
    return mock.response(404, { message: 'Not Found' })
  })
}
const lists = (http: any) => http.calls.filter(([url]) => url.includes('/activitylist-service/')).map(([url]) => url.replace(HOST, ''))
const SIGN = signOf({ key: KEY, server: 'com' })
const withToken = (extra = {}) => ({
  apiKey: KEY,
  goal: '30',
  auth: { token: TOKEN, expires: NOW + 10 * 3600 * 1000, sign: SIGN, at: 1 },
  ...extra,
})
function textOf(node: any): string {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  return textOf(node.props?.children)
}

describe('the key', () => {
  it('shows how to make a key while there is none, and asks nothing', () => {
    const http = garmin()
    const screen = textOf(at(NOW, () => get(makeApp({ state: {} }), makeContext())))
    expect(screen).toContain('Connect Garmin')
    expect(screen).toContain('connect.garmin.com/app/settings/personalApiToken')
    expect(http.calls.length).toBe(0)
  })

  it('trades the key for a token, and asks for runs with it', () => {
    const http = garmin()
    const app = makeApp({ state: { apiKey: KEY } })
    at(NOW, () => get(app, makeContext()))
    expect(http.calls[0][0]).toBe(TOKEN_URL)
    expect(http.calls[0][1].headers.Authorization).toBe(`ApiKey ${KEY}`)
    const list = http.calls.find(([url]) => url.includes('/activitylist-service/'))
    expect(list[1].headers.Authorization).toBe(`Bearer ${TOKEN}`)
  })
})

describe('reading', () => {
  it('reads every run of the year a page at a time, keeping a few numbers of each', () => {
    const http = garmin()
    const app = makeApp({ state: withToken() })
    at(NOW, () => get(app, makeContext()))
    const pages = Math.ceil((YEAR_RUNS.length + 1) / 25)
    expect(lists(http).length).toBe(pages)
    expect(lists(http)[0]).toBe('/activitylist-service/activities/search/activities?activityType=running&startDate=2026-01-01&endDate=2026-11-28&start=0&limit=25')
    expect(lists(http)[1]).toContain('&start=25&limit=25')
    const cache = readCache(app)!
    expect(cache.runs.length).toBe(YEAR_RUNS.length)
    expect(cache.runs[0]).toEqual({ i: RUNS[0].activityId, d: '2026-11-27', m: 10200, s: 2928, v: 52 })
    expect(cache.recent.length).toBe(6)
    expect(cache.recent[0]).toEqual({
      id: RUNS[0].activityId, name: 'Tempo by the canal', type: 'running', day: '2026-11-27', clock: '7:12', meters: 10200.4, secs: 2928.0,
      climb: 48, hr: 162, maxHr: 178, cadence: 176, stride: 1.14, contact: 236, bounce: 8.7, power: 0, aerobic: 3.8, anaerobic: 1.6,
      label: 'TEMPO', load: 168, zones: [120, 541, 840, 1290, 140], pr: false, vo2: 52,
    })
    expect(cache.vo2).toEqual([[dayAgo(60), 51.1], [dayAgo(30), 51.6], [dayAgo(1), 52.4]])
    // Nothing kept of what is not drawn.
    expect(JSON.stringify(cache)).not.toContain('ownerDisplayName')
  })

  it('asks for only the newest runs between the twice-daily full reads', () => {
    let runs = RUNS
    const first = garmin({ runs })
    const app = makeApp({ state: withToken() })
    at(NOW, () => get(app, makeContext()))
    const before = lists(first).length
    // Half an hour later, a new run this morning.
    runs = [run(0, 'Parkrun', 5, 250, { isPR: true, vO2MaxValue: 53 }), ...RUNS]
    const next = garmin({ runs })
    const screen = textOf(at(NOW + 31 * 60 * 1000, () => get(app, makeContext())))
    expect(lists(next)).toEqual(['/activitylist-service/activities/search/activities?activityType=running&startDate=2026-11-27&endDate=2026-11-28&start=0&limit=20'])
    expect(before).toBeGreaterThan(1)
    const cache = readCache(app)!
    expect(cache.runs.length).toBe(YEAR_RUNS.length + 1)
    expect(cache.recent[0].name).toBe('Parkrun')
    expect(screen).toContain('Parkrun')
    expect(screen).toContain('PR')
    // A new run reads VO2 max again.
    expect(next.calls.some(([url]) => url.includes('/maxmet/daily/'))).toBe(true)
    // Twelve hours on: the whole year again.
    const later = garmin({ runs })
    at(NOW + 12 * 3600 * 1000 + 60 * 1000, () => get(app, makeContext()))
    expect(lists(later)[0]).toContain('startDate=2026-01-01')
  })

  it('reads twelve weeks back in January, from last year', () => {
    const http = garmin()
    const app = makeApp({ state: withToken() })
    at(new Date(2027, 0, 20, 10, 0, 0).getTime(), () => get(app, makeContext()))
    // Monday the 18th of January, eleven weeks earlier.
    expect(lists(http)[0]).toContain('startDate=2026-11-02&endDate=2027-01-20')
  })

  it('shows this week against the goal, the last run, VO2 max, race times and the year', () => {
    garmin()
    const app = makeApp({ state: withToken() })
    const screen = textOf(at(NOW, () => get(app, makeContext())))
    // Monday to today: 10.2 + 6.3 + 8.2.
    expect(screen).toContain('24.7')
    expect(screen).toContain('of 30 km')
    expect(screen).toContain('3 runs')
    expect(screen).toContain('5.3 km to go')
    expect(screen).toContain('Tempo by the canal')
    expect(screen).toContain('Yesterday, 7:12, 48 m up')
    expect(screen).toContain('48:48')
    expect(screen).toContain('4:47')
    expect(screen).toContain('Heart rate, max 178')
    expect(screen).toContain('Z4 44%')
    expect(screen).toContain('Aerobic 3.8, improving, anaerobic 1.6, load 168')
    expect(screen).toContain('Tempo')
    expect(screen).toContain('176')
    expect(screen).toContain('Ground contact')
    expect(screen).toContain('52')
    expect(screen).toContain('+0.8 in 4 weeks')
    expect(screen).toContain('19:09')
    expect(screen).toContain('2026 so far')
  })

  it('uses miles and a Sunday week when asked', () => {
    garmin()
    const app = makeApp({ state: withToken({ units: 'mi', weekStart: 'sunday', goal: '20' }) })
    const screen = textOf(at(NOW, () => get(app, makeContext())))
    // From Sunday the 22nd: 8.0 km more.
    expect(screen).toContain('20.3')
    expect(screen).toContain('of 20 mi')
    expect(screen).toContain('7:42')
    expect(screen).toContain('/mi')
  })

  it('leaves out what the watch does not measure', () => {
    const plain = RUNS.map((r) => ({
      ...r, avgStrideLength: null, avgGroundContactTime: null, avgVerticalOscillation: null, averageRunningCadenceInStepsPerMinute: null,
      hrTimeInZone_1: null, hrTimeInZone_2: null, hrTimeInZone_3: null, hrTimeInZone_4: null, hrTimeInZone_5: null, vO2MaxValue: null,
      aerobicTrainingEffect: null, anaerobicTrainingEffect: null, activityTrainingLoad: null, trainingEffectLabel: null,
    }))
    garmin({ runs: plain, paths: { '/metrics-service/metrics/maxmet/daily/': () => ({ status: 204, headers: {}, body: '' }) } })
    const app = makeApp({ state: withToken() })
    const screen = textOf(at(NOW, () => get(app, makeContext())))
    expect(screen).not.toContain('Ground contact')
    expect(screen).not.toContain('Z1')
    expect(screen).not.toContain('Aerobic')
    expect(screen).toContain('Once Garmin has your VO2 max.')
  })

  it('keeps the last read through a lost network, says so, and tries again sooner', () => {
    garmin()
    const app = makeApp({ state: withToken() })
    at(NOW, () => get(app, makeContext()))
    const sleeps = mock.setNextSleep()
    mock.httpRequest(() => ({ status: 0, error: 'Connection refused' }))
    const screen = textOf(at(NOW + 31 * 60 * 1000, () => get(app, makeContext())))
    expect(screen).toContain('Could not reach Garmin: Connection refused')
    expect(screen).toContain('Tempo by the canal')
    expect(readCache(app)!.at).toBe(NOW)
    expect(sleeps.calls[sleeps.calls.length - 1][0]).toBe(60)
  })

  it('says when Garmin refuses the key', () => {
    mock.httpRequest((url: string) => (url === TOKEN_URL ? mock.response(401, { message: 'Unauthorized' }) : mock.json([])))
    const screen = textOf(at(NOW, () => get(makeApp({ state: { apiKey: KEY } }), makeContext())))
    expect(screen).toContain('Garmin did not take this Personal API key')
  })
})

describe('the numbers', () => {
  it('estimates race times from VO2 max as Daniels\' tables do', () => {
    // Daniels' Running Formula, VDOT 50: 5K 19:57, 10K 41:21, half 1:31:35, marathon 3:10:49.
    expect(Math.abs(raceTime(50, 5000) - (19 * 60 + 57))).toBeLessThanOrEqual(3)
    expect(Math.abs(raceTime(50, 10000) - (41 * 60 + 21))).toBeLessThanOrEqual(5)
    expect(Math.abs(raceTime(50, 21097.5) - (91 * 60 + 35))).toBeLessThanOrEqual(10)
    expect(Math.abs(raceTime(50, 42195) - (190 * 60 + 49))).toBeLessThanOrEqual(20)
    // VDOT 60: 5K 17:03.
    expect(Math.abs(raceTime(60, 5000) - (17 * 60 + 3))).toBeLessThanOrEqual(3)
    expect(raceTime(0, 5000)).toBe(0)
  })

  it('counts weeks from the first day of the week, and the year', () => {
    const runs = YEAR_RUNS.map(slimRun)
    expect(weekStart('2026-11-28', 'monday')).toBe('2026-11-23')
    expect(weekStart('2026-11-28', 'sunday')).toBe('2026-11-22')
    const weeks = weeksOf(runs, '2026-11-28', 'monday', 12)
    expect(weeks.length).toBe(12)
    expect(weeks[11]).toEqual({ start: '2026-11-23', m: 24700, s: 2928 + 2111 + 2608, count: 3 })
    expect(weeks[0].start).toBe('2026-09-07')
    const year = yearOf(runs, 2026)
    expect(year.count).toBe(YEAR_RUNS.length)
    expect(year.longest).toBe(10200)
  })

  it('reads VO2 max from Garmin\'s days, else from the runs', () => {
    const cache = { vo2: [[dayAgo(40), 50.2], [dayAgo(2), 51.0]], runs: [] } as any
    expect(vo2Of(cache, '2026-11-28')).toMatchObject({ latest: 51, change: 0.8 })
    const fromRuns = { vo2: [], runs: [{ i: 2, d: dayAgo(1), m: 1, s: 1, v: 49 }, { i: 1, d: dayAgo(50), m: 1, s: 1, v: 47 }] } as any
    expect(vo2Of(fromRuns, '2026-11-28')).toMatchObject({ latest: 49, change: 2 })
  })

  it('writes paces, times and Garmin\'s words', () => {
    expect(pace(10000, 2870, 'metric')).toBe('4:47')
    expect(pace(1609.344, 462, 'statute_us')).toBe('7:42')
    expect(stopwatch(5233)).toBe('1:27:13')
    expect(effectWord(3.8)).toBe('Improving')
    expect(effectWord(4.2)).toBe('Highly improving')
    expect(labelWord('LACTATE_THRESHOLD')).toBe('Threshold')
    expect(labelWord('ANAEROBIC_CAPACITY')).toBe('Anaerobic')
    expect(labelWord('SOMETHING_NEW')).toBe('Something new')
    expect(labelWord('UNKNOWN')).toBe('')
    expect(slimDetail({ activityId: 5, startTimeLocal: '2026-11-27 07:30:00' })).toMatchObject({ day: '2026-11-27', clock: '7:30', zones: [0, 0, 0, 0, 0] })
  })
})
