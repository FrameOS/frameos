import { agenda, halfDisc } from './app'

// A line as it reads: a time in brackets, a blank line as ''.
const said = (lines: any[]) =>
  lines.map((line) => line.parts.map((part: any) => (part.time ? `[${part.words.join(' ')}]` : part.words.join(' '))).join(' '))

// The clock at noon UTC on `day` for the length of `run`.
function onDay<T>(day: string, run: () => T): T {
  const real = Date.now
  Date.now = () => Date.parse(`${day}T12:00:00Z`)
  try {
    return run()
  } finally {
    Date.now = real
  }
}

const lines = (day: string, events: any[]) => onDay(day, () => agenda(events, 'UTC', 48, 24))

describe('Split agenda', () => {
  it('titles today, then each day that has events, in order', () => {
    const made = lines('2024-12-24', [
      { summary: 'Holiday', startTime: '2024-12-25', endTime: '2024-12-25' },
      { summary: 'Breakfast', startTime: '2024-12-24T08:00:00', endTime: '2024-12-24T09:00:00' },
    ])
    expect(said(made)).toEqual([
      'Tuesday, December 24',
      '',
      '[08:00 - 09:00] Breakfast',
      '',
      'Wednesday, December 25',
      '',
      '[All day] Holiday',
    ])
    // A day's title in the title's size, the rest in the text's.
    expect(made.map((line) => line.size)).toEqual([48, 24, 24, 24, 48, 24, 24])
    // A title breaks at its comma, a time never.
    expect(made[0].parts[0].words).toEqual(['Tuesday,', 'December 24'])
    expect(made[2].parts[0].words).toEqual(['08:00 - 09:00'])
  })

  it('says until when for an event of several days', () => {
    const made = lines('2024-12-20', [{ summary: 'Conference', startTime: '2024-12-25', endTime: '2024-12-27' }])
    expect(said(made)).toContain('Wednesday, December 25')
    expect(said(made)).toContain('[Until Friday, December 27] Conference')
  })

  it('shows an event that is on today under today', () => {
    const made = said(lines('2024-12-26', [{ summary: 'Retreat', startTime: '2024-12-23', endTime: '2024-12-27' }]))
    expect(made).not.toContain('No events today')
    expect(made.filter((line) => line === 'Thursday, December 26')).toHaveLength(1)
    expect(made).toContain('[Until Friday, December 27] Retreat')
  })

  it('says when today has nothing before the days that do', () => {
    const made = lines('2024-12-26', [{ summary: 'Dinner', startTime: '2024-12-28T19:00:00', endTime: '2024-12-28T21:00:00' }])
    expect(said(made)).toEqual([
      'Thursday, December 26',
      '',
      'No events today',
      '',
      'Saturday, December 28',
      '',
      '[19:00 - 21:00] Dinner',
    ])
  })

  it('titles today over "No events found" without events', () => {
    expect(said(lines('2024-12-26', []))).toEqual(['Thursday, December 26', '', 'No events found'])
  })

  it('follows the circle in half of a round panel', () => {
    const events = [
      { summary: 'Breakfast', startTime: '2024-12-24T08:00:00', endTime: '2024-12-24T09:00:00' },
      { summary: 'Lunch with Sam at the market', startTime: '2024-12-24T12:30:00', endTime: '2024-12-24T13:30:00' },
      ...Array.from({ length: 30 }, (_, i) => ({ summary: `Later ${i}`, startTime: '2024-12-26T10:00:00', endTime: '2024-12-26T11:00:00' })),
    ]
    // The left half of a 466 px circle, in the sizes it gets there.
    const rows = halfDisc(233, 466, onDay('2024-12-24', () => agenda(events, 'UTC', 26, 14)))
    const read = said(rows)
    // An event's time on a line of its own where its title does not fit
    // beside it, and a title broken at its words, never inside one.
    expect(read).toContain('[12:30 - 13:30]')
    expect(read).not.toContain('[12:30 - 13:30] Lunch with Sam at the market')
    // Every line as long as the circle is wide where it sits, none past it.
    let y = 0
    const placed = rows.map((row, i) => {
      const high = row.size * 1.17
      y += high
      return [y - high, y, read[i].replace(/[[\]]/g, ''), row.size] as [number, number, string, number]
    })
    const top = (466 - y) / 2
    for (const [y0, y1, text, size] of placed) {
      const dy = Math.max(Math.abs(top + y0 - 233), Math.abs(top + y1 - 233))
      expect(text.length * size * 0.56).toBeLessThanOrEqual(Math.sqrt(229 * 229 - dy * dy))
    }
    // What does not fit in the circle is left out, never drawn past it.
    expect(y).toBeLessThan(466 * 0.9)
    expect(read.join('\n')).not.toContain('Later 29')
  })

  it('fails on a date it cannot read', () => {
    expect(() => lines('2024-12-24', [{ summary: 'A', startTime: 'soon', endTime: 'later' }])).toThrow('Invalid date: soon')
  })
})
