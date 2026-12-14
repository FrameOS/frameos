import { get } from './app'

const config = {
  baseFontSize: 24,
  titleFontSize: 48,
  textColor: '#445566',
  timeColor: '#778899',
  titleColor: '#112233',
  startWithToday: false,
}

function agenda(events: unknown, extra: Record<string, unknown> = {}, timeZone = 'UTC') {
  return get(makeApp({ config: { ...config, ...extra, events }, frame: { timeZone } })) as string
}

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

describe('eventsToAgenda', () => {
  it('formats and sorts events across days', () => {
    const output = agenda([
      { summary: 'Holiday', startTime: '2024-12-25', endTime: '2024-12-25' },
      { summary: 'Breakfast', startTime: '2024-12-24T08:00:00', endTime: '2024-12-24T09:00:00' },
    ])
    expect(output).toBe(
      '\n^(48,#112233)Tuesday, December 24\n^(24,#445566)\n' +
        '^(24,#778899)08:00 - 09:00  ^(24,#445566)Breakfast\n' +
        '\n^(48,#112233)Wednesday, December 25\n^(24,#445566)\n' +
        '^(24,#778899)All day  ^(24,#445566)Holiday\n',
    )
  })

  it('shows until text for multi-day events', () => {
    const output = agenda([{ summary: 'Conference', startTime: '2024-12-25', endTime: '2024-12-27' }])
    expect(output).toContain('^(48,#112233)Wednesday, December 25')
    expect(output).toContain('^(24,#778899)Until Friday, December 27  ^(24,#445566)Conference')
  })

  it('shows an ongoing multi-day event under today when starting with today', () => {
    const output = onDay('2024-12-26', () =>
      agenda([{ summary: 'Retreat', startTime: '2024-12-23', endTime: '2024-12-27' }], { startWithToday: true }),
    )
    expect(output).not.toContain('No events today')
    expect(output.split('^(48,#112233)Thursday, December 26').length).toBe(2)
    expect(output).toContain('^(24,#778899)Until Friday, December 27  ^(24,#445566)Retreat')
  })

  it('says when today has nothing before the days that do', () => {
    const output = onDay('2024-12-26', () =>
      agenda([{ summary: 'Dinner', startTime: '2024-12-28T19:00:00', endTime: '2024-12-28T21:00:00' }], {
        startWithToday: true,
      }),
    )
    expect(output).toBe(
      '^(48,#112233)Thursday, December 26\n^(24,#445566)\nNo events today\n' +
        '\n^(48,#112233)Saturday, December 28\n^(24,#445566)\n' +
        '^(24,#778899)19:00 - 21:00  ^(24,#445566)Dinner\n',
    )
  })

  it('titles today over "No events found" without events', () => {
    for (const events of [[], null, undefined, 'nope']) {
      expect(onDay('2024-12-26', () => agenda(events))).toBe(
        '^(48,#112233)Thursday, December 26\n^(24,#445566)\nNo events found\n',
      )
    }
  })

  it('writes a font size without trailing zeros', () => {
    const output = agenda([{ summary: 'A', startTime: '2024-12-25', endTime: '2024-12-25' }], {
      baseFontSize: 24.5,
      titleFontSize: 0.1 + 0.2,
    })
    expect(output).toContain('^(0.3,#112233)Wednesday, December 25')
    expect(output).toContain('^(24.5,#778899)All day')
  })

  it('fits its sizes to the box it is drawn in, in the text node\'s pixels', () => {
    const drawn = (box: Record<string, number>, extra: Record<string, unknown> = {}, frame: Record<string, unknown> = {}) =>
      onDay('2024-12-25', () =>
        get(makeApp({ config: { ...config, ...extra, events: [] }, frame }), makeContext(box)) as string,
      )
    // Half an 800x480 frame: as asked.
    expect(drawn({ imageWidth: 400, imageHeight: 480 })).toBe(
      '^(48,#112233)Wednesday,\nDecember 25\n^(24,#445566)\nNo events found\n',
    )
    // A 240 px column: 0.6 of them, the title in two lines at its comma.
    expect(drawn({ imageWidth: 240, imageHeight: 480 })).toBe(
      '^(29,#112233)Wednesday,\nDecember 25\n^(14,#445566)\nNo events found\n',
    )
    // A wide one keeps it on one line.
    expect(drawn({ imageWidth: 800, imageHeight: 480 })).toContain('^(48,#112233)Wednesday, December 25\n')
    // At render scale 2 the text node's pixels are half the panel's.
    expect(drawn({ imageWidth: 800, imageHeight: 960 }, {}, { scale: 2 })).toContain('^(48,#112233)')
    // A title too big for its column keeps "Wednesday," on one line.
    expect(drawn({ imageWidth: 400, imageHeight: 480 }, { titleFontSize: 96 })).toContain('^(63,#112233)')
  })

  it('follows the circle in half of a round panel', () => {
    const events = [
      { summary: 'Breakfast', startTime: '2024-12-24T08:00:00', endTime: '2024-12-24T09:00:00' },
      { summary: 'Lunch with Sam at the market', startTime: '2024-12-24T12:30:00', endTime: '2024-12-24T13:30:00' },
      ...Array.from({ length: 30 }, (_, i) => ({ summary: `Later ${i}`, startTime: '2024-12-26T10:00:00', endTime: '2024-12-26T11:00:00' })),
    ]
    const frame = { timeZone: 'UTC', round: true, width: 466, height: 466 }
    const half = get(makeApp({ config: { ...config, events }, frame }), makeContext({ imageWidth: 233, imageHeight: 466 })) as string
    const lines = half.split('\n').slice(0, -1)
    // An event's time on a line of its own where its title does not fit
    // beside it, and a title broken at its words, never inside one.
    expect(lines).toContain('^(14,#778899)12:30 - 13:30')
    expect(half).not.toContain('Lunch with Sam at the market\n')
    // Every line as long as the circle is wide where it sits, none past it.
    let y = 0
    const heights = lines.map((line) => {
      const size = Number((/\^\((\d+(?:\.\d+)?),/.exec(line) || [])[1] || 14) * 1.17
      y += size
      return [y - size, y, line.replace(/\^\([^)]*\)/g, '')] as [number, number, string]
    })
    const top = (466 - y) / 2
    for (const [y0, y1, text] of heights) {
      const dy = Math.max(Math.abs(top + y0 - 233), Math.abs(top + y1 - 233))
      expect(text.length * 14 * 0.56).toBeLessThanOrEqual(Math.sqrt(229 * 229 - dy * dy))
    }
    // What does not fit in the circle is left out, never drawn past it.
    expect(y).toBeLessThan(466 * 0.9)
    expect(half).not.toContain('Later 29')
    // The same frame's whole canvas, or a square one's half: as before.
    expect(get(makeApp({ config: { ...config, events }, frame: { timeZone: 'UTC' } }), makeContext({ imageWidth: 233, imageHeight: 466 }))).toContain(
      '08:00 - 09:00  ^(14,#445566)Breakfast\n',
    )
  })

  it('fails the node on a date it cannot read', () => {
    expect(() => agenda([{ summary: 'A', startTime: 'soon', endTime: 'later' }])).toThrow('Invalid date: soon')
  })
})
