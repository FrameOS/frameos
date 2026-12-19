// Playing a movie or an episode on the frame itself: a Raspberry Pi with a
// screen. The server makes a stream the size of the panel; the frame shows it
// without sound and tells the server where it is, so the other Jellyfin apps
// can carry on from there.

import * as jf from './jellyfin'
import type { Item } from './jellyfin'
import type { Look, Size } from './ui'
import { Glyph, bg, fg, hms } from './ui'

// What the frame plays, kept in memory between renders (a render runs every
// frame while it plays).
export type Play = {
  id: string
  item: Item
  stream: jf.Stream | null
  src: string
  // Where the current address starts, for a transcode (seconds).
  start: number
  paused: boolean
  // Where it is, as last drawn (seconds).
  pos: number
  // When the server was last told (ms), and whether it was told it started.
  told: number
  started: boolean
  // The controls show until then (ms).
  controls: number
  // A seek being gathered from the knob, done once it stops turning.
  aim: number
  aimAt: number
  error: string
  ended: boolean
  after: Item | null
  afterRead: boolean
}

export const TELL_EVERY = 10000
export const CONTROLS_FOR = 4000
export const GATHER = 900
// Past this far in, the server counts it as watched.
export const DONE_AT = 0.9

export function playNow(): Play | null {
  return (frameos.recall('play') as Play | undefined) || null
}
export function keepPlay(p: Play | null) {
  frameos.remember('play', p)
}

// Can this frame play video at all? A Raspberry Pi with a screen can; an
// ESP32 and the browser's preview answer that they cannot, before any server
// is asked for a stream.
export function videoHere(fast: boolean, embedded: boolean): { can: boolean; why: string } {
  if (!fast) return { can: false, why: 'Playing needs a Raspberry Pi frame with a screen; e-paper shows the details only.' }
  if (embedded) return { can: false, why: 'Playing needs a Raspberry Pi frame with a screen.' }
  const kept = frameos.recall('videoHere') as { can: boolean; why: string } | undefined
  if (kept) return kept
  let answer = { can: true, why: '' }
  if (typeof (frameos as any).videoInfo !== 'function' || typeof (frameos as any).video !== 'function') answer = { can: false, why: 'Playing needs a newer FrameOS on a Raspberry Pi frame with a screen.' }
  else {
    // An empty address costs nothing to ask about: a Pi says it is no
    // address, anywhere else the answer is that video does not play here.
    let probe: any = null
    try {
      probe = frameos.videoInfo('')
    } catch (e) {
      probe = { error: 'Raspberry Pi' }
    }
    if (/raspberry pi/i.test(String(probe?.error || ''))) answer = { can: false, why: 'Playing needs a Raspberry Pi frame with a screen.' }
  }
  frameos.remember('videoHere', answer)
  return answer
}

// The position the frame is at in the title.
export function positionOf(p: Play, video: any): number {
  if (!video || !video.id) return p.pos
  const t = Number(video.time || 0)
  return p.stream && !p.stream.direct ? p.start + t : t
}

export function report(p: Play, pos: number): jf.Report | null {
  return p.stream ? { id: p.id, stream: p.stream, position: pos, paused: p.paused } : null
}

// Gathers knob turns into one seek: a transcode starts again at each one.
export function aimBy(p: Play, by: number, now: number) {
  const from = p.aimAt ? p.aim : p.pos
  const run = p.item.run || 0
  p.aim = Math.max(0, run ? Math.min(run - 5, from + by) : from + by)
  p.aimAt = now
  p.controls = now + CONTROLS_FOR
}

export function aimAt(p: Play, seconds: number, now: number) {
  p.aim = Math.max(0, seconds)
  p.aimAt = now - GATHER
  p.controls = now + CONTROLS_FOR
}

// ------------------------------------------------------------------ the screen

export function PlayerScreen({
  look,
  m,
  W,
  H,
  p,
  video,
  now,
  onTap,
  onBack,
  onPause,
  onBy,
  onBar,
  onNext,
  onAgain,
}: {
  look: Look
  m: Size
  W: number
  H: number
  p: Play
  video: any
  now: number
  onTap: () => void
  onBack: () => void
  onPause: () => void
  onBy: (s: number) => void
  onBar: (frac: number) => void
  onNext: () => void
  onAgain: () => void
}) {
  const run = p.item.run || Number(video?.duration || 0)
  const pos = p.aimAt ? p.aim : p.pos
  const shown = p.controls > now || p.paused || p.ended || !!p.error || !video?.id || video.state === 'loading'
  const [title, sub] = p.item.type === 'Episode' ? [p.item.series || p.item.name, `S${p.item.season ?? '?'} · E${p.item.episode ?? '?'} · ${p.item.name}`] : [p.item.name, p.item.year ? String(p.item.year) : '']
  const pad = m.px(18)
  // The bar keeps clear of the screen's sides, where a swipe is the frame's,
  // and on a round panel inside the circle: in by a sixth, from top and
  // bottom by a twelfth.
  const side = m.round ? Math.round(W / 6) : Math.max(m.px(28), 28)
  const edge = m.round ? Math.round(H / 12) : pad
  const big = m.px(m.small ? 56 : 76)
  const small = m.px(m.small ? 44 : 58)
  const round = (size: number, icon: string, on: () => void, strong = false) => (
    <div onClick={on} className={`flex items-center justify-center rounded-full w-[${size}px] h-[${size}px] ${strong ? bg(look.accent) : 'bg-black/60'}`}>
      <Glyph name={icon} size={Math.round(size * 0.46)} color={strong ? look.onAccent : '#ffffff'} />
    </div>
  )
  const pill = (icon: string, words: string, on: () => void, strong = false) => (
    <div onClick={on} className={`flex flex-row items-center gap-2 px-5 py-3 rounded-full ${strong ? bg(look.accent) : 'bg-white/15'}`}>
      <Glyph name={icon} size={m.fs(18)} color={strong ? look.onAccent : '#ffffff'} />
      <span className={`text-[${m.fs(16)}px] font-bold ${strong ? fg(look.onAccent) : 'text-white'}`}>{words}</span>
    </div>
  )
  // An error that says the frame cannot play at all has nothing to try again.
  const here = !/^Playing needs/.test(p.error)
  const loading = !p.error && !p.ended && (!video?.id || video.state === 'loading')
  return (
    <div className={`relative w-[${W}px] h-[${H}px] bg-black`} onClick={onTap}>
      {video?.id ? <img src={video} className={`absolute inset-0 w-[${W}px] h-[${H}px] object-contain`} /> : null}
      {loading ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2">
          <span className={`text-[${m.fs(22)}px] font-bold text-white text-center`}>{title}</span>
          <span className={`text-[${m.fs(15)}px] ${fg('#b9c3dc')}`}>{p.stream ? 'Starting...' : 'Asking the server for a stream...'}</span>
        </div>
      ) : null}
      {p.error ? (
        <div className={`absolute inset-0 flex flex-col items-center justify-center gap-3 p-[${m.round ? Math.round(W / 8) : 24}px]`}>
          <Glyph name="offline" size={m.px(42)} color={look.accent} />
          <span className={`text-[${m.fs(20)}px] font-bold text-white text-center`}>{`${title} did not play`}</span>
          <span className={`text-[${m.fs(14)}px] text-center ${fg('#b9c3dc')}`}>{p.error}</span>
          <div className="flex flex-row gap-3 pt-1">
            {here ? pill('refresh', 'Try again', onAgain, true) : null}
            {pill('back', 'Back', onBack, !here)}
          </div>
        </div>
      ) : null}
      {p.ended && !p.error ? (
        <div className={`absolute inset-0 flex flex-col items-center justify-center gap-3 p-[${m.round ? Math.round(W / 8) : 24}px] bg-black/70`}>
          {p.after ? (
            <div className="flex flex-col items-center gap-2">
              <span className={`text-[${m.fs(14)}px] uppercase ${fg(look.accent)}`}>Up next</span>
              <span className={`text-[${m.fs(22)}px] font-bold text-white text-center`}>{`S${p.after.season ?? '?'} · E${p.after.episode ?? '?'} · ${p.after.name}`}</span>
              <div className="flex flex-row gap-3 pt-2">
                <div onClick={onNext} className={`flex flex-row items-center gap-2 px-5 py-3 rounded-full ${bg(look.accent)}`}>
                  <Glyph name="play" size={m.fs(20)} color={look.onAccent} />
                  <span className={`text-[${m.fs(17)}px] font-bold ${fg(look.onAccent)}`}>Play next</span>
                </div>
                <div onClick={onBack} className="flex flex-row items-center gap-2 px-5 py-3 rounded-full bg-white/15">
                  <span className={`text-[${m.fs(17)}px] text-white`}>Back</span>
                </div>
              </div>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-2">
              <Glyph name="check" size={m.px(44)} color={look.accent} width={3} />
              <span className={`text-[${m.fs(22)}px] font-bold text-white text-center`}>{`${title} is watched`}</span>
              <div onClick={onBack} className="flex flex-row items-center gap-2 px-5 py-3 rounded-full bg-white/15">
                <span className={`text-[${m.fs(17)}px] text-white`}>Back</span>
              </div>
            </div>
          )}
        </div>
      ) : null}
      {shown && !p.error && !p.ended ? (
        <div className="absolute inset-0 flex flex-col justify-between">
          <div className={`flex ${m.round ? 'flex-col' : 'flex-row'} items-center gap-3 px-[${m.round ? side : pad}px] pt-[${edge}px] pb-[${pad}px] bg-gradient-to-b from-black/80 to-transparent`}>
            {round(small, 'back', onBack)}
            <div className={`flex flex-col ${m.round ? `items-center w-[${W - side * 2}px]` : 'flex-1'} min-w-0`}>
              <span className={`text-[${m.fs(23)}px] font-bold text-white truncate`}>{title}</span>
              <span className={`text-[${m.fs(15)}px] truncate ${fg('#b9c3dc')}`}>{[sub, 'Plays without sound'].filter(Boolean).join(' · ')}</span>
            </div>
          </div>
          {loading ? (
            <div />
          ) : (
            <div className="flex flex-row items-center justify-center gap-[24px]">
              {round(small, 'back10', () => onBy(-10))}
              {round(big, p.paused ? 'play' : 'pause', onPause, true)}
              {round(small, 'ahead30', () => onBy(30))}
            </div>
          )}
          <div className={`flex flex-col gap-1 pb-[${edge}px] px-[${side}px] bg-gradient-to-t from-black/80 to-transparent`}>
            <div className="flex flex-row justify-between">
              <span className={`text-[${m.fs(17)}px] text-white`}>{hms(pos)}</span>
              <span className={`text-[${m.fs(17)}px] text-white`}>{run ? `-${hms(Math.max(0, run - pos))}` : ''}</span>
            </div>
            <div onClick={(e: any) => onBar(Number(e.localX) / Math.max(1, Number(e.width) || 1))} className={`flex items-center h-[${m.px(30)}px]`}>
              <div className={`flex w-full h-[${m.px(6)}px] bg-white/25`}>
                <div className={`h-full w-[${run ? Math.round((Math.min(run, pos) / run) * 1000) / 10 : 0}%] bg-gradient-to-r from-[#5cc8ff] to-[#a77bf3]`} />
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
