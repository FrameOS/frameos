// The pieces every game's loop shares: a fixed-step clock, a seeded random
// number generator, the settings read at most once a second, and the
// high-score table.

// --- the clock: the game advances in whole steps of 1/60 s from Date.now(),
// so it runs at the same speed at 12 frames a second and at 40 ---
export const STEP_MS = 1000 / 60
let last = 0
let owed = 0

/** Steps due since the last call (at most 6: a long stall slows the game rather than jumping it). */
export function stepsDue(now: number): number {
  let d = last ? now - last : STEP_MS
  last = now
  if (d < 0) d = 0
  if (d > 100) d = 100
  owed += d
  let n = (owed / STEP_MS) | 0
  if (n > 6) n = 6
  owed -= n * STEP_MS
  if (owed > STEP_MS) owed = STEP_MS
  return n
}

/** Start counting from now: after a pause, a title, a fresh module. */
export function restartClock(now: number) {
  last = now
  owed = 0
}

// --- xorshift32: the same game from the same seed on every frame type ---
let seed = 1

export function setSeed(value: number) {
  seed = value | 0 || 0x9e3779b9
}

export function getSeed(): number {
  return seed
}

/** An integer in [0, n). */
export function rand(n: number): number {
  seed ^= seed << 13
  seed ^= seed >>> 17
  seed ^= seed << 5
  return ((seed >>> 0) % n) | 0
}

// --- settings: each read of app.state crosses into the runtime, so they are read at most once a second
// (and whenever `force`), never per frame ---
let settingsAt = -1e9
let settings: Record<string, any> = {}

export function readSettings(app: any, names: string[], now: number, force: boolean): Record<string, any> {
  if (!force && now - settingsAt < 1000) return settings
  settingsAt = now
  const state = app.state
  const next: Record<string, any> = {}
  for (let i = 0; i < names.length; i++) next[names[i]] = state[names[i]]
  settings = next
  return settings
}

/** High contrast: asked for, or automatic on a panel with no color. */
export function highContrast(contrast: any, frameColor: any): boolean {
  const mode = contrast || 'auto'
  return mode === 'high' || (mode === 'auto' && frameColor === false)
}

// --- the high scores: the best five, kept in the scene's private `scores` field ---
export function readScores(raw: any): number[] {
  let list = raw
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list)
    } catch (e) {
      list = null
    }
  }
  const out: number[] = []
  if (Array.isArray(list)) {
    for (let i = 0; i < list.length && out.length < 5; i++) {
      const v = Number(list[i])
      if (v > 0) out.push(Math.floor(v))
    }
  }
  out.sort((a, b) => b - a)
  return out
}

/** Puts `score` into the list where it belongs: its place (0 the best), or -1 when it did not make it. */
export function placeScore(list: number[], score: number): number {
  if (score <= 0) return -1
  let at = 0
  while (at < list.length && list[at] >= score) at++
  if (at >= 5) return -1
  list.splice(at, 0, score)
  if (list.length > 5) list.length = 5
  return at
}
