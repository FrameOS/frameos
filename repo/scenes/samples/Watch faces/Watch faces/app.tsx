// Watch faces: two dozen of them, analog and digital, each filling the
// panel. A face follows the glass: on a watch whose corners are rounded off
// its tracks run round them and nothing it writes sits in them; on square
// glass it draws a watch's rounded outline of its own. Each shows the date
// and, where the frame can tell, the battery, whether it charges and the
// Wi-Fi signal (struck through on no network); some show seconds, the moon,
// the week, the time in UTC or which way the frame is tilted.
//
// Swipe left or right (or in from an edge, or the arrow keys, or a frame's
// next and previous buttons, or its Action button for the next) for another
// face; up or down, or a tap, for its other colors. The face's name shows
// for a moment after a change. The scene asks for the whole panel
// (settings.fullScreen): a layout around it gives it all.
//
// A fast panel ticks every second; e-paper once a minute, with no seconds
// hand, and black on white where it has no color (the Contrast field). A
// dimmed watch (app.frame.dimmed: nobody touched it for a while) is drawn
// for the night: no seconds, a black background and panels, nothing faint
// or glowing, inks light enough for black (kit's nightOf), once a minute;
// the touch that brightens it brings the day back.
import { ANALOG } from './analog'
import { DIGITAL } from './digital'
import { type Face, HIGH, type Info, type Pal, f, geoOf, isoWeek, moonPhase, nightOf } from './kit'

// The faces in the order a swipe walks them: analog and digital by turns.
export const FACES: Face[] = []
for (let i = 0; i < Math.max(ANALOG.length, DIGITAL.length); i++) {
  if (ANALOG[i]) FACES.push(ANALOG[i])
  if (DIGITAL[i]) FACES.push(DIGITAL[i])
}

// When the name of the face last chosen stops showing.
let named = 0

export function faceOf(state: any): Face {
  return FACES.find((face) => face.id === state.face) || FACES[0]
}

// The face's colors: its chosen ones, high contrast where the frame has no
// color or the Contrast field asks, and at night (a dimmed watch) its chosen
// ones made for black, high contrast's black on white being all light.
export function paletteOf(app: any, face: Face, night = false): Pal {
  const mode = app.state.contrast || 'auto'
  if (!night && (mode === 'high' || (mode === 'auto' && app.frame.color === false))) return HIGH
  const n = face.palettes.length
  const k = Math.round(Number(app.state.colors) || 0)
  const p = face.palettes[((k % n) + n) % n]
  return night ? nightOf(p, face.inkPanel) : p
}

function fastOf(app: any): boolean {
  return app.frame.fast ?? app.frame.paper !== true
}

// A frame counts a sleep from the start of its render pass, and get() runs
// some way into it (on an ESP32 up to a tenth of a second later on the pass
// that also does its chores), so a tick comes a little before or after the
// moment it was asked for. The face asks for the moment the next second
// starts and shows the time this far ahead: a tick that comes early still
// draws the new second, not the old one again.
const LEAD_MS = 150

// How far from its second a tick may come and still ask for a whole second.
const BEAT_MS = 100

// When the next picture is due, from the time the face shows. Where it ticks:
// a whole second while each tick comes within BEAT_MS of its second, which
// keeps it there (an ESP32 counts a second from the start of the pass, to the
// microsecond), else the time until the next second starts, to get back onto
// it. A wait just under a second would be no better: an ESP32 rounds one
// within 10 ms of a second to the second, and anything shorter puts it into
// its frame pacing and out again at the next. A tick over BEAT_MS early draws
// the right second (LEAD_MS) and comes back once more as it starts. Where it
// does not tick (e-paper: a sleep there is whole seconds, rounded down): a
// little after the next minute starts.
export function sleepOf(t: Info, fast: boolean): number {
  if (t.seconds) {
    const into = (t.ms + 1000 - LEAD_MS) % 1000
    if (into <= BEAT_MS || into >= 1000 - BEAT_MS) return 1
    return (1000 - into) / 1000
  }
  return Math.max(1, 60 + (fast ? 0.2 : 2) + LEAD_MS / 1000 - t.s - t.ms / 1000)
}

export function infoOf(app: any, fast: boolean): Info {
  const now = new Date(Date.now() + LEAD_MS)
  const start = new Date(now.getFullYear(), 0, 1)
  const next = new Date(now.getFullYear() + 1, 0, 1)
  const yday = Math.floor((now.getTime() - start.getTime()) / 86400000) + 1
  const frame = app.frame || {}
  const dimmed = fast && frame.dimmed === true
  const sound = frame.sound
  let tilt = null
  if (fast && frame.accelerometer && typeof frameos.accelerometer === 'function') tilt = frameos.accelerometer()
  return {
    now,
    h: now.getHours(),
    min: now.getMinutes(),
    s: now.getSeconds(),
    ms: now.getMilliseconds(),
    utcH: now.getUTCHours(),
    utcMin: now.getUTCMinutes(),
    h24: app.state.hour24 !== false && app.state.hour24 !== 'false',
    seconds: fast && !dimmed && app.state.seconds !== false && app.state.seconds !== 'false',
    dimmed,
    day: now.getDate(),
    dow: now.getDay(),
    month: now.getMonth(),
    year: now.getFullYear(),
    week: isoWeek(now),
    yday,
    yearShare: (now.getTime() - start.getTime()) / (next.getTime() - start.getTime()),
    dayShare: (now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds()) / 86400,
    moon: moonPhase(now.getTime()),
    battery: typeof frame.batteryPercent === 'number' ? frame.batteryPercent : undefined,
    charging: frame.batteryCharging === true,
    rssi: typeof frame.wifiRssi === 'number' || frame.wifiRssi === null ? frame.wifiRssi : undefined,
    muted: !!(sound && sound.muted),
    tilt,
  }
}

export function get(app: any, context: any) {
  const W = Math.max(1, Math.round(context.imageWidth || app.frame.width || 800))
  const H = Math.max(1, Math.round(context.imageHeight || app.frame.height || 480))
  // Round glass is glass with corners half its size: every track a circle.
  const g = geoOf(W, H, context.round === true ? Math.min(W, H) / 2 : context.cornerRadius || 0)
  const face = faceOf(app.state)
  const fast = fastOf(app)
  const t = infoOf(app, fast)
  const p = paletteOf(app, face, t.dimmed)
  frameos.setNextSleep(sleepOf(t, fast))
  const showName = fast && Date.now() < named
  return (
    <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`}>
      {face.draw(g, t, p)}
      {showName && <Name g={g} text={face.palettes.length > 1 && !p.flat ? `${face.name} \u00b7 ${p.name}` : face.name} />}
    </svg>
  )
}

// The face's name in a pill along the bottom, clear of the corners.
function Name(props: { g: any; text: string }) {
  const { g } = props
  const size = Math.max(12, g.S * 0.045)
  const w = Math.min(g.W - Math.ceil(g.r * 0.6) * 2 - 8, props.text.length * size * 0.58 + size * 1.6)
  const h = size * 1.9
  const y = g.H - Math.max(g.safe, g.S * 0.04) - h
  return (
    <g>
      <rect x={f(g.cx - w / 2)} y={f(y)} width={f(w)} height={f(h)} rx={f(h / 2)} fill="#000000" opacity="0.72" />
      <text x={f(g.cx)} y={f(y + h / 2)} fontSize={f(size)} fill="#ffffff" textAnchor="middle" dominantBaseline="middle">{props.text}</text>
    </g>
  )
}

// What an event changes: [faces to move, colors to move].
export function stepOf(event: string, payload: any): [number, number] {
  if (event === 'forward') return [1, 0]
  if (event === 'back') return [-1, 0]
  if (event === 'tap') return [0, 1]
  if (event === 'swipe') {
    const d = payload.direction
    return d === 'left' ? [1, 0] : d === 'right' ? [-1, 0] : d === 'up' ? [0, 1] : d === 'down' ? [0, -1] : [0, 0]
  }
  if (event === 'button') {
    if (payload.action && payload.action !== 'press') return [0, 0]
    const role = payload.role
    return role === 'primary' || role === 'next' ? [1, 0] : role === 'prev' ? [-1, 0] : [0, 0]
  }
  if (event === 'keyDown') {
    if (payload.repeat || payload.ctrl || payload.alt || payload.meta) return [0, 0]
    const code = payload.code
    if (code === 'ArrowRight' || code === 'Enter' || code === 'NumpadEnter' || code === 'Space') return [1, 0]
    if (code === 'ArrowLeft') return [-1, 0]
    if (code === 'ArrowUp') return [0, 1]
    if (code === 'ArrowDown') return [0, -1]
  }
  return [0, 0]
}

export function onEvent(app: any, context: any) {
  const [faces, colors] = stepOf(context.event, context.payload || {})
  if (!faces && !colors) return false
  if (faces) {
    const at = FACES.indexOf(faceOf(app.state))
    frameos.setState('face', FACES[(at + faces + FACES.length) % FACES.length].id)
    frameos.setState('colors', 0)
  } else {
    frameos.setState('colors', (Math.round(Number(app.state.colors) || 0) + colors + 1000) % 1000)
  }
  named = Date.now() + 2500
  return true
}
