// Input from a touch screen, GPIO buttons and a keyboard, as one set of
// action bits. `held` is what is down now; `pressed` collects what went
// down since the game last looked, so a tap shorter than a frame still
// counts. Touches are tracked by pointerId, so two fingers can hold left
// and fire at once; a finger sliding across the D-pad carries the press to
// the button under it. A touch that starts outside the buttons is the
// game's (`touch`): a drag, a tap on the board.
import { L, buttonAt, slides } from './layout'

export const LEFT = 1
export const RIGHT = 2
export const UP = 4
export const DOWN = 8
export const A = 16
export const B = 32
export const C = 64
export const PAUSE = 128

// Names the "Buttons" setting can use; a game adds its own (turnleft, rotate...).
const NAMES: Record<string, number> = { left: LEFT, right: RIGHT, up: UP, down: DOWN, a: A, b: B, c: C, pause: PAUSE }

export function nameAction(name: string, bit: number) {
  NAMES[name] = bit
}

// The keyboard: arrows and WASD move, Space / Z / K is A, X / J is B, C / L is C, Enter / P / Escape pause.
const KEYS: Record<string, number> = {
  ArrowLeft: LEFT, KeyA: LEFT, ArrowRight: RIGHT, KeyD: RIGHT, ArrowUp: UP, KeyW: UP, ArrowDown: DOWN, KeyS: DOWN,
  Space: A, KeyZ: A, KeyK: A, KeyX: B, KeyJ: B, KeyC: C, KeyL: C,
  Enter: PAUSE, NumpadEnter: PAUSE, KeyP: PAUSE, Escape: PAUSE,
}

/** A key of the game's own, or another action for one of the keys above. */
export function mapKey(code: string, bit: number) {
  KEYS[code] = bit
}

export const input = {
  keys: 0, // held on the keyboard
  gpio: 0, // held GPIO buttons
  touchBits: 0, // held on-screen buttons
  pressed: 0, // went down since consumed
  doubled: 0, // a GPIO button's double press, since consumed
  combo: 0, // GPIO buttons held together, when the last of them lifted
  comboPeak: 0,
  sawKeyboard: false,
  sawTouch: false,
  sawGpio: false,
  // The game's touch: one finger outside the buttons.
  touchId: -1,
  touchX: 0, // in cells
  touchY: 0,
  touchDown: false,
  touchStarted: false, // went down since consumed
  touchEnded: false,
}

// Up to eight fingers on the buttons: their pointerId and the bit each holds.
const ids = new Int32Array(8).fill(-1)
const bits = new Int32Array(8)

export function held(): number {
  return input.keys | input.gpio | input.touchBits
}

/** What went down since the last call, and forget it. */
export function consume(): number {
  const p = input.pressed
  input.pressed = 0
  return p
}

/** Forgets every hold: on a screen change, so a finger left on a button does not run on. */
export function releaseAll() {
  ids.fill(-1)
  input.keys = 0
  input.gpio = 0
  input.touchBits = 0
  input.pressed = 0
  input.doubled = 0
  input.combo = 0
  input.comboPeak = 0
  input.touchDown = false
  input.touchId = -1
}

function touchBitsNow(): number {
  let t = 0
  for (let i = 0; i < 8; i++) if (ids[i] >= 0) t |= bits[i]
  return t
}

// "LEFT=left, RIGHT=right, KEY0=a": labels (or roles) to action bits, read again when the text changes.
let mapText = ''
let map: Record<string, number> = {}

export function setButtonMap(text: string) {
  if (text === mapText) return
  mapText = text
  map = {}
  const parts = String(text || '').split(/[,;\n]/)
  for (let i = 0; i < parts.length; i++) {
    const eq = parts[i].indexOf('=')
    if (eq < 0) continue
    const label = parts[i].slice(0, eq).trim().toLowerCase()
    const names = parts[i].slice(eq + 1).trim().toLowerCase().split(/[+ ]+/)
    let value = 0
    for (let n = 0; n < names.length; n++) value |= NAMES[names[n]] || 0
    if (label && value) map[label] = (map[label] || 0) | value
  }
}

function gpioBits(payload: any): number {
  const label = String(payload.label || '').toLowerCase()
  if (label && map[label]) return map[label]
  const role = String(payload.role || '').toLowerCase()
  return (role && map[role]) || 0
}

/** Takes one event. Returns what it was: 0 nothing of ours, 1 a press or release, 2 the game's touch. */
export function takeEvent(event: string, payload: any): number {
  const px = L.px || 1
  if (event === 'pointerDown') {
    if (payload.pointerType === 'touch') input.sawTouch = true
    const x = Math.floor(payload.x / px)
    const y = Math.floor(payload.y / px)
    const btn = buttonAt(x, y)
    const id = payload.pointerId | 0
    if (btn) {
      for (let i = 0; i < 8; i++) {
        if (ids[i] < 0 || ids[i] === id) {
          ids[i] = id
          bits[i] = btn.bit
          break
        }
      }
      input.touchBits = touchBitsNow()
      input.pressed |= btn.bit
      return 1
    }
    input.touchId = id
    input.touchX = x
    input.touchY = y
    input.touchDown = true
    input.touchStarted = true
    return 2
  }
  if (event === 'pointerMove') {
    const id = payload.pointerId | 0
    if (input.touchDown && id === input.touchId) {
      input.touchX = Math.floor(payload.x / px)
      input.touchY = Math.floor(payload.y / px)
      return 2
    }
    for (let i = 0; i < 8; i++) {
      if (ids[i] !== id || !slides(bits[i])) continue
      const btn = buttonAt(Math.floor(payload.x / px), Math.floor(payload.y / px))
      if (btn && btn.bit !== bits[i] && slides(btn.bit)) {
        bits[i] = btn.bit
        input.touchBits = touchBitsNow()
        input.pressed |= btn.bit
        return 1
      }
    }
    return 0
  }
  if (event === 'pointerUp' || event === 'pointerCancel') {
    const id = payload.pointerId | 0
    if (input.touchDown && id === input.touchId) {
      input.touchDown = false
      input.touchEnded = true
      input.touchId = -1
      return 2
    }
    let found = 0
    for (let i = 0; i < 8; i++) {
      if (ids[i] === id) {
        ids[i] = -1
        found = 1
      }
    }
    input.touchBits = touchBitsNow()
    return found
  }
  if (event === 'keyDown' || event === 'keyUp') {
    if (payload.ctrl || payload.meta || payload.alt) return 0
    const bit = KEYS[payload.code] || 0
    if (!bit) return 0
    input.sawKeyboard = true
    if (event === 'keyUp') {
      input.keys &= ~bit
      return 1
    }
    if (payload.repeat) return 0
    input.keys |= bit
    input.pressed |= bit
    return 1
  }
  if (event === 'gpio') {
    input.sawGpio = true
    const bit = gpioBits(payload)
    if (!bit) return 0
    if (payload.claimed) {
      // A key the frame took for itself (the voice chat's): let it go, and make nothing of the press.
      input.gpio &= ~bit
      input.comboPeak = 0
      return 0
    }
    if (payload.action === 'down') {
      input.gpio |= bit
      input.pressed |= bit
      input.comboPeak |= bit
    } else if (payload.action === 'up') {
      input.gpio &= ~bit
      if (!input.gpio) {
        input.combo = input.comboPeak
        input.comboPeak = 0
      }
    }
    return 1
  }
  if (event === 'button') {
    const bit = gpioBits(payload)
    if (!bit) return 0
    // Every frame that runs these games sends gpio edges too (they act on those); of what the button layer
    // makes of them, only a double press means more.
    if (payload.action === 'doublePress') {
      input.doubled |= bit
      return 1
    }
    return 0
  }
  return 0
}
