// Every way in, as one set of bits: a keyboard, the frame's own keys (by
// their role: next, prev, primary, back), fingers on the glass (each by its
// pointerId, so one thumb steers while the other drifts) and the frame's
// swipes in from the edges. held() is what is down now; take() the presses
// since the last frame, so a key tapped between two frames still counts.

export const LEFT = 1
export const RIGHT = 2
export const UP = 4
export const DOWN = 8
export const OK = 16 // pick in a menu; the frame's Action key
export const BACK = 32
export const DRIFT = 64
export const ITEM = 128
export const PAUSE = 256
export const TAP = 512 // a finger on the screen, not on a button

const SLOTS = 32
const fingerBits = new Uint16Array(SLOTS)
const fingerFree = new Uint8Array(SLOTS) // down away from every button
export const fingerX = new Int16Array(SLOTS)
export const fingerY = new Int16Array(SLOTS)
const pinBits = new Uint16Array(64)
let keyBits = 0
let latched = 0
let sawEdges = false
let lastPad = 0 // when the frame's keys were last used
let kind = '' // 'touch', 'key' or 'pad': what was used last
let tapX = 0
let tapY = 0
let hitTest: (x: number, y: number) => number = () => 0

/** What a point on the screen (scene pixels) presses: bits, or 0 for none. */
export function setHitTest(fn: (x: number, y: number) => number) {
  hitTest = fn
}

function keyOf(code: string): number {
  switch (code) {
    case 'ArrowLeft': case 'KeyA': return LEFT
    case 'ArrowRight': case 'KeyD': return RIGHT
    case 'ArrowUp': case 'KeyW': return UP
    case 'ArrowDown': case 'KeyS': return DOWN
    case 'Space': case 'ShiftLeft': case 'ShiftRight': case 'KeyZ': case 'KeyJ': return DRIFT
    case 'KeyX': case 'KeyC': case 'KeyK': case 'KeyE': case 'ControlLeft': case 'ControlRight': return ITEM
    case 'Enter': case 'NumpadEnter': return OK
    case 'Escape': case 'Backspace': case 'KeyP': return BACK
  }
  return 0
}

function roleOf(role: string): number {
  switch (role) {
    case 'next': case 'right': return RIGHT
    case 'prev': case 'left': return LEFT
    case 'up': return UP
    case 'down': return DOWN
    case 'back': case 'menu': return BACK
  }
  return OK // primary, refresh, secondary and anything else
}

/** One event: answers true when it was input. */
export function handle(event: string, p: any, now: number): boolean {
  if (event === 'pointerDown' || event === 'pointerMove') {
    const id = (p.pointerId | 0) & (SLOTS - 1)
    const x = p.x | 0
    const y = p.y | 0
    if (event === 'pointerMove' && !fingerBits[id] && !fingerFree[id]) return false // a mouse passing over
    kind = 'touch'
    fingerX[id] = x
    fingerY[id] = y
    const bits = hitTest(x, y)
    if (event === 'pointerDown') {
      fingerBits[id] = bits
      fingerFree[id] = bits ? 0 : 1
      tapX = x
      tapY = y
      latched |= bits || TAP
    } else if (fingerBits[id]) {
      // A thumb sliding from one button onto the next presses that one.
      latched |= bits & ~fingerBits[id]
      fingerBits[id] = bits
    }
    return true
  }
  if (event === 'pointerUp' || event === 'pointerCancel') {
    const id = (p.pointerId | 0) & (SLOTS - 1)
    fingerBits[id] = 0
    fingerFree[id] = 0
    return true
  }
  if (event === 'keyDown' || event === 'keyUp') {
    const bits = keyOf(String(p.code || p.key || ''))
    if (!bits) return false
    kind = 'key'
    if (event === 'keyUp') keyBits &= ~bits
    else if (!p.repeat) {
      keyBits |= bits
      latched |= bits
    }
    return true
  }
  if (event === 'gpio') {
    sawEdges = true
    kind = 'pad'
    lastPad = now
    const pin = (p.pin | 0) & 63
    const bits = roleOf(String(p.role || '').toLowerCase())
    if (p.action === 'down') {
      pinBits[pin] = bits
      latched |= bits
    } else if (p.action === 'up') {
      pinBits[pin] = 0
      // The Action key let go quickly is a tap: an item in a race.
      if (bits === OK && (p.durationMs ?? 0) < 350) latched |= ITEM
    }
    return true
  }
  if (event === 'button') {
    // A press after the release: only where no edges come.
    lastPad = now
    if (sawEdges || p.action === 'longPress') return false
    kind = 'pad'
    const bits = roleOf(String(p.role || '').toLowerCase())
    latched |= bits | (bits === OK ? ITEM : 0)
    return true
  }
  if (event === 'back' || event === 'forward') {
    // The frame's swipe in from an edge, or what a key it did not hear became.
    if (now - lastPad < 600) return false
    latched |= event === 'back' ? BACK : 0
    return event === 'back'
  }
  return false
}

export function held(): number {
  let bits = keyBits
  for (let i = 0; i < 64; i++) bits |= pinBits[i]
  for (let i = 0; i < SLOTS; i++) bits |= fingerBits[i]
  return bits
}

export function take(): number {
  const bits = latched
  latched = 0
  return bits
}

export function press(bits: number) {
  latched |= bits
}

/** A finger down away from the buttons (steering by halves), or -1. */
export function freeFinger(): number {
  for (let i = 0; i < SLOTS; i++) if (fingerFree[i]) return i
  return -1
}

export function lastTap(): number[] {
  return [tapX, tapY]
}

export function releaseAll() {
  fingerBits.fill(0)
  fingerFree.fill(0)
  pinBits.fill(0)
  keyBits = 0
  latched = 0
}

/** 'touch', 'key' or 'pad': what was used last. */
export function lastKind(): string {
  return kind
}
