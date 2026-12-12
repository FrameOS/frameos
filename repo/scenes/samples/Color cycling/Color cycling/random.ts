// One xorshift32 for every effect, so a seed is the same picture on every
// frame type. It stays a small integer in QuickJS (no float, no call to
// Math.random in a loop).
let s = 1

export function setSeed(seed: number) {
  s = seed | 0 || 1
}

/** A 32-bit integer. */
export function nextInt(): number {
  s ^= s << 13
  s ^= s >>> 17
  s ^= s << 5
  return s
}

/** A number in [0, 1). */
export function random(): number {
  return (nextInt() >>> 0) / 4294967296
}

/** A number in [lo, hi). */
export function between(lo: number, hi: number): number {
  return lo + random() * (hi - lo)
}
