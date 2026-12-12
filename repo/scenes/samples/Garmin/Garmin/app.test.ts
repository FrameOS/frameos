import { get } from './app'
import { expiryOf, settingsOf, signOf } from './garmin'
import { curveOf, readCache, slimAct, slimDay, slimNight, wallClock, weekMinutes } from './health'

// The bodies below are shaped as Garmin's Personal API reference
// (developer.garmin.com/gc-developer-program/personal/swagger-docs) documents
// them: the token endpoint answers the bare JWT, the data endpoints their DTOs.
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
const jwt = (exp: number) => `${b64url('{"alg":"RS256","typ":"JWT"}')}.${b64url(JSON.stringify({ sub: 'u-48151623', exp }))}.c2lnbmF0dXJl`
// A day after the tests' NOW, as the FAQ says a token lasts.
const TOKEN = jwt(Math.floor((NOW + 24 * 3600 * 1000) / 1000))

// A local wall-clock time on a day, as Garmin writes "local" timestamps: the
// local time in milliseconds as if it were UTC.
const localMs = (date: string, h: number, m: number) => {
  const [y, mo, d] = date.split('-').map(Number)
  return Date.UTC(y, mo - 1, d, h, m)
}
const DATES = ['2026-11-22', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-28']
const STEPS = [6120, 9812, 11204, 7340, 8956, 12410, 4860]
const MINUTES = [[40, 20], [10, 10], [0, 0], [25, 5], [5, 0], [0, 15], [12, 0]]

// UserDailySummaryV2DTO.
const summary = (i: number) => ({
  uuid: `5d1c8f0e-0000-4000-8000-00000000000${i}`,
  userProfilePk: 48151623,
  calendarDate: DATES[i],
  source: 'garmin',
  includesWellnessData: true,
  includesActivityData: i === 5,
  wellnessChronology: {
    startTimestampGmt: `${DATES[i]}T00:00:00.0`,
    startTimestampLocal: `${DATES[i]}T01:00:00.0`,
    endTimestampGmt: `${DATES[i]}T${i === 6 ? '08:52' : '22:59'}:00.0`,
    endTimestampLocal: `${DATES[i]}T${i === 6 ? '09:52' : '23:59'}:00.0`,
    totalDurationInMillis: 86340000,
  },
  movement: {
    steps: { goal: 8000, value: STEPS[i], distanceInMeters: Math.round(STEPS[i] * 0.76) },
    pushes: { goal: 0, value: 0, distanceInMeters: 0 },
    floorsAscended: { goal: 10, value: i === 6 ? 4 : 9, distanceInMeters: 12.2 },
    floorsDescended: { goal: 0, value: 7, distanceInMeters: 21.3 },
  },
  calories: { burnedResting: 1650, burnedActive: 420, burnedTotal: 2070, consumedGoal: 2200, consumedValue: 0, consumedRemaining: 2200 },
  heartRate: { minValue: 47, maxValue: 151, restingValue: [54, 53, 55, 54, 52, 51, 52][i], alertCount: 0 },
  intensityMinutes: { goal: 150, moderate: MINUTES[i][0], vigorous: MINUTES[i][1] },
  stress: {
    avgLevel: i === 6 ? 26 : 31, maxLevel: 92, restProportion: 0.47, activityProportion: 0.06, uncategorizedProportion: 0.03,
    lowStressProportion: 0.22, mediumStressProportion: 0.19, highStressProportion: 0.03, qualifier: 'balanced',
    totalDurationInMillis: 57600000, restDurationInMillis: 27000000, activityDurationInMillis: 3600000,
    uncategorizedDurationInMillis: 1800000, lowStressDurationInMillis: 12600000, mediumStressDurationInMillis: 10800000,
    highStressDurationInMillis: 1800000,
  },
  bodyBattery: {
    minValue: 22, maxValue: 92, chargedValue: 70, drainedValue: 18, latestValue: i === 6 ? 74 : 24, endOfDayValue: 24,
    featureVersion: '3.0',
    dynamicFeedbackEvent: { eventTimestampGmt: `${DATES[i]}T08:40:00.0`, bodyBatteryLevel: 'HIGH', feedbackShortType: 'DAY_RECOVERING_AND_INACTIVE', feedbackLongType: 'DAY_RECOVERING_AND_INACTIVE' },
    activityEvents: [],
  },
  hydration: { goalInMl: 2000, goalInFractionalMl: 2000, consumedInFractionalMl: 0 },
  respiration: { avgValue: 14, maxValue: 21, minValue: 9, latestValue: 13, latestTimestampGmt: `${DATES[i]}T08:50:00.0`, algorithmVersion: 100 },
  pulseOx: { avgValue: 95, minValue: 89, latestValue: 96, latestTimestampGmt: `${DATES[i]}T05:00:00.0`, latestTimestampLocal: `${DATES[i]}T06:00:00.0`, avgAltitudeInMeters: 31 },
})
const DAYS = DATES.map((_, i) => summary(i))

// DailySleepDTO, one a morning.
const night = (i: number, score: number, quality: string) => ({
  id: 1795800000000 + i,
  userProfilePK: 48151623,
  calendarDate: DATES[i],
  sleepTimeSeconds: 25920,
  napTimeSeconds: 0,
  sleepWindowConfirmed: true,
  sleepWindowConfirmationType: 'enhanced_confirmed_final',
  sleepStartTimestampGMT: localMs(DATES[i], 22, 12) - 24 * 3600 * 1000,
  sleepEndTimestampGMT: localMs(DATES[i], 5, 58),
  sleepStartTimestampLocal: localMs(DATES[i], 23, 12) - 24 * 3600 * 1000,
  sleepEndTimestampLocal: localMs(DATES[i], 6, 58),
  unmeasurableSleepSeconds: 0,
  deepSleepSeconds: 5220,
  lightSleepSeconds: 14400,
  remSleepSeconds: 6300,
  awakeSleepSeconds: 1200,
  deviceRemCapable: true,
  sleepFromDevice: true,
  averageSpO2Value: 94.6,
  averageRespirationValue: 13.4,
  awakeCount: 2,
  avgSleepStress: 14.2,
  ageGroup: 'ADULT',
  avgHeartRate: 53.1,
  sleepScoreFeedback: 'POSITIVE_LONG_AND_DEEP',
  sleepScoreInsight: 'NONE',
  sleepScores: {
    totalDuration: { qualifierKey: 'GOOD', optimalStart: 28800, optimalEnd: 28800 },
    stress: { qualifierKey: 'EXCELLENT', optimalStart: 0, optimalEnd: 15 },
    overall: { value: score, qualifierKey: quality },
    remPercentage: { value: 24, qualifierKey: 'EXCELLENT', optimalStart: 21, optimalEnd: 31, idealStartInSeconds: 5443, idealEndInSeconds: 8035 },
    deepPercentage: { value: 20, qualifierKey: 'GOOD', optimalStart: 16, optimalEnd: 33 },
  },
  dailyNapDTOS: [],
})
const NIGHTS = [night(0, 79, 'FAIR'), night(1, 84, 'GOOD'), night(2, 64, 'FAIR'), night(3, 86, 'GOOD'), night(4, 76, 'FAIR'), night(5, 88, 'GOOD'), night(6, 82, 'GOOD')]

// HrvSummaryDTO, one a morning.
const HRV = {
  userProfilePk: 48151623,
  hrvSummaries: DATES.map((date, i) => ({
    calendarDate: date,
    weeklyAvg: 46,
    lastNightAvg: [44, 47, 39, 50, 45, 49, 48][i],
    lastNight5MinHigh: 71,
    baseline: { lowUpper: 37, balancedLow: 41, balancedUpper: 58, markerValue: 0.39 },
    status: 'BALANCED',
    feedbackPhrase: 'HRV_BALANCED_2',
    createTimeStamp: `${date}T07:02:11.482`,
  })),
}

// Body Battery reports: a reading every 15 minutes, its columns named.
function report(date: string, from: number, until: number, level: (at: number) => number) {
  const values: any[] = []
  for (let atMs = from; atMs <= until; atMs += 15 * 60 * 1000) values.push([atMs, level(atMs), 'MEASURED', 3.0])
  return {
    date,
    charged: 70,
    drained: 18,
    startTimestampGMT: `${date}T00:00:00.0`,
    endTimestampGMT: `${date}T23:59:59.0`,
    startTimestampLocal: `${date}T00:00:00.0`,
    endTimestampLocal: `${date}T23:59:59.0`,
    bodyBatteryValuesArray: values,
    bodyBatteryValueDescriptorDTOList: [
      { bodyBatteryValueDescriptorIndex: 0, bodyBatteryValueDescriptorKey: 'timestamp' },
      { bodyBatteryValueDescriptorIndex: 1, bodyBatteryValueDescriptorKey: 'bodyBatteryLevel' },
      { bodyBatteryValueDescriptorIndex: 2, bodyBatteryValueDescriptorKey: 'bodyBatteryStatus' },
      { bodyBatteryValueDescriptorIndex: 3, bodyBatteryValueDescriptorKey: 'bodyBatteryVersion' },
    ],
    bodyBatteryActivityEvent: [],
  }
}
const MIDNIGHT = new Date(2026, 10, 28, 0, 0, 0).getTime()
const BATTERY = [
  report('2026-11-27', MIDNIGHT - 24 * 3600 * 1000, MIDNIGHT - 1, (t) => Math.max(20, 90 - Math.round((t - (MIDNIGHT - 24 * 3600 * 1000)) / 1300000))),
  report('2026-11-28', MIDNIGHT, NOW, (t) => Math.min(92, 22 + Math.round((t - MIDNIGHT) / 400000))),
]

// ActivityList entries (a few of the hundred fields each has).
const activity = (id: number, name: string, typeKey: string, start: string, distance: number, duration: number, hr: number) => ({
  activityId: id,
  activityName: name,
  description: null,
  startTimeLocal: start,
  startTimeGMT: start,
  activityType: { typeId: 1, typeKey, parentTypeId: 17 },
  eventType: { typeId: 9, typeKey: 'uncategorized' },
  distance,
  duration,
  elapsedDuration: duration + 30,
  movingDuration: duration - 20,
  elevationGain: 48,
  averageSpeed: distance / duration,
  calories: 612,
  averageHR: hr,
  maxHR: hr + 20,
  steps: 7980,
  ownerDisplayName: 'b6e1c0e2-1d2b-4c3a-9f00-6a7b8c9d0e1f',
  comments: [],
  isFavorite: false,
  isPR: false,
  hasPolyline: true,
  beginTimestamp: 1795791720000,
  sportTypeId: 1,
})
const ACTS = [
  activity(21500000005, 'Brussels Running', 'running', '2026-11-27 17:02:00', 8213.4, 2532.1, 152),
  activity(21500000004, 'Lunch Strength', 'strength_training', '2026-11-26 12:10:00', 0, 2700, 112),
  activity(21500000003, 'Evening Ride', 'road_biking', '2026-11-25 18:20:00', 32410, 4210, 138),
]
const PROFILE = {
  displayName: 'b6e1c0e2-1d2b-4c3a-9f00-6a7b8c9d0e1f',
  preferredLocale: 'en',
  measurementSystem: 'metric',
  firstDayOfWeek: { dayId: 2, dayName: 'monday', sortOrder: 2, isPossibleFirstDay: true },
  numberFormat: 'decimal_period',
  timeFormat: 'time_twenty_four_hr',
  timeZone: 'Europe/Brussels',
}

type Answer = (path: string, options: any) => any
function garmin(answers: { token?: (options: any) => any; paths?: Record<string, Answer> } = {}) {
  return mock.httpRequest((url: string, options: any) => {
    if (url === TOKEN_URL || url === TOKEN_URL.replace('.com', '.cn'))
      return answers.token ? answers.token(options) : { status: 200, headers: { 'content-type': 'text/plain' }, body: TOKEN }
    const path = url.replace(HOST, '').replace(HOST.replace('.com', '.cn'), '')
    for (const prefix of Object.keys(answers.paths || {})) if (path.startsWith(prefix)) return answers.paths![prefix](path, options)
    if (path.startsWith('/userprofile-service/userprofile/settings')) return mock.json(PROFILE)
    if (path.startsWith('/usersummary-service/v2/dailysummaries')) return mock.json({ data: DAYS })
    if (path.startsWith('/wellness-service/wellness/bodyBattery/reports/daily')) return mock.json(BATTERY)
    if (path.startsWith('/sleep-service/sleep/dailySleepSummariesByDate')) return mock.json(NIGHTS)
    if (path.startsWith('/hrv-service/hrv/daily/')) return mock.json(HRV)
    if (path.startsWith('/activitylist-service/activities/search/activities')) return mock.json(ACTS)
    return mock.response(404, { message: 'Not Found' })
  })
}
const tokenCalls = (http: any) => http.calls.filter(([url]) => url === TOKEN_URL)
const dataCalls = (http: any) => http.calls.filter(([url]) => url !== TOKEN_URL).map(([url]) => url.replace(HOST, ''))
const SIGN = signOf({ key: KEY, server: 'com' })
const withToken = (extra = {}) => ({
  apiKey: KEY,
  auth: { token: 'old.token.jwt', expires: NOW + 10 * 3600 * 1000, sign: SIGN, at: 1 },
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

  it('reads the key as pasted, with or without the header word', () => {
    expect(settingsOf(makeApp({ state: { apiKey: `  ApiKey ${KEY}\n` } })).key).toBe(KEY)
    expect(settingsOf(makeApp({ state: { apiKey: `"${KEY}"` } })).key).toBe(KEY)
    expect(settingsOf(makeApp({ state: { apiKey: KEY, server: 'cn' } })).server).toBe('cn')
  })

  it('trades the key for a token with one POST, and keeps it until it runs out', () => {
    const http = garmin()
    const app = makeApp({ state: { apiKey: KEY } })
    at(NOW, () => get(app, makeContext()))
    const [url, options] = tokenCalls(http)[0]
    expect(url).toBe(TOKEN_URL)
    expect(options.method).toBe('POST')
    expect(options.headers.Authorization).toBe(`ApiKey ${KEY}`)
    expect(app.state.auth).toMatchObject({ token: TOKEN, expires: Math.floor((NOW + 24 * 3600 * 1000) / 1000) * 1000, sign: SIGN })
    // The data calls carry the token.
    const summaries = http.calls.find(([u]) => u.includes('/v2/dailysummaries'))
    expect(summaries[1].headers.Authorization).toBe(`Bearer ${TOKEN}`)
    // Half an hour later: the same token.
    at(NOW + 30 * 60 * 1000, () => get(app, makeContext()))
    expect(tokenCalls(http).length).toBe(1)
    // An hour before it runs out: a new one.
    at(NOW + 23 * 3600 * 1000 + 60 * 1000, () => get(app, makeContext()))
    expect(tokenCalls(http).length).toBe(2)
  })

  it('reads when a token runs out from its JWT, else gives it a day', () => {
    expect(expiryOf(jwt(1795900000), NOW)).toBe(1795900000000)
    expect(expiryOf('not-a-jwt', NOW)).toBe(NOW + 24 * 3600 * 1000)
  })

  it('makes a new token for a new key', () => {
    const http = garmin()
    const app = makeApp({ state: withToken({ apiKey: 'gcpak_another_key_0000000000000000' }) })
    at(NOW, () => get(app, makeContext()))
    expect(tokenCalls(http).length).toBe(1)
    expect(tokenCalls(http)[0][1].headers.Authorization).toBe('ApiKey gcpak_another_key_0000000000000000')
  })

  it('asks the China server for an account there', () => {
    const http = garmin()
    const app = makeApp({ state: { apiKey: KEY, server: 'cn' } })
    at(NOW, () => get(app, makeContext()))
    expect(http.calls[0][0]).toBe('https://personal.connectapi.garmin.cn/personalapitoken-service/personal-api/personal-api-key/token')
    expect(http.calls.every(([url]) => url.startsWith('https://personal.connectapi.garmin.cn/'))).toBe(true)
  })

  it('says when Garmin refuses the key, and does not send it again until it changes', () => {
    const http = garmin({ token: () => mock.response(401, { message: 'Unauthorized' }) })
    const app = makeApp({ state: { apiKey: KEY } })
    const screen = textOf(at(NOW, () => get(app, makeContext())))
    expect(screen).toContain('Garmin did not take this Personal API key')
    expect(app.state.auth.error).toContain('did not take')
    at(NOW + 3600 * 1000, () => get(app, makeContext()))
    expect(tokenCalls(http).length).toBe(1)
    // A new key is tried at once.
    app.state.apiKey = 'gcpak_new_key_000000000000000000'
    at(NOW + 3600 * 1000 + 1000, () => get(app, makeContext()))
    expect(tokenCalls(http).length).toBe(2)
  })

  it('makes a new token once when a call says 401, and asks again', () => {
    let lists = 0
    const http = garmin({
      paths: {
        '/usersummary-service/v2/dailysummaries': (path, options) => {
          lists++
          return options.headers.Authorization === 'Bearer old.token.jwt' ? mock.response(401, { message: 'Unauthorized' }) : mock.json({ data: DAYS })
        },
      },
    })
    const app = makeApp({ state: withToken() })
    at(NOW, () => get(app, makeContext()))
    expect(lists).toBe(2)
    expect(tokenCalls(http).length).toBe(1)
    expect(readCache(app)!.days.length).toBe(7)
  })
})

describe('reading', () => {
  it('reads the week, the day of Body Battery, sleep, HRV and activities, keeping only what it draws', () => {
    const http = garmin()
    const app = makeApp({ state: withToken() })
    const screen = textOf(at(NOW, () => get(app, makeContext())))
    expect(dataCalls(http)).toEqual([
      '/userprofile-service/userprofile/settings',
      '/usersummary-service/v2/dailysummaries?startDate=2026-11-22&endDate=2026-11-28',
      '/wellness-service/wellness/bodyBattery/reports/daily?startDate=2026-11-27&endDate=2026-11-28&chunks=96',
      '/sleep-service/sleep/dailySleepSummariesByDate?startDate=2026-11-22&endDate=2026-11-28',
      '/hrv-service/hrv/daily/2026-11-22/2026-11-28',
      '/activitylist-service/activities/search/activities?start=0&limit=5',
    ])
    const cache = readCache(app)!
    expect(cache.days[6]).toEqual({
      date: '2026-11-28', steps: 4860, stepGoal: 8000, meters: 3694, floors: 4, kcal: 420, rhr: 52, stress: 26,
      shares: [0.516, 0.242, 0.209, 0.033], bb: 74, bbHigh: 92, bbLow: 22, charged: 70, drained: 18, moderate: 12, vigorous: 0, imGoal: 150,
      until: '9:52',
    })
    expect(cache.nights[6]).toEqual({ date: '2026-11-28', secs: 25920, deep: 5220, light: 14400, rem: 6300, awake: 1200, score: 82, quality: 'GOOD', from: '23:12', to: '6:58' })
    expect(cache.hrv[6]).toEqual({ date: '2026-11-28', night: 48, week: 46, status: 'BALANCED', low: 41, high: 58 })
    expect(cache.acts[0]).toEqual({ id: 21500000005, name: 'Brussels Running', type: 'running', day: '2026-11-27', clock: '17:02', meters: 8213.4, secs: 2532.1, hr: 152, kcal: 612 })
    expect(cache.units).toBe('metric')
    expect(cache.weekStart).toBe('monday')
    // Nothing kept of the fields it does not draw.
    expect(JSON.stringify(cache)).not.toContain('pulseOx')
    expect(JSON.stringify(cache)).not.toContain('ownerDisplayName')
    expect(screen).toContain('Saturday 28 November')
    expect(screen).toContain('Watch data up to 9:52')
    expect(screen).toContain('74')
    expect(screen).toContain('Medium')
    expect(screen).toContain('4,860')
    expect(screen).toContain('of 8,000')
    expect(screen).toContain('82')
    expect(screen).toContain('Good')
    expect(screen).toContain('7h 12m, 23:12 - 6:58')
    expect(screen).toContain('48')
    expect(screen).toContain('Balanced')
    expect(screen).toContain('7-day average 46 ms')
    expect(screen).toContain('26')
    expect(screen).toContain('Low')
    // Monday to today: 30 + 0 + 35 + 5 + 30 + 12 (vigorous minutes count twice).
    expect(screen).toContain('112')
    expect(screen).toContain('Brussels Running')
    expect(screen).toContain('Yesterday, 8.2 km, 42:12, 152 bpm')
  })

  it('reads sleep and HRV until last night is in, then every three hours', () => {
    let nights = NIGHTS.slice(0, 6)
    const http = garmin({ paths: { '/sleep-service/sleep/dailySleepSummariesByDate': () => mock.json(nights) } })
    const app = makeApp({ state: withToken() })
    const sleepCalls = () => dataCalls(http).filter((path) => path.startsWith('/sleep-service')).length
    at(NOW, () => get(app, makeContext()))
    expect(sleepCalls()).toBe(1)
    // Half an hour later, last night still not in: again.
    at(NOW + 30 * 60 * 1000, () => get(app, makeContext()))
    expect(sleepCalls()).toBe(2)
    nights = NIGHTS
    at(NOW + 60 * 60 * 1000, () => get(app, makeContext()))
    expect(sleepCalls()).toBe(3)
    // In: not for the next three hours, the rest still every read.
    const summaries = () => dataCalls(http).filter((path) => path.startsWith('/usersummary-service')).length
    const before = summaries()
    at(NOW + 90 * 60 * 1000, () => get(app, makeContext()))
    at(NOW + 120 * 60 * 1000, () => get(app, makeContext()))
    expect(sleepCalls()).toBe(3)
    expect(summaries()).toBe(before + 2)
    at(NOW + 4 * 3600 * 1000 + 60 * 1000, () => get(app, makeContext()))
    expect(sleepCalls()).toBe(4)
    // The profile once a day.
    expect(dataCalls(http).filter((path) => path.startsWith('/userprofile-service')).length).toBe(1)
  })

  it('reads nothing before the interval, and everything at once on Try again', () => {
    const http = garmin()
    const app = makeApp({ state: withToken() })
    at(NOW, () => get(app, makeContext()))
    const calls = http.calls.length
    at(NOW + 10 * 60 * 1000, () => get(app, makeContext()))
    expect(http.calls.length).toBe(calls)
    frameos.remember('force', true)
    at(NOW + 11 * 60 * 1000, () => get(app, makeContext()))
    expect(http.calls.length).toBeGreaterThan(calls)
  })

  it('says a watch without HRV has none, instead of waiting for it', () => {
    garmin({ paths: { '/hrv-service/hrv/daily/': () => ({ status: 204, headers: {}, body: '' }) } })
    const app = makeApp({ state: withToken() })
    const screen = textOf(at(NOW, () => get(app, makeContext())))
    expect(readCache(app)!.hrvNone).toBe(true)
    expect(screen).toContain('No HRV from your watch')
  })

  it('uses miles and the week from Sunday when the profile says so', () => {
    garmin({ paths: { '/userprofile-service/userprofile/settings': () => mock.json({ ...PROFILE, measurementSystem: 'statute_us', firstDayOfWeek: { dayId: 1, dayName: 'sunday' } }) } })
    const app = makeApp({ state: withToken() })
    const screen = textOf(at(NOW, () => get(app, makeContext())))
    expect(screen).toContain('Yesterday, 5.1 mi, 42:12, 152 bpm')
    // Sunday the 22nd counts too: 80 more.
    expect(screen).toContain('192')
  })

  it('keeps the last read through a lost network, says so, and tries again sooner', () => {
    garmin()
    const app = makeApp({ state: withToken() })
    at(NOW, () => get(app, makeContext()))
    const sleeps = mock.setNextSleep()
    mock.httpRequest(() => ({ status: 0, error: 'Connection refused' }))
    const screen = textOf(at(NOW + 31 * 60 * 1000, () => get(app, makeContext())))
    expect(screen).toContain('Could not reach Garmin: Connection refused')
    expect(screen).toContain('4,860')
    expect(readCache(app)!.at).toBe(NOW)
    expect(sleeps.calls[sleeps.calls.length - 1][0]).toBe(60)
  })

  it('waits out a 429 for as long as Garmin asks', () => {
    garmin({ paths: { '/usersummary-service/v2/dailysummaries': () => mock.response(429, { message: 'Too Many Requests' }, { headers: { 'retry-after': '600' } }) } })
    const app = makeApp({ state: withToken() })
    const sleeps = mock.setNextSleep()
    const screen = textOf(at(NOW, () => get(app, makeContext())))
    expect(screen).toContain('Garmin asks the frame to slow down')
    expect(sleeps.calls[sleeps.calls.length - 1][0]).toBe(602)
    const http = garmin()
    at(NOW + 5 * 60 * 1000, () => get(app, makeContext()))
    expect(http.calls.length).toBe(0)
  })

  it('says when nothing has synced today, and shows the last night it has', () => {
    const early = DAYS.slice(0, 6)
    garmin({
      paths: {
        '/usersummary-service/v2/dailysummaries': () => mock.json({ data: early }),
        '/sleep-service/sleep/dailySleepSummariesByDate': () => mock.json(NIGHTS.slice(0, 6)),
        '/wellness-service/wellness/bodyBattery/reports/daily': () => mock.json([]),
      },
    })
    const app = makeApp({ state: withToken() })
    const screen = textOf(at(NOW, () => get(app, makeContext())))
    expect(screen).toContain('Nothing synced from your watch today yet')
    expect(screen).toContain('Yesterday morning')
  })
})

describe('what is read', () => {
  it('reads wall-clock times as Garmin writes them', () => {
    expect(wallClock(localMs('2026-11-28', 6, 58))).toBe('6:58')
    expect(wallClock('2026-11-28T23:12:00.0')).toBe('23:12')
    expect(wallClock('2026-11-27 17:02:00')).toBe('17:02')
    expect(wallClock(null)).toBe('')
  })

  it('slims days, nights and activities that lack fields to zeros', () => {
    expect(slimDay({ calendarDate: '2026-11-28' }).steps).toBe(0)
    expect(slimNight({ calendarDate: '2026-11-28' }).score).toBe(0)
    expect(slimAct({ activityId: 1, startTimeLocal: '2026-11-27 07:30:00' })).toMatchObject({ day: '2026-11-27', clock: '7:30', meters: 0 })
  })

  it('reads the Body Battery columns by their names, one point a quarter hour, keeping the peaks', () => {
    const since = NOW - 24 * 3600 * 1000
    const curve = curveOf(BATTERY, since)
    expect(curve.length).toBeGreaterThan(90)
    expect(curve.length).toBeLessThan(100)
    expect(curve[curve.length - 1]).toEqual([Math.round(NOW / 60000), 92])
    // Columns in another order.
    const swapped = [{ ...BATTERY[1], bodyBatteryValuesArray: [[55, NOW - 60000]], bodyBatteryValueDescriptorDTOList: [
      { bodyBatteryValueDescriptorIndex: 1, bodyBatteryValueDescriptorKey: 'timestamp' },
      { bodyBatteryValueDescriptorIndex: 0, bodyBatteryValueDescriptorKey: 'bodyBatteryLevel' },
    ] }]
    expect(curveOf(swapped, since)).toEqual([[Math.round((NOW - 60000) / 60000), 55]])
    // Two readings in one quarter hour: the one further from the point before.
    const close = [{ ...BATTERY[1], bodyBatteryValuesArray: [[NOW - 3600000, 50], [NOW - 600000, 52], [NOW - 300000, 60]] }]
    expect(curveOf(close, since).map((p) => p[1])).toEqual([50, 60])
  })

  it('counts intensity minutes from the first day of the week, vigorous ones twice', () => {
    const days = DAYS.map(slimDay)
    expect(weekMinutes(days, '2026-11-28', 'monday')).toEqual({ minutes: 112, goal: 150 })
    expect(weekMinutes(days, '2026-11-28', 'saturday')).toEqual({ minutes: 12, goal: 150 })
  })
})
