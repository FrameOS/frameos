// @name Internet radio
// @background #0b1324
// @refresh 600
// An internet radio: tens of thousands of stations from Radio Browser, a
// free and open directory, browsed by what people vote for and listen to
// most, by genre and by country, or found by name. A station tapped plays
// on the frame's speaker, and goes on playing while other scenes show. Now
// playing shows the station, the song its stream names and the sound's
// levels; the heart keeps it in Favorites, the timer stops the radio after a
// while, and - and + set this radio's share of the frame's volume. A knob or
// the frame's next and previous keys tune through the favorites, the Action
// key plays and stops, Back goes to the list.
//
// Everything can also be done from the scene's settings, for a frame with no
// touch and no keys: a station by name or by its stream address, what the
// list shows, and a "Do once" command (play, stop, the next favorite, the
// sleep timer, louder, quieter).
//
// The frame plays a station straight from the station's server. Only a frame
// with an output for media plays (FrameOS 2026.12.7 or newer); any other frame
// browses and keeps favorites, and says so.
import {
  click, findStation, hostOf, levelsOf, maxKbpsOf, newPass, readCountries, readShelf, sameStation, shareOf, songOf,
  stationFromStream, store, stored,
} from './radio'
import type { Api, Country, Shelf, Station } from './radio'
import { Banner, Icon, IconButton, LevelsHole, Pill, Tile, clockAt, insideCircle, levelCells, levelPalette, sizesOf, themeOf } from './ui'
import type { Sizes, Theme } from './ui'

const KEY = 'radio'
// A list is read again after six hours, the countries after a week; a
// directory that did not answer is asked again after a minute.
const LIST_FOR_MS = 6 * 3600 * 1000
const COUNTRIES_FOR_MS = 7 * 86400 * 1000
const RETRY_MS = 60 * 1000
export const SLEEPS = [0, 15, 30, 60, 90]
const VOLUME_STEP = 10
const MOST_FAVORITES = 60
// How many bars of the spectrum the levels show.
const BARS = 40
// The genres the Genres page offers: tags as the directory writes them.
export const GENRES = [
  'pop', 'rock', 'jazz', 'classical', 'news', 'talk', 'dance', 'electronic', 'ambient', 'chillout', 'lounge',
  'hip hop', 'country', 'oldies', '80s', '90s', 'blues', 'soul', 'reggae', 'metal', 'folk', 'latin', 'indie',
  'world music',
]

// ---------------------------------------------------------------- settings

type Settings = {
  station: string
  stream: string
  list: string
  genre: string
  country: string
  command: string
  volume: number
  background: boolean
  levels: boolean
  pictures: boolean
  keys: boolean
}
const on = (value: any) => value !== false && value !== 'false'
const clampVolume = (v: number) => Math.max(0, Math.min(100, Math.round(v)))
function settingsOf(app): Settings {
  const volume = Number(app.state.volume)
  return {
    station: String(app.state.station ?? '').trim(),
    stream: String(app.state.streamUrl ?? '').trim(),
    list: String(app.state.list || 'votes'),
    genre: String(app.state.genre ?? '').trim(),
    country: String(app.state.country ?? '').trim(),
    command: String(app.state.command ?? '').trim(),
    volume: app.state.volume !== undefined && app.state.volume !== '' && Number.isFinite(volume) ? clampVolume(volume) : 100,
    background: on(app.state.background),
    levels: on(app.state.levels),
    pictures: on(app.state.pictures),
    keys: on(app.state.keys),
  }
}

// ---------------------------------------------------------------- what is kept

// The station tuned to and whether it should play; the favorites; the list
// picked on the frame. Each is a private field on the
// frame's disk, and is also remembered, so presses that come before the
// next render (quick taps, a knob turned on e-paper) build on each other.
type Tuned = { s: Station | null; on: boolean }
function held<T>(app, key: string, empty: T): T {
  const kept = frameos.recall(key)
  if (kept !== undefined && kept !== null) return kept as T
  return stored(app, key, empty)
}
function hold(key: string, value: any) {
  frameos.remember(key, value)
  store(key, value)
}
const tunedOf = (app): Tuned => held<Tuned>(app, 'tuned', { s: null, on: false })
const favoritesOf = (app): Station[] => held<Station[]>(app, 'favorites', [])
const shelfOf = (app): Shelf => held<Shelf>(app, 'shelf', { kind: 'votes', arg: '' })
const listedOf = (app): { key: string; at: number; items: Station[] } => stored(app, 'listed', { key: '', at: 0, items: [] })
// This radio's share of the frame's volume: a press of - or + is
// remembered until the field says it.
function volumeOf(app): number {
  const pressed = frameos.recall('volume') as any
  return pressed && pressed.was === app.state.volume ? pressed.v : settingsOf(app).volume
}
const shelfKey = (shelf: Shelf) => `${shelf.kind}:${shelf.arg.toLowerCase()}`

type View = 'playing' | 'list' | 'genres' | 'countries' | 'search'
const setView = (view: View) => frameos.remember('view', view)
const viewOf = (app): View => (frameos.recall('view') as View) || (tunedOf(app).s ? 'playing' : 'list')

// ---------------------------------------------------------------- what a press does

function tune(app, station: Station, picked: boolean) {
  hold('tuned', { s: station, on: true })
  frameos.remember('failed', false)
  frameos.remember('restart', true)
  // A person's pick is counted by the directory (its /json/url), at the next render.
  if (picked && station.id) frameos.remember('clicks', ((frameos.recall('clicks') as string[]) || []).concat([station.id]).slice(-5))
  setView('playing')
}
function play(app) {
  const tuned = tunedOf(app)
  if (!tuned.s) return 'Nothing to play yet: pick a station first'
  hold('tuned', { s: tuned.s, on: true })
  frameos.remember('restart', true)
  return `Playing ${tuned.s.n}`
}
function stopRadio(app) {
  const tuned = tunedOf(app)
  frameos.remember('letGo', true)
  frameos.remember('timer', false)
  hold('tuned', { s: tuned.s, on: false })
  return 'Stopped'
}
function playOrStop(app) {
  const tuned = tunedOf(app)
  if (!tuned.s) return 'Nothing to play yet: pick a station first'
  if (tuned.on && frameos.recall('failed')) {
    frameos.remember('retry', true)
    return `Tuning in to ${tuned.s.n} again`
  }
  return tuned.on ? stopRadio(app) : play(app)
}
// The stations a knob tunes through: the favorites when there are two or
// more, else the list on the screen.
export function dialOf(favorites: Station[], listed: Station[]) {
  return favorites.length >= 2 ? favorites : listed
}
export function stepFrom(order: Station[], current: Station | null, by: number): Station | null {
  if (!order.length) return null
  const at = current ? order.findIndex((each) => sameStation(each, current)) : -1
  if (at < 0) return by > 0 ? order[0] : order[order.length - 1]
  return order[(at + by + order.length * 4) % order.length]
}
function step(app, by: number) {
  const next = stepFrom(dialOf(favoritesOf(app), listedOf(app).items), tunedOf(app).s, by)
  if (!next) return 'No other station to tune to: keep some favorites first'
  tune(app, next, true)
  return `Playing ${next.n}`
}
export function withFavorite(favorites: Station[], station: Station): Station[] {
  if (favorites.some((each) => sameStation(each, station))) return favorites.filter((each) => !sameStation(each, station))
  return favorites.concat([station]).slice(-MOST_FAVORITES)
}
function toggleFavorite(app, keep?: boolean) {
  const tuned = tunedOf(app)
  const station = tuned.s
  if (!station) return 'Nothing is tuned in to keep'
  const favorites = favoritesOf(app)
  const isOne = favorites.some((each) => sameStation(each, station))
  if (keep === true && isOne) return `${station.n} is already a favorite`
  if (keep === false && !isOne) return `${station.n} is not a favorite`
  hold('favorites', withFavorite(favorites, station))
  return isOne ? `${station.n} left the favorites` : `${station.n} is a favorite`
}
// The sleep timer is the frame's: a stop time handed to frameos.audio, which
// the mixer keeps and ends the radio at (faded over its last 2 s), whether
// this scene shows or not. A press here is handed over at the next render
// (`timer`); what shows is the stop time the radio says it has, so a timer
// set on the frame page shows too.
export function nextSleep(m: number) {
  return SLEEPS[(SLEEPS.indexOf(m) + 1) % SLEEPS.length]
}
// The step a stop time stands at: the longest that is not more than what is
// left (and a minute), so a press goes on to the next one.
export function sleepStep(stopAt: number, now: number) {
  const left = stopAt > now ? (stopAt - now) / 60000 : 0
  let step = 0
  for (const each of SLEEPS) if (each <= left + 1) step = each
  return step
}
function setSleep(app, m: number) {
  const tuned = tunedOf(app)
  if (!tuned.s || !tuned.on) return 'The radio is not playing: play a station first'
  const here = soundHere(app)
  if (!here.ok) return here.why
  frameos.remember('timer', { m, at: m ? Date.now() + m * 60000 : 0 })
  return m ? `The radio stops in ${m} minutes` : 'Sleep timer off'
}
function cycleSleep(app) {
  const pending = frameos.recall('timer') as any
  const now = Date.now()
  const step = pending ? pending.m : sleepStep(Number(frameos.recall('stopsAt') || 0), now)
  return setSleep(app, nextSleep(step))
}
function nudgeVolume(app, by: number) {
  const v = clampVolume(volumeOf(app) + by)
  frameos.remember('volume', { v, was: app.state.volume })
  frameos.setState('volume', v)
  return `Radio volume ${v}%`
}
function pickShelf(shelf: Shelf, show = true) {
  hold('shelf', shelf)
  if (show) setView('list')
}

// A "Do once" command from the settings, carried out once. Its words are
// what the screen says it did.
export function runCommand(app, command: string): string {
  if (command === 'play') return play(app)
  if (command === 'stop') return stopRadio(app)
  if (command === 'toggle') return playOrStop(app)
  if (command === 'next') return step(app, 1)
  if (command === 'prev') return step(app, -1)
  if (command === 'favorite') return toggleFavorite(app, true)
  if (command === 'unfavorite') return toggleFavorite(app, false)
  if (command === 'louder') return nudgeVolume(app, VOLUME_STEP)
  if (command === 'quieter') return nudgeVolume(app, -VOLUME_STEP)
  if (command === 'sleepOff') return setSleep(app, 0)
  const sleep = /^sleep(\d+)$/.exec(command)
  if (sleep) return setSleep(app, Math.min(600, Number(sleep[1])))
  if (command === 'list') {
    setView('list')
    return 'Showing the stations'
  }
  if (command === 'playing') {
    setView('playing')
    return 'Showing what plays'
  }
  return `"${command}" is not something the radio does`
}

export function onEvent(app, context) {
  const p = context.payload || {}
  const view = viewOf(app)
  const playing = view === 'playing' && !!tunedOf(app).s
  if (context.event === 'button') {
    if (p.action && p.action !== 'press') return false
    if (!playing || !settingsOf(app).keys) return false
    const role = String(p.role || '')
    if (role === 'next') return !!step(app, 1)
    if (role === 'prev') return !!step(app, -1)
    if (role === 'primary' || role === 'refresh') return !!playOrStop(app)
    return false
  }
  if (context.event === 'back') {
    if (view !== 'list') {
      setView('list')
      return true
    }
    return false
  }
  if (context.event === 'keyDown' && !p.ctrl && !p.alt && !p.meta) {
    const key = String(p.key || '')
    // A keyboard's media keys work on every page of the scene.
    if (key === 'MediaPlayPause') return !!playOrStop(app)
    if (key === 'MediaStop') return !!stopRadio(app)
    if (key === 'MediaTrackNext') return !!step(app, 1)
    if (key === 'MediaTrackPrevious') return !!step(app, -1)
    if (!playing) return false
    if (key === 'ArrowRight') return !!step(app, 1)
    if (key === 'ArrowLeft') return !!step(app, -1)
    if (key === 'ArrowUp' || key === '+' || key === '=') return !!nudgeVolume(app, VOLUME_STEP)
    if (key === 'ArrowDown' || key === '-') return !!nudgeVolume(app, -VOLUME_STEP)
    if (key === ' ') return !!playOrStop(app)
    return false
  }
  if (context.event === 'wheel' && playing) {
    const delta = Number(p.deltaY) || 0
    return delta ? !!nudgeVolume(app, delta < 0 ? 5 : -5) : false
  }
  return false
}

// ---------------------------------------------------------------- sound

// Whether this frame plays sound, and if not, why not (docs/audio.md:
// `app.frame.sound.media` is the kind of output media go to, "" when there is
// none: a frame with only a buzzer, or a Pi with nothing plugged in).
export function soundHere(app): { ok: boolean; why: string } {
  if (typeof frameos.audio !== 'function')
    return { ok: false, why: 'This FrameOS plays no sound yet: update the frame to FrameOS 2026.12.7 or newer to hear the radio. You can still browse and keep favorites.' }
  const media = app.frame.sound ? app.frame.sound.media : undefined
  if (media === '' && app.frame.embedded)
    return { ok: false, why: 'This frame has no speaker for the radio. You can still browse and keep favorites.' }
  if (media === '') return { ok: false, why: "No speaker is connected to this frame. Plug one in, or pick where sounds play on the frame's Sounds page." }
  return { ok: true, why: '' }
}
// The one place the scene asks the frame for sound: this radio's stream at
// its share of the frame's volume, in the background unless the settings
// say not, and the spectrum when the levels show.
// A stop time goes along only when one was set or cleared here: left out,
// the frame keeps the one it has.
function playStream(options: { src: string; volume: number; background: boolean; bars: number; stopAt?: number | null }) {
  const asked: any = { src: options.src, volume: options.volume, background: options.background, paused: false }
  if (options.bars) asked.bars = options.bars
  if (options.stopAt !== undefined) asked.stopAt = options.stopAt
  return frameos.audio(KEY, asked)
}
// The stream is let go by its ref, which a render that stops it does not
// have: the id the frame gave it is kept for that (a key alone names none).
function release() {
  const id = Number(frameos.recall('soundId') || 0)
  if (id && typeof frameos.releaseVideo === 'function') frameos.releaseVideo({ id } as any)
  frameos.remember('soundId', 0)
}

type Status = { text: string; live: boolean; problem: string }
export function statusOf(tuned: Tuned, sound: any, here: { ok: boolean; why: string }): Status {
  if (!tuned.s || !tuned.on) return { text: 'Stopped', live: false, problem: '' }
  if (!here.ok) return { text: 'No sound here', live: false, problem: here.why }
  const state = String((sound && sound.state) || 'loading')
  if (state === 'playing') return { text: 'On air', live: true, problem: '' }
  if (state === 'loading') return { text: 'Tuning in', live: false, problem: '' }
  if (state === 'paused') return { text: 'Paused', live: false, problem: '' }
  if (state === 'stopped') return { text: 'Stopped', live: false, problem: '' }
  if (state === 'ended') return { text: 'Off the air', live: false, problem: 'The station stopped sending. Press play to tune in again.' }
  const error = String((sound && sound.error) || '')
  if (/^Local network access is off/i.test(error))
    return {
      text: 'Not playing',
      live: false,
      problem: "This stream is on your local network, and this frame's Local network access is off. Turn it on in the frame's settings to play it.",
    }
  return { text: 'Not playing', live: false, problem: `The station is not answering${error ? ` (${error})` : ''}. Try another, or press play to try again.` }
}

// ---------------------------------------------------------------- the render

// A copy of this scene in Now playing's hole (LevelsHole in ui.tsx): the
// levels of the stream that plays under this scene's key, and nothing else
// of the radio. It starts and changes nothing: a key alone only reads.
function levelsPart(app, context) {
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const cell = Math.max(1, Number(app.state.cell) || 4)
  const cols = Math.max(1, Math.floor(W / cell))
  const rows = Math.max(1, Math.floor(H / cell))
  const sound = frameos.audio(KEY, { bars: BARS })
  const levels = sound && sound.state === 'playing' ? levelsOf(sound) : null
  frameos.setNextSleep(levels ? 1 / 30 : 1)
  return frameos.pixels(levelCells(levels, cols, rows), levelPalette(app.state.bg, app.state.accent), {
    width: cols,
    height: rows,
    pixelSize: cell,
  })
}

export function get(app, context) {
  if (app.state.part === 'levels') return levelsPart(app, context)
  newPass()
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const round = context.round === true
  const fast = app.frame.fast !== false
  const at = Date.now()
  const t = themeOf(app)
  const s = settingsOf(app)
  const maxKbps = maxKbpsOf(app.frame)
  const api: Api = { servers: stored(app, 'servers', { list: [], at: 0 }), changed: false, now: at }
  const notes: string[] = []
  let problem = ''

  // ------------------------------------------------ what the settings say
  // A setting that changed picks what it names, over what was picked on the
  // frame; a pick on the frame holds until a setting changes again.
  const seen = stored<any>(app, 'seen', {})
  const was = (key: string) => String(seen[key] ?? '')
  const listSetting = `${s.list}|${s.genre}|${s.country}`
  // The first time the settings are seen they choose the list, and the
  // screen stays what it would be.
  const first = !('list' in seen)
  if (listSetting !== was('list')) {
    if (s.list === 'genre' && !s.genre && !first) setView('genres')
    else if (s.list === 'country' && !s.country && !first) setView('countries')
    else
      pickShelf(
        s.list === 'favorites' ? { kind: 'favorites', arg: '' }
          : s.list === 'clicks' ? { kind: 'clicks', arg: '' }
          : s.list === 'genre' ? { kind: 'genre', arg: s.genre }
          : s.list === 'country' ? { kind: 'country', arg: s.country }
          : { kind: 'votes', arg: '' },
        !first,
      )
  }
  const streamChanged = s.stream !== was('stream')
  const stationChanged = s.station !== was('station')
  if ((streamChanged && s.stream) || (stationChanged && s.station)) {
    const found = s.stream ? stationFromStream(s.stream, s.station) : findStation(api, s.station, maxKbps)
    const station = found.station
    if (station) {
      const tuned = tunedOf(app)
      // A new name for the stream that plays only renames it.
      if (s.stream && !streamChanged && tuned.s && !tuned.s.id && tuned.s.u === station.u) hold('tuned', { s: station, on: tuned.on })
      else {
        tune(app, station, !!station.id)
        notes.push(`From the settings: playing ${station.n}`)
      }
    } else problem = found.problem || ''
  }
  if (stationChanged || streamChanged || listSetting !== was('list')) store('seen', { station: s.station, stream: s.stream, list: listSetting })

  // "Do once": carried out at this render, said, and the field emptied.
  if (s.command) {
    notes.push(`From the settings: ${runCommand(app, s.command)}`)
    store('command', '')
  }

  // Picks to count at the directory.
  const clicks = (frameos.recall('clicks') as string[]) || []
  if (clicks.length) {
    frameos.remember('clicks', [])
    for (const id of clicks.slice(-3)) click(api, id)
  }

  // ------------------------------------------------ the sound
  let tuned = tunedOf(app)
  const view0 = viewOf(app)
  const here = soundHere(app)
  const showLevels = fast && s.levels && view0 === 'playing'
  let sound: any = null
  if (tuned.s && tuned.on && here.ok) {
    if (frameos.recall('retry')) {
      frameos.remember('retry', false)
      release()
    }
    const timer = frameos.recall('timer') as any
    const options = {
      src: tuned.s.u,
      volume: shareOf(volumeOf(app)),
      background: s.background,
      bars: 0,
      stopAt: timer ? timer.at || null : undefined,
    }
    sound = playStream(options)
    if (sound && sound.state === 'stopped') {
      // Stopped by its stop time or on the frame page: it stays stopped
      // until Play here starts it again.
      if (frameos.recall('restart') && typeof frameos.seekVideo === 'function') {
        frameos.seekVideo(sound, 0)
        sound = playStream(options)
      } else {
        const stopsAt = Number(frameos.recall('stopsAt') || 0)
        if (stopsAt && stopsAt <= at + 5000) notes.push('The sleep timer stopped the radio')
        hold('tuned', { s: tuned.s, on: false })
        tuned = { s: tuned.s, on: false }
      }
    }
    if (timer) frameos.remember('timer', false)
    frameos.remember('soundId', (sound && sound.id) || 0)
    frameos.remember('stopsAt', (sound && sound.stopAt) || 0)
    frameos.remember('restart', false)
    frameos.remember('sounding', true)
  } else if (frameos.recall('sounding') || frameos.recall('letGo')) {
    // Stopped here: the stream is let go, in the background too, and its stop time with it.
    release()
    frameos.remember('sounding', false)
    frameos.remember('stopsAt', 0)
  }
  frameos.remember('letGo', false)
  const status = statusOf(tuned, sound, here)
  frameos.remember('failed', !!status.problem && here.ok)

  // ------------------------------------------------ the lists
  let view = viewOf(app)
  if (view === 'playing' && !tuned.s) view = 'list'
  const shelf = shelfOf(app)
  let listed = listedOf(app)
  let listProblem = ''
  const resting = at - Number(frameos.recall('downAt') || 0) < RETRY_MS
  const down = (why: string) => {
    listProblem = why
    frameos.remember('downAt', at)
    frameos.remember('downWhy', why)
  }
  if (shelf.kind !== 'favorites' && (view === 'list' || view === 'playing')) {
    const key = shelfKey(shelf)
    const stale = listed.key !== key || at - (listed.at || 0) > LIST_FOR_MS
    // Now playing needs the list only for a knob to tune through.
    if (stale && !resting && (view === 'list' || !listed.items.length)) {
      const read = readShelf(api, shelf, maxKbps)
      if (read.stations) {
        listed = { key, at, items: read.stations }
        store('listed', listed)
        frameos.remember('downAt', 0)
      } else down(read.problem || '')
    } else if (stale && resting) listProblem = String(frameos.recall('downWhy') || '')
  }
  let countries = stored<{ at: number; list: Country[] }>(app, 'countries', { at: 0, list: [] })
  if (view === 'countries' && (!countries.list.length || at - countries.at > COUNTRIES_FOR_MS) && !resting) {
    const read = readCountries(api)
    if (read.countries) {
      countries = { at, list: read.countries }
      store('countries', countries)
    } else down(read.problem || '')
  }
  if (api.changed) store('servers', api.servers)

  // ------------------------------------------------ when to look again
  // The song every ten seconds (the levels are their own part, on their own
  // rhythm: levelsPart); e-paper looks every half minute and is drawn again
  // only when the picture changed (a new song), as its driver skips a
  // picture it has.
  let wake = 600
  if (status.live) wake = fast ? 10 : 30
  else if (tuned.on && here.ok && !status.problem) wake = fast ? 1 : 5
  if (listProblem) wake = Math.min(wake, RETRY_MS / 1000)
  // The mixer stops it; the screen says so right after.
  const stopsAt = tuned.on && sound && sound.stopAt ? Number(sound.stopAt) : 0
  if (stopsAt > at) wake = Math.min(wake, Math.max(1, (stopsAt - at) / 1000 + 2.5))
  frameos.setNextSleep(wake)

  // What the settings did shows once, at the render that did it.
  const said = notes.map((each) => (/[.!?]$/.test(each) ? each : `${each}.`)).join(' ')
  const favorites = favoritesOf(app)
  const side = round ? insideCircle(W, H) : 0
  const rw = round ? side : W
  const rh = round ? side : H
  // Glass with its corners rounded off (a watch): every page keeps this far
  // in from each edge, which keeps its buttons on the glass at the corners.
  const inset = round ? 0 : Math.ceil((context.cornerRadius || 0) * 0.35)
  const z = sizesOf(rw, rh)
  let page: any
  if (view === 'playing' && tuned.s) {
    // A stream typed in by its address shows the name it sends, when it sends one.
    const meta = (sound && sound.meta) || {}
    const named = !tuned.s.id && tuned.s.n === hostOf(tuned.s.u) && typeof meta.name === 'string' && meta.name.trim()
    const station: Station = named ? { ...tuned.s, n: meta.name.trim() } : tuned.s
    page = (
      <NowPlaying
        app={app} t={t} z={z} W={rw} H={rh} round={round} inset={inset} station={station} tuned={tuned} status={status}
        song={status.live ? songOf(sound) : null}
        levels={showLevels && status.live} favorite={favorites.some((each) => sameStation(each, station))}
        stopsAt={stopsAt} volume={volumeOf(app)} muted={muteOf(app, sound)} pictures={s.pictures}
        note={[said, problem, status.problem].filter((x) => x).join(' ')}
      />
    )
  } else {
    page = (
      <Browse
        app={app} t={t} z={z} W={rw} H={rh} round={round} inset={inset} view={view} shelf={shelf}
        items={shelf.kind === 'favorites' ? favorites : listed.key === shelfKey(shelf) ? listed.items : []}
        favorites={favorites} countries={countries.list} tuned={tuned} status={status} pictures={s.pictures}
        note={[said, problem, listProblem, here.ok ? '' : here.why].filter((x) => x).join(' ')} stale={!!listProblem && listed.key === shelfKey(shelf)}
        loading={shelf.kind !== 'favorites' && listed.key !== shelfKey(shelf) && !listProblem} listedAt={listed.at} down={!!listProblem}
      />
    )
  }
  if (!round) return page
  return (
    <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
      <div className={`absolute left-[${(W - side) >> 1}px] top-[${(H - side) >> 1}px] w-[${side}px] h-[${side}px]`}>{page}</div>
    </div>
  )
}

// What keeps the radio quiet that is not the radio's: the frame's mute, or
// its level on the frame page's mixer.
function muteOf(app, sound: any) {
  if (app.frame.sound && app.frame.sound.muted) return 'Frame muted'
  if (sound && sound.mixer && sound.mixer.muted) return 'Muted on the frame'
  return ''
}

// ---------------------------------------------------------------- now playing

const kbpsText = (station: Station) => [station.k, station.b ? `${station.b} kbps` : ''].filter((x) => x).join(' ')
const aboutOf = (station: Station) => [station.t, station.c, kbpsText(station)].filter((x) => x).join(' · ')

function NowPlaying(props: {
  app: any; t: Theme; z: Sizes; W: number; H: number; round: boolean; inset: number; station: Station; tuned: Tuned; status: Status
  song: { artist: string; title: string } | null; levels: boolean; favorite: boolean; stopsAt: number; volume: number
  muted: string; pictures: boolean; note: string
}) {
  const { app, t, z, W, H, round, station, tuned, status, song, favorite, stopsAt, volume } = props
  const s = z.s
  const tall = H > W * 1.25
  const narrow = W < 640 || round
  const pad = Math.max(s(round ? 4 : 18), props.inset)
  // The picture takes its share of the room, up to what suits the words beside it.
  const art = Math.min(
    s(tall ? 300 : 230),
    tall ? Math.round(Math.min(W * 0.5, H * 0.3)) : narrow ? Math.round(Math.min(H * 0.3, W * 0.3)) : Math.round(Math.min(H * 0.4, W * 0.26)),
  )
  const big = s(narrow ? 64 : 76)
  const small = s(narrow ? 48 : 56)
  const sleepText = stopsAt ? `Stops ${clockAt(stopsAt)}` : 'Sleep'
  const chip = status.live ? `bg-[${t.accent}] text-[${t.onAccent}]` : t.button

  const top = (
    <div className={`flex items-center gap-[${s(8)}px]`}>
      <Pill t={t} icon="list" text={narrow ? '' : 'Stations'} size={s(16)} onClick={() => setView('list')} />
      <div className="flex-1" />
      {props.muted ? <Pill t={t} icon="quieter" text={props.muted} size={s(14)} /> : null}
      <div className={`flex items-center gap-[${s(6)}px] rounded-full px-[${s(12)}px] h-[${s(34)}px] ${chip}`}>
        <Icon name={status.live ? 'radio' : tuned.on ? 'timer' : 'stop'} size={s(16)} />
        <span className={`text-[${s(15)}px] font-semibold`}>{status.text}</span>
      </div>
    </div>
  )
  const center = tall ? 'items-center text-center' : 'flex-1'
  const words = (
    <div className={`flex flex-col gap-[${s(6)}px] ${center}`}>
      <span className={`text-[${s(narrow ? 26 : 34)}px] font-bold leading-tight line-clamp-2`}>{station.n}</span>
      {song ? <span className={`text-[${s(narrow ? 20 : 26)}px] leading-tight line-clamp-2`}>{song.title}</span> : null}
      {song && song.artist ? <span className={`text-[${s(narrow ? 16 : 20)}px] truncate ${t.muted}`}>{song.artist}</span> : null}
      <span className={`text-[${s(14)}px] truncate ${t.muted}`}>{aboutOf(station) || hostOf(station.u)}</span>
    </div>
  )
  const transport = (
    <div className={`flex items-center gap-[${s(12)}px]`}>
      <IconButton t={t} icon="prev" size={small} onClick={() => step(app, -1)} />
      <IconButton t={t} icon={tuned.on ? 'stop' : 'play'} size={big} main onClick={() => playOrStop(app)} />
      <IconButton t={t} icon="next" size={small} onClick={() => step(app, 1)} />
    </div>
  )
  const heart = <IconButton t={t} icon={favorite ? 'heart' : 'heartLine'} size={small} on={favorite} onClick={() => toggleFavorite(app)} />
  const timer = <Pill t={t} icon="timer" text={sleepText} size={s(15)} on={!!stopsAt} onClick={() => cycleSleep(app)} />
  const loudness = (
    <div className={`flex items-center gap-[${s(6)}px]`}>
      <IconButton t={t} icon="quieter" size={s(44)} onClick={() => nudgeVolume(app, -VOLUME_STEP)} />
      <span className={`text-[${s(16)}px] font-semibold w-[${s(50)}px] text-center`}>{`${volume}%`}</span>
      <IconButton t={t} icon="louder" size={s(44)} onClick={() => nudgeVolume(app, VOLUME_STEP)} />
    </div>
  )
  const bars = props.levels ? <LevelsHole app={app} t={t} width={W - pad * 2} height={Math.round(H * (tall ? 0.08 : 0.11))} /> : null
  const note = props.note ? <Banner t={t} text={props.note} size={s(15)} /> : null
  const tile = <Tile t={t} station={station} size={art} pictures={props.pictures} />

  if (tall)
    return (
      <div className={`flex flex-col w-[${W}px] h-[${H}px] p-[${pad}px] gap-[${s(14)}px] ${t.page}`}>
        {top}
        <div className={`flex-1 flex flex-col items-center justify-center gap-[${s(16)}px]`}>
          {tile}
          {words}
        </div>
        {note}
        {bars}
        <div className="flex justify-center">{transport}</div>
        <div className="flex items-center justify-between">
          {heart}
          {timer}
          {loudness}
        </div>
      </div>
    )
  return (
    <div className={`flex flex-col w-[${W}px] h-[${H}px] p-[${pad}px] gap-[${s(narrow ? 10 : 14)}px] ${t.page}`}>
      {top}
      <div className={`flex-1 flex items-center gap-[${s(narrow ? 14 : 20)}px]`}>
        {tile}
        {words}
      </div>
      {note}
      {bars}
      {narrow ? (
        <div className={`flex flex-col gap-[${s(10)}px]`}>
          <div className="flex items-center justify-between">
            {transport}
            {heart}
          </div>
          <div className="flex items-center justify-between">
            {timer}
            {loudness}
          </div>
        </div>
      ) : (
        <div className={`flex items-center gap-[${s(16)}px]`}>
          {transport}
          {heart}
          {timer}
          <div className="flex-1" />
          {loudness}
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------- the lists

const TABS: { id: string; icon: string; label: string; short: string }[] = [
  { id: 'favorites', icon: 'heart', label: 'Favorites', short: 'Favorites' },
  { id: 'votes', icon: 'star', label: 'Top voted', short: 'Top' },
  { id: 'clicks', icon: 'listened', label: 'Most listened', short: 'Popular' },
  { id: 'genres', icon: 'genre', label: 'Genres', short: 'Genres' },
  { id: 'countries', icon: 'globe', label: 'Countries', short: 'Countries' },
  { id: 'search', icon: 'search', label: 'Search', short: 'Search' },
]
const capital = (text: string) => (text ? text[0].toUpperCase() + text.slice(1) : text)
// The search typed on the frame, as the field shows it.
let typed = ''

export function shelfTitle(shelf: Shelf, countries: Country[]) {
  if (shelf.kind === 'favorites') return 'Favorites'
  if (shelf.kind === 'votes') return 'Top voted'
  if (shelf.kind === 'clicks') return 'Most listened'
  if (shelf.kind === 'genre') return capital(shelf.arg)
  if (shelf.kind === 'country') {
    const known = countries.find((each) => each[0] === shelf.arg.toUpperCase())
    return known ? known[1] : shelf.arg.length === 2 ? shelf.arg.toUpperCase() : capital(shelf.arg)
  }
  return `"${shelf.arg}"`
}

type BrowseProps = {
  app: any; t: Theme; z: Sizes; W: number; H: number; round: boolean; inset: number; view: View; shelf: Shelf; items: Station[]; favorites: Station[]
  countries: Country[]; tuned: Tuned; status: Status; pictures: boolean; note: string; stale: boolean; loading: boolean; listedAt: number
  down: boolean
}

function Browse(props: BrowseProps) {
  const { app, t, z, W, H, view, shelf, tuned } = props
  const s = z.s
  const pad = Math.max(s(props.round ? 4 : 14), props.inset)
  const iconsOnly = W / TABS.length < s(80)
  const activeTab = view === 'list' ? shelf.kind : view
  const tabs = (
    <div className={`flex items-stretch gap-[${s(6)}px]`}>
      {TABS.map((tab) => {
        const onTab = tab.id === activeTab || (tab.id === 'genres' && activeTab === 'genre') || (tab.id === 'countries' && activeTab === 'country')
        const go = () => {
          if (tab.id === 'genres' || tab.id === 'countries' || tab.id === 'search') setView(tab.id as View)
          else pickShelf({ kind: tab.id as any, arg: '' })
        }
        return (
          <div onClick={go} className={`flex-1 flex flex-col items-center justify-center gap-[${s(2)}px] rounded-[${s(10)}px] py-[${s(7)}px] ${onTab ? t.active : t.button}`}>
            <Icon name={tab.icon} size={s(iconsOnly ? 22 : 20)} />
            {iconsOnly ? null : <span className={`text-[${s(13)}px] font-semibold truncate`}>{W < 700 ? tab.short : tab.label}</span>}
          </div>
        )
      })}
    </div>
  )
  const note = props.note ? <Banner t={t} text={props.note} size={s(14)} /> : null
  let body: any
  if (view === 'genres') body = <Genres t={t} z={z} onPick={(genre) => pickShelf({ kind: 'genre', arg: genre })} />
  else if (view === 'countries')
    body = <Countries t={t} z={z} W={W - pad * 2} countries={props.countries} onPick={(code) => pickShelf({ kind: 'country', arg: code })} />
  else if (view === 'search') body = <Search t={t} z={z} />
  else body = <Stations {...props} />
  return (
    <div className={`flex flex-col w-[${W}px] h-[${H}px] p-[${pad}px] gap-[${s(10)}px] ${t.page}`}>
      {tabs}
      {note}
      {body}
      {tuned.s ? <MiniPlayer app={app} t={t} z={z} station={tuned.s} tuned={tuned} status={props.status} pictures={props.pictures} /> : null}
    </div>
  )
}

function Stations(props: BrowseProps) {
  const { app, t, z, shelf, items, favorites, tuned } = props
  const s = z.s
  const tile = s(52)
  const title = shelfTitle(shelf, props.countries)
  const count = items.length ? `${items.length} station${items.length === 1 ? '' : 's'}` : ''
  const since = props.stale && props.listedAt ? `as of ${clockAt(props.listedAt)}` : ''
  if (!items.length && shelf.kind === 'favorites')
    return (
      <div className={`flex-1 flex flex-col items-center justify-center gap-[${s(14)}px] px-[${s(16)}px]`}>
        <Icon name="heartLine" size={s(48)} />
        <span className={`text-[${s(20)}px] font-semibold text-center`}>No favorites yet</span>
        <span className={`text-[${s(15)}px] text-center ${t.muted}`}>
          Play a station and press the heart to keep it here. A knob or the next and previous keys tune through the favorites.
        </span>
        <Pill t={t} icon="star" text="See the top voted" size={s(16)} onClick={() => pickShelf({ kind: 'votes', arg: '' })} />
      </div>
    )
  const empty = props.loading ? 'Reading the stations'
    : props.down ? 'The list shows when the directory answers. The frame asks again in a minute.'
    : shelf.kind === 'search' ? 'No station this frame can play has that in its name.' : 'No stations here that this frame can play.'
  return (
    <div className={`flex-1 min-h-0 flex flex-col gap-[${s(6)}px]`}>
      <div className={`flex items-end gap-[${s(8)}px] px-[${s(4)}px]`}>
        <span className={`text-[${s(22)}px] font-bold truncate`}>{title}</span>
        <span className={`text-[${s(13)}px] pb-[${s(3)}px] ${t.muted}`}>{[count, since].filter((x) => x).join(', ')}</span>
      </div>
      {items.length ? (
        <div className={`flex-1 min-h-0 overflow-y-auto flex flex-col gap-[${s(4)}px]`}>
          {items.map((station) => {
            const isTuned = sameStation(station, tuned.s)
            const isFavorite = favorites.some((each) => sameStation(each, station))
            return (
              <div
                onClick={() => tune(app, station, true)}
                className={`flex items-center gap-[${s(12)}px] rounded-[${s(12)}px] px-[${s(8)}px] py-[${s(6)}px] ${isTuned ? t.active : ''}`}
              >
                <Tile t={t} station={station} size={tile} pictures={props.pictures} />
                <div className="flex-1 flex flex-col">
                  <span className={`text-[${s(18)}px] font-semibold truncate`}>{station.n}</span>
                  <span className={`text-[${s(13)}px] truncate ${isTuned ? '' : t.muted}`}>{aboutOf(station)}</span>
                </div>
                {isFavorite ? <Icon name="heart" size={s(18)} color={t.accent} /> : null}
                {isTuned && tuned.on ? <Icon name="radio" size={s(18)} /> : null}
              </div>
            )
          })}
        </div>
      ) : (
        <div className="flex-1 flex items-center justify-center">
          <span className={`text-[${s(16)}px] ${t.muted}`}>{empty}</span>
        </div>
      )}
    </div>
  )
}

function MiniPlayer({ app, t, z, station, tuned, status, pictures }: { app: any; t: Theme; z: Sizes; station: Station; tuned: Tuned; status: Status; pictures: boolean }) {
  const s = z.s
  return (
    <div className={`shrink-0 flex items-center gap-[${s(10)}px] rounded-[${s(14)}px] p-[${s(6)}px] ${t.card}`}>
      <div onClick={() => setView('playing')} className={`flex-1 flex items-center gap-[${s(10)}px]`}>
        <Tile t={t} station={station} size={s(40)} pictures={pictures} />
        <div className="flex-1 flex flex-col">
          <span className={`text-[${s(16)}px] font-semibold truncate`}>{station.n}</span>
          <span className={`text-[${s(13)}px] truncate ${t.muted}`}>{status.text}</span>
        </div>
      </div>
      <IconButton t={t} icon={tuned.on ? 'stop' : 'play'} size={s(44)} main onClick={() => playOrStop(app)} />
    </div>
  )
}

function Genres({ t, z, onPick }: { t: Theme; z: Sizes; onPick: (genre: string) => void }) {
  const s = z.s
  return (
    <div className={`flex-1 min-h-0 flex flex-col gap-[${s(8)}px]`}>
      <span className={`text-[${s(22)}px] font-bold px-[${s(4)}px]`}>Genres</span>
      <div className={`flex-1 min-h-0 overflow-y-auto flex flex-wrap content-start gap-[${s(8)}px]`}>
        {GENRES.map((genre) => (
          <Pill t={t} text={capital(genre)} size={s(17)} onClick={() => onPick(genre)} />
        ))}
      </div>
    </div>
  )
}

function Countries({ t, z, W, countries, onPick }: { t: Theme; z: Sizes; W: number; countries: Country[]; onPick: (code: string) => void }) {
  const s = z.s
  const gap = s(8)
  const columns = W >= s(560) ? 2 : 1
  const cell = Math.floor((W - s(10) - gap * (columns - 1)) / columns)
  return (
    <div className={`flex-1 min-h-0 flex flex-col gap-[${s(8)}px]`}>
      <span className={`text-[${s(22)}px] font-bold px-[${s(4)}px]`}>Countries</span>
      <div className={`flex-1 min-h-0 overflow-y-auto flex flex-wrap content-start gap-[${gap}px]`}>
        {countries.map(([code, name, count]) => (
          <div onClick={() => onPick(code)} className={`flex items-center gap-[${s(8)}px] w-[${cell}px] rounded-[${s(10)}px] px-[${s(12)}px] py-[${s(8)}px] ${t.button}`}>
            <span className={`text-[${s(17)}px] font-semibold flex-1 truncate`}>{name}</span>
            <span className={`text-[${s(13)}px] ${t.muted}`}>{String(count)}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

function Search({ t, z }: { t: Theme; z: Sizes }) {
  const s = z.s
  if (!typed) typed = String(frameos.recall('typed') || '')
  const go = () => {
    const words = typed.trim()
    if (!words) return
    frameos.remember('typed', words)
    pickShelf({ kind: 'search', arg: words })
  }
  return (
    <div className={`flex-1 min-h-0 flex flex-col gap-[${s(10)}px]`}>
      <span className={`text-[${s(22)}px] font-bold px-[${s(4)}px]`}>Search</span>
      <div className={`flex items-center gap-[${s(8)}px]`}>
        <input
          className={`flex-1 h-[${s(48)}px] px-[${s(12)}px] rounded-[${s(10)}px] text-[${s(20)}px] ${t.card}`}
          value={typed}
          placeholder="A station's name"
          onChange={(e) => {
            typed = e.target.value
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') go()
          }}
        />
        <Pill t={t} icon="search" text="Find" size={s(17)} onClick={go} />
      </div>
      <span className={`text-[${s(14)}px] px-[${s(4)}px] ${t.muted}`}>Finds the stations whose name holds what you type, the most listened first.</span>
    </div>
  )
}
