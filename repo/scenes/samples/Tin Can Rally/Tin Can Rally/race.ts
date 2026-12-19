// A race: up to eight karts on the track, run in fixed steps of 1/60 s. Kart
// 0 is the player's (in the title's demo, a driver of its own). A kart has
// a heading and a speed; it drifts (a hop into a slide that, held long
// enough, pays out a boost), picks up crates for an item, runs over pads,
// slows on the grass, bumps into the others and spins on what was thrown
// at it. The others follow the path at a lane of their own and use what
// they pick up.
import { DRIVERS, ITEM_ODDS, SODA, SODA3, JELLY as I_JELLY, HOPCAN as I_HOPCAN, BUBBLE as I_BUBBLE } from './data'
import {
  BUBBLE, DRIVER, DUST, FLAME, HOPCAN_S, HUD, HUD_TEXT, ICONS, INK, JELLY_S, KARTS, PAD, PAD_B, RIM, SPARK_B, SPARK_O,
  SPARK_W, TITLE, TITLE_SH, WHITE, GOLD, PLACE,
} from './art'
import { blit, dot, headline, num, rect, setClip, text, textR, textW } from './draw'
import {
  CAM_BACK, NA, NP, NX, NZ, PJ_S, PJ_X, PJ_Y, ROAD_W, addThing, addTrackThings, bearing,
  clearThings, crateWait, crateX, crateZ, crates, drawMini, drawThings, drawWorld, inSight, isRoad, nearestAll,
  nearestNode, nutOn, nutX, nutZ, nuts, project, propK, propX, propZ, props, rand, stand, surface,
} from './world'

export const MAX = 8
export const DT = 1 / 60
export const M_DEMO = 0
export const M_GP = 1
export const M_TT = 2
export const M_CH = 3

export const kx = new Float32Array(MAX)
export const kz = new Float32Array(MAX)
const ka = new Float32Array(MAX) // heading
const kv = new Float32Array(MAX) // speed, cells a second
const kvis = new Float32Array(MAX) // the angle the kart is drawn at
export const kd = new Uint8Array(MAX) // its driver
const knode = new Int16Array(MAX)
export const klap = new Int8Array(MAX)
const khalf = new Uint8Array(MAX)
const kprog = new Float32Array(MAX)
export const kfin = new Float32Array(MAX) // its time at the line, 0 until then
const kspin = new Float32Array(MAX)
const kboost = new Float32Array(MAX)
const kshield = new Float32Array(MAX)
const kitem = new Uint8Array(MAX)
const kuses = new Uint8Array(MAX)
const kroll = new Float32Array(MAX) // the item's roulette, still turning
const kdrift = new Int8Array(MAX)
const kdriftT = new Float32Array(MAX)
const khop = new Float32Array(MAX)
const kbump = new Float32Array(MAX)
export const kpos = new Uint8Array(MAX) // its place, 0 first
const klane = new Float32Array(MAX)
const klaneT = new Float32Array(MAX)
const kskill = new Float32Array(MAX)
const kwait = new Float32Array(MAX) // an AI's delay before it uses its item
export const kdots = new Uint8Array(MAX)
const klost = new Float32Array(MAX) // how long it has been far off the road
const byPlace = new Uint8Array(MAX)

const MAX_HAZ = 24
const hx = new Float32Array(MAX_HAZ)
const hz = new Float32Array(MAX_HAZ)
const ha = new Float32Array(MAX_HAZ)
const hv = new Float32Array(MAX_HAZ)
const hlife = new Float32Array(MAX_HAZ)
const hkind = new Uint8Array(MAX_HAZ) // 0 none, 1 jelly, 2 hop can
const howner = new Int8Array(MAX_HAZ)
const htarget = new Int8Array(MAX_HAZ)

/** The race, as the app sees it. */
export const R = {
  mode: M_DEMO,
  karts: 8,
  laps: 3,
  t: 0, // seconds since GO
  count: 3, // the countdown, seconds
  over: false, // the player crossed the line for the last time
  overFor: 0,
  nuts: 0,
  boosts: 0, // the player's drift boosts
  rival: -1, // a duel's rival (its kart)
  lapTimes: [] as number[],
  lastLap: 0,
  message: '',
  messageFor: 0,
  assist: false,
  manualGas: false,
  rocket: 0, // when the player pressed for a rocket start (seconds before GO), 0 none
}

let camA = 0
let follow = 0
const TAU = Math.PI * 2

function wrap(a: number): number {
  while (a > Math.PI) a -= TAU
  while (a < -Math.PI) a += TAU
  return a
}

/**
 * A race on the track loaded last. `drivers` are the karts' drivers in
 * order on the grid, the pole first; `me` which of them is the player's
 * (-1 for the demo). `skill` is the others' pace (0.8 .. 1).
 */
export function startRace(mode: number, drivers: number[], me: number, laps: number, skill: number) {
  R.mode = mode
  R.karts = drivers.length
  R.laps = laps
  R.t = 0
  R.count = mode === M_DEMO ? 0 : 3.2
  R.over = false
  R.overFor = 0
  R.nuts = 0
  R.boosts = 0
  R.rival = -1
  R.lapTimes = []
  R.lastLap = 0
  R.message = ''
  R.messageFor = 0
  R.rocket = 0
  hkind.fill(0)
  for (let i = 0; i < MAX_HAZ; i++) hkind[i] = 0
  for (let c = 0; c < crates; c++) crateWait[c] = 0
  // The player is kart 0 wherever they start; the others follow in grid order.
  const order: number[] = []
  if (me >= 0) order.push(drivers[me])
  for (let g = 0; g < drivers.length; g++) if (g !== me) order.push(drivers[g])
  for (let i = 0; i < R.karts; i++) {
    const g = me < 0 ? i : i === 0 ? me : i <= me ? i - 1 : i
    const node = (NP - 5 - g * 5 + NP * 4) % NP
    const side = (g & 1 ? 1 : -1) * ROAD_W * 0.22
    kd[i] = order[i]
    ka[i] = NA[node]
    kvis[i] = ka[i]
    kx[i] = NX[node] - Math.sin(NA[node]) * side
    kz[i] = NZ[node] + Math.cos(NA[node]) * side
    kv[i] = mode === M_DEMO ? 30 : 0
    knode[i] = node
    kprog[i] = node
    klap[i] = 0
    khalf[i] = 1
    kfin[i] = 0
    kspin[i] = kboost[i] = kshield[i] = kroll[i] = kdriftT[i] = khop[i] = kbump[i] = klost[i] = 0
    kitem[i] = kuses[i] = 0
    kdrift[i] = 0
    klane[i] = (rand() - 0.5) * 0.5
    klaneT[i] = 1 + rand() * 3
    kskill[i] = Math.min(1.02, skill + (rand() - 0.5) * 0.04)
    kwait[i] = 0
    kdots[i] = DRIVER + kd[i] * 5
  }
  follow = 0
  camA = ka[0]
  places()
}

/** A duel's rival is kart 1, at its own pace. */
export function setRival(skill: number) {
  R.rival = 1
  kskill[1] = skill
}

/** Gives kart `i` an item to start with (a time trial's three sodas). */
export function giveItem(i: number, item: number, uses: number) {
  kitem[i] = item
  kuses[i] = uses
}

// --- a step -----------------------------------------------------------------

export type Controls = { steer: number; gas: boolean; brake: boolean; drift: boolean; item: boolean; lane: number }

/** Runs `steps` steps; `c` is what the player does (unused in the demo). */
export function run(steps: number, c: Controls) {
  for (let s = 0; s < steps; s++) step(c)
}

function step(c: Controls) {
  if (R.count > 0) {
    const was = R.count
    R.count -= DT
    if (R.mode !== M_DEMO && (c.drift || c.item) && R.count < 0.45 && R.count > 0 && !R.rocket) R.rocket = R.count + 0.01
    if (R.count <= 0) {
      R.count = 0
      say('GO!', 1)
      if (R.rocket) kboost[0] = Math.max(kboost[0], 1.0)
    } else if (Math.ceil(was) !== Math.ceil(R.count)) {
      // the light changes
    }
    camera()
    return
  }
  R.t += DT
  if (R.messageFor > 0) R.messageFor -= DT
  for (let i = 0; i < R.karts; i++) {
    if (i === 0 && R.mode !== M_DEMO && !R.over) player(c)
    else ai(i)
  }
  bumps()
  hazards()
  for (let k = 0; k < crates; k++) if (crateWait[k] > 0) crateWait[k] -= DT
  places()
  if (R.over) R.overFor += DT
  camera()
}

function camera() {
  const i = follow
  camA += wrap(ka[i] - camA) * 0.1
}

/** Where the camera is: behind the kart it follows. */
export function view() {
  const i = follow
  drawWorld(kx[i] - Math.cos(camA) * CAM_BACK, kz[i] - Math.sin(camA) * CAM_BACK, camA)
}

function say(word: string, seconds: number) {
  R.message = word
  R.messageFor = seconds
}

function stats(i: number) {
  return DRIVERS[kd[i]]
}

function top(i: number): number {
  const d = stats(i)
  let v = 52 + 3 * d.speed
  if (i !== 0 || R.mode === M_DEMO) v *= kskill[i]
  return v
}

function player(c: Controls) {
  let steer = c.steer
  let drift = c.drift
  if (R.assist) {
    // Assisted: the kart keeps to its lane of the road by itself (the
    // player picks the lane), and drifts through the long bends.
    const off = c.lane * ROAD_W * 0.27
    steer = steerTo(0, off, 9)
    const bend = curve(0)
    drift = kdrift[0] !== 0 ? bend > 0.3 && steer * kdrift[0] > -0.3 : bend > 0.65 && kv[0] > top(0) * 0.7
  }
  drive(0, steer, R.manualGas ? c.gas : !c.brake, c.brake, drift)
  if (c.item) useItem(0)
}

/** The steering that turns kart `i` towards its lane, `off` cells right of the middle, `look` nodes ahead. */
function steerTo(i: number, off: number, look: number): number {
  const t = (knode[i] + look + Math.floor(kv[i] * 0.12)) % NP
  const tx = NX[t] - Math.sin(NA[t]) * off
  const tz = NZ[t] + Math.cos(NA[t]) * off
  const want = Math.atan2(tz - kz[i], tx - kx[i])
  return Math.max(-1, Math.min(1, wrap(want - ka[i]) * 2.4))
}

/** How much the road turns in the next stretch, in radians. */
function curve(i: number): number {
  return Math.abs(wrap(NA[(knode[i] + 30) % NP] - NA[(knode[i] + 4) % NP]))
}

function ai(i: number) {
  klaneT[i] -= DT
  if (klaneT[i] <= 0) {
    klane[i] = (rand() - 0.5) * 0.7
    klaneT[i] = 2 + rand() * 4
  }
  // A jelly blob ahead on its line: another lane.
  for (let h = 0; h < MAX_HAZ; h++) {
    if (hkind[h] !== 1) continue
    const dx = hx[h] - kx[i]
    const dz = hz[h] - kz[i]
    const ahead = dx * Math.cos(ka[i]) + dz * Math.sin(ka[i])
    const side = -dx * Math.sin(ka[i]) + dz * Math.cos(ka[i])
    if (ahead > 0 && ahead < 26 && Math.abs(side) < 4 && kskill[i] > 0.86) klane[i] = side > 0 ? -0.35 : 0.35
  }
  const steer = steerTo(i, klane[i] * ROAD_W, 10)
  const bend = curve(i)
  let pace = bend > 1 ? 0.84 : bend > 0.55 ? 0.93 : 1
  if (R.mode !== M_DEMO && R.karts > 1 && !R.over && i !== R.rival) {
    // Rubber bands, loose ones: far ahead of the player, a little slower; far behind, a little faster.
    const gap = kprog[i] - kprog[0]
    if (gap > 70) pace *= 0.93
    else if (gap < -90) pace *= 1.06
  }
  const drift = kdrift[i] !== 0 ? bend > 0.3 && kdriftT[i] < 2.4 && steer * kdrift[i] > -0.3
    : bend > 0.7 && kv[i] > top(i) * 0.75 && kskill[i] > 0.86
  drive(i, steer, kv[i] < top(i) * pace, false, drift)
  // Items: after a moment, when it helps.
  if (kitem[i] && kroll[i] <= 0) {
    kwait[i] -= DT
    if (kwait[i] <= 0) {
      const it = kitem[i]
      const behind = kpos[i] < R.karts - 1 ? byPlace[kpos[i] + 1] : -1
      const ahead = kpos[i] > 0 ? byPlace[kpos[i] - 1] : -1
      const use = it === SODA || it === SODA3 ? bend < 0.3
        : it === I_JELLY ? behind >= 0 && kprog[i] - kprog[behind] < 30
          : it === I_HOPCAN ? ahead >= 0 && kprog[ahead] - kprog[i] < 70
            : true
      if (use || kwait[i] < -8) {
        useItem(i)
        kwait[i] = 0.6 + rand()
      }
    }
  }
}

/** Kart `i` for one step: its steering (-1..1), gas, brake and drift. */
function drive(i: number, steer: number, gas: boolean, brake: boolean, drift: boolean) {
  const d = stats(i)
  let max = top(i)
  const accel = 15 + 5 * d.accel
  const turn = 1.75 + 0.22 * d.grip
  const under = surface(kx[i], kz[i])
  if (under === PAD || under === PAD_B) {
    if (kboost[i] < 0.6) kboost[i] = 0.9
  }
  if (kboost[i] > 0) {
    kboost[i] -= DT
    max *= 1.32
  } else if (!isRoad(under)) max *= 0.42 + d.weight * 0.02
  if (kshield[i] > 0) kshield[i] -= DT
  if (kroll[i] > 0) kroll[i] -= DT
  if (khop[i] > 0) khop[i] -= DT
  if (kbump[i] > 0) kbump[i] -= DT
  let v = kv[i]
  if (kspin[i] > 0) {
    kspin[i] -= DT
    v -= v * 2.2 * DT
    kvis[i] += 11 * DT
    if (kspin[i] <= 0) kvis[i] = ka[i]
    kdrift[i] = 0
  } else {
    if (kboost[i] > 0) v += 40 * DT
    else if (gas) v += accel * DT * (1.15 - (0.6 * v) / max)
    else v -= 14 * DT
    if (brake) v -= 70 * DT
    if (v > max) v -= Math.min(v - max, (v - max) * 2.5 * DT + 10 * DT)
    const grip = Math.min(1, v / 14)
    // Drifting: a hop into it at speed and with a direction, and the boost
    // when it is let go, bigger the longer it was held.
    if (kdrift[i] === 0 && drift && Math.abs(steer) > 0.3 && v > max * 0.5 && khop[i] <= 0) {
      kdrift[i] = steer > 0 ? 1 : -1
      kdriftT[i] = 0
      khop[i] = 0.18
    }
    if (kdrift[i] !== 0) {
      const dir = kdrift[i]
      if (!drift || v < max * 0.35) {
        const t = kdriftT[i]
        if (t > 1.5) kboost[i] = Math.max(kboost[i], 1.05)
        else if (t > 0.75) kboost[i] = Math.max(kboost[i], 0.55)
        if (t > 0.75 && i === 0) R.boosts++
        kdrift[i] = 0
      } else {
        const into = steer * dir
        ka[i] += dir * turn * grip * (0.7 + 0.55 * into) * DT
        kdriftT[i] += DT * (1 + 0.6 * Math.max(0, into))
      }
    } else ka[i] += steer * turn * grip * DT
    kvis[i] += wrap(ka[i] + kdrift[i] * 0.45 - kvis[i]) * 0.3
  }
  if (v < 0) v = 0
  kv[i] = v
  const move = ka[i] - kdrift[i] * 0.16
  let x = kx[i] + Math.cos(move) * v * DT
  let z = kz[i] + Math.sin(move) * v * DT
  if (x < 3) x = 3
  if (z < 3) z = 3
  if (x > 509) x = 509
  if (z > 509) z = 509
  kx[i] = x
  kz[i] = z
  if (!isRoad(under)) hitProps(i)
  pickUps(i)
  lap(i)
}

function hitProps(i: number) {
  for (let p = 0; p < props; p++) {
    const dx = kx[i] - propX[p]
    const dz = kz[i] - propZ[p]
    const r = propK[p] === 6 ? 0 : 3.4
    if (dx * dx + dz * dz < r * r && kbump[i] <= 0) {
      const d = Math.sqrt(dx * dx + dz * dz) || 1
      kx[i] = propX[p] + (dx / d) * (r + 0.5)
      kz[i] = propZ[p] + (dz / d) * (r + 0.5)
      kv[i] *= 0.3
      kbump[i] = 0.4
      kdrift[i] = 0
    }
  }
}

function pickUps(i: number) {
  for (let c = 0; c < crates; c++) {
    if (crateWait[c] > 0) continue
    if (Math.abs(crateX[c] - kx[i]) < 3.4 && Math.abs(crateZ[c] - kz[i]) < 3.4) {
      crateWait[c] = 3
      if (!kitem[i]) roll(i)
    }
  }
  if (i === 0 && nuts) {
    for (let n = 0; n < nuts; n++) {
      if (nutOn[n] && Math.abs(nutX[n] - kx[0]) < 3.2 && Math.abs(nutZ[n] - kz[0]) < 3.2) {
        nutOn[n] = 0
        R.nuts++
      }
    }
  }
}

function roll(i: number) {
  const bucket = R.karts < 3 ? 1 : kpos[i] < 2 ? 0 : kpos[i] < 5 ? 1 : 2
  const odds = ITEM_ODDS[bucket]
  let total = 0
  for (const w of odds) total += w
  let pick = rand() * total
  let item = 1
  for (let k = 0; k < odds.length; k++) {
    pick -= odds[k]
    if (pick < 0) {
      item = k + 1
      break
    }
  }
  kitem[i] = item
  kuses[i] = item === SODA3 ? 3 : 1
  kroll[i] = i === 0 ? 1.1 : 0.5
  kwait[i] = 0.5 + rand() * 2
}

function useItem(i: number) {
  const it = kitem[i]
  if (!it || kroll[i] > 0 || kspin[i] > 0) return
  if (it === SODA || it === SODA3) {
    kboost[i] = Math.max(kboost[i], 1.2)
  } else if (it === I_JELLY) {
    hazard(1, kx[i] - Math.cos(ka[i]) * 6, kz[i] - Math.sin(ka[i]) * 6, ka[i], 0, i, -1)
  } else if (it === I_HOPCAN) {
    const ahead = kpos[i] > 0 ? byPlace[kpos[i] - 1] : -1
    hazard(2, kx[i] + Math.cos(ka[i]) * 6, kz[i] + Math.sin(ka[i]) * 6, ka[i], Math.max(kv[i] + 30, 85), i, ahead)
  } else if (it === I_BUBBLE) {
    kshield[i] = 9
  }
  if (--kuses[i] <= 0) kitem[i] = 0
}

function hazard(kind: number, x: number, z: number, a: number, v: number, owner: number, target: number) {
  let slot = 0
  for (let h = 0; h < MAX_HAZ; h++) {
    if (!hkind[h]) {
      slot = h
      break
    }
    if (hlife[h] < hlife[slot]) slot = h
  }
  hkind[slot] = kind
  hx[slot] = x
  hz[slot] = z
  ha[slot] = a
  hv[slot] = v
  hlife[slot] = kind === 1 ? 45 : 5
  howner[slot] = owner
  htarget[slot] = target
}

function hit(i: number) {
  if (kshield[i] > 0) {
    kshield[i] = 0
    return
  }
  kspin[i] = 1.1
  kv[i] *= 0.35
  kdrift[i] = 0
  kboost[i] = 0
}

function hazards() {
  for (let h = 0; h < MAX_HAZ; h++) {
    if (!hkind[h]) continue
    hlife[h] -= DT
    if (hlife[h] <= 0) {
      hkind[h] = 0
      continue
    }
    if (hkind[h] === 2) {
      const t = htarget[h]
      if (t >= 0) {
        const want = Math.atan2(kz[t] - hz[h], kx[t] - hx[h])
        const turn = wrap(want - ha[h])
        ha[h] += Math.max(-3 * DT, Math.min(3 * DT, turn))
      } else {
        // No one to chase: it follows the road.
        const n = nearestNode(hx[h], hz[h], nearestAll(hx[h], hz[h]))
        ha[h] += Math.max(-2 * DT, Math.min(2 * DT, wrap(NA[(n + 6) % NP] - ha[h])))
      }
      hx[h] += Math.cos(ha[h]) * hv[h] * DT
      hz[h] += Math.sin(ha[h]) * hv[h] * DT
    }
    for (let i = 0; i < R.karts; i++) {
      if (i === howner[h] && hlife[h] > (hkind[h] === 1 ? 44 : 4.6)) continue
      if (Math.abs(hx[h] - kx[i]) < 3.3 && Math.abs(hz[h] - kz[i]) < 3.3) {
        hit(i)
        hkind[h] = 0
        break
      }
    }
  }
}

function bumps() {
  for (let i = 0; i < R.karts; i++) {
    for (let j = i + 1; j < R.karts; j++) {
      const dx = kx[j] - kx[i]
      const dz = kz[j] - kz[i]
      const d2 = dx * dx + dz * dz
      if (d2 > 19 || d2 < 0.0001) continue
      const d = Math.sqrt(d2)
      const push = (4.4 - d) / 2
      const wi = stats(i).weight
      const wj = stats(j).weight
      const si = (2 * wj) / (wi + wj)
      const sj = (2 * wi) / (wi + wj)
      kx[i] -= (dx / d) * push * si
      kz[i] -= (dz / d) * push * si
      kx[j] += (dx / d) * push * sj
      kz[j] += (dz / d) * push * sj
      kv[i] *= 0.97
      kv[j] *= 0.97
    }
  }
}

function lap(i: number) {
  const was = knode[i]
  const n = nearestNode(kx[i], kz[i], was)
  knode[i] = n
  // Far off the road for a while: back on it where it left, the way it goes.
  const dx = NX[n] - kx[i]
  const dz = NZ[n] - kz[i]
  const far = ROAD_W * 0.5 + 9
  klost[i] = dx * dx + dz * dz > far * far ? klost[i] + DT : 0
  if (klost[i] > 1.5) {
    klost[i] = 0
    kx[i] = NX[n]
    kz[i] = NZ[n]
    ka[i] = kvis[i] = NA[n]
    kv[i] = 0
    kdrift[i] = 0
    kspin[i] = 0
    kbump[i] = 0.6
    if (i === 0 && R.mode !== M_DEMO) say('BACK ON THE ROAD', 1.2)
  }
  if (was > NP * 0.75 && n < NP * 0.25) {
    if (khalf[i]) {
      khalf[i] = 0
      klap[i]++
      crossed(i)
    }
  } else if (was < NP * 0.25 && n > NP * 0.75) {
    // Back over the line, the wrong way.
    if (!khalf[i]) {
      klap[i]--
      khalf[i] = 1
    }
  }
  if (n > NP * 0.4 && n < NP * 0.6) khalf[i] = 1
  kprog[i] = klap[i] * NP + n
}

function crossed(i: number) {
  if (R.mode === M_DEMO) return
  if (klap[i] > R.laps && !kfin[i]) kfin[i] = R.t
  if (i !== 0) return
  if (klap[0] > 1) {
    R.lapTimes.push(R.t - R.lastLap)
    R.lastLap = R.t
  }
  if (klap[0] > R.laps) {
    R.over = true
    R.assist = true
    say('FINISH!', 99)
  } else if (klap[0] === R.laps && R.laps > 1) say('FINAL LAP', 2)
  else if (klap[0] > 1) say('LAP ' + klap[0], 1.5)
}

function places() {
  for (let i = 0; i < R.karts; i++) byPlace[i] = i
  // Finished karts by their time, then the rest by how far they are.
  for (let a = 1; a < R.karts; a++) {
    const k = byPlace[a]
    let b = a
    while (b > 0 && ahead(k, byPlace[b - 1])) {
      byPlace[b] = byPlace[b - 1]
      b--
    }
    byPlace[b] = k
  }
  for (let p = 0; p < R.karts; p++) kpos[byPlace[p]] = p
}

function ahead(a: number, b: number): boolean {
  if (kfin[a] && kfin[b]) return kfin[a] < kfin[b]
  if (kfin[a] || kfin[b]) return kfin[a] > 0
  return kprog[a] > kprog[b]
}

/** The final order: every kart's time, a guess for those still racing. */
export function results(): { kart: number; time: number }[] {
  const out: { kart: number; time: number }[] = []
  for (let i = 0; i < R.karts; i++) {
    let time = kfin[i]
    if (!time) {
      const left = Math.max(0, (R.laps + 1) * NP - kprog[i]) * 2
      time = R.t + left / (top(i) * 0.9) + 0.5
    }
    out.push({ kart: i, time })
  }
  out.sort((a, b) => a.time - b.time)
  return out
}

// --- drawing ------------------------------------------------------------------

/** The world, the karts and what is on the track. */
export function draw(now: number) {
  view()
  clearThings()
  addTrackThings()
  for (let i = 0; i < R.karts; i++) {
    const d = project(kx[i], kz[i])
    if (d && inSight(d, 6)) addThing(d, 3, i)
  }
  for (let h = 0; h < MAX_HAZ; h++) {
    if (!hkind[h]) continue
    const d = project(hx[h], hz[h])
    if (d && inSight(d, 4)) addThing(d, 4, h)
  }
  const t = (now % 3600000) / 1000
  drawThings(t, (kind, i) => {
    if (kind === 3) drawKart(i, t)
    else {
      project(hx[i], hz[i])
      if (hkind[i] === 1) stand(JELLY_S, 4.2, 0, 0, 255, true)
      else stand(HOPCAN_S, 2.6, 0.6 + Math.abs(Math.sin(t * 9 + i)) * 2.2, 0, 255, true)
    }
  })
}

function drawKart(i: number, t: number) {
  project(kx[i], kz[i])
  const rel = wrap(kvis[i] - bearing(kx[i], kz[i]))
  const k = KARTS[kd[i]]
  const a = Math.abs(rel)
  // The kart the camera follows is seen from behind, leaning into its slides.
  const behind = i === follow ? 1.35 : 0.7
  const sp = a < behind ? k.back : a > 2.45 ? k.front : rel > 0 ? k.right : k.left
  const lean = a < behind ? Math.max(-0.3, Math.min(0.3, rel * 0.35)) : 0
  const lift = khop[i] > 0 ? Math.sin((khop[i] / 0.18) * Math.PI) * 1.1 : kbump[i] > 0.2 ? 0.4 : 0
  const flash = kspin[i] > 0 && ((t * 12) | 0) & 1 ? WHITE : 255
  stand(sp, 5.6, lift, lean, flash, true)
  const w = 5.6 * PJ_S
  const x = PJ_X
  const y = PJ_Y
  // Sparks off a drift, a flame off a boost, dust off the grass.
  if (kdrift[i] !== 0 && kdriftT[i] > 0.75 && w > 6) {
    const ink = kdriftT[i] > 1.5 ? SPARK_O : SPARK_B
    for (let s = 0; s < 3; s++) {
      const side = s & 1 ? 1 : -1
      dot(x + side * w * (0.4 + rand() * 0.15), y - 1 - rand() * w * 0.15, (s + ((t * 20) | 0)) % 3 ? ink : SPARK_W)
    }
  }
  if (kboost[i] > 0 && w > 5 && a < 0.9) {
    rect(x - w * 0.12, y - w * 0.2, w * 0.24 + 1, Math.max(1, w * 0.12), FLAME)
    if ((t * 15) & 1) dot(x + (rand() - 0.5) * w * 0.3, y - w * 0.1, SPARK_W)
  }
  if (!isRoad(surface(kx[i], kz[i])) && kv[i] > 8 && w > 5) {
    for (let s = 0; s < 3; s++) dot(x + (rand() - 0.5) * w, y - rand() * w * 0.2, DUST)
  }
  if (kshield[i] > 0 && (kshield[i] > 2 || ((t * 8) | 0) & 1)) {
    const r = w * 0.62
    const cy = y - w * 0.45
    for (let s = 0; s < 28; s++) {
      const ang = (s / 28) * TAU
      dot(x + Math.cos(ang) * r, cy + Math.sin(ang) * r * 0.85, BUBBLE)
    }
  }
}

// --- the race's own numbers over the view -------------------------------------

export function clock(s: number): string {
  const m = Math.floor(s / 60)
  const sec = s - m * 60
  const tenths = Math.floor(sec * 10) % 10
  return m + ':' + (Math.floor(sec) < 10 ? '0' : '') + Math.floor(sec) + '.' + tenths
}

const ORD = ['ST', 'ND', 'RD', 'TH', 'TH', 'TH', 'TH', 'TH']

// Where the numbers go: the view, or on a round panel the square inside it.
let UX = 0
let UY = 0
let UW = 1
let UH = 1
let corners = true // the map and the place in the bottom corners (not on a round panel)

export function setHud(x: number, y: number, w: number, h: number, bottom: boolean) {
  UX = x
  UY = y
  UW = w
  UH = h
  corners = bottom
}

/** Place, lap, time, the item, the map and a word now and then. */
export function hud(now: number, extra: string) {
  setClip(UX, UY, UW, UH)
  const small = UW >= 150 && UH >= 90 ? 2 : 1
  const line = 5 * small + 2
  const top = UY + 2
  if (R.mode !== M_DEMO) {
    // The item, top left.
    const box = 11 * small + 4
    const bx = UX + 2
    rect(bx, top, box, box, INK)
    rect(bx + 1, top + 1, box - 2, box - 2, RIM)
    rect(bx + 2, top + 2, box - 4, box - 4, HUD)
    let icon = kitem[0]
    if (kroll[0] > 0) icon = 1 + (Math.floor(now / 70) % 5)
    if (icon) blit(ICONS[icon], bx + 2, top + 2, small)
    if (kitem[0] === SODA3 && kroll[0] <= 0 && kuses[0] > 1) {
      rect(bx + box, top + box - line, 4 * small + 1, line, HUD)
      num(kuses[0], bx + box + 1, top + box - line + 1, small, HUD_TEXT)
    }
    // The time and the lap, top right.
    const right = UX + UW - 2
    const time = clock(R.over ? kfin[0] || R.t : R.t)
    const lapNow = Math.max(1, Math.min(R.laps, klap[0]))
    const words = [time, 'LAP ' + lapNow + '/' + R.laps]
    if (extra) words.push(extra)
    hudLeft = bx + box
    hudRight = right
    hudBottom = top + Math.max(box, words.length * line)
    for (let k = 0; k < words.length; k++) {
      const w = textW(words[k], small)
      const y = top + k * line
      rect(right - w - 2, y, w + 2, line, HUD)
      textR(words[k], right - 1, y + 1, small, k === 2 ? GOLD : HUD_TEXT)
      hudRight = Math.min(hudRight, right - w - 2)
    }
    // The place, bottom right, big (on a round panel under the item).
    if (R.karts > 1) {
      // On a dark plate of its own, as the track under it may be any color.
      const p = kpos[0]
      const big = Math.max(2, Math.min(5, Math.floor(UH / (corners ? 22 : 30))))
      const off = Math.max(1, big >> 1)
      const word = ORD[p]
      const w = 3 * big + off + 1 + textW(word, small) + 4
      const h = 5 * big + off + 4
      const px = corners ? UX + UW - w - 2 : bx
      const py = corners ? UY + UH - h - 2 : top + box + 3
      rect(px, py, w, h, HUD)
      headline(String(p + 1), px + 2 + ((3 * big) >> 1), py + 2, big, p === 0 ? TITLE : PLACE, TITLE_SH)
      text(word, px + 2 + 3 * big + off + 1, py + 2 + 5 * big - 5 * small, small, p === 0 ? GOLD : WHITE)
    }
  }
  // The map, bottom left (on a round panel under the time).
  const size = Math.max(16, Math.min(60, Math.floor(Math.min(UW, UH) * 0.3)))
  if (R.mode !== M_DEMO) {
    if (corners) drawMini(UX + 3, UY + UH - size - 3, kx, kz, kdots, R.karts, follow)
    else drawMini(UX + UW - size - 3, top + 3 * line + 2, kx, kz, kdots, R.karts, follow)
  }
  // The lights, the countdown and the words.
  let word = ''
  if (R.count > 0 && R.mode !== M_DEMO) word = R.count > 2.2 ? '3' : R.count > 1.2 ? '2' : R.count > 0.2 ? '1' : 'GO!'
  else if (R.messageFor > 0) word = R.message
  // The words go below the lights, on a plate of their own, as they may be over a kart.
  let wordY = UY + Math.floor(UH * 0.3)
  if (R.count > 0 && R.mode !== M_DEMO) wordY = Math.max(wordY, lights(R.count, top) + 3)
  if (word) {
    const s = Math.max(1, Math.min(4, Math.floor((UW - 12) / (word.length * 4)), Math.floor(UH / 20)))
    wordY = plate(word, wordY, s)
  }
  if (R.rocket && R.t < 1.2 && R.count <= 0 && R.mode !== M_DEMO) plate('ROCKET START!', wordY + 2, small)
}

/** `t` as a headline on a dark plate, centered; answers where the plate ends. */
function plate(t: string, y: number, s: number): number {
  const off = Math.max(1, s >> 1)
  const pad = Math.max(2, s)
  const w = textW(t, s) + off + 2 * pad
  const h = 5 * s + off + 2 * pad
  const x = UX + ((UW - w) >> 1)
  rect(x, y, w, h, INK)
  rect(x + 1, y + 1, w - 2, h - 2, HUD)
  headline(t, x + pad + (textW(t, s) >> 1), y + pad, s, TITLE, TITLE_SH)
  return y + h
}

// What the item box and the time take at the top, for the lights to keep clear of.
let hudLeft = 0
let hudRight = 0
let hudBottom = 0

/** The start lights: three red, then green, at the top between the item and
 *  the time where they fit, else under them. Answers where they end. */
function lights(count: number, top: number): number {
  const s = Math.max(1, Math.floor(UW / 60))
  const w = 3 * (3 * s + 2) + 2
  const x = UX + (UW >> 1) - (w >> 1)
  const y = x >= hudLeft + 2 && x + w <= hudRight - 2 ? top : hudBottom + 2
  rect(x, y, w, 3 * s + 4, INK)
  for (let k = 0; k < 3; k++) {
    const on = count <= 3 - k
    rect(x + 2 + k * (3 * s + 2), y + 2, 3 * s, 3 * s, on ? (count < 0.25 ? 63 : 62) : RIM)
  }
  return y + 3 * s + 4
}

/** The player's item, once the roulette has stopped (0 for none). */
export function myItem(): number {
  return kroll[0] > 0 ? 0 : kitem[0]
}
