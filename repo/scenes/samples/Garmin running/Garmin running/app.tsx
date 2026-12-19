// @name Garmin running
// @background #f2f4f7
// @refresh 1800
// Your running from Garmin Connect: this week's distance against a weekly
// goal and twelve weeks of it, your last run with its pace, heart rate zones,
// training effect and running form, VO2 max and where it is heading, the race
// times it suggests, and the year so far.
//
// It reads Garmin Connect's Personal API with a key you make on Garmin
// Connect, every half hour (the scene's refresh interval): the newest runs on
// every read, every run of the year twice a day (so an edit or a delete
// shows too), VO2 max twice a day and after a new run, the profile's units
// once a day. The last read is kept on the frame's disk and stays up through
// a lost network.
//
// garmin.ts has the key and the calls, running.ts what is kept and the
// numbers, ui.tsx the looks and the setup screens.
import { keyPageOf, newRender, readAuth, session, settingsOf, signOf, slowDown, waitUntil } from './garmin'
import type { Settings } from './garmin'
import {
  RACES, WEEKS, dayOf, distance, distanceText, effectWord, grouped, hours, labelWord, miles, pace, paceUnit, raceTime, readCache, refresh,
  shortDate, stopwatch, vo2Of, weeksOf, whenText, yearOf,
} from './running'
import type { Cache, Detail, Week } from './running'
import { Banner, BigButton, Icon, SetupScreen, clamp, sizesOf, themeOf } from './ui'
import type { Sizes, Theme } from './ui'

const readAgain = () => frameos.remember('force', true)

// ---------------------------------------------------------------- what a render shows

type View = {
  // clear: how far in from both edges a thing at a corner keeps clear of the
  // glass's rounded corners, 0 on square glass.
  t: Theme; z: Sizes; W: number; H: number; clear: number; now: number; cache: Cache; problem: string; units: string; today: string
  goal: number; weeks: Week[]; last: Detail | null; recent: Detail[]; vo2: { points: [string, number][]; latest: number; change: number }
  year: ReturnType<typeof yearOf>; yearNumber: number
}

const clockOf = (at: number) => {
  const d = new Date(at)
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`
}
const percent = (share: number) => `${Math.round(clamp(share, 0, 1) * 1000) / 10}%`
// The goal as it was typed: 30 km, 12.5 mi.
const goalText = (meters: number, units: string) => {
  const value = Math.round((meters / (miles(units) ? 1609.344 : 1000)) * 10) / 10
  return `${value} ${miles(units) ? 'mi' : 'km'}`
}
const runIcon = (type: string) => (/treadmill|indoor/.test(type) ? 'treadmill' : 'run')
function weekRange(start: string) {
  const first = shortDate(start)
  const last = shortDate(addDaysText(start, 6))
  return first.split(' ')[1] === last.split(' ')[1] ? `${first.split(' ')[0]} - ${last}` : `${first} - ${last}`
}
const addDaysText = (day: string, days: number) => {
  const [y, m, d] = day.split('-').map(Number)
  return dayOf(new Date(y, m - 1, d + days, 12).getTime())
}

// ---------------------------------------------------------------- parts

function Header({ v, compact, inset = 0 }: { v: View; compact?: boolean; inset?: number }) {
  const { t, z, weeks, cache } = v
  return (
    <div className={`flex items-center gap-[${z.s(12)}px]${inset > 0 ? ` px-[${inset}px]` : ''}`}>
      <div className={`w-[${z.s(compact ? 32 : 40)}px] h-[${z.s(compact ? 32 : 40)}px] shrink-0 rounded-full flex items-center justify-center ${t.badge}`}>
        <Icon name="run" size={z.s(compact ? 19 : 24)} />
      </div>
      <div className="flex-1 min-w-0 flex flex-col">
        <span className={`text-[${z.s(compact ? 17 : 21)}px] font-bold leading-tight truncate`}>Running</span>
        <span className={`text-[${z.s(12)}px] ${t.muted} truncate`}>{`This week, ${weekRange(weeks[WEEKS - 1].start)}`}</span>
      </div>
      {compact ? null : <span className={`text-[${z.s(12)}px] ${t.muted}`}>{`Updated ${clockOf(cache.at)}`}</span>}
      <div className={`w-[${z.s(40)}px] h-[${z.s(40)}px] shrink-0 rounded-full flex items-center justify-center ${t.button}`} onClick={readAgain}>
        <Icon name="refresh" size={z.s(20)} />
      </div>
    </div>
  )
}

function Label({ v, icon, color, text, right }: { v: View; icon: string; color?: string; text: string; right?: string }) {
  const { t, z } = v
  return (
    <div className={`flex items-center gap-[${z.s(6)}px] min-w-0`}>
      <Icon name={icon} size={z.s(16)} color={color} />
      <span className={`flex-1 min-w-0 text-[${z.s(13)}px] font-bold ${t.muted} truncate`}>{text}</span>
      {right ? <span className={`text-[${z.s(12)}px] ${t.muted} truncate`}>{right}</span> : null}
    </div>
  )
}

function Card({ v, children, extra = '' }: { v: View; children: any; extra?: string }) {
  const { t, z } = v
  return <div className={`flex flex-col gap-[${z.s(8)}px] rounded-[${z.s(16)}px] p-[${z.s(12)}px] ${t.card} ${extra}`}>{children}</div>
}

// This week against the goal, with the weeks before as bars and the goal as a line.
function WeekCard({ v, chart, grow }: { v: View; chart: number; grow?: boolean }) {
  const { t, z, units, goal, weeks } = v
  const week = weeks[WEEKS - 1]
  const d = distance(week.m, units)
  const left = goal - week.m
  const most = Math.max(goal, ...weeks.map((w) => w.m)) || 1
  const h = Math.max(z.s(24), chart)
  return (
    <Card v={v} extra={grow ? 'flex-1 min-h-0 justify-between' : ''}>
      <div className={`flex items-end gap-[${z.s(8)}px]`}>
        <span className={`text-[${z.s(52)}px] font-bold leading-none`}>{d.value}</span>
        <span className={`text-[${z.s(20)}px] pb-[${z.s(3)}px] ${t.muted}`}>{d.unit}</span>
        <div className="flex-1" />
        {goal ? <span className={`text-[${z.s(14)}px] pb-[${z.s(3)}px] ${t.muted}`}>{`of ${goalText(goal, units)}`}</span> : null}
      </div>
      {goal ? (
        <div className={`h-[${z.s(10)}px] rounded-full ${t.track}`}>
          <div className={`h-full w-[${percent(week.m / goal)}] min-w-[${z.s(10)}px] rounded-full bg-[${t.accent}]`} />
        </div>
      ) : null}
      <div className={`flex items-center gap-[${z.s(12)}px] text-[${z.s(14)}px]`}>
        <span>{`${week.count} ${week.count === 1 ? 'run' : 'runs'}`}</span>
        <span>{hours(week.s)}</span>
        {week.m && !z.small ? <span className={t.muted}>{`${pace(week.m, week.s, units)} ${paceUnit(units)}`}</span> : null}
        <div className="flex-1" />
        {goal ? <span className={`font-bold text-[${t.accent}]`}>{left > 0 ? `${distanceText(left, units)} to go` : 'Goal reached'}</span> : null}
      </div>
      <div className={`flex flex-col gap-[${z.s(3)}px]`}>
        <div className={`relative h-[${h}px]`}>
          <div className={`flex items-end h-full gap-[${z.s(4)}px]`}>
            {weeks.map((w, i) => (
              <div className={`flex-1 h-[${Math.max(z.s(3), Math.round((w.m / most) * h))}px] rounded-t-[${z.s(3)}px] ${
                i === WEEKS - 1 ? `bg-[${t.accent}]` : t.high ? 'bg-white border-2 border-black' : `bg-[${t.soft}]`
              }`} />
            ))}
          </div>
          {goal ? <div className={`absolute left-0 right-0 top-[${h - Math.round((goal / most) * h)}px] border-t-2 border-[${t.goal}]`} /> : null}
        </div>
        <div className="flex justify-between">
          <span className={`text-[${z.s(11)}px] ${t.muted}`}>{shortDate(weeks[0].start)}</span>
          <span className={`text-[${z.s(11)}px] ${t.muted}`}>{`${WEEKS} weeks`}</span>
          <span className={`text-[${z.s(11)}px] font-bold`}>This week</span>
        </div>
      </div>
    </Card>
  )
}

function Stat({ v, value, unit, label }: { v: View; value: string; unit?: string; label: string }) {
  const { t, z } = v
  return (
    <div className="flex-1 min-w-0 flex flex-col">
      <div className={`flex items-end gap-[${z.s(3)}px]`}>
        <span className={`text-[${z.s(24)}px] font-bold leading-none`}>{value}</span>
        {unit ? <span className={`text-[${z.s(12)}px] ${t.muted}`}>{unit}</span> : null}
      </div>
      <span className={`text-[${z.s(11)}px] ${t.muted} truncate`}>{label}</span>
    </div>
  )
}

// Time in each heart rate zone, one bar: grey, blue, green, orange, red as on
// the watch, and on a panel with no color taller for each harder zone.
function Zones({ v, run }: { v: View; run: Detail }) {
  const { t, z } = v
  const total = run.zones.reduce((sum, s) => sum + s, 0)
  if (!total) return null
  const h = z.s(12)
  return (
    <div className={`flex flex-col gap-[${z.s(3)}px]`}>
      <div className={`flex items-end h-[${h}px] rounded-[${z.s(3)}px] overflow-hidden`}>
        {run.zones.map((secs, i) =>
          secs > 0 ? (
            <div className={`w-[${percent(secs / total)}] h-[${t.high ? Math.round(h * (0.2 + 0.2 * i)) : h}px] bg-[${t.zones[i]}] border-r-2 border-[${t.paper}]`} />
          ) : null,
        )}
      </div>
      <div className="flex justify-between">
        {run.zones.map((secs, i) => (
          <span className={`text-[${z.s(11)}px] ${t.muted}`}>{`Z${i + 1} ${Math.round((secs / total) * 100)}%`}</span>
        ))}
      </div>
    </div>
  )
}

function LastRun({ v, grow, form = true }: { v: View; grow?: boolean; form?: boolean }) {
  const { t, z, units, last, today } = v
  if (!last)
    return (
      <Card v={v} extra={grow ? 'flex-1 min-h-0' : ''}>
        <Label v={v} icon="run" text="Last run" />
        <span className={`text-[${z.s(14)}px] ${t.muted}`}>{`No runs since ${shortDate(v.weeks[0].start)}.`}</span>
      </Card>
    )
  const effect = [
    last.aerobic ? `Aerobic ${last.aerobic.toFixed(1)}, ${effectWord(last.aerobic).toLowerCase()}` : '',
    last.anaerobic ? `anaerobic ${last.anaerobic.toFixed(1)}` : '',
    last.load ? `load ${last.load}` : '',
  ].filter(Boolean).join(', ')
  const word = labelWord(last.label)
  const dynamics = [
    last.cadence ? { value: String(last.cadence), unit: 'spm', label: 'Cadence' } : null,
    last.stride ? { value: last.stride.toFixed(2), unit: 'm', label: 'Stride' } : null,
    last.contact ? { value: String(last.contact), unit: 'ms', label: 'Ground contact' } : null,
    last.bounce ? { value: last.bounce.toFixed(1), unit: 'cm', label: 'Bounce' } : null,
    last.power ? { value: String(last.power), unit: 'W', label: 'Power' } : null,
  ].filter(Boolean).slice(0, 4) as { value: string; unit: string; label: string }[]
  const stats = [
    <Stat v={v} value={distance(last.meters, units).value} unit={distance(last.meters, units).unit} label="Distance" />,
    <Stat v={v} value={stopwatch(last.secs)} label="Time" />,
    <Stat v={v} value={pace(last.meters, last.secs, units)} unit={paceUnit(units)} label="Pace" />,
    last.hr ? <Stat v={v} value={String(last.hr)} unit="bpm" label={last.maxHr ? `Heart rate, max ${last.maxHr}` : 'Heart rate'} /> : null,
  ]
  return (
    <Card v={v} extra={grow ? 'flex-1 min-h-0 justify-between' : ''}>
      <div className={`flex items-center gap-[${z.s(8)}px] min-w-0`}>
        <Icon name={runIcon(last.type)} size={z.s(18)} />
        <div className="flex-1 min-w-0 flex flex-col">
          <span className={`text-[${z.s(16)}px] font-bold leading-tight truncate`}>{last.name || 'Run'}</span>
          <span className={`text-[${z.s(12)}px] ${t.muted} truncate`}>
            {[`${whenText(last.day, today)}${last.clock ? `, ${last.clock}` : ''}`, last.climb ? `${grouped(miles(units) ? last.climb * 3.28084 : last.climb)} ${miles(units) ? 'ft' : 'm'} up` : '']
              .filter(Boolean).join(', ')}
          </span>
        </div>
        {last.pr ? (
          <div className={`flex items-center gap-[${z.s(4)}px] text-[${z.s(13)}px] font-bold text-[${t.pr}]`}>
            <Icon name="trophy" size={z.s(16)} color={t.pr} />
            <span>PR</span>
          </div>
        ) : word ? (
          <span className={`text-[${z.s(13)}px] font-bold rounded-full px-[${z.s(10)}px] py-[${z.s(2)}px] ${t.high ? 'border-2 border-black' : `bg-[${t.soft}]`}`}>{word}</span>
        ) : null}
      </div>
      {z.small ? (
        <div className={`flex flex-col gap-[${z.s(6)}px]`}>
          <div className={`flex gap-[${z.s(8)}px]`}>{stats.slice(0, 2)}</div>
          <div className={`flex gap-[${z.s(8)}px]`}>{stats.slice(2)}</div>
        </div>
      ) : (
        <div className={`flex gap-[${z.s(8)}px]`}>{stats}</div>
      )}
      <Zones v={v} run={last} />
      {effect ? <span className={`text-[${z.s(13)}px] truncate`}>{effect}</span> : null}
      {form && dynamics.length ? (
        <div className={`flex gap-[${z.s(8)}px] pt-[${z.s(6)}px] ${t.high ? 'border-t-2 border-black' : 'border-t border-[#eceff3]'}`}>
          {dynamics.map((d) => (
            <div className="flex-1 min-w-0 flex flex-col">
              <div className={`flex items-end gap-[${z.s(3)}px]`}>
                <span className={`text-[${z.s(17)}px] font-bold leading-none`}>{d.value}</span>
                <span className={`text-[${z.s(11)}px] ${t.muted}`}>{d.unit}</span>
              </div>
              <span className={`text-[${z.s(11)}px] ${t.muted} truncate`}>{d.label}</span>
            </div>
          ))}
        </div>
      ) : null}
    </Card>
  )
}

// VO2 max now, its change over four weeks, and its half year as a line.
function Vo2Card({ v, width, grow }: { v: View; width: number; grow?: boolean }) {
  const { t, z, vo2, today } = v
  const points = vo2.points
  const w = width - 2 * z.s(12)
  const h = z.s(34)
  let line = ''
  if (points.length > 1) {
    const values = points.map((p) => p[1])
    const lo = Math.min(...values) - 0.5
    const hi = Math.max(...values) + 0.5
    const startDay = addDaysText(today, -182)
    const span = (day: string) => {
      const [y, m, d] = day.split('-').map(Number)
      const [y0, m0, d0] = startDay.split('-').map(Number)
      return (Date.UTC(y, m - 1, d) - Date.UTC(y0, m0 - 1, d0)) / (182 * 86400000)
    }
    line = points
      .map((p, i) => `${i ? 'L' : 'M'}${(clamp(span(p[0]), 0, 1) * (w - 4) + 2).toFixed(1)} ${((1 - (p[1] - lo) / (hi - lo)) * (h - 4) + 2).toFixed(1)}`)
      .join(' ')
  }
  return (
    <Card v={v} extra={`${grow ? 'flex-1 ' : ''}min-w-0`}>
      <Label v={v} icon="lungs" color={t.vo2} text="VO2 max" />
      <div className={`flex items-end gap-[${z.s(6)}px]`}>
        <span className={`text-[${z.s(34)}px] font-bold leading-none`}>{vo2.latest ? String(Math.round(vo2.latest)) : '-'}</span>
        {vo2.change ? (
          <span className={`text-[${z.s(13)}px] font-bold pb-[${z.s(2)}px] text-[${vo2.change > 0 ? t.vo2 : t.ink}]`}>
            {`${vo2.change > 0 ? '+' : ''}${vo2.change.toFixed(1)} in 4 weeks`}
          </span>
        ) : (
          <span className={`text-[${z.s(13)}px] pb-[${z.s(2)}px] ${t.muted}`}>{vo2.latest ? 'steady' : 'not yet'}</span>
        )}
      </div>
      {line ? (
        <svg className={`w-[${w}px] h-[${h}px]`} viewBox={`0 0 ${w} ${h}`} fill="none">
          <path d={line} stroke={t.vo2} strokeWidth={t.high ? 3 : 2.5} strokeLinejoin="round" strokeLinecap="round" />
        </svg>
      ) : (
        <span className={`text-[${z.s(12)}px] ${t.muted}`}>Garmin works it out from runs with heart rate.</span>
      )}
    </Card>
  )
}

function RaceCard({ v, grow }: { v: View; grow?: boolean }) {
  const { t, z, vo2 } = v
  return (
    <Card v={v} extra={`${grow ? 'flex-1 ' : ''}min-w-0`}>
      <Label v={v} icon="flag" text="Race times" right="from VO2 max" />
      {vo2.latest ? (
        <div className={`flex flex-col gap-[${z.s(2)}px]`}>
          {RACES.map(([name, meters]) => (
            <div className="flex items-center">
              <span className={`flex-1 text-[${z.s(14)}px] ${t.muted}`}>{name}</span>
              <span className={`text-[${z.s(15)}px] font-bold`}>{stopwatch(raceTime(vo2.latest, meters))}</span>
            </div>
          ))}
        </div>
      ) : (
        <span className={`text-[${z.s(13)}px] ${t.muted}`}>Once Garmin has your VO2 max.</span>
      )}
    </Card>
  )
}

function YearCard({ v, row }: { v: View; row?: boolean }) {
  const { t, z, units, year, yearNumber } = v
  const d = distance(year.m, units)
  return (
    <Card v={v}>
      <Label v={v} icon="trophy" text={`${yearNumber} so far`} right={year.longest ? `longest ${distanceText(year.longest, units)}` : ''} />
      <div className={`flex items-end ${row ? 'gap-[' + z.s(14) + 'px]' : 'justify-between'} flex-wrap gap-y-[${z.s(2)}px]`}>
        <span className={`text-[${z.s(26)}px] font-bold leading-none`}>{`${d.value} ${d.unit}`}</span>
        <span className={`text-[${z.s(14)}px]`}>{`${grouped(year.count)} ${year.count === 1 ? 'run' : 'runs'}`}</span>
        <span className={`text-[${z.s(14)}px]`}>{hours(year.s)}</span>
      </div>
    </Card>
  )
}

function Recent({ v, whole }: { v: View; whole?: boolean }) {
  const { t, z, units, today } = v
  const runs = v.recent.slice(1)
  if (!runs.length) return null
  return (
    <div className={`${whole ? '' : 'flex-1 min-h-0 '}flex flex-col rounded-[${z.s(16)}px] px-[${z.s(12)}px] pt-[${z.s(10)}px] ${t.card}`}>
      <Label v={v} icon="run" text="Runs before" />
      <div className={whole ? '' : 'flex-1 min-h-0 overflow-y-auto'}>
        <div className="flex flex-col">
          {runs.map((run) => (
            <div className={`flex items-center gap-[${z.s(10)}px] py-[${z.s(7)}px] ${t.line}`}>
              <div className="flex-1 min-w-0 flex flex-col">
                <span className={`text-[${z.s(15)}px] font-bold truncate`}>{run.name || 'Run'}</span>
                <span className={`text-[${z.s(12)}px] ${t.muted} truncate`}>
                  {[whenText(run.day, today), stopwatch(run.secs), run.hr ? `${run.hr} bpm` : '', labelWord(run.label)].filter(Boolean).join(', ')}
                </span>
              </div>
              <div className="flex flex-col items-end shrink-0">
                <span className={`text-[${z.s(15)}px] font-bold`}>{distanceText(run.meters, units)}</span>
                <span className={`text-[${z.s(12)}px] ${t.muted}`}>{`${pace(run.meters, run.secs, units)} ${paceUnit(units)}`}</span>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------- the layouts

// A wide panel: the week and the year on the left, the last run, VO2 max and
// the race times on the right.
function wide(v: View) {
  const { t, z, W, H } = v
  const P = z.s(16), G = z.s(12)
  const E = Math.max(P, v.clear)
  const inner = W - 2 * P
  const leftW = Math.round((inner - G) * 0.4)
  const rightW = inner - G - leftW
  const yearH = z.s(76)
  const chart = H - 2 * E - z.s(40) - 3 * G - yearH - 2 * z.s(12) - z.s(52) - z.s(10) - z.s(18) - z.s(14) - 4 * z.s(8) - (v.problem ? z.s(46) + G : 0)
  const roomy = H >= z.s(560)
  return (
    <div className={`flex flex-col w-full h-full gap-[${G}px] px-[${P}px] py-[${E}px] ${t.page}`}>
      <Header v={v} inset={E - P} />
      {v.problem ? <Banner t={t} z={z} text={v.problem} /> : null}
      <div className={`flex-1 min-h-0 flex gap-[${G}px]`}>
        <div className={`w-[${leftW}px] shrink-0 flex flex-col gap-[${G}px]`}>
          <WeekCard v={v} chart={chart} grow />
          <YearCard v={v} />
        </div>
        <div className={`flex-1 min-w-0 flex flex-col gap-[${G}px]`}>
          <LastRun v={v} grow form={roomy || !v.problem} />
          <div className={`flex gap-[${G}px]`}>
            <Vo2Card v={v} width={Math.round((rightW - G) / 2)} grow />
            <RaceCard v={v} grow />
          </div>
        </div>
      </div>
    </div>
  )
}

// A landscape panel too short for everything (a 4.2" e-paper, a 2.8" LCD on
// its side): the week, and the last run.
function short(v: View) {
  const { t, z, H } = v
  const P = z.s(10), G = z.s(8)
  const E = Math.max(P, v.clear)
  const chart = H - 2 * E - z.s(32) - G - 2 * z.s(12) - z.s(52) - z.s(10) - z.s(18) - z.s(14) - 4 * z.s(8) - (v.problem ? z.s(46) + G : 0)
  return (
    <div className={`flex flex-col w-full h-full gap-[${G}px] px-[${P}px] py-[${E}px] ${t.page}`}>
      <Header v={v} compact inset={E - P} />
      {v.problem ? <Banner t={t} z={z} text={v.problem} /> : null}
      <div className={`flex-1 min-h-0 flex gap-[${G}px]`}>
        <div className="w-[44%] shrink-0 flex flex-col">
          <WeekCard v={v} chart={chart} grow />
        </div>
        <div className="flex-1 min-w-0 flex flex-col">
          <LastRun v={v} grow form={false} />
        </div>
      </div>
    </div>
  )
}

// A tall panel: everything stacked. A small one (a 2.8" LCD upright, a 4"
// square) scrolls under its header, a finger or the frame's keys away.
function tall(v: View) {
  const { t, z, W, H } = v
  const small = z.small || H < z.s(700)
  const roomy = H >= z.s(1000)
  const P = z.s(small ? 10 : roomy ? 16 : 12), G = z.s(small ? 8 : roomy ? 12 : 10)
  const E = Math.max(P, v.clear)
  const half = Math.round((W - 2 * P - G) / 2)
  const pair = (
    <div className={`flex gap-[${G}px]`}>
      <Vo2Card v={v} width={half} grow />
      <RaceCard v={v} grow />
    </div>
  )
  if (small)
    return (
      <div className={`flex flex-col w-full h-full gap-[${G}px] px-[${P}px] py-[${E}px] ${t.page}`}>
        <Header v={v} compact={z.small} inset={E - P} />
        <div className="flex-1 min-h-0 overflow-y-auto">
          <div className={`flex flex-col gap-[${G}px]`}>
            {v.problem ? <Banner t={t} z={z} text={v.problem} /> : null}
            <WeekCard v={v} chart={z.s(60)} />
            <LastRun v={v} />
            {z.small ? <Vo2Card v={v} width={W - 2 * P} /> : pair}
            {z.small ? <RaceCard v={v} /> : null}
            <YearCard v={v} row />
            <Recent v={v} whole />
          </div>
        </div>
      </div>
    )
  return (
    <div className={`flex flex-col w-full h-full gap-[${G}px] px-[${P}px] py-[${E}px] ${t.page}`}>
      <Header v={v} inset={E - P} />
      {v.problem ? <Banner t={t} z={z} text={v.problem} /> : null}
      <WeekCard v={v} chart={z.s(roomy ? 96 : 80)} />
      <LastRun v={v} />
      {pair}
      <YearCard v={v} row />
      {roomy ? <Recent v={v} /> : null}
    </div>
  )
}

// A round panel, a watch face: this week's share of the goal as a ring along
// the rim, the distance in the middle, the last run and VO2 max under it.
function round(v: View) {
  const { t, z, W, H, units, goal, weeks, last, vo2, today } = v
  const cx = W / 2, cy = H / 2, R = Math.min(W, H) / 2
  const chord = (dy: number) => Math.floor(2 * Math.sqrt(Math.max(0, (R - 16) ** 2 - dy * dy)))
  const week = weeks[WEEKS - 1]
  const share = goal ? clamp(week.m / goal, 0, 1) : 0
  const rr = R - 9
  const a = share * 2 * Math.PI
  const arc = share >= 1
    ? `M ${cx} ${cy - rr} A ${rr} ${rr} 0 1 1 ${cx} ${cy + rr} A ${rr} ${rr} 0 1 1 ${cx} ${cy - rr}`
    : `M ${cx} ${cy - rr} A ${rr} ${rr} 0 ${share > 0.5 ? 1 : 0} 1 ${(cx + rr * Math.sin(a)).toFixed(1)} ${(cy - rr * Math.cos(a)).toFixed(1)}`
  const at = (dy: number, h: number, inner: any) => {
    const w = chord(Math.abs(dy) > Math.abs(dy + h) ? dy : dy + h)
    return <div className={`absolute left-[${Math.round(cx - w / 2)}px] top-[${Math.round(cy + dy)}px] w-[${w}px] h-[${h}px] flex justify-center items-center`}>{inner}</div>
  }
  const top = Math.round(R * 0.6)
  const d = distance(week.m, units)
  return (
    <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
      <svg className={`absolute left-0 top-0 w-[${W}px] h-[${H}px]`} viewBox={`0 0 ${W} ${H}`} fill="none" strokeWidth={12} strokeLinecap="round">
        <circle cx={cx} cy={cy} r={rr} stroke={t.high ? '#ffffff' : t.soft} />
        {t.high ? <circle cx={cx} cy={cy} r={rr} stroke="#000000" strokeWidth={2} /> : null}
        {share > 0 ? <path d={arc} stroke={t.accent} /> : null}
      </svg>
      {at(-top, z.s(22), (
        <div className={`flex items-center gap-[${z.s(6)}px] text-[${z.s(15)}px] ${t.muted}`}>
          <Icon name="run" size={z.s(17)} />
          <span>This week</span>
        </div>
      ))}
      {at(-top + z.s(26), z.s(70), (
        <div className={`flex items-end gap-[${z.s(6)}px]`}>
          <span className={`text-[${z.s(66)}px] font-bold leading-none`}>{d.value}</span>
          <span className={`text-[${z.s(22)}px] pb-[${z.s(5)}px] ${t.muted}`}>{d.unit}</span>
        </div>
      ))}
      {at(-top + z.s(98), z.s(20), (
        <span className={`text-[${z.s(15)}px] ${goal && week.m >= goal ? `font-bold text-[${t.accent}]` : t.muted}`}>
          {goal ? (week.m >= goal ? 'Goal reached' : `of ${goalText(goal, units)}, ${week.count} ${week.count === 1 ? 'run' : 'runs'}`) : `${week.count} ${week.count === 1 ? 'run' : 'runs'}`}
        </span>
      ))}
      {v.problem
        ? at(Math.round(R * 0.1), z.s(80), <Banner t={t} z={z} text={v.problem} />)
        : last
          ? at(Math.round(R * 0.1), z.s(44), (
              <div className="flex flex-col items-center min-w-0">
                <span className={`text-[${z.s(14)}px] ${t.muted} truncate`}>{`${whenText(last.day, today)}: ${distanceText(last.meters, units)}`}</span>
                <span className={`text-[${z.s(18)}px] font-bold`}>{`${pace(last.meters, last.secs, units)} ${paceUnit(units)}${last.hr ? `, ${last.hr} bpm` : ''}`}</span>
              </div>
            ))
          : null}
      {vo2.latest && !v.problem
        ? at(Math.round(R * 0.42), z.s(22), (
            <div className={`flex items-center gap-[${z.s(6)}px] text-[${z.s(14)}px]`}>
              <Icon name="lungs" size={z.s(16)} color={t.vo2} />
              <span>{`VO2 max ${Math.round(vo2.latest)}${vo2.change ? ` (${vo2.change > 0 ? '+' : ''}${vo2.change.toFixed(1)})` : ''}`}</span>
            </div>
          ))
        : null}
      {vo2.latest && !v.problem
        ? at(Math.round(R * 0.42) + z.s(22), z.s(20), <span className={`text-[${z.s(13)}px] ${t.muted}`}>{`5K ${stopwatch(raceTime(vo2.latest, 5000))}, 10K ${stopwatch(raceTime(vo2.latest, 10000))}`}</span>)
        : null}
    </div>
  )
}

// ---------------------------------------------------------------- the screens before the dashboard

type Fit = { tight?: boolean; round?: { W: number; H: number }; corner?: number }

function keyScreen(t: Theme, z: Sizes, fit: Fit, s: Settings, problem: string) {
  return (
    <SetupScreen t={t} z={z} {...fit} icon="watch" title="Connect Garmin" problem={problem}
      intro="It reads your runs with a key you make on Garmin Connect, once."
      steps={[
        {
          head: 'Open the Personal API key page',
          text: 'On Garmin Connect under Settings, or with the button:',
          code: keyPageOf(s).replace('https://', ''),
        },
        {
          head: 'Create a key and copy it',
          text: 'Accept the terms and pick how long it lasts, a year at most. Garmin shows it once.',
        },
        {
          head: 'Paste it into this scene',
          text: 'Into its Personal API key setting, and save.',
        },
      ]}
      note="Garmin emails you a week before the key runs out: make a new one then and paste it here."
      action={<BigButton t={t} z={z} icon="link" label="Open Garmin Connect" href={keyPageOf(s)} />} />
  )
}

function troubleScreen(t: Theme, z: Sizes, fit: Fit, problem: string) {
  return (
    <SetupScreen t={t} z={z} {...fit} icon="alert" title="No runs yet" problem={problem}
      intro="" steps={[{ head: 'The frame tries again', text: 'On its own in a minute or two, or now with Try again.' }]}
      action={<BigButton t={t} z={z} icon="refresh" label="Try again" onClick={readAgain} />} />
  )
}

// ---------------------------------------------------------------- the scene

export function get(app, context) {
  const W = context?.imageWidth ?? app.frame.width
  const H = context?.imageHeight ?? app.frame.height
  const isRound = context?.round === true
  const t = themeOf(app)
  const now = Date.now()
  const base = sizesOf(W, H)
  // A big upright panel (a 13.3" e-paper) fits the whole stacked page: about
  // 1,000 px of it at the scale of 1.
  const z = !isRound && H > W && base.k > 1 ? sizesOf(W, H, Math.max(1, Math.min(base.k, Math.floor((H / 1000) * 4) / 4))) : base
  // A tall panel sets the setup screens a little larger: its height has the room.
  const zSetup = !isRound && H >= W * 1.25 && base.k === 1 ? sizesOf(W, H, Math.min(1.3, W / 400, H / 640)) : base
  const fit: Fit = isRound ? { round: { W, H } } : { tight: H < 400, corner: context?.cornerRadius || 0 }
  const interval = Math.max(300, Number(app.state.refreshInterval) || 1800)

  newRender()
  const s = settingsOf(app)
  // Nothing changes on this screen until the settings do (a save renders).
  if (!s.key) {
    frameos.setNextSleep(3600)
    return keyScreen(t, zSetup, fit, s, '')
  }
  const sign = signOf(s)

  // The last good read, unless it was for another key.
  let cache = readCache(app)
  if (cache && cache.sign !== sign) cache = null
  let problem = ''

  // Read when it is due (the scene's interval) or asked for, and not while
  // Garmin asks the frame to wait. A failure keeps the last good read.
  const force = !!frameos.recall('force')
  if (force) frameos.remember('force', null)
  const due = !cache || now - cache.at >= interval * 1000 - 30000 || force
  let failed = false
  if (due && waitUntil() <= now) {
    const auth = readAuth(app)
    const current = session(app, s, force && !!auth.error && auth.sign === sign)
    if (current.keyBad) {
      frameos.setNextSleep(3600)
      return keyScreen(t, zSetup, fit, s, current.problem)
    }
    if (current.token) {
      const read = refresh({ app, s, token: current.token }, cache, now)
      if (read.keyBad) {
        frameos.setNextSleep(3600)
        return keyScreen(t, zSetup, fit, s, read.problem)
      }
      if (read.cache && read.cache !== cache) {
        read.cache.sign = sign
        cache = read.cache
        frameos.setState('cache', cache as any)
      }
      problem = read.problem
    } else {
      problem = current.problem
    }
    failed = !!problem
    frameos.remember('problem', problem)
    frameos.remember('fails', failed ? Number(frameos.recall('fails') || 0) + 1 : 0)
  } else {
    const auth = readAuth(app)
    if (auth.error && !auth.token && auth.sign === sign) {
      frameos.setNextSleep(3600)
      return keyScreen(t, zSetup, fit, s, auth.error)
    }
    problem = String(frameos.recall('problem') || '')
    if (!problem && due && waitUntil() > now) problem = slowDown(waitUntil(), now)
    failed = !!problem
  }

  // When to look again: the scene's interval, sooner after a failure (one,
  // two, four, eight, sixteen minutes), and not before Garmin's wait is over.
  const wait = waitUntil()
  if (wait > now) frameos.setNextSleep(Math.min(interval, Math.max(60, (wait - now) / 1000 + 1)))
  else if (failed) frameos.setNextSleep(Math.min(interval, 60 * 2 ** Math.min(4, Math.max(0, Number(frameos.recall('fails') || 1) - 1))))

  if (!cache) return troubleScreen(t, z, fit, problem || 'Reading your runs from Garmin Connect...')

  const today = dayOf(now)
  const unitsSetting = String(app.state.units || 'auto')
  const units = unitsSetting === 'km' || unitsSetting === 'mi' ? unitsSetting : cache.units || 'metric'
  const firstSetting = String(app.state.weekStart || 'auto')
  const first = firstSetting === 'monday' || firstSetting === 'sunday' ? firstSetting : cache.weekStart || 'monday'
  const goalSetting = Number(app.state.goal ?? 30)
  const v: View = {
    // Clear of the glass's rounded corners (context.cornerRadius,
    // docs/scene-guide.md "Rounded corners"): each layout keeps the page that
    // far from its top and bottom edges, and its header from the sides.
    t, z, W, H, clear: Math.ceil((context?.cornerRadius || 0) * 0.35), now, cache, problem, today, units,
    goal: Math.max(0, isFinite(goalSetting) ? goalSetting : 0) * (miles(units) ? 1609.344 : 1000),
    weeks: weeksOf(cache.runs, today, first, WEEKS),
    last: cache.recent[0] || null,
    recent: cache.recent,
    vo2: vo2Of(cache, today),
    year: yearOf(cache.runs, new Date(now).getFullYear()),
    yearNumber: new Date(now).getFullYear(),
  }
  if (isRound) return round(v)
  if (W >= H * 1.3 && W >= 640 && H >= 380) return wide(v)
  if (W > H) return short(v)
  return tall(v)
}

