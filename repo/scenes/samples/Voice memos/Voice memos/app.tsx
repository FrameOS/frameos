// @name Voice memos
// @background #111214
// @refresh 3600
// Voice memos, recorded with the frame's microphone and played on its
// speaker. A big red button records: tap it to start and again to stop, or
// on a fast screen hold it and talk, and let go to stop. A memo is saved at
// once in the frame's storage, under recordings/ (where the runtime
// keeps every recording), named by the date and time it was recorded, and
// its own page gives it a name typed on the frame's keyboard. The memos are
// listed newest first, by day; one opens to play it, pause it, go 10 seconds
// back or on, set how loud it plays, star it, name it or delete it (asked
// twice: a memo deleted is gone).
//
// The frame's keys: the Action key's press starts and stops a recording,
// next and previous walk the list (the Action key then plays the memo they
// are on), Back goes back. A key held stays the frame's: the voice key's
// hold is the voice chat's, never a recording's. A frame nobody touches is
// told what to show and what to do by the scene's settings.
//
// What the frame has decides what the scene offers: a frame with a buzzer
// in place of a speaker records and lists, one with no microphone plays
// what is there, and each says so in one line. The runtime draws its own
// recording mark while the microphone hears.
import { DIR, byDay, clockText, cleanName, dateText, lengthOf, lengthText, listFolder, memosFrom, timeOfFile, titleOf, useStorage, deleteMemo } from './memos'
import type { Info, Infos, Memo } from './memos'
import { memoPlaying, micOf, playMemo, recordMemo, seekMemo, speakerOf, stopMemo, stopMemoRecording } from './sound'
import type { Mic, Playing, Speaker, Take } from './sound'
import { Bars, Icon, RecordDisc, RimMeter, RimTrack, Skip, Track, fitted, insideCircle, sizesOf, themeOf } from './ui'
import type { Sizes, Theme } from './ui'

// A press on the record button held this long is "hold to talk": letting
// go stops it. A shorter one is a tap, and the next tap stops it.
export const HOLD_MS = 600
// The folder is read again after this long (a memo put in or taken out on
// the Assets panel), and at once after the frame changed it.
const LIST_FRESH_MS = 30000
// A fast screen draws the level meter this often while recording, and the
// time played this often while playing.
const METER_SECONDS = 0.15
const PLAY_SECONDS = 0.5
const LEVELS_KEPT = 64
// The memos the list holds at most (the newest), and the lengths read from
// files in one render.
const MEMOS_MOST = 400
const LENGTHS_A_RENDER = 12
// A note ("Saved", "Deleted") shows this long on a fast screen.
const NOTE_MS = 8000

// ---------------------------------------------------------------- settings

export type Settings = { show: string; limit: number; format: string; volume: number; once: string; h12: boolean }
export function settingsOf(app: any): Settings {
  const limit = Number(app.state.limit)
  const volume = Number(app.state.volume)
  const show = String(app.state.show || 'list')
  return {
    show: show === 'newest' || show === 'favorites' ? show : 'list',
    limit: Number.isFinite(limit) && limit > 0 ? Math.min(60, limit) : 5,
    format: String(app.state.format || 'wav') === 'm4a' ? 'm4a' : 'wav',
    volume: Number.isFinite(volume) && String(app.state.volume ?? '') !== '' ? Math.max(0, Math.min(100, Math.round(volume))) : 100,
    once: String(app.state.action || ''),
    h12: String(app.state.hours || '24') === '12',
  }
}
// "5 minutes", "30 seconds", "1 hour".
export function limitText(minutes: number) {
  if (minutes < 1) return `${Math.round(minutes * 60)} seconds`
  if (minutes === 60) return '1 hour'
  return minutes === 1 ? '1 minute' : `${minutes} minutes`
}

// ---------------------------------------------------------------- kept between renders

// What the scene asks of itself: a tap or a key says what it wants, and the
// render that follows does it (the runtime's sound calls are made there).
type Ask = { a: string; f?: string; v?: number }
export function ask(a: string, f?: string, v?: number) {
  const queue = ((frameos.recall('asks') as Ask[]) || []).slice(-7)
  queue.push(v === undefined ? { a, f } : { a, f, v })
  frameos.remember('asks', queue)
}
function takeAsks(): Ask[] {
  const queue = (frameos.recall('asks') as Ask[]) || []
  if (queue.length) frameos.remember('asks', null)
  return queue
}
function recalled<T>(key: string, fallback: T): T {
  const value = frameos.recall(key)
  return value === undefined || value === null ? fallback : (value as T)
}
const jsonOf = (value: any) => {
  if (value && typeof value === 'object') return value
  if (typeof value !== 'string' || !value) return null
  try {
    return JSON.parse(value)
  } catch (e) {
    return null
  }
}
const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1)

// The recording under way, kept with the scene's state (a frame that lets
// its interpreter go between renders still finds it): its file once the
// runtime says it, when it started, its limit in seconds, and whether a
// finger holds the button.
type Taking = { file: string; at: number; max: number; hold?: boolean }
// The memo playing (or paused); `again`: it ended or was stopped, and plays
// from its start when asked.
type Play = { file: string; paused: boolean; again?: boolean }
// What the last render showed, for the keys.
type View = { mode: string; count: number; play: boolean }
const NEWEST = '*newest'

// ---------------------------------------------------------------- keys

export function onEvent(app: any, context: any) {
  useStorage(app)
  const p = context.payload || {}
  const view = recalled<View>('view', { mode: 'list', count: 0, play: false })
  if (context.event === 'open') {
    frameos.remember('list', null)
    return false
  }
  if (context.event === 'close') {
    // A recording ends when the scene stops showing: kept, with its length.
    const taking = jsonOf(app.state.taking) as Taking | null
    if (taking) frameos.setState('memoInfo', saveTake((jsonOf(app.state.memoInfo) as Infos) || {}, taking, stopMemoRecording()).infos)
    return false
  }
  if (context.event === 'button') {
    if (p.action && p.action !== 'press') return false
    const role = String(p.role || '')
    if (role === 'primary' || role === 'refresh') {
      // On a memo's page with nothing to play it on, the Action key presses
      // what the keys are on (its star, its trash).
      if (view.mode === 'memo' && !view.play) return false
      ask('primary')
      return true
    }
    if (role !== 'next' && role !== 'prev') return false
    const by = role === 'next' ? 1 : -1
    if (view.mode === 'rec') return true
    if (view.mode === 'memo') {
      if (view.play) ask('skip', '', by * 10)
      return view.play
    }
    return walk(by, view.count)
  }
  if (context.event === 'keyDown' && !p.ctrl && !p.alt && !p.meta && view.mode === 'list') {
    const key = String(p.key || '')
    if (key === 'ArrowDown') return walk(1, view.count)
    if (key === 'ArrowUp') return walk(-1, view.count)
    return false
  }
  if (context.event === 'back') return back(view)
  return false
}

// Next and previous walk the list; before its first memo is the record
// button.
function walk(by: number, count: number) {
  const sel = Math.max(-1, Math.min(count - 1, Number(recalled('sel', -1)) + by))
  frameos.remember('sel', sel)
  frameos.remember('keyed', true)
  frameos.remember('jump', true)
  return true
}

// Back goes one step back: a recording stops (and is kept), a delete asked
// is not done, a memo closes, the keys leave the list, the favorites show
// all memos again.
function back(view: View) {
  if (view.mode === 'rec') {
    ask('stop')
    return true
  }
  if (frameos.recall('confirm')) {
    frameos.remember('confirm', null)
    return true
  }
  if (view.mode === 'memo') {
    ask('close')
    return true
  }
  if (Number(recalled('sel', -1)) >= 0) {
    frameos.remember('sel', -1)
    return true
  }
  if (frameos.recall('favs')) {
    frameos.remember('favs', false)
    return true
  }
  return false
}

// A recording that ended: the recording forgotten, and its length kept
// beside it (said by the runtime, else read from the file). Gives the memo's
// file and what the scene keeps of the memos now.
export function saveTake(infos: Infos, taking: Taking, take: Take): { file: string; infos: Infos } {
  const file = taking.file || fileName(take.to)
  frameos.setState('taking', '')
  frameos.remember('list', null)
  frameos.remember('levels', null)
  if (!file) return { file, infos }
  const info: Info = { ...(infos[file] || {}), t: taking.at }
  const seconds = take.seconds > 0 ? take.seconds : lengthOf(`${DIR}/${file}`)
  if (seconds !== null && seconds > 0) info.s = Math.round(seconds * 10) / 10
  return { file, infos: { ...infos, [file]: info } }
}

// ---------------------------------------------------------------- words

// The one line that says what the frame cannot do, or "" when it can do it
// all.
export function missingLine(mic: Mic, spk: Speaker) {
  if (mic.why === 'preview' || spk.why === 'preview') return 'The preview cannot record or play: install the scene on a frame with a microphone.'
  if (mic.ok && spk.ok) return ''
  if (mic.ok) {
    if (spk.why === 'buzzer') return 'This frame has a buzzer, not a speaker: it records memos but cannot play them. Download them from the Assets panel.'
    if (spk.why === 'update') return "This frame's FrameOS records memos but cannot play them yet."
    return 'Nothing on this frame plays sound: it records memos, and a speaker plugged in plays them.'
  }
  if (spk.ok) {
    if (mic.why === 'off') return "The microphone is off in the frame's settings (Sounds): turn it on to record."
    if (mic.why === 'update') return "This frame's FrameOS cannot record yet: it plays the memos in its assets."
    return 'This frame has no microphone: it plays the memos in its assets and records none.'
  }
  if (mic.why === 'update' && spk.why === 'update') return "This frame's FrameOS cannot record or play memos yet: it lists the ones in its assets."
  if (mic.why === 'off') return "The microphone is off in the frame's settings, and nothing here plays sound: the memos are listed only."
  if (spk.why === 'buzzer') return 'This frame has no microphone, and a buzzer in place of a speaker: it lists the memos in its assets.'
  return 'This frame has no microphone and no speaker: it lists the memos in its assets.'
}

// ---------------------------------------------------------------- the render

export function get(app: any, context: any) {
  useStorage(app)
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const round = context.round === true
  const fast = app.frame.fast ?? app.frame.paper !== true
  const nowMs = Date.now()
  const t = themeOf(app)
  const s = settingsOf(app)
  const mic = micOf(app)
  const spk = speakerOf(app)
  const asks = takeAsks()
  let infos: Infos = { ...((jsonOf(app.state.memoInfo) as Infos) || {}) }
  let infosChanged = false
  const setInfo = (file: string, change: Info) => {
    infos = { ...infos, [file]: { ...(infos[file] || {}), ...change } }
    infosChanged = true
  }
  let note = recalled<{ text: string; at: number } | null>('note', null)
  const say = (text: string) => {
    note = { text, at: nowMs }
    frameos.remember('note', note)
  }
  let problem = ''

  // What the settings say to show. A pick made on the frame stays until the
  // setting changes again.
  if (s.show !== String(app.state.seenShow ?? '')) {
    frameos.setState('seenShow', s.show)
    frameos.remember('favs', s.show === 'favorites')
    frameos.remember('open', s.show === 'newest' ? NEWEST : '')
    frameos.remember('sel', -1)
  }
  // A do-once setting: done at this render, the field emptied.
  if (s.once) {
    frameos.setState('action', '')
    asks.unshift({ a: `once:${s.once}` })
  }

  // ------------------------------------------------ the folder
  let taking = jsonOf(app.state.taking) as Taking | null
  if (taking && !(taking.at > 0)) taking = null
  let listed = recalled<{ files: string[] | null; at: number } | null>('list', null)
  if (!listed || (!taking && nowMs - listed.at > LIST_FRESH_MS)) {
    const files = listFolder()
    listed = { files: files ? newestFiles(files) : null, at: nowMs }
    frameos.remember('list', listed)
    // What the scene kept of memos no longer there goes with them.
    if (files) {
      const there = new Set(files)
      for (const file of Object.keys(infos)) {
        if (!there.has(file) && (!taking || taking.file !== file)) {
          const { [file]: _gone, ...rest } = infos
          infos = rest
          infosChanged = true
        }
      }
    }
  }
  const unreadable = listed.files === null
  let memos = memosFrom(listed.files || [], infos)
  const fileOf = (file: string) => memos.find((memo) => memo.file === file) || null

  // ------------------------------------------------ what was asked
  let sel = Number(recalled('sel', -1))
  let open = String(recalled('open', '') || '')
  let confirm = String(recalled('confirm', '') || '')
  let play = recalled<Play | null>('play', null)
  let start = false
  let stop = false
  let hold = false
  let seekBy: number | null = null
  let seekShare: number | null = null
  let draft = recalled<{ file: string; text: string } | null>('draft', null)
  const playFile = (file: string) => {
    if (!spk.ok || taking) return
    if (play && play.file === file) play = play.again ? { file, paused: false, again: true } : { ...play, paused: !play.paused }
    else {
      if (play) stopMemo(`${DIR}/${play.file}`)
      play = { file, paused: false }
    }
    open = file
  }
  const stopPlaying = () => {
    if (play) stopMemo(`${DIR}/${play.file}`)
    play = null
  }
  const shownList = () => (recalled('favs', false) ? memos.filter((memo) => memo.fav) : memos)
  for (const k of asks) {
    const file = String(k.f || '')
    if (k.a === 'primary') {
      // The Action key: stops a recording; plays the memo open or the one
      // the keys are on, where memos play; else records.
      const atSel = sel >= 0 ? shownList()[sel] : null
      if (taking) stop = true
      else if (spk.ok && open && open !== NEWEST && fileOf(open)) playFile(open)
      else if (spk.ok && open === NEWEST && memos.length) playFile(memos[0].file)
      else if (atSel && spk.ok) playFile(atSel.file)
      else if (atSel) open = atSel.file
      else start = true
    } else if (k.a === 'toggle') {
      if (taking) stop = true
      else start = true
    } else if (k.a === 'record') {
      if (!taking) {
        start = true
        hold = file === 'hold'
      }
    } else if (k.a === 'stop') {
      if (taking) stop = true
    } else if (k.a === 'open') {
      // A memo tapped: the keys start again from the top.
      if (play && play.file !== file) stopPlaying()
      open = file
      confirm = ''
      sel = -1
    } else if (k.a === 'close') {
      stopPlaying()
      open = ''
      confirm = ''
    } else if (k.a === 'play') {
      playFile(file || open)
    } else if (k.a === 'skip') {
      seekBy = (seekBy || 0) + (Number(k.v) || 0)
    } else if (k.a === 'seek') {
      seekShare = Math.max(0, Math.min(1, Number(k.v) || 0))
    } else if (k.a === 'star') {
      if (file) setInfo(file, { f: infos[file] && infos[file].f ? 0 : 1 })
    } else if (k.a === 'name' || k.a === 'named') {
      if (draft && draft.file === file) {
        setInfo(file, { n: cleanName(draft.text) })
        if (k.a === 'named') draft = null
      }
    } else if (k.a === 'delete') {
      if (confirm !== file) confirm = file
      else {
        // Asked twice: gone.
        if (play && play.file === file) stopPlaying()
        const memo = fileOf(file)
        if (memo && deleteMemo(memo.path)) {
          const { [file]: _gone, ...rest } = infos
          infos = rest
          infosChanged = true
          memos = memos.filter((each) => each.file !== file)
          listed = { files: (listed.files || []).filter((each) => each !== file), at: listed.at }
          frameos.remember('list', listed)
          say(`Deleted ${memo.name ? `“${memo.name}”` : 'the memo'}.`)
          if (open === file) open = ''
        } else problem = 'The memo could not be deleted.'
        confirm = ''
      }
    } else if (k.a === 'keep') {
      confirm = ''
    } else if (k.a === 'once:playNewest' || k.a === 'once:playFavorite') {
      const wanted = k.a === 'once:playNewest' ? memos[0] : memos.find((memo) => memo.fav)
      if (!spk.ok) say('Asked in the settings to play a memo, but this frame cannot play one.')
      else if (!wanted) say(k.a === 'once:playNewest' ? 'Asked in the settings to play the newest memo: there is none.' : 'Asked in the settings to play a favorite: there is none.')
      else {
        stopPlaying()
        playFile(wanted.file)
        say(`Playing ${titleOf(wanted, s.h12)}, as the settings asked.`)
      }
    } else if (k.a === 'once:stop') {
      if (taking) stop = true
      if (play) {
        stopPlaying()
        say('Stopped, as the settings asked.')
      }
    }
  }

  // ------------------------------------------------ the recording
  let take: Take | null = null
  let levels = recalled<number[]>('levels', [])
  const recordOptions = { maxSeconds: Math.round(s.limit * 60), format: s.format, meter: fast }
  if (taking) {
    take = stop ? stopMemoRecording() : recordMemo({ ...recordOptions, maxSeconds: taking.max }, true)
    if (!taking.file && take.to) {
      taking = { ...taking, file: fileName(take.to) }
      frameos.setState('taking', taking)
    }
    if (take.live) {
      levels = [...levels, take.level].slice(-LEVELS_KEPT)
      frameos.remember('levels', levels)
    } else {
      // A recording that ended by itself (its limit, the microphone switched
      // off) stays the frame's under its key until it is stopped, and a new
      // one could not start: let it go.
      if (!stop && take.state !== 'gone') stopMemoRecording()
      const done = taking
      const saved = saveTake(infos, done, take)
      const file = saved.file
      infos = saved.infos
      infosChanged = true
      taking = null
      if (take.state === 'error') problem = take.error ? `The recording stopped: ${take.error}` : 'The recording stopped.'
      else {
        const seconds = file && infos[file] ? Number(infos[file].s) || take.seconds : take.seconds
        const atLimit = seconds >= done.max - 0.5
        say(atLimit ? `Saved: ${lengthText(seconds)}, stopped at the ${limitText(done.max / 60)} limit.` : `Saved: ${lengthText(seconds)}.`)
      }
      // The new memo opens, to be named or played.
      const files = listFolder()
      listed = { files: files ? newestFiles(files) : listed.files, at: nowMs }
      frameos.remember('list', listed)
      memos = memosFrom(listed.files || [], infos)
      open = file && fileOf(file) ? file : ''
      sel = -1
    }
  } else if (start) {
    // Where it cannot, the list's line says why.
    if (mic.ok) {
      stopPlaying()
      take = recordMemo(recordOptions, false)
      if (!take.live) {
        problem = take.error ? `The recording did not start: ${take.error}` : 'The recording did not start.'
        take = null
      } else {
        taking = { file: fileName(take.to), at: nowMs, max: recordOptions.maxSeconds, ...(hold ? { hold: true } : {}) }
        frameos.setState('taking', taking)
        levels = [take.level]
        frameos.remember('levels', levels)
        note = null
        frameos.remember('note', null)
        open = ''
        confirm = ''
        draft = null
        sel = -1
      }
    }
  }
  if (!taking) frameos.remember('down', null)

  // ------------------------------------------------ the memo open, and the one playing
  const favs = !!recalled('favs', false)
  const shown = favs ? memos.filter((memo) => memo.fav) : memos
  const openMemo = open === NEWEST ? memos[0] || null : open ? fileOf(open) : null
  if (open && open !== NEWEST && !openMemo) open = ''
  if (confirm && (!openMemo || openMemo.file !== confirm)) confirm = ''
  // A memo left playing when the scene went away is found again by its key.
  if (!play && !taking && spk.ok) {
    const left = memoPlaying()
    if (left && left.src.startsWith(`${DIR}/`) && fileOf(fileName(left.src))) play = { file: fileName(left.src), paused: left.state === 'paused' }
  }
  let playing: Playing | null = null
  if (play && !fileOf(play.file)) play = null
  if (play && spk.ok) {
    const memo = fileOf(play.file)!
    const o = { paused: play.paused, volume: s.volume / 100 }
    playing = playMemo(memo.path, o)
    if (playing.state === 'error') {
      problem = playing.error ? `The memo did not play: ${playing.error}` : 'The memo did not play.'
      stopPlaying()
      playing = null
    } else {
      const length = playing.duration ?? memo.seconds
      let to: number | null = null
      if (seekShare !== null && length) to = seekShare * length
      else if (seekBy !== null) to = (play.again ? length || 0 : playing.time) + seekBy
      else if (play.again && !play.paused) to = 0
      if (to !== null) {
        to = Math.max(0, length ? Math.min(length - 0.25, to) : to)
        if (seekMemo(memo.path, o, to)) {
          playing = { ...playing, time: to, state: play.paused ? 'paused' : 'playing' }
          play = { file: play.file, paused: play.paused }
        }
      }
      if (playing.state === 'ended' || playing.state === 'stopped') {
        play = { file: play.file, paused: true, again: true }
        if (playing.state === 'ended' && length) playing = { ...playing, time: length }
      }
      if (playing.duration && memo.seconds === null) setInfo(memo.file, { s: Math.round(playing.duration * 10) / 10 })
    }
  }
  frameos.remember('play', play)

  // Lengths nobody wrote down, read from the files a few at a time.
  if (!taking) {
    let read = 0
    for (const memo of memos) {
      if (read >= LENGTHS_A_RENDER) break
      if (memo.seconds !== null || (infos[memo.file] && infos[memo.file].s === -1)) continue
      read++
      const seconds = lengthOf(memo.path)
      setInfo(memo.file, { s: seconds === null ? -1 : seconds })
    }
  }
  if (infosChanged) {
    frameos.setState('memoInfo', infos)
    memos = memosFrom(listed.files || [], infos)
  }

  // A name typed on the frame: the field shows what is typed, the memo
  // keeps it cleaned.
  const openNow = open === NEWEST ? memos[0] || null : open ? fileOf(open) : null
  if (draft && (!openNow || draft.file !== openNow.file)) draft = null
  frameos.remember('draft', draft)

  sel = Math.max(-1, Math.min(shown.length - 1, sel))
  frameos.remember('sel', sel)
  frameos.remember('open', open)
  frameos.remember('confirm', confirm || null)
  if (problem) frameos.remember('problem', { text: problem, at: nowMs })
  const kept = recalled<{ text: string; at: number } | null>('problem', null)
  const problemText = problem || (kept && nowMs - kept.at < 60000 ? kept.text : '')
  const noteText = note && nowMs - note.at < (fast ? NOTE_MS : 600000) ? note.text : ''

  // ------------------------------------------------ when to look again
  const elapsed = taking ? Math.max(0, take ? take.seconds : (nowMs - taking.at) / 1000) : 0
  if (taking) frameos.setNextSleep(fast ? METER_SECONDS : Math.max(5, taking.max - elapsed + 2))
  else if (play && !play.paused && playing) {
    const length = playing.duration ?? fileOf(play.file)?.seconds ?? null
    const left = length ? Math.max(0, length - playing.time) : 60
    frameos.setNextSleep(fast ? PLAY_SECONDS : Math.max(2, Math.ceil(left + 1.5)))
  } else if (noteText && fast) frameos.setNextSleep(Math.max(1, Math.ceil((NOTE_MS - (nowMs - note!.at)) / 1000)))
  else {
    // The day labels move at midnight.
    const d = new Date(nowMs)
    const midnight = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime()
    frameos.setNextSleep(Math.max(60, Math.min(3600, Math.ceil((midnight - nowMs) / 1000) + 5)))
  }

  const mode = taking ? 'rec' : openNow ? 'memo' : 'list'
  frameos.remember('view', { mode, count: shown.length, play: spk.ok && !!openNow } as View)

  const v: V = {
    t, z: sizesOf(W, H, app.frame.scale || 1), W, H, round, fast, s, mic, spk, nowMs,
    memos: favs ? memos.filter((memo) => memo.fav) : memos, total: memos.length, favs, sel, keyed: !!recalled('keyed', false),
    open: openNow, confirm, draft: draft ? draft.text : null,
    taking, take, levels, elapsed,
    play: play && openNow && play.file === openNow.file ? play : null,
    playing: play && openNow && play.file === openNow.file ? playing : null,
    playingFile: play && !play.paused ? play.file : '',
    line: missingLine(mic, spk), note: noteText, problem: problemText, unreadable,
    jump: !!frameos.recall('jump'),
  }
  frameos.remember('jump', null)
  return <Screen {...v} />
}

// The newest files of the folder, by when they were recorded.
function newestFiles(files: string[]) {
  const when = (file: string) => timeOfFile(file) ?? 0
  return files.slice().sort((a, b) => when(a) - when(b) || (a < b ? -1 : a > b ? 1 : 0)).slice(-MEMOS_MOST)
}

// ---------------------------------------------------------------- the screens

type V = {
  t: Theme
  z: Sizes
  W: number
  H: number
  round: boolean
  fast: boolean
  s: Settings
  mic: Mic
  spk: Speaker
  nowMs: number
  memos: Memo[]
  total: number
  favs: boolean
  sel: number
  keyed: boolean
  open: Memo | null
  confirm: string
  draft: string | null
  taking: Taking | null
  take: Take | null
  levels: number[]
  elapsed: number
  play: Play | null
  playing: Playing | null
  playingFile: string
  line: string
  note: string
  problem: string
  unreadable: boolean
  jump: boolean
}

function Screen(v: V) {
  const { t, W, H } = v
  if (v.round) return <RoundScreen {...v} />
  const z = v.z
  const wide = W >= H * 1.2 && W / z.k >= 600
  const tall = H >= W * 1.25
  if (wide) {
    const listW = Math.round(W * (W / z.k >= 1000 ? 0.4 : 0.46))
    const stageW = W - listW
    return (
      <div className={`flex w-[${W}px] h-[${H}px] ${t.page}`}>
        <ListPane {...v} w={listW} h={H} bar={false} />
        <div className={`flex flex-col w-[${stageW}px] h-[${H}px] py-[${z.s(14)}px] pr-[${z.s(14)}px]`}>
          <div className={`flex flex-col w-[${stageW - z.s(14)}px] h-[${H - z.s(28)}px] rounded-[${z.s(22)}px] ${t.card}`}>
            <Stage {...v} w={stageW - z.s(14)} h={H - z.s(28)} back={false} />
          </div>
        </div>
      </div>
    )
  }
  if (tall && W / z.k >= 300 && (v.taking || v.open)) {
    // The list above, the memo or the recording under it.
    const stageH = Math.round(H * (v.taking ? 0.5 : 0.56))
    return (
      <div className={`flex flex-col w-[${W}px] h-[${H}px] ${t.page}`}>
        <ListPane {...v} w={W} h={H - stageH} bar={false} />
        <div className={`flex flex-col w-[${W}px] h-[${stageH}px] px-[${z.s(12)}px] pb-[${z.s(12)}px]`}>
          <div className={`flex flex-col w-[${W - z.s(24)}px] h-[${stageH - z.s(12)}px] rounded-[${z.s(22)}px] ${t.card}`}>
            <Stage {...v} w={W - z.s(24)} h={stageH - z.s(12)} back />
          </div>
        </div>
      </div>
    )
  }
  // A square or small panel, or one with little room at its scale: one thing
  // at a time.
  if (v.taking || v.open) {
    return (
      <div className={`flex flex-col w-[${W}px] h-[${H}px] ${t.page}`}>
        <Stage {...v} w={W} h={H} back alone />
      </div>
    )
  }
  return <ListPane {...v} w={W} h={H} bar />
}

// The recording, the memo open, or the record button. `back`: it shows
// alone or under the list, and goes back to the list.
function Stage(v: V & { w: number; h: number; back: boolean; alone?: boolean }) {
  if (v.taking) return <Recorder {...v} z={fitted(v.z, v.w, 240, v.h, 350)} />
  if (v.open) return <Player {...v} z={fitted(v.z, v.w, 296, v.h, 300)} />
  return <RecordPad {...v} />
}

// ---------------------------------------------------------------- the list

function Note({ t, z, text, tone }: { t: Theme; z: Sizes; text: string; tone?: string }) {
  return (
    <div className={`flex items-start gap-[${z.s(8)}px] rounded-[${z.s(12)}px] px-[${z.s(12)}px] py-[${z.s(8)}px] ${tone || t.banner}`}>
      <Icon name="note" size={z.s(17)} />
      <span className={`flex-1 text-[${z.s(14)}px] line-clamp-3`}>{text}</span>
    </div>
  )
}

function ListPane(v: V & { w: number; h: number; bar: boolean }) {
  const { t, z, w, h } = v
  const m = z.s(16)
  const headH = z.s(58)
  const barH = v.bar ? z.s(v.fast ? 104 : 96) : 0
  const lines = [v.unreadable ? "The frame's storage cannot be read: is its card in?" : '', v.problem, v.note].filter(Boolean)
  const noteH = (v.line ? z.s(72) : 0) + lines.length * z.s(46)
  const boxH = Math.max(z.s(60), h - headH - barH - noteH - z.s(6))
  return (
    <div className={`flex flex-col w-[${w}px] h-[${h}px] ${v.bar ? t.page : ''}`}>
      <div className={`flex items-center gap-[${z.s(10)}px] h-[${headH}px] px-[${m}px] pt-[${z.s(4)}px] shrink-0`}>
        <div className="flex flex-col flex-1 min-w-0">
          <span className={`text-[${z.s(24)}px] font-bold leading-tight truncate`}>{v.favs ? 'Favorites' : 'Voice memos'}</span>
          <span className={`text-[${z.s(13)}px] ${t.muted} truncate`}>{countText(v)}</span>
        </div>
        {v.total ? (
          <div onClick={() => frameos.remember('favs', !v.favs)}
            className={`flex items-center justify-center w-[${z.s(40)}px] h-[${z.s(40)}px] rounded-full ${v.favs ? t.primary : t.button}`}>
            <Icon name={v.favs ? 'star' : 'starLine'} size={z.s(20)} />
          </div>
        ) : null}
      </div>
      {v.line || lines.length ? (
        <div className={`flex flex-col gap-[${z.s(6)}px] px-[${m}px] pb-[${z.s(4)}px] shrink-0`}>
          {v.line ? <Note t={t} z={z} text={v.line} /> : null}
          {lines.map((text) => <Note t={t} z={z} text={text} tone={t.card} />)}
        </div>
      ) : null}
      <MemoList {...v} w={w} h={boxH} />
      {v.bar ? <div className="flex-1" /> : null}
      {v.bar ? <RecordBar {...v} w={w} h={barH} /> : null}
    </div>
  )
}

function countText(v: V) {
  if (v.favs) return v.memos.length === 1 ? '1 favorite' : `${v.memos.length} favorites`
  if (!v.total) return 'None yet'
  return v.total === 1 ? '1 memo' : `${v.total} memos`
}

// Rows of a set height, so the list builds only the rows near what shows
// (a frame keeps every letter drawn), and the keys can scroll to theirs.
type Item = { day: string } | { memo: Memo; i: number }
function MemoList(v: V & { w: number; h: number }) {
  const { t, z, w, h } = v
  const rowH = z.s(54)
  const dayH = z.s(32)
  if (!v.memos.length) {
    const empty = v.favs
      ? 'No favorites yet. Open a memo and tap its star.'
      : v.mic.ok
        ? v.fast ? 'No memos yet. Tap the red button to record one, or hold it and talk.' : 'No memos yet. Tap the red button, or press the Action key, to record one.'
        : "No memos in the frame's recordings folder yet."
    return (
      <div className={`flex flex-col items-center justify-center gap-[${z.s(10)}px] w-[${w}px] h-[${h}px] px-[${z.s(28)}px] shrink-0`}>
        <Icon name="mic" size={z.s(44)} className={t.muted} />
        <span className={`text-[${z.s(16)}px] text-center ${t.muted}`}>{empty}</span>
      </div>
    )
  }
  const items: Item[] = []
  const tops: number[] = []
  let y = 0
  let i = 0
  for (const day of byDay(v.memos, v.nowMs)) {
    items.push({ day: day.label })
    tops.push(y)
    y += dayH
    for (const memo of day.memos) {
      items.push({ memo, i })
      tops.push(y)
      y += rowH
      i++
    }
  }
  const total = y + z.s(12)
  // Where the list is: where a finger left it, or where the keys took it.
  let scroll = Number(recalled('scroll', 0))
  const at = v.sel >= 0 ? items.findIndex((item) => 'memo' in item && item.i === v.sel) : -1
  if (at >= 0 && v.jump) {
    const top = tops[at] - (at > 0 && !('memo' in items[at - 1]) ? dayH : 0)
    if (top < scroll) scroll = top
    else if (tops[at] + rowH > scroll + h) scroll = tops[at] + rowH - h + z.s(8)
  } else if (v.sel < 0 && v.jump) scroll = 0
  scroll = Math.max(0, Math.min(Math.max(0, total - h), scroll))
  frameos.remember('scroll', scroll)
  const from = scroll - h
  const to = scroll + 2 * h
  let first = 0
  while (first < items.length - 1 && tops[first + 1] <= from) first++
  let last = first
  while (last < items.length - 1 && tops[last + 1] < to) last++
  const builtTop = tops[first]
  const builtBottom = last + 1 < items.length ? tops[last + 1] : total
  const onScroll = (e: any) => {
    const top = Number(e.scrollTop) || 0
    frameos.remember('scroll', top)
    if (top >= builtTop && top + h <= builtBottom) return false
  }
  return (
    <div scrollTop={scroll} onScroll={onScroll} className={`w-[${w}px] h-[${h}px] overflow-y-auto shrink-0`}>
      <div className={`flex flex-col w-[${w}px] h-[${total}px] px-[${z.s(8)}px]`}>
        {builtTop > 0 ? <div className={`h-[${builtTop}px] shrink-0`} /> : null}
        {items.slice(first, last + 1).map((item) =>
          'memo' in item ? <Row {...v} memo={item.memo} i={item.i} rowH={rowH} /> : <DayHead t={t} z={z} label={item.day} h={dayH} />,
        )}
      </div>
    </div>
  )
}

function DayHead({ t, z, label, h }: { t: Theme; z: Sizes; label: string; h: number }) {
  return (
    <div className={`flex items-end h-[${h}px] shrink-0 px-[${z.s(8)}px] pb-[${z.s(4)}px]`}>
      <span className={`text-[${z.s(13)}px] font-semibold uppercase ${t.muted}`}>{label}</span>
    </div>
  )
}

function Row(v: V & { memo: Memo; i: number; rowH: number }) {
  const { t, z, memo } = v
  const lit = v.sel === v.i || (!!v.open && v.open.file === memo.file)
  const plain = lit && t.paper ? '' : t.muted
  return (
    <div onClick={() => ask('open', memo.file)}
      className={`flex items-center gap-[${z.s(10)}px] h-[${v.rowH}px] shrink-0 rounded-[${z.s(14)}px] px-[${z.s(10)}px] ${lit ? t.sel : ''} ${v.fast ? 'active:opacity-80' : ''}`}>
      <span className={`w-[${z.s(v.s.h12 ? 68 : 48)}px] shrink-0 text-[${z.s(15)}px] ${plain}`}>
        {memo.at === null ? '–' : clockText(memo.at, v.s.h12)}
      </span>
      <span className={`flex-1 min-w-0 text-[${z.s(17)}px] truncate ${memo.name ? 'font-semibold' : plain}`}>
        {memo.name || 'Voice memo'}
      </span>
      {v.playingFile === memo.file ? <Icon name="speaker" size={z.s(18)} /> : null}
      {memo.fav ? <Icon name="star" size={z.s(16)} className={lit && t.paper ? '' : t.star} /> : null}
      <span className={`text-[${z.s(15)}px] ${plain}`}>{lengthText(memo.seconds)}</span>
    </div>
  )
}

// ---------------------------------------------------------------- recording

// A finger on the record button: a press starts a recording, and its
// release stops it when it was held (hold to talk) or pressed to stop.
function pressRecord(recording: boolean) {
  if (recording) {
    frameos.remember('down', { at: Date.now(), stop: true })
    return false
  }
  frameos.remember('down', { at: Date.now() })
  ask('record', 'hold')
}
// The release, heard by the button, or by the recording's screen when the
// button under the finger moved as the screen changed.
function releaseRecord() {
  const down = frameos.recall('down') as any
  frameos.remember('down', null)
  if (down && (down.stop || Date.now() - down.at >= HOLD_MS)) ask('stop')
  else return false
}

// The record button. On a fast screen a press held is "hold to talk"; a tap
// starts, the next tap stops. E-paper takes the tap alone.
function RecordButton({ v, D }: { v: V; D: number }) {
  const recording = !!v.taking
  const lit = v.keyed && v.sel < 0 && !v.open && !recording
  const disc = <RecordDisc t={v.t} D={D} recording={recording} lit={lit} />
  if (!v.mic.ok && !recording) return <div className="opacity-40">{disc}</div>
  if (!v.fast) return <div onClick={() => ask('toggle')}>{disc}</div>
  return (
    <div onPointerDown={() => pressRecord(recording)} onPointerUp={releaseRecord}
      onClick={(e: any) => {
        // Enter on the keys' ring; a finger's tap is the press above.
        if (e && e.key) ask('toggle')
      }}>
      {disc}
    </div>
  )
}

function recordHint(v: V) {
  if (v.fast) return 'Tap to record, or hold and talk'
  return 'Tap or press the Action key to record'
}

// The record button with what it does, under a list.
function RecordBar(v: V & { w: number; h: number }) {
  const { t, z, w, h } = v
  const D = Math.round(h * 0.72)
  return (
    <div className={`flex items-center justify-center gap-[${z.s(14)}px] w-[${w}px] h-[${h}px] px-[${z.s(16)}px] shrink-0`}>
      <RecordButton v={v} D={D} />
      {v.mic.ok && w / z.k >= 220 ? (
        <div className="flex flex-col min-w-0">
          <span className={`text-[${z.s(16)}px] font-semibold`}>{recordHint(v)}</span>
          <span className={`text-[${z.s(13)}px] ${t.muted}`}>{`Up to ${limitText(v.s.limit)}`}</span>
        </div>
      ) : null}
    </div>
  )
}

// The stage with nothing open: the record button, big.
function RecordPad(v: V & { w: number; h: number }) {
  const { t, z, w, h } = v
  const D = Math.round(Math.min(w * 0.5, h * 0.4, z.s(170)))
  return (
    <div className={`flex flex-col items-center justify-center gap-[${z.s(14)}px] w-[${w}px] h-[${h}px] p-[${z.s(18)}px]`}>
      <RecordButton v={v} D={D} />
      {v.mic.ok ? (
        <div className="flex flex-col items-center">
          <span className={`text-[${z.s(19)}px] font-semibold text-center`}>{recordHint(v)}</span>
          <span className={`text-[${z.s(14)}px] ${t.muted} text-center`}>{`Up to ${limitText(v.s.limit)} each, kept in the frame's assets`}</span>
        </div>
      ) : (
        <span className={`text-[${z.s(17)}px] text-center ${t.muted}`}>{v.total ? (v.spk.ok ? 'Open a memo to play it.' : 'Open a memo to name it or star it.') : 'Recordings in the frame\'s assets show here.'}</span>
      )}
    </div>
  )
}

function Recorder(v: V & { w: number; h: number; back: boolean }) {
  const { t, z, w, h } = v
  const taking = v.taking!
  const D = Math.round(Math.min(w * 0.36, h * 0.26, z.s(120)))
  const held = !!taking.hold && !!frameos.recall('down')
  const how = held ? 'Let go to stop' : v.fast ? 'Tap to stop' : 'Tap or press the Action key to stop'
  if (!v.fast) {
    // E-paper: one still picture while it records, the next at the stop.
    return (
      <div className={`flex flex-col items-center justify-center gap-[${z.s(12)}px] w-[${w}px] h-[${h}px] p-[${z.s(18)}px]`}>
        <span className={`text-[${z.s(32)}px] font-bold ${t.recText}`}>Recording</span>
        <span className={`text-[${z.s(20)}px] text-center`}>{`Started at ${clockText(taking.at, v.s.h12)}`}</span>
        <span className={`text-[${z.s(15)}px] text-center ${t.muted}`}>
          {`Stops by itself at ${clockText(taking.at + taking.max * 1000, v.s.h12)}, after ${limitText(taking.max / 60)}`}
        </span>
        <RecordButton v={v} D={D} />
        <span className={`text-[${z.s(15)}px] font-semibold text-center`}>{how}</span>
      </div>
    )
  }
  return (
    <div onPointerUp={releaseRecord}
      className={`flex flex-col items-center justify-center gap-[${z.s(10)}px] w-[${w}px] h-[${h}px] p-[${z.s(16)}px]`}>
      <span className={`text-[${z.s(16)}px] font-bold uppercase ${t.recText}`}>Recording</span>
      <span className={`text-[${z.s(64)}px] font-bold leading-none`}>{lengthText(v.elapsed)}</span>
      <span className={`text-[${z.s(14)}px] ${t.muted}`}>{`of ${lengthText(taking.max)}`}</span>
      {v.round ? null : <Bars t={t} levels={v.levels} w={Math.round(w - z.s(48))} h={Math.round(Math.min(h * 0.2, z.s(84)))} />}
      <RecordButton v={v} D={D} />
      <span className={`text-[${z.s(15)}px] font-semibold`}>{how}</span>
    </div>
  )
}

// ---------------------------------------------------------------- a memo

function Chip({ t, z, onClick, children, lit, wide }: { t: Theme; z: Sizes; onClick?: () => void; children: any; lit?: boolean; wide?: boolean }) {
  return (
    <div onClick={onClick}
      className={`flex items-center justify-center gap-[${z.s(6)}px] h-[${z.s(44)}px] min-w-[${z.s(44)}px] rounded-full px-[${z.s(wide ? 16 : 10)}px] ${lit ? t.primary : t.button}`}>
      {children}
    </div>
  )
}

// The memo's name, to type: the field shows what is typed, and the memo
// keeps it once cleaned. Enter is done.
function NameField({ v, size }: { v: V; size: number }) {
  const { t, z } = v
  const memo = v.open!
  return (
    <input value={v.draft !== null ? v.draft : memo.name} placeholder="Add a name"
      className={`flex-1 min-w-0 h-[${Math.round(size * 1.7)}px] rounded-[${z.s(10)}px] px-[${z.s(8)}px] text-[${size}px] font-bold ${t.field}`}
      onChange={(e: any) => {
        frameos.remember('draft', { file: memo.file, text: String(e.target.value ?? '') })
        ask('name', memo.file)
      }}
      onKeyDown={(e: any) => {
        if (e.key === 'Enter') ask('named', memo.file)
      }} />
  )
}

function Player(v: V & { w: number; h: number; back: boolean; alone?: boolean }) {
  const { t, z, w, h } = v
  const memo = v.open!
  const p = v.playing
  const length = (p && p.duration) ?? memo.seconds
  const time = p ? p.time : 0
  const isPlaying = !!v.play && !v.play.paused
  const playD = Math.round(Math.min(z.s(84), h * 0.2))
  const pad = z.s(v.round ? 6 : 18)
  const inner = w - 2 * pad
  const muted = v.spk.ok && v.spk.muted ? 'The frame is muted: unmute it in its settings (Sounds) to hear memos.' : ''
  // What the frame cannot do, said here when the list that says it is not
  // beside.
  const lines = [v.spk.ok || !v.alone ? '' : v.line, muted, v.alone ? v.problem : '', v.alone ? v.note : ''].filter(Boolean)
  return (
    <div className={`flex flex-col w-[${w}px] h-[${h}px] gap-[${z.s(10)}px] p-[${pad}px]`}>
      <div className={`flex items-center gap-[${z.s(8)}px]`}>
        <div onClick={() => ask('close')} className={`flex items-center justify-center w-[${z.s(40)}px] h-[${z.s(40)}px] shrink-0 rounded-full ${t.button}`}>
          <Icon name={v.back ? 'back' : 'close'} size={z.s(22)} />
        </div>
        <NameField v={v} size={z.s(22)} />
      </div>
      <span className={`text-[${z.s(14)}px] ${t.muted} truncate`}>
        {`${dateText(memo.at)}${memo.at === null ? '' : `, ${clockText(memo.at, v.s.h12)}`} · ${lengthText(memo.seconds)}`}
      </span>
      {lines.map((text) => <Note t={t} z={z} text={text} />)}
      <div className="flex-1" />
      {v.spk.ok && !v.round ? (
        <div className={`flex flex-col gap-[${z.s(4)}px]`}>
          <div onClick={(e: any) => ask('seek', memo.file, (e.localX || 0) / (e.width || inner))}>
            <Track t={t} w={inner} h={z.s(22)} share={length ? time / length : 0} />
          </div>
          <div className={`flex justify-between text-[${z.s(13)}px] ${t.muted}`}>
            <span>{lengthText(time)}</span>
            <span>{length ? `-${lengthText(Math.max(0, length - time))}` : '–:––'}</span>
          </div>
        </div>
      ) : null}
      {v.spk.ok && v.round ? (
        <span className={`text-[${z.s(15)}px] text-center ${t.muted}`}>{`${lengthText(time)} of ${lengthText(length)}`}</span>
      ) : null}
      {v.spk.ok ? (
        <div className={`flex items-center justify-center gap-[${z.s(22)}px]`}>
          <div onClick={() => ask('skip', memo.file, -10)} className={`flex items-center justify-center w-[${z.s(52)}px] h-[${z.s(52)}px] rounded-full ${t.button}`}>
            <Skip ahead={false} size={z.s(30)} />
          </div>
          <div onClick={() => ask('play', memo.file)}
            className={`flex items-center justify-center w-[${playD}px] h-[${playD}px] rounded-full ${t.primary}`}>
            <Icon name={isPlaying ? 'pause' : 'play'} size={Math.round(playD * 0.46)} />
          </div>
          <div onClick={() => ask('skip', memo.file, 10)} className={`flex items-center justify-center w-[${z.s(52)}px] h-[${z.s(52)}px] rounded-full ${t.button}`}>
            <Skip ahead size={z.s(30)} />
          </div>
        </div>
      ) : null}
      <div className="flex-1" />
      {v.confirm === memo.file ? (
        <Confirm v={v} memo={memo} />
      ) : (
        <div className={`flex items-center justify-center gap-[${z.s(8)}px]`}>
          {v.spk.ok ? <Volume v={v} /> : null}
          {v.spk.ok && !v.round ? <div className="flex-1" /> : null}
          <Chip t={t} z={z} onClick={() => ask('star', memo.file)} lit={memo.fav}>
            <Icon name={memo.fav ? 'star' : 'starLine'} size={z.s(20)} />
          </Chip>
          <Chip t={t} z={z} onClick={() => ask('delete', memo.file)}>
            <Icon name="trash" size={z.s(20)} />
          </Chip>
        </div>
      )}
    </div>
  )
}

// How loud memos play: a share of the frame's volume, never louder than
// the frame (the frame page's Sounds section has the frame's own level).
function Volume({ v }: { v: V }) {
  const { t, z } = v
  const step = (by: number) => frameos.setState('volume', Math.max(0, Math.min(100, v.s.volume + by)))
  return (
    <div className={`flex items-center gap-[${z.s(2)}px] h-[${z.s(44)}px] rounded-full px-[${z.s(4)}px] ${t.button}`}>
      <div onClick={() => step(-10)} className={`flex items-center justify-center w-[${z.s(36)}px] h-[${z.s(36)}px] rounded-full`}>
        <Icon name="minus" size={z.s(18)} />
      </div>
      <Icon name={v.s.volume ? 'speaker' : 'speakerOff'} size={z.s(18)} />
      <span className={`text-[${z.s(14)}px] font-semibold w-[${z.s(42)}px] text-center`}>{`${v.s.volume}%`}</span>
      <div onClick={() => step(10)} className={`flex items-center justify-center w-[${z.s(36)}px] h-[${z.s(36)}px] rounded-full`}>
        <Icon name="plus" size={z.s(18)} />
      </div>
    </div>
  )
}

// Deleting is asked twice: the trash, then this.
function Confirm({ v, memo }: { v: V; memo: Memo }) {
  const { t, z } = v
  return (
    <div className={`flex flex-col gap-[${z.s(8)}px] rounded-[${z.s(14)}px] p-[${z.s(10)}px] ${t.banner}`}>
      <span className={`text-[${z.s(15)}px] font-semibold`}>
        {`Delete ${memo.name ? `“${memo.name}”` : 'this memo'} for good? It cannot be brought back.`}
      </span>
      <div className={`flex gap-[${z.s(8)}px]`}>
        <Chip t={t} z={z} wide onClick={() => ask('keep', memo.file)}>
          <span className={`text-[${z.s(15)}px] font-semibold`}>Keep it</span>
        </Chip>
        <div onClick={() => ask('delete', memo.file)}
          className={`flex items-center justify-center gap-[${z.s(6)}px] h-[${z.s(44)}px] rounded-full px-[${z.s(16)}px] ${t.rec} text-[#ffffff]`}>
          <Icon name="trash" size={z.s(18)} />
          <span className={`text-[${z.s(15)}px] font-bold`}>Delete</span>
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------- a round panel

function RoundScreen(v: V) {
  const { t, W, H } = v
  const D = Math.min(W, H)
  const side = insideCircle(W, H)
  const z = sizesOf(Math.max(side, 400), Math.max(side, 400))
  const vz = { ...v, z }
  const left = (W - side) >> 1
  const top = (H - side) >> 1
  const rim = (child: any) => <div className={`absolute left-[${(W - D) >> 1}px] top-[${(H - D) >> 1}px]`}>{child}</div>
  if (v.taking) {
    return (
      <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
        {v.fast ? rim(<RimMeter t={t} levels={v.levels} D={D} />) : null}
        <div className={`absolute left-[${left}px] top-[${top}px] w-[${side}px] h-[${side}px] flex flex-col`}>
          <Recorder {...vz} w={side} h={side} back={false} />
        </div>
      </div>
    )
  }
  if (v.open) {
    const memo = v.open
    const p = v.playing
    const length = (p && p.duration) ?? memo.seconds
    const time = p ? p.time : 0
    return (
      <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
        {v.spk.ok ? rim(<RimTrack t={t} D={D} share={length ? time / length : 0} />) : null}
        <div className={`absolute left-[${left}px] top-[${top}px] w-[${side}px] h-[${side}px] flex flex-col`}>
          <Player {...vz} w={side} h={side} back alone />
        </div>
      </div>
    )
  }
  // The list in the square inside the circle, from the arc above it, and the
  // record button in the arc below.
  const D2 = z.s(64)
  const listTop = Math.max(10, top - z.s(26))
  const listH = H - listTop - D2 - z.s(24)
  return (
    <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
      <div className={`absolute left-[${left}px] top-[${listTop}px] w-[${side}px] h-[${listH}px] flex flex-col`}>
        <ListPane {...vz} w={side} h={listH} bar={false} />
      </div>
      <div className={`absolute left-[${(W - D2) >> 1}px] top-[${H - D2 - z.s(16)}px]`}>
        <RecordButton v={vz} D={D2} />
      </div>
    </div>
  )
}
