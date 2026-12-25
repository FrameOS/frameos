// @name Mixtape
// @background #1b2129
// @refresh 3600
// A music player in the shape of the classic late-90s skinned players: the
// main window (time, the song's name scrolling by, bitrate, mono or stereo,
// the transport, volume, balance, the position, shuffle and repeat, the
// spectrum or the wave), the equalizer (on, auto, a preamp and ten bands, its
// curve, presets) and the playlist. It plays the music of the frame's assets
// (MP3, AAC, FLAC, OGG, WAV, .m3u and .pls playlists) or a stream, and wears
// classic Winamp 2 skins (.wsz): from the assets folder skins, or picked from
// the Winamp Skin Museum on the frame. Without one it wears its own.
//
// How it is drawn: every sheet of the skin goes once into one canvas (the
// atlas), the windows are put together from it one pixel for one in a second
// canvas (the desk), and the desk is enlarged onto the panel in one go with
// placeImage's `pixelated`, a whole number of panel pixels per skin pixel
// where two or more fit: sharp blocks, as the skin was drawn. The playlist's
// words are drawn after, at the panel's own size. Presses are found on the
// desk by the format's own positions (layout.ts), so any skin is pressed in
// the same places.
//
// The sound is the runtime's (frameos.audio, docs/audio.md): the volume is
// this player's share of the frame's, the balance and the equalizer go to the
// frame's mixer, and the visualizer draws what the mixer says is heard. Where
// the frame cannot play (the preview, a board without a speaker) the player
// still draws and says so.
import { ATLAS_H, ATLAS_W, PL_ROW } from './sprites'
import { DARK, PAPER } from './skinart'
import type { Palette } from './skinart'
import { builtinSkin, paintSkin, readSkin, skinName } from './skin'
import type { Skin } from './skin'
import { chooseLayout, hitTest, plRows, toApp, toDesk } from './layout'
import type { Layout, Win } from './layout'
import { begin, drawEq, drawMain, drawPlaylist, playlistRows } from './draw'
import type { Look } from './draw'
import { AUDIO, AUDIO_EMBEDDED, PLAYLIST, clock, isUrl, naturalCompare, nextIndex, presetValues, prevIndex, titleOf, toDb, tracksOf, placeOf, keyOf, folderKey, folderOfKey } from './music'
import type { Track } from './music'
import { askMuseum, downloadSkin, md5From, nameOf } from './museum'
import type { MuseumSkin } from './museum'
import { FilesPage, MuseumPage, PresetsPage, SkinsPage, toneOf } from './ui'
import type { FileItem, SkinItem } from './ui'

type Mode = 'playing' | 'paused' | 'stopped'
export type Player = {
  state: Mode
  index: number
  at: number
  volume: number
  balance: number
  eqOn: boolean
  eqAuto: boolean
  preamp: number
  bands: number[]
  preset: string
  shuffle: boolean
  repeat: boolean
  seed: number
  vis: string
  remaining: boolean
  eq: boolean
  pl: boolean
  second: 'eq' | 'pl'
  one: Win
  focus: Win
  skin: string
  source: string
  removed: string[]
  selected: number
  scroll: number
  seen: Record<string, any>
  eqByTrack: Record<string, { preamp: number; bands: number[] }>
  have: Record<string, string>
  error: string
  seekTo?: number | null
}

export const NEW_PLAYER: Player = {
  state: 'stopped',
  index: 0,
  at: 0,
  volume: 80,
  balance: 0,
  eqOn: false,
  eqAuto: false,
  preamp: 50,
  bands: [50, 50, 50, 50, 50, 50, 50, 50, 50, 50],
  preset: 'Flat',
  shuffle: false,
  repeat: true,
  seed: 1,
  vis: 'spectrum',
  remaining: false,
  eq: true,
  pl: true,
  second: 'pl',
  one: 'main',
  focus: 'main',
  skin: '',
  source: 'music',
  removed: [],
  selected: -1,
  scroll: 0,
  seen: {},
  eqByTrack: {},
  have: {},
  error: '',
}

// ------------------------------------------------------------ settings

export type Settings = {
  source: string
  file: string
  command: string
  skin: string
  skinLink: string
  visualization: string
  volume: number
  shuffle: boolean
  repeat: boolean
  equalizer: string
  windows: string
  desktop: string
  contrast: string
  knob: boolean
}

const on = (v: any, dflt: boolean) => (v === undefined || v === null || v === '' ? dflt : v === true || v === 'true' || v === 1 || v === '1')

export function settingsOf(app: any): Settings {
  const s = app.state || {}
  const vol = Number(s.volume)
  return {
    source: String(s.source ?? 'music').trim(),
    file: String(s.file || '').trim(),
    command: String(s.command || '').trim().toLowerCase(),
    skin: String(s.skin ?? '').trim(),
    skinLink: String(s.skinLink || '').trim(),
    visualization: ['spectrum', 'scope', 'off'].includes(s.visualization) ? s.visualization : 'spectrum',
    volume: Number.isFinite(vol) && String(s.volume ?? '') !== '' ? Math.max(0, Math.min(100, Math.round(vol))) : 80,
    shuffle: on(s.shuffle, false),
    repeat: on(s.repeat, true),
    equalizer: String(s.equalizer || '').trim(),
    windows: ['auto', 'all', 'one'].includes(s.windows) ? s.windows : 'auto',
    desktop: /^#[0-9a-f]{6}$/i.test(String(s.desktop || '')) ? String(s.desktop) : '#1b2129',
    contrast: ['auto', 'color', 'high'].includes(s.contrast) ? s.contrast : 'auto',
    knob: on(s.knob, true),
  }
}

export function playerOf(app: any): Player {
  let saved = app.state && app.state.player
  if (typeof saved === 'string') {
    try {
      saved = saved ? JSON.parse(saved) : null
    } catch (e) {
      saved = null
    }
  }
  const p = { ...NEW_PLAYER, ...(saved && typeof saved === 'object' ? saved : {}) }
  if (!Array.isArray(p.bands) || p.bands.length !== 10) p.bands = NEW_PLAYER.bands.slice()
  return p
}

// A field changed in the settings wins over what was picked on the frame,
// until it changes again: what was applied is kept in `seen`.
export function applySettings(p: Player, s: Settings): Player {
  const next = { ...p, seen: { ...p.seen } }
  const changed = (key: string, value: any) => JSON.stringify(next.seen[key]) !== JSON.stringify(value)
  if (changed('source', s.source)) {
    if (next.seen.source !== undefined || !p.source) {
      next.source = s.source
      next.index = 0
      next.at = 0
      next.removed = []
      next.selected = -1
      next.scroll = 0
    }
    next.seen.source = s.source
  }
  if (changed('skin', s.skin)) {
    if (next.seen.skin !== undefined || s.skin) next.skin = s.skin
    next.seen.skin = s.skin
  }
  for (const key of ['visualization', 'volume', 'shuffle', 'repeat'] as const) {
    const v = s[key]
    if (!changed(key, v)) continue
    if (key === 'visualization') next.vis = v as string
    else (next as any)[key] = v
    next.seen[key] = v
  }
  if (changed('equalizer', s.equalizer)) {
    const preset = presetValues(s.equalizer)
    if (preset) {
      next.preamp = preset.preamp
      next.bands = preset.bands
      next.preset = s.equalizer
      next.eqOn = true
    }
    next.seen.equalizer = s.equalizer
  }
  return next
}

// ------------------------------------------------------------ the transport

export function step(p: Player, n: number, by: 1 | -1): Player {
  if (n <= 0) return p
  const opts = { shuffle: p.shuffle, repeat: p.repeat, seed: p.seed }
  const i = by > 0 ? nextIndex(p.index, n, opts) : prevIndex(p.index, n, opts)
  if (i < 0) return { ...p, state: 'stopped', index: 0, at: 0 }
  return { ...p, index: i, at: 0, selected: i }
}

export function transport(p: Player, what: string, n: number): Player {
  switch (what) {
    case 'play':
      if (p.state === 'paused') return { ...p, state: 'playing' }
      if (p.state === 'playing') return { ...p, at: 0, seekTo: 0 }
      return { ...p, state: n ? 'playing' : 'stopped', at: p.at || 0 }
    case 'pause':
      return p.state === 'playing' ? { ...p, state: 'paused' } : p.state === 'paused' ? { ...p, state: 'playing' } : p
    case 'playPause':
      return p.state === 'playing' ? { ...p, state: 'paused' } : transport(p, 'play', n)
    case 'stop':
      return { ...p, state: 'stopped', at: 0 }
    case 'next':
      return step(p, n, 1)
    case 'prev':
    case 'previous':
      return step(p, n, -1)
  }
  return p
}

// ------------------------------------------------------------ what plays

// The list is kept between renders in the frame's memory (it can be long:
// it is read again only when its stamp moved) and listed again every two
// minutes, so a song put in the folder turns up.
let listing: { source: string; at: number; tracks: Track[]; error: string } | null = null

// A folder's files, or a file's text, by key ("music", "internal:a.wav"). A
// folder is all that is in it, but the top of a storage only its own files:
// everything on the card is no playlist.
let embedded = false // an ESP32, whose player takes MP3 and WAV (set in get)
const plays = () => (embedded ? AUDIO_EMBEDDED : AUDIO)
const inStorage = (storage: string) => (storage === 'assets' ? {} : { storage: storage as 'internal' })
function filesIn(key: string, shallow = false): string[] | null {
  const at = placeOf(key)
  const listed = frameos.listAssets(at.path, { strict: true, ...(shallow || !at.path ? { shallow: true } : {}), ...inStorage(at.storage) })
  return listed && listed.map((path) => keyOf(at.storage, path))
}
function textIn(key: string): string | null {
  const at = placeOf(key)
  return frameos.readAsset(at.path, { text: true, ...inStorage(at.storage) })
}

function listNow(source: string) {
  const now = Date.now()
  const got = tracksOf(source, filesIn, textIn, plays())
  listing = { source, at: now, tracks: got.tracks.slice(0, 5000), error: got.error }
  frameos.remember('tracks', listing)
  frameos.remember('tracksAt', now)
  return listing
}

// Plays a folder, a playlist, a file or a stream; `start` is the song of the
// folder to begin with, which plays alone where the folder does not list it.
function playFrom(p: Player, source: string, start = ''): Player {
  const was = p.state === 'stopped' ? null : tracksNow(p).tracks[p.index]
  let index = start ? listNow(source).tracks.findIndex((t) => t.src === start) : 0
  if (index < 0) {
    source = start
    index = 0
  }
  const now = listing && listing.source === source && start ? listing : listNow(source)
  const again = !!was && !!now.tracks[index] && now.tracks[index].src === was.src
  goTo('player')
  return { ...p, source, index, at: 0, removed: [], scroll: 0, state: 'playing', selected: start ? index : -1, error: '', seekTo: again ? 0 : null }
}

// What the Files app hands over, "<storage>:<path>": a song plays with the
// rest of its folder after it, a playlist or a folder from its start.
function openFile(p: Player, file: string): Player {
  frameos.remember('files', null)
  if (isUrl(file)) return playFrom(p, file)
  const at = placeOf(file)
  const key = folderKey(at.storage, at.path)
  return AUDIO.test(at.path) ? playFrom(p, folderOfKey(key), key) : playFrom(p, key)
}

function tracksNow(p: Player): { tracks: Track[]; error: string } {
  const now = Date.now()
  const stamp = Number(frameos.recall('tracksAt') || 0)
  if (!listing || listing.at !== stamp) listing = stamp ? (frameos.recall('tracks') as any) : null
  if (!listing || listing.source !== p.source || now - listing.at >= 120000 || now < listing.at) {
    listing = listNow(p.source)
  }
  const removed = new Set(p.removed)
  return { tracks: listing.tracks.filter((t) => !removed.has(t.src)), error: listing.error }
}

// ------------------------------------------------------------ the requests of handlers

type Act = [string, any?]
const act = (name: string, arg?: any) => {
  const acts = ((frameos.recall('acts') as Act[] | null) || []).slice(-31)
  acts.push([name, arg])
  frameos.remember('acts', acts)
}
const screenNow = () => String(frameos.recall('screen') || 'player')
const goTo = (screen: string) => frameos.remember('screen', screen)

// Back: a page over the player closes, a window shown alone goes back to
// the main one; on the main window the frame does what it does.
function goBack(screen: string) {
  if (screen !== 'player') {
    act('back')
    return true
  }
  const mode = String(frameos.recall('mode') || '')
  const one = String(frameos.recall('one') || 'main')
  if (mode === 'one' && one !== 'main') {
    act('one', 'main')
    return true
  }
  return false
}

export function onEvent(app: any, context: any) {
  const p = context.payload || {}
  const screen = screenNow()
  if (context.event === 'back') return goBack(screen)
  if (context.event === 'button' && p.role === 'back' && (p.action || 'press') === 'press') return goBack(screen)
  if (context.event === 'keyDown' && p.key === 'Escape') return goBack(screen)
  if (screen !== 'player') return false
  const focus = String(frameos.recall('focus') || 'main')
  if (context.event === 'button') {
    if (p.action && p.action !== 'press') return false
    const role = String(p.role || '')
    const knob = /knob|crown|encoder|dial|rotary|wheel/i.test(String(p.label || ''))
    if (role === 'next' || role === 'prev') {
      const by = role === 'next' ? 1 : -1
      if (knob && focus === 'main' && settingsOf(app).knob) act('volumeBy', by * 4)
      else if (focus === 'pl') act('selectBy', by)
      else act(role)
      return true
    }
    if (role === 'primary') {
      act(focus === 'pl' ? 'playSelected' : 'playPause')
      return true
    }
    return false
  }
  if (context.event === 'keyDown' && !p.ctrl && !p.alt && !p.meta) {
    const key = String(p.key || '')
    const keys: Record<string, Act> = {
      z: ['prev'], x: ['play'], c: ['pause'], v: ['stop'], b: ['next'], s: ['shuffle'], r: ['repeat'], l: ['screen', 'files'],
      ArrowUp: ['volumeBy', 4], ArrowDown: ['volumeBy', -4], ArrowLeft: ['seekBy', -5], ArrowRight: ['seekBy', 5],
      ' ': ['playPause'], Enter: [focus === 'pl' ? 'playSelected' : 'playPause'],
    }
    const a = keys[key] || keys[key.toLowerCase()]
    if (!a) return false
    act(a[0], a[1])
    return true
  }
  if (context.event === 'wheel') {
    const d = Number(p.deltaY) || 0
    if (!d) return false
    act('volumeBy', d < 0 ? 4 : -4)
    return true
  }
  return false
}

// ------------------------------------------------------------ sliders

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))

// The value a slider takes where it is pressed (x, y inside the slider).
export function sliderValue(part: string, x: number, y: number): number {
  if (part === 'volume') return Math.round(clamp(((x - 7) / (68 - 14)) * 100, 0, 100))
  if (part === 'balance') {
    const v = Math.round(clamp(((x - 7) / (38 - 14)) * 200 - 100, -100, 100))
    return Math.abs(v) < 12 ? 0 : v
  }
  if (part === 'position') return clamp((x - 14) / (248 - 29), 0, 1)
  if (part === 'band') return Math.round(clamp(100 - ((y - 5.5) / (62 - 11)) * 100, 0, 100))
  return 0
}
const SLIDERS = ['volume', 'balance', 'position', 'band']

// ------------------------------------------------------------ get

export function get(app: any, context: any) {
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const scale = Number(app.frame.scale) || 1
  const fast = app.frame.fast !== false
  embedded = app.frame.embedded === true
  const s = settingsOf(app)
  const tone = toneOf(app, s.contrast)
  const pal: Palette = tone.paper ? PAPER : DARK
  const desktop = tone.paper ? '#ffffff' : s.desktop
  let p = applySettings(playerOf(app), s)
  const before = JSON.stringify(p)
  const now = Date.now()

  // The settings' do-once requests.
  let { tracks, error: listError } = tracksNow(p)
  if (s.command) {
    p = transport(p, s.command, tracks.length)
    frameos.setState('command', '')
  }
  if (s.skinLink) {
    p = linkSkin(p, s.skinLink)
    frameos.setState('skinLink', '')
  }

  // What was pressed since the last render.
  const acts = (frameos.recall('acts') as Act[] | null) || []
  if (acts.length) frameos.remember('acts', null)
  const lastMode = String(frameos.recall('mode') || 'all')
  for (const [name, arg] of acts) {
    const listed = listing
    p = apply(p, name, arg, tracks, lastMode)
    if (listing !== listed || p.source !== (listing && listing.source)) ({ tracks, error: listError } = tracksNow(p))
  }
  if (s.file) {
    frameos.setState('file', '')
    p = openFile(p, s.file)
    ;({ tracks, error: listError } = tracksNow(p))
  }
  if (p.index >= tracks.length) p.index = 0
  if (!tracks.length && p.state !== 'stopped') p = { ...p, state: 'stopped', at: 0 }

  // ------------------------------------------------ the sound
  const track = tracks[p.index]
  let ref: any = null
  if (p.state !== 'stopped' && track) {
    const ask = (t: Track) =>
      frameos.audio('player', {
        ...(t.stream ? { src: t.src } : { src: placeOf(t.src).path, ...inStorage(placeOf(t.src).storage) }),
        paused: p.state === 'paused',
        start: p.at || 0,
        volume: p.volume / 100,
        balance: p.balance / 100,
        eq: p.eqOn ? { preamp: toDb(p.preamp), bands: p.bands.map(toDb) } : { preamp: 0, bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
        bars: fast && p.vis === 'spectrum' ? 19 : 0,
        wave: fast && p.vis === 'scope' ? 76 : 0,
      })
    ref = ask(track)
    if (ref && ref.state === 'ended') {
      p = step(p, tracks.length, 1)
      if (p.state !== 'stopped' && tracks[p.index]) {
        if (p.eqAuto && p.eqByTrack[tracks[p.index].src]) p = { ...p, ...p.eqByTrack[tracks[p.index].src] }
        ref = ask(tracks[p.index])
      } else ref = null
    } else if (ref && ref.state === 'stopped' && ref.id) {
      // Stopped on the frame page.
      p = { ...p, state: 'stopped', at: 0 }
    }
    if (ref && p.seekTo != null && ref.id) frameos.seekVideo(ref, p.seekTo)
  } else {
    const playing = frameos.audio('player')
    if (playing && playing.id && playing.state !== 'stopped' && playing.state !== 'ended') frameos.releaseVideo(playing)
  }
  p.seekTo = null
  const playingTrack = tracks[p.index]
  const meta = (ref && ref.meta) || {}
  const failed = ref && ref.state === 'error' ? String(ref.error || 'it cannot play here') : ''
  const media = app.frame.sound ? String(app.frame.sound.media || '') : ''
  if (ref && typeof ref.time === 'number' && ref.state === 'playing') p.at = ref.time
  frameos.remember('duration', ref && ref.duration ? ref.duration : null)

  // Save what changed; where it is in a song, every ten seconds.
  const save = () => {
    const lastSaved = Number(frameos.recall('savedAt') || 0)
    const changed = JSON.stringify({ ...p, at: 0 }) !== JSON.stringify({ ...JSON.parse(before), at: 0 })
    if (changed || (p.state === 'playing' && now - lastSaved > 10000)) {
      frameos.setState('player', p)
      frameos.remember('savedAt', now)
    }
  }

  // ------------------------------------------------ the pages over the player
  const screen = screenNow()
  if (screen !== 'player') {
    save()
    return page(app, screen, p, W, H, tone)
  }

  // ------------------------------------------------ the skin
  const atlas = frameos.canvas('skin', ATLAS_W, ATLAS_H, '#000000')
  const wantSkin = `${p.skin}|${tone.paper ? 'paper' : 'dark'}`
  let skin = frameos.recall('skinInfo') as Skin | null
  if (!atlas) throw new Error('No room for the skin on this frame')
  if (atlas.fresh || frameos.recall('atlasSkin') !== wantSkin || !skin) {
    skin = p.skin ? readSkin(p.skin, pal) : builtinSkin(pal)
    if (skin.error) {
      p = { ...p, error: `${skin.name}: ${skin.error}` }
      skin = builtinSkin(pal)
    } else if (p.skin && p.error) p = { ...p, error: '' }
    paintSkin(atlas, skin, pal)
    frameos.remember('atlasSkin', wantSkin)
    frameos.remember('skinInfo', skin)
  }

  // ------------------------------------------------ the windows
  // Where nothing is heard, a line under the windows says where Mixtape
  // plays: room is kept for it where the skin stays as big without it.
  const notice = soundNotice(failed, media, ref, p, tracks.length, listError)
  const layoutFor = (ph: number) =>
    chooseLayout({
      pw: Math.round(W * scale),
      ph,
      scale,
      round: context.round === true || app.frame.round === true,
      eq: p.eq,
      pl: p.pl,
      second: p.second,
      one: p.one,
      windows: s.windows,
    })
  let L = layoutFor(Math.round(H * scale))
  if (notice && H - (L.box[1] + L.box[3]) < 24) {
    const kept = layoutFor(Math.round((H - 88) * scale))
    if (kept.zoom === L.zoom && kept.wins.length === L.wins.length) L = kept
  }
  frameos.remember('mode', L.mode)
  frameos.remember('one', p.one)
  frameos.remember('focus', p.focus)
  const pl = L.wins.find((w) => w.win === 'pl')
  const rows = pl ? plRows(pl) : 0
  if (pl && p.selected >= 0 && (p.selected < p.scroll || p.selected >= p.scroll + rows)) p.scroll = Math.max(0, p.selected - Math.floor(rows / 2))
  p.scroll = clamp(p.scroll, 0, Math.max(0, tracks.length - rows))
  frameos.remember('scrollAt', p.scroll)
  frameos.remember('rowsOf', Math.max(1, tracks.length - rows))
  save()

  const press = frameos.recall('press') as any
  const look = lookOf(p, skin, ref, tracks, playingTrack, meta, failed, media, listError, fast, now, rows, press)
  const desk = frameos.canvas('desk', L.w, L.h, desktop)
  if (!desk) throw new Error('No room for the windows on this frame')
  frameos.clear(desk, { color: desktop })
  begin(desk, atlas)
  for (const w of L.wins) {
    if (w.win === 'main') drawMain(look, w, desktop)
    else if (w.win === 'eq') drawEq(look, w, desktop)
    else drawPlaylist(look, w)
  }
  // The selected row's ground, in the desk with the rest.
  if (pl && p.selected >= p.scroll && p.selected < p.scroll + rows) {
    const r = playlistRows(pl, rows)[p.selected - p.scroll]
    frameos.clear(desk, { color: skin.pl.selectedbg, box: [r.x, r.y, r.w, r.h] })
  }
  const canvas = frameos.canvas()
  if (canvas) frameos.clear(canvas, { color: desktop })
  frameos.placeImage(canvas, desk, { part: [0, 0, L.w, L.h], box: L.box, pixelated: true })

  // The playlist's words, at the panel's size.
  if (pl) {
    const size = (9 * L.zoom) / scale
    playlistRows(pl, rows).forEach((r, k) => {
      const i = p.scroll + k
      const t = tracks[i]
      if (!t) return
      const [x, y] = toApp(L, r.x, r.y)
      const w = (r.w * L.zoom) / scale
      const h = (r.h * L.zoom) / scale
      const color = i === p.index && p.state !== 'stopped' ? skin!.pl.current : skin!.pl.normal
      const secs = t.seconds ?? (i === p.index && ref && ref.duration ? ref.duration : undefined)
      const time = secs ? clock(secs) : ''
      const tw = time ? size * 0.62 * (time.length + 1) : 0
      const most = Math.max(4, Math.floor((w - tw - size) / (size * 0.56)))
      const name = `${i + 1}. ${t.title}`
      frameos.text(canvas, {
        text: name.length > most ? name.slice(0, most - 1) + '\u2026' : name,
        box: [x + size * 0.3, y, w - tw - size * 0.3, h], position: 'left', fontSize: size, fontColor: color, padding: 0, borderWidth: 0, overflow: 'visible',
      })
      if (time) frameos.text(canvas, { text: time, box: [x + w - tw, y, tw - size * 0.3, h], position: 'right', fontSize: size, fontColor: color, padding: 0, borderWidth: 0, overflow: 'visible' })
    })
  }

  // Where the sound goes, under the windows where there is room for it.
  const below = H - (L.box[1] + L.box[3])
  if (notice && below >= 18) {
    const top = L.box[1] + L.box[3] + 4
    const tall = Math.min(below - 6, 40)
    // On round glass, as wide as the circle is at the line's lower edge.
    const r = W / 2
    const dy = Math.min(r, Math.abs(top + tall - H / 2))
    const side = context.round === true || app.frame.round === true ? Math.max(8, r - Math.sqrt(r * r - dy * dy) + 6) : 8
    frameos.text(canvas, { text: notice, box: [side, top, W - 2 * side, tall], fontSize: Math.min(16, below * 0.45), fontColor: tone.paper ? '#000000' : '#c9d1db', padding: 0, borderWidth: 0 })
  }

  // ------------------------------------------------ when to draw again
  if (failed || (!tracks.length && !listError)) frameos.setNextSleep(3600)
  // The visualization at 30 frames a second where a render is cheap (the
  // browser, a Pi), and as fast as an ESP32 draws its whole UI beside the
  // decoder without rendering back to back.
  else if (fast && p.state === 'playing') frameos.setNextSleep(p.vis !== 'off' && L.wins.some((w) => w.win === 'main') ? (app.frame.embedded === true ? 0.2 : 1 / 30) : 0.25)
  else if (fast && p.state === 'paused') frameos.setNextSleep(0.5)
  else if (p.state === 'playing') {
    const left = ref && ref.duration ? ref.duration - (ref.time || 0) : 60
    frameos.setNextSleep(clamp(Math.ceil(left) + 1, 20, 300))
  } else frameos.setNextSleep(3600)

  return (
    <div
      className="w-full h-full"
      onPointerDown={(e) => pointer('down', e, L, fast)}
      onPointerMove={(e) => pointer('move', e, L, fast)}
      onPointerUp={(e) => pointer('up', e, L, fast)}
    />
  )
}

// ------------------------------------------------------------ the look

function marqueeOf(p: Player, track: Track | undefined, meta: any, ref: any, failed: string, media: string, listError: string) {
  if (listError) return listError.toUpperCase()
  if (!track) return 'MIXTAPE'
  let name = track.title
  if (meta.stream) name = String(meta.stream)
  else if (meta.title) name = meta.artist ? `${meta.artist} - ${meta.title}` : String(meta.title)
  else if (track.stream && meta.name) name = String(meta.name)
  const len = ref && ref.duration ? ref.duration : track.seconds
  let text = `${p.index + 1}. ${name}${len ? ` (${clock(len)})` : ''}`
  // What stops the sound comes first, so a marquee that stands still says it.
  if (failed && p.state !== 'stopped') text = `${failed.replace(/\.$/, '')} - ${text}`
  else if (!media && p.state !== 'stopped') text = `No speaker here - ${text}`
  if (p.error) text = `${p.error} - ${text}`
  return text
}

function lookOf(p: Player, skin: Skin, ref: any, tracks: Track[], track: Track | undefined, meta: any, failed: string, media: string, listError: string, fast: boolean, now: number, rows: number, press: any): Look {
  const full = marqueeOf(p, track, meta, ref, failed, media, listError)
  let marquee = full
  if (full.length > 31 && fast && p.state === 'playing' && !failed) {
    const loop = full + '  ***  '
    const k = Math.floor(now / 180) % loop.length
    marquee = (loop + loop).slice(k, k + 31)
  }
  // Bars that fall slowly and peaks that hang, from what the mixer hears.
  let bars: number[] | null = null
  let peaks: number[] | null = null
  if (ref && Array.isArray(ref.bars) && ref.bars.length && p.state === 'playing') {
    const kept = (frameos.recall('vis') as any) || {}
    const lastBars: number[] = kept.bars || []
    const lastPeaks: number[] = kept.peaks || []
    const fall: number[] = kept.fall || []
    bars = []
    peaks = []
    const nextFall: number[] = []
    for (let i = 0; i < 19; i++) {
      const v = clamp(Number(ref.bars[Math.floor((i * ref.bars.length) / 19)]) || 0, 0, 1) * 16
      const b = Math.max(v, (lastBars[i] || 0) - 1.5)
      bars.push(b)
      let pk = lastPeaks[i] || 0
      let f = fall[i] || 0
      if (b >= pk) {
        pk = b
        f = 0
      } else {
        f = f ? f * 1.12 : 0.18
        pk = Math.max(b, pk - f)
      }
      peaks.push(pk)
      nextFall.push(f)
    }
    frameos.remember('vis', { bars, peaks, fall: nextFall })
  }
  const wave = ref && Array.isArray(ref.wave) && ref.wave.length && p.state === 'playing' ? ref.wave : null
  const time = ref && typeof ref.time === 'number' ? ref.time : p.at
  const duration = ref && ref.duration ? ref.duration : track ? track.seconds ?? null : null
  const total = tracks.reduce((sum, t) => sum + (t.seconds || 0), 0)
  const dragging = press && SLIDERS.includes(press.part) ? press : null
  const position = dragging && dragging.part === 'position' ? dragging.value : duration && p.state !== 'stopped' ? time / duration : null
  return {
    skin,
    state: p.state,
    working: p.state === 'playing' && !failed && !!(ref && ref.id),
    time,
    duration,
    remaining: p.remaining,
    hideTime: p.state === 'paused' && fast && Math.floor(now / 500) % 2 === 1,
    marquee: marquee.toUpperCase(),
    kbps: meta.bitrate ? String(Math.round(meta.bitrate)) : '',
    khz: meta.rate ? String(Math.round(meta.rate / 1000)) : '',
    channels: Number(meta.channels) || 0,
    volume: p.volume,
    balance: p.balance,
    position: track && !(track.stream && !duration) ? position : null,
    shuffle: p.shuffle,
    repeat: p.repeat,
    eqShown: p.eq,
    plShown: p.pl,
    eqOn: p.eqOn,
    eqAuto: p.eqAuto,
    preamp: p.preamp,
    bands: p.bands,
    pressed: press ? press.key : '',
    focus: p.focus,
    vis: p.vis,
    bars,
    peaks,
    wave,
    scroll: p.scroll,
    rows,
    count: tracks.length,
    totalText: !tracks.length ? '' : `${p.state === 'stopped' ? '' : clock(time) + '/'}${total ? clock(total) : tracks.length + (tracks.length === 1 ? ' SONG' : ' SONGS')}`.toUpperCase(),
  }
}

function soundNotice(failed: string, media: string, ref: any, p: Player, n: number, listError: string) {
  if (listError) return listError
  if (failed && media) return `${failed.replace(/\.$/, '')}.`
  if (failed) return `${failed.replace(/\.$/, '')}. Mixtape plays on a frame with a speaker, HDMI or headphones.`
  if (!media) return 'This frame has no sound output: Mixtape plays on a frame with a speaker, HDMI or headphones.'
  if (ref && ref.audible === false && p.state === 'playing') return 'Playing, but nothing is heard: the frame or this player is muted on the frame page.'
  if (!n) return ''
  return ''
}

// ------------------------------------------------------------ what a press does

function pointer(kind: 'down' | 'move' | 'up', e: any, L: Layout, fast: boolean) {
  const [dx, dy] = toDesk(L, Number(e.localX) || 0, Number(e.localY) || 0)
  let press = frameos.recall('press') as any
  if (kind === 'down') {
    const hit = hitTest(L, dx, dy)
    if (!hit) return false
    const key = `${hit.win}:${hit.part}${hit.part === 'band' ? ':' + hit.index : ''}`
    press = { key, win: hit.win, part: hit.part, index: hit.index, ox: dx - hit.x, oy: dy - hit.y, w: hit.w, h: hit.h, dy, moved: false, scroll: Number(frameos.recall('scrollAt') || 0) }
    if (SLIDERS.includes(hit.part)) {
      press.value = sliderValue(hit.part, hit.x, hit.y)
      if (hit.part !== 'position') act('slide', { part: hit.part, index: hit.index, value: press.value })
    }
    frameos.remember('press', press)
    act('focus', hit.win)
    return fast
  }
  if (!press) return false
  if (kind === 'move') {
    if (!(Number(e.buttons) & 1) && e.pointerType !== 'touch') return false
    if (SLIDERS.includes(press.part)) {
      const v = sliderValue(press.part, dx - press.ox, dy - press.oy)
      if (v === press.value) return false
      press.value = v
      frameos.remember('press', press)
      if (press.part !== 'position') act('slide', { part: press.part, index: press.index, value: v })
      return fast
    }
    if (press.part === 'row' || press.part === 'scroll') {
      const rowsBy = press.part === 'scroll' ? ((dy - press.dy) / Math.max(1, press.h - 18)) * Number(frameos.recall('rowsOf') || 1) : -(dy - press.dy) / PL_ROW
      if (Math.abs(dy - press.dy) > 4) press.moved = true
      frameos.remember('press', press)
      if (press.moved) act('scrollTo', press.scroll + rowsBy)
      return fast && press.moved
    }
    return false
  }
  // up
  frameos.remember('press', null)
  if (SLIDERS.includes(press.part)) {
    const v = sliderValue(press.part, dx - press.ox, dy - press.oy)
    if (press.part === 'position') act('seek', v)
    else act('slide', { part: press.part, index: press.index, value: v })
    return true
  }
  if (press.part === 'row') {
    if (!press.moved) {
      const row = Math.floor((dy - press.oy - 3) / PL_ROW)
      act('playRow', row)
    }
    return true
  }
  if (press.part === 'scroll') return true
  const hit = hitTest(L, dx, dy)
  const key = hit ? `${hit.win}:${hit.part}${hit.part === 'band' ? ':' + hit.index : ''}` : ''
  if (key === press.key) act('press', key)
  return true
}

function eqSaved(p: Player, tracks: Track[]): Player {
  if (!p.eqAuto || !tracks[p.index]) return p
  const map = { ...p.eqByTrack, [tracks[p.index].src]: { preamp: p.preamp, bands: p.bands.slice() } }
  const keys = Object.keys(map)
  if (keys.length > 64) delete map[keys[0]]
  return { ...p, eqByTrack: map }
}

export function apply(p: Player, name: string, arg: any, tracks: Track[], mode: string): Player {
  const n = tracks.length
  const onTrack = (q: Player) => (q.eqAuto && tracks[q.index] && q.eqByTrack[tracks[q.index].src] ? { ...q, ...q.eqByTrack[tracks[q.index].src] } : q)
  switch (name) {
    case 'play':
    case 'pause':
    case 'stop':
    case 'playPause':
      return transport(p, name, n)
    case 'next':
    case 'prev':
      return onTrack(transport(p, name, n))
    case 'shuffle':
      return { ...p, shuffle: !p.shuffle, seed: (p.seed * 7919 + 13) % 1000003 }
    case 'repeat':
      return { ...p, repeat: !p.repeat }
    case 'volumeBy':
      return { ...p, volume: clamp(p.volume + Number(arg || 0), 0, 100) }
    case 'seekBy':
      return p.state === 'stopped' ? p : { ...p, seekTo: Math.max(0, p.at + Number(arg || 0)), at: Math.max(0, p.at + Number(arg || 0)) }
    case 'seek': {
      const len = tracks[p.index] ? tracks[p.index].seconds || Number(frameos.recall('duration') || 0) : 0
      const t = Number(arg) * (len || 0)
      return len ? { ...p, seekTo: t, at: t } : p
    }
    case 'selectBy':
      return { ...p, selected: clamp((p.selected < 0 ? p.index : p.selected) + Number(arg || 0), 0, Math.max(0, n - 1)) }
    case 'playSelected':
      return p.selected >= 0 && p.selected < n ? onTrack({ ...p, index: p.selected, at: 0, state: 'playing', seekTo: p.selected === p.index ? 0 : null }) : transport(p, 'playPause', n)
    case 'playRow': {
      const i = p.scroll + Number(arg)
      if (!(i >= 0 && i < n)) return p
      return onTrack({ ...p, index: i, selected: i, at: 0, state: 'playing', seekTo: i === p.index ? 0 : null })
    }
    case 'scrollTo':
      return { ...p, scroll: Math.max(0, Math.round(Number(arg) || 0)) }
    case 'focus':
      return { ...p, focus: arg as Win }
    case 'one':
      return { ...p, one: arg as Win, focus: arg as Win }
    case 'slide': {
      const v = Number(arg.value)
      if (arg.part === 'volume') return { ...p, volume: v }
      if (arg.part === 'balance') return { ...p, balance: v }
      if (arg.part === 'band') {
        if (arg.index === -1) return eqSaved({ ...p, preamp: v, preset: '' }, tracks)
        const bands = p.bands.slice()
        bands[arg.index] = v
        return eqSaved({ ...p, bands, preset: '' }, tracks)
      }
      return p
    }
    case 'press':
      return pressed(p, String(arg), tracks, mode)
    case 'screen':
      goTo(String(arg))
      return p
    case 'preset': {
      const v = presetValues(String(arg))
      goTo('player')
      return v ? eqSaved({ ...p, preamp: v.preamp, bands: v.bands, preset: String(arg), eqOn: true }, tracks) : p
    }
    case 'back':
      backFromPage()
      return p
    default:
      return pageAct(p, name, arg, tracks)
  }
}

function pressed(p: Player, key: string, tracks: Track[], mode: string): Player {
  const n = tracks.length
  const [win, part] = key.split(':')
  switch (part) {
    case 'play':
    case 'pause':
    case 'stop':
      return transport(p, part, n)
    case 'prev':
    case 'next':
      return apply(p, part, null, tracks, mode)
    case 'eject':
    case 'add':
    case 'list':
      goTo('files')
      return p
    case 'options':
    case 'about':
      goTo('skins')
      return p
    case 'shuffle':
    case 'repeat':
      return apply(p, part, null, tracks, mode)
    case 'time':
      return { ...p, remaining: !p.remaining }
    case 'vis':
      return { ...p, vis: p.vis === 'spectrum' ? 'scope' : p.vis === 'scope' ? 'off' : 'spectrum' }
    case 'eqButton':
      if (mode === 'one') return { ...p, eq: true, one: 'eq', focus: 'eq' }
      return { ...p, eq: !p.eq, second: !p.eq ? 'eq' : p.second }
    case 'plButton':
      if (mode === 'one') return { ...p, pl: true, one: 'pl', focus: 'pl' }
      return { ...p, pl: !p.pl, second: !p.pl ? 'pl' : p.second }
    case 'close':
      if (win === 'eq') return mode === 'one' ? { ...p, one: 'main', focus: 'main' } : { ...p, eq: false, focus: 'main' }
      if (win === 'pl') return mode === 'one' ? { ...p, one: 'main', focus: 'main' } : { ...p, pl: false, focus: 'main' }
      return p
    case 'title':
      return mode === 'one' && win !== 'main' ? { ...p, one: 'main', focus: 'main' } : p
    case 'on':
      return { ...p, eqOn: !p.eqOn }
    case 'auto':
      return { ...p, eqAuto: !p.eqAuto }
    case 'presets':
      goTo('presets')
      return p
    case 'rem': {
      const i = p.selected >= 0 ? p.selected : -1
      if (i < 0 || !tracks[i]) return p
      const removed = p.removed.concat([tracks[i].src]).slice(-500)
      const index = i < p.index ? p.index - 1 : p.index
      return { ...p, removed, index, selected: Math.min(i, n - 2) }
    }
    case 'sel':
      return { ...p, selected: p.index }
  }
  return p
}

// ------------------------------------------------------------ a skin by link

function linkSkin(p: Player, link: string): Player {
  const md5 = md5From(link)
  let skin: MuseumSkin | null = null
  if (md5) {
    const got = askMuseum('skin', { md5 })
    if (got.error || !got.skins.length) return { ...p, error: got.error || 'The museum has no such skin' }
    skin = got.skins[0]
  } else if (/^https:\/\/\S+\.(wsz|zip)(\?\S*)?$/i.test(link)) {
    const file = decodeURIComponent(link.split(/[?#]/)[0].split('/').pop() || 'skin.wsz')
    skin = { md5: '', name: nameOf(file), file, shot: '', wsz: link, page: link }
  } else {
    return { ...p, error: 'Not a skin link: a Winamp Skin Museum link, an md5, or an https address of a .wsz' }
  }
  if (skin.md5 && p.have[skin.md5] && frameos.assetExists(p.have[skin.md5])) return { ...p, skin: p.have[skin.md5], error: '' }
  const done = downloadSkin(skin)
  if (!done.path) return { ...p, error: done.error || 'The skin did not download' }
  return { ...p, skin: done.path, error: '', have: skin.md5 ? { ...p.have, [skin.md5]: done.path } : p.have }
}

// ------------------------------------------------------------ the pages

// dir null: not looked anywhere yet, so the folder of what plays.
type Files = { dir: string | null; url: string; page: number }
type Museum = { list: string; query: string; skins: MuseumSkin[]; count: number | null; offset: number; more: boolean; status: string; busy: string; detail: MuseumSkin | null; page: number; want: string; confirm?: string }

const filesNow = (): Files => (frameos.recall('files') as any) || { dir: null, url: '', page: 0 }
const museumNow = (): Museum =>
  (frameos.recall('museum') as any) || { list: 'popular', query: '', skins: [], count: null, offset: 0, more: false, status: '', busy: '', detail: null, page: 0, want: 'popular' }

function backFromPage() {
  const screen = screenNow()
  if (screen === 'museum') {
    const m = museumNow()
    if (m.detail) {
      frameos.remember('museum', { ...m, detail: null, status: '' })
      return
    }
    goTo('skins')
    return
  }
  goTo('player')
}

function pageAct(p: Player, name: string, arg: any, tracks: Track[]): Player {
  const f = filesNow()
  const m = museumNow()
  switch (name) {
    case 'filesDir':
      frameos.remember('files', { ...f, dir: String(arg), page: 0 })
      return p
    case 'filesUrl':
      frameos.remember('files', { ...f, url: String(arg) })
      return p
    case 'filesPage':
      frameos.remember('files', { ...f, page: Math.max(0, f.page + Number(arg)) })
      return p
    case 'playSource': {
      const { source, start } = arg as { source: string; start?: string }
      return playFrom(p, source, start)
    }
    case 'useSkin':
      goTo('player')
      return { ...p, skin: String(arg || ''), error: '' }
    case 'deleteSkin': {
      const path = String(arg)
      if (m.confirm !== path) {
        frameos.remember('museum', { ...m, confirm: path })
        return p
      }
      frameos.deleteAsset(path)
      frameos.remember('museum', { ...m, confirm: '' })
      const have = { ...p.have }
      for (const k of Object.keys(have)) if (have[k] === path) delete have[k]
      return { ...p, have, skin: p.skin === path ? '' : p.skin }
    }
    case 'museumList':
      frameos.remember('museum', { ...m, list: String(arg), skins: [], offset: 0, page: 0, detail: null, want: String(arg), status: '' })
      return p
    case 'museumQuery':
      frameos.remember('museum', { ...m, query: String(arg).slice(0, 80) })
      return p
    case 'museumSearch':
      frameos.remember('museum', { ...m, list: 'search', skins: [], offset: 0, page: 0, detail: null, want: 'search', status: '' })
      return p
    case 'museumMore':
      frameos.remember('museum', { ...m, want: 'more' })
      return p
    case 'museumPage': {
      const per = Number(frameos.recall('perPage') || 6)
      const page = Math.max(0, m.page + Number(arg))
      const need = (page + 1) * per > m.skins.length && m.more
      frameos.remember('museum', { ...m, page, want: need ? 'more' : '' })
      return p
    }
    case 'museumPick':
      frameos.remember('museum', { ...m, detail: arg, want: 'detail', status: '' })
      return p
    case 'museumUse':
      frameos.remember('museum', { ...m, want: 'download', busy: 'Downloading...' })
      return p
  }
  void tracks
  return p
}

function listFolder(dir: string): { items: FileItem[]; error: string } {
  const listed = filesIn(dir, true)
  const at = placeOf(dir).path
  if (listed == null) return { items: [], error: at ? `The folder ${at} is not there` : 'The files cannot be read here' }
  const items: FileItem[] = []
  for (const path of listed) {
    const folder = path.endsWith('/')
    const clean = folder ? path.slice(0, -1) : path
    const name = placeOf(clean).path.split('/').pop() || clean
    if (name.startsWith('.')) continue
    if (folder) items.push({ name, path: clean, kind: 'folder' })
    else if (PLAYLIST.test(name)) items.push({ name, path: clean, kind: 'playlist' })
    else if (plays().test(name)) items.push({ name: titleOf(clean), path: clean, kind: 'audio' })
  }
  const rank = { folder: 0, playlist: 1, audio: 2 }
  items.sort((a, b) => rank[a.kind] - rank[b.kind] || naturalCompare(a.name, b.name))
  return { items, error: '' }
}

function page(app: any, screen: string, p: Player, W: number, H: number, t: ReturnType<typeof toneOf>) {
  frameos.setNextSleep(3600)
  if (screen === 'files') {
    const f = filesNow()
    // The top is the assets', or where there are two storages a list of them.
    const storages = (Array.isArray(app.frame.storages) ? app.frame.storages : []).filter((x: any) => x && (x.id === 'assets' || x.id === 'internal'))
    const top = storages.length > 1 ? '' : '/'
    const look = (dir: string) =>
      dir ? listFolder(dir) : { items: storages.map((x: any): FileItem => ({ name: x.name, path: x.id === 'assets' ? '/' : `${x.id}:`, kind: 'folder' })), error: '' }
    let dir = f.dir == null ? (isUrl(p.source) ? top : AUDIO.test(p.source) || PLAYLIST.test(p.source) ? folderOfKey(p.source) : p.source || top) : f.dir || top
    let { items, error } = look(dir)
    // A folder that is not there, or has nothing in it, is no place to start.
    if (f.dir == null && dir !== top && (error || !items.length)) ({ items, error } = look((dir = top)))
    const at = placeOf(dir)
    const store = storages.find((x: any) => x.id === at.storage)
    const title = dir ? [storages.length > 1 && store ? store.name : '', at.path].filter(Boolean).join(': ') || 'Files' : 'Files'
    const per = Math.max(3, Math.floor((H - 130) / (t.big ? 52 : 44)))
    const pages = Math.max(1, Math.ceil(items.length / per))
    const pageNo = Math.min(f.page, pages - 1)
    const shown = t.fast ? items : items.slice(pageNo * per, (pageNo + 1) * per)
    const up = at.path ? folderOfKey(folderKey(at.storage, at.path)) : top
    return (
      <FilesPage t={t} title={title} canUp={dir !== top} canPlay={items.some((i) => i.kind === 'audio' || (!!at.path && i.kind === 'folder'))} kinds={plays() === AUDIO ? 'MP3, AAC (m4a), FLAC, OGG or WAV' : 'MP3 or WAV'} items={shown} error={error} url={f.url} page={pageNo} pages={pages}
        onBack={() => act('back')} onUp={() => act('filesDir', up)} onPage={(d) => act('filesPage', d)}
        onOpen={(item) => (item.kind === 'folder' ? act('filesDir', item.path) : item.kind === 'playlist' ? act('playSource', { source: item.path }) : act('playSource', { source: dir, start: item.path }))}
        onPlayFolder={() => act('playSource', { source: dir })}
        onUrl={(v) => act('filesUrl', v)}
        onPlayUrl={() => (isUrl(f.url) ? act('playSource', { source: f.url.trim() }) : null)} />
    )
  }
  if (screen === 'skins') {
    const m = museumNow()
    const listed = frameos.listAssets('skins') || []
    const items: SkinItem[] = listed.filter((x) => /\.(wsz|zip)$/i.test(x)).sort(naturalCompare).map((path) => ({ name: skinName(path), path, mine: true }))
    if (p.skin && !items.some((i) => i.path === p.skin)) items.unshift({ name: skinName(p.skin), path: p.skin, mine: false })
    return (
      <SkinsPage t={t} current={p.skin} items={items} status={p.error} confirm={m.confirm || ''}
        onBack={() => act('back')} onUse={(path) => act('useSkin', path)} onDelete={(path) => act('deleteSkin', path)}
        onMuseum={() => act('screen', 'museum')} />
    )
  }
  if (screen === 'presets') {
    return (
      <PresetsPage t={t} current={p.preset} onBack={() => act('back')}
        onPick={(name) => act('preset', name)} />
    )
  }
  return museumScreen(p, W, H, t)
}

const PAGE = 24

function museumScreen(p: Player, W: number, H: number, t: ReturnType<typeof toneOf>) {
  let m = museumNow()
  const cols = Math.max(2, Math.floor(W / (t.big ? 200 : 150)))
  const cardW = Math.floor((W - 16 - (cols - 1) * 8) / cols)
  const cardH = Math.round((cardW * 348) / 275) + 30
  const perPage = Math.max(cols, cols * Math.max(1, Math.floor((H - 170) / (cardH + 8))))
  frameos.remember('perPage', perPage)
  const first = t.fast ? PAGE : Math.max(perPage, 6)
  const fetchList = (append: boolean) => {
    const offset = append ? m.offset : 0
    let at = offset
    if (m.list === 'random' && !append) at = Math.floor(Math.random() * Math.max(1, (Number(frameos.recall('approved')) || 20000) - first))
    const got = askMuseum(m.list, { first, offset: at, query: m.query })
    if (m.list === 'random' && got.count) frameos.remember('approved', got.count)
    const skins = append ? m.skins.concat(got.skins) : got.skins
    m = {
      ...m, skins, offset: at + first, busy: '', want: '',
      more: !got.error && got.skins.length > 0,
      status: got.error ? got.error : skins.length ? '' : m.list === 'search' ? `No skins found for "${m.query}"` : 'The museum sent no skins',
    }
  }
  if (m.want === 'popular' || m.want === 'random' || m.want === 'search' || (!m.skins.length && !m.status && !m.detail)) {
    if (m.list !== 'search' || m.query.trim()) fetchList(false)
    else m = { ...m, want: '', status: 'Type a name to search for' }
  } else if (m.want === 'more') fetchList(true)
  else if (m.want === 'detail' && m.detail) {
    const got = askMuseum('skin', { md5: m.detail.md5 })
    m = { ...m, want: '', detail: got.skins[0] ? got.skins[0] : m.detail }
  } else if (m.want === 'download' && m.detail) {
    const skin = m.detail
    if (p.have[skin.md5] && frameos.assetExists(p.have[skin.md5])) {
      p = { ...p, skin: p.have[skin.md5] }
      m = { ...m, want: '', busy: '', status: '' }
      frameos.setState('player', p)
      frameos.remember('museum', m)
      goTo('player')
      frameos.setNextSleep(0.01)
      return <div className="w-full h-full" />
    }
    const done = downloadSkin(skin)
    if (done.path) {
      p = { ...p, skin: done.path, have: { ...p.have, [skin.md5]: done.path }, error: '' }
      frameos.setState('player', p)
      m = { ...m, want: '', busy: '', status: '' }
      frameos.remember('museum', m)
      goTo('player')
      frameos.setNextSleep(0.01)
      return <div className="w-full h-full" />
    }
    m = { ...m, want: '', busy: '', status: done.error || 'The skin did not download' }
  }
  frameos.remember('museum', m)
  const have: Record<string, string> = p.have
  return (
    <MuseumPage t={t} W={W} H={H} list={m.list} query={m.query} skins={m.skins} status={m.status} busy={m.busy}
      more={m.more} detail={m.detail} have={have} page={m.page} perPage={perPage}
      onBack={() => act('back')} onList={(k) => act('museumList', k)} onQuery={(q) => act('museumQuery', q)}
      onSearch={() => act('museumSearch')} onPick={(s) => act('museumPick', s)} onUse={() => act('museumUse')}
      onMore={() => act('museumMore')} onPage={(d) => act('museumPage', d)}
      onScroll={(top) => {
        const rowsShown = Math.ceil(m.skins.length / cols)
        if (m.more && top + H > rowsShown * (cardH + 8) - cardH) {
          act('museumMore')
          return true
        }
        return false
      }} />
  )
}
