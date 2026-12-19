// The Formula 1 season from Jolpica-F1 (api.jolpi.ca), the open successor of
// the Ergast API: no key, no sign-in. Its limits for a client without a token
// are 4 requests a second and 500 an hour, and it asks every client to name
// itself in its User-Agent. The frame asks for a piece only when the screen
// shown needs it and it can have changed (standings move after a race or a
// sprint, a past round's results never), keeps every piece in the scene's
// private fields on its disk, and asks for at most three in one render.
//
// Team colors come from a table here, kept fresh once a week from OpenF1's
// list of drivers of its latest session (api.openf1.org, free without a key
// for past sessions): a team's new color, or a new team, shows without an
// update of the scene. Nothing goes through a FrameOS server.

export const API = 'https://api.jolpi.ca/ergast/f1'
export const OPENF1 = 'https://api.openf1.org/v1'
export const AGENT = 'FrameOS-Formula1/1.0 (+https://frameos.net)'

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

// ---------------------------------------------------------------- what is kept

// One session of a race weekend: its kind and when it starts (ms).
export type Session = { k: string; at: number }
// A round of the calendar, its race at `at`. `t` false: the source gives the
// day of the race only (seasons before 2005), not the hour.
export type Race = { r: number; n: string; c: string; l: string; k: string; at: number; t: boolean; s: Session[] }
// The calendar of one season, and, once it is over, the next one's first race
// when that calendar is out (`after`).
export type Cal = { key: string; season: string; at: number; races: Race[]; after?: { season: string; total: number; first: Race | null; at: number } }

export type Driver = { p: number; x: string; id: string; c: string; n: string; f: string; l: string; tm: string; tn: string; pts: number; w: number }
export type Team = { p: number; x: string; id: string; n: string; pts: number; w: number }
// The standings after round `r` of `season`; `prev`: the season had no race
// yet, and these are the final standings of the one before.
// `wait`: the end of a session whose points were not in at the last read.
export type Table = { key: string; season: string; r: number; at: number; d: Driver[]; t: Team[]; prev?: boolean; wait?: number }
// Who won each round: round -> [code, driverId, teamId, last name].
export type Winners = { key: string; season: string; at: number; w: Record<string, string[]> }

// A driver's line in a race's results. `x` is the position as the source
// writes it: a number, or R (retired), D (disqualified), N (not classified),
// W (withdrawn), F (did not qualify), E (excluded).
export type Row = { p: number; x: string; id: string; c: string; n: string; f: string; l: string; tm: string; tn: string; g: number; lp: number; st: string; tt: string; pts: number; fl: number; ft: string; fn: number }
export type Result = { season: string; r: number; n: string; c: string; l: string; k: string; raceAt: number; at: number; fin: boolean; rows: Row[] }
// A driver's season, race by race (`sp`: sprint points that round).
export type Line = { r: number; p: number; x: string; pts: number; g: number; st: string; sp: number; tm: string }
export type Season = { season: string; id: string; at: number; upTo: number; rows: Line[] }
// The top of a session of the weekend: qualifying or the sprint.
export type Top = { season: string; r: number; k: string; at: number; rows: { c: string; id: string; tm: string; tt: string }[] }
// Team colors by driver code, from OpenF1's latest session.
export type Colors = { at: number; byCode: Record<string, string>; tried?: number }

// ---------------------------------------------------------------- the kept fields

// What a render wrote: frameos.setState shows in app.state at the next
// render, so within one the newest is read from here.
let written: Record<string, any> = {}
export function startRender() {
  written = {}
}
export function kept<T>(app, key: string): T | null {
  let value = key in written ? written[key] : app.state[key]
  if (typeof value === 'string') {
    try {
      value = value ? JSON.parse(value) : null
    } catch (e) {
      value = null
    }
  }
  return value && typeof value === 'object' ? (value as T) : null
}
export function keep(key: string, value: any) {
  written[key] = value
  frameos.setState(key, value)
}

// ---------------------------------------------------------------- requests

export type Reply = { status: number; data?: any; error?: string; wait?: number }

// One GET with the scene's name in its User-Agent, as Jolpica asks.
export function getJson(url: string): Reply {
  let reply: any
  try {
    reply = frameos.httpRequest(url, {
      method: 'GET',
      headers: { 'User-Agent': AGENT, Accept: 'application/json' },
      timeoutMs: 15000,
    })
  } catch (e) {
    reply = { status: 0, error: String((e && (e as any).message) || e) }
  }
  if (!reply || !reply.status) return { status: 0, error: String((reply && reply.error) || 'no answer') }
  const headers = reply.headers || {}
  const wait = Number(headers['retry-after'])
  let data: any = null
  try {
    data = reply.body ? JSON.parse(reply.body) : null
  } catch (e) {
    data = null
  }
  return { status: reply.status, data, wait: Number.isFinite(wait) && wait > 0 ? wait : undefined }
}

// What went wrong, in words for the screen.
export function problemOf(reply: Reply, host = 'api.jolpi.ca') {
  const error = String(reply.error || '')
  if (/local network access is off/i.test(error))
    return 'Local network access is off for this frame, and this address is on the local network. Turn it on in the frame\'s settings, or use the public address.'
  if (!reply.status) return `Could not reach ${host}: ${error || 'no answer'}.`
  if (reply.status === 429) return `${host} asks the frame to slow down.`
  if (reply.status >= 500) return `${host} is having trouble (HTTP ${reply.status}).`
  return `${host} answered HTTP ${reply.status}.`
}

const races = (data: any): any[] => {
  const list = data?.MRData?.RaceTable?.Races
  return Array.isArray(list) ? list : []
}
const num = (value: any, fallback = 0) => {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}
// "2026-03-08" and "04:00:00Z" as ms; a day with no hour at 14:00 UTC.
export function timeOf(date: any, time: any): number {
  if (!date) return 0
  const at = Date.parse(`${date}T${time ? String(time).replace(/Z?$/, 'Z') : '14:00:00Z'}`)
  return Number.isFinite(at) ? at : 0
}
// A driver's three letters: the source's code, else the first three of the
// family name (drivers before 2005 have none).
export function codeOf(driver: any) {
  if (driver?.code) return String(driver.code).toUpperCase()
  const name = String(driver?.familyName || driver?.driverId || '???')
    .normalize('NFD')
    .replace(/[^A-Za-z]/g, '')
  return name.slice(0, 3).toUpperCase()
}

// A team's name as people say it: "Haas F1 Team" is Haas.
export const teamName = (name: any) => String(name || '').replace(/\s+F1 Team$/i, '').trim()

// ---------------------------------------------------------------- the calendar

// The weekend's sessions as Jolpica names them, in the order they run.
const SESSIONS: [string, string][] = [
  ['FirstPractice', 'FP1'],
  ['SecondPractice', 'FP2'],
  ['ThirdPractice', 'FP3'],
  ['SprintQualifying', 'SQ'],
  ['SprintShootout', 'SQ'],
  ['Sprint', 'SPR'],
  ['Qualifying', 'Q'],
]

export function raceOf(race: any): Race {
  const at = timeOf(race.date, race.time)
  const s: Session[] = []
  for (const [name, k] of SESSIONS) {
    const session = race[name]
    if (session?.date) s.push({ k, at: timeOf(session.date, session.time) })
  }
  s.push({ k: 'R', at })
  s.sort((a, b) => a.at - b.at)
  const where = race.Circuit?.Location || {}
  return {
    r: num(race.round),
    n: String(race.raceName || `Round ${race.round}`),
    c: String(race.Circuit?.circuitName || ''),
    l: String(where.locality || ''),
    k: String(where.country || ''),
    at,
    t: !!race.time,
    s,
  }
}

export function readCalendar(key: string, now: number): { cal?: Cal; problem?: string; reply?: Reply } {
  const reply = getJson(`${API}/${key}.json?limit=40`)
  if (reply.status !== 200 || !reply.data?.MRData) return { problem: problemOf(reply), reply }
  const season = String(reply.data.MRData.RaceTable?.season || key)
  return { cal: { key, season, at: now, races: races(reply.data).map(raceOf) } }
}

// The next season's calendar, asked once a day after a season ends: its
// first race, or nothing while it is not out.
export function readAfter(season: string, now: number): { after?: Cal['after']; problem?: string; reply?: Reply } {
  const next = String(num(season) + 1)
  const reply = getJson(`${API}/${next}.json?limit=1`)
  if (reply.status !== 200 || !reply.data?.MRData) return { problem: problemOf(reply), reply }
  const list = races(reply.data)
  return { after: { season: next, total: num(reply.data.MRData.total), first: list.length ? raceOf(list[0]) : null, at: now } }
}

// ---------------------------------------------------------------- standings

function driversOf(data: any): { r: number; season: string; d: Driver[] } {
  const list = data?.MRData?.StandingsTable?.StandingsLists?.[0]
  if (!list) return { r: 0, season: String(data?.MRData?.StandingsTable?.season || ''), d: [] }
  const d = (list.DriverStandings || []).map((row: any, i: number) => {
    const teams = row.Constructors || []
    const team = teams[teams.length - 1] || {}
    return {
      p: num(row.position, i + 1),
      x: String(row.positionText || row.position || i + 1),
      id: String(row.Driver?.driverId || ''),
      c: codeOf(row.Driver),
      n: String(row.Driver?.permanentNumber || ''),
      f: String(row.Driver?.givenName || ''),
      l: String(row.Driver?.familyName || ''),
      tm: String(team.constructorId || ''),
      tn: teamName(team.name),
      pts: num(row.points),
      w: num(row.wins),
    }
  })
  return { r: num(list.round), season: String(list.season), d }
}
function teamsOf(data: any): Team[] {
  const list = data?.MRData?.StandingsTable?.StandingsLists?.[0]
  if (!list) return []
  return (list.ConstructorStandings || []).map((row: any, i: number) => ({
    p: num(row.position, i + 1),
    x: String(row.positionText || row.position || i + 1),
    id: String(row.Constructor?.constructorId || ''),
    n: teamName(row.Constructor?.name),
    pts: num(row.points),
    w: num(row.wins),
  }))
}

// Both standings (two requests). A season that has not had a race yet
// answers none: then the season before's final ones are read instead.
export function readTable(key: string, now: number): { table?: Table; problem?: string; reply?: Reply; used: number } {
  const first = getJson(`${API}/${key}/driverStandings.json?limit=40`)
  if (first.status !== 200 || !first.data?.MRData) return { problem: problemOf(first), reply: first, used: 1 }
  let drivers = driversOf(first.data)
  let prev = false
  let used = 1
  let teamsKey = key
  if (!drivers.d.length) {
    const season = drivers.season || String(first.data.MRData.StandingsTable?.season || '')
    const before = String(num(season, new Date(now).getUTCFullYear()) - 1)
    const older = getJson(`${API}/${before}/driverStandings.json?limit=40`)
    used++
    if (older.status !== 200) return { problem: problemOf(older), reply: older, used }
    drivers = driversOf(older.data)
    prev = true
    teamsKey = before
  }
  const second = getJson(`${API}/${teamsKey}/constructorStandings.json?limit=40`)
  used++
  if (second.status !== 200 || !second.data?.MRData) return { problem: problemOf(second), reply: second, used }
  return { table: { key, season: drivers.season, r: drivers.r, at: now, d: drivers.d, t: teamsOf(second.data), prev }, used }
}

// Every round's winner, one request: the results' first places.
export function readWinners(key: string, now: number): { winners?: Winners; problem?: string; reply?: Reply } {
  const reply = getJson(`${API}/${key}/results/1.json?limit=40`)
  if (reply.status !== 200 || !reply.data?.MRData) return { problem: problemOf(reply), reply }
  const w: Record<string, string[]> = {}
  for (const race of races(reply.data)) {
    const row = race.Results?.[0]
    if (row) w[String(race.round)] = [codeOf(row.Driver), String(row.Driver?.driverId || ''), String(row.Constructor?.constructorId || ''), String(row.Driver?.familyName || '')]
  }
  return { winners: { key, season: String(reply.data.MRData.RaceTable?.season || key), at: now, w } }
}

// ---------------------------------------------------------------- a race

function rowOf(row: any): Row {
  const fast = row.FastestLap || {}
  return {
    p: num(row.position),
    x: String(row.positionText || row.position || ''),
    id: String(row.Driver?.driverId || ''),
    c: codeOf(row.Driver),
    n: String(row.number || row.Driver?.permanentNumber || ''),
    f: String(row.Driver?.givenName || ''),
    l: String(row.Driver?.familyName || ''),
    tm: String(row.Constructor?.constructorId || ''),
    tn: teamName(row.Constructor?.name),
    g: num(row.grid),
    lp: num(row.laps),
    st: String(row.status || ''),
    tt: String(row.Time?.time || ''),
    pts: num(row.points),
    fl: num(fast.rank),
    ft: String(fast.Time?.time || ''),
    fn: num(fast.lap),
  }
}

// One round's results. A round read a day or more after its race is final:
// it is never asked for again.
export function readResult(season: string, round: number, now: number): { result?: Result; problem?: string; reply?: Reply } {
  const reply = getJson(`${API}/${season}/${round}/results.json?limit=40`)
  if (reply.status !== 200 || !reply.data?.MRData) return { problem: problemOf(reply), reply }
  const race = races(reply.data)[0]
  const base = race ? raceOf(race) : null
  const rows = race ? (race.Results || []).map(rowOf) : []
  return {
    result: {
      season: String(reply.data.MRData.RaceTable?.season || season),
      r: round,
      n: base ? base.n : '',
      c: base ? base.c : '',
      l: base ? base.l : '',
      k: base ? base.k : '',
      raceAt: base ? base.at : 0,
      at: now,
      fin: !!base && rows.length > 0 && now - base.at > DAY,
      rows,
    },
  }
}

// The top three of a session of a weekend: "Q" qualifying, "SPR" the sprint.
export function readTop(season: string, round: number, k: string, now: number): { top?: Top; problem?: string; reply?: Reply } {
  const path = k === 'Q' ? 'qualifying' : 'sprint'
  const reply = getJson(`${API}/${season}/${round}/${path}.json?limit=3`)
  if (reply.status !== 200 || !reply.data?.MRData) return { problem: problemOf(reply), reply }
  const race = races(reply.data)[0]
  const list = race ? race.QualifyingResults || race.SprintResults || [] : []
  return {
    top: {
      season,
      r: round,
      k,
      at: now,
      rows: list.slice(0, 3).map((row: any) => ({
        c: codeOf(row.Driver),
        id: String(row.Driver?.driverId || ''),
        tm: String(row.Constructor?.constructorId || ''),
        tt: String(row.Q3 || row.Q2 || row.Q1 || row.Time?.time || ''),
      })),
    },
  }
}

// ---------------------------------------------------------------- a driver's season

// Race by race, the sprints' points beside: two requests.
export function readSeason(season: string, id: string, now: number): { season?: Season; problem?: string; reply?: Reply; used: number } {
  const reply = getJson(`${API}/${season}/drivers/${encodeURIComponent(id)}/results.json?limit=40`)
  if (reply.status !== 200 || !reply.data?.MRData) return { problem: problemOf(reply), reply, used: 1 }
  const rows: Line[] = races(reply.data).map((race: any) => {
    const row = race.Results?.[0] || {}
    return { r: num(race.round), p: num(row.position), x: String(row.positionText || ''), pts: num(row.points), g: num(row.grid), st: String(row.status || ''), sp: 0, tm: String(row.Constructor?.constructorId || '') }
  })
  const sprint = getJson(`${API}/${season}/drivers/${encodeURIComponent(id)}/sprint.json?limit=40`)
  if (sprint.status === 200) {
    for (const race of races(sprint.data)) {
      const line = rows.find((each) => each.r === num(race.round))
      if (line) line.sp = num(race.SprintResults?.[0]?.points)
    }
  }
  const upTo = rows.reduce((most, each) => Math.max(most, each.r), 0)
  return { season: { season: String(reply.data.MRData.RaceTable?.season || season), id, at: now, upTo, rows }, used: 2 }
}

// ---------------------------------------------------------------- colors

// Team colors of the current teams, by Jolpica's constructor id, and some
// from earlier seasons; a team not here gets a gray.
export const TEAM_COLORS: Record<string, string> = {
  mercedes: '00D7B6',
  ferrari: 'ED1131',
  red_bull: '4781D7',
  mclaren: 'F47600',
  rb: '6C98FF',
  alpine: '00A1E8',
  haas: '9C9FA2',
  audi: 'F50537',
  williams: '1868DB',
  aston_martin: '229971',
  cadillac: '909090',
  sauber: '01C00E',
  alphatauri: '5E8FAA',
  toro_rosso: '469BFF',
  alfa: 'C92D4B',
  racing_point: 'F596C8',
  force_india: 'F596C8',
  renault: 'FFF500',
  lotus_f1: 'FFB800',
  brawn: 'B8FD6E',
  toyota: 'CC0000',
  bmw_sauber: '2E6FD8',
  honda: 'E8E8E8',
  jaguar: '0A5C36',
  minardi: '1A1A1A',
  jordan: 'F4D03F',
  benetton: '39A0ED',
  tyrrell: '1A3A8F',
  brabham: '1E5A3C',
  lotus: '1E5A3C',
}

// Driver code -> team color from OpenF1's drivers of its latest session (free
// for past sessions; while one is live it may want a paid key, and then the
// table above is used).
export function readColors(now: number): { colors?: Colors; problem?: string } {
  const reply = getJson(`${OPENF1}/drivers?session_key=latest`)
  if (reply.status !== 200 || !Array.isArray(reply.data)) return { problem: problemOf(reply, 'api.openf1.org') }
  const byCode: Record<string, string> = {}
  for (const driver of reply.data) {
    const code = String(driver?.name_acronym || '').toUpperCase()
    const color = String(driver?.team_colour || '').replace(/^#/, '')
    if (code && /^[0-9a-fA-F]{6}$/.test(color)) byCode[code] = color.toUpperCase()
  }
  return Object.keys(byCode).length ? { colors: { at: now, byCode } } : { problem: 'api.openf1.org listed no drivers.' }
}

// ---------------------------------------------------------------- when

// How long each session runs, for "underway" and for when its results can be in.
export const RUNS: Record<string, number> = { FP1: HOUR, FP2: HOUR, FP3: HOUR, SQ: 45 * MINUTE, SPR: HOUR, Q: HOUR, R: 2 * HOUR }
export const runOf = (k: string) => RUNS[k] || HOUR

// The weekend that is on or comes next: the first race not over yet.
export function weekendOf(cal: Cal | null, now: number): Race | null {
  if (!cal) return null
  return cal.races.find((race) => race.at + runOf('R') > now) || null
}
// The session on now, else the next one, of that weekend.
export function sessionOf(race: Race | null, now: number): { s: Session; live: boolean } | null {
  if (!race) return null
  for (const s of race.s) {
    if (s.at + runOf(s.k) > now) return { s, live: s.at <= now }
  }
  return null
}
// The last round whose race is over, by the calendar.
export function lastRaced(cal: Cal | null, now: number): Race | null {
  if (!cal) return null
  let last: Race | null = null
  for (const race of cal.races) if (race.at + runOf('R') <= now) last = race
  return last
}
// When the last session that gives points (a race or a sprint) ended, so the
// standings may have moved since.
export function lastPointsEnd(cal: Cal | null, now: number): number {
  let end = 0
  for (const race of cal?.races || []) {
    for (const s of race.s) {
      if (s.k !== 'R' && s.k !== 'SPR') continue
      const over = s.at + runOf(s.k)
      if (over <= now && over > end) end = over
    }
  }
  return end
}

// ---------------------------------------------------------------- what to read now

// What the screen shown needs. Only these are read, and only when due.
export type Need = {
  cal?: boolean
  table?: boolean
  winners?: boolean
  result?: number
  driver?: string
  tops?: boolean
  after?: boolean
  colors?: boolean
}

export type Data = {
  key: string
  cal: Cal | null
  table: Table | null
  winners: Winners | null
  result: Result | null
  season: Season | null
  tops: Top[]
  colors: Colors | null
  problem: string
  // Something due was left for the next render (three requests a render).
  more: boolean
  // When the frame asks again after the service asked it to slow down.
  blockedUntil: number
  // When a read that failed may be tried again (0: none failed).
  retryAt: number
  reads: number
}

// Requests in one render, at most: Jolpica allows 4 a second.
export const BUDGET = 3
// After a failure, a piece is not asked for again for this long.
const RETRY = 5 * MINUTE
// While results that should be in are not yet, ask again this often.
const POLL = 15 * MINUTE

const sumOf = (table: Table) => table.d.reduce((sum, each) => sum + each.pts, 0)
// The `most` pieces read last of a map kept on disk.
function newest<T extends { at: number }>(map: Record<string, T>, most: number): Record<string, T> {
  const ids = Object.keys(map).sort((a, b) => (map[b].at || 0) - (map[a].at || 0))
  const out: Record<string, T> = {}
  for (const id of ids.slice(0, most)) out[id] = map[id]
  return out
}

// Reads what is due of what `need` asks for, keeps it, and answers it all.
// `every`: the scene's Read every setting, the most often anything is read
// again when nothing has happened since.
export function load(app, key: string, need: Need, now: number, every: number): Data {
  const thisYear = new Date(now).getFullYear()
  const past = key !== 'current' && Number(key) < thisYear
  const settled = (age: number) => (past ? age >= 30 * DAY : age >= Math.max(every, 6 * HOUR))
  const block = kept<{ until: number }>(app, 'block')
  const blockedUntil = block && block.until > now ? block.until : 0
  const tries = ((frameos.recall('tries') as any) || {}) as Record<string, number>
  const out: Data = {
    key,
    cal: kept<Cal>(app, 'cal'),
    table: kept<Table>(app, 'table'),
    winners: kept<Winners>(app, 'winners'),
    result: null,
    season: null,
    tops: [],
    colors: kept<Colors>(app, 'colors'),
    problem: '',
    more: false,
    blockedUntil,
    retryAt: 0,
    reads: 0,
  }
  if (out.cal && out.cal.key !== key) out.cal = null
  if (out.table && out.table.key !== key) out.table = null
  if (out.winners && out.winners.key !== key) out.winners = null
  const results = kept<Record<string, Result>>(app, 'results') || {}
  const seasons = kept<Record<string, Season>>(app, 'seasons') || {}
  const tops = kept<Record<string, Top>>(app, 'tops') || {}
  let triesChanged = false
  // An ESP32 keeps fewer races and seasons in its state file.
  const small = app.frame?.embedded === true
  // The host did not answer at all: nothing more is asked this render.
  let down = false
  const later = (at: number) => {
    out.retryAt = out.retryAt ? Math.min(out.retryAt, at) : at
  }

  // One piece: asked for when due, room is left and it did not just fail.
  const attempt = (piece: string, cost: number, due: boolean, run: () => { problem?: string; reply?: Reply; used?: number } | null) => {
    if (!due) return
    if (out.blockedUntil || down) return
    // A piece that failed, or any piece while the host was not answering,
    // waits five minutes.
    for (const name of [piece, 'host']) {
      if (tries[name] && now - tries[name] < RETRY) {
        later(tries[name] + RETRY)
        return
      }
    }
    if (out.reads + cost > BUDGET) {
      out.more = true
      return
    }
    const done = run()
    out.reads += done?.used || cost
    if (done?.problem) {
      tries[piece] = now
      triesChanged = true
      later(now + RETRY)
      if (!done.reply?.status) {
        down = true
        tries.host = now
      }
      if (!out.problem) out.problem = done.problem
      if (done.reply?.status === 429) {
        out.blockedUntil = now + (done.reply.wait || 600) * 1000
        keep('block', { until: out.blockedUntil })
      }
    } else if (tries[piece] || tries.host) {
      delete tries[piece]
      delete tries.host
      triesChanged = true
    }
  }

  // The calendar: once a day (a month for a past season).
  const needsCal = need.cal || need.table || need.winners || need.after || !!need.result || !!need.driver || need.tops
  attempt('cal', 1, !!needsCal && (!out.cal || (past ? now - out.cal.at >= 30 * DAY : now - out.cal.at >= DAY)), () => {
    const read = readCalendar(key, now)
    if (read.cal) {
      // The next season's first race is kept until it is asked for again.
      if (out.cal?.after && out.cal.season === read.cal.season) read.cal.after = out.cal.after
      out.cal = read.cal
      keep('cal', read.cal)
    }
    return read
  })
  const cal = out.cal
  const end = lastPointsEnd(cal, now)

  // The standings: after a race or a sprint, until they have moved (every 15
  // minutes for up to a day); otherwise as seldom as the setting allows.
  const table = out.table
  const tableDue =
    !table ||
    (!past && end > table.at) ||
    (!past && table.wait === end && end > 0 && now - table.at >= POLL && now - end < DAY) ||
    settled(now - table.at)
  attempt('table', 2, !!need.table && tableDue, () => {
    const read = readTable(key, now)
    if (read.table) {
      const before = out.table
      // Read after a session ended and nothing moved since the copy from
      // before it: that session's points are not in yet.
      const waiting = !past && end > 0 && !!before && (before.at < end || before.wait === end)
      if (waiting && before && sumOf(before) === sumOf(read.table) && read.table.r === before.r) read.table.wait = end
      out.table = read.table
      keep('table', read.table)
    }
    return read
  })

  // Every round's winner: after a race, until that race's winner is in.
  const raced = lastRaced(cal, now)
  const winners = out.winners
  const winnerMissing = !!raced && !!winners && !winners.w[String(raced.r)] && now - raced.at < 3 * DAY
  const winnersDue = !winners || (winnerMissing && now - winners.at >= POLL) || (!!raced && raced.at + runOf('R') > winners.at && !winners.w[String(raced.r)]) || settled(now - winners.at)
  attempt('winners', 1, !!need.winners && winnersDue, () => {
    const read = readWinners(key, now)
    if (read.winners) {
      out.winners = read.winners
      keep('winners', read.winners)
    }
    return read
  })

  // A round's results: until they are in, then once more a day after the
  // race; never again after that.
  const season = cal?.season || (key === 'current' ? '' : key)
  if (need.result && season) {
    const id = `${season}/${need.result}`
    const have = results[id]
    const race = cal?.races.find((each) => each.r === need.result)
    const started = !race || race.at <= now
    const due = started && (!have || (!have.fin && (have.rows.length ? now - (have.raceAt || 0) > DAY : now - have.at >= POLL)))
    attempt(`result ${id}`, 1, due, () => {
      const read = readResult(season, need.result as number, now)
      if (read.result) {
        results[id] = read.result
        keep('results', newest(results, small ? 3 : 6))
      }
      return read
    })
    out.result = results[id] || null
  }

  // A driver's season: again when a newer round has results.
  if (need.driver && season) {
    const id = `${season}/${need.driver}`
    const have = seasons[id]
    const latest = Math.max(out.table && out.table.season === season && !out.table.prev ? out.table.r : 0, raced && !past ? raced.r : 0)
    const due = !have || (!past && have.upTo < latest && now - have.at >= POLL) || settled(now - have.at)
    attempt(`season ${id}`, 2, due, () => {
      const read = readSeason(season, need.driver as string, now)
      if (read.season) {
        seasons[id] = read.season
        keep('seasons', newest(seasons, small ? 2 : 4))
      }
      return read
    })
    out.season = seasons[id] || null
  }

  // The weekend's qualifying and sprint, once each is over.
  if (need.tops && cal && season) {
    const race = weekendOf(cal, now)
    if (race) {
      for (const k of ['SPR', 'Q']) {
        const s = race.s.find((each) => each.k === k)
        if (!s || s.at + runOf(k) > now) continue
        const id = `${season}/${race.r}/${k}`
        const have = tops[id]
        attempt(`top ${id}`, 1, !have || (!have.rows.length && now - have.at >= POLL), () => {
          const read = readTop(season, race.r, k, now)
          if (read.top) {
            tops[id] = read.top
            keep('tops', newest(tops, 4))
          }
          return read
        })
        if (tops[id]?.rows.length) out.tops.push(tops[id])
      }
    }
  }

  // Once a season is over: the next one's first race, once a day.
  if (need.after && cal && !past && cal.races.length && !weekendOf(cal, now)) {
    const after = cal.after
    attempt('after', 1, !after || now - after.at >= DAY, () => {
      const read = readAfter(cal.season, now)
      if (read.after) {
        cal.after = read.after
        out.cal = { ...cal }
        keep('cal', out.cal)
      }
      return read
    })
  }

  // Team colors, once a week, for the current season only.
  if (need.colors && !past) {
    const colors = out.colors
    const due = (!colors || now - colors.at >= 7 * DAY) && (!colors?.tried || now - colors.tried >= DAY)
    const resting = !!tries.host && now - tries.host < RETRY
    if (due && !out.blockedUntil && !down && !resting && out.reads < BUDGET) {
      const read = readColors(now)
      out.reads++
      if (read.colors) out.colors = read.colors
      else out.colors = { ...(colors || { at: 0, byCode: {} }), tried: now }
      keep('colors', out.colors)
    }
  }

  if (triesChanged) frameos.remember('tries', tries)
  return out
}
