// Events to Agenda: calendar events (as the iCal JSON app gives them) as an
// agenda in basic-caret text, a day title over each day's events.
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September',
  'October', 'November', 'December']

const str = (value) => (typeof value === 'string' ? value : '')

// A font size as caret text writes it: 24, 24.5, never 24.000000.
const size = (value) => String(Number((Number(value) || 0).toFixed(6)))

// "Tuesday, December 24" for "2024-12-24": the date as written, in no zone.
function dayTitle(day) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(day)
  if (!match) throw new Error(`Invalid date: ${day}`)
  const [year, month, date] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const weekday = new Date(Date.UTC(year, month - 1, date)).getUTCDay()
  return `${WEEKDAYS[weekday]}, ${MONTHS[month - 1]} ${date}`
}

// Today as YYYY-MM-DD in `zone`. JavaScript's clock is in the frame's zone,
// as the Nim runtime's is, and knows no other, so a calendar in a third zone
// gets the frame's day: the two differ only between their midnights.
function today(zone) {
  const now = new Date(Date.now())
  const utc = zone === 'UTC' || zone === 'Etc/UTC' || zone === 'GMT'
  const parts = utc
    ? [now.getUTCFullYear(), now.getUTCMonth() + 1, now.getUTCDate()]
    : [now.getFullYear(), now.getMonth() + 1, now.getDate()]
  return parts.map((part, i) => String(part).padStart(i === 0 ? 4 : 2, '0')).join('-')
}

// The font sizes are for a box 400 px wide and 480 high, half an 800x480
// frame: the box the text is drawn in (a split's cell) gets the same share of
// them, in the text node's pixels (the panel's over the render scale), and a
// day title's longest word ("Wednesday,") always fits its width, so no word
// breaks in two on a narrow panel. A title too long for one line breaks after
// its weekday ("Friday,", "November 27"), not before the date's number.
// Without a box the sizes are as asked.
// The setup hint's size: about a thirteenth of the box it is drawn in, 14 to
// 80 px.
function hintSize(app, context) {
  const scale = Number(app.frame?.scale) > 0 ? Number(app.frame.scale) : 1
  const w = Number(context?.imageWidth) / scale
  const h = Number(context?.imageHeight) / scale
  if (!(w > 0 && h > 0)) return Number(app.config.titleFontSize) || 28
  return Math.round(Math.max(14, Math.min(80, Math.min(w, h * 1.2) / 13)))
}

function fitted(app, context) {
  const c = app.config
  const scale = Number(app.frame?.scale) > 0 ? Number(app.frame.scale) : 1
  const w = Number(context?.imageWidth) / scale
  const h = Number(context?.imageHeight) / scale
  if (!(w > 0 && h > 0)) return { titleSize: c.titleFontSize, baseSize: c.baseFontSize, oneLine: () => true }
  const share = Math.min(w / 400, h / 480)
  const widest = (w - 20) / (10 * 0.6)
  const titleSize = Math.round(Math.max(12, Math.min(c.titleFontSize * share, widest)))
  return {
    titleSize,
    baseSize: Math.round(Math.max(10, c.baseFontSize * share)),
    oneLine: (text) => text.length * titleSize * 0.58 <= w - 20,
  }
}

// A round panel split down the middle (the scene's split on round glass):
// the agenda is the left half of the circle, every line set against the
// split (the text node's 'right', its 10 px padding) and as long as the
// circle is wide where the line sits, so the lines follow the glass: short at
// the top and the bottom, long in the middle, the block in the middle (the
// text node's 'middle'). What would go past the circle is left out, the
// last events first. A line is { size, segs: [[tag, words]] }: a title
// breaks at its comma, an event at its words, never inside "08:00 - 09:00".
const HALF_PAD = 10
const LETTER = 0.56 // a letter's width as a share of its size, with room to spare

function halfDisc(app, context) {
  if (app.frame?.round !== true) return null
  const scale = Number(app.frame?.scale) > 0 ? Number(app.frame.scale) : 1
  const w = Number(context?.imageWidth) / scale
  const h = Number(context?.imageHeight) / scale
  const side = Math.min(Number(app.frame.width) || 0, Number(app.frame.height) || 0)
  if (!(w > 0 && h > 0) || h < side - 2 || w > h * 0.6) return null
  const r = h / 2 - 4
  const roomAt = (y0, y1) => {
    const dy = Math.max(Math.abs(y0 - h / 2), Math.abs(y1 - h / 2))
    return Math.min(w - 2 * HALF_PAD, Math.sqrt(Math.max(0, r * r - dy * dy)) - HALF_PAD - 6)
  }
  const wide = (text, px) => text.length * px * LETTER
  // The lines from `top` down, each logical line broken into as many as the
  // circle's width there takes.
  const flow = (lines, top) => {
    const out = []
    let y = top
    for (const line of lines) {
      const lh = line.size * 1.17
      // Each word with its tag, and whether a part (an event's title after
      // its time) starts with it: a part that does not fit whole after what
      // is on the line starts a line of its own.
      const words = []
      for (const [tag, list] of line.segs) list.forEach((word, i) => words.push([tag, word, i === 0 ? list.join(' ') : '']))
      if (!words.length) {
        out.push({ tag: line.blank, words: [] })
        y += lh
        continue
      }
      let current = []
      let used = 0
      for (const [tag, word, part] of words) {
        const add = wide((current.length ? ' ' : '') + (part || word), line.size)
        if (current.length && used + add > roomAt(y, y + lh)) {
          out.push({ words: current })
          y += lh
          current = []
          used = 0
        }
        current.push([tag, word])
        used += wide((current.length > 1 ? ' ' : '') + word, line.size)
      }
      out.push({ words: current })
      y += lh
    }
    return { out, height: y - top }
  }
  const settle = (lines) => {
    let laid = flow(lines, 0)
    for (let k = 0; k < 4; k++) laid = flow(lines, (h - laid.height) / 2)
    return laid
  }
  return {
    titleSize: (size) => Math.round(Math.max(12, Math.min(size, (r * 0.7) / (11 * LETTER)))),
    render(lines) {
      let shown = lines
      let laid = settle(shown)
      // Leave out the last events (and a day title left with none) until the
      // block fits the circle's height.
      while (laid.height > 2 * r * 0.88 && shown.some((line) => line.event)) {
        let cut = shown.length - 1
        while (cut > 0 && !shown[cut].event) cut--
        shown = shown.slice(0, cut)
        while (shown.length && (shown[shown.length - 1].title || !shown[shown.length - 1].segs.length)) shown = shown.slice(0, -1)
        laid = settle(shown)
      }
      return laid.out
        .map((row) => {
          if (!row.words.length) return `${row.tag}\n`
          let text = ''
          let last = ''
          row.words.forEach(([tag, word], i) => {
            text += (tag !== last ? tag : '') + (i ? ' ' : '') + word
            last = tag
          })
          return text + '\n'
        })
        .join('')
    },
  }
}

export function get(app, context) {
  const c = app.config
  const half = halfDisc(app, context)
  const fit = fitted(app, context)
  const { baseSize, oneLine } = fit
  const titleSize = half ? half.titleSize(fit.titleSize) : fit.titleSize
  const title = `^(${size(titleSize)},${c.titleColor})`
  const normal = `^(${size(baseSize)},${c.textColor})`
  const time = `^(${size(baseSize)},${c.timeColor})`
  const events = c.events
  const noEvents = !Array.isArray(events) || events.length === 0
  // The first event that names its zone, else the frame's.
  const zone = (noEvents ? '' : str(events.find((event) => str(event?.timezone))?.timezone)) ||
    app.frame.timeZone || 'UTC'

  // The agenda as caret text, and as lines for a half of a round panel.
  let result = ''
  const lines = []
  const words = (text) => text.split(' ').filter((word) => word)
  const blank = () => {
    result += '\n'
    lines.push({ size: baseSize, segs: [], blank: normal })
  }
  const h1 = (text) => {
    result += `${title}${oneLine(text) ? text : text.replace(', ', ',\n')}\n${normal}\n`
    lines.push({ size: titleSize, segs: [[title, text.split(', ').map((part, i, all) => (i < all.length - 1 ? part + ',' : part))]], title: true })
    lines.push({ size: baseSize, segs: [], blank: normal })
  }
  const plain = (text) => {
    result += `${text}\n`
    lines.push({ size: baseSize, segs: [[normal, words(text)]] })
  }
  const entry = (when, whenWords, summary) => {
    result += `${time}${when}  ${normal}${summary}\n`
    lines.push({ size: baseSize, segs: [[time, whenWords], [normal, words(summary)]], event: true })
  }
  const done = () => (half ? half.render(lines) : result)

  let currentDay = ''
  // Nothing to show because nothing is set up (the scene passes the hint
  // while its URL is empty): the hint alone, larger, instead of a day that
  // says "No events found".
  const hint = str(c.setupHint).trim()
  if (noEvents && hint) {
    const hinted = `^(${size(hintSize(app, context))},${c.textColor})`
    return half ? half.render([{ size: hintSize(app, context), segs: [[hinted, words(hint)]] }]) : `${hinted}${hint}\n`
  }
  if (c.startWithToday || noEvents) {
    currentDay = today(zone)
    h1(dayTitle(currentDay))
  }
  if (noEvents) {
    plain('No events found')
    return done()
  }

  const sorted = [...events].sort((a, b) => {
    const x = str(a?.startTime)
    const y = str(b?.startTime)
    return x < y ? -1 : x > y ? 1 : 0
  })
  let hasAny = false
  for (const event of sorted) {
    const summary = str(event?.summary)
    const startDay = str(event?.startTime)
    const endDay = str(event?.endTime)
    const withTime = startDay.includes('T')
    const startDate = startDay.split('T')[0]
    const endDate = endDay.split('T')[0]
    let displayDay = startDate
    // A day that is on now shows under today.
    if (c.startWithToday && currentDay && startDate <= currentDay && currentDay <= endDate) displayDay = currentDay

    if (displayDay !== currentDay) {
      if (!hasAny && c.startWithToday) plain('No events today')
      blank()
      h1(dayTitle(displayDay))
      currentDay = displayDay
    }
    hasAny = true

    if (withTime) {
      const startTime = startDay.split('T')[1].slice(0, 5)
      const endTime = endDay.includes('T') ? endDay.split('T')[1].slice(0, 5) : ''
      entry(`${startTime} - ${endTime}`, [`${startTime} - ${endTime}`], summary)
    } else if (startDay === currentDay && endDay === currentDay) {
      entry('All day', ['All day'], summary)
    } else {
      const until = dayTitle(endDay)
      entry(`Until ${until}`, ['Until', ...until.split(', ').map((part, i, all) => (i < all.length - 1 ? part + ',' : part))], summary)
    }
  }
  return done()
}
