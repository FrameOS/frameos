// Faithful vector paths from the supplied classic DVD Video symbol.
const DVD_LETTERS =
  'M108.605 58.081c1.766-2.129 11.285-13.399 11.285-13.399h35.936' +
    'c18.197 0 30.922 9.53 28.012 21.776-2.906 12.247-20.248 21.778-38.359 21.778h-24.09l7.227-30.422' +
    'H145.6l-4.949 20.833h3.812' +
    'c10.139 0 19.738-3.697 21.756-12.189 1.854-7.798-4.873-12.188-15.791-12.188h-3.984' +
    'l-16.529.014-39.02 44.041-15.324-43.274s-.112-.276-.254-.649' +
    'c-.035-.089-.328-.397-.485-.338-.286.106-.24.603-.19.711.125.266.162.367.196.497' +
    ' 1.368 3.34 1.446 8.946.89 11.187-3.031 12.218-20.25 21.778-38.359 21.778' +
    'h-24.09l7.228-30.422H37.49l-4.949 20.833h3.812' +
    'c10.138 0 19.682-3.697 21.699-12.189 1.852-7.798-4.817-12.188-15.734-12.188h-3.985' +
    'l-16.983-.008 2.277-9.58H46.13l29.846-.039v.039h12.289s3.469 10.161 4.545 13.236' +
    'c5.149 14.707 4.297 15.702 4.297 15.702s-.619-.949 11.498-15.54z'
const DVD_DISC =
  'M8.504 110.273' +
    'c0-6.496 37.163-11.762 83.001-11.762 45.841 0 83.001 5.266 83.001 11.762 0 6.498-37.16 11.764-83.001 11.764-45.838 0-83.001-5.266-83.001-11.764' +
    'zm79.997 4.153' +
    'c10.47 0 18.954-1.754 18.954-3.922 0-2.164-8.484-3.92-18.954-3.92-10.467 0-18.952 1.756-18.952 3.92 0 2.168 8.485 3.922 18.952 3.922' +
    'z'
const DVD_VIDEO =
  'M36.536 142.711h.062l5.119-10.32h4.816l-8.93 15.722h-2.622l-8.777-15.722h4.816l5.516 10.32z' +
    'M61.983 147.707h-4.481v-15.316h4.481v15.316zM74.993 132.391h6.399' +
    'c6.645 0 11.095 3.311 11.095 7.678 0 4.307-4.573 7.639-11.125 7.639h-6.37v-15.317h.001zm4.479 12.714' +
    'h.731c5.517 0 7.651-2.031 7.651-5.059 0-3.33-2.562-5.057-7.651-5.057h-.731v10.116zM108.914 134.99' +
    'v3.371h7.131v2.604h-7.131v4.14h7.406v2.602h-11.886v-15.316h11.886v2.599h-7.406zM127.955 140.027' +
    'c0-4.287 4.662-8.045 11.367-8.045 6.703 0 11.369 3.758 11.369 8.045 0 4.387-4.666 8.086-11.369 8.086-6.705 0-11.367-3.699-11.367-8.086' +
    'zm4.633-.119c0 2.312 2.926 5.26 6.734 5.26s6.734-2.947 6.734-5.26' +
    'c0-2.479-2.803-4.979-6.734-4.979-3.933.001-6.734 2.501-6.734 4.979z'

// How far the paths' ink reaches from the corner placeMark puts at (left, top),
// in the symbol's units: 176.26 right (a little past the 176 of the logo box)
// and 104.12 down.
const MARK_INK_RIGHT = 176.26
const MARK_INK_BOTTOM = 104.12

function triangleWave(value) {
  const phase = value - Math.floor(value)
  return phase < 0.5 ? phase * 2 : 2 - phase * 2
}

const PALETTE = {
  cyan: '#55dfff',
  magenta: '#ff72c8',
  lime: '#b9ed67',
  amber: '#ffc56b',
  white: '#ffffff',
}
const AUTO_COLORS = [PALETTE.cyan, PALETTE.magenta, PALETTE.lime, PALETTE.amber, PALETTE.white]

const DEFAULT_SPEED = 0.18

// The speed field, in screen widths per half second (the logo moves twice its
// value in screen widths a second). 0 holds the logo still. A float field
// reaches the app as a number, and the runtime hands an empty or unreadable one
// over as 0, so a 0 counts only when the scene's own `speed` state is a number.
function readSpeed(app) {
  const speed = Number(app.config.speed)
  if (!Number.isFinite(speed)) {
    return DEFAULT_SPEED
  }
  if (speed !== 0) {
    return Math.max(0.02, speed)
  }
  return isNumber(app.state && app.state.speed) ? 0 : DEFAULT_SPEED
}

function isNumber(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value)
  }
  return typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))
}

function colorFor(mode, bounceCount) {
  if (mode && mode !== 'auto') {
    return PALETTE[mode] || PALETTE.white
  }
  return AUTO_COLORS[bounceCount % AUTO_COLORS.length]
}

// The mark's transform: the symbol's top left corner (8, 44 in its own units)
// at left, top, drawn at scale.
function placeMark(left, top, scale) {
  return `translate(${(left - 8 * scale).toFixed(2)} ${(top - 44 * scale).toFixed(2)}) scale(${scale.toFixed(5)})`
}

// The mark only changes with its fill, so memo() hands back the element it
// made last frame (the shadow always, the logo until its next bounce).
const DvdMark = memo(({ fill }) => (
  <g fill={fill} fillRule="evenodd">
    <path d={DVD_LETTERS} />
    <path d={DVD_DISC} />
    <path d={DVD_VIDEO} />
  </g>
))

// On a round panel the logo bounces off the rim: a ball in a round table
// runs chords of one length, each turned the same angle from the last, so
// where it is follows from the clock alone. Each chord ends where the logo's
// box reaches the rim, which is the bounce.
const TURN = 0.381966 // turns between two bounces, around the centre
function roundPosition(W, H, logoW, logoH, margin, speed) {
  const R = Math.min(W, H) / 2
  const a = logoW / 2, b = logoH / 2
  // How far the logo's centre may go from the panel's at angle t: its box
  // reaches a * |cos t| + b * |sin t| that way.
  const reach = (t) => R - margin - a * Math.abs(Math.cos(t)) - b * Math.abs(Math.sin(t))
  const at = (n) => {
    const t = -Math.PI / 2 + 0.6 + ((n * TURN) % 1) * 2 * Math.PI
    const d = reach(t)
    return [W / 2 + d * Math.cos(t), H / 2 + d * Math.sin(t)]
  }
  if (speed <= 0) return { cx: W / 2, cy: H / 2, bounces: 0 }
  // Pixels a second, as on a rectangle, and a chord's length.
  const travelled = (Date.now() / 1000) * speed * W * 2
  const chord = 2 * (R - margin - b) * Math.sin(TURN * Math.PI)
  const n = Math.floor(travelled / chord)
  const f = travelled / chord - n
  const [x0, y0] = at(n)
  const [x1, y1] = at(n + 1)
  return { cx: x0 + (x1 - x0) * f, cy: y0 + (y1 - y0) * f, bounces: n }
}

function getRound(app, W, H) {
  const unit = Math.min(W, H)
  const logoW = unit * 0.26
  const logoH = logoW * 0.62
  const fast = app.frame.fast ?? !app.frame.paper
  const speed = readSpeed(app) * (fast ? 1 : 0.5)
  const scale = logoW / 176
  const markHeight = 104 * scale
  const offsetY = (logoH - markHeight) / 2
  const shadow = Math.max(2, unit * 0.009)
  const { cx, cy, bounces } = roundPosition(W, H, logoW, markHeight, Math.max(8, unit * 0.02) + shadow, speed)
  const x = cx - logoW / 2
  const y = cy - logoH / 2
  const color = colorFor(app.config.logoColor, bounces)
  const mono = app.frame.color === false
  return (
    <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`}>
      <rect x={0} y={0} width={W} height={H} fill={mono ? '#000000' : '#090b14'} />
      {mono ? null : (
        <g transform={placeMark(x + shadow, y + offsetY + shadow, scale)} opacity="0.32">
          <DvdMark fill="#000000" />
        </g>
      )}
      <g transform={placeMark(x, y + offsetY, scale)}>
        <DvdMark fill={mono ? '#ffffff' : color} />
      </g>
    </svg>
  )
}

export function get(app, context) {
  // The canvas this draws into, already turned with the frame (app.frame is
  // the panel's size before the turn) and divided by the render scale.
  const turned = (app.frame.rotate || 0) % 180 !== 0
  const W = context?.imageWidth ?? (turned ? app.frame.height : app.frame.width)
  const H = context?.imageHeight ?? (turned ? app.frame.width : app.frame.height)
  if (context?.round === true) return getRound(app, W, H)
  const unit = Math.min(W, H)
  const logoW = W * 0.2
  const logoH = logoW * 0.62
  // A slow panel (e-paper) shows each frame in a refresh, so the logo moves at half
  // speed there. Before 2026.11.10 the runtime said so as `paper`; older runtimes and
  // the store's renderer say neither, and count as fast.
  const fast = app.frame.fast ?? !app.frame.paper
  const speed = readSpeed(app) * (fast ? 1 : 0.5)
  const horizontalTravel = Math.max(1, W - logoW)
  const verticalTravel = Math.max(1, H - logoH)
  const scale = logoW / 176
  const markHeight = 104 * scale
  const offsetY = (logoH - markHeight) / 2
  const shadow = Math.max(2, unit * 0.009)

  // Speed 0: a still logo in the middle of the panel.
  let x = horizontalTravel / 2
  let y = verticalTravel / 2
  let bounces = 0
  if (speed > 0) {
    const seconds = Date.now() / 1000
    const xCycles = (seconds * speed * W) / horizontalTravel
    const yCycles = (seconds * speed * W * 0.73) / verticalTravel
    // The shadow sits `shadow` px right of and below the logo, so the logo turns
    // where the shadow's ink meets the right or bottom edge. It waits there for
    // the moment the wave spends past that point, and moves as before elsewhere.
    const rightTurn = Math.max(0, Math.min(horizontalTravel, W - MARK_INK_RIGHT * scale - shadow))
    const bottomTurn = Math.max(0, Math.min(verticalTravel, H - offsetY - MARK_INK_BOTTOM * scale - shadow))
    x = Math.min(triangleWave(xCycles) * horizontalTravel, rightTurn)
    y = Math.min(triangleWave(yCycles) * verticalTravel, bottomTurn)
    bounces = Math.floor(xCycles * 2) + Math.floor(yCycles * 2)
  }
  const color = colorFor(app.config.logoColor, bounces)
  // No color (1-bit or greys): a white logo on black, no see-through shadow,
  // which a 1-bit panel dithers to speckle.
  const mono = app.frame.color === false

  return (
    <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`}>
      <rect x={0} y={0} width={W} height={H} fill={mono ? '#000000' : '#090b14'} />
      {mono ? null : (
        <g transform={placeMark(x + shadow, y + offsetY + shadow, scale)} opacity="0.32">
          <DvdMark fill="#000000" />
        </g>
      )}
      <g transform={placeMark(x, y + offsetY, scale)}>
        <DvdMark fill={mono ? '#ffffff' : color} />
      </g>
    </svg>
  )
}
