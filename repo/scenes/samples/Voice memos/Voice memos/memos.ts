// The memos: audio files in the frame's storage, under recordings/,
// where the runtime writes every recording, named by the key that recorded
// them and the date and time ("memo 2026-12-19 18.04.12.wav"), so the Assets
// panel of the frame's control plane lists them in order and any one can be
// downloaded there. A recording of another scene is listed too: it is the
// frame's. What a file name cannot hold (a name given on the frame, a
// favorite's star, how long it is) is the scene's private `memoInfo` field,
// by file name.

export const DIR = 'recordings'

// Which of the frame's storages the memos are in (app.frame.storages): the
// assets folder, unless the frame lists none, as an ESP32 whose card slot
// is empty does, which keeps its files in its internal storage alone; then
// the first place it lists. Read off `app` at each way into the scene (get,
// onEvent), before any call below; none is the assets folder, as it was
// before storages.
type Storage = 'internal'
let storage: Storage | '' = ''
export function useStorage(app: any) {
  const listed = app && app.frame && Array.isArray(app.frame.storages) ? app.frame.storages : []
  const ids: string[] = listed.map((each: any) => String((each && each.id) || '')).filter(Boolean)
  storage = ids.length && !ids.includes('assets') ? (ids[0] as Storage) : ''
}
export const where = (): { storage?: Storage } => (storage ? { storage } : {})

// Deletes a memo's file, from the storage the memos are in.
export const deleteMemo = (path: string): boolean => !!(storage ? frameos.deleteAsset(path, { storage }) : frameos.deleteAsset(path))
const AUDIO = /\.(wav|mp3|m4a|aac|ogg|oga|opus|flac|webm)$/i

// What the scene keeps of one memo: its name, a star, its length in
// seconds and when it was recorded.
export type Info = { n?: string; f?: number; s?: number; t?: number }
export type Infos = Record<string, Info>
export type Memo = { file: string; path: string; at: number | null; name: string; fav: boolean; seconds: number | null }

const two = (n: number) => String(n).padStart(2, '0')

// When a memo was recorded, read back from its file name (the date and time
// after the key, or the date and time alone, "261219-180412.wav", which is
// how an ESP32's internal storage, whose names are short, has it); null for
// a file named some other way (one put in the folder by hand).
export function timeOfFile(file: string): number | null {
  const long = /(\d{4})-(\d{2})-(\d{2})[-_ T](\d{2})[.:-]?(\d{2})[.:-]?(\d{2})/.exec(file)
  const short = long ? null : /^(\d{2})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.[a-z0-9]+$/i.exec(file)
  const m = long || short
  if (!m) return null
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number).map((n, i) => (i === 0 && short ? 2000 + n : n))
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null
  return new Date(y, mo - 1, d, h, mi, s).getTime()
}

export const isAudio = (file: string) => AUDIO.test(file)

// The memo files in the folder, by name; null when the storage cannot be
// read at all (a card taken out), which is not the same as no memos.
export function listFolder(): string[] | null {
  const listed = frameos.listAssets(DIR, { shallow: true, strict: true, ...where() }) as string[] | null
  if (listed === null || listed === undefined) return null
  const files: string[] = []
  for (const entry of listed) {
    const text = String(entry)
    if (text.endsWith('/')) continue
    const file = text.slice(text.lastIndexOf('/') + 1)
    if (file && !file.startsWith('.') && isAudio(file)) files.push(file)
  }
  return files
}

// Newest first; files with no date in their name after the rest, by name.
export function memosFrom(files: string[], infos: Infos): Memo[] {
  const memos = files.map((file) => {
    const info = infos[file] || {}
    const seconds = typeof info.s === 'number' && info.s >= 0 ? info.s : null
    return {
      file,
      path: `${DIR}/${file}`,
      at: timeOfFile(file) ?? (typeof info.t === 'number' ? info.t : null),
      name: typeof info.n === 'string' ? info.n : '',
      fav: !!info.f,
      seconds,
    }
  })
  return memos.sort((a, b) => {
    if (a.at !== null && b.at !== null && a.at !== b.at) return b.at - a.at
    if (a.at === null && b.at !== null) return 1
    if (b.at === null && a.at !== null) return -1
    return a.file < b.file ? 1 : a.file > b.file ? -1 : 0
  })
}

// ---------------------------------------------------------------- words

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const dayStart = (ms: number) => {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}
// Whole days between two dates, as a calendar counts them (a clock change
// makes a day 23 or 25 hours).
const daysApart = (a: number, b: number) => Math.round((dayStart(a) - dayStart(b)) / 86400000)

// "Today", "Yesterday", a weekday within the week, else the date.
export function dayLabel(at: number | null, nowMs: number) {
  if (at === null) return 'Undated'
  const ago = daysApart(nowMs, at)
  if (ago === 0) return 'Today'
  if (ago === 1) return 'Yesterday'
  const d = new Date(at)
  if (ago > 1 && ago < 7) return WEEKDAYS[d.getDay()]
  const date = `${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`
  return d.getFullYear() === new Date(nowMs).getFullYear() ? date : `${date} ${d.getFullYear()}`
}

// The date written out in full, for a memo's own page.
export function dateText(at: number | null) {
  if (at === null) return 'Date unknown'
  const d = new Date(at)
  return `${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`
}

export type Day = { label: string; memos: Memo[] }
// The memos by the day they were recorded, newest day first.
export function byDay(memos: Memo[], nowMs: number): Day[] {
  const days: Day[] = []
  for (const memo of memos) {
    const label = dayLabel(memo.at, nowMs)
    const last = days[days.length - 1]
    if (last && last.label === label) last.memos.push(memo)
    else days.push({ label, memos: [memo] })
  }
  return days
}

// 0:07, 1:23, 12:05, 1:02:03.
export function lengthText(seconds: number | null) {
  if (seconds === null || !Number.isFinite(seconds)) return '–:––'
  const s = Math.max(0, Math.floor(seconds + 0.0001))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`
}

// A time of day, 18:04 or 6:04 pm.
export function clockText(ms: number, h12: boolean) {
  const d = new Date(ms)
  if (!h12) return `${two(d.getHours())}:${two(d.getMinutes())}`
  return `${d.getHours() % 12 || 12}:${two(d.getMinutes())} ${d.getHours() < 12 ? 'am' : 'pm'}`
}

// A memo's title: its name, or the time it was recorded.
export function titleOf(memo: Memo, h12: boolean) {
  if (memo.name) return memo.name
  if (memo.at !== null) return `Memo at ${clockText(memo.at, h12)}`
  return memo.file.replace(AUDIO, '')
}

// A name as typed: one line, spaces made single, at most 60 characters.
export const NAME_MOST = 60
export function cleanName(text: string) {
  return String(text ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NAME_MOST)
    .trim()
}

// ---------------------------------------------------------------- lengths

// How long a WAV file plays, from its first bytes: the data chunk's size
// over the bytes a second. A file whose writing was cut short says no size
// (0, or all ones) or more than it holds: what it holds is what plays.
export function wavSeconds(bytes: Uint8Array | null, size: number): number | null {
  if (!bytes || bytes.length < 12) return null
  const text = (at: number) => String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3])
  const u32 = (at: number) => (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0
  if (text(0) !== 'RIFF' || text(8) !== 'WAVE') return null
  let byteRate = 0
  let at = 12
  while (at + 8 <= bytes.length) {
    const id = text(at)
    const length = u32(at + 4)
    if (id === 'fmt ' && at + 20 <= bytes.length) byteRate = u32(at + 16)
    if (id === 'data') {
      if (!byteRate) return null
      const start = at + 8
      const held = Math.max(0, size - start)
      const said = length === 0 || length === 0xffffffff || (size > 0 && length > held) ? held : length
      return said / byteRate
    }
    at += 8 + length + (length & 1)
  }
  return null
}

// How long a memo is when nobody wrote it down (a file put in the folder by
// hand, a recording cut short): a WAV file's header says; anything else the
// player says once it plays it.
export function lengthOf(path: string): number | null {
  if (!/\.wav$/i.test(path)) return null
  const size = Number(storage ? frameos.assetSize(path, { storage }) : frameos.assetSize(path))
  if (!(size > 0)) return null
  const head = frameos.readAsset(path, { offset: 0, length: Math.min(size, 512), bytes: true, ...where() }) as Uint8Array | null
  const seconds = wavSeconds(head, size)
  return seconds === null ? null : Math.round(seconds * 10) / 10
}
