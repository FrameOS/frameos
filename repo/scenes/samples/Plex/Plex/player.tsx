// The player: a movie or an episode on the whole panel, without sound,
// with Plex's own controls along the bottom (back 10 seconds, play and
// pause, ahead 30, the time and a bar to tap), shown at a tap and gone again
// after a few seconds. The knob or the next and previous keys seek, a press
// pauses, Back stops and goes back to the title's page.
//
// What plays is kept in the frame's memory (`watch`), so a key pressed
// between two pictures is never lost; app.tsx starts, seeks, reports and
// ends it, this file only says what the keys and taps mean and draws it.
import { Icon, timeOf } from './ui'
import type { Look, Measures } from './ui'
import { back, navNow, topOf, keepNav } from './nav'
import type { Item } from './plex'
import type { Stream } from './watch'

// How long the controls stay after a tap or a key, how long the keys are
// gathered before a seek is made (a knob turned five clicks is one seek),
// and how often the server hears where the frame is.
export const CONTROLS_MS = 5000
export const GATHER_MS = 900
export const TELL_MS = 10000

export type Watch = {
  key: string
  title: string
  line: string
  type: string
  duration: number
  showKey: string
  art: string
  session: string
  stream: Stream | null
  // Where a file was opened (ms), for frameos.video's `start`.
  opened: number
  // Where the frame is in the title (ms), as last drawn.
  pos: number
  paused: boolean
  // A seek the keys asked for, and when the last of them came.
  aim: number
  aimAt: number
  controlsUntil: number
  told: number
  started: boolean
  marked: boolean
  ended: boolean
  endedAt: number
  next: Item | null
  error: string
  retry: boolean
  // The last state the server heard, and the video's id at the runtime.
  state: string
  vid: number
}

export const watchNow = (): Watch | null => (frameos.recall('watch') as Watch | null) || null
export const keepWatch = (w: Watch | null) => frameos.remember('watch', w)

// Whether the screen showing is the player (what the keys then mean).
export function watching(): Watch | null {
  const nav = navNow()
  if (!nav || topOf(nav).v !== 'player') return null
  const w = watchNow()
  return w && w.key === topOf(nav).key ? w : null
}

// ---------------------------------------------------------------- keys and taps

function change(edit: (w: Watch, now: number) => void) {
  const w = watchNow()
  if (!w) return false
  const now = Date.now()
  edit(w, now)
  keepWatch(w)
  const nav = navNow()
  if (nav) keepNav({ ...nav, touched: now })
  return true
}
export const showControls = () =>
  change((w, now) => {
    w.controlsUntil = now + CONTROLS_MS
  })
const toggleControls = () =>
  change((w, now) => {
    w.controlsUntil = w.controlsUntil > now ? 0 : now + CONTROLS_MS
  })
export const playPause = () =>
  change((w, now) => {
    w.paused = !w.paused
    w.controlsUntil = now + CONTROLS_MS
  })
// A seek by `seconds` from where the last seek aimed, or from where it is.
export const seekBy = (seconds: number) =>
  change((w, now) => {
    const from = w.aimAt ? w.aim : w.pos
    w.aim = Math.max(0, Math.min(Math.max(0, w.duration - 2000), from + seconds * 1000))
    w.aimAt = now
    w.controlsUntil = now + CONTROLS_MS
  })
const seekToPart = (part: number) =>
  change((w, now) => {
    w.aim = Math.round(Math.max(0, Math.min(0.995, part)) * w.duration)
    w.aimAt = now
    w.controlsUntil = now + CONTROLS_MS
  })
export const tryAgain = () =>
  change((w) => {
    w.error = ''
    w.stream = null
    w.endedAt = 0
  })
// Back: the title's page again; the next render stops the video and tells
// the server where it was.
export const leave = () => {
  frameos.setState('fullScreen', false)
  return back()
}
// The next episode, in the player's place.
export function playNext() {
  const w = watchNow()
  const nav = navNow()
  if (!w || !w.next || !nav) return false
  const stack = nav.stack.slice(0, -1)
  stack.push({ v: 'player', key: w.next.key, at: w.next.offset > 0 && !w.next.watched ? w.next.offset : 0 })
  keepNav({ ...nav, stack, touched: Date.now() })
  return true
}

// ---------------------------------------------------------------- the picture

const ACCENT = '#f2b33d'

// A round button with an icon, or with a few words ("-10", "+30").
function Round({ icon, label, size, on, strong }: { icon?: string; label?: string; size: number; on: () => any; strong?: boolean }) {
  return (
    <div onClick={on} className={`flex items-center justify-center rounded-full shrink-0 w-[${size}px] h-[${size}px] ${strong ? `bg-[${ACCENT}] text-[#14161b]` : 'bg-white/10 text-white'}`}>
      {label ? <span className={`text-[${Math.max(12, Math.round(size * 0.34))}px] font-bold`}>{label}</span> : <Icon name={icon || 'play'} size={Math.round(size * 0.5)} />}
    </div>
  )
}
function Pill({ icon, words, on, strong, m }: { icon: string; words: string; on: () => any; strong?: boolean; m: Measures }) {
  return (
    <div onClick={on} className={`flex items-center gap-[${m.px(8)}px] rounded-full px-[${m.px(20)}px] py-[${m.px(10)}px] ${strong ? `bg-[${ACCENT}] text-[#14161b]` : 'bg-white/15 text-white'}`}>
      <Icon name={icon} size={m.px(18)} />
      <span className={`text-[${m.fs(16)}px] font-semibold`}>{words}</span>
    </div>
  )
}

export type PlayerData = { look: Look; m: Measures; W: number; H: number; now: number; video: any; still: string; round?: boolean }

export function PlayerView(w: Watch, d: PlayerData) {
  const { m, W, H, now, video } = d
  const drawing = video && video.id && !w.error
  const loading = !w.error && !w.ended && (!drawing || video.state === 'loading')
  const at = w.aimAt ? w.aim : w.pos
  const part = w.duration ? Math.max(0, Math.min(1, at / w.duration)) : 0
  const controls = !w.error && !w.ended && (w.controlsUntil > now || w.paused || w.aimAt > 0)
  // On a round panel the bars keep inside the circle: in from the sides by
  // a sixth, the time under the bar with the buttons.
  const round = d.round === true
  const pad = m.px(18)
  const side = round ? Math.round(W / 6) : pad
  const barW = W - side * 2
  const big = Math.max(44, m.px(60))
  const small = Math.max(36, m.px(46))
  const tall = H > W

  const middle = w.error ? (
    <div className={`absolute left-0 top-0 w-[${W}px] h-[${H}px] flex flex-col items-center justify-center gap-[${m.px(12)}px] p-[${round ? Math.round(W / 8) : m.px(28)}px] bg-black/80`}>
      <Icon name="screen" size={m.px(44)} className={`text-[${ACCENT}]`} />
      <span className={`text-[${m.fs(22)}px] font-bold text-center text-white`}>{`${w.title} did not play`}</span>
      <span className={`text-[${m.fs(15)}px] text-center leading-snug text-[#d4d4d8] max-w-[${m.px(560)}px]`}>{w.error}</span>
      <div className={`flex ${tall ? 'flex-col' : 'flex-row'} items-center gap-[${m.px(10)}px]`}>
        {w.retry ? <Pill icon="refresh" words="Try again" on={tryAgain} strong m={m} /> : null}
        <Pill icon="back" words="Back" on={leave} strong={!w.retry} m={m} />
      </div>
    </div>
  ) : w.ended ? (
    <div className={`absolute left-0 top-0 w-[${W}px] h-[${H}px] flex flex-col items-center justify-center gap-[${m.px(10)}px] p-[${round ? Math.round(W / 8) : m.px(28)}px] bg-black/75`}>
      <span className={`text-[${m.fs(14)}px] font-semibold uppercase text-[${ACCENT}]`}>{w.next ? 'Up next' : 'Finished'}</span>
      <span className={`text-[${m.fs(22)}px] font-bold text-center text-white line-clamp-2`}>{w.next ? w.next.sub.split(' · ').slice(1).concat(w.next.title).join(' · ') : w.title}</span>
      <div className={`flex ${tall ? 'flex-col' : 'flex-row'} items-center gap-[${m.px(10)}px]`}>
        {w.next ? <Pill icon="play" words="Play next" on={playNext} strong m={m} /> : null}
        <Pill icon="back" words="Back" on={leave} strong={!w.next} m={m} />
      </div>
    </div>
  ) : loading ? (
    <div className={`absolute left-0 top-0 w-[${W}px] h-[${H}px] flex flex-col items-center justify-center gap-[${m.px(6)}px]`}>
      <span className={`text-[${m.fs(20)}px] font-bold text-white text-center`}>{w.title}</span>
      <span className={`text-[${m.fs(14)}px] text-[#d4d4d8]`}>{at > 1000 ? `Starting at ${timeOf(at)}…` : 'Starting…'}</span>
    </div>
  ) : null

  return (
    <div onClick={toggleControls} className={`relative w-[${W}px] h-[${H}px] bg-black`}>
      {loading && d.still ? <img src={d.still} className={`absolute left-0 top-0 w-[${W}px] h-[${H}px] object-cover opacity-30`} /> : null}
      {drawing ? <img src={video} className={`absolute left-0 top-0 w-[${W}px] h-[${H}px] object-contain`} /> : null}
      {middle}
      {controls ? (
        <div className={`absolute left-0 top-0 w-[${W}px] flex ${round ? 'flex-col' : 'flex-row'} items-center gap-[${m.px(round ? 6 : 12)}px] px-[${side}px] pt-[${round ? Math.round(H / 12) : pad}px] pb-[${m.px(30)}px] bg-gradient-to-b from-black/80 to-black/0`}>
          <Round icon="back" size={small} on={leave} />
          <div className={`flex flex-col ${round ? 'items-center' : 'flex-1'} min-w-0 w-[${round ? barW : W - side * 2 - small - m.px(12)}px]`}>
            <span className={`text-[${m.fs(20)}px] font-bold truncate text-white`}>{w.title}</span>
            <span className={`text-[${m.fs(13)}px] truncate text-[#d4d4d8]`}>{[w.line, 'Plays without sound'].filter(Boolean).join(' · ')}</span>
          </div>
        </div>
      ) : null}
      {controls ? (
        <div className={`absolute left-0 bottom-0 w-[${W}px] flex flex-col gap-[${m.px(8)}px] px-[${side}px] pb-[${round ? Math.round(H / 12) : pad}px] pt-[${m.px(36)}px] bg-gradient-to-t from-black/85 to-black/0`}>
          <div onClick={(e: any) => seekToPart(Number(e.localX) / Math.max(1, Number(e.width) || 1))} className={`flex items-center w-[${barW}px] h-[${m.px(26)}px]`}>
            <div className={`relative w-[${barW}px] h-[${m.px(6)}px] rounded-full bg-white/25`}>
              <div className={`absolute left-0 top-0 h-[${m.px(6)}px] w-[${Math.max(m.px(6), Math.round(barW * part))}px] rounded-full bg-[${ACCENT}]`} />
            </div>
          </div>
          {round ? <span className={`text-[${m.fs(14)}px] text-white text-center`}>{`${timeOf(at)}${w.duration ? ` of ${timeOf(w.duration)}` : ''}`}</span> : null}
          <div className={`flex items-center ${round ? 'justify-center' : 'justify-between'}`}>
            {round ? null : <span className={`text-[${m.fs(15)}px] text-white`}>{timeOf(at)}</span>}
            <div className={`flex items-center gap-[${m.px(14)}px]`}>
              <Round label="-10" size={small} on={() => seekBy(-10)} />
              <Round icon={w.paused ? 'play' : 'pause'} size={big} on={playPause} strong />
              <Round label="+30" size={small} on={() => seekBy(30)} />
            </div>
            {round ? null : <span className={`text-[${m.fs(15)}px] text-white`}>{w.duration ? `-${timeOf(Math.max(0, w.duration - at))}` : ''}</span>}
          </div>
        </div>
      ) : null}
    </div>
  )
}

// What the details page says where Play would be, when this frame cannot
// play: an ESP32 or e-paper by what the frame says of itself, a browser's
// preview or a runtime without video by asking once what an empty address
// is (a Pi says it is no address; anywhere else that video does not play).
export function whyNoPlay(app: any): string {
  if (app.frame.fast === false) return 'Playing needs a Raspberry Pi frame with a screen; e-paper shows the title only.'
  if (app.frame.embedded === true) return 'Playing needs a Raspberry Pi frame with a screen.'
  const known = frameos.recall('videoOk') as { why: string } | null
  if (known) return known.why
  let why = ''
  if (typeof (frameos as any).video !== 'function') why = 'Playing needs a newer FrameOS on a Raspberry Pi frame with a screen.'
  else {
    let said = ''
    try {
      said = String(((frameos as any).videoInfo('') || {}).error || '')
    } catch (e) {
      said = 'Raspberry Pi'
    }
    if (/raspberry pi/i.test(said)) why = 'Playing needs a Raspberry Pi frame with a screen.'
  }
  frameos.remember('videoOk', { why })
  return why
}
