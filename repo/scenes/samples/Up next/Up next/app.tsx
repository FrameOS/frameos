// The next thing on the calendar, made to be read across a room: a big card
// with what it is, when (or how far along it is, if it has started) and
// where, and beside it the rest of today and the start of tomorrow. Close to
// an event it draws every minute, so "in 5 min" stays true.
import { readEvents, eventsOn, addDays, startOfDay, timeText, untilText, colorFor, WEEKDAYS, MONTHS } from './events'

type Look = { back: string; backTo: string; cardFrom: string; cardTo: string; cardInk: string; cardSoft: string; ink: string; soft: string; line: string; dots: string[]; track?: string }

const LOOKS: Record<string, Look> = {
  dusk: { back: '#1d2433', backTo: '#2b2140', cardFrom: '#ff8a65', cardTo: '#f0577a', cardInk: '#ffffff', cardSoft: '#ffe3dc', ink: '#f2f3f7', soft: '#9aa3b8', line: '#343c50', dots: ['#ff8a65', '#7fd1c7', '#ffd166', '#a79bff', '#f0577a'] },
  daylight: { back: '#eef3f9', backTo: '#f8fafc', cardFrom: '#2f6fed', cardTo: '#4f46e5', cardInk: '#ffffff', cardSoft: '#dbe6ff', ink: '#101827', soft: '#64748b', line: '#dbe3ee', dots: ['#2f6fed', '#0ea5a4', '#f59e0b', '#e11d48', '#7c3aed'] },
  sorbet: { back: '#fff1e8', backTo: '#ffe4ec', cardFrom: '#47c7a3', cardTo: '#2fa4b8', cardInk: '#ffffff', cardSoft: '#dcfff3', ink: '#3a2430', soft: '#9b7480', line: '#f5d3d8', dots: ['#47c7a3', '#ff8fa3', '#ffb347', '#8f8cff', '#2fa4b8'] },
}

// A panel with no color (1-bit, or e-paper's greys) dithers a gradient and a
// pale grey to dots: black on white there, the card solid black. On color
// e-paper only its inks are solid, so the card is one ink and the words are
// black or white (a blend of inks is confetti).
const HIGH: Look = { back: '#ffffff', backTo: '#ffffff', cardFrom: '#000000', cardTo: '#000000', cardInk: '#ffffff', cardSoft: '#ffffff', ink: '#000000', soft: '#000000', line: '#000000', dots: ['#000000'], track: '#ffffff' }
const INK_CARDS: Record<string, string> = { dusk: '#800000', daylight: '#0000ff', sorbet: '#008000' }
const inksLook = (theme: string): Look => {
  const card = INK_CARDS[theme] || INK_CARDS.dusk
  return { ...HIGH, cardFrom: card, cardTo: card, dots: ['#800000', '#0000ff', '#008000', '#000000'] }
}

function lookOf(app: FrameOSApp): Look {
  const mode = app.state.contrast || 'auto'
  if (mode === 'high' || (mode === 'auto' && app.frame.color === false)) return HIGH
  if (mode === 'auto' && app.frame.paper === true) return inksLook(app.config.theme)
  return LOOKS[app.config.theme] || LOOKS.dusk
}

const Clock = ({ className }) => (
  <svg viewBox="0 0 24 24" className={className}>
    <path fill="currentColor" d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 2a8 8 0 1 1 0 16 8 8 0 0 1 0-16zm-1 3v6l5 3 .9-1.5-3.9-2.3V7z" />
  </svg>
)
const Pin = ({ className }) => (
  <svg viewBox="0 0 24 24" className={className}>
    <path fill="currentColor" d="M12 2a7 7 0 0 0-7 7c0 5 7 13 7 13s7-8 7-13a7 7 0 0 0-7-7zm0 9.5a2.5 2.5 0 1 1 0-5 2.5 2.5 0 0 1 0 5z" />
  </svg>
)

export function get(app: FrameOSApp, context: FrameOSContext) {
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const look = lookOf(app)
  const twelve = app.config.clock === '12h'
  const sample = app.state.sampleEvents === true || app.state.sampleEvents === 'true'
  const now = new Date()
  const today = startOfDay(now)
  const tomorrow = addDays(today, 1)
  const events = readEvents(app.config.events).filter((e) => e.end > now)
  const timed = events.filter((e) => !e.allDay)

  // The one that is on now, else the next to start.
  const current = timed.find((e) => e.start <= now && e.end > now)
  const next = current || timed.find((e) => e.start > now)
  const laterToday = eventsOn(events, today).filter((e) => e !== next && (e.allDay || e.start > now))
  const onTomorrow = eventsOn(events, tomorrow).filter((e) => e !== next)
  if (next && next.start.getTime() - now.getTime() < 2 * 3600000) frameos.setNextSleep(Math.max(5, 60 - now.getSeconds()))

  const portrait = H > W * 1.1
  // A square panel stacks the card over the list as a portrait one does (side
  // by side, both were too narrow for their words). One not much wider than
  // tall (a 2.8" screen, the 13.3" turned) gives the list half the row.
  const stacked = portrait || W < H * 1.15
  const squarish = !stacked && W < H * 1.5
  const u = Math.min(W, H) / 100
  const pad = Math.round(u * 5)
  // Clear of the glass's rounded corners (context.cornerRadius,
  // docs/scene-guide.md "Rounded corners"): the clock and the date sit in
  // from their corners (a row's ends padded more would cut the date short),
  // and the list stops short of the bottom ones.
  const cr = context.cornerRadius || 0
  const edge = Math.max(pad, Math.ceil(cr * 0.35))
  // No word under 11 px: a watch's 240 px would make them 8.
  const small = Math.max(11, Math.round(u * 3.3))
  const mid = Math.max(13, Math.round(u * 4.4))
  const big = Math.max(mid + 8, Math.round(Math.min(W * (portrait ? 0.11 : stacked ? 0.09 : 0.072), H * 0.13)))
  const narrow = W < 400

  // The label in two parts that wrap at the dot, never inside one.
  let label = ['NOTHING COMING UP']
  let when = ''
  let progress = -1
  if (next) {
    if (current) {
      label = ['NOW ·', `ENDS ${untilText(now, next.end).toUpperCase()}`]
      progress = (now.getTime() - next.start.getTime()) / Math.max(1, next.end.getTime() - next.start.getTime())
    } else {
      const sameDay = startOfDay(next.start).getTime() === today.getTime()
      label = ['UP NEXT ·', untilText(now, next.start).toUpperCase()]
      when = sameDay ? '' : `${WEEKDAYS[next.start.getDay()]} ${next.start.getDate()} ${MONTHS[next.start.getMonth()]}`
    }
  }

  // The card is as tall as its words where they need it: a portrait panel's
  // is 46 % or more, a square one's no more than its words (a share of the
  // height put a long title on top of the time). Its title takes two lines,
  // three where the card has the room, and smaller type before an ellipsis.
  const headH = Math.round(u * 7) + Math.round(u * 3)
  const cardPad = Math.round(u * 4.5)
  const area = H - edge * 2 - headH
  const cardW = (W - pad * 2) * (stacked ? 1 : squarish ? 0.5 : 0.62) - (stacked ? 0 : pad) - cardPad * 2
  const titleText = next ? next.title : 'A free day'
  // When: another day's date and the hours on one line where they fit, the
  // date short ("Sat 28 Nov") before the line is cut, else the date over the
  // hours: the hours are never lost.
  const range = next ? `${timeText(next.start, twelve)} – ${timeText(next.end, twelve)}` : ''
  const whenW = Math.max(10, Math.floor(cardW - mid - Math.round(u * 1.6)))
  const oneLine = (text: string) =>
    typeof frameos.measureText === 'function'
      ? frameos.measureText([text], { className: `text-[${mid}px] leading-[1.2]`, width: whenW })[0] < mid * 1.2 * 1.5
      : text.length * mid * 0.55 <= whenW
  const shortWhen = next ? `${WEEKDAYS[next.start.getDay()].substring(0, 3)} ${next.start.getDate()} ${MONTHS[next.start.getMonth()].substring(0, 3)}` : ''
  const whenLines = !next ? [] : !when ? [range]
    : oneLine(`${when} · ${range}`) ? [`${when} · ${range}`]
    : oneLine(`${shortWhen} · ${range}`) ? [`${shortWhen} · ${range}`]
    : [oneLine(when) ? when : shortWhen, range]
  const words = small * 1.45 + mid * 1.45 * ((next ? (next.location ? 1 : 0) : 0) + whenLines.length) + (progress >= 0 ? Math.round(u * 3.6) : 0) +
    (stacked && !portrait ? Math.round(u * 2) * 3 : 0)
  const titleRoom = (stacked ? area * 0.6 : area) - cardPad * 2 - words
  const linesAt = (size: number) => Math.ceil((titleText.length * size * 0.52) / Math.max(1, cardW))
  const mostAt = (size: number) => Math.max(2, Math.min(3, Math.floor(titleRoom / (size * 1.25))))
  let huge = big
  while (linesAt(huge) > mostAt(huge) && huge > Math.max(mid + 8, big * 0.7)) huge = Math.round(huge * 0.9)
  const titleMost = mostAt(huge)
  const cardH = cardPad * 2 + words + huge * 1.25 * Math.min(titleMost, linesAt(huge))
  const listH = portrait ? area - Math.max(area * 0.46, cardH) - pad : stacked ? area - cardH - pad : area

  // As many rows as the list has room for: a title wraps to two lines where
  // the column is too narrow for it, and a row cut in half reads as nothing.
  // A heading shows over rows, or over its "Nothing" line; none over nothing.
  const listW = (W - pad * 2) * (stacked ? 1 : squarish ? 0.5 : 0.38)
  const titleW = listW - Math.round(small * 0.8) - Math.round(u * 2) - Math.round(small * (twelve ? 4.2 : 3.4))
  const rowH = (e: any) => (e.title.length * mid * 0.52 > titleW ? 2 : 1) * mid * 1.25 + Math.round(u * 1.1) * 2 + 1
  const headingH = small * 1.45
  const nothingH = mid * 1.45 + Math.round(u) * 2
  let room = listH
  const fit = (list: any[], most: number, heading: number) => {
    const shown = []
    for (const e of list.slice(0, most)) {
      const h = rowH(e) + (shown.length ? 0 : heading)
      if (h > room) break
      room -= h
      shown.push(e)
    }
    if (!list.length && room >= heading + nothingH) room -= heading + nothingH
    else if (!list.length) return null
    return shown
  }
  const laterShown = fit(laterToday, 4, headingH)
  const showLater = laterShown !== null && (laterShown.length > 0 || laterToday.length === 0)
  const tomorrowShown = laterShown === null || laterShown.length === laterToday.length ? fit(onTomorrow, 3, headingH + (showLater ? Math.round(u * 3) : 0)) : []
  const showTomorrow = tomorrowShown !== null && (tomorrowShown.length > 0 || onTomorrow.length === 0)
  const clip = (text: string, most: number) => (text.length > most ? text.substring(0, Math.max(1, most - 1)) + '…' : text)

  const row = (e: any) => (
    <div className={`flex items-center py-[${Math.round(u * 1.1)}px] border-b border-[${look.line}]`}>
      <div className={`w-[${Math.round(small * 0.8)}px] h-[${Math.round(small * 0.8)}px] rounded-full bg-[${colorFor(e.title, look.dots)}] mr-[${Math.round(u * 2)}px]`} />
      <div className={`text-[${small}px] text-[${look.soft}] w-[${Math.round(small * (twelve ? 4.2 : 3.4))}px]`}>{e.allDay ? 'All day' : timeText(e.start, twelve)}</div>
      <div className={`text-[${mid}px] leading-tight text-[${look.ink}] flex-1 min-w-0 line-clamp-2`}>{e.title}</div>
    </div>
  )

  const card = (
    <div className={`flex flex-col justify-between rounded-[${Math.round(u * 4)}px] bg-gradient-to-br from-[${look.cardFrom}] to-[${look.cardTo}] p-[${cardPad}px] ${portrait ? `flex-none min-h-[${Math.round(area * 0.46)}px]` : stacked ? `flex-none gap-[${Math.round(u * 2)}px]` : 'flex-1'} min-w-0`}>
      <div className={`flex flex-wrap gap-x-[${Math.round(small * 0.3)}px] font-semibold text-[${small}px] text-[${look.cardSoft}]`}>
        {label.map((part) => <span className="whitespace-nowrap">{part}</span>)}
      </div>
      <div className={`font-semibold text-[${huge}px] leading-tight text-[${look.cardInk}] line-clamp-${titleMost}`}>{titleText}</div>
      <div className="flex flex-col">
        {whenLines.map((line, i) => (
          <div className={`flex items-center text-[${mid}px] leading-[1.2] text-[${look.cardInk}] ${i ? `pl-[${mid + Math.round(u * 1.6)}px]` : ''}`}>
            {i ? null : <Clock className={`w-[${mid}px] h-[${mid}px] mr-[${Math.round(u * 1.6)}px]`} />}
            <span className="truncate">{line}</span>
          </div>
        ))}
        {next && next.location ? (
          <div className={`flex items-center text-[${mid}px] text-[${look.cardInk}] mt-[${Math.round(u * 0.8)}px]`}>
            <Pin className={`w-[${mid}px] h-[${mid}px] mr-[${Math.round(u * 1.6)}px]`} />
            <span className="truncate">{next.location}</span>
          </div>
        ) : null}
        {progress >= 0 ? (
          <div className={`h-[${Math.max(4, Math.round(u * 1.4))}px] rounded-full ${look.track ? `border border-[${look.track}]` : 'bg-white/30'} mt-[${Math.round(u * 2.2)}px]`}>
            <div className={`h-full w-[${Math.round(Math.min(1, progress) * 100)}%] rounded-full bg-[${look.cardInk}]`} />
          </div>
        ) : null}
      </div>
    </div>
  )

  // A round panel shows only the circle inside its square: the card is the
  // whole circle, its words centred and as wide as the circle is where they
  // sit, how far along an event is a ring along the rim, and what comes after
  // it in the arc at the bottom (docs/scene-guide.md).
  if (context.round === true) {
    const d = Math.min(W, H)
    const r = d / 2
    const then = laterToday.find((e) => !e.allDay) || laterToday[0] || onTomorrow[0]
    const thenText = then
      ? `Then ${startOfDay(then.start).getTime() === today.getTime() ? '' : 'tomorrow '}${then.allDay ? 'all day' : timeText(then.start, twelve)} · ${then.title}`
      : ''
    const roundSmall = Math.max(14, small)
    const ring = r - 12 - u * 0.7
    // Another day's date, short: the line is as wide as the circle there.
    const roundWhen = when && next ? `${WEEKDAYS[next.start.getDay()].substring(0, 3)} ${next.start.getDate()} · ` : ''
    const along = Math.min(0.9999, Math.max(0, progress))
    const end = [W / 2 + Math.sin(along * Math.PI * 2) * ring, H / 2 - Math.cos(along * Math.PI * 2) * ring]
    return (
      <div className={`relative w-[${W}px] h-[${H}px] bg-gradient-to-br from-[${look.cardFrom}] to-[${look.cardTo}] font-[FiraGO]`}>
        {progress >= 0 ? (
          <svg viewBox={`0 0 ${W} ${H}`} className={`absolute left-0 top-0 w-[${W}px] h-[${H}px]`}>
            <circle cx={W / 2} cy={H / 2} r={ring} fill="none" stroke="#ffffff" strokeOpacity={0.3} strokeWidth={u * 1.4} />
            <path
              d={`M${W / 2} ${H / 2 - ring} A${ring} ${ring} 0 ${along > 0.5 ? 1 : 0} 1 ${end[0].toFixed(1)} ${end[1].toFixed(1)}`}
              fill="none"
              stroke={look.cardInk}
              strokeWidth={u * 1.4}
              strokeLinecap="round"
            />
          </svg>
        ) : null}
        <div className={`absolute left-0 top-0 w-[${W}px] h-[${H}px] flex flex-col items-center justify-center text-center`}>
          <div className={`text-[${roundSmall}px] text-[${look.cardSoft}] w-[${Math.round(d * 0.6)}px] truncate`}>
            {`${timeText(now, twelve)} · ${WEEKDAYS[now.getDay()]} ${now.getDate()} ${MONTHS[now.getMonth()]}`}
          </div>
          <div className={`font-semibold text-[${roundSmall}px] text-[${look.cardSoft}] w-[${Math.round(d * 0.75)}px] truncate mt-[${Math.round(d * 0.05)}px]`}>{label.join(' ')}</div>
          <div className={`font-semibold text-[${Math.round(d * 0.1)}px] leading-tight text-[${look.cardInk}] w-[${Math.round(d * 0.86)}px] line-clamp-2 mt-[${Math.round(d * 0.015)}px]`}>
            {next ? next.title : 'A free day'}
          </div>
          {next ? (
            <div className={`flex items-center justify-center text-[${mid}px] text-[${look.cardInk}] w-[${Math.round(d * 0.8)}px] mt-[${Math.round(d * 0.03)}px]`}>
              <Clock className={`w-[${mid}px] h-[${mid}px] mr-[${Math.round(u * 1.6)}px]`} />
              <span className="whitespace-nowrap">{roundWhen + range}</span>
            </div>
          ) : null}
          {next && next.location ? (
            <div className={`flex items-center justify-center text-[${mid}px] text-[${look.cardInk}] w-[${Math.round(d * 0.75)}px] mt-[${Math.round(u * 0.8)}px]`}>
              <Pin className={`w-[${mid}px] h-[${mid}px] mr-[${Math.round(u * 1.6)}px]`} />
              <span className="whitespace-nowrap">{clip(next.location, Math.floor((d * 0.75 - mid * 1.6) / (mid * 0.55)))}</span>
            </div>
          ) : null}
          {thenText ? (
            <div className={`text-[${roundSmall}px] text-[${look.cardSoft}] w-[${Math.round(d * 0.66)}px] truncate mt-[${Math.round(d * 0.06)}px]`}>{thenText}</div>
          ) : null}
          {sample ? <div className={`text-[13px] text-[${look.cardSoft}] mt-[${Math.round(d * 0.01)}px]`}>Sample events</div> : null}
        </div>
      </div>
    )
  }

  return (
    <div className={`flex flex-col w-full h-full bg-gradient-to-br from-[${look.back}] to-[${look.backTo}] p-[${pad}px] pt-[${edge}px] pb-[${edge}px] font-[FiraGO]`}>
      <div className={`flex items-baseline justify-between px-[${edge - pad}px] mb-[${Math.round(u * 3)}px]`}>
        <div className={`font-semibold text-[${Math.round(u * 7)}px] leading-none text-[${look.ink}]`}>{timeText(now, twelve)}</div>
        <div className={`text-[${small}px] text-[${look.soft}] min-w-0 truncate ml-[${pad}px]`}>
          {(narrow
            ? `${WEEKDAYS[now.getDay()].substring(0, 3)} ${now.getDate()} ${MONTHS[now.getMonth()].substring(0, 3)}`
            : `${WEEKDAYS[now.getDay()]} ${now.getDate()} ${MONTHS[now.getMonth()]}`) + (sample ? ' · sample events' : '')}
        </div>
      </div>
      <div className={`flex ${stacked ? 'flex-col' : 'flex-row'} flex-1 min-h-0 gap-[${pad}px]`}>
        {card}
        <div className={`flex flex-col ${stacked ? 'flex-1' : squarish ? 'w-[50%]' : 'w-[38%]'} min-h-0 overflow-hidden`}>
          {showLater ? <div className={`font-semibold text-[${small}px] text-[${look.soft}] uppercase`}>Later today</div> : null}
          {showLater ? (laterToday.length ? (laterShown || []).map(row) : <div className={`text-[${mid}px] text-[${look.soft}] py-[${Math.round(u)}px]`}>Nothing else</div>) : null}
          {showTomorrow ? (
            <div className={`font-semibold text-[${small}px] text-[${look.soft}] uppercase ${showLater ? `mt-[${Math.round(u * 3)}px]` : ''}`}>Tomorrow</div>
          ) : null}
          {showTomorrow
            ? onTomorrow.length ? (tomorrowShown || []).map(row) : <div className={`text-[${mid}px] text-[${look.soft}] py-[${Math.round(u)}px]`}>Nothing yet</div>
            : null}
        </div>
      </div>
    </div>
  )
}
