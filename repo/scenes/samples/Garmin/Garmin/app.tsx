// @name Garmin
// @background #f2f4f7
// @refresh 1800
// Your day from Garmin Connect at a glance: Body Battery over the last day,
// steps against your goal, last night's sleep and its score, HRV status,
// stress, the week's steps and intensity minutes, resting heart rate and
// your last activities.
//
// It reads Garmin Connect's Personal API with a key you make on Garmin
// Connect, every half hour (the scene's refresh interval): the last seven days
// of daily summaries, the day's Body Battery and the recent activities on
// every read, sleep and HRV until last night is in and then every three
// hours, the profile's units once a day. The last read is kept on the frame's
// disk and stays up through a lost network.
//
// garmin.ts has the key and the calls, health.ts what is kept and the words,
// ui.tsx the looks and the setup screens.
import { keyPageOf, newRender, readAuth, session, settingsOf, signOf, slowDown, waitUntil } from './garmin'
import type { Settings } from './garmin'
import {
  HRV_WORDS, addDays, batteryWord, dayOf, distanceText, grouped, hours, kindOf, letterOf, longDate, readCache, refresh, sleepWord,
  stopwatch, stressWord, weekMinutes, whenText,
} from './health'
import type { Act, Cache, Day, Hrv, Night } from './health'
import { Banner, BigButton, Icon, SetupScreen, clamp, sizesOf, themeOf } from './ui'
import type { Sizes, Theme } from './ui'

const readAgain = () => frameos.remember('force', true)

// ---------------------------------------------------------------- what a render shows

type View = {
  // clear: how far in from both edges a thing at a corner keeps clear of the
  // glass's rounded corners, 0 on square glass.
  t: Theme; z: Sizes; W: number; H: number; clear: number; now: number; cache: Cache; problem: string; units: string; today: string
  day: Day; synced: boolean; days: Day[]; night: Night | null; hrv: Hrv | null; hrvNone: boolean
  battery: number; im: { minutes: number; goal: number }; rhrWeek: number; acts: Act[]
}

const BLANK = (date: string): Day => ({
  date, steps: 0, stepGoal: 0, meters: 0, floors: 0, kcal: 0, rhr: 0, stress: 0, shares: [], bb: 0, bbHigh: 0, bbLow: 0, charged: 0,
  drained: 0, moderate: 0, vigorous: 0, imGoal: 0, until: '',
})

const clockOf = (at: number) => {
  const d = new Date(at)
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`
}
const percent = (share: number) => `${Math.round(clamp(share, 0, 1) * 1000) / 10}%`
const hrvColor = (t: Theme, status: string) => (status === 'BALANCED' ? t.good : status === 'POOR' ? t.bad : status === 'NONE' || status === 'INVALID' ? t.ink : t.warn)

// ---------------------------------------------------------------- parts

function Header({ v, compact, inset = 0 }: { v: View; compact?: boolean; inset?: number }) {
  const { t, z, day, synced, cache } = v
  return (
    <div className={`flex items-center gap-[${z.s(12)}px]${inset > 0 ? ` px-[${inset}px]` : ''}`}>
      <div className={`w-[${z.s(compact ? 32 : 40)}px] h-[${z.s(compact ? 32 : 40)}px] shrink-0 rounded-full flex items-center justify-center ${t.badge}`}>
        <Icon name="watch" size={z.s(compact ? 18 : 22)} />
      </div>
      <div className="flex-1 min-w-0 flex flex-col">
        <span className={`text-[${z.s(compact ? 17 : 21)}px] font-bold leading-tight truncate`}>{longDate(v.today)}</span>
        <span className={`text-[${z.s(12)}px] ${t.muted} truncate`}>
          {synced ? (day.until ? `Watch data up to ${day.until}` : `Read at ${clockOf(cache.at)}`) : 'Nothing synced from your watch today yet'}
        </span>
      </div>
      <div className={`w-[${z.s(40)}px] h-[${z.s(40)}px] shrink-0 rounded-full flex items-center justify-center ${t.button}`} onClick={readAgain}>
        <Icon name="refresh" size={z.s(20)} />
      </div>
    </div>
  )
}

function Label({ v, icon, color, text, right }: { v: View; icon: string; color: string; text: string; right?: string }) {
  const { t, z } = v
  return (
    <div className={`flex items-center gap-[${z.s(6)}px] min-w-0`}>
      <Icon name={icon} size={z.s(16)} color={color} />
      <span className={`flex-1 min-w-0 text-[${z.s(13)}px] font-bold ${t.muted} truncate`}>{text}</span>
      {right ? <span className={`text-[${z.s(12)}px] ${t.muted}`}>{right}</span> : null}
    </div>
  )
}

function Big({ v, value, unit, word, color, size }: { v: View; value: string; unit?: string; word?: string; color?: string; size: number }) {
  const { z } = v
  return (
    <div className={`flex items-end gap-[${z.s(6)}px] min-w-0`}>
      <span className={`text-[${z.s(size)}px] font-bold leading-none`}>{value}</span>
      {unit ? <span className={`text-[${z.s(size * 0.42)}px] pb-[${z.s(size * 0.05)}px] ${v.t.muted}`}>{unit}</span> : null}
      {word ? (
        <span className={`text-[${z.s(Math.max(13, size * 0.36))}px] font-bold pb-[${z.s(size * 0.05)}px] truncate text-[${color || v.t.ink}]`}>{word}</span>
      ) : null}
    </div>
  )
}

function Bar({ v, share, color }: { v: View; share: number; color: string }) {
  const { t, z } = v
  return (
    <div className={`h-[${z.s(8)}px] rounded-full ${t.track}`}>
      <div className={`h-full w-[${percent(share)}] min-w-[${z.s(8)}px] rounded-full bg-[${color}]`} />
    </div>
  )
}

// Body Battery over the last 24 hours, with the hours under it. A gap of an
// hour or more (the watch off the wrist) breaks the line.
function Curve({ v, width, height }: { v: View; width: number; height: number }) {
  const { t, z, now, cache } = v
  const end = Math.round(now / 60000)
  const start = end - 24 * 60
  const x = (minute: number) => Math.round(((minute - start) / (end - start)) * (width - 4) * 10) / 10 + 2
  const y = (level: number) => Math.round((1 - level / 100) * (height - 4) * 10) / 10 + 2
  const segments: number[][][] = []
  for (const point of cache.curve.filter((p) => p[0] >= start && p[0] <= end)) {
    const current = segments[segments.length - 1]
    if (!current || point[0] - current[current.length - 1][0] > 60) segments.push([point])
    else current.push(point)
  }
  const line = segments.map((seg) => seg.map((p, i) => `${i ? 'L' : 'M'}${x(p[0])} ${y(p[1])}`).join(' ')).join(' ')
  const area = segments
    .filter((seg) => seg.length > 1)
    .map((seg) => `M${x(seg[0][0])} ${height} ${seg.map((p) => `L${x(p[0])} ${y(p[1])}`).join(' ')} L${x(seg[seg.length - 1][0])} ${height} Z`)
    .join(' ')
  const ticks: { at: number; text: string }[] = []
  const first = new Date(start * 60000)
  first.setMinutes(0, 0, 0)
  for (let at = first.getTime() + 3600000; at < end * 60000 - 2 * 3600000; at += 3600000) {
    const h = new Date(at).getHours()
    if (h % 6 === 0) ticks.push({ at: Math.round(at / 60000), text: `${h}:00` })
  }
  const labelW = z.s(44)
  return (
    <div className={`flex flex-col gap-[${z.s(2)}px]`}>
      <svg className={`w-[${width}px] h-[${height}px]`} viewBox={`0 0 ${width} ${height}`} fill="none">
        {[25, 50, 75].map((level) => (
          <path d={`M0 ${y(level)} H${width}`} stroke={t.grid} strokeWidth={1} strokeDasharray={t.high ? '2 6' : undefined} />
        ))}
        {ticks.map((tick) => (
          <path d={`M${x(tick.at)} 0 V${height}`} stroke={t.grid} strokeWidth={1} strokeDasharray={t.high ? '2 6' : undefined} />
        ))}
        {area && !t.high ? <path d={area} fill={t.bbSoft} /> : null}
        {line ? <path d={line} stroke={t.bb} strokeWidth={t.high ? 3 : 2.5} strokeLinejoin="round" strokeLinecap="round" /> : null}
      </svg>
      <div className={`relative h-[${z.s(15)}px]`}>
        {ticks.map((tick) => (
          <div className={`absolute top-0 left-[${Math.round(clamp(x(tick.at) - labelW / 2, 0, width - labelW))}px] w-[${labelW}px] flex justify-center`}>
            <span className={`text-[${z.s(11)}px] ${t.muted}`}>{tick.text}</span>
          </div>
        ))}
        <div className="absolute top-0 right-0">
          <span className={`text-[${z.s(11)}px] font-bold`}>Now</span>
        </div>
      </div>
    </div>
  )
}

function BatteryCard({ v, width, chart, grow, side }: { v: View; width: number; chart: number; grow?: boolean; side?: boolean }) {
  const { t, z, day, battery } = v
  const padding = z.s(14)
  const charged = day.charged || day.drained ? `+${day.charged} charged, -${day.drained} drained today` : 'Charges while you rest and sleep'
  // Beside: the number and the words on the left, the curve on the right, for
  // an upright panel with no height to spare.
  if (side) {
    const left = Math.round((width - 2 * padding) * 0.34)
    return (
      <div className={`flex gap-[${z.s(12)}px] rounded-[${z.s(16)}px] p-[${padding}px] ${t.card}`}>
        <div className={`w-[${left}px] shrink-0 flex flex-col gap-[${z.s(6)}px]`}>
          <Label v={v} icon="bolt" color={t.bb} text="Body Battery" />
          <span className={`text-[${z.s(52)}px] font-bold leading-none`}>{battery ? String(battery) : '-'}</span>
          {battery ? <span className={`text-[${z.s(16)}px] font-bold text-[${t.bb}]`}>{batteryWord(battery)}</span> : null}
          <span className={`text-[${z.s(12)}px] ${t.muted}`}>{charged}</span>
        </div>
        {v.cache.curve.length > 1 ? <Curve v={v} width={width - 2 * padding - left - z.s(12)} height={chart} /> : null}
      </div>
    )
  }
  return (
    <div className={`${grow ? 'flex-1 min-h-0 ' : ''}flex flex-col justify-between gap-[${z.s(8)}px] rounded-[${z.s(16)}px] p-[${padding}px] ${t.card}`}>
      <Label v={v} icon="bolt" color={t.bb} text="Body Battery" />
      <Big v={v} value={battery ? String(battery) : '-'} word={battery ? batteryWord(battery) : ''} color={t.bb} size={52} />
      {chart > z.s(24) && v.cache.curve.length > 1 ? <Curve v={v} width={width - 2 * padding} height={chart} /> : null}
      <span className={`text-[${z.s(13)}px] ${t.muted} truncate`}>{charged}</span>
    </div>
  )
}

function Tile({ v, children }: { v: View; children: any }) {
  const { t, z } = v
  return (
    <div className={`flex-1 min-w-0 min-h-0 flex flex-col justify-between gap-[${z.s(6)}px] rounded-[${z.s(16)}px] p-[${z.s(12)}px] ${t.card}`}>
      {children}
    </div>
  )
}

function StepsTile({ v }: { v: View }) {
  const { t, z, day, units } = v
  const goal = day.stepGoal
  const extra = [day.meters ? distanceText(day.meters, units) : '', day.floors ? `${Math.round(day.floors)} floors` : ''].filter(Boolean).join(', ')
  return (
    <Tile v={v}>
      <Label v={v} icon="steps" color={t.steps} text="Steps" right={goal ? `of ${grouped(goal)}` : ''} />
      <Big v={v} value={grouped(day.steps)} size={34} word={goal && day.steps >= goal ? 'Goal' : ''} color={t.steps} />
      {goal ? <Bar v={v} share={day.steps / goal} color={t.steps} /> : null}
      <span className={`text-[${z.s(12)}px] ${t.muted} truncate`}>{extra || 'No steps yet today'}</span>
    </Tile>
  )
}

// Last night's stages as one bar: deep, light, REM, awake. On a panel with no
// color the stages are told apart by height: deep full, REM half, light and
// awake empty.
function Stages({ v, night }: { v: View; night: Night }) {
  const { t, z } = v
  const total = night.deep + night.light + night.rem + night.awake
  if (!total) return null
  const parts = [
    { secs: night.deep, color: t.deep, h: '100%' },
    { secs: night.light, color: t.light, h: '100%' },
    { secs: night.rem, color: t.rem, h: '50%' },
    { secs: night.awake, color: t.awake, h: '100%' },
  ].filter((part) => part.secs > 0)
  return (
    <div className={`flex items-end h-[${z.s(10)}px] rounded-[${z.s(3)}px] overflow-hidden ${t.high ? 'border-2 border-black' : ''}`}>
      {parts.map((part) => (
        <div className={`w-[${percent(part.secs / total)}] h-[${t.high ? part.h : '100%'}] bg-[${part.color}]`} />
      ))}
    </div>
  )
}

function SleepTile({ v }: { v: View }) {
  const { t, z, night, today } = v
  if (!night)
    return (
      <Tile v={v}>
        <Label v={v} icon="moon" color={t.sleep} text="Sleep" />
        <span className={`text-[${z.s(14)}px] ${t.muted}`}>Last night is not in yet. It comes with the morning's sync.</span>
      </Tile>
    )
  const when = night.date === today ? (night.from && night.to ? `${night.from} - ${night.to}` : 'Last night') : `${whenText(night.date, today)} morning`
  return (
    <Tile v={v}>
      <Label v={v} icon="moon" color={t.sleep} text="Sleep" right={night.score ? 'score' : ''} />
      {night.score ? (
        <Big v={v} value={String(night.score)} word={sleepWord(night.quality)} color={t.sleep} size={34} />
      ) : (
        <Big v={v} value={hours(night.secs)} size={30} />
      )}
      <Stages v={v} night={night} />
      <span className={`text-[${z.s(12)}px] ${t.muted} truncate`}>{night.score ? `${hours(night.secs)}, ${when}` : when}</span>
    </Tile>
  )
}

// The week's HRV against the person's balanced range: the range a band on the
// track, the week's average a mark above it.
function HrvBand({ v, hrv, width }: { v: View; hrv: Hrv; width: number }) {
  const { t, z } = v
  if (!hrv.low || !hrv.high || !hrv.week) return null
  const lo = Math.min(hrv.low, hrv.week) * 0.8
  const hi = Math.max(hrv.high, hrv.week) * 1.2
  const x = (value: number) => Math.round(((value - lo) / (hi - lo)) * (width - 8)) + 4
  const h = z.s(16)
  const bar = z.s(6)
  const mark = x(hrv.week)
  return (
    <svg className={`w-[${width}px] h-[${h}px]`} viewBox={`0 0 ${width} ${h}`}>
      <rect x={2} y={h - bar - 1} width={width - 4} height={bar} rx={bar / 2} fill={t.high ? '#ffffff' : t.grid} stroke={t.high ? '#000000' : 'none'} strokeWidth={1.5} />
      <rect x={x(hrv.low)} y={h - bar - 1} width={Math.max(2, x(hrv.high) - x(hrv.low))} height={bar} fill={t.good} />
      <path d={`M${mark - z.s(5)} 0 L${mark + z.s(5)} 0 L${mark} ${h - bar - 2} Z`} fill={t.ink} />
    </svg>
  )
}

function HrvTile({ v, width }: { v: View; width: number }) {
  const { t, z, hrv, hrvNone, today } = v
  if (!hrv || (!hrv.night && !hrv.week))
    return (
      <Tile v={v}>
        <Label v={v} icon="pulse" color={t.good} text="HRV status" />
        <span className={`text-[${z.s(14)}px] ${t.muted}`}>
          {hrvNone ? 'No HRV from your watch: it does not measure it, or was not worn at night.' : 'Last night is not in yet.'}
        </span>
      </Tile>
    )
  const lastNight = hrv.date === today && hrv.night
  return (
    <Tile v={v}>
      <Label v={v} icon="pulse" color={t.good} text="HRV status" right={lastNight ? 'last night' : ''} />
      <Big v={v} value={String(lastNight ? hrv.night : hrv.week)} unit="ms" word={HRV_WORDS[hrv.status] || ''} color={hrvColor(t, hrv.status)} size={34} />
      <HrvBand v={v} hrv={hrv} width={width} />
      <span className={`text-[${z.s(12)}px] ${t.muted} truncate`}>{`7-day average ${hrv.week} ms`}</span>
    </Tile>
  )
}

function StressTile({ v }: { v: View }) {
  const { t, z, day } = v
  const [rest, low, medium, high] = day.shares.length === 4 ? day.shares : [0, 0, 0, 0]
  const parts = t.high
    ? [{ share: low + medium + high, color: '#000000' }]
    : [
        { share: rest, color: t.rest },
        { share: low, color: t.low },
        { share: medium, color: t.medium },
        { share: high, color: t.highStress },
      ]
  return (
    <Tile v={v}>
      <Label v={v} icon="gauge" color={t.medium} text="Stress" right={day.stress ? 'average' : ''} />
      <Big v={v} value={day.stress ? String(day.stress) : '-'} word={day.stress ? stressWord(day.stress) : ''} color={t.ink} size={34} />
      {rest + low + medium + high > 0 ? (
        <div className={`flex h-[${z.s(8)}px] rounded-full overflow-hidden ${t.track}`}>
          {parts.map((part) => <div className={`h-full w-[${percent(part.share)}] bg-[${part.color}]`} />)}
        </div>
      ) : null}
      <span className={`text-[${z.s(12)}px] ${t.muted} truncate`}>{rest ? `${Math.round(rest * 100)}% of the day at rest` : 'No stress readings yet today'}</span>
    </Tile>
  )
}

// The last seven days of steps, today last and lit, the goal as a line.
function WeekSteps({ v, height }: { v: View; height: number }) {
  const { t, z, days, today } = v
  const goal = v.day.stepGoal || Math.max(...days.map((day) => day.stepGoal))
  const most = Math.max(goal, ...days.map((day) => day.steps)) || 1
  const total = days.reduce((sum, day) => sum + day.steps, 0)
  const h = Math.max(z.s(20), height)
  return (
    <div className={`flex flex-col gap-[${z.s(4)}px]`}>
      <Label v={v} icon="steps" color={t.steps} text="The last 7 days" right={`${grouped(total)} steps`} />
      <div className={`relative h-[${h}px]`}>
        <div className={`flex items-end h-full gap-[${z.s(6)}px]`}>
          {days.map((day) => (
            <div className={`flex-1 h-[${Math.max(z.s(3), Math.round((day.steps / most) * h))}px] rounded-t-[${z.s(3)}px] ${
              day.date === today ? `bg-[${t.steps}]` : t.high ? 'bg-white border-2 border-black' : `bg-[${t.stepsSoft}]`
            }`} />
          ))}
        </div>
        {goal ? <div className={`absolute left-0 right-0 top-[${h - Math.round((goal / most) * h)}px] border-t-2 border-[${t.ink}]`} /> : null}
      </div>
      <div className={`flex gap-[${z.s(6)}px]`}>
        {days.map((day) => (
          <span className={`flex-1 text-center text-[${z.s(11)}px] ${day.date === today ? 'font-bold' : t.muted}`}>{letterOf(day.date)}</span>
        ))}
      </div>
    </div>
  )
}

function Minutes({ v }: { v: View }) {
  const { t, z, im } = v
  return (
    <div className={`flex-1 min-w-0 flex flex-col gap-[${z.s(4)}px]`}>
      <Label v={v} icon="flame" color={t.im} text="Intensity minutes" />
      <div className={`flex items-end gap-[${z.s(4)}px]`}>
        <span className={`text-[${z.s(24)}px] font-bold leading-none`}>{grouped(im.minutes)}</span>
        <span className={`text-[${z.s(13)}px] ${t.muted}`}>{`of ${grouped(im.goal)} this week`}</span>
      </div>
      <Bar v={v} share={im.minutes / (im.goal || 150)} color={t.im} />
    </div>
  )
}

function Resting({ v }: { v: View }) {
  const { t, z, day, rhrWeek } = v
  return (
    <div className={`flex-1 min-w-0 flex flex-col gap-[${z.s(4)}px]`}>
      <Label v={v} icon="heart" color={t.heart} text="Resting heart rate" />
      <div className={`flex items-end gap-[${z.s(4)}px]`}>
        <span className={`text-[${z.s(24)}px] font-bold leading-none`}>{day.rhr ? String(day.rhr) : '-'}</span>
        <span className={`text-[${z.s(13)}px] ${t.muted}`}>bpm</span>
      </div>
      <span className={`text-[${z.s(12)}px] ${t.muted} truncate`}>{rhrWeek ? `7-day average ${rhrWeek}` : ' '}</span>
    </div>
  )
}

function ActLine({ v, act }: { v: View; act: Act }) {
  const { units } = v
  return [whenText(act.day, v.today), act.meters >= 100 ? distanceText(act.meters, units) : '', act.secs ? stopwatch(act.secs) : '', act.hr ? `${act.hr} bpm` : '']
    .filter(Boolean)
    .join(', ')
}

function LastActivity({ v }: { v: View }) {
  const { t, z } = v
  const act = v.acts[0]
  return (
    <div className={`flex-1 min-w-0 flex flex-col gap-[${z.s(4)}px]`}>
      <Label v={v} icon={act ? kindOf(act.type) : 'run'} color={t.ink} text="Last activity" />
      {act ? (
        <div className="flex flex-col min-w-0">
          <span className={`text-[${z.s(16)}px] font-bold truncate`}>{act.name || 'Activity'}</span>
          <span className={`text-[${z.s(12)}px] ${t.muted} truncate`}>{ActLine({ v, act })}</span>
        </div>
      ) : (
        <span className={`text-[${z.s(13)}px] ${t.muted}`}>None recorded yet</span>
      )}
    </div>
  )
}

// The last activity alone, one row: an upright panel with no room for the list.
function LastRow({ v }: { v: View }) {
  const { t, z } = v
  const act = v.acts[0]
  if (!act) return null
  return (
    <div className={`flex items-center gap-[${z.s(10)}px] rounded-[${z.s(16)}px] px-[${z.s(12)}px] py-[${z.s(8)}px] ${t.card}`}>
      <Icon name={kindOf(act.type)} size={z.s(22)} />
      <div className="flex-1 min-w-0 flex flex-col">
        <span className={`text-[${z.s(15)}px] font-bold truncate`}>{act.name || 'Activity'}</span>
        <span className={`text-[${z.s(12)}px] ${t.muted} truncate`}>{ActLine({ v, act })}</span>
      </div>
    </div>
  )
}

function Activities({ v, whole }: { v: View; whole?: boolean }) {
  const { t, z } = v
  return (
    <div className={`${whole ? '' : 'flex-1 min-h-0 '}flex flex-col rounded-[${z.s(16)}px] px-[${z.s(12)}px] pt-[${z.s(10)}px] ${t.card}`}>
      <Label v={v} icon="run" color={t.ink} text="Recent activities" />
      {v.acts.length ? (
        <div className={whole ? '' : 'flex-1 min-h-0 overflow-y-auto'}>
          <div className="flex flex-col">
            {v.acts.map((act) => (
              <div className={`flex items-center gap-[${z.s(10)}px] py-[${z.s(7)}px] ${t.line}`}>
                <Icon name={kindOf(act.type)} size={z.s(20)} />
                <div className="flex-1 min-w-0 flex flex-col">
                  <span className={`text-[${z.s(15)}px] font-bold truncate`}>{act.name || 'Activity'}</span>
                  <span className={`text-[${z.s(12)}px] ${t.muted} truncate`}>{ActLine({ v, act })}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : (
        <span className={`py-[${z.s(12)}px] text-[${z.s(14)}px] ${t.muted}`}>No activities recorded yet.</span>
      )}
    </div>
  )
}

function card(v: View, children: any, extra = '') {
  const { t, z } = v
  return <div className={`flex gap-[${z.s(14)}px] rounded-[${z.s(16)}px] p-[${z.s(12)}px] ${t.card} ${extra}`}>{children}</div>
}

// ---------------------------------------------------------------- the layouts

// A wide panel: Body Battery and the week on the left, four tiles and a row of
// the week's minutes, resting heart rate and the last activity on the right.
function wide(v: View) {
  const { t, z, W, H } = v
  const P = z.s(16), G = z.s(12)
  const E = Math.max(P, v.clear)
  const inner = W - 2 * P
  const leftW = Math.round((inner - G) * 0.36)
  const tileW = Math.round((inner - G - leftW - G) / 2) - 2 * z.s(12)
  const bottom = z.s(108)
  const main = H - 2 * E - z.s(40) - 2 * G - bottom - (v.problem ? z.s(46) + G : 0)
  const chart = main - 2 * z.s(14) - z.s(18) - z.s(54) - z.s(16) - z.s(15) - 4 * z.s(8)
  return (
    <div className={`flex flex-col w-full h-full gap-[${G}px] px-[${P}px] py-[${E}px] ${t.page}`}>
      <Header v={v} inset={E - P} />
      {v.problem ? <Banner t={t} z={z} text={v.problem} /> : null}
      <div className={`flex-1 min-h-0 flex gap-[${G}px]`}>
        <div className={`w-[${leftW}px] shrink-0 flex flex-col gap-[${G}px]`}>
          <BatteryCard v={v} width={leftW} chart={chart} grow />
          <div className={`h-[${bottom}px] shrink-0 rounded-[${z.s(16)}px] p-[${z.s(12)}px] ${t.card}`}>
            <WeekSteps v={v} height={bottom - 2 * z.s(12) - z.s(18) - z.s(15) - 2 * z.s(4)} />
          </div>
        </div>
        <div className={`flex-1 min-w-0 flex flex-col gap-[${G}px]`}>
          <div className={`flex-1 min-h-0 flex gap-[${G}px]`}>
            <StepsTile v={v} />
            <SleepTile v={v} />
          </div>
          <div className={`flex-1 min-h-0 flex gap-[${G}px]`}>
            <HrvTile v={v} width={tileW} />
            <StressTile v={v} />
          </div>
          {card(v, [<Minutes v={v} />, <Resting v={v} />, <LastActivity v={v} />], `h-[${bottom}px] shrink-0 items-center`)}
        </div>
      </div>
    </div>
  )
}

// A landscape panel too short for the rows under the tiles (a 4.2" e-paper,
// a 2.8" LCD on its side): Body Battery and the four tiles.
function short(v: View) {
  const { t, z, W, H } = v
  const P = z.s(10), G = z.s(8)
  const E = Math.max(P, v.clear)
  const inner = W - 2 * P
  const leftW = Math.round((inner - G) * 0.38)
  const tileW = Math.round((inner - G - leftW - G) / 2) - 2 * z.s(12)
  const chart = H - 2 * E - z.s(32) - G - 2 * z.s(14) - z.s(18) - z.s(54) - z.s(16) - z.s(15) - 4 * z.s(8) - (v.problem ? z.s(46) + G : 0)
  return (
    <div className={`flex flex-col w-full h-full gap-[${G}px] px-[${P}px] py-[${E}px] ${t.page}`}>
      <Header v={v} compact inset={E - P} />
      {v.problem ? <Banner t={t} z={z} text={v.problem} /> : null}
      <div className={`flex-1 min-h-0 flex gap-[${G}px]`}>
        <div className={`w-[${leftW}px] shrink-0 flex flex-col`}>
          <BatteryCard v={v} width={leftW} chart={chart} grow />
        </div>
        <div className={`flex-1 min-w-0 flex flex-col gap-[${G}px]`}>
          <div className={`flex-1 min-h-0 flex gap-[${G}px]`}>
            <StepsTile v={v} />
            <SleepTile v={v} />
          </div>
          <div className={`flex-1 min-h-0 flex gap-[${G}px]`}>
            <HrvTile v={v} width={tileW} />
            <StressTile v={v} />
          </div>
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
  const cardW = W - 2 * P
  const tileW = Math.round((cardW - G) / 2) - 2 * z.s(12)
  const tileH = z.s(roomy || small ? 132 : 118)
  const tiles = (
    <div className={`flex flex-col gap-[${G}px]`}>
      <div className={`h-[${tileH}px] flex gap-[${G}px]`}>
        <StepsTile v={v} />
        <SleepTile v={v} />
      </div>
      <div className={`h-[${tileH}px] flex gap-[${G}px]`}>
        <HrvTile v={v} width={tileW} />
        <StressTile v={v} />
      </div>
    </div>
  )
  const week = (
    <div className={`rounded-[${z.s(16)}px] p-[${z.s(12)}px] ${t.card}`}>
      <WeekSteps v={v} height={z.s(roomy || small ? 56 : 40)} />
    </div>
  )
  const row = card(v, [<Minutes v={v} />, <Resting v={v} />])
  if (small)
    return (
      <div className={`flex flex-col w-full h-full gap-[${G}px] px-[${P}px] py-[${E}px] ${t.page}`}>
        <Header v={v} compact={z.small} inset={E - P} />
        <div className="flex-1 min-h-0 overflow-y-auto">
          <div className={`flex flex-col gap-[${G}px]`}>
            {v.problem ? <Banner t={t} z={z} text={v.problem} /> : null}
            <BatteryCard v={v} width={cardW} chart={z.s(84)} />
            {tiles}
            {week}
            {row}
            <Activities v={v} whole />
          </div>
        </div>
      </div>
    )
  return (
    <div className={`flex flex-col w-full h-full gap-[${G}px] px-[${P}px] py-[${E}px] ${t.page}`}>
      <Header v={v} inset={E - P} />
      {v.problem ? <Banner t={t} z={z} text={v.problem} /> : null}
      {roomy ? <BatteryCard v={v} width={cardW} chart={Math.round(H * 0.13)} /> : <BatteryCard v={v} width={cardW} chart={z.s(104)} side />}
      {tiles}
      {week}
      {row}
      {roomy ? <Activities v={v} /> : <LastRow v={v} />}
    </div>
  )
}

// A round panel, a watch face: Body Battery as a ring along the rim and large
// in the middle, steps, sleep and stress under it, HRV and resting heart rate
// in the arc at the bottom.
function round(v: View) {
  const { t, z, W, H, day, night, hrv, battery } = v
  const cx = W / 2, cy = H / 2, R = Math.min(W, H) / 2
  const chord = (dy: number) => Math.floor(2 * Math.sqrt(Math.max(0, (R - 16) ** 2 - dy * dy)))
  const rr = R - 9
  const share = clamp(battery / 100, 0, 1)
  const a = share * 2 * Math.PI
  const arc = share >= 1
    ? `M ${cx} ${cy - rr} A ${rr} ${rr} 0 1 1 ${cx} ${cy + rr} A ${rr} ${rr} 0 1 1 ${cx} ${cy - rr}`
    : `M ${cx} ${cy - rr} A ${rr} ${rr} 0 ${share > 0.5 ? 1 : 0} 1 ${(cx + rr * Math.sin(a)).toFixed(1)} ${(cy - rr * Math.cos(a)).toFixed(1)}`
  const at = (dy: number, h: number, inner: any, extra = '') => {
    const w = chord(Math.abs(dy) > Math.abs(dy + h) ? dy : dy + h)
    return <div className={`absolute left-[${Math.round(cx - w / 2)}px] top-[${Math.round(cy + dy)}px] w-[${w}px] h-[${h}px] flex justify-center items-center ${extra}`}>{inner}</div>
  }
  const top = Math.round(R * 0.62)
  const stat = (icon: string, color: string, value: string, label: string) => (
    <div className="flex-1 min-w-0 flex flex-col items-center">
      <Icon name={icon} size={z.s(20)} color={color} />
      <span className={`text-[${z.s(22)}px] font-bold leading-tight`}>{value}</span>
      <span className={`text-[${z.s(12)}px] ${t.muted}`}>{label}</span>
    </div>
  )
  const lastNight = hrv && hrv.date === v.today && hrv.night ? hrv.night : 0
  const bottom = [
    lastNight ? `HRV ${lastNight} ms, ${(HRV_WORDS[hrv!.status] || '').toLowerCase()}` : hrv && hrv.week ? `HRV ${hrv.week} ms a night this week` : '',
    day.rhr ? `Resting ${day.rhr} bpm` : '',
  ].filter(Boolean)
  return (
    <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
      <svg className={`absolute left-0 top-0 w-[${W}px] h-[${H}px]`} viewBox={`0 0 ${W} ${H}`} fill="none" strokeWidth={12} strokeLinecap="round">
        <circle cx={cx} cy={cy} r={rr} stroke={t.high ? '#ffffff' : t.bbSoft} />
        {t.high ? <circle cx={cx} cy={cy} r={rr} stroke="#000000" strokeWidth={2} /> : null}
        {share > 0 ? <path d={arc} stroke={t.bb} /> : null}
      </svg>
      {at(-top, z.s(22), (
        <div className={`flex items-center gap-[${z.s(6)}px] text-[${z.s(15)}px] ${t.muted}`}>
          <Icon name="bolt" size={z.s(17)} color={t.bb} />
          <span>Body Battery</span>
        </div>
      ))}
      {at(-top + z.s(26), z.s(70), <span className={`text-[${z.s(68)}px] font-bold leading-none`}>{battery ? String(battery) : '-'}</span>)}
      {at(-top + z.s(98), z.s(20), (
        <span className={`text-[${z.s(15)}px] font-bold text-[${t.bb}]`}>{battery ? batteryWord(battery) : v.synced ? '' : 'Not synced yet today'}</span>
      ))}
      {v.problem
        ? at(Math.round(R * 0.08), z.s(80), <Banner t={t} z={z} text={v.problem} />, 'px-[8px]')
        : at(Math.round(R * 0.06), z.s(68), (
            <div className={`flex w-full gap-[${z.s(4)}px]`}>
              {stat('steps', t.steps, grouped(day.steps), 'steps')}
              {stat('moon', t.sleep, night ? (night.score ? String(night.score) : hours(night.secs)) : '-', night && night.score ? 'sleep' : 'sleep')}
              {stat('gauge', t.medium, day.stress ? String(day.stress) : '-', 'stress')}
            </div>
          ))}
      {bottom.length ? at(Math.round(R * 0.48), z.s(20), <span className={`text-[${z.s(13)}px] truncate`}>{bottom[0]}</span>) : null}
      {bottom.length > 1 ? at(Math.round(R * 0.48) + z.s(20), z.s(20), <span className={`text-[${z.s(13)}px] ${t.muted} truncate`}>{bottom[1]}</span>) : null}
    </div>
  )
}

// ---------------------------------------------------------------- the screens before the dashboard

type Fit = { tight?: boolean; round?: { W: number; H: number }; corner?: number }

function keyScreen(t: Theme, z: Sizes, fit: Fit, s: Settings, problem: string) {
  return (
    <SetupScreen t={t} z={z} {...fit} icon="watch" title="Connect Garmin" problem={problem}
      intro="It reads your day with a key you make on Garmin Connect, once."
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
    <SetupScreen t={t} z={z} {...fit} icon="alert" title="No health data yet" problem={problem}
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

  if (!cache) return troubleScreen(t, z, fit, problem || 'Reading your day from Garmin Connect...')

  const today = dayOf(now)
  const known = cache.days.find((day) => day.date === today)
  const days: Day[] = []
  for (let i = 6; i >= 0; i--) {
    const date = addDays(today, -i)
    days.push(cache.days.find((day) => day.date === date) || BLANK(date))
  }
  const day = known || BLANK(today)
  const lastPoint = cache.curve.length ? cache.curve[cache.curve.length - 1] : null
  const nights = cache.nights.filter((night) => night.secs > 0 && night.date <= today)
  const hrvs = cache.hrv.filter((h) => (h.night || h.week) && h.date <= today)
  const resting = days.filter((d) => d.rhr > 0)
  const v: View = {
    // Clear of the glass's rounded corners (context.cornerRadius,
    // docs/scene-guide.md "Rounded corners"): each layout keeps the page that
    // far from its top and bottom edges, and its header from the sides.
    t, z, W, H, clear: Math.ceil((context?.cornerRadius || 0) * 0.35), now, cache, problem, today, day, days,
    units: cache.units || 'metric',
    synced: !!known && (known.steps > 0 || known.bb > 0 || known.until !== ''),
    night: nights.length ? nights[nights.length - 1] : null,
    hrv: hrvs.length ? hrvs[hrvs.length - 1] : null,
    hrvNone: !!cache.hrvNone,
    battery: day.bb || (lastPoint && now / 60000 - lastPoint[0] < 6 * 60 ? lastPoint[1] : 0),
    im: weekMinutes(cache.days, today, cache.weekStart || 'monday'),
    rhrWeek: resting.length ? Math.round(resting.reduce((sum, d) => sum + d.rhr, 0) / resting.length) : 0,
    acts: cache.acts.slice(0, 5),
  }
  if (isRound) return round(v)
  if (W >= H * 1.3 && W >= 640 && H >= 380) return wide(v)
  if (W > H) return short(v)
  return tall(v)
}
