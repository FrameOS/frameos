// What plays: a folder of the assets, a playlist file (.m3u, .pls) or a
// stream's address, made into one list of tracks; the order shuffle and
// repeat walk it in; the time as the display's four digits; the equalizer's
// presets and the curve its graph draws.

export type Track = { src: string; title: string; seconds?: number; stream?: boolean }

export const AUDIO = /\.(mp3|m4a|m4b|aac|flac|ogg|oga|opus|wav|wma|mka|webm|aiff?)$/i
// What an ESP32's player decodes; a Pi's ffmpeg takes all of AUDIO.
export const AUDIO_EMBEDDED = /\.(mp3|wav)$/i
export const PLAYLIST = /\.(m3u8?|pls)$/i
export const isUrl = (s: string) => /^https?:\/\//i.test(String(s || '').trim())

// ------------------------------------------------------------ names and paths

// A file or folder is a path in the frame's assets ("music/a.mp3"), or
// "internal:<path>" in its other storage. "/" is the top of the assets.
export function placeOf(key: string): { storage: string; path: string } {
  const m = /^(assets|internal):(.*)$/.exec(String(key || '').trim())
  return { storage: m ? m[1] : 'assets', path: (m ? m[2] : String(key || '').trim()).replace(/^\/+|\/+$/g, '') }
}
export const keyOf = (storage: string, path: string) => (storage === 'assets' ? path : `${storage}:${path}`)
export const folderKey = (storage: string, path: string) => keyOf(storage, path) || '/'
// The folder a file is in, as a key.
export function folderOfKey(key: string) {
  const at = placeOf(key)
  return folderKey(at.storage, folderOf(at.path))
}

export function titleOf(src: string) {
  if (isUrl(src)) {
    const host = src.replace(/^https?:\/\//i, '').split(/[/?#]/)[0]
    const last = src.split(/[?#]/)[0].split('/').filter(Boolean).pop() || ''
    const name = last && last !== host ? decodeSafe(last).replace(/\.[a-z0-9]{2,4}$/i, '') : ''
    return name ? `${name} (${host})` : host
  }
  const file = placeOf(src).path.split('/').pop() || src
  return file.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim() || file
}

function decodeSafe(s: string) {
  try {
    return decodeURIComponent(s)
  } catch (e) {
    return s
  }
}

const folderOf = (path: string) => {
  const i = path.lastIndexOf('/')
  return i >= 0 ? path.slice(0, i) : ''
}

// A playlist's line as a path of the assets: relative to the playlist's own
// folder, written with either slash; a web address as it is.
export function resolve(base: string, line: string): string {
  let p = String(line || '').trim()
  if (!p) return ''
  if (isUrl(p)) return p
  p = p.replace(/^file:\/\//i, '').replace(/\\/g, '/')
  if (/^[a-z]:\//i.test(p)) p = p.slice(3)
  const parts = (p.startsWith('/') ? [] : folderOf(base).split('/').filter(Boolean)).concat(p.split('/'))
  const out: string[] = []
  for (const part of parts) {
    if (!part || part === '.') continue
    if (part === '..') out.pop()
    else out.push(part)
  }
  return out.join('/')
}

// ------------------------------------------------------------ playlists

export function parseM3u(text: string, base: string): Track[] {
  const out: Track[] = []
  let pending: { title?: string; seconds?: number } = {}
  for (const raw of String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith('#')) {
      const m = /^#EXTINF:\s*(-?\d+(?:\.\d+)?)[^,]*,(.*)$/i.exec(line)
      if (m) pending = { seconds: Number(m[1]) > 0 ? Number(m[1]) : undefined, title: m[2].trim() || undefined }
      continue
    }
    const src = resolve(base, line)
    if (!src) continue
    out.push({ src, title: pending.title || titleOf(src), seconds: pending.seconds, stream: isUrl(src) || undefined })
    pending = {}
  }
  return out
}

export function parsePls(text: string, base: string): Track[] {
  const files: Record<string, string> = {}
  const titles: Record<string, string> = {}
  const lengths: Record<string, number> = {}
  for (const raw of String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const m = /^\s*(file|title|length)(\d+)\s*=\s*(.*)$/i.exec(raw)
    if (!m) continue
    const kind = m[1].toLowerCase()
    if (kind === 'file') files[m[2]] = m[3].trim()
    else if (kind === 'title') titles[m[2]] = m[3].trim()
    else lengths[m[2]] = Number(m[3])
  }
  return Object.keys(files)
    .sort((a, b) => Number(a) - Number(b))
    .map((n) => {
      const src = resolve(base, files[n])
      return { src, title: titles[n] || titleOf(src), seconds: lengths[n] > 0 ? lengths[n] : undefined, stream: isUrl(src) || undefined }
    })
    .filter((t) => t.src)
}

// "01 b" before "2 a" before "10 c": numbers by their value.
export function naturalCompare(a: string, b: string) {
  const ax = a.toLowerCase().match(/\d+|\D+/g) || []
  const bx = b.toLowerCase().match(/\d+|\D+/g) || []
  for (let i = 0; i < Math.min(ax.length, bx.length); i++) {
    const x = ax[i]
    const y = bx[i]
    if (x === y) continue
    const nx = /^\d/.test(x)
    const ny = /^\d/.test(y)
    if (nx && ny) return Number(x) - Number(y) || x.length - y.length
    return x < y ? -1 : 1
  }
  return ax.length - bx.length
}

// What the source says to play. `source` is a folder, a playlist, a file or a
// web address; `list` answers a folder's files and `read` a file's text, both
// by key; `plays` is what this frame decodes.
export function tracksOf(source: string, list: (dir: string) => string[] | null, read: (path: string) => string | null, plays = AUDIO): { tracks: Track[]; error: string } {
  const at = placeOf(source)
  const s = folderKey(at.storage, at.path)
  const named = at.path || 'the top folder'
  if (!String(source || '').trim()) return { tracks: [], error: 'Nothing to play: set a folder of the assets, a playlist or a stream in the settings' }
  if (isUrl(source.trim())) {
    const url = source.trim()
    return { tracks: [{ src: url, title: titleOf(url), stream: true }], error: '' }
  }
  if (PLAYLIST.test(s)) {
    const text = read(s)
    if (text == null) return { tracks: [], error: `No playlist at ${s}` }
    const tracks = (/\.pls$/i.test(s) ? parsePls(text, at.path) : parseM3u(text, at.path)).map((t) => (t.stream ? t : { ...t, src: keyOf(at.storage, t.src) }))
    return { tracks, error: tracks.length ? '' : `The playlist ${s} lists nothing to play` }
  }
  if (AUDIO.test(s)) return { tracks: [{ src: s, title: titleOf(s) }], error: '' }
  const files = list(s)
  if (files == null) return { tracks: [], error: at.path ? `The folder ${named} cannot be read here` : 'The files cannot be read here' }
  const tracks = files
    .filter((f) => plays.test(f) && !/(^|[/:])\._/.test(f))
    .sort(naturalCompare)
    .map((src) => ({ src, title: titleOf(src) }))
  return { tracks, error: tracks.length ? '' : `No music in ${named}: ${plays === AUDIO ? 'MP3, AAC (m4a), FLAC, OGG' : 'MP3'} or WAV files` }
}

// ------------------------------------------------------------ the order

// A repeatable order for shuffle: the same seed, the same order.
export function shuffleOrder(n: number, seed: number): number[] {
  const order = Array.from({ length: n }, (_, i) => i)
  let s = seed >>> 0 || 1
  const rand = () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    const t = order[i]
    order[i] = order[j]
    order[j] = t
  }
  return order
}

// The track after `index`: in the list's order, or the shuffle's; past the
// end the first again with repeat, else -1 (the end: it stops).
export function nextIndex(index: number, n: number, opts: { shuffle: boolean; repeat: boolean; seed: number }): number {
  if (n <= 0) return -1
  if (!opts.shuffle) return index + 1 < n ? index + 1 : opts.repeat ? 0 : -1
  const order = shuffleOrder(n, opts.seed)
  const at = order.indexOf(index)
  if (at + 1 < n) return order[at + 1]
  return opts.repeat ? order[0] : -1
}

export function prevIndex(index: number, n: number, opts: { shuffle: boolean; repeat: boolean; seed: number }): number {
  if (n <= 0) return -1
  if (!opts.shuffle) return index > 0 ? index - 1 : opts.repeat ? n - 1 : 0
  const order = shuffleOrder(n, opts.seed)
  const at = order.indexOf(index)
  if (at > 0) return order[at - 1]
  return opts.repeat ? order[n - 1] : order[0]
}

// ------------------------------------------------------------ the time

export function clock(seconds: number | null | undefined) {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return ''
  const s = Math.floor(seconds)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`
}

// The display's four digits (minutes, seconds; past 99 minutes, hours and
// minutes) and whether the minus shows (the time left, with a length).
export function timeDigits(time: number, duration: number | null | undefined, remaining: boolean) {
  const left = remaining && duration != null && duration > 0
  let t = Math.max(0, Math.floor(left ? duration! - time : time))
  let a = Math.floor(t / 60)
  let b = t % 60
  if (a > 99) {
    b = a % 60
    a = Math.floor(a / 60)
  }
  return { minus: left, digits: [Math.floor(a / 10) % 10, a % 10, Math.floor(b / 10), b % 10] }
}

// ------------------------------------------------------------ the equalizer

// The sliders as the format keeps them, 0 to 100 with 50 flat, and in dB
// as the runtime takes them (-12 to 12).
export const toDb = (v: number) => Math.round(((Math.max(0, Math.min(100, v)) - 50) / 50) * 12 * 10) / 10
export const fromDb = (db: number) => Math.round(50 + (Math.max(-12, Math.min(12, db)) / 12) * 50)

// Our presets: preamp, then the ten bands from 60 Hz to 16 kHz, in dB.
export const PRESETS: [string, number, number[]][] = [
  ['Flat', 0, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
  ['Bass', -3, [7, 6, 4, 2, 0, 0, 0, 0, 0, 0]],
  ['Treble', -3, [0, 0, 0, 0, 0, 1, 3, 5, 6, 7]],
  ['Loud', -4, [6, 5, 2, 0, -1, 0, 2, 4, 5, 5]],
  ['Voices', -1, [-3, -2, 0, 2, 4, 4, 3, 1, 0, -1]],
  ['Rock', -2, [5, 3, 1, -1, -2, 0, 2, 4, 5, 5]],
  ['Pop', -1, [-1, 1, 3, 4, 3, 1, 0, 0, 1, 1]],
  ['Jazz', -1, [3, 2, 1, 2, -1, -1, 0, 1, 2, 3]],
  ['Classical', 0, [3, 2, 1, 0, 0, 0, -1, -2, -2, -3]],
  ['Dance', -3, [7, 5, 2, 0, 0, -2, -1, 0, 3, 4]],
  ['Soft', 0, [2, 1, 0, -1, -1, 0, 1, 2, 3, 3]],
  ['Late night', -2, [-4, -2, 0, 2, 3, 2, 0, -2, -3, -4]],
]

export function presetValues(name: string): { preamp: number; bands: number[] } | null {
  const p = PRESETS.find(([n]) => n.toLowerCase() === String(name || '').toLowerCase())
  return p ? { preamp: fromDb(p[1]), bands: p[2].map(fromDb) } : null
}

// The graph's curve: a natural cubic spline through the ten sliders, spaced
// `step` apart, sampled at every column. Values 0..100; out: one y a column,
// 0 the top of `height`.
export function curve(values: number[], columns: number, height: number, step = 12): number[] {
  const n = values.length
  const xs = values.map((_, i) => i * step)
  const ys = values.map((v) => ((100 - v) / 100) * (height - 1))
  const h = xs.slice(1).map((x, i) => x - xs[i])
  const alpha = [0]
  for (let i = 1; i < n - 1; i++) alpha.push((3 / h[i]) * (ys[i + 1] - ys[i]) - (3 / h[i - 1]) * (ys[i] - ys[i - 1]))
  const l = [1]
  const mu = [0]
  const z = [0]
  for (let i = 1; i < n - 1; i++) {
    l[i] = 2 * (xs[i + 1] - xs[i - 1]) - h[i - 1] * mu[i - 1]
    mu[i] = h[i] / l[i]
    z[i] = (alpha[i] - h[i - 1] * z[i - 1]) / l[i]
  }
  const c = new Array(n).fill(0)
  const b = new Array(n).fill(0)
  const d = new Array(n).fill(0)
  for (let j = n - 2; j >= 0; j--) {
    c[j] = (j + 1 < n - 1 ? z[j] - mu[j] * c[j + 1] : z[j])
    b[j] = (ys[j + 1] - ys[j]) / h[j] - (h[j] * (c[j + 1] + 2 * c[j])) / 3
    d[j] = (c[j + 1] - c[j]) / (3 * h[j])
  }
  const out: number[] = []
  for (let x = 0; x < columns; x++) {
    let j = Math.min(n - 2, Math.max(0, Math.floor(x / step)))
    const dx = x - xs[j]
    const y = ys[j] + b[j] * dx + c[j] * dx * dx + d[j] * dx * dx * dx
    out.push(Math.max(0, Math.min(height - 1, Math.round(y))))
  }
  return out
}
