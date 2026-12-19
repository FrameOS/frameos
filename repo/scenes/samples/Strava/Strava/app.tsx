// @name Strava
// @background #f7f5f2
// @refresh 1800
// A week of training at a glance, from Strava: this week's distance and time
// against a weekly goal, the last eight weeks as bars, the year's totals and
// the last few activities, for one sport (running, cycling or swimming).
//
// The frame asks Strava every half hour (the scene's refresh interval), and
// only for what changed: the activities since the newest it has (every
// activity of the eight weeks every six hours, so an edit or a delete shows
// too) and the year's totals when something is new. That is a request or
// two a read, far inside the limits of a Strava app (100 every 15 minutes,
// 1,000 a day), which it reads off every answer and waits out. The last read
// is kept on the frame's disk and stays up through a lost network.
//
// strava.ts signs in and talks to Strava, training.ts keeps the activities
// and works out the weeks and the words, ui.tsx has the looks and the setup
// screens.
import { authorizeUrl, newRender, readAuth, session, settingsOf, slowDown, waitUntil } from './strava'
import type { Settings } from './strava'
import {
  METERS, NOUNS, TITLES, WEEKS, distance, distanceText, grouped, hours, isSport, pace, readCache, refresh, shortDate, sportOf,
  todayOf, weeksOf, whenText,
} from './training'
import type { Activity, Cache, Sport, Total, Units, Week } from './training'
import { Banner, BigButton, Icon, SetupScreen, clamp, sizesOf, themeOf } from './ui'
import type { Sizes, Theme } from './ui'

const readAgain = () => frameos.remember('force', true)

// ---------------------------------------------------------------- parts

type View = {
  // clear: how far in from both edges a thing at a corner keeps clear of the
  // glass's rounded corners, 0 on square glass.
  t: Theme; z: Sizes; W: number; H: number; clear: number; cache: Cache; problem: string; sport: Sport; units: Units
  goal: number; weeks: Week[]; recent: Activity[]; ytd: Total; ytdShort: boolean; small: boolean
}

const noun = (sport: Sport, count: number) => `${grouped(count)} ${NOUNS[sport][count === 1 ? 0 : 1]}`
const climb = (meters: number, units: Units) => (units === 'mi' ? `${grouped(Math.round(meters * 3.28084))} ft` : `${grouped(Math.round(meters))} m`)
const clockOf = (at: number) => {
  const d = new Date(at)
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`
}
function weekRange(start: number) {
  const first = shortDate(start)
  const last = shortDate(start + 6)
  return first.split(' ')[0] === last.split(' ')[0] ? `${first} - ${last.split(' ')[1]}` : `${first} - ${last}`
}

function Header({ v, compact, inset = 0 }: { v: View; compact?: boolean; inset?: number }) {
  const { t, z, sport, weeks, cache } = v
  return (
    <div className={`flex items-center gap-[${z.s(12)}px]${inset > 0 ? ` px-[${inset}px]` : ''}`}>
      <div className={`w-[${z.s(compact ? 34 : 42)}px] h-[${z.s(compact ? 34 : 42)}px] shrink-0 rounded-full flex items-center justify-center ${t.badge}`}>
        <Icon name={sport} size={z.s(compact ? 20 : 26)} />
      </div>
      <div className="flex-1 min-w-0 flex flex-col">
        <span className={`text-[${z.s(compact ? 18 : 22)}px] font-bold leading-tight truncate`}>{TITLES[sport]}</span>
        <span className={`text-[${z.s(13)}px] ${t.muted} truncate`}>{`This week, ${weekRange(weeks[WEEKS - 1].start)}`}</span>
      </div>
      {compact ? null : <span className={`text-[${z.s(12)}px] ${t.muted}`}>{`Updated ${clockOf(cache.at)}`}</span>}
      <div className={`w-[${z.s(40)}px] h-[${z.s(40)}px] shrink-0 rounded-full flex items-center justify-center ${t.button}`} onClick={readAgain}>
        <Icon name="refresh" size={z.s(20)} />
      </div>
    </div>
  )
}

// This week: the distance, large, against the goal, with the time, how many
// and how far to go.
function WeekBlock({ v, big }: { v: View; big: number }) {
  const { t, z, sport, units, goal } = v
  const week = v.weeks[WEEKS - 1]
  const swim = sport === 'swim'
  const d = distance(week.d, units, swim)
  const share = goal ? clamp(week.d / goal, 0, 1) : 0
  const left = goal - week.d
  return (
    <div className={`flex flex-col gap-[${z.s(10)}px]`}>
      <div className={`flex items-end gap-[${z.s(8)}px]`}>
        <span className={`text-[${z.s(big)}px] font-bold leading-none`}>{d.value}</span>
        <span className={`text-[${z.s(big * 0.38)}px] pb-[${z.s(big * 0.06)}px] ${t.muted}`}>{d.unit}</span>
        <div className="flex-1" />
        {goal ? <span className={`text-[${z.s(15)}px] pb-[${z.s(big * 0.06)}px] ${t.muted}`}>{`of ${distanceText(goal, units, swim, true)}`}</span> : null}
      </div>
      {goal ? (
        <div className={`h-[${z.s(12)}px] rounded-full ${t.track}`}>
          <div className={`h-full w-[${Math.round(share * 1000) / 10}%] min-w-[${z.s(12)}px] rounded-full ${t.fill}`} />
        </div>
      ) : null}
      <div className={`flex items-center gap-[${z.s(14)}px] text-[${z.s(15)}px]`}>
        <span className="flex items-center gap-[4px]">
          <Icon name="clock" size={z.s(16)} />
          {hours(week.t)}
        </span>
        <span>{noun(sport, week.count)}</span>
        <div className="flex-1" />
        {goal ? (
          <span className={`font-bold ${t.accent}`}>{left > 0 ? `${distanceText(left, units, swim)} to go` : 'Goal reached'}</span>
        ) : week.e && !swim ? (
          <span className={t.muted}>{`${climb(week.e, units)} up`}</span>
        ) : null}
      </div>
    </div>
  )
}

// The last eight weeks, this one last and lit, with the goal as a line.
function Bars({ v, height, ends }: { v: View; height: number; ends?: boolean }) {
  const { t, z, weeks, goal } = v
  const most = Math.max(goal, ...weeks.map((week) => week.d)) || 1
  const h = Math.max(20, height)
  const gap = z.s(6)
  return (
    <div className={`flex flex-col gap-[${z.s(4)}px]`}>
      <div className={`relative h-[${h}px]`}>
        <div className={`flex items-end h-full gap-[${gap}px]`}>
          {weeks.map((week, i) => (
            <div className={`flex-1 h-[${Math.max(z.s(3), Math.round((week.d / most) * h))}px] rounded-t-[${z.s(4)}px] ${i === WEEKS - 1 ? t.barNow : t.barOld}`} />
          ))}
        </div>
        {goal ? <div className={`absolute left-0 right-0 top-[${h - Math.round((goal / most) * h)}px] ${t.goal}`} /> : null}
      </div>
      {ends ? (
        <div className={`flex justify-between text-[${z.s(11)}px]`}>
          <span className={t.muted}>{shortDate(weeks[0].start)}</span>
          <span className="font-bold">{shortDate(weeks[WEEKS - 1].start)}</span>
        </div>
      ) : (
        <div className={`flex gap-[${gap}px]`}>
          {weeks.map((week, i) => (
            <span className={`flex-1 min-w-0 text-center text-[${z.s(11)}px] truncate ${i === WEEKS - 1 ? 'font-bold' : t.muted}`}>
              {shortDate(week.start)}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}

// The year so far, as Strava counts it.
function YearBlock({ v, compact }: { v: View; compact?: boolean }) {
  const { t, z, sport, units, ytd, cache } = v
  const d = distance(ytd.d, units)
  return (
    <div className={`flex flex-col gap-[${z.s(4)}px] rounded-[${z.s(16)}px] p-[${z.s(compact ? 10 : 14)}px] ${t.card}`}>
      <span className={`text-[${z.s(13)}px] font-bold ${t.muted}`}>{`${cache.year} so far`}</span>
      <div className={`flex items-end flex-wrap gap-x-[${z.s(14)}px] gap-y-[${z.s(2)}px]`}>
        <span className={`text-[${z.s(compact ? 22 : 30)}px] font-bold leading-none`}>{`${d.value} ${d.unit}`}</span>
        <span className={`text-[${z.s(14)}px]`}>{noun(sport, ytd.count)}</span>
        <span className={`text-[${z.s(14)}px]`}>{hours(ytd.t)}</span>
        {sport !== 'swim' && ytd.e ? <span className={`text-[${z.s(14)}px]`}>{`${climb(ytd.e, units)} up`}</span> : null}
      </div>
      {v.ytdShort && !compact ? (
        <span className={`text-[${z.s(11)}px] ${t.muted}`}>Strava's totals count only activities everyone can see.</span>
      ) : null}
    </div>
  )
}

function RecentRow({ v, act, today }: { v: View; act: Activity; today: string }) {
  const { t, z, units, sport } = v
  return (
    <div className={`flex items-center gap-[${z.s(10)}px] py-[${z.s(7)}px] pr-[${z.s(10)}px] ${t.line}`}>
      <div className="flex-1 min-w-0 flex flex-col">
        <span className={`text-[${z.s(15)}px] font-bold truncate`}>{act.name || TITLES[sport]}</span>
        <span className={`text-[${z.s(12)}px] ${t.muted} truncate`}>{`${whenText(act.day, today)}, ${hours(act.t)}`}</span>
      </div>
      <div className="flex flex-col items-end shrink-0">
        <span className={`text-[${z.s(15)}px] font-bold`}>{distanceText(act.d, units, act.sport === 'Swim')}</span>
        <span className={`text-[${z.s(12)}px] ${t.muted}`}>{pace(act, units)}</span>
      </div>
    </div>
  )
}

function Recent({ v, today, whole }: { v: View; today: string; whole?: boolean }) {
  const { t, z, sport } = v
  return (
    <div className={`${whole ? '' : 'flex-1 min-h-0 '}flex flex-col rounded-[${z.s(16)}px] px-[${z.s(whole ? 10 : 14)}px] pt-[${z.s(10)}px] ${t.card}`}>
      <span className={`text-[${z.s(13)}px] font-bold ${t.muted}`}>{`Recent ${NOUNS[sport][1]}`}</span>
      {v.recent.length ? (
        <div className={whole ? '' : 'flex-1 min-h-0 overflow-y-auto'}>
          <div className="flex flex-col">
            {v.recent.map((act) => <RecentRow v={v} act={act} today={today} />)}
          </div>
        </div>
      ) : (
        <span className={`py-[${z.s(12)}px] text-[${z.s(14)}px] ${t.muted}`}>{`No ${NOUNS[sport][1]} in the last ${WEEKS} weeks.`}</span>
      )}
    </div>
  )
}

// ---------------------------------------------------------------- the layouts

// A wide panel: this week and the weeks on the left, the year and the last
// activities on the right.
function wide(v: View, today: string) {
  const { t, z, H } = v
  const chart = Math.round(H * (H < 400 ? 0.2 : 0.34)) - (v.problem ? z.s(50) : 0)
  const P = z.s(16)
  const E = Math.max(P, v.clear)
  return (
    <div className={`flex flex-col w-full h-full gap-[${z.s(12)}px] px-[${P}px] py-[${E}px] ${t.page}`}>
      <Header v={v} inset={E - P} />
      {v.problem ? <Banner t={t} z={z} text={v.problem} /> : null}
      <div className={`flex-1 min-h-0 flex gap-[${z.s(12)}px]`}>
        <div className={`w-[54%] shrink-0 flex flex-col justify-between rounded-[${z.s(16)}px] p-[${z.s(16)}px] ${t.card}`}>
          <WeekBlock v={v} big={54} />
          <Bars v={v} height={chart} />
        </div>
        <div className={`flex-1 min-w-0 flex flex-col gap-[${z.s(12)}px]`}>
          <YearBlock v={v} />
          <Recent v={v} today={today} />
        </div>
      </div>
    </div>
  )
}

// A tall panel: the same, stacked. A small or square one (a 2.8" LCD, a
// 4.2" e-paper, a 4" square) scrolls under its header, a finger or the
// frame's keys away.
function tall(v: View, today: string) {
  const { t, z, H, small } = v
  const chart = Math.round(H * (small ? 0.15 : 0.17)) - (v.problem && !small ? z.s(50) : 0)
  const P = z.s(small ? 10 : H < z.s(640) ? 14 : 16)
  const E = Math.max(P, v.clear)
  if (small || H < z.s(640))
    return (
      <div className={`flex flex-col w-full h-full gap-[${z.s(8)}px] px-[${P}px] py-[${E}px] ${t.page}`}>
        <Header v={v} compact={small} inset={E - P} />
        <div className="flex-1 min-h-0 overflow-y-auto">
          <div className={`flex flex-col gap-[${z.s(8)}px]`}>
            {v.problem ? <Banner t={t} z={z} text={v.problem} /> : null}
            <div className={`flex flex-col gap-[${z.s(12)}px] rounded-[${z.s(16)}px] p-[${z.s(small ? 10 : 14)}px] ${t.card}`}>
              <WeekBlock v={v} big={small ? 44 : 54} />
              <Bars v={v} height={Math.max(z.s(48), chart)} ends={small} />
            </div>
            <YearBlock v={v} compact={small} />
            <Recent v={v} today={today} whole />
          </div>
        </div>
      </div>
    )
  return (
    <div className={`flex flex-col w-full h-full gap-[${z.s(small ? 8 : 12)}px] px-[${P}px] py-[${E}px] ${t.page}`}>
      <Header v={v} compact={small} inset={E - P} />
      {v.problem ? <Banner t={t} z={z} text={v.problem} /> : null}
      <div className={`flex flex-col gap-[${z.s(14)}px] rounded-[${z.s(16)}px] p-[${z.s(small ? 10 : 16)}px] ${t.card}`}>
        <WeekBlock v={v} big={small ? 44 : 54} />
        <Bars v={v} height={chart} ends={small} />
      </div>
      <YearBlock v={v} compact={small} />
      <Recent v={v} today={today} />
    </div>
  )
}

// A round panel: the week's share of the goal as a ring along the rim, the
// distance in the middle, the weeks as bars under it, the last activity and
// the year in the arc at the bottom.
function round(v: View, today: string) {
  const { t, z, W, H, sport, units, goal } = v
  const cx = W / 2, cy = H / 2, R = Math.min(W, H) / 2
  const chord = (dy: number) => Math.floor(2 * Math.sqrt(Math.max(0, (R - 14) ** 2 - dy * dy)))
  const week = v.weeks[WEEKS - 1]
  const swim = sport === 'swim'
  const d = distance(week.d, units, swim)
  const share = goal ? clamp(week.d / goal, 0, 1) : 0
  const rr = R - 8
  const a = share * 2 * Math.PI
  const arc = share >= 1
    ? `M ${cx} ${cy - rr} A ${rr} ${rr} 0 1 1 ${cx} ${cy + rr} A ${rr} ${rr} 0 1 1 ${cx} ${cy - rr}`
    : `M ${cx} ${cy - rr} A ${rr} ${rr} 0 ${share > 0.5 ? 1 : 0} 1 ${(cx + rr * Math.sin(a)).toFixed(1)} ${(cy - rr * Math.cos(a)).toFixed(1)}`
  const top = Math.round(R * 0.66)
  const barsTop = Math.round(R * 0.14)
  const barsH = Math.round(R * 0.3)
  const barsW = Math.round(chord(barsTop + barsH) * 0.86)
  const lineAt = (dy: number) => {
    const w = chord(dy + 18)
    return `absolute left-[${Math.round(cx - w / 2)}px] top-[${Math.round(cy + dy)}px] w-[${w}px] flex justify-center`
  }
  const last = v.recent[0]
  const ytd = distance(v.ytd.d, units)
  return (
    <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
      <svg className={`absolute left-0 top-0 w-[${W}px] h-[${H}px]`} viewBox={`0 0 ${W} ${H}`} fill="none" strokeWidth={10} strokeLinecap="round">
        <circle cx={cx} cy={cy} r={rr} stroke={t.ringTrack} />
        {t.high ? <circle cx={cx} cy={cy} r={rr} stroke="#000000" strokeWidth={2} /> : null}
        {share > 0 ? <path d={arc} stroke={t.ring} /> : null}
      </svg>
      <div className={`absolute left-[${Math.round(cx - chord(top) / 2)}px] top-[${Math.round(cy - top)}px] w-[${chord(top)}px] flex flex-col items-center gap-[${z.s(4)}px]`}>
        <div className={`flex items-center gap-[${z.s(6)}px] text-[${z.s(15)}px] ${t.muted}`}>
          <Icon name={sport} size={z.s(18)} />
          <span>This week</span>
        </div>
        <div className={`flex items-end gap-[${z.s(6)}px]`}>
          <span className={`text-[${z.s(64)}px] font-bold leading-none`}>{d.value}</span>
          <span className={`text-[${z.s(22)}px] pb-[${z.s(5)}px] ${t.muted}`}>{d.unit}</span>
        </div>
        <span className={`text-[${z.s(15)}px] ${goal && week.d >= goal ? `font-bold ${t.accent}` : t.muted}`}>
          {goal ? (week.d >= goal ? 'Goal reached' : `of ${distanceText(goal, units, swim, true)}`) : noun(sport, week.count)}
        </span>
        <span className={`text-[${z.s(15)}px]`}>{goal ? `${hours(week.t)}, ${noun(sport, week.count)}` : hours(week.t)}</span>
      </div>
      <div className={`absolute left-[${Math.round(cx - barsW / 2)}px] top-[${Math.round(cy + barsTop)}px] w-[${barsW}px] h-[${barsH}px] flex items-end gap-[${z.s(5)}px]`}>
        {v.weeks.map((w, i) => {
          const most = Math.max(goal, ...v.weeks.map((x) => x.d)) || 1
          return <div className={`flex-1 h-[${Math.max(3, Math.round((w.d / most) * barsH))}px] rounded-t-[3px] ${i === WEEKS - 1 ? t.barNow : t.barOld}`} />
        })}
      </div>
      {v.problem ? (
        <div className={`absolute left-[${Math.round(cx - chord(R * 0.72) / 2)}px] top-[${Math.round(cy + R * 0.48)}px] w-[${chord(R * 0.72)}px]`}>
          <Banner t={t} z={z} text={v.problem} />
        </div>
      ) : last ? (
        <div className={lineAt(Math.round(R * 0.5))}>
          <span className={`text-[${z.s(13)}px] truncate`}>
            {`${whenText(last.day, today)}: ${distanceText(last.d, units, swim)}, ${pace(last, units)}`}
          </span>
        </div>
      ) : null}
      {v.problem ? null : (
        <div className={lineAt(Math.round(R * 0.5) + z.s(20))}>
          <span className={`text-[${z.s(13)}px] ${t.muted} truncate`}>{`${v.cache.year}: ${ytd.value} ${ytd.unit}, ${noun(sport, v.ytd.count)}`}</span>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------- the screens before the dashboard

type Fit = { tight?: boolean; round?: { W: number; H: number }; corner?: number }

function setupScreen(t: Theme, z: Sizes, fit: Fit) {
  return (
    <SetupScreen t={t} z={z} {...fit} icon="run" title="Connect Strava"
      intro="This dashboard reads your training through a Strava API app of your own. It takes a few minutes, once."
      steps={[
        {
          head: 'Make a Strava API app',
          text: 'On strava.com/settings/api, create an app: any name, category and website, and this Authorization Callback Domain:',
          code: 'localhost',
        },
        {
          head: 'Copy its keys into this scene',
          text: "Copy the app's Client ID and Client Secret into this scene's settings, and save.",
        },
        {
          head: 'Sign in',
          text: 'Then this screen turns into a Sign in button.',
        },
      ]}
      note="Strava asks for a subscription to make an API app. A new app lets only its owner sign in, which is all this frame needs." />
  )
}

function signInScreen(t: Theme, z: Sizes, fit: Fit, s: Settings, problem: string) {
  return (
    <SetupScreen t={t} z={z} {...fit} icon="key" title="Sign in to Strava" problem={problem}
      intro="Let this frame read your activities."
      steps={[
        {
          head: 'Tap Sign in',
          text: "Scan its QR code with your phone (the editor's preview opens a tab instead), log in to Strava and press Authorize, with \"View data about your activities\" ticked.",
        },
        {
          head: 'Copy the address',
          text: 'The browser then fails to open a page. That is expected: copy its whole address, which starts with',
          code: `${s.redirectUri}?`,
        },
        {
          head: 'Paste it into Sign-in address',
          text: "In this scene's settings, and save. The frame signs in with it and stays signed in.",
        },
      ]}
      action={<BigButton t={t} z={z} icon="link" label="Sign in" href={authorizeUrl(s)} />} />
  )
}

function troubleScreen(t: Theme, z: Sizes, fit: Fit, problem: string) {
  return (
    <SetupScreen t={t} z={z} {...fit} icon="alert" title="No training yet" problem={problem}
      intro="" steps={[{ head: 'The frame tries again', text: 'On its own in a minute or two, or now with Try again.' }]}
      action={<BigButton t={t} z={z} icon="refresh" label="Try again" onClick={readAgain} />} />
  )
}

// ---------------------------------------------------------------- the scene

const ZERO: Total = { count: 0, d: 0, t: 0, e: 0 }

export function get(app, context) {
  const W = context?.imageWidth ?? app.frame.width
  const H = context?.imageHeight ?? app.frame.height
  const isRound = context?.round === true
  const t = themeOf(app)
  const now = Date.now()
  const z = sizesOf(W, H)
  // A tall panel sets the setup screens a little larger: its height has the room.
  const zSetup = !isRound && H >= W * 1.25 && z.k === 1 ? sizesOf(W, H, Math.min(1.3, W / 400, H / 640)) : z
  const fit: Fit = isRound ? { round: { W, H } } : { tight: H < 400, corner: context?.cornerRadius || 0 }
  const interval = Math.max(300, Number(app.state.refreshInterval) || 1800)

  newRender()
  const s = settingsOf(app)
  // Nothing changes on these screens until the settings do (a save renders).
  if (!s.clientId || !s.clientSecret) {
    frameos.setNextSleep(3600)
    return setupScreen(t, zSetup, fit)
  }
  const current = session(app, s)
  if (!current.signedIn) {
    frameos.setNextSleep(3600)
    return signInScreen(t, zSetup, fit, s, current.problem)
  }
  const client = current.token ? { app, s, token: current.token } : null
  const auth = readAuth(app)
  const sunday = app.state.weekStart === 'sunday'

  // The last good read, unless it was for another sign-in.
  let cache = readCache(app)
  if (cache && cache.sign !== auth.code) cache = null
  let problem = ''

  // Read when it is due (the scene's interval) or asked for, and not while
  // Strava's limits are used up. A failure keeps the last good read.
  const force = !!frameos.recall('force')
  const due = !cache || now - cache.at >= interval * 1000 - 30000 || force
  let failed = false
  if (force) frameos.remember('force', null)
  if (client && due && waitUntil() <= now) {
    const read = refresh(client, cache, auth.athlete || cache?.athlete, sunday)
    if (read.cache && read.cache !== cache) {
      read.cache.sign = auth.code
      cache = read.cache
      frameos.setState('cache', cache as any)
    }
    problem = read.problem
    failed = !!problem
    frameos.remember('problem', problem)
    frameos.remember('fails', failed ? Number(frameos.recall('fails') || 0) + 1 : 0)
    // The sign-in ended during that read: a 401 the refresh could not mend.
    const after = readAuth(app)
    if (!after.refresh) return signInScreen(t, zSetup, fit, s, after.error || '')
  } else {
    problem = String(frameos.recall('problem') || '')
    if (!client && current.problem) problem = current.problem
    if (!problem && due && waitUntil() > now) problem = slowDown(waitUntil(), now)
    failed = !!problem
  }

  // When to look again: the scene's interval, sooner after a failure (one,
  // two, four, eight, sixteen minutes), and not before Strava's limits start
  // again.
  const wait = waitUntil()
  if (wait > now) frameos.setNextSleep(Math.min(interval, Math.max(60, (wait - now) / 1000 + 1)))
  else if (failed) frameos.setNextSleep(Math.min(interval, 60 * 2 ** Math.min(4, Math.max(0, Number(frameos.recall('fails') || 1) - 1))))

  if (!cache) return troubleScreen(t, z, fit, problem || 'Reading your training...')

  const sport = sportOf(app.state.sport)
  const units: Units = app.state.units === 'mi' || app.state.units === 'km' ? app.state.units : cache.athlete?.units === 'feet' ? 'mi' : 'km'
  const today = todayOf(now)
  const year = new Date(now).getFullYear()
  const ytd = cache.year === year ? cache.ytd[sport] || ZERO : ZERO
  const mine = cache.acts.filter((act) => isSport(act, sport))
  const v: View = {
    // Clear of the glass's rounded corners (context.cornerRadius,
    // docs/scene-guide.md "Rounded corners"): each layout keeps the page that
    // far from its top and bottom edges, and its header from the sides.
    t, z, W, H, clear: Math.ceil((context?.cornerRadius || 0) * 0.35), cache, problem, sport, units,
    goal: Math.max(0, Number(app.state.goal ?? 30) || 0) * METERS[units],
    weeks: weeksOf(cache.acts, sport, today, sunday),
    recent: mine.slice(0, 6),
    ytd,
    // Strava's totals count public activities only: say so when the year
    // holds more of the sport than it counted.
    ytdShort: mine.filter((act) => act.day.slice(0, 4) === String(year)).length > ytd.count,
    small: z.small || H < 400,
  }
  if (isRound) return round(v, today)
  if (W >= H * 1.3 && W >= 640) return wide(v, today)
  return tall(v, today)
}
