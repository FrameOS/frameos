import { favoriteOf, gapText, get, onEvent, settingsOf } from './app'
import { AGENT, codeOf, raceOf, timeOf } from './f1'

// ---------------------------------------------------------------- the season these tests run in

// Three rounds of a made-up 2026: Melbourne on 8 March, a sprint weekend in
// Shanghai on 22 March, Suzuka on 5 April.
const T = (iso: string) => Date.parse(iso)
const race = (round: number, name: string, city: string, date: string, time: string, sessions: Record<string, [string, string]>) => ({
  season: '2026',
  round: String(round),
  raceName: name,
  Circuit: { circuitId: city.toLowerCase(), circuitName: `${city} Circuit`, Location: { locality: city, country: 'Somewhere' } },
  date,
  time,
  ...Object.fromEntries(Object.entries(sessions).map(([k, [d, t]]) => [k, { date: d, time: t }])),
})
const RACES = [
  race(1, 'Australian Grand Prix', 'Melbourne', '2026-03-08', '04:00:00Z', { FirstPractice: ['2026-03-06', '01:30:00Z'], Qualifying: ['2026-03-07', '05:00:00Z'] }),
  race(2, 'Chinese Grand Prix', 'Shanghai', '2026-03-22', '07:00:00Z', {
    FirstPractice: ['2026-03-20', '03:30:00Z'],
    SprintQualifying: ['2026-03-20', '07:30:00Z'],
    Sprint: ['2026-03-21', '03:00:00Z'],
    Qualifying: ['2026-03-21', '07:00:00Z'],
  }),
  race(3, 'Japanese Grand Prix', 'Suzuka', '2026-04-05', '05:00:00Z', { FirstPractice: ['2026-04-03', '02:30:00Z'], Qualifying: ['2026-04-04', '06:00:00Z'] }),
]
const mr = (inner: any) => ({ MRData: { limit: '40', offset: '0', total: '3', ...inner } })
const driver = (id: string, code: string, given: string, family: string, number: string) => ({ driverId: id, code, givenName: given, familyName: family, permanentNumber: number })
const DRIVERS = {
  russell: driver('russell', 'RUS', 'George', 'Russell', '63'),
  leclerc: driver('leclerc', 'LEC', 'Charles', 'Leclerc', '16'),
  hamilton: driver('hamilton', 'HAM', 'Lewis', 'Hamilton', '44'),
  norris: driver('norris', 'NOR', 'Lando', 'Norris', '1'),
}
const TEAMS = {
  mercedes: { constructorId: 'mercedes', name: 'Mercedes' },
  ferrari: { constructorId: 'ferrari', name: 'Ferrari' },
  mclaren: { constructorId: 'mclaren', name: 'McLaren' },
}
const standing = (round: number, points: number[]) => ({
  drivers: mr({
    StandingsTable: {
      season: '2026',
      StandingsLists: [
        {
          season: '2026',
          round: String(round),
          DriverStandings: [
            { position: '1', positionText: '1', points: String(points[0]), wins: '1', Driver: DRIVERS.russell, Constructors: [TEAMS.mercedes] },
            { position: '2', positionText: '2', points: String(points[1]), wins: '0', Driver: DRIVERS.leclerc, Constructors: [TEAMS.ferrari] },
            { position: '3', positionText: '3', points: String(points[2]), wins: '0', Driver: DRIVERS.hamilton, Constructors: [TEAMS.ferrari] },
            { position: '4', positionText: '4', points: String(points[3]), wins: '0', Driver: DRIVERS.norris, Constructors: [TEAMS.mclaren] },
          ],
        },
      ],
    },
  }),
  teams: mr({
    StandingsTable: {
      season: '2026',
      StandingsLists: [
        {
          season: '2026',
          round: String(round),
          ConstructorStandings: [
            { position: '1', positionText: '1', points: String(points[1] + points[2]), wins: '0', Constructor: { ...TEAMS.ferrari, name: 'Ferrari' } },
            { position: '2', positionText: '2', points: String(points[0]), wins: '1', Constructor: TEAMS.mercedes },
            { position: '3', positionText: '3', points: String(points[3]), wins: '0', Constructor: { ...TEAMS.mclaren, name: 'McLaren F1 Team' } },
          ],
        },
      ],
    },
  }),
})
function result(position: number, who: string, team: string, laps: number, status: string, time: string, extra?: any) {
  return {
  number: (DRIVERS as any)[who].permanentNumber,
  position: String(position),
  positionText: status === 'Retired' ? 'R' : String(position),
  points: String([25, 18, 15, 12][position - 1] || 0),
  Driver: (DRIVERS as any)[who],
  Constructor: (TEAMS as any)[team],
  grid: '3',
  laps: String(laps),
  status,
  ...(time ? { Time: { time } } : {}),
  ...(extra || {}),
  }
}
const ROUND1 = mr({
  RaceTable: {
    season: '2026',
    round: '1',
    Races: [
      {
        ...RACES[0],
        Results: [
          result(1, 'russell', 'mercedes', 58, 'Finished', '1:23:06.801', { FastestLap: { rank: '1', lap: '43', Time: { time: '1:20.235' } } }),
          result(2, 'leclerc', 'ferrari', 58, 'Finished', '+2.974'),
          result(3, 'norris', 'mclaren', 57, 'Lapped', '+12.001'),
          result(4, 'hamilton', 'ferrari', 30, 'Retired', ''),
        ],
      },
    ],
  },
})

// A Jolpica that answers from the tables above, as `answers` says otherwise.
type Answer = (url: string) => any
function jolpica(answers: Record<string, Answer> = {}) {
  return mock.httpRequest((url: string) => {
    for (const [part, answer] of Object.entries(answers)) if (url.includes(part)) return answer(url)
    if (url.includes('api.openf1.org')) return mock.json([{ name_acronym: 'RUS', team_colour: '27F4D2' }])
    if (url.includes('/current.json')) return mock.json(mr({ RaceTable: { season: '2026', Races: RACES } }))
    if (url.includes('/2027.json')) return mock.json(mr({ total: '0', RaceTable: { season: '2027', Races: [] } }))
    if (url.includes('/current/driverStandings')) return mock.json(standing(1, [25, 18, 0, 15]).drivers)
    if (url.includes('/current/constructorStandings')) return mock.json(standing(1, [25, 18, 0, 15]).teams)
    if (url.includes('/current/results/1.json')) return mock.json(mr({ RaceTable: { season: '2026', Races: [{ ...RACES[0], Results: [ROUND1.MRData.RaceTable.Races[0].Results[0]] }] } }))
    if (url.includes('/2026/1/results.json')) return mock.json(ROUND1)
    if (url.includes('/2026/drivers/') && url.includes('/results.json')) {
      const id = url.split('/drivers/')[1].split('/')[0]
      const row = ROUND1.MRData.RaceTable.Races[0].Results.find((each: any) => each.Driver.driverId === id)
      return mock.json(mr({ RaceTable: { season: '2026', Races: row ? [{ ...RACES[0], Results: [row] }] : [] } }))
    }
    if (url.includes('/2026/drivers/')) return mock.json(mr({ total: '0', RaceTable: { season: '2026', Races: [] } }))
    if (url.match(/\/2026\/\d+\/(results|qualifying|sprint)\.json/)) return mock.json(mr({ total: '0', RaceTable: { season: '2026', Races: [] } }))
    return mock.response(404, { detail: 'Not found' })
  })
}
const urls = (http: any) => http.calls.map(([url]: any) => String(url).replace('https://api.jolpi.ca/ergast/f1', '').replace(/\?.*$/, ''))

// Runs `fn` as if it were `when`.
function during<T>(when: number, fn: () => T): T {
  const real = Date.now
  Date.now = () => when
  try {
    return fn()
  } finally {
    Date.now = real
  }
}
// Every text a drawn tree holds, function components run on the way.
function words(node: any): string {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(words).join(' ')
  if (typeof node.type === 'function') return words(node.type({ ...(node.props || {}), children: node.props?.children ?? node.children }))
  return words(node.props?.children ?? node.children)
}
const render = (app: any, when: number, context: any = {}) => during(when, () => words(get(app, makeContext(context))))
const press = (app: any, when: number, role: string) => during(when, () => onEvent(app, makeContext({ event: 'button', payload: { role, action: 'press', label: 'KEY' } })))
const nav = (app: any) => frameos.recall('nav') as any

// Saturday of the Chinese weekend, after the sprint, before qualifying.
const SATURDAY = T('2026-03-21T05:00:00Z')

// ---------------------------------------------------------------- reading the season

describe('the source', () => {
  it('reads sessions in the order they run, and a day with no hour at 14:00 UTC', () => {
    const china = raceOf(RACES[1])
    expect(china.s.map((s) => s.k)).toEqual(['FP1', 'SQ', 'SPR', 'Q', 'R'])
    expect(china.s[0].at).toBe(T('2026-03-20T03:30:00Z'))
    expect(timeOf('1999-03-07', undefined)).toBe(T('1999-03-07T14:00:00Z'))
  })

  it('makes three letters for a driver from before codes existed', () => {
    expect(codeOf({ driverId: 'hakkinen', familyName: 'Häkkinen' })).toBe('HAK')
    expect(codeOf({ code: 'ver' })).toBe('VER')
  })

  it('says a lapped car is laps down, and a retired one did not finish', () => {
    const winner: any = { p: 1, x: '1', lp: 58, tt: '1:23:06.801' }
    expect(gapText({ p: 3, x: '3', lp: 57, tt: '+12.001', st: 'Lapped' } as any, winner)).toBe('+1 lap')
    expect(gapText({ p: 2, x: '2', lp: 58, tt: '+2.974', st: 'Finished' } as any, winner)).toBe('+2.974')
    expect(gapText({ p: 4, x: 'R', lp: 30, tt: '', st: 'Retired' } as any, winner)).toBe('DNF')
  })
})

describe('what is read, and when', () => {
  it('reads the calendar and the standings at the first render, with its own name, and keeps them on disk', () => {
    const http = jolpica()
    const app = makeApp({ state: { view: 'drivers' } })
    const text = render(app, SATURDAY)
    expect(urls(http)).toEqual(['/current.json', '/current/driverStandings.json', '/current/constructorStandings.json'])
    expect(http.calls[0][1].headers['User-Agent']).toBe(AGENT)
    expect(text).toContain('RUS')
    expect(text).toContain('Leclerc')
    expect(typeof app.state.cal).toBe('object')
    expect((app.state.table as any).d.length).toBe(4)
    // A team's name as people say it.
    expect((app.state.table as any).t[2].n).toBe('McLaren')
  })

  it('reads nothing again within the hour when no session has ended', () => {
    const http = jolpica()
    const app = makeApp({ state: { view: 'drivers' } })
    render(app, SATURDAY)
    render(app, SATURDAY + 5 * 60 * 1000)
    render(app, SATURDAY + 50 * 60 * 1000)
    expect(urls(http).filter((u: string) => u.includes('driverStandings')).length).toBe(1)
  })

  it('reads the standings again once a race ends, every 15 minutes while they have not moved, and stops when they have', () => {
    let moved = false
    const http = jolpica({
      '/current/driverStandings': () => mock.json(standing(moved ? 2 : 1, moved ? [50, 30, 15, 15] : [25, 18, 0, 15]).drivers),
      '/current/constructorStandings': () => mock.json(standing(moved ? 2 : 1, moved ? [50, 30, 15, 15] : [25, 18, 0, 15]).teams),
    })
    const app = makeApp({ state: { view: 'teams' } })
    const reads = () => urls(http).filter((u: string) => u.includes('driverStandings')).length
    render(app, SATURDAY)
    expect(reads()).toBe(1)
    const end = T('2026-03-22T09:00:00Z')
    render(app, end + 60 * 1000)
    expect(reads()).toBe(2)
    expect((app.state.table as any).wait).toBe(end)
    render(app, end + 10 * 60 * 1000)
    expect(reads()).toBe(2)
    moved = true
    render(app, end + 17 * 60 * 1000)
    expect(reads()).toBe(3)
    expect((app.state.table as any).r).toBe(2)
    expect((app.state.table as any).wait).toBeUndefined()
    render(app, end + 40 * 60 * 1000)
    expect(reads()).toBe(3)
  })

  it('reads a past race once and keeps it: its results never change', () => {
    const http = jolpica()
    const app = makeApp({ state: { view: 'race', round: 1 } })
    for (let i = 0; i < 4; i++) render(app, SATURDAY + i * 60 * 1000)
    const text = render(app, SATURDAY + 3 * 24 * 3600 * 1000)
    expect(urls(http).filter((u: string) => u === '/2026/1/results.json').length).toBe(1)
    expect(text).toContain('Australian Grand Prix')
    expect(text).toContain('+1 lap')
    expect(text).toContain('Fastest lap RUS 1:20.235')
    expect(text).toContain('Out: HAM')
  })

  it('stops when asked to slow down, and reads again after the time Jolpica gave', () => {
    let throttled = true
    const http = jolpica({
      '/current.json': () =>
        throttled ? mock.response(429, { detail: 'Request was throttled.' }, { headers: { 'retry-after': '600' } }) : mock.json(mr({ RaceTable: { season: '2026', Races: RACES } })),
    })
    const app = makeApp()
    const text = render(app, SATURDAY)
    expect(text).toContain('asked the frame to slow down')
    expect(app.nextSleep).toBe(601)
    throttled = false
    render(app, SATURDAY + 5 * 60 * 1000)
    expect(http.calls.length).toBe(1)
    render(app, SATURDAY + 11 * 60 * 1000)
    expect(urls(http)[1]).toBe('/current.json')
  })

  it('asks once when the service cannot be reached, and rests five minutes', () => {
    const http = mock.httpRequest(() => ({ status: 0, error: 'Connection refused' }))
    const app = makeApp()
    const text = render(app, SATURDAY)
    expect(http.calls.length).toBe(1)
    expect(text).toContain('Could not reach api.jolpi.ca')
    expect(text).toContain('Try again')
    expect(app.nextSleep).toBe(301)
    render(app, SATURDAY + 2 * 60 * 1000)
    expect(http.calls.length).toBe(1)
  })

  it('says so when the frame may not reach the local network', () => {
    mock.httpRequest(() => ({ status: 0, error: 'Local network access is off for this frame' }))
    const text = render(makeApp(), SATURDAY)
    expect(text).toContain('Local network access is off for this frame')
  })
})

// ---------------------------------------------------------------- the screens

describe('the next race', () => {
  it('counts down to the next session in the frame’s time and lists the weekend', () => {
    jolpica()
    const app = makeApp({ frame: { timeZone: 'UTC' } })
    render(app, SATURDAY + 20 * 1000)
    const text = render(app, SATURDAY + 20 * 1000)
    expect(text).toContain('Chinese Grand Prix')
    expect(text).toContain('Qualifying in')
    expect(text).toContain('Sprint qualifying')
    expect(text).toContain('Round 2 of 3')
    // On a screen the minutes count: 1 h 59 min 40 s to go shows "1 hrs 59 min"
    // until the next minute.
    expect(text).toContain('59')
    expect(app.nextSleep).toBe(40)
  })

  it('on e-paper shows whole hours and renders when the hour changes', () => {
    jolpica()
    const app = makeApp({ frame: { fast: false, paper: true } })
    render(app, T('2026-03-20T22:10:00Z'))
    render(app, T('2026-03-20T22:10:00Z'))
    // The sprint at 03:00 is 4 h 50 min away: "4 hrs" until 23:00.
    expect(app.nextSleep).toBe(50 * 60)
  })

  it('after the last race, crowns the champion and says the next calendar is not out', () => {
    jolpica()
    const app = makeApp()
    const late = T('2026-12-19T12:00:00Z')
    render(app, late)
    const text = render(app, late)
    expect(text).toContain('2026 world champion')
    expect(text).toContain('Russell')
    expect(text).toContain('The 2027 calendar is not out yet')
  })
})

describe('walking it with keys', () => {
  it('walks the screens, goes into a list, opens a driver and comes back', () => {
    jolpica()
    const app = makeApp()
    render(app, SATURDAY)
    expect(press(app, SATURDAY, 'next')).toBe(true)
    expect(nav(app).scr).toBe('drivers')
    render(app, SATURDAY)
    press(app, SATURDAY, 'primary')
    expect(nav(app).sel).toBe(0)
    press(app, SATURDAY, 'next')
    expect(nav(app).sel).toBe(1)
    press(app, SATURDAY, 'primary')
    expect(nav(app).scr).toBe('driver')
    expect(nav(app).id).toBe('leclerc')
    const text = render(app, SATURDAY)
    expect(text).toContain('Leclerc')
    expect(text).toContain('Finish, race by race')
    expect(text).not.toContain('HTTP')
    press(app, SATURDAY, 'back')
    expect(nav(app).scr).toBe('drivers')
    expect(nav(app).sel).toBe(1)
    press(app, SATURDAY, 'back')
    expect(nav(app).sel).toBe(-1)
    press(app, SATURDAY, 'back')
    expect(nav(app).scr).toBe('next')
  })

  it('takes the arrow keys and Escape', () => {
    jolpica()
    const app = makeApp()
    render(app, SATURDAY)
    const key = (k: string) => during(SATURDAY, () => onEvent(app, makeContext({ event: 'keyDown', payload: { key: k } })))
    key('ArrowLeft')
    expect(nav(app).scr).toBe('calendar')
    key('3')
    expect(nav(app).scr).toBe('teams')
    key('Escape')
    expect(nav(app).scr).toBe('next')
  })
})

describe('the settings, for a frame with no input', () => {
  it('shows the screen picked in the settings, and a pick on the frame until the setting changes again', () => {
    jolpica()
    const app = makeApp({ state: { view: 'teams' } })
    render(app, SATURDAY)
    expect(nav(app).scr).toBe('teams')
    press(app, SATURDAY, 'next')
    render(app, SATURDAY + 1000)
    expect(nav(app).scr).toBe('race')
    app.state.view = 'calendar'
    render(app, SATURDAY + 2000)
    expect(nav(app).scr).toBe('calendar')
  })

  it('walks the screens by itself every so many minutes', () => {
    jolpica()
    const app = makeApp({ state: { cycle: 2 } })
    render(app, SATURDAY)
    expect(nav(app).scr).toBe('next')
    render(app, SATURDAY + 2 * 60 * 1000 + 1000)
    expect(nav(app).scr).toBe('drivers')
    render(app, SATURDAY + 4 * 60 * 1000 + 2000)
    expect(nav(app).scr).toBe('teams')
  })

  it('finds the favorite by code, number, name or team', () => {
    const table: any = {
      d: [
        { id: 'max_verstappen', c: 'VER', n: '3', f: 'Max', l: 'Verstappen', tm: 'red_bull' },
        { id: 'hamilton', c: 'HAM', n: '44', f: 'Lewis', l: 'Hamilton', tm: 'ferrari' },
      ],
      t: [
        { id: 'red_bull', n: 'Red Bull' },
        { id: 'ferrari', n: 'Ferrari' },
      ],
    }
    expect(favoriteOf('ver', table).driver).toBe('max_verstappen')
    expect(favoriteOf('44', table).driver).toBe('hamilton')
    expect(favoriteOf('Lewis Hamilton', table).driver).toBe('hamilton')
    expect(favoriteOf('red bull', table).team).toBe('red_bull')
    expect(favoriteOf('Nobody', table)).toMatchObject({ driver: '', team: '' })
  })

  it('takes a season from 1950 on, and the current one for anything else', () => {
    const now = T('2026-12-19T12:00:00Z')
    expect(settingsOf(makeApp({ state: { season: '1988' } }), now).key).toBe('1988')
    expect(settingsOf(makeApp({ state: { season: '1900' } }), now).key).toBe('current')
    expect(settingsOf(makeApp({ state: { readEvery: 60 } }), now).every).toBe(600 * 1000)
  })

  it('highlights the favorite on the standings', () => {
    jolpica()
    const app = makeApp({ state: { view: 'drivers', favorite: 'HAM' } })
    const tree = during(SATURDAY, () => get(app, makeContext()))
    expect(JSON.stringify(words(tree))).toContain('Hamilton')
    expect(frameos.recall('favRow')).toBe('driver:hamilton')
  })
})
