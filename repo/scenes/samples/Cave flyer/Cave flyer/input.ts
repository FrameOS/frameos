// Input for the games: touch (each finger by its pointerId, so one can hold
// left while another fires), GPIO buttons (down and up the moment they
// happen) and a keyboard, all folded into one set of action bits. What is
// held is held(); a press that came and went between two frames still counts
// once through take(), so a quick tap of a GPIO key is never lost.

export const LEFT = 1
export const RIGHT = 2
export const UP = 4
export const DOWN = 8
export const A = 16
export const B = 32
export const START = 64 // pause / resume / start
export const TAP = 128 // a finger or a click on the play area (not a control)

const ACTIONS: Record<string, number> = {
  left: LEFT, right: RIGHT, up: UP, down: DOWN, a: A, fire: A, b: B, bomb: B, brake: B,
  start: START, pause: START, gas: A, jump: A, button: A,
}

const MAX = 32 // pointer ids are folded into this many slots
const ptrBits = new Uint8Array(MAX)
const ptrDrag = new Uint8Array(MAX)
/** Which pointers are down on the play area (not on a control), by id. */
export const drags = ptrDrag
/** Where each dragging pointer is now and where it went down, in scene pixels. */
export const ptrX = new Int16Array(MAX)
export const ptrY = new Int16Array(MAX)
export const ptrStartX = new Int16Array(MAX)
export const ptrStartY = new Int16Array(MAX)
const pinBits = new Uint8Array(64)
let keyBits = 0
let gpioBits = 0
let latched = 0
let gpioSeen = false
let labels: Record<string, number> = {}
let hitTest: (x: number, y: number) => number = () => 0
// What was used last: 'touch', 'key' or 'gpio'.
let lastKind = ''
let tapX = 0
let tapY = 0

/** How a pointer at (x, y) scene pixels hits the on-screen controls: their
 *  action bits, or 0 for the play area (a drag there). */
export function setHitTest(fn: (x: number, y: number) => number) {
  hitTest = fn
}

/** The "Buttons" setting: `LEFT=left, RIGHT=right, KEY1=a`. Labels (and
 *  roles) are matched without case; a key it does not name is A. */
export function setButtons(spec: string) {
  labels = {}
  for (const part of String(spec || '').split(',')) {
    const eq = part.indexOf('=')
    if (eq < 0) continue
    const name = part.slice(0, eq).trim().toLowerCase()
    const action = ACTIONS[part.slice(eq + 1).trim().toLowerCase()]
    if (name && action) labels[name] = action
  }
}

function gpioAction(payload: any): number {
  const label = String(payload.label || '').toLowerCase()
  const role = String(payload.role || '').toLowerCase()
  return labels[label] || labels[role] || ACTIONS[label] || A
}

/** The default keys: arrows and WASD, Space / Z / J for A, X / K / C for B,
 *  Enter, P and Escape to pause. */
export function keyAction(code: string): number {
  switch (code) {
    case 'ArrowLeft': case 'KeyA': return LEFT
    case 'ArrowRight': case 'KeyD': return RIGHT
    case 'ArrowUp': case 'KeyW': return UP
    case 'ArrowDown': case 'KeyS': return DOWN
    case 'Space': case 'KeyZ': case 'KeyJ': return A
    case 'KeyX': case 'KeyK': case 'KeyC': return B
    case 'Enter': case 'NumpadEnter': case 'KeyP': case 'Escape': return START
  }
  return 0
}

function recount() {
  let g = 0
  for (let i = 0; i < 64; i++) g |= pinBits[i]
  gpioBits = g
}

/**
 * One input event. Answers the action bits it pressed (0 when it pressed
 * nothing, -1 when it was not input at all), so a game can react at once.
 * `keys` maps a key code to bits (keyAction by default).
 */
export function handle(event: string, p: any, keys: (code: string) => number = keyAction): number {
  if (event === 'pointerDown' || event === 'pointerMove') {
    const id = (p.pointerId | 0) & (MAX - 1)
    const x = p.x | 0
    const y = p.y | 0
    if (event === 'pointerMove' && !ptrBits[id] && !ptrDrag[id]) return 0 // a mouse passing over
    lastKind = 'touch'
    if (event === 'pointerDown') {
      const bits = hitTest(x, y)
      ptrBits[id] = bits
      ptrDrag[id] = bits ? 0 : 1
      ptrX[id] = ptrStartX[id] = x
      ptrY[id] = ptrStartY[id] = y
      tapX = x
      tapY = y
      latched |= bits || TAP
      return bits || TAP
    }
    ptrX[id] = x
    ptrY[id] = y
    if (ptrBits[id]) {
      // A thumb sliding from one button to the next presses that one.
      const bits = hitTest(x, y)
      const fresh = bits & ~ptrBits[id]
      ptrBits[id] = bits
      latched |= fresh
      return fresh
    }
    return 0
  }
  if (event === 'pointerUp' || event === 'pointerCancel') {
    const id = (p.pointerId | 0) & (MAX - 1)
    ptrBits[id] = 0
    ptrDrag[id] = 0
    return 0
  }
  if (event === 'keyDown' || event === 'keyUp') {
    const bits = keys(String(p.code || p.key || ''))
    if (!bits) return 0
    lastKind = 'key'
    if (event === 'keyUp') {
      keyBits &= ~bits
      return 0
    }
    if (p.repeat) return 0
    keyBits |= bits
    latched |= bits
    return bits
  }
  if (event === 'gpio') {
    gpioSeen = true
    lastKind = 'gpio'
    const pin = (p.pin | 0) & 63
    if (p.action === 'down') {
      const bits = gpioAction(p)
      pinBits[pin] = bits
      latched |= bits
      recount()
      return bits
    }
    if (p.action === 'up') {
      pinBits[pin] = 0
      recount()
    }
    return 0
  }
  if (event === 'button') {
    // Only where no gpio edges arrive: a press after the release.
    if (gpioSeen || (p.action !== 'press' && p.action !== 'doublePress')) return 0
    lastKind = 'gpio'
    const bits = gpioAction(p)
    latched |= bits
    return bits
  }
  return -1
}

/** Everything held now. */
export function held(): number {
  let bits = keyBits | gpioBits
  for (let i = 0; i < MAX; i++) bits |= ptrBits[i]
  return bits
}

/** Counts as a press of `bits` (a swipe in from an edge that means pause). */
export function press(bits: number) {
  latched |= bits
}

/** The presses since the last call. */
export function take(): number {
  const bits = latched
  latched = 0
  return bits
}

/** The id of a finger dragging on the play area, or -1. */
export function dragging(): number {
  for (let i = 0; i < MAX; i++) if (ptrDrag[i]) return i
  return -1
}

/** Where the last finger or click went down, in scene pixels. */
export function lastTapX(): number {
  return tapX
}
export function lastTapY(): number {
  return tapY
}

/** Every finger lets go (a pause, the scene closing). */
export function releaseAll() {
  ptrBits.fill(0)
  ptrDrag.fill(0)
  pinBits.fill(0)
  keyBits = 0
  gpioBits = 0
  latched = 0
}

/** Whether a keyboard was the last thing used. */
export function usingKeyboard(): boolean {
  return lastKind === 'key'
}
