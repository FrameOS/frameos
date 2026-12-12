// The departures a station board has, and what it shows of them: which
// ones, the time as minutes or a clock, a delay, and a line's color as each
// panel can show it.

export type Departure = {
  line: string
  color: string
  text: string
  to: string
  at: number
  live: boolean
  delay: number | null
  gone: boolean
  where: string
}

export type Stop = { name: string; list: Departure[] }

// The last good departures, kept in the scene's private `board` field (on
// disk), and what happened since: `at` when they came, `tried` when the last
// request went out, `error` what went wrong with it.
export type Board = {
  key: string
  at: number
  tried: number
  stops: Stop[]
  error: string
  feedTime?: number
  names?: Record<string, { id: string; name: string }>
}

export const MINUTE = 60 * 1000

// Not asked again sooner than this, whatever renders the scene (a tap, a
// window coming forward): the refresh interval sets the pace.
export const FETCH_GAP = 25 * 1000

// A stop as it is typed: "70075, 70076", or with a name of your own before
// an equals sign, "Park Street = 70075, 70076".
export function stopOf(text: any): { label: string; query: string } {
  const typed = String(text ?? '').trim()
  const at = typed.indexOf('=')
  return at > 0 ? { label: typed.slice(0, at).trim(), query: typed.slice(at + 1).trim() } : { label: '', query: typed }
}

// The board kept for these stops, or null (another stop's is not shown).
export function loadBoard(app: FrameOSApp, key: string): Board | null {
  const kept = app.state.board
  return kept && typeof kept === 'object' && kept.key === key && Array.isArray(kept.stops) ? (kept as Board) : null
}

export const saveBoard = (board: Board) => frameos.setState('board', board as any)

// Whether to ask the provider now: nothing kept, the footer tapped, or the
// gap gone by.
export function due(board: Board | null, now: number): boolean {
  const force = frameos.recall('force') === true
  if (force) frameos.remember('force', null)
  return !board || force || now - (board.tried || 0) >= FETCH_GAP
}

// The departures still to come that a person at this stop can catch, of the
// lines asked for.
export function upcoming(list: Departure[], now: number, walkMinutes: number, only: string[]): Departure[] {
  const from = now + Math.max(0, walkMinutes) * MINUTE - 30 * 1000
  const wanted = only.map((name) => name.toLowerCase())
  return list.filter((d) => d.at >= from && (!wanted.length || wanted.indexOf(String(d.line).toLowerCase()) >= 0))
}

export function clockText(at: number, twelve: boolean): string {
  const d = new Date(at)
  const minutes = String(d.getMinutes()).padStart(2, '0')
  if (!twelve) return `${d.getHours()}:${minutes}`
  const hour = d.getHours() % 12 || 12
  return `${hour}:${minutes} ${d.getHours() < 12 ? 'am' : 'pm'}`
}

// "Now", "4 min", or past the hour the clock time: { big, unit }.
export function whenText(at: number, now: number, twelve: boolean): { big: string; unit: string } {
  const minutes = Math.floor((at - now) / MINUTE)
  if (minutes <= 0) return { big: 'Now', unit: '' }
  if (minutes < 60) return { big: String(minutes), unit: 'min' }
  return { big: clockText(at, twelve), unit: '' }
}

// A delay worth saying, in whole minutes: "+3", "-1", or "".
export function delayText(delay: number | null): string {
  if (delay === null || delay === undefined || !isFinite(delay)) return ''
  const minutes = Math.round(delay / 60)
  if (minutes >= 1) return `+${minutes}`
  if (minutes <= -1) return `${minutes}`
  return ''
}

// How long ago, said plainly: "just now", "4 min ago", "at 10:20".
export function agoText(at: number, now: number, twelve: boolean): string {
  const minutes = Math.floor((now - at) / MINUTE)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  return `at ${clockText(at, twelve)}`
}

// A color's parts, from "DA291C" or "#da291c".
function rgb(hex: string): [number, number, number] {
  const h = String(hex || '').replace('#', '')
  return [parseInt(h.slice(0, 2), 16) || 0, parseInt(h.slice(2, 4), 16) || 0, parseInt(h.slice(4, 6), 16) || 0]
}

// How light a color looks, 0 to 255.
export function lightness(hex: string): number {
  const [r, g, b] = rgb(hex)
  return 0.299 * r + 0.587 * g + 0.114 * b
}

// Black or white, whichever reads on this color.
export function inkOn(hex: string): string {
  return lightness(hex) > 150 ? '#000000' : '#ffffff'
}

// "DA291C", "#da291c" or anything else: six hex digits in capitals, or "".
export function hex(text: any): string {
  return /^#?[0-9a-fA-F]{6}$/.test(String(text || '')) ? String(text).replace('#', '').toUpperCase() : ''
}

// Color e-paper (Spectra's six inks, as dither.nim measures them): a line's
// color as the nearest ink, so a badge is one solid ink and not a dither.
export const INKS = { red: '#6b1119', yellow: '#c7bb00', green: '#2a5531', blue: '#18539a', black: '#000000' }

export function nearestInk(color: string): string {
  const [r, g, b] = rgb(color)
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  if (max - min < 48) return INKS.black
  let hue = 0
  if (max === r) hue = ((g - b) / (max - min)) * 60
  else if (max === g) hue = (2 + (b - r) / (max - min)) * 60
  else hue = (4 + (r - g) / (max - min)) * 60
  if (hue < 0) hue += 360
  if (hue < 15 || hue >= 300) return INKS.red
  if (hue < 70) return INKS.yellow
  if (hue < 170) return INKS.green
  return INKS.blue
}

// "Red, 47" as a list of names.
export function namesOf(text: string): string[] {
  return String(text || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
}
