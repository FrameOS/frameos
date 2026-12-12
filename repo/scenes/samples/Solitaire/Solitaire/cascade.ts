// The cascade when a game is won, as Windows solitaire did it: the cards
// leave the foundations one at a time, kings first, fall, bounce along the
// bottom losing energy on each bounce, and go off the side; every step leaves
// a copy of the card where it was, so the screen fills with their trails.
// Pure and seeded: no frameos calls, so it can be checked with plain node and
// the same seed always makes the same cascade.
//
// A cascade is a small plain object (it is kept with frameos.remember):
//   s              the random generator's state
//   n              cards that have left their foundation (the one in the air
//                  included)
//   live           a card is in the air
//   x, y, vx, vy   where it is and how fast it goes, in pixels a step
//   steps          steps taken so far, in all

export type Table = {
  W: number
  H: number
  cardW: number
  cardH: number
  piles: { x: number; y: number }[] // the four foundations, by suit
}

export type Cascade = {
  s: number
  n: number
  live: boolean
  x: number
  y: number
  vx: number
  vy: number
  steps: number
}

export type Stamp = { card: number; x: number; y: number }

export const CARDS = 52
// What a bounce keeps of the speed the card hit the bottom with.
export const BOUNCE = 0.78
// A card that somehow never reaches the side ends after this many steps.
const MAX_STEPS_A_CARD = 3000

// mulberry32: a 32-bit state, the next number in [0, 1).
function random(c: Cascade) {
  c.s = (c.s + 0x6d2b79f5) | 0
  let t = Math.imul(c.s ^ (c.s >>> 15), 1 | c.s)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

export const startCascade = (seed: number): Cascade => ({ s: seed | 0, n: 0, live: false, x: 0, y: 0, vx: 0, vy: 0, steps: 0 })

export const cascadeDone = (c: Cascade) => c.n >= CARDS && !c.live

// The i-th card to leave: the kings first, spades, hearts, diamonds, clubs,
// then the queens, and so on down to the aces. A foundation holds its suit.
export const launchedCard = (i: number) => {
  const pile = i % 4
  return { pile, card: pile * 13 + (12 - Math.floor(i / 4)) }
}

// The card on top of foundation `pile` once `left` cards have left, or -1.
export const pileTop = (left: number, pile: number) => {
  const gone = Math.max(0, Math.floor((left - pile + 3) / 4))
  return gone >= 13 ? -1 : pile * 13 + (12 - gone)
}

// One step: the next card leaves when none is in the air, else the one in
// the air moves. Answers where to draw a copy of it, or null when every card
// has gone.
export function stepCascade(c: Cascade, table: Table): Stamp | null {
  const { W, H, cardW, cardH } = table
  const gravity = cardH * 0.018
  for (let guard = 0; guard < 2; guard++) {
    if (!c.live) {
      if (c.n >= CARDS) return null
      const { pile, card } = launchedCard(c.n)
      const from = table.piles[pile]
      c.x = from.x
      c.y = from.y
      // Mostly towards the side with more room, so a card on the edge does
      // not leave at once; a few go the short way, as some did on Windows.
      const toLeft = from.x + cardW / 2 > W / 2
      const away = random(c) < 0.85 ? (toLeft ? -1 : 1) : toLeft ? 1 : -1
      c.vx = away * cardW * (0.05 + 0.1 * random(c))
      c.vy = -cardH * (0.02 + 0.1 * random(c))
      c.live = true
      c.n++
      c.steps++
      return { card, x: Math.round(c.x), y: Math.round(c.y) }
    }
    c.vy += gravity
    c.x += c.vx
    c.y += c.vy
    const floor = H - cardH
    if (c.y > floor) {
      c.y = floor
      c.vy = -c.vy * BOUNCE
    }
    if (c.x > W || c.x + cardW < 0 || c.steps > c.n * MAX_STEPS_A_CARD) {
      // Off the side: the next card leaves in this same step.
      c.live = false
      continue
    }
    c.steps++
    return { card: launchedCard(c.n - 1).card, x: Math.round(c.x), y: Math.round(c.y) }
  }
  return null
}

// A few copies standing in for the many: the cascade from `seed` up to
// `steps`, at most `budget` copies, evenly spaced along it, the last one (where
// the card in the air is) always among them. For a picture drawn in one go:
// e-paper's, and a canvas made again in the middle of a cascade.
export function sampleCascade(seed: number, table: Table, steps: number, budget: number): Stamp[] {
  const stride = Math.max(1, Math.ceil(steps / Math.max(1, budget)))
  const c = startCascade(seed)
  const stamps: Stamp[] = []
  while (c.steps < steps) {
    const stamp = stepCascade(c, table)
    if (!stamp) break
    if ((steps - c.steps) % stride === 0) stamps.push(stamp)
  }
  return stamps
}

// The steps taken by the time card `index` leaves its foundation.
export function stepsUntilCard(seed: number, table: Table, index: number) {
  const c = startCascade(seed)
  while (c.n <= index && stepCascade(c, table)) {}
  return c.steps
}
