import { get, onEvent } from './app'
import { EVERY_DAY, dosesOn, parseSchedule, timeLabel } from './schedule'
import {
  dayKey,
  freshLog,
  momentOf,
  nextChange,
  plusDays,
  readLog,
  ringsDue,
  rollDay,
  secondsUntil,
  statusOf,
  stripDays,
  timedDoses,
  toRing,
} from './doses'

// Every moment here is made from the zone the test runs in, as the frame
// reads its own: the tests hold in Brussels, New York or Tokyo alike.
const MINUTE = 60 * 1000
const at = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m - 1, d, h, min, 0, 0).getTime()
// Saturday 28 November 2026.
const SAT = (h: number, min = 0) => at(2026, 11, 28, h, min)

function clock<T>(when: number, run: () => T): T {
  const real = Date.now
  Date.now = () => when
  try {
    return run()
  } finally {
    Date.now = real
  }
}

const parse = (text: string) => parseSchedule(text)
const one = (text: string) => {
  const { meds, problems } = parse(text)
  expect(problems).toEqual([])
  expect(meds.length).toBe(1)
  return meds[0]
}
const bits = (...days: number[]) => days.reduce((b, d) => b | (1 << d), 0)

describe('reading the schedule', () => {
  it('reads a time and a name', () => {
    expect(one('08:00 Vitamin D')).toEqual({ name: 'Vitamin D', note: '', times: [480], days: EVERY_DAY, line: 1 })
    expect(one('8:30 Fish oil').times).toEqual([510])
    expect(one('7.45 Eye drops').times).toEqual([465])
    expect(one('8am Vitamin D').times).toEqual([480])
    expect(one('8 pm Melatonin').times).toEqual([1200])
    expect(one('12:15am Night pill').times).toEqual([15])
    expect(one('12pm Lunch pill').times).toEqual([720])
    expect(one('noon Iron').times).toEqual([720])
    expect(one('midnight Late pill').times).toEqual([0])
  })

  it('reads several times, by commas, "and" or spaces, sorted and once each', () => {
    expect(one('08:00, 20:00 Metformin 500 mg')).toMatchObject({ name: 'Metformin 500 mg', times: [480, 1200] })
    expect(one('20:00,08:00 Metformin').times).toEqual([480, 1200])
    expect(one('8am and 8pm Metformin').times).toEqual([480, 1200])
    expect(one('08:00 14:00 20:00 Antibiotic').times).toEqual([480, 840, 1200])
    expect(one('08:00, 08:00 Twice written').times).toEqual([480])
  })

  it('keeps a note after a dash, and a dash in the name', () => {
    expect(one('08:00 Metformin 500 mg - with food')).toMatchObject({ name: 'Metformin 500 mg', note: 'with food' })
    expect(one('08:00 - Vitamin D')).toMatchObject({ name: 'Vitamin D', note: '' })
    expect(one('08:00 5-HTP')).toMatchObject({ name: '5-HTP', note: '' })
  })

  it('repeats "every" so many hours from a time, up to an end', () => {
    expect(one('every 8h from 07:00 Ibuprofen').times).toEqual([420, 900, 1380])
    expect(one('every 8 hours from 7am Ibuprofen').times).toEqual([420, 900, 1380])
    expect(one('every 6h Paracetamol').times).toEqual([480, 840, 1200])
    expect(one('every 4h from 08:00 until 20:00 Paracetamol').times).toEqual([480, 720, 960, 1200])
    expect(one('every 90 min from 9:00 to 12:00 Drops').times).toEqual([540, 630, 720])
    expect(one('every 12h 09:00 Eye drops').times).toEqual([540, 1260])
  })

  it('reads days: names, ranges, weekdays, weekends, daily', () => {
    expect(one('Mon Wed Fri 09:00 Iron')).toMatchObject({ name: 'Iron', days: bits(1, 3, 5) })
    expect(one('Mon,Wed,Fri 09:00 Iron').days).toBe(bits(1, 3, 5))
    expect(one('Mon-Fri 08:00 Work pill').days).toBe(bits(1, 2, 3, 4, 5))
    expect(one('Fri-Mon 08:00 Long weekend').days).toBe(bits(5, 6, 0, 1))
    expect(one('weekdays 08:00 A').days).toBe(bits(1, 2, 3, 4, 5))
    expect(one('weekends 10:00 B').days).toBe(bits(0, 6))
    expect(one('daily 10:00 C').days).toBe(EVERY_DAY)
    expect(one('Sundays at 9am Vitamin B12').days).toBe(bits(0))
    expect(one('every Tuesday 08:00 Methotrexate').days).toBe(bits(2))
    expect(one('Tues Thurs 08:00 D').days).toBe(bits(2, 4))
    // Days after the time, when there are two or more of them.
    expect(one('09:00 Mon Wed Fri Iron')).toMatchObject({ name: 'Iron', days: bits(1, 3, 5) })
  })

  it('takes the name first, with the times after it', () => {
    expect(one('Vitamin D at 08:00')).toMatchObject({ name: 'Vitamin D', times: [480], days: EVERY_DAY })
    expect(one('Metformin 500 mg 8am, 8pm')).toMatchObject({ name: 'Metformin 500 mg', times: [480, 1200] })
    expect(one('Iron 09:00 Mon Wed Fri')).toMatchObject({ name: 'Iron', days: bits(1, 3, 5) })
    expect(one('Ibuprofen every 8h from 07:00')).toMatchObject({ name: 'Ibuprofen', times: [420, 900, 1380] })
    expect(one('Aspirin 81 at 9 pm')).toMatchObject({ name: 'Aspirin 81', times: [1260] })
  })

  it('keeps a word that only looks like a day in the name', () => {
    expect(one('08:00 Sun cream')).toMatchObject({ name: 'Sun cream', days: EVERY_DAY })
    expect(one('Sun cream 08:00')).toMatchObject({ name: 'Sun cream', days: EVERY_DAY })
    expect(one('Sat 08:00 Sun cream')).toMatchObject({ name: 'Sun cream', days: bits(6) })
  })

  it('skips blank lines and comments, and counts lines as typed', () => {
    const { meds, problems } = parse('# morning\n\n08:00 A\n   \n// evening\n20:00 B\n')
    expect(problems).toEqual([])
    expect(meds.map((m) => [m.name, m.line])).toEqual([['A', 3], ['B', 6]])
  })

  it('says why it cannot read a line, and reads the others', () => {
    const { meds, problems } = parse('Vitamin D\n08:00\n25:00 Iron\n13pm Zinc\nevery other day 08:00 X\nevery 10 min Y\n08:00 Fine\nevery 8h from 20:00 until 08:00 Z')
    expect(meds.map((m) => m.name)).toEqual(['Fine'])
    expect(problems.map((p) => [p.line, p.why])).toEqual([
      [1, 'no time. Write the time first, like 08:00 Vitamin D'],
      [2, 'no name after the time'],
      [3, '"25:00" is not a time'],
      [4, '"13pm" is not a time'],
      [5, '"every" needs a number of hours, like every 8h'],
      [6, 'repeat every 30 minutes to 24 hours'],
      [8, '"until" is before "from"'],
    ])
    expect(problems[0].text).toBe('Vitamin D')
  })

  it('leaves amounts alone: a bare number is no time', () => {
    expect(one('08:00 Vitamin D 1000 IU')).toMatchObject({ name: 'Vitamin D 1000 IU', times: [480] })
    expect(parse('2 tablets Paracetamol').problems.length).toBe(1)
  })
})

describe('a day of doses', () => {
  const { meds } = parse('Mon Wed Fri 13:00 Iron\n08:00, 20:00 Metformin\n08:00 Vitamin D\nevery 8h from 07:00 Ibuprofen')

  it('lists the day\'s doses by time, then by line, keyed by time and name', () => {
    const saturday = dosesOn(meds, new Date(2026, 10, 28))
    expect(saturday.map((d) => d.key)).toEqual(['07:00 Ibuprofen', '08:00 Metformin', '08:00 Vitamin D', '15:00 Ibuprofen', '20:00 Metformin', '23:00 Ibuprofen'])
    const monday = dosesOn(meds, new Date(2026, 10, 30))
    expect(monday.map((d) => d.key)).toContain('13:00 Iron')
  })

  it('writes a time on a 24- or 12-hour clock', () => {
    expect(timeLabel(480, false)).toBe('08:00')
    expect(timeLabel(1200, true)).toBe('8:00 pm')
    expect(timeLabel(0, true)).toBe('12:00 am')
    expect(timeLabel(720, true)).toBe('12:00 pm')
  })

  it('puts a dose at its clock time on the day of a clock change', () => {
    // 29 March 2026 (Europe) and 8 March 2026 (US) are 23 hours long where
    // the clocks change; 25 October and 1 November 25 hours.
    for (const [y, m, d] of [[2026, 3, 29], [2026, 3, 8], [2026, 10, 25], [2026, 11, 1]]) {
      const day = new Date(y, m - 1, d)
      const timed = timedDoses(meds, day)
      const vitamin = timed.find((x) => x.name === 'Vitamin D')!
      expect(vitamin.moment).toBe(at(y, m, d, 8))
      expect(new Date(vitamin.moment).getHours()).toBe(8)
      expect(dayKey(new Date(vitamin.moment))).toBe(dayKey(day))
      // The next day is the next calendar day, never 24 hours on.
      expect(dayKey(plusDays(day, 1))).toBe(dayKey(new Date(y, m - 1, d + 1)))
      expect(new Date(momentOf(plusDays(day, 1), 480)).getHours()).toBe(8)
    }
  })

  it('names the day in the frame\'s zone, and steps by days across a clock change', () => {
    expect(dayKey(new Date(at(2026, 3, 29, 0, 30)))).toBe('2026-03-29')
    expect(dayKey(new Date(at(2026, 3, 29, 23, 59)))).toBe('2026-03-29')
    // From half past midnight the day after the change, six days back.
    const keys = stripDays(freshLog(0), { taken: 0, of: 0 }, at(2026, 3, 30, 0, 30)).map((c) => c.key)
    expect(keys).toEqual(['2026-03-24', '2026-03-25', '2026-03-26', '2026-03-27', '2026-03-28', '2026-03-29', '2026-03-30'])
    const autumn = stripDays(freshLog(0), { taken: 0, of: 0 }, at(2026, 10, 26, 23, 30)).map((c) => c.key)
    expect(autumn[0]).toBe('2026-10-20')
    expect(autumn[6]).toBe('2026-10-26')
  })
})

describe('where a dose stands', () => {
  const dose = timedDoses(parse('08:00 Vitamin D').meds, new Date(2026, 10, 28))[0]
  const log = { ...freshLog(SAT(6)) }

  it('is to come, due from its time (30 s early too), and missed after its reminders', () => {
    expect(statusOf(dose, SAT(7, 59), log, 10)).toBe('upcoming')
    expect(statusOf(dose, SAT(8) - 20 * 1000, log, 10)).toBe('due')
    expect(statusOf(dose, SAT(8, 39), log, 10)).toBe('due')
    expect(statusOf(dose, SAT(8, 40), log, 10)).toBe('missed')
    // With no reminder again, an hour.
    expect(statusOf(dose, SAT(8, 59), log, 0)).toBe('due')
    expect(statusOf(dose, SAT(9), log, 0)).toBe('missed')
  })

  it('is taken once marked, whenever that was', () => {
    const taken = { ...log, taken: { '08:00 Vitamin D': SAT(8, 12) } }
    expect(statusOf(dose, SAT(8, 13), taken, 10)).toBe('taken')
    expect(statusOf(dose, SAT(23), taken, 10)).toBe('taken')
  })

  it('is not counted when it was missed before the record began', () => {
    const late = freshLog(SAT(14))
    expect(statusOf(dose, SAT(14), late, 10)).toBe('untracked')
    // Due when the record began: counted.
    expect(statusOf(dose, SAT(8, 10), freshLog(SAT(8, 5)), 10)).toBe('due')
  })
})

describe('ringing', () => {
  const doses = timedDoses(parse('08:00 Vitamin D\n08:00 Metformin\n20:00 Metformin').meds, new Date(2026, 10, 28))
  const begun = freshLog(SAT(6))

  it('rings once at the time, and again every so often, three times more at most', () => {
    expect(ringsDue(SAT(8), SAT(7, 59), 10)).toBe(0)
    expect(ringsDue(SAT(8), SAT(8) - 30 * 1000, 10)).toBe(1)
    expect(ringsDue(SAT(8), SAT(8, 9), 10)).toBe(1)
    expect(ringsDue(SAT(8), SAT(8, 10), 10)).toBe(2)
    expect(ringsDue(SAT(8), SAT(8, 35), 10)).toBe(4)
    expect(ringsDue(SAT(8), SAT(9), 10)).toBe(4)
    expect(ringsDue(SAT(8), SAT(9), 0)).toBe(1)
  })

  it('rings for what is due and has not rung yet, never for what is missed or taken', () => {
    expect(toRing(doses, SAT(8), begun, 10)).toEqual({ '08:00 Vitamin D': 1, '08:00 Metformin': 1 })
    const rung = { ...begun, rang: { '08:00 Vitamin D': 1, '08:00 Metformin': 1 } }
    expect(toRing(doses, SAT(8, 5), rung, 10)).toEqual({})
    const oneTaken = { ...rung, taken: { '08:00 Metformin': SAT(8, 3) } }
    expect(toRing(doses, SAT(8, 10), oneTaken, 10)).toEqual({ '08:00 Vitamin D': 2 })
    // Missed by hours (the frame was off): nothing rings.
    expect(toRing(doses, SAT(14), begun, 10)).toEqual({})
  })

  it('wakes for the next reminder, the dose turning missed, the next dose, or midnight', () => {
    expect(nextChange(doses, SAT(7), begun, 10)).toBe(SAT(8))
    const rung = { ...begun, rang: { '08:00 Vitamin D': 1, '08:00 Metformin': 1 } }
    expect(nextChange(doses, SAT(8, 1), rung, 10)).toBe(SAT(8, 10))
    expect(nextChange(doses, SAT(8, 31), rung, 10)).toBe(SAT(8, 40))
    expect(nextChange(doses, SAT(8, 31), rung, 0)).toBe(SAT(9))
    expect(nextChange(doses, SAT(9), rung, 10)).toBe(SAT(20))
    // Nothing left today: the new day.
    expect(nextChange(doses, SAT(21), begun, 10)).toBe(at(2026, 11, 29))
    expect(secondsUntil(SAT(8), SAT(7), 3600)).toBe(3600)
    expect(secondsUntil(SAT(8), SAT(7, 50), 3600)).toBe(600)
    expect(secondsUntil(SAT(8), SAT(8) + 200, 3600)).toBe(1)
  })
})

describe('the day\'s record', () => {
  const { meds } = parse('08:00 Vitamin D\n08:00, 20:00 Metformin')

  it('reads what is kept, and starts a new record from anything else', () => {
    expect(readLog(null, SAT(9))).toEqual(freshLog(SAT(9)))
    expect(readLog('nonsense', SAT(9)).day).toBe('2026-11-28')
    expect(readLog({ day: 'yesterday' }, SAT(9)).since).toBe(SAT(9))
    const kept = { day: '2026-11-28', since: 5, taken: { a: 1 }, rang: { a: 2 }, days: [['2026-11-27', 1, 2], 'bad'] }
    expect(readLog(kept, SAT(9))).toEqual({ day: '2026-11-28', since: 5, taken: { a: 1 }, rang: { a: 2 }, days: [['2026-11-27', 1, 2]] })
    expect(readLog(JSON.stringify(kept), SAT(9)).taken).toEqual({ a: 1 })
  })

  it('starts each day empty and keeps how the day before went', () => {
    const friday = { day: '2026-11-27', since: 0, taken: { '08:00 Vitamin D': at(2026, 11, 27, 8, 5), '08:00 Metformin': at(2026, 11, 27, 8, 5) }, rang: { '20:00 Metformin': 4 }, days: [] }
    const rolled = rollDay(friday, meds, SAT(0, 1), 10)
    expect(rolled.day).toBe('2026-11-28')
    expect(rolled.taken).toEqual({})
    expect(rolled.rang).toEqual({})
    expect(rolled.days).toEqual([['2026-11-27', 2, 3]])
    // The same day: the same record.
    expect(rollDay(rolled, meds, SAT(23, 59), 10)).toBe(rolled)
  })

  it('keeps only the days the strip shows, and draws them oldest first with today last', () => {
    const days: Array<[string, number, number]> = []
    for (let d = 10; d <= 26; d++) days.push([`2026-11-${d}`, 3, 3])
    const rolled = rollDay({ day: '2026-11-27', since: 0, taken: {}, rang: {}, days }, meds, SAT(7), 10)
    expect(rolled.days.map((d) => d[0])).toEqual(['2026-11-22', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27'])
    expect(rolled.days[5]).toEqual(['2026-11-27', 0, 3])
    const cells = stripDays(rolled, { taken: 1, of: 3 }, SAT(9))
    expect(cells.map((c) => [c.key, c.taken, c.of])).toEqual([
      ['2026-11-22', 3, 3], ['2026-11-23', 3, 3], ['2026-11-24', 3, 3], ['2026-11-25', 3, 3],
      ['2026-11-26', 3, 3], ['2026-11-27', 0, 3], ['2026-11-28', 1, 3],
    ])
    expect(cells[6].today).toBe(true)
    expect(cells[6].weekday).toBe(6)
  })

  it('leaves out of the history the days the frame was off', () => {
    const rolled = rollDay({ day: '2026-11-20', since: 0, taken: {}, rang: {}, days: [] }, meds, SAT(9), 10)
    expect(rolled.days).toEqual([])
    const cells = stripDays(rolled, { taken: 0, of: 3 }, SAT(9))
    expect(cells.slice(0, 6).every((c) => c.of === -1)).toBe(true)
  })
})

describe('the scene', () => {
  const schedule = '08:00 Vitamin D\n20:00 Metformin'
  const kept = (extra = {}) => ({ day: '2026-11-28', since: SAT(0), taken: {}, rang: {}, days: [], ...extra })

  it('chimes once when a dose comes, and keeps that it rang', () => {
    const tone = mock.tone(() => true)
    const app = makeApp({ state: { schedule, log: kept() } })
    clock(SAT(8) - 10 * 1000, () => get(app, makeContext()))
    expect(tone).toHaveBeenCalledTimes(1)
    expect(app.state.log.rang).toEqual({ '08:00 Vitamin D': 1 })
    // A tap or the next render a minute later: no sound.
    clock(SAT(8, 1), () => get(app, makeContext()))
    expect(tone).toHaveBeenCalledTimes(1)
    // Ten minutes on, not taken: again.
    clock(SAT(8, 10), () => get(app, makeContext()))
    expect(tone).toHaveBeenCalledTimes(2)
    expect(app.state.log.rang).toEqual({ '08:00 Vitamin D': 2 })
  })

  it('wakes the frame for the dose, the reminder after it, and within the hour', () => {
    mock.tone(() => true)
    const app = makeApp({ state: { schedule, log: kept() } })
    clock(SAT(7, 50), () => get(app, makeContext()))
    expect(app.nextSleep).toBe(600)
    clock(SAT(8), () => get(app, makeContext()))
    expect(app.nextSleep).toBe(600)
    clock(SAT(9), () => get(app, makeContext()))
    expect(app.nextSleep).toBe(3600)
    // The scene's own interval caps it.
    const often = makeApp({ state: { schedule, log: kept(), refreshInterval: 300 } })
    clock(SAT(9), () => get(often, makeContext()))
    expect(often.nextSleep).toBe(300)
  })

  it('stays quiet with its sound off, for one missed by hours, and where tone does not exist', () => {
    const tone = mock.tone(() => true)
    const quiet = makeApp({ state: { schedule, sound: false, log: kept() } })
    clock(SAT(8), () => get(quiet, makeContext()))
    expect(quiet.state.log.rang).toEqual({ '08:00 Vitamin D': 1 })
    const late = makeApp({ state: { schedule, log: kept() } })
    clock(SAT(14), () => get(late, makeContext()))
    expect(late.state.log.rang).toEqual({})
    expect(tone).toHaveBeenCalledTimes(0)
    const real = frameos.tone
    try {
      ;(frameos as any).tone = undefined
      const old = makeApp({ state: { schedule, log: kept() } })
      clock(SAT(8), () => get(old, makeContext()))
      expect(old.state.log.rang).toEqual({ '08:00 Vitamin D': 1 })
    } finally {
      ;(frameos as any).tone = real
    }
  })

  it('marks what is due as taken with the frame\'s Action key, and no reminder follows', () => {
    const tone = mock.tone(() => true)
    const app = makeApp({ state: { schedule, log: kept() } })
    clock(SAT(8), () => get(app, makeContext()))
    const press = { event: 'button', payload: { label: 'REFRESH', role: 'primary', action: 'press' } }
    expect(clock(SAT(8, 3), () => onEvent(app, press))).toBe(true)
    expect(app.state.log.taken).toEqual({ '08:00 Vitamin D': SAT(8, 3) })
    clock(SAT(8, 10), () => get(app, makeContext()))
    expect(tone).toHaveBeenCalledTimes(1)
    // Nothing due: the key is the UI's.
    expect(clock(SAT(8, 11), () => onEvent(app, press))).toBe(false)
    expect(clock(SAT(8), () => onEvent(app, { event: 'button', payload: { role: 'next', action: 'press' } }))).toBe(false)
  })

  it('starts a new record on the first render, without counting what was missed before it', () => {
    mock.tone(() => true)
    const app = makeApp({ state: { schedule } })
    clock(SAT(14), () => get(app, makeContext()))
    expect(app.state.log).toMatchObject({ day: '2026-11-28', since: SAT(14), taken: {}, rang: {} })
    expect(statusOf(timedDoses(parse(schedule).meds, new Date(SAT(0)))[0], SAT(14), app.state.log, 10)).toBe('untracked')
  })

  it('rolls over at midnight in the frame\'s zone', () => {
    mock.tone(() => true)
    const app = makeApp({ state: { schedule, log: kept({ taken: { '08:00 Vitamin D': SAT(8, 2) } }) } })
    clock(at(2026, 11, 29, 0, 0) + 5 * 1000, () => get(app, makeContext()))
    expect(app.state.log.day).toBe('2026-11-29')
    expect(app.state.log.taken).toEqual({})
    expect(app.state.log.days).toEqual([['2026-11-28', 1, 2]])
  })

  it('brings a round panel back from its list when a dose rings, and Back closes the list', () => {
    mock.tone(() => true)
    const app = makeApp({ state: { schedule, log: kept() }, frame: { width: 466, height: 466, round: true } })
    frameos.remember('page', 'list')
    clock(SAT(7), () => get(app, makeContext({ round: true })))
    expect(frameos.recall('page')).toBe('list')
    expect(clock(SAT(7, 1), () => onEvent(app, { event: 'back', payload: {} }))).toBe(true)
    expect(frameos.recall('page')).toBe('now')
    expect(clock(SAT(7, 2), () => onEvent(app, { event: 'back', payload: {} }))).toBe(false)
    frameos.remember('page', 'list')
    clock(SAT(8), () => get(app, makeContext({ round: true })))
    expect(frameos.recall('page')).toBe('now')
  })

  it('draws on every panel without throwing', () => {
    mock.tone(() => true)
    for (const [width, height] of [[800, 480], [480, 800], [240, 320], [1200, 1600]]) {
      const app = makeApp({ state: { schedule, log: kept() }, frame: { width, height } })
      const image = clock(SAT(8), () => get(app, makeContext()))
      expect(typeof image).toBe('object')
    }
    const round = makeApp({ state: { schedule: '', log: kept() }, frame: { width: 466, height: 466, round: true } })
    expect(typeof clock(SAT(8), () => get(round, makeContext({ round: true })))).toBe('object')
  })
})
