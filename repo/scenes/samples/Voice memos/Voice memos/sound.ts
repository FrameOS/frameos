// What the frame does with sound, asked of the runtime in this one file
// (docs/audio.md "Recording", "A scene's API"): whether it has a microphone
// and something that plays a memo, recording one into the frame's storage,
// and playing one back. The rest of the scene reads the plain values these
// give.
import { where } from './memos'

// Why the frame cannot do it, when it cannot: no such thing on the frame,
// the microphone switched off in the frame's settings, a FrameOS too old for
// it, a buzzer that only beeps in place of a speaker, or the browser's preview of the scene.
export type Mic = { ok: boolean; why: '' | 'none' | 'off' | 'update' | 'preview' }
export type Speaker = {
  ok: boolean
  why: '' | 'none' | 'buzzer' | 'update' | 'preview'
  // The frame is muted: memos play, nobody hears them.
  muted: boolean
}

// One recording and one memo playing at a time, each by its own key. The
// recording's key names its file: recordings/memo <date> <time>.wav.
export const TAKE = 'memo'
const PLAY = 'memo'

const has = (name: string) => typeof (frameos as any)[name] === 'function'
const soundOf = (app: any) => (app.frame && app.frame.sound) || null

// The browser's preview of the scene says nothing of the frame's sound, has
// no player, plays tones (through the page) and is no ESP32 (which says it
// is embedded).
function previewed(app: any) {
  const f = app.frame || {}
  return !soundOf(app) && f.video === false && f.tone === true && f.embedded !== true
}

// app.frame.sound.record is the kind of input a recording hears with ("" for
// none, or the microphone off); microphoneOff is the owner's switch.
export function micOf(app: any): Mic {
  if (previewed(app)) return { ok: false, why: 'preview' }
  const sound = soundOf(app)
  // A FrameOS that says nothing of its inputs has no recording yet.
  if (!sound || !('record' in sound) || !has('record') || !has('stopRecord')) return { ok: false, why: 'update' }
  if (sound.microphoneOff === true) return { ok: false, why: 'off' }
  if (!sound.record) return { ok: false, why: 'none' }
  return { ok: true, why: '' }
}

// app.frame.sound.media is the kind of output a memo plays on ("" none). Some
// boards' buzzer is one (docs/audio.md "Playing on a buzzer"); any other
// plays tones, not memos.
export function speakerOf(app: any): Speaker {
  const sound = soundOf(app)
  const muted = !!sound && sound.muted === true
  if (previewed(app)) return { ok: false, why: 'preview', muted }
  if (!sound || !has('audio')) return { ok: false, why: 'update', muted }
  const media = String(sound.media || '')
  if (!media) return { ok: false, why: sound.feedback === 'buzzer' ? 'buzzer' : 'none', muted }
  return { ok: true, why: '', muted }
}

// ---------------------------------------------------------------- recording

// What a recording says of itself: `starting` until the input is open,
// `recording`, `done` once the file is whole (stopped, at its limit, the
// scene gone), `error` when it could not, `gone` when the runtime has none
// under the key any more; the file it writes, its length so far and how
// loud what it hears is now (0 to 1).
export type Take = { state: string; seconds: number; level: number; error: string; to: string; live: boolean }

function takeFrom(ref: any): Take {
  if (!ref || typeof ref !== 'object' || !ref.id) {
    const error = ref && ref.error ? String(ref.error) : ''
    return { state: error ? 'error' : 'gone', seconds: 0, level: 0, error, to: '', live: false }
  }
  const peak = Array.isArray(ref.peak) ? Math.max(Number(ref.peak[0]) || 0, Number(ref.peak[1]) || 0) : 0
  let level = peak
  if (!level && Array.isArray(ref.wave)) for (const sample of ref.wave) level = Math.max(level, Math.abs(Number(sample) || 0))
  const state = String(ref.state || 'error')
  return {
    state,
    seconds: Math.max(0, Number(ref.time) || 0),
    level: Math.max(0, Math.min(1, level)),
    error: ref.error ? String(ref.error) : '',
    to: String(ref.to || ''),
    live: state === 'starting' || state === 'recording' || state === 'paused',
  }
}

export type RecordOptions = { maxSeconds: number; format: string; meter: boolean }
const recordOptions = (o: RecordOptions) => ({
  format: o.format === 'm4a' || o.format === 'opus' ? o.format : 'wav',
  maxSeconds: Math.max(1, Math.min(3600, Math.round(o.maxSeconds))),
  ...(o.meter ? { wave: 32 } : {}),
  ...where(),
})

// Starts the memo's recording (into recordings/, the runtime's own folder
// for them), or, while it goes, keeps it going and says how it goes. A
// recording that has ended is only looked at: calling it with its options
// again would start another.
export function recordMemo(o: RecordOptions, started: boolean): Take {
  if (!has('record')) return { state: 'error', seconds: 0, level: 0, error: '', to: '', live: false }
  if (started) {
    const current = takeFrom(frameos.record(TAKE))
    if (!current.live) return current
  }
  return takeFrom(frameos.record(TAKE, recordOptions(o)))
}

// Stops the recording: the file is whole when this returns.
export function stopMemoRecording(): Take {
  if (!has('stopRecord')) return { state: 'gone', seconds: 0, level: 0, error: '', to: '', live: false }
  return takeFrom(frameos.stopRecord(TAKE))
}

// ---------------------------------------------------------------- playing

// What a memo playing says: `loading`, `playing`, `paused`, `ended`,
// `stopped` (Stop on the frame page) or `error`, where it is and how long it
// is.
export type Playing = { state: string; time: number; duration: number | null; error: string; src: string }

export type PlayOptions = { paused: boolean; volume: number }

function playOptions(path: string, o: PlayOptions) {
  return { src: path, paused: o.paused, volume: Math.max(0, Math.min(1, o.volume)), ...where() }
}

function playingFrom(ref: any): Playing {
  if (!ref || typeof ref !== 'object') return { state: 'error', time: 0, duration: null, error: '', src: '' }
  const duration = Number(ref.duration)
  return {
    state: ref.id ? String(ref.state || 'playing') : String(ref.state || 'stopped'),
    time: Math.max(0, Number(ref.time) || 0),
    duration: Number.isFinite(duration) && duration > 0 ? duration : null,
    error: ref.error ? String(ref.error) : '',
    src: String(ref.src || ''),
  }
}

// Plays (or holds paused) the memo at `path`, called every render while it
// is the one playing: the same path goes on where it is, a new one starts
// at its beginning. It plays on when the scene is switched away from, as
// any sound on the frame does, until it ends or is stopped.
export function playMemo(path: string, o: PlayOptions): Playing {
  if (!has('audio')) return { state: 'error', time: 0, duration: null, error: '', src: '' }
  return playingFrom(frameos.audio(PLAY, playOptions(path, o)))
}

// What plays under the memo key now, without starting anything: a memo
// left playing when the scene went away.
export function memoPlaying(): Playing | null {
  if (!has('audio')) return null
  const p = playingFrom(frameos.audio(PLAY))
  return p.src && (p.state === 'playing' || p.state === 'paused' || p.state === 'loading') ? p : null
}

// Goes to `seconds` into the memo (a memo that ended, or was stopped on
// the frame page, starts again there).
export function seekMemo(path: string, o: PlayOptions, seconds: number): boolean {
  if (!has('audio') || !has('seekVideo')) return false
  const ref = frameos.audio(PLAY, playOptions(path, o))
  return !!frameos.seekVideo(ref, Math.max(0, seconds))
}

// Stops the memo playing and lets its player go.
export function stopMemo(path: string) {
  if (!has('audio') || !has('releaseVideo')) return
  const ref = frameos.audio(PLAY, { src: path, paused: true, ...where() })
  frameos.releaseVideo(ref)
}
